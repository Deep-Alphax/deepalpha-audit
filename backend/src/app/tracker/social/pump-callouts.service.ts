import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { ChainType, FeedPlatform, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { FeedService } from '../../feed/feed.service';
import { TrackerWalletsService } from '../tracker-wallets.service';
import { RateGovernor } from './rate-governor';

/** Callout como a pump.fun devolve em `/callout/list/{wallet}` (só o que usamos). */
export interface PumpCallout {
  calloutId: string;
  userId: string;
  coinMint: string;
  marketCap?: number | null;
  calloutPriceUsd?: number | null;
  maxMultiplier?: number | null;
  createdAt: number;
  thesis?: string | null;
  mediaUrl?: string | null;
}

const BASE = 'https://frontend-api-v3.pump.fun';
const TIMEOUT_MS = 8_000;
/** Carteira que já fez callout nos últimos 30 dias = "quente" (poll a cada 1 min). */
const HOT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const HOT_EVERY_MS = 60_000;
/** Só entra no feed callout recente — o horário da captura é o da leitura. */
const MAX_AGE_MS = 15 * 60_000;
const LOCK_KEY = 'tracker:pump-callouts';
const STATE_KEY = 'pump.callouts';
const SAVE_EVERY_MS = 60_000;

interface WalletState {
  /** createdAt (ms) do último callout já visto. */
  mark: number;
  /** Último callout conhecido (para classificar quente/frio). */
  lastCalloutAt: number;
  lastPolledAt: number;
}

/**
 * Callouts da pump.fun das carteiras dos KOLs → feed (platform PUMPFUN).
 *
 * Não há feed global sem login: o endpoint público é POR CARTEIRA e bloqueia
 * rápido (429). Por isso o polling é adaptativo, com um orçamento global:
 *  - carteiras QUENTES (callout nos últimos 30 dias) a cada ~1 min;
 *  - as FRIAS em rodízio com o que sobra do orçamento (descobrem quem
 *    começou a fazer callout);
 *  - o `RateGovernor` sobe o ritmo devagar e corta pela metade + pausa a
 *    cada 429 (AIMD), sem rajada.
 *
 * O callout vira captura comum (FeedService): thesis no texto, link do token
 * (a extração de CA acha o mint), MC da call no `embed`. Daí em diante é igual
 * a uma call do Telegram/Discord — Radar, card do KOL, Top sources.
 *
 * Uma instância só (lock no Redis renovado): o limite de taxa é por IP/conta,
 * duas instâncias dividiriam o mesmo orçamento.
 */
@Injectable()
export class PumpCalloutsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PumpCalloutsService.name);
  // Medido em 2026-10-01: sem login, ~7 requisições em 22s já dão 429 com
  // Retry-After de 600s. Ritmo baixo e conservador; o AIMD só sobe devagar.
  private readonly governor = new RateGovernor({ startPerMin: 2, minPerMin: 0.5, maxPerMin: 6 });
  private state = new Map<string, WalletState>();
  private coldCursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private leader = false;
  private lastSave = 0;
  private dirty = false;
  private stats = { polled: 0, ingested: 0, rateLimited: 0, errors: 0 };
  /** Identidade desta instância no lock (renova sem disputar com as outras). */
  private readonly owner = randomUUID();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly feed: FeedService,
    private readonly wallets: TrackerWalletsService,
  ) {}

  private enabled(): boolean {
    return this.config.get<string>('PUMP_CALLOUTS_ENABLED') !== 'false';
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled()) {
      this.logger.warn('PUMP_CALLOUTS_ENABLED=false → callouts da pump.fun DESLIGADOS.');
      return;
    }
    await this.loadState();
    this.schedule(5_000);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    void this.saveState(true);
  }

  getStatus() {
    return {
      enabled: this.enabled(),
      leader: this.leader,
      perMinute: this.governor.perMinute,
      pausedForSec: this.governor.pausedForSec(),
      hotWallets: this.hotWallets().length,
      knownWallets: this.state.size,
      ...this.stats,
    };
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref();
  }

  /** Um passo: no máximo UMA requisição, no ritmo do governador. */
  private async tick(): Promise<void> {
    try {
      this.leader = await this.cache.tryLock(LOCK_KEY, 30, this.owner);
      if (!this.leader) {
        // Outra instância está com o polling; tenta assumir depois.
        this.schedule(15_000);
        return;
      }
      const wallet = this.nextWallet();
      if (wallet) await this.poll(wallet);
      await this.saveState(false);
    } catch (e: any) {
      this.stats.errors += 1;
      this.logger.warn(`Callouts pump.fun: ${e?.message}`);
    } finally {
      // O lock NÃO é solto entre passos: o dono renova a cada passo (TTL 30s);
      // se esta instância cair, outra assume em até 30s.
      if (this.leader) this.schedule(this.governor.nextDelayMs());
    }
  }

  private hotWallets(): string[] {
    const since = Date.now() - HOT_WINDOW_MS;
    return [...this.state.entries()].filter(([, s]) => s.lastCalloutAt >= since).map(([w]) => w);
  }

  /** Quente vencida primeiro; senão a próxima fria do rodízio. */
  private nextWallet(): string | null {
    const all = this.wallets.addresses(ChainType.SOLANA);
    if (!all.length) return null;
    const now = Date.now();
    let due: string | null = null;
    let dueAt = Infinity;
    for (const w of this.hotWallets()) {
      const s = this.state.get(w)!;
      if (now - s.lastPolledAt >= HOT_EVERY_MS && s.lastPolledAt < dueAt) {
        due = w;
        dueAt = s.lastPolledAt;
      }
    }
    if (due) return due;
    this.coldCursor = (this.coldCursor + 1) % all.length;
    return all[this.coldCursor];
  }

  private async poll(wallet: string): Promise<void> {
    const url = `${BASE}/callout/list/${encodeURIComponent(wallet)}?limit=10&sortBy=TIMESTAMP&sortOrder=DESC`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        signal: ctrl.signal,
        headers: { Accept: 'application/json', Origin: 'https://pump.fun', 'User-Agent': 'Mozilla/5.0' },
      });
    } finally {
      clearTimeout(t);
    }
    const s: WalletState = this.state.get(wallet) ?? { mark: 0, lastCalloutAt: 0, lastPolledAt: 0 };
    s.lastPolledAt = Date.now();
    this.state.set(wallet, s);
    this.dirty = true;
    this.stats.polled += 1;

    if (res.status === 429) {
      this.stats.rateLimited += 1;
      const retry = Number(res.headers.get('retry-after'));
      this.governor.onRateLimited(Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60_000);
      this.logger.warn(
        `pump.fun 429 → ritmo ${this.governor.perMinute}/min, pausa ${this.governor.pausedForSec()}s (Retry-After: ${res.headers.get('retry-after') ?? '—'})`,
      );
      return;
    }
    if (!res.ok) return; // 400 = carteira sem conta na pump; nada a fazer
    this.governor.onSuccess();

    const body: any = await res.json().catch(() => null);
    const list: PumpCallout[] = Array.isArray(body?.callouts) ? body.callouts : [];
    if (!list.length) return;

    const newest = Math.max(...list.map((c) => Number(c.createdAt) || 0));
    s.lastCalloutAt = Math.max(s.lastCalloutAt, newest);
    const fresh = selectFreshCallouts(list, s.mark, Date.now());
    // 1ª leitura da carteira: só marca (callouts antigos teriam o horário errado).
    const firstSight = s.mark === 0;
    s.mark = Math.max(s.mark, newest);
    if (firstSight) return;

    for (const c of fresh) {
      await this.feed.create(toPumpCapture(c, wallet));
      this.stats.ingested += 1;
    }
  }

  private async loadState(): Promise<void> {
    const row = await this.prisma.getReadClient().trackerProviderState.findUnique({
      where: { key: STATE_KEY },
    });
    const v = (row?.value ?? {}) as unknown as Record<string, WalletState>;
    for (const [w, s] of Object.entries(v)) {
      if (s && typeof s.mark === 'number') this.state.set(w, { ...s, lastPolledAt: 0 });
    }
  }

  private async saveState(force: boolean): Promise<void> {
    if (!this.dirty || (!force && Date.now() - this.lastSave < SAVE_EVERY_MS)) return;
    const value = Object.fromEntries(this.state) as unknown as Prisma.InputJsonValue;
    await this.prisma.getWriteClient().trackerProviderState.upsert({
      where: { key: STATE_KEY },
      create: { key: STATE_KEY, value },
      update: { value },
    });
    this.lastSave = Date.now();
    this.dirty = false;
  }
}

