import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { CronTimeout } from '../../common/decorators/cron-timeout.decorator';
import { xHandle } from '../ranking/ranking.rules';
import {
  COST_LOOKBACK_DAYS,
  CopyTradeSort,
  KolStats,
  STATS_WINDOW_DAYS,
  StatTrade,
  TOP_HIT_MIN_RESOLVED,
  isActive,
  kolStats,
  rankKols,
  summary,
} from './copy-trade.rules';
import { CopyTradeListQueryDto } from './dto/copy-trade.dto';
import { copyWalletLabel, isCopyWalletId } from '../tracker/tracker.constants';

const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_KEY = 'copytrade:stats:v1';
/** Bem acima do ciclo do cron: uma rodada que falha não esvazia a tela. */
const SNAPSHOT_TTL_S = 20 * 60;
const SNAPSHOT_LOCK = 'copytrade:snapshot';
const LOCK_TTL_S = 120;
const DETAIL_TTL_S = 60;
/** Seções da home. */
const FOR_YOU = 4;
const RAIL = 10;
/** "Novos no Deep Ranking": entraram na temporada nos últimos 7 dias. */
const NEW_IN_RANKING_MS = 7 * DAY_MS;
/** Aba "Tokens" do detalhe. */
const DETAIL_TOKENS = 50;
/** Avatar só de tipos de imagem conhecidos — o data URL veio do admin. */
const AVATAR_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

/** KOL como os cards usam. `stats` null = sem swaps em SOL nos últimos 30d. */
export interface CopyKolView {
  id: string;
  name: string;
  /** "@…" exibido: X, senão Telegram/Discord. */
  handle: string | null;
  relevance: number;
  types: string[];
  /** URL versionada do avatar (cache longo); null = avatar determinístico do front. */
  avatarUrl: string | null;
  stats: KolStats | null;
  /** Usuários copiando agora (copies não encerrados). */
  copiers: number;
}

export interface CopyTradeHome {
  forYou: CopyKolView[];
  trending: CopyKolView[];
  topHit: CopyKolView[];
  newInRanking: CopyKolView[];
  updatedAt: string | null;
}

export interface CopyTokenRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  mcUsd: number | null;
  boughtSol: number;
  soldSol: number;
  pnlSol: number;
  lastAt: string;
  /** MC da 1ª compra do KOL no token ("Entrou a $410k"). */
  entryMcUsd: number | null;
  /** Ele ainda segura o token. */
  open: boolean;
  /** Abertura → fechamento (ou até agora, se aberto). */
  holdMs: number | null;
  /** Fechado: SOL recebido ÷ SOL posto · aberto: MC atual ÷ MC de entrada. */
  multiple: number | null;
}

export interface CopyKolDetail {
  kol: CopyKolView;
  /** Resultado acumulado no fim de cada dia (30 pontos, do mais antigo a hoje). */
  series: number[];
  /** Resumo da aba "Tokens" sobre TODOS os tokens da janela (não só a página). */
  tokenSummary: { total: number; profitable: number; bestMultiple: number | null; open: number };
  tokens: CopyTokenRow[];
  updatedAt: string;
}

interface Snapshot {
  at: string;
  stats: Record<string, KolStats>;
}

interface PresetRow {
  id: string;
  name: string;
  relevance: number;
  types: string[];
  twitter: string;
  telegramHandle: string;
  discordHandle: string;
  hasAvatar: boolean;
  updatedAt: Date;
}

interface TradeRow {
  kolId: string;
  mint: string;
  side: 'BUY' | 'SELL';
  tokenAmount: number;
  quoteAmount: number;
  blockTime: Date;
  hit: boolean | null;
  mcUsd: number | null;
}

/**
 * Copy Trade (decisão 2026-10-20): KOLs do índice (preset global) com o
 * histórico de 30d medido sobre os swaps do Tracker.
 *
 * Escrita: cron de 5 min lê os swaps em SOL de todos os KOLs (uma consulta
 * pelo índice de `blockTime`), calcula em memória (`copy-trade.rules`) e grava
 * um snapshot pequeno no Redis. Leitura: snapshot + preset; nada agrega na
 * requisição, exceto o detalhe de UM KOL (índice `kolId, blockTime`), que
 * também fica 60 s no Redis.
 */
