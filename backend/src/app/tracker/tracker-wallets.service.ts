import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ChainType, FeedPlatform } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { KOL_PRESET_CHANGED_EVENT } from '../wallet-reader/kol-index.service';
import {
  COPY_WALLETS_CHANGED_EVENT,
  COPY_WALLET_PREFIX,
  TRACKER_WALLETS_CHANGED_EVENT,
} from './tracker.constants';

/** KOL como o Tracker precisa dele (só o que vai para o card). */
export interface TrackedKol {
  id: string;
  name: string;
  relevance: number;
  handle: string | null;
  /** Tipos de trader do preset ("sniper", "insider", "dev"…) — filtros do drawer. */
  types: string[];
}

/** Janela que junta mudanças seguidas do preset numa só reconstrução. */
export const PRESET_REBUILD_WINDOW_MS = 10_000;

const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Endereço → (tipo de chain, forma canônica). null = não é carteira válida. */
export function canonicalWallet(
  address: string,
): { chainType: ChainType; address: string } | null {
  const a = address.trim();
  if (EVM_ADDR.test(a)) return { chainType: ChainType.EVM, address: a.toLowerCase() };
  if (SOLANA_ADDR.test(a)) return { chainType: ChainType.SOLANA, address: a };
  return null;
}

/**
 * Espelho em memória (e na tabela `TrackerWallet`) das carteiras e handles dos
 * KOLs do PRESET global, mais as carteiras avulsas copiadas no Wallet Copy
 * (kolId `wallet:<addr>`, ver `COPY_WALLET_PREFIX`). O webhook consulta "esta carteira é de quem?" e o
 * listener de calls consulta "este autor é qual KOL?" — os dois em O(1), sem
 * ler o Json do preset a cada evento.
 *
 * Consistência entre instâncias: a instância que atende o admin reconstrói na
 * hora (evento); as demais pegam a mudança no cron de 5 min. Atraso aceitável
 * para "o admin acabou de cadastrar uma carteira".
 */
