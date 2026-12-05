import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { Prisma, PrismaClient } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { EntitlementsService } from '../billing/entitlements.service';
import {
  KOL_PRESET_CHANGED_EVENT,
  tierOf,
} from '../wallet-reader/kol-index.service';
import {
  DEFAULT_PAGE,
  LeaderboardTradersQueryDto,
  LeaderboardWalletsQueryDto,
  TraderSort,
  WalletSort,
} from './dto/leaderboard.dto';
import {
  LEADERBOARD_TIERS,
  LeaderboardSnapshotData,
  LeaderboardTrader,
  LeaderboardWallet,
  TierId,
  addressKey,
  normalizeXHandle,
  sanitizeLeaderboardSnapshot,
  snapshotDay,
} from './leaderboard-snapshot';

/** Fotos guardadas; as mais velhas saem na mesma ingestão. */
export const KEEP_SNAPSHOTS = 35;
/** Distância da foto-base do `change7d`. */
const CHANGE_DAYS = 7;
/** Conferência periódica: foto nova de outra instância e edições do índice. */
const REFRESH_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LeaderboardKolRef {
  id: string;
  name: string;
  tier: TierId;
}

export type LeaderboardTraderRow = Omit<LeaderboardTrader, 'wallets'> & {
  rank: number;
  change7d: number | null;
  kol: LeaderboardKolRef | null;
  /** Nível exibido: o do índice quando há par, senão o do radar. */
  tier: TierId;
  walletCount: number;
  /** Vazio para quem não vê carteiras. */
  wallets: string[];
};

export type LeaderboardWalletRow = Omit<LeaderboardWallet, 'ownerHandle'> & {
  rank: number;
  change7d: number | null;
  owner: {
    handle: string;
    name: string;
    avatarUrl: string | null;
    tier: TierId;
    kolId: string | null;
  } | null;
};

export interface LeaderboardSuggestion {
  kolId: string;
  name: string;
  handle: string;
  indexTier: TierId;
  radarTier: TierId;
  score: number;
}

/** Foto carregada do banco + a base do `change7d` (só as posições). */
export interface LoadedSnapshot {
  id: string;
  updatedAt: number;
  data: LeaderboardSnapshotData;
  base: { traders: Map<string, number>; wallets: Map<string, number> } | null;
}

/**
 * A foto PRONTA para servir: linhas montadas, casamento com o índice feito,
 * ordens de cada `sort` e chaves de busca pré-calculadas. A requisição só
 * filtra e fatia — nada de reler ou reparsear a foto (a VPS tem 1 GB).
 */
export interface Board {
  takenAt: string;
  traders: LeaderboardTraderRow[];
  traderSearch: string[];
  traderOrder: Record<TraderSort, number[]>;
  wallets: LeaderboardWalletRow[];
  walletSearch: string[];
  walletOrder: Record<WalletSort, number[]>;
  tiers: Record<TierId, number>;
  suggestions: LeaderboardSuggestion[];
}

export interface PresetRow {
  id: string;
  name: string;
  twitter: string;
  wallets: Prisma.JsonValue;
  relevance: number;
}

/** Lista "a,b,c" → Set. Vazio/ausente = faceta não filtra. */
const asSet = (v?: string): Set<string> =>
  new Set(
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );

const zeroTiers = (): Record<TierId, number> =>
  Object.fromEntries(LEADERBOARD_TIERS.map((t) => [t, 0])) as Record<
    TierId,
    number
  >;

const tierIndex = (t: TierId) => LEADERBOARD_TIERS.indexOf(t);

/** Comparação decrescente com `null` no fim (0 = empate). */
const desc = (va: number | null, vb: number | null): number => {
  if (va === vb) return 0;
  if (va === null) return 1;
  if (vb === null) return -1;
  return vb - va;
};

/** Índices de `items` ordenados por `keys` (decrescente, `null` no fim); empate = ordem original. */
function orderBy<T>(
  items: T[],
  ...keys: Array<(x: T) => number | null>
): number[] {
  return items
    .map((_, i) => i)
    .sort((a, b) => {
      for (const key of keys) {
        const c = desc(key(items[a]), key(items[b]));
        if (c) return c;
      }
      return a - b;
    });
}

