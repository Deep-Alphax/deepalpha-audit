import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Copy, CopyDecision, CopyStatus, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { xHandle } from '../ranking/ranking.rules';
import {
  COPY_WALLETS_CHANGED_EVENT,
  COPY_WALLET_PREFIX,
  copyWalletId,
  copyWalletLabel,
  isCopyWalletId,
} from '../tracker/tracker.constants';
import { CopyTradeService } from './copy-trade.service';
import { MAX_WALLET_COPIES, WalletPreviewStats, historyStats, previewStats } from './copy-wallet.rules';
import { CopyWalletsService } from './copy-wallets.service';
import { W1Service, W1View } from './custody/w1.service';
import { CopyConfig } from './engine/copy-config';
import { balanceRecovered } from './engine/copy-engine.rules';
import { CopyPriceService } from './engine/copy-price.service';
import {
  ExecConfig,
  ExecMode,
  execConfigFromEnv,
  filledDecisions,
  isSimulated,
  modeFor,
} from './engine/execution-config';
import { CopyConfigDto, CreateCopyDto } from './dto/copy.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
const SPARK_DAYS = 14;
/** "Quem copia": tamanho máximo da classificação e cache. */
const BOARD_MAX = 2000;
const BOARD_TTL_S = 60;
/** Dica do Deep Score: compara quem exige ≥60 com o resto, se cada grupo tiver amostra. */
const DEEP_SCORE_TIP_MIN = 60;
const TIP_MIN_GROUP = 5;

interface BoardRow {
  copyId: string;
  /** Só no servidor (cache) — nunca sai na resposta. */
  userId: string;
  since: string;
  amountSol: number;
  buyMode: string;
  minDeepScore: number | null;
  resultSol: number | null;
  resultPct: number | null;
}

export interface CopiersBoard {
  count: number;
  avgResultPct: number | null;
  profitable: number;
  losing: number;
  /** "Quem usa Deep Score 60+ … teve resultado N% melhor"; null = sem amostra. */
  tip: { minDeepScore: number; deltaPct: number } | null;
  me: {
    rank: number;
    sinceDays: number;
    amountSol: number;
    buyMode: string;
    resultSol: number | null;
    resultPct: number | null;
  } | null;
  page: number;
  rows: Array<{ rank: number; alias: string; mine: boolean; sinceDays: number; resultPct: number | null }>;
}

/** Iniciais pseudônimas estáveis por copy (não identificam o usuário). */
export function pseudonym(copyId: string): string {
  const h = createHash('sha256').update(`copier:${copyId}`).digest();
  const A = 'ABCDEFGHJKLMNPRSTUVWXYZ';
  return A[h[0] % A.length] + A[h[1] % A.length];
}
/** Decisões que contam como "operou" — cada copy usa só a do modo do seu dono. */
const FILLED: CopyDecision[] = ['COPIED', 'SHADOW'];

export interface KolRef {
  id: string;
  label: string;
  relevance: number;
  avatarUrl: string | null;
}

export interface CopyView {
  id: string;
  kol: KolRef;
  status: CopyStatus;
  stopReason: string | null;
  statusAt: string;
  createdAt: string;
  endedAt: string | null;
  config: CopyConfig;
  /** Realizado + aberto (SOL). null = posição aberta sem preço agora. */
  resultSol: number | null;
  resultPct: number | null;
  todaySol: number;
  trades: number;
  open: number;
}

export interface CopyFeedItem {
  id: string;
  at: string;
  kol: KolRef;
  side: 'BUY' | 'SELL';
  token: { mint: string; symbol: string | null };
  kolQuoteSol: number | null;
  kolMcUsd: number | null;
  kolMultiple: number | null;
  decision: CopyDecision;
  reason: string | null;
  planSol: number | null;
  filledSol: number | null;
  pnlSol: number | null;
}