@Injectable()
export class TrackerWalletsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrackerWalletsService.name);

  /** `${chainType}:${address}` → kolId */
  private byWallet = new Map<string, string>();
  /**
   * `${platform}:${chave}` → kolId. Chave = handle normalizado (Discord,
   * Telegram, FOMO) ou, na pump.fun, a CARTEIRA em minúsculas (o callout
   * identifica o autor pela carteira; `authorKeyOf` minusculiza).
   */
  private byHandle = new Map<string, string>();
  private kols = new Map<string, TrackedKol>();
  private hash = '';
  private presetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.rebuild();
  }

  kolForWallet(chainType: ChainType, address: string): string | null {
    return this.byWallet.get(`${chainType}:${address}`) ?? null;
  }

  kolForAuthor(platform: FeedPlatform, authorKey: string | null): string | null {
    if (!authorKey) return null;
    return this.byHandle.get(`${platform}:${authorKey}`) ?? null;
  }

  /**
   * Chaves de autor (sem a plataforma) que pertencem a algum KOL — o Deep
   * Ranking filtra as calls por elas no SQL (índice `authorKey, calledAt`) e
   * confere a plataforma com `kolForAuthor`.
   */
  authorKeys(): string[] {
    const out = new Set<string>();
    for (const key of this.byHandle.keys()) out.add(key.slice(key.indexOf(':') + 1));
    return [...out];
  }

  kol(id: string): TrackedKol | null {
    return this.kols.get(id) ?? null;
  }

  allKols(): TrackedKol[] {
    return [...this.kols.values()];
  }

  /** Endereços observados de um tipo de chain (para registrar nos providers). */
  addresses(chainType: ChainType): string[] {
    const out: string[] = [];
    for (const key of this.byWallet.keys()) {
      const [t, addr] = key.split(':');
      if (t === chainType) out.push(addr);
    }
    return out.sort();
  }

  /**
   * Mudança no preset: reconstrói UMA vez por janela, não uma por evento.
   *
   * Cada KOL criado/editado no admin emite o evento, e cada reconstrução relê
   * o preset inteiro, reescreve `TrackerWallet` e manda os providers
   * re-registrarem os webhooks. Uma importação em lote (centenas de KOLs em
   * sequência) viraria centenas de reconstruções seguidas numa VPS pequena.
   * A janela começa no PRIMEIRO evento e não é adiada pelos seguintes — senão
   * um lote longo nunca reconstruiria até acabar.
   */
  @OnEvent(KOL_PRESET_CHANGED_EVENT)
  onPresetChanged(): void {
    if (this.presetTimer) return;
    this.presetTimer = setTimeout(() => {
      this.presetTimer = null;
      void this.rebuild();
    }, PRESET_REBUILD_WINDOW_MS);
    // Não segura o processo de pé no shutdown por causa de uma janela aberta.
    this.presetTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.presetTimer) clearTimeout(this.presetTimer);
    this.presetTimer = null;
  }

  @OnEvent(COPY_WALLETS_CHANGED_EVENT)
  async onCopyWalletsChanged(): Promise<void> {
    await this.rebuild();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async periodic(): Promise<void> {
    await this.rebuild();
  }

  /**
   * Reconstrói os mapas a partir do preset. Só reescreve a tabela e avisa os
   * providers quando o conjunto de carteiras mudou de fato (hash) — o cron
   * roda a cada 5 min e não pode re-registrar webhooks à toa.
   */
  async rebuild(): Promise<void> {
    try {
      const rows = await this.prisma.getReadClient().kolPreset.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          name: true,
          relevance: true,
          types: true,
          wallets: true,
          twitter: true,
          telegramHandle: true,
          discordHandle: true,
          fomoHandle: true,
        },
      });

      const byWallet = new Map<string, string>();
      const byHandle = new Map<string, string>();
      const kols = new Map<string, TrackedKol>();
      const walletRows: Array<{
        chainType: ChainType;
        address: string;
        kolId: string;
        label: string | null;
      }> = [];

      for (const r of rows) {
        // Exibição: o twitter guarda a grafia original ("imViriOfficial");
        // os handles de grupo são normalizados (minúsculos) só para casar.
        const handle =
          r.twitter.replace(/^@/, '') || r.telegramHandle || r.discordHandle || null;
        kols.set(r.id, { id: r.id, name: r.name, relevance: r.relevance, handle, types: r.types });
        if (r.telegramHandle) byHandle.set(`${FeedPlatform.TELEGRAM}:${r.telegramHandle}`, r.id);
        if (r.discordHandle) byHandle.set(`${FeedPlatform.DISCORD}:${r.discordHandle}`, r.id);
        if (r.fomoHandle) byHandle.set(`${FeedPlatform.FOMO}:${r.fomoHandle}`, r.id);

        const wallets = Array.isArray(r.wallets) ? (r.wallets as Array<any>) : [];
        for (const w of wallets) {
          const c = canonicalWallet(String(w?.address ?? ''));
          if (!c) continue;
          const key = `${c.chainType}:${c.address}`;
          // A mesma carteira em dois KOLs: fica com o primeiro (determinístico).
          if (byWallet.has(key)) continue;
          byWallet.set(key, r.id);
          walletRows.push({ ...c, kolId: r.id, label: w?.name ?? null });
          if (c.chainType === ChainType.SOLANA) {
            byHandle.set(`${FeedPlatform.PUMPFUN}:${c.address.toLowerCase()}`, r.id);
          }
        }
      }

      // Carteiras avulsas do Wallet Copy (kolId `wallet:<addr>`) com copy não
      // encerrado — pausado/parado continua observado para poder retomar.
      // Só entram no mapa de carteira: não são KOL (fora de `kols`) nem autor
      // de call (fora de `byHandle`). Se a carteira já é de um KOL, o KOL vence.
      const copied = await this.prisma.getReadClient().copy.findMany({
        where: { kolId: { startsWith: COPY_WALLET_PREFIX }, status: { not: 'ENDED' } },
        select: { kolId: true },
        distinct: ['kolId'],
      });
      for (const { kolId } of copied) {
        const c = canonicalWallet(kolId.slice(COPY_WALLET_PREFIX.length));
        if (!c || c.chainType !== ChainType.SOLANA) continue;
        const key = `${c.chainType}:${c.address}`;
        if (byWallet.has(key)) continue;
        byWallet.set(key, kolId);
        walletRows.push({ ...c, kolId, label: null });
      }

      this.byWallet = byWallet;
      this.byHandle = byHandle;
      this.kols = kols;

      const hash = createHash('sha256')
        .update([...byWallet.entries()].sort().join('|'))
        .digest('hex');
      if (hash === this.hash) return;
      const first = this.hash === '';
      this.hash = hash;

      const db = this.prisma.getWriteClient();
      await db.$transaction([
        db.trackerWallet.deleteMany({}),
        db.trackerWallet.createMany({ data: walletRows, skipDuplicates: true }),
      ]);
      this.logger.log(
        `Carteiras observadas: ${walletRows.length} (${kols.size} KOLs, ${byHandle.size} handles).`,
      );
      // No boot os providers sincronizam sozinhos; depois, só quando mudou.
      if (!first) this.events.emit(TRACKER_WALLETS_CHANGED_EVENT);
    } catch (e: any) {
      this.logger.error(`Falha ao espelhar carteiras do preset: ${e?.message}`);
    }
  }
}