/**
 * Posição das wallets: a ordem padrão da aba (PnL de 30 dias, depois o
 * histórico). O coletor não manda posição de wallet; calcular aqui deixa a
 * foto-base do `change7d` usar a mesma régua.
 */
const walletRankOrder = (wallets: LeaderboardWallet[]): number[] =>
  orderBy(
    wallets,
    (w) => w.pnl30,
    (w) => w.pnlAll,
  );

function rankMaps(data: LeaderboardSnapshotData): LoadedSnapshot['base'] {
  const traders = new Map<string, number>();
  data.traders.forEach((t, i) =>
    traders.set(normalizeXHandle(t.handle), i + 1),
  );
  const wallets = new Map<string, number>();
  walletRankOrder(data.wallets).forEach((idx, pos) =>
    wallets.set(data.wallets[idx].address, pos + 1),
  );
  return { traders, wallets };
}

/** Dados da coluna Json, sem confiar no formato (linha antiga ou corrompida). */
function snapshotData(raw: Prisma.JsonValue): LeaderboardSnapshotData {
  const o = (raw ?? {}) as Partial<LeaderboardSnapshotData>;
  return {
    version: 1,
    takenAt:
      typeof o.takenAt === 'string' ? o.takenAt : new Date(0).toISOString(),
    traders: Array.isArray(o.traders) ? o.traders : [],
    wallets: Array.isArray(o.wallets) ? o.wallets : [],
  };
}

/**
 * Leaderboard: foto diária do radar mandada pelo coletor. Só lê e grava a
 * própria tabela; o índice de KOLs (`KolPreset`) é só LIDO para casar pessoas e
 * mostrar o nível oficial — nenhuma wallet daqui entra no preset ou no Tracker.
 */
@Injectable()
export class LeaderboardService {
  private readonly logger = new Logger(LeaderboardService.name);