/** Prévia do "Novo Wallet Copy" (cartão "carteira encontrada"). */
export interface WalletPreview {
  address: string;
  /** KOL do índice dono da carteira; null = carteira avulsa ("No KOL profile"). */
  kol: KolRef | null;
  /** 30d; null = sem swaps em SOL no período ou histórico indisponível. */
  stats: WalletPreviewStats | null;
}

export interface CopyOverview {
  /** Modo efetivo deste usuário — "shadow" = tudo SIMULADO (a tela tem que dizer). */
  mode: ExecMode;
  w1: W1View | null;
  summary: { resultSol: number; resultPct: number | null; todaySol: number; spark: number[] };
  active: CopyView[];
  history: CopyView[];
}

/**
 * Copies do usuário (decisão 2026-10-20): criar/ajustar/pausar/retomar/parar e
 * as leituras da home com copies, do feed "Agora nos seus copies" e do bloco
 * "Seu copy" na 3ª coluna.
 */
@Injectable()
export class CopiesService {
  private readonly logger = new Logger(CopiesService.name);
  private readonly exec: ExecConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly w1: W1Service,
    private readonly prices: CopyPriceService,
    private readonly cache: CacheRedisService,
    private readonly config: ConfigService,
    private readonly stats: CopyTradeService,
    private readonly wallets: CopyWalletsService,
    private readonly events: EventEmitter2,
  ) {
    this.exec = execConfigFromEnv((k) => config.get<string>(k));
  }

  // ───────────────────────────── Gestão ─────────────────────────────

  /**
   * "Novo Wallet Copy" (decisão 2026-10-22): QUALQUER carteira Solana. Carteira
   * de KOL do índice segue pelo KOL (números do Tracker); a avulsa mostra os
   * 30d do Tracker se alguém já a copia, senão do histórico on-chain.
   */
  async resolveAddress(address: string): Promise<WalletPreview> {
    const kolId = await this.presetKolOf(address);
    if (kolId) {
      const kol = (await this.kolRefs([kolId])).get(kolId) ?? null;
      if (kol) return { address, kol, stats: previewStats(await this.stats.statsOf(kolId), false) };
    }
    await this.wallets.assertCopyable(address);
    const id = copyWalletId(address);
    const tracked = await this.prisma.getReadClient().trackerWallet.findFirst({
      where: { chainType: 'SOLANA', address, kolId: id },
      select: { kolId: true },
    });
    if (tracked) return { address, kol: null, stats: previewStats(await this.stats.statsOf(id), false) };
    const h = await this.wallets.history(address);
    return { address, kol: null, stats: h ? historyStats(h.swaps, new Date(), h.partial) : null };
  }

  async create(userId: string, dto: CreateCopyDto): Promise<CopyView> {
    const config = checkConfig(dto.config);
    // `kolId: "wallet:<addr>"` vale como endereço colado (mesmas checagens).
    const address = dto.address ?? (dto.kolId && isCopyWalletId(dto.kolId) ? dto.kolId.slice(COPY_WALLET_PREFIX.length) : null);
    let kolId = address ? null : (dto.kolId ?? null);
    let label: string | null = null;
    if (address) {
      kolId = await this.presetKolOf(address);
      if (!kolId) {
        await this.wallets.assertCopyable(address);
        kolId = copyWalletId(address);
        label = copyWalletLabel(address);
      }
    }
    if (!kolId) throw new BadRequestException('Pick a KOL or paste a wallet address.');
    if (!label) {
      const kol = (await this.kolRefs([kolId])).get(kolId);
      if (!kol) throw new NotFoundException('KOL not found');
      label = kol.label;
    }

    const db = this.prisma.getWriteClient();
    const existing = await db.copy.findFirst({ where: { userId, kolId, status: { not: 'ENDED' } }, select: { id: true } });
    if (existing) throw new ConflictException('You already copy this wallet.');
    if (isCopyWalletId(kolId)) {
      const own = await db.copy.count({
        where: { userId, kolId: { startsWith: COPY_WALLET_PREFIX }, status: { not: 'ENDED' } },
      });
      if (own >= MAX_WALLET_COPIES) {
        throw new BadRequestException(`You can copy up to ${MAX_WALLET_COPIES} wallets outside the KOL index.`);
      }
    }

    await this.w1.ensure(userId);
    const copy = await db.copy.create({
      data: { userId, kolId, label, config: config as unknown as Prisma.InputJsonValue },
    });
    if (isCopyWalletId(kolId)) this.startTracking(kolId);
    return (await this.views(userId, [copy]))[0];
  }

  /**
   * Carteira avulsa nova: o Tracker passa a observá-la (webhook) e os 30d do
   * histórico entram no Tracker para a 3ª coluna. Fora do request: o copy já
   * existe; se o backfill falhar, o detalhe só começa vazio.
   */
  private startTracking(kolId: string): void {
    this.events.emit(COPY_WALLETS_CHANGED_EVENT);
    const address = kolId.slice(COPY_WALLET_PREFIX.length);
    this.wallets
      .backfill(kolId, address)
      .then((n) => n && this.logger.log(`Wallet Copy: ${n} swaps de ${address} no Tracker.`))
      .catch((e: any) => this.logger.warn(`Wallet Copy: backfill de ${address} falhou: ${e?.message}`));
  }

  /** KOL do índice dono da carteira (ignora as avulsas já observadas). */
  private async presetKolOf(address: string): Promise<string | null> {
    const tw = await this.prisma.getReadClient().trackerWallet.findFirst({
      where: { chainType: 'SOLANA', address, kolId: { not: { startsWith: COPY_WALLET_PREFIX } } },
      select: { kolId: true },
    });
    return tw?.kolId ?? null;
  }

  async update(userId: string, copyId: string, cfg: CopyConfigDto): Promise<CopyView> {
    const copy = await this.mine(userId, copyId);
    if (copy.status === 'ENDED') throw new BadRequestException('This copy has ended.');
    const updated = await this.prisma.getWriteClient().copy.update({
      where: { id: copy.id },
      data: { config: checkConfig(cfg) as unknown as Prisma.InputJsonValue },
    });
    return (await this.views(userId, [updated]))[0];
  }

  async pause(userId: string, copyId: string): Promise<CopyView> {
    const copy = await this.mine(userId, copyId);
    if (copy.status === 'ENDED') throw new BadRequestException('This copy has ended.');
    return this.setStatus(userId, copy, 'PAUSED', null);
  }

  /**
   * Retomar: PAUSADO volta a ATIVO; PARADO por perda volta (o usuário decide);
   * PARADO por saldo só volta com saldo (senão a próxima compra pararia de novo).
   */
  async resume(userId: string, copyId: string): Promise<CopyView> {
    const copy = await this.mine(userId, copyId);
    if (copy.status === 'ENDED') throw new BadRequestException('This copy has ended.');
    if (copy.status === 'STOPPED' && copy.stopReason === 'LOW_BALANCE') {
      const w = await this.w1.walletOf(userId);
      const bal = w ? await this.w1.balanceSol(w.address, true) : null;
      if (bal == null || !balanceRecovered(copy.config as unknown as CopyConfig, bal)) {
        throw new BadRequestException('Deposit SOL to your W1 to resume this copy.');
      }
    }
    return this.setStatus(userId, copy, 'ACTIVE', null);
  }

  async end(userId: string, copyId: string): Promise<CopyView> {
    const copy = await this.mine(userId, copyId);
    if (copy.status === 'ENDED') return (await this.views(userId, [copy]))[0];
    return this.setStatus(userId, copy, 'ENDED', null);
  }

  private async setStatus(userId: string, copy: Copy, status: CopyStatus, stopReason: null): Promise<CopyView> {
    const updated = await this.prisma.getWriteClient().copy.update({
      where: { id: copy.id },
      data: { status, stopReason, statusAt: new Date(), endedAt: status === 'ENDED' ? new Date() : null },
    });
    // Último copy da carteira avulsa encerrado → o Tracker deixa de observá-la.
    if (status === 'ENDED' && isCopyWalletId(copy.kolId)) this.events.emit(COPY_WALLETS_CHANGED_EVENT);
    return (await this.views(userId, [updated]))[0];
  }

  private async mine(userId: string, copyId: string): Promise<Copy> {
    const copy = await this.prisma.getReadClient().copy.findFirst({ where: { id: copyId, userId } });
    if (!copy) throw new NotFoundException('Copy not found');
    return copy;
  }

  // ───────────────────────────── Leitura ─────────────────────────────

  async overview(userId: string): Promise<CopyOverview> {
    const db = this.prisma.getReadClient();
    const [copies, w1] = await Promise.all([
      db.copy.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.w1.get(userId),
    ]);
    const views = await this.views(userId, copies);
    const live = views.filter((v) => v.status !== 'ENDED');
    const mode = modeFor(this.exec, userId);
    const totalCost = await this.totalCost(copies.map((c) => c.id), mode);
    const resultSol = round(views.reduce((s, v) => s + (v.resultSol ?? 0), 0));

    return {
      mode,
      w1,
      summary: {
        resultSol,
        resultPct: totalCost > 0 ? round((resultSol / totalCost) * 100, 1) : null,
        todaySol: round(views.reduce((s, v) => s + v.todaySol, 0)),
        spark: await this.spark(copies.map((c) => c.id), mode),
      },
      active: live,
      history: views.filter((v) => v.status === 'ENDED').slice(0, 20),
    };
  }

  async feed(userId: string, page = 1, pageSize = 10): Promise<{ items: CopyFeedItem[]; total: number; page: number }> {
    const db = this.prisma.getReadClient();
    const where = { userId, trigger: 'KOL_TRADE' as const };
    const [rows, total] = await Promise.all([
      db.copyEvent.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { copy: { select: { kolId: true, label: true } } },
      }),
      db.copyEvent.count({ where }),
    ]);
    const [kols, symbols] = await Promise.all([
      this.kolRefs([...new Set(rows.map((r) => r.copy.kolId))]),
      this.symbols(rows.map((r) => r.mint)),
    ]);
    return {
      page,
      total,
      items: rows.map((r) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        kol: kols.get(r.copy.kolId) ?? { id: r.copy.kolId, label: r.copy.label, relevance: 0, avatarUrl: null },
        side: r.side,
        token: { mint: r.mint, symbol: symbols.get(r.mint) ?? null },
        kolQuoteSol: num(r.kolQuoteSol),
        kolMcUsd: num(r.kolMcUsd),
        kolMultiple: num(r.kolMultiple),
        decision: r.decision,
        reason: r.reason,
        planSol: num(r.planSol),
        filledSol: num(r.filledSol),
        pnlSol: num(r.pnlSol),
      })),
    };
  }

  /** Bloco "Seu copy" da 3ª coluna + o que aconteceu com você em cada ação do KOL. */
  async forKol(userId: string, kolId: string) {
    const db = this.prisma.getReadClient();
    const copy =
      (await db.copy.findFirst({ where: { userId, kolId, status: { not: 'ENDED' } } })) ??
      (await db.copy.findFirst({ where: { userId, kolId }, orderBy: { endedAt: 'desc' } }));
    if (!copy) return { mode: modeFor(this.exec, userId), copy: null, events: [] };
    const [view] = await this.views(userId, [copy]);
    const events = await db.copyEvent.findMany({
      where: { copyId: copy.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        sourceId: true,
        side: true,
        decision: true,
        reason: true,
        planSol: true,
        filledSol: true,
        pnlSol: true,
        createdAt: true,
      },
    });
    return {
      mode: modeFor(this.exec, userId),
      copy: view,
      events: events.map((e) => ({
        sourceId: e.sourceId,
        side: e.side,
        decision: e.decision,
        reason: e.reason,
        planSol: num(e.planSol),
        filledSol: num(e.filledSol),
        pnlSol: num(e.pnlSol),
        at: e.createdAt.toISOString(),
      })),
    };
  }

  /** Quantos usuários copiam cada KOL (cards "N copiam" e aba "Quem copia"). */
  async copiers(kolIds?: string[]): Promise<Map<string, number>> {
    const rows = await this.prisma.getReadClient().copy.groupBy({
      by: ['kolId'],
      where: { status: { not: 'ENDED' }, ...(kolIds ? { kolId: { in: kolIds } } : {}) },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.kolId, r._count._all]));
  }

  /**
   * Aba "Quem copia" (decisão 2026-10-20: ANÔNIMO). Resumo de quem copia o
   * KOL, a dica do Deep Score e o ranking por resultado. Os outros saem só
   * com posição, iniciais pseudônimas (hash do copy), dias copiando e % —
   * nunca @, id de usuário ou valor em SOL. Só a linha do próprio usuário
   * traz valor por compra e resultado em SOL.
   */
  async copiersOf(userId: string, kolId: string, page = 1, pageSize = 10): Promise<CopiersBoard> {
    const board = await this.board(kolId);
    const rows = board.rows;
    const withPct = rows.filter((r) => r.resultPct != null);
    const avg = (list: BoardRow[]) =>
      list.length ? list.reduce((s, r) => s + (r.resultPct ?? 0), 0) / list.length : null;

    const safe = withPct.filter((r) => (r.minDeepScore ?? 0) >= DEEP_SCORE_TIP_MIN);
    const rest = withPct.filter((r) => (r.minDeepScore ?? 0) < DEEP_SCORE_TIP_MIN);
    const safeAvg = avg(safe);
    const restAvg = avg(rest);
    const tip =
      safe.length >= TIP_MIN_GROUP && rest.length >= TIP_MIN_GROUP && safeAvg != null && restAvg != null
        ? { minDeepScore: DEEP_SCORE_TIP_MIN, deltaPct: Math.round(safeAvg - restAvg) }
        : null;

    const now = Date.now();
    const days = (iso: string) => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY_MS));
    const mineIdx = rows.findIndex((r) => r.userId === userId);
    const mine = mineIdx >= 0 ? rows[mineIdx] : null;
    const start = (page - 1) * pageSize;

    return {
      count: rows.length,
      avgResultPct: avg(withPct) != null ? round(avg(withPct)!, 1) : null,
      profitable: rows.filter((r) => (r.resultSol ?? 0) > 0).length,
      losing: rows.filter((r) => (r.resultSol ?? 0) < 0).length,
      tip,
      me: mine
        ? {
            rank: mineIdx + 1,
            sinceDays: days(mine.since),
            amountSol: mine.amountSol,
            buyMode: mine.buyMode,
            resultSol: mine.resultSol,
            resultPct: mine.resultPct,
          }
        : null,
      page,
      rows: rows.slice(start, start + pageSize).map((r, i) => ({
        rank: start + i + 1,
        alias: pseudonym(r.copyId),
        mine: r.userId === userId,
        sinceDays: days(r.since),
        resultPct: r.resultPct,
      })),
    };
  }

  /** Classificação do KOL (todos os copies não encerrados), 60 s em cache. */
  private async board(kolId: string): Promise<{ rows: BoardRow[] }> {
    const key = `copytrade:copiers:v1:${kolId}`;
    const hit = await this.cache.getJson<{ rows: BoardRow[] }>(key);
    if (hit) return hit;
    const copies = await this.prisma.getReadClient().copy.findMany({
      where: { kolId, status: { not: 'ENDED' } },
      take: BOARD_MAX,
    });
    const views = await this.views('', copies);
    const rows: BoardRow[] = views
      .map((v, i) => ({
        copyId: v.id,
        userId: copies[i].userId,
        since: v.createdAt,
        amountSol: v.config.buy.amountSol,
        buyMode: v.config.buy.mode,
        minDeepScore: v.config.protection.minDeepScore,
        resultSol: v.resultSol,
        resultPct: v.resultPct,
      }))
      .sort((a, b) => (b.resultSol ?? -Infinity) - (a.resultSol ?? -Infinity) || (a.copyId < b.copyId ? -1 : 1));
    const out = { rows };
    await this.cache.setJson(key, out, BOARD_TTL_S);
    return out;
  }

  // ───────────────────────────── Montagem ─────────────────────────────

  private async views(userId: string, copies: Copy[]): Promise<CopyView[]> {
    if (!copies.length) return [];
    const db = this.prisma.getReadClient();
    const ids = copies.map((c) => c.id);
    const since = new Date(Date.now() - DAY_MS);
    const [sums, today, positions, kols] = await Promise.all([
      db.copyEvent.groupBy({
        by: ['copyId', 'side', 'decision'],
        where: { copyId: { in: ids }, decision: { in: FILLED } },
        _sum: { filledSol: true, pnlSol: true },
        _count: { _all: true },
      }),
      db.copyEvent.groupBy({
        by: ['copyId', 'decision'],
        where: { copyId: { in: ids }, decision: { in: FILLED }, side: 'SELL', executedAt: { gte: since } },
        _sum: { pnlSol: true },
      }),
      db.copyPosition.findMany({ where: { copyId: { in: ids }, closedAt: null } }),
      this.kolRefs([...new Set(copies.map((c) => c.kolId))]),
    ]);
    const values = await this.prices.valueSol(positions.map((p) => ({ mint: p.mint, rawTokens: p.tokens.toFixed(0) })));

    return copies.map((c) => {
      // Modo do DONO do copy: shadow vê só o simulado; live, só o real.
      const mode = modeFor(this.exec, c.userId);
      const filled = filledDecisions(mode)[0];
      const simulated = isSimulated(mode);
      const mine = sums.filter((s) => s.copyId === c.id && s.decision === filled);
      const buys = mine.find((s) => s.side === 'BUY');
      const sells = mine.find((s) => s.side === 'SELL');
      const realized = num(sells?._sum.pnlSol) ?? 0;
      const cost = num(buys?._sum.filledSol) ?? 0;
      let unrealized = 0;
      let unpriced = false;
      positions.forEach((p, i) => {
        if (p.copyId !== c.id || p.simulated !== simulated) return;
        const v = values[i];
        if (v == null) unpriced = true;
        else unrealized += v - Number(p.costSol);
      });
      const result = unpriced ? null : round(realized + unrealized);
      return {
        id: c.id,
        kol: kols.get(c.kolId) ?? { id: c.kolId, label: c.label, relevance: 0, avatarUrl: null },
        status: c.status,
        stopReason: c.stopReason,
        statusAt: c.statusAt.toISOString(),
        createdAt: c.createdAt.toISOString(),
        endedAt: c.endedAt?.toISOString() ?? null,
        config: c.config as unknown as CopyConfig,
        resultSol: result,
        resultPct: result != null && cost > 0 ? round((result / cost) * 100, 1) : null,
        todaySol: round(num(today.find((t) => t.copyId === c.id && t.decision === filled)?._sum.pnlSol) ?? 0),
        trades: (buys?._count._all ?? 0) + (sells?._count._all ?? 0),
        open: positions.filter((p) => p.copyId === c.id && p.simulated === simulated).length,
      };
    });
  }

  private async totalCost(copyIds: string[], mode: ExecMode): Promise<number> {
    if (!copyIds.length) return 0;
    const r = await this.prisma.getReadClient().copyEvent.aggregate({
      where: { copyId: { in: copyIds }, side: 'BUY', decision: { in: filledDecisions(mode) } },
      _sum: { filledSol: true },
    });
    return num(r._sum.filledSol) ?? 0;
  }

  /** Resultado realizado acumulado por dia (14 pontos) — o mini gráfico de "Seus copies". */
  private async spark(copyIds: string[], mode: ExecMode): Promise<number[]> {
    const days = new Array<number>(SPARK_DAYS).fill(0);
    if (!copyIds.length) return days;
    const start = Date.now() - SPARK_DAYS * DAY_MS;
    const rows = await this.prisma.getReadClient().copyEvent.findMany({
      where: { copyId: { in: copyIds }, side: 'SELL', decision: { in: filledDecisions(mode) }, executedAt: { gte: new Date(start) } },
      select: { executedAt: true, pnlSol: true },
    });
    for (const r of rows) {
      const d = Math.min(SPARK_DAYS - 1, Math.floor((r.executedAt!.getTime() - start) / DAY_MS));
      days[d] += Number(r.pnlSol ?? 0);
    }
    let acc = 0;
    return days.map((d) => round((acc += d)));
  }

  private async kolRefs(ids: string[]): Promise<Map<string, KolRef>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.getReadClient().$queryRaw<
      Array<{ id: string; name: string; twitter: string; telegramHandle: string; discordHandle: string; relevance: number; hasAvatar: boolean; updatedAt: Date }>
    >`SELECT k."id", k."name", k."twitter", k."telegramHandle", k."discordHandle", k."relevance",
             (k."avatar" IS NOT NULL AND k."avatar" <> '') AS "hasAvatar", k."updatedAt"
        FROM "KolPreset" k WHERE k."id" = ANY(${ids}::text[]) AND k."deletedAt" IS NULL`;
    const api = (this.config.get<string>('API_PUBLIC_URL') || 'http://localhost:3333').replace(/\/$/, '');
    return new Map(
      rows.map((r) => {
        const handle = xHandle(r.twitter) ?? (r.telegramHandle || r.discordHandle || null);
        return [
          r.id,
          {
            id: r.id,
            label: handle ? `@${handle}` : r.name,
            relevance: r.relevance,
            avatarUrl: r.hasAvatar
              ? `${api}/api/v1/copy-trade/avatar/${encodeURIComponent(r.id)}?v=${r.updatedAt.getTime()}`
              : null,
          },
        ];
      }),
    );
  }

  private async symbols(mints: string[]): Promise<Map<string, string | null>> {
    const uniq = [...new Set(mints)];
    if (!uniq.length) return new Map();
    const rows = await this.prisma.getReadClient().trackerToken.findMany({
      where: { chain: 'SOLANA', mint: { in: uniq } },
      select: { mint: true, symbol: true },
    });
    return new Map(rows.map((r) => [r.mint, r.symbol]));
  }
}

/**
 * Regras entre campos que o DTO não expressa: metas coerentes com o modo,
 * lucro positivo, perda negativa, MC mínimo ≤ máximo.
 */
export function checkConfig(c: CopyConfigDto): CopyConfig {
  if (c.sell.mode === 'targets' && !c.sell.targets.length) {
    throw new BadRequestException('Add at least one target or pick another sell mode.');
  }
  for (const t of c.sell.targets) {
    if (t.kind === 'profit' && !(t.atPct > 0)) throw new BadRequestException('Profit targets must be above 0%.');
    if (t.kind === 'loss' && !(t.atPct < 0)) throw new BadRequestException('Loss limits must be below 0%.');
  }
  const f = c.filters;
  if (f.mcMinUsd != null && f.mcMaxUsd != null && f.mcMinUsd > f.mcMaxUsd) {
    throw new BadRequestException('Minimum market cap is above the maximum.');
  }
  return { ...c, v: 1 } as CopyConfig;
}

function num(v: Prisma.Decimal | number | null | undefined): number | null {
  return v == null ? null : Number(v);
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
