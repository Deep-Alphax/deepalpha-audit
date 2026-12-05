import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { ChainType } from '@prisma/client';
import { randomUUID } from 'crypto';
import type * as grpc from '@grpc/grpc-js';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { PrismaService } from '../../prisma/prisma.service';
import { HeliusWebhookProcessor } from '../tracker/providers/helius-webhook.controller';
import { TRACKER_WALLETS_CHANGED_EVENT } from '../tracker/tracker.constants';
import { TrackerWalletsService } from '../tracker/tracker-wallets.service';
import { GeyserStream, openGeyserStream } from './geyser.client';
import { decodePumpEvents, PUMP_LAUNCH_EVENT, PUMP_MIGRATION_EVENT, PUMP_TRADE_EVENT } from './pump.events';
import { normalizeTx } from './solana-tx';
import { buildSubscribeRequest, Commitment, FILTER } from './stream-filters';
import { swapsFromTx } from './swap-from-tx';

/*
 * Stream da Solana por gRPC (Yellowstone/Geyser) — a ÚNICA fonte on-chain de
 * Solana desde 30/11/2026 (decisão do usuário: sem webhook da Helius, sem
 * PumpPortal). Uma conexão no cluster (líder no Redis), com quatro filtros:
 *  - wallets       carteiras do Tracker → swaps → Tracker → Copy Trade
 *  - pump_create   toda criação de token na pump.fun → Dev Snipe
 *  - pump_watch    trades dos tokens acompanhados pelo snipe (preço, dev vendeu)
 *  - pump_migrate  migração para o PumpSwap (histórico dos devs)
 *
 * Confiabilidade: ping a cada 15 s, 60 s sem nada = reconecta; reconexão com
 * backoff e retomada pelo último slot (`from_slot`, se o provedor aceitar);
 * assinaturas repetidas descartadas (a ingestão também é idempotente). Se o
 * stream cair, Tracker de Solana, Copy Trade e Dev Snipe param até voltar —
 * sem fonte reserva, por escolha.
 */

const LOCK_KEY = 'solana:grpc-stream';
/** O dono renova a cada ciclo; se a instância cair, outra assume em até 30 s. */
const LOCK_TTL_S = 30;
const LEADER_EVERY_MS = 10_000;
const PING_EVERY_MS = 15_000;
const SILENCE_MS = 60_000;
const BACKOFF_MAX_MS = 30_000;
const WALLETS_REFRESH_MS = 2 * 60_000;
const WATCH_DEBOUNCE_MS = 1_000;
const SEEN_MAX = 50_000;

/** Conjunto com teto (FIFO) para descartar repetidos sem crescer a memória. */
class RecentSet {
  private readonly set = new Set<string>();
  private readonly order: string[] = [];
  constructor(private readonly max: number) {}
  /** true = é novo (e foi guardado). */
  add(k: string): boolean {
    if (this.set.has(k)) return false;
    this.set.add(k);
    this.order.push(k);
    if (this.order.length > this.max) this.set.delete(this.order.shift()!);
    return true;
  }
}