  /** `undefined` = ainda não carregou; `null` = não há foto no banco. */
  private loaded: LoadedSnapshot | null | undefined = undefined;
  private board: Board | null = null;
  /** O preset mudou: refazer o casamento na próxima leitura. */
  private indexStale = false;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
  ) {}

  /** Mesma regra do índice (`KolIndexService.canSeeWallets`): endereço é do PRO. */
  private async canSeeWallets(userId: string): Promise<boolean> {
    return (await this.entitlements.limitsFor(userId)).kolWallets;
  }

  // ── Ingestão ──────────────────────────────────────────────────────────────

  async ingest(body: unknown): Promise<{
    id: string;
    takenAt: string;
    traders: number;
    wallets: number;
  }> {
    const data = sanitizeLeaderboardSnapshot(body);
    const day = snapshotDay(data.takenAt);
    const fields = {
      takenAt: new Date(data.takenAt),
      traders: data.traders.length,
      wallets: data.wallets.length,
      data: data as unknown as Prisma.InputJsonValue,
    };
    const db = this.prisma.getWriteClient();
    // Uma foto por dia UTC: reenviar o mesmo dia substitui.
    const row = await db.leaderboardSnapshot.upsert({
      where: { day },
      create: { day, ...fields },
      update: fields,
      select: { id: true },
    });
    await this.prune(db);
    this.logger.log(
      `Foto de ${day.toISOString().slice(0, 10)}: ${fields.traders} traders, ${fields.wallets} wallets.`,
    );

    // Recarrega pelo cliente de escrita (a réplica pode estar atrasada). Falha
    // aqui não desfaz a gravação: a conferência periódica tenta de novo.
    try {
      await this.pending?.catch(() => undefined);
      await this.reload(db);
    } catch (e: any) {
      this.logger.warn(
        `Cache do Leaderboard não recarregou: ${e?.message ?? e}`,
      );
    }
    return {
      id: row.id,
      takenAt: data.takenAt,
      traders: fields.traders,
      wallets: fields.wallets,
    };
  }

  /** Mantém as últimas `KEEP_SNAPSHOTS` fotos (por dia). */
  private async prune(db: PrismaClient): Promise<void> {
    const old = await db.leaderboardSnapshot.findMany({
      orderBy: { day: 'desc' },
      skip: KEEP_SNAPSHOTS,
      select: { id: true },
    });
    if (old.length) {
      await db.leaderboardSnapshot.deleteMany({
        where: { id: { in: old.map((o) => o.id) } },
      });
    }
  }

  // ── Cache ─────────────────────────────────────────────────────────────────

  @OnEvent(KOL_PRESET_CHANGED_EVENT)
  onPresetChanged(): void {
    this.indexStale = true;
  }

  /**
   * A cada 10 minutos: foto nova (de outra instância) → recarrega; senão só
   * refaz o casamento com o índice (o preset pode ter mudado em outra
   * instância, que não emite evento aqui). Antes da 1ª leitura não faz nada.
   */
  @Interval(REFRESH_MS)
  async refreshTick(): Promise<void> {
    if (this.loaded === undefined || this.pending) return;
    try {
      const head = await this.prisma
        .getReadClient()
        .leaderboardSnapshot.findFirst({
          orderBy: { day: 'desc' },
          select: { id: true, updatedAt: true },
        });
      const newer =
        head &&
        (!this.loaded ||
          head.id !== this.loaded.id ||
          head.updatedAt.getTime() > this.loaded.updatedAt);
      this.pending = (newer ? this.reload() : this.rematch()).finally(() => {
        this.pending = null;
      });
      await this.pending;
    } catch (e: any) {
      this.logger.warn(`Conferência do Leaderboard falhou: ${e?.message ?? e}`);
    }
  }

  /** A foto pronta para servir, carregando na 1ª leitura. */
  private async current(): Promise<Board | null> {
    if (this.loaded === undefined || this.indexStale) {
      this.pending ??= (
        this.loaded === undefined ? this.reload() : this.rematch()
      ).finally(() => {
        this.pending = null;
      });
      await this.pending;
    }
    return this.board;
  }

  /** Lê a foto mais recente, a base do `change7d` e o índice; monta tudo. */
  private async reload(
    db: PrismaClient = this.prisma.getReadClient(),
  ): Promise<void> {
    this.indexStale = false;
    const latest = await db.leaderboardSnapshot.findFirst({
      orderBy: { day: 'desc' },
      select: { id: true, day: true, updatedAt: true, data: true },
    });
    if (!latest) {
      this.loaded = null;
      this.board = null;
      return;
    }
    const cutoff = new Date(latest.day.getTime() - CHANGE_DAYS * DAY_MS);
    const [baseRow, presets] = await Promise.all([
      db.leaderboardSnapshot.findFirst({
        where: { day: { lte: cutoff } },
        orderBy: { day: 'desc' },
        select: { data: true },
      }),
      this.readPresets(db),
    ]);
    const loaded: LoadedSnapshot = {
      id: latest.id,
      updatedAt: latest.updatedAt.getTime(),
      data: snapshotData(latest.data),
      base: baseRow ? rankMaps(snapshotData(baseRow.data)) : null,
    };
    // Uma leitura mais lenta (réplica) não sobrescreve uma foto mais nova.
    if (
      this.loaded &&
      this.loaded.id !== loaded.id &&
      this.loaded.updatedAt > loaded.updatedAt
    ) {
      return;
    }
    this.loaded = loaded;
    this.board = buildBoard(loaded, presets);
  }

  /** Só refaz o casamento com o índice, sobre a foto já carregada. */
  private async rematch(): Promise<void> {
    this.indexStale = false;
    if (!this.loaded) return;
    const loaded = this.loaded;
    const presets = await this.readPresets(this.prisma.getReadClient());
    if (this.loaded === loaded) this.board = buildBoard(loaded, presets);
  }

  /** Sem `avatar` e `profile` (as colunas pesadas do preset). */
  private readPresets(db: PrismaClient): Promise<PresetRow[]> {
    return db.kolPreset.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        twitter: true,
        wallets: true,
        relevance: true,
      },
    });
  }

  // ── Leitura ───────────────────────────────────────────────────────────────

  async overview(userId: string): Promise<{
    snapshot: { takenAt: string; traders: number; wallets: number } | null;
    tiers: Record<TierId, number>;
    walletsLocked: boolean;
  }> {
    const [board, canSee] = await Promise.all([
      this.current(),
      this.canSeeWallets(userId),
    ]);
    return {
      snapshot: board
        ? {
            takenAt: board.takenAt,
            traders: board.traders.length,
            wallets: board.wallets.length,
          }
        : null,
      tiers: board ? { ...board.tiers } : zeroTiers(),
      walletsLocked: !canSee,
    };
  }

  async traders(
    userId: string,
    q: LeaderboardTradersQueryDto,
  ): Promise<{ rows: LeaderboardTraderRow[]; total: number }> {
    const [board, canSee] = await Promise.all([
      this.current(),
      this.canSeeWallets(userId),
    ]);
    if (!board) return { rows: [], total: 0 };

    const tiers = asSet(q.tier);
    const chains = asSet(q.chain);
    const risks = asSet(q.risk);
    const inIndex = q.inIndex === 'true';
    const search = normalizeXHandle(q.search);
    const offset = q.offset ?? 0;
    const limit = q.limit ?? DEFAULT_PAGE;

    const rows: LeaderboardTraderRow[] = [];
    let total = 0;
    for (const idx of board.traderOrder[q.sort ?? 'rank']) {
      const r = board.traders[idx];
      if (tiers.size && !tiers.has(r.tier)) continue;
      if (chains.size && !r.chains.some((c) => chains.has(c))) continue;
      if (risks.size && !risks.has(r.risk)) continue;
      if (inIndex && !r.kol) continue;
      if (search && !board.traderSearch[idx].includes(search)) continue;
      if (total >= offset && rows.length < limit)
        rows.push(canSee ? r : { ...r, wallets: [] });
      total++;
    }
    return { rows, total };
  }

  /**
   * Aba Wallets. Quem não vê carteiras recebe `locked` sem linha nenhuma e sem
   * total — a busca por endereço viraria oráculo de "esta wallet está aqui".
   */
  async wallets(
    userId: string,
    q: LeaderboardWalletsQueryDto,
  ): Promise<{ locked: boolean; rows: LeaderboardWalletRow[]; total: number }> {
    const [board, canSee] = await Promise.all([
      this.current(),
      this.canSeeWallets(userId),
    ]);
    if (!canSee) return { locked: true, rows: [], total: 0 };
    if (!board) return { locked: false, rows: [], total: 0 };

    const tiers = asSet(q.tier);
    const chains = asSet(q.chain);
    const search = (q.search ?? '').trim().replace(/^@+/, '').toLowerCase();
    const offset = q.offset ?? 0;
    const limit = q.limit ?? DEFAULT_PAGE;

    const rows: LeaderboardWalletRow[] = [];
    let total = 0;
    for (const idx of board.walletOrder[q.sort ?? 'pnl30']) {
      const r = board.wallets[idx];
      if (tiers.size && !(r.owner && tiers.has(r.owner.tier))) continue;
      if (chains.size && !chains.has(r.chain)) continue;
      if (search && !board.walletSearch[idx].includes(search)) continue;
      if (total >= offset && rows.length < limit) rows.push(r);
      total++;
    }
    return { locked: false, rows, total };
  }

  /** KOLs do índice cujo nível do radar difere do oficial. Não muda nada. */
  async suggestions(): Promise<{ rows: LeaderboardSuggestion[] }> {
    const board = await this.current();
    return { rows: board ? board.suggestions : [] };
  }
}