@Injectable()
export class CopyTradeService {
  private readonly logger = new Logger(CopyTradeService.name);
  /** Recalcular ao vivo só uma vez por instância quando o snapshot sumiu. */
  private building: Promise<Snapshot> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly config: ConfigService,
  ) {}

  // ───────────────────────────── Leitura ─────────────────────────────

  async home(): Promise<CopyTradeHome> {
    const [snap, presets, newIds, copiers] = await Promise.all([
      this.snapshot(),
      this.presets(),
      this.newInRankingIds(),
      this.copiers(),
    ]);
    const all = presets.map((p) => this.view(p, snap.stats[p.id] ?? null, copiers.get(p.id) ?? 0));
    const active = all.filter((k) => k.stats && isActive(k.stats));
    const byId = new Map(all.map((k) => [k.id, k]));

    return {
      forYou: rankKols(active, 'pnl').slice(0, FOR_YOU),
      trending: rankKols(
        active.filter((k) => k.stats!.pnl24hSol > 0),
        'today',
      ).slice(0, RAIL),
      topHit: rankKols(
        active.filter((k) => k.stats!.hitRate != null && k.stats!.resolved >= TOP_HIT_MIN_RESOLVED),
        'hit',
      ).slice(0, RAIL),
      newInRanking: newIds
        .map((id) => byId.get(id))
        .filter((k): k is CopyKolView => !!k)
        .slice(0, RAIL),
      updatedAt: snap.at,
    };
  }

  async list(q: CopyTradeListQueryDto): Promise<{ items: CopyKolView[]; total: number }> {
    const [snap, presets, copiers] = await Promise.all([this.snapshot(), this.presets(), this.copiers()]);
    const term = (q.q ?? '').trim().replace(/^@/, '').toLowerCase();
    const sort: CopyTradeSort = q.sort ?? 'pnl';

    let items = presets.map((p) => this.view(p, snap.stats[p.id] ?? null, copiers.get(p.id) ?? 0));
    if (term) {
      items = items.filter(
        (k) => k.name.toLowerCase().includes(term) || (k.handle ?? '').toLowerCase().includes(term),
      );
    }
    if (sort === 'hit') {
      items = items.filter((k) => k.stats?.hitRate != null && k.stats.resolved >= TOP_HIT_MIN_RESOLVED);
    } else if (sort === 'today') {
      items = items.filter((k) => k.stats && k.stats.pnl24hSol > 0);
    }
    const ranked = rankKols(items, sort);
    const offset = q.offset ?? 0;
    return { items: ranked.slice(offset, offset + (q.limit ?? 24)), total: ranked.length };
  }

  /** 30d de UMA carteira (KOL ou avulsa) direto do Tracker; null = sem swaps em SOL. */
  async statsOf(kolId: string): Promise<KolStats | null> {
    const s = summary(kolStats((await this.readTrades(new Date(), kolId)).map(toStatTrade), new Date()));
    return isActive(s) ? s : null;
  }

  async detail(kolId: string): Promise<CopyKolDetail> {
    const key = `copytrade:kol:v2:${kolId}`;
    const cached = await this.cache.getJson<CopyKolDetail>(key);
    if (cached) return cached;

    // Carteira avulsa do Wallet Copy: mesmo detalhe, com "perfil" mínimo.
    const preset = isCopyWalletId(kolId) ? walletPreset(kolId) : (await this.presets(kolId))[0];
    if (!preset) throw new NotFoundException('KOL not found');

    const now = new Date();
    const trades = await this.readTrades(now, kolId);
    const d = kolStats(trades.map(toStatTrade), now);
    const stats = summary(d);

    const all = d.tokenResults.filter((t) => t.boughtSol > 0);
    const meta = all.length
      ? await this.prisma.getReadClient().trackerToken.findMany({
          where: { chain: 'SOLANA', mint: { in: all.map((t) => t.mint) } },
          select: { mint: true, symbol: true, name: true, imageUrl: true, mcUsd: true },
        })
      : [];
    const metaBy = new Map(meta.map((m) => [m.mint, m]));
    const multipleOf = (t: (typeof all)[number]): number | null => {
      if (!t.open) return t.boughtSol > 0 ? round2(t.soldSol / t.boughtSol) : null;
      const cur = Number(metaBy.get(t.mint)?.mcUsd ?? 0);
      return t.entryMcUsd && cur > 0 ? round2(cur / t.entryMcUsd) : null;
    };
    const multiples = all.map(multipleOf);
    const known = multiples.filter((m): m is number => m != null);
    const top = all.slice(0, DETAIL_TOKENS);

    const out: CopyKolDetail = {
      kol: this.view(
        preset,
        isActive(stats) ? stats : null,
        await this.prisma.getReadClient().copy.count({ where: { kolId, status: { not: 'ENDED' } } }),
      ),
      series: d.series,
      tokenSummary: {
        total: all.length,
        profitable: known.filter((m) => m > 1).length,
        bestMultiple: known.length ? Math.max(...known) : null,
        open: all.filter((t) => t.open).length,
      },
      tokens: top.map((t, i) => {
        const m = metaBy.get(t.mint);
        return {
          mint: t.mint,
          symbol: m?.symbol ?? null,
          name: m?.name ?? null,
          imageUrl: m?.imageUrl ?? null,
          mcUsd: m?.mcUsd == null ? null : Number(m.mcUsd),
          boughtSol: t.boughtSol,
          soldSol: t.soldSol,
          pnlSol: t.pnlSol,
          lastAt: t.lastAt.toISOString(),
          entryMcUsd: t.entryMcUsd,
          open: t.open,
          holdMs: t.firstBuyAt ? (t.closedAt ?? now).getTime() - t.firstBuyAt.getTime() : null,
          multiple: multiples[i],
        };
      }),
      updatedAt: now.toISOString(),
    };
    await this.cache.setJson(key, out, DETAIL_TTL_S);
    return out;
  }

  /** Bytes do avatar do preset (data URL do admin). null = sem avatar válido. */
  async avatar(kolId: string): Promise<{ data: Buffer; mime: string } | null> {
    const p = await this.prisma.getReadClient().kolPreset.findFirst({
      where: { id: kolId, deletedAt: null },
      select: { avatar: true },
    });
    const m = p?.avatar ? AVATAR_RE.exec(p.avatar) : null;
    if (!m) return null;
    return { mime: m[1], data: Buffer.from(m[2], 'base64') };
  }

  // ───────────────────────────── Escrita (cron) ─────────────────────────────

  @Cron('*/5 * * * *')
  @CronTimeout(4 * 60 * 1000)
  async cron(): Promise<void> {
    if (!(await this.cache.tryLock(SNAPSHOT_LOCK, LOCK_TTL_S))) return;
    try {
      await this.rebuild();
    } catch (e: any) {
      this.logger.error(`Copy Trade: snapshot falhou: ${e?.message}`, e?.stack);
    } finally {
      await this.cache.unlock(SNAPSHOT_LOCK);
    }
  }

  private async rebuild(): Promise<Snapshot> {
    const now = new Date();
    const rows = await this.readTrades(now);
    const byKol = new Map<string, StatTrade[]>();
    for (const r of rows) {
      const list = byKol.get(r.kolId) ?? [];
      list.push(toStatTrade(r));
      byKol.set(r.kolId, list);
    }
    const stats: Record<string, KolStats> = {};
    for (const [kolId, trades] of byKol) {
      const s = summary(kolStats(trades, now));
      if (isActive(s)) stats[kolId] = s;
    }
    const snap: Snapshot = { at: now.toISOString(), stats };
    await this.cache.setJson(SNAPSHOT_KEY, snap, SNAPSHOT_TTL_S);
    return snap;
  }

  /** Snapshot do Redis; se sumiu (deploy, Redis reiniciado), calcula uma vez. */
  private async snapshot(): Promise<Snapshot> {
    const cached = await this.cache.getJson<Snapshot>(SNAPSHOT_KEY);
    if (cached) return cached;
    this.building ??= this.rebuild().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  // ───────────────────────────── Consultas ─────────────────────────────

  /**
   * Swaps em SOL na Solana desde 30d + folga de custo. Só as colunas que a
   * conta usa, já em float8 (Decimal → número no banco, sem objeto por linha).
   */
  private readTrades(now: Date, kolId?: string): Promise<TradeRow[]> {
    const since = new Date(now.getTime() - (STATS_WINDOW_DAYS + COST_LOOKBACK_DAYS) * DAY_MS);
    return this.prisma.getReadClient().$queryRaw<TradeRow[]>`
      SELECT t."kolId", t."mint", t."side"::text AS "side",
             t."tokenAmount"::float8 AS "tokenAmount", t."quoteAmount"::float8 AS "quoteAmount",
             t."blockTime", t."hit", t."mcUsd"::float8 AS "mcUsd"
        FROM "TrackerTrade" t
       WHERE t."blockTime" >= ${since}
         AND t."chain" = 'SOLANA' AND t."quoteSymbol" = 'SOL'
         ${kolId ? Prisma.sql`AND t."kolId" = ${kolId}` : Prisma.empty}`;
  }

  /** Preset global, sem os bytes do avatar (só se existe e a versão). */
  private presets(id?: string): Promise<PresetRow[]> {
    return this.prisma.getReadClient().$queryRaw<PresetRow[]>`
      SELECT k."id", k."name", k."relevance", k."types", k."twitter",
             k."telegramHandle", k."discordHandle",
             (k."avatar" IS NOT NULL AND k."avatar" <> '') AS "hasAvatar", k."updatedAt"
        FROM "KolPreset" k
       WHERE k."deletedAt" IS NULL ${id ? Prisma.sql`AND k."id" = ${id}` : Prisma.empty}`;
  }

  /** KOLs que entraram na temporada ativa nos últimos 7 dias, por pontos. */
  private async newInRankingIds(): Promise<string[]> {
    const now = new Date();
    const rows = await this.prisma.getReadClient().$queryRaw<Array<{ kolId: string }>>`
      SELECT s."kolId"
        FROM "RankingStanding" s
        JOIN "RankingSeason" rs ON rs."id" = s."seasonId"
       WHERE rs."startsAt" <= ${now} AND rs."endsAt" > ${now}
         AND s."createdAt" >= ${new Date(now.getTime() - NEW_IN_RANKING_MS)}
       ORDER BY s."points" DESC, s."kolId"
       LIMIT ${RAIL * 3}`;
    return rows.map((r) => r.kolId);
  }

  /** Copiadores por KOL — uma consulta agregada (índice `kolId, status`). */
  private async copiers(): Promise<Map<string, number>> {
    const rows = await this.prisma.getReadClient().copy.groupBy({
      by: ['kolId'],
      where: { status: { not: 'ENDED' } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.kolId, r._count._all]));
  }

  private view(p: PresetRow, stats: KolStats | null, copiers = 0): CopyKolView {
    return {
      id: p.id,
      name: p.name,
      handle: xHandle(p.twitter) ?? (p.telegramHandle || p.discordHandle || null),
      relevance: p.relevance,
      types: p.types,
      avatarUrl: p.hasAvatar
        ? `${this.apiBaseUrl()}/api/v1/copy-trade/avatar/${encodeURIComponent(p.id)}?v=${p.updatedAt.getTime()}`
        : null,
      stats,
      copiers,
    };
  }

  private apiBaseUrl(): string {
    return (this.config.get<string>('API_PUBLIC_URL') || 'http://localhost:3333').replace(/\/$/, '');
  }
}

/** "Perfil" da carteira avulsa: nome = endereço curto, sem handle, tipo nem avatar. */
function walletPreset(kolId: string): PresetRow {
  return {
    id: kolId,
    name: copyWalletLabel(kolId),
    relevance: 0,
    types: [],
    twitter: '',
    telegramHandle: '',
    discordHandle: '',
    hasAvatar: false,
    updatedAt: new Date(0),
  };
}

function toStatTrade(r: TradeRow): StatTrade {
  return {
    mint: r.mint,
    side: r.side,
    tokenAmount: r.tokenAmount,
    quoteAmount: r.quoteAmount,
    at: r.blockTime,
    hit: r.hit,
    mcUsd: r.mcUsd,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