/** Callouts mais novos que a marca e recentes (o horário da captura é "agora"). */
export function selectFreshCallouts(list: PumpCallout[], mark: number, now: number): PumpCallout[] {
  return list
    .filter((c) => Number(c.createdAt) > mark && now - Number(c.createdAt) <= MAX_AGE_MS)
    .filter((c) => typeof c.coinMint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(c.coinMint))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Callout → captura do feed. Thesis é texto não confiável (o front escapa). */
export function toPumpCapture(c: PumpCallout, wallet: string) {
  const thesis = (c.thesis ?? '').trim().slice(0, 2000);
  return {
    platform: FeedPlatform.PUMPFUN,
    monitorId: null,
    guildName: 'pump.fun',
    guildId: null,
    guildIconUrl: null,
    channelId: 'pump:callouts',
    channelName: 'Callouts',
    // A carteira é a identidade do autor na pump (casa com o KOL pelo mapa
    // PUMPFUN do TrackerWalletsService).
    authorTag: wallet,
    authorId: wallet,
    matchedPattern: null,
    discordMessageId: `pump:${c.calloutId}`,
    text: thesis || 'Callout (no thesis)',
    embed: {
      source: 'pumpfun',
      calloutId: c.calloutId,
      marketCap: c.marketCap ?? null,
      calloutPriceUsd: c.calloutPriceUsd ?? null,
      maxMultiplier: c.maxMultiplier ?? null,
    },
    links: [`https://pump.fun/coin/${c.coinMint}`],
    sentToTelegram: false,
    telegramError: null,
  };
}