/** Monta a foto pronta para servir (linhas, casamento, ordens, busca). */
export function buildBoard(
  loaded: LoadedSnapshot,
  presets: PresetRow[],
): Board {
  const { data, base } = loaded;

  // Índice: handle do X normalizado e endereços (o 1º preset que aparecer ganha).
  const byHandle = new Map<string, LeaderboardKolRef>();
  const byAddress = new Map<string, LeaderboardKolRef>();
  for (const p of presets) {
    const ref: LeaderboardKolRef = {
      id: p.id,
      name: p.name,
      tier: tierOf(p.relevance),
    };
    const h = normalizeXHandle(p.twitter);
    if (h && !byHandle.has(h)) byHandle.set(h, ref);
    for (const w of Array.isArray(p.wallets) ? p.wallets : []) {
      const a = (w as { address?: unknown } | null)?.address;
      if (typeof a !== 'string' || !a.trim()) continue;
      const key = addressKey(a);
      if (!byAddress.has(key)) byAddress.set(key, ref);
    }
  }

  const tiers = zeroTiers();
  const traderByHandle = new Map<string, LeaderboardTraderRow>();
  const traderSearch: string[] = [];
  const traders = data.traders.map((t, i): LeaderboardTraderRow => {
    const { wallets, ...rest } = t;
    const key = normalizeXHandle(t.handle);
    const kol =
      byHandle.get(key) ??
      wallets
        .map((a) => byAddress.get(addressKey(a)))
        .find((k) => k !== undefined) ??
      null;
    const rank = i + 1;
    const baseRank = base?.traders.get(key);
    const row: LeaderboardTraderRow = {
      ...rest,
      rank,
      change7d: baseRank === undefined ? null : baseRank - rank,
      kol,
      tier: kol?.tier ?? t.radarTier,
      walletCount: wallets.length,
      wallets,
    };
    tiers[t.radarTier] = (tiers[t.radarTier] ?? 0) + 1;
    traderByHandle.set(key, row);
    traderSearch.push(`${t.handle} ${t.name}`.toLowerCase());
    return row;
  });

  const traderOrder: Record<TraderSort, number[]> = {
    rank: traders.map((_, i) => i),
    score: orderBy(traders, (r) => r.score),
    pnlAll: orderBy(traders, (r) => r.pnlAll),
    pnl30: orderBy(traders, (r) => r.pnl30),
    winRate: orderBy(traders, (r) => r.winRate),
    smart: orderBy(traders, (r) => r.smartFollowers),
  };

  const walletSearch: string[] = [];
  const wallets = walletRankOrder(data.wallets).map(
    (idx, pos): LeaderboardWalletRow => {
      const { ownerHandle, ...w } = data.wallets[idx];
      const t = ownerHandle
        ? traderByHandle.get(normalizeXHandle(ownerHandle))
        : undefined;
      const owner = t
        ? {
            handle: t.handle,
            name: t.name,
            avatarUrl: t.avatarUrl,
            tier: t.tier,
            kolId: t.kol?.id ?? null,
          }
        : null;
      const rank = pos + 1;
      const baseRank = base?.wallets.get(w.address);
      walletSearch.push(
        `${w.address.toLowerCase()} ${owner ? `${owner.handle} ${owner.name}`.toLowerCase() : ''}`,
      );
      return {
        ...w,
        rank,
        change7d: baseRank === undefined ? null : baseRank - rank,
        owner,
      };
    },
  );

  const walletOrder: Record<WalletSort, number[]> = {
    pnl30: wallets.map((_, i) => i),
    pnlAll: orderBy(wallets, (r) => r.pnlAll),
    winRate: orderBy(wallets, (r) => r.winRate),
  };

  // Sugestões para o admin: um KOL por linha (a melhor posição), maior salto primeiro.
  const seen = new Set<string>();
  const suggestions: LeaderboardSuggestion[] = [];
  for (const r of traders) {
    if (!r.kol || r.kol.tier === r.radarTier || seen.has(r.kol.id)) continue;
    seen.add(r.kol.id);
    suggestions.push({
      kolId: r.kol.id,
      name: r.kol.name,
      handle: r.handle,
      indexTier: r.kol.tier,
      radarTier: r.radarTier,
      score: r.score,
    });
  }
  const gap = (s: LeaderboardSuggestion) =>
    Math.abs(tierIndex(s.radarTier) - tierIndex(s.indexTier));
  suggestions.sort((a, b) => gap(b) - gap(a) || b.score - a.score);

  return {
    takenAt: data.takenAt,
    traders,
    traderSearch,
    traderOrder,
    wallets,
    walletSearch,
    walletOrder,
    tiers,
    suggestions,
  };
}