@Injectable()
export class SolanaStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SolanaStreamService.name);
  private readonly owner = randomUUID();
  private readonly url: string;
  private readonly token: string;
  private readonly commitment: Commitment;
  private readonly enabled: boolean;

  private leader = false;
  private stopped = false;
  private client: grpc.Client | null = null;
  private stream: GeyserStream | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private backoff = 1_000;
  private lastActivity = 0;
  private lastSlot = 0;
  private fromSlotOk = true;
  private pingId = 0;

  private wallets: string[] = [];
  private watched = new Set<string>();
  private readonly seenTx = new RecentSet(SEEN_MAX);
  private readonly seenLaunch = new RecentSet(SEEN_MAX);
  private readonly counters = { tx: 0, swaps: 0, launches: 0, trades: 0, migrations: 0 };
  private lastTxAt = 0;

  constructor(
    config: ConfigService,
    private readonly cache: CacheRedisService,
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly trackerWallets: TrackerWalletsService,
    private readonly ingest: HeliusWebhookProcessor,
  ) {
    this.url = (config.get<string>('SOLANA_GRPC_URL') ?? '').trim();
    this.token = (config.get<string>('SOLANA_GRPC_TOKEN') ?? '').trim();
    this.commitment = (config.get<string>('SOLANA_GRPC_COMMITMENT') ?? '').toUpperCase() === 'PROCESSED'
      ? 'PROCESSED'
      : 'CONFIRMED';
    this.enabled = !!this.url && process.env.NODE_ENV !== 'test';
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.warn('SOLANA_GRPC_URL ausente: sem dados on-chain de Solana (Tracker, Copy Trade e Dev Snipe parados).');
      return;
    }
    this.schedule(2_000);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.close();
    if (this.leader) void this.cache.unlock(LOCK_KEY);
  }

  status() {
    return {
      enabled: this.enabled,
      leader: this.leader,
      connected: !!this.stream,
      commitment: this.commitment,
      wallets: this.wallets.length,
      watchedMints: this.watched.size,
      lastSlot: this.lastSlot || null,
      lastTxAt: this.lastTxAt ? new Date(this.lastTxAt).toISOString() : null,
      ...this.counters,
    };
  }

  /** Tokens cujos trades o Dev Snipe quer (o vigia manda o conjunto COMPLETO). */
  setWatchedMints(mints: Iterable<string>): void {
    const next = new Set(mints);
    if (next.size === this.watched.size && [...next].every((m) => this.watched.has(m))) return;
    this.watched = next;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      this.resubscribe();
    }, WATCH_DEBOUNCE_MS);
    this.watchTimer.unref?.();
  }

  @OnEvent(TRACKER_WALLETS_CHANGED_EVENT)
  async onWalletsChanged(): Promise<void> {
    await this.refreshWallets();
  }

  /** Rede de segurança: a troca de carteiras pode ter acontecido em outra instância. */
  @Interval(WALLETS_REFRESH_MS)
  async refreshWallets(): Promise<void> {
    if (!this.leader || !this.stream) return;
    try {
      const next = await this.loadWallets();
      if (next.join(',') === this.wallets.join(',')) return;
      this.wallets = next;
      this.resubscribe();
      this.logger.log(`Stream: ${next.length} carteiras no filtro.`);
    } catch (e: any) {
      this.logger.warn(`Stream: carteiras não recarregadas: ${e?.message}`);
    }
  }

  // ───────────────────────────── Conexão ─────────────────────────────

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    try {
      this.leader = await this.cache.tryLock(LOCK_KEY, LOCK_TTL_S, this.owner);
      if (!this.leader) this.close();
      else if (!this.stream) await this.connect();
      else if (Date.now() - this.lastActivity > SILENCE_MS) {
        this.logger.warn('Stream: 60 s sem nada do gRPC, reconectando.');
        this.close();
        await this.connect();
      }
    } catch (e: any) {
      this.logger.warn(`Stream: ciclo falhou: ${e?.message}`);
    } finally {
      this.schedule(this.stream ? LEADER_EVERY_MS : this.backoff);
    }
  }

  /** Fonte = tabela `TrackerWallet` (primário), igual ao sync do webhook antigo. */
  private async loadWallets(): Promise<string[]> {
    const rows = await this.prisma.getWriteClient().trackerWallet.findMany({
      where: { chainType: ChainType.SOLANA },
      select: { address: true },
    });
    return [...new Set(rows.map((r) => r.address))].sort();
  }

  private request(withResume: boolean): Record<string, unknown> {
    return buildSubscribeRequest({
      wallets: this.wallets,
      watchedMints: [...this.watched].sort(),
      commitment: this.commitment,
      fromSlot: withResume && this.fromSlotOk && this.lastSlot ? this.lastSlot : null,
    });
  }

  private async connect(): Promise<void> {
    this.wallets = await this.loadWallets();
    const { client, stream } = openGeyserStream(this.url, this.token);
    this.client = client;
    this.stream = stream;
    this.lastActivity = Date.now();
    const resuming = this.lastSlot > 0;
    stream.on('data', (u: any) => this.onUpdate(u));
    stream.on('error', (e: any) => this.onClosed(stream, e));
    stream.on('end', () => this.onClosed(stream, null));
    stream.write(this.request(resuming));
    this.pingTimer = setInterval(() => this.ping(), PING_EVERY_MS);
    this.pingTimer.unref?.();
    this.logger.log(
      `Stream gRPC conectado (${this.commitment}): ${this.wallets.length} carteiras, ${this.watched.size} tokens acompanhados` +
        (resuming && this.fromSlotOk ? `, retomando do slot ${this.lastSlot}` : ''),
    );
  }

  /** Reenvia a assinatura inteira (o Yellowstone troca os filtros na hora). */
  private resubscribe(): void {
    if (!this.stream) return;
    try {
      this.stream.write(this.request(false));
    } catch (e: any) {
      this.logger.warn(`Stream: filtros não atualizados: ${e?.message}`);
    }
  }

  /** Ping com os MESMOS filtros: mantém a conexão viva sem mexer na assinatura. */
  private ping(): void {
    if (!this.stream) return;
    try {
      this.stream.write({ ...this.request(false), ping: { id: ++this.pingId % 1_000_000 } });
    } catch {
      /* o 'error' do stream cuida */
    }
  }

  private onClosed(stream: GeyserStream, err: any): void {
    if (stream !== this.stream) return; // conexão antiga, já trocada
    const msg = String(err?.details ?? err?.message ?? 'fim do stream');
    // provedor sem replay: não pede mais `from_slot`
    if (this.fromSlotOk && /from_slot|replay|slot.*(old|available)/i.test(msg)) {
      this.fromSlotOk = false;
      this.logger.warn('Stream: provedor não aceita retomar pelo slot; reconectando sem retomada.');
    }
    this.close();
    if (this.stopped) return;
    this.logger.warn(`Stream gRPC caiu (${msg.slice(0, 200)}); reconectando em ${this.backoff / 1000}s.`);
    this.schedule(this.backoff);
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
  }

  private close(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const s = this.stream;
    this.stream = null;
    try {
      s?.cancel();
    } catch {
      /* já fechado */
    }
    try {
      this.client?.close();
    } catch {
      /* já fechado */
    }
    this.client = null;
  }

  // ───────────────────────────── Dados ─────────────────────────────

  private onUpdate(u: any): void {
    this.lastActivity = Date.now();
    const t = u?.transaction;
    if (!t) return; // ping/pong do servidor
    this.backoff = 1_000; // chegou dado: conexão saudável
    const slot = Number(t.slot) || 0;
    if (slot > this.lastSlot) this.lastSlot = slot;
    const tx = normalizeTx(t.transaction, t.slot);
    if (!tx || !this.seenTx.add(tx.signature)) return;
    this.counters.tx++;
    this.lastTxAt = Date.now();
    const filters: string[] = Array.isArray(u.filters) ? u.filters : [];
    const now = new Date();

    if (filters.includes(FILTER.wallets)) {
      const swaps = swapsFromTx(
        tx,
        (a) => this.trackerWallets.kolForWallet(ChainType.SOLANA, a) != null,
        now,
      );
      if (swaps.length) {
        this.counters.swaps += swaps.length;
        this.ingest.acceptSwaps(swaps);
      }
    }
    if (filters.some((f) => f.startsWith('pump_'))) {
      for (const ev of decodePumpEvents(tx, now)) {
        if (ev.kind === 'launch') {
          if (!this.seenLaunch.add(ev.mint)) continue;
          this.counters.launches++;
          this.events.emit(PUMP_LAUNCH_EVENT, ev);
        } else if (ev.kind === 'trade') {
          this.counters.trades++;
          this.events.emit(PUMP_TRADE_EVENT, ev);
        } else {
          this.counters.migrations++;
          this.events.emit(PUMP_MIGRATION_EVENT, ev);
        }
      }
    }
  }
}
