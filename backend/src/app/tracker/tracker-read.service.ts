import { Injectable } from '@nestjs/common';
import { Chain, FeedPlatform, Prisma, TradeSide } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { TrackerWalletsService } from './tracker-wallets.service';
import { NON_GROUP_PLATFORMS } from '../feed/feed-access.service';
import { TrackerFeedQueryDto } from './dto/tracker.dto';
import {
  CALL_RELATION_WINDOW_MS,
  COPY_WALLET_PREFIX,
  CONFLUENCE_MIN_WALLETS,
  copyWalletLabel,
  isCopyWalletId,
  CONFLUENCE_WINDOW_MS,
  HITS_HISTORY,
  LIVE_WINDOW_MS,
  MULTI_BUY_MIN_WALLETS,
  MULTI_BUY_WINDOW_MS,
  NET_FLOW_WINDOW_MS,
  SOURCE_PERIODS,
  SOURCES_MIN_CALLS,
  SourcePeriod,
} from './tracker.constants';
import type {
  ConfluenceItem,
  DiscoveryItem,
  MultiBuyItem,
  NetFlowItem,
  ThreadStatus,
  TopSourceItem,
  TrackerFeedItem,
  TrackerFeedPage,
  TrackerFilterOptions,
  TrackerTokenView,
  TrackerTradeView,
} from './tracker.types';

const DEFAULT_LIMIT = 20;
const TRADES_PER_CARD = 4;
/** Cache das leituras GLOBAIS (iguais para todo PRO): uma consulta serve todos. */
const FEED_TTL_S = 5;
const PANEL_TTL_S = 15;
const SOURCES_TTL_S = 300;
const DISCOVERY_TTL_S = 120;

const n = (v: Prisma.Decimal | number | bigint | null | undefined): number | null =>
  v == null ? null : Number(v);
const tokenKey = (chain: Chain, mint: string) => `${chain}:${mint}`;

/** Score 0–10 da confluência (decisão 2026-10-01): carteiras, rank e rapidez. */
export function confluenceScore(
  distinctWallets: number,
  avgRelevance: number,
  secondsToThird: number | null,
): number {
  const wallets = Math.min(distinctWallets / 8, 1) * 4;
  const rank = Math.max(0, Math.min(avgRelevance, 100)) / 100 * 3;
  const speed =
    secondsToThird == null ? 0 : secondsToThird <= 300 ? 3 : secondsToThird <= 900 ? 2 : secondsToThird <= 1800 ? 1 : 0;
  return Math.round(Math.min(10, wallets + rank + speed));
}

/** Status do card a partir dos trades e da call (ver `ThreadStatus`). */
export function threadStatus(
  trades: Array<{ side: TradeSide; at: Date; isStrike: boolean }>,
  callAt: Date | null,
): ThreadStatus {
  if (trades.some((t) => t.isStrike)) return 'strike';
  if (!trades.length) return 'talk_only';
  const buys = trades.filter((t) => t.side === TradeSide.BUY);
  const sells = trades.filter((t) => t.side === TradeSide.SELL);
  if (!callAt) {
    if (buys.length && sells.length) return 'bought_sold';
    return buys.length ? 'silent_buy' : 'sold_after';
  }
  const boughtBefore = buys.some((t) => t.at < callAt);
  const soldAfter = sells.some((t) => t.at >= callAt);
  if (boughtBefore) return soldAfter ? 'bought_sold' : 'bought_before';
  if (buys.length) return 'entered_after';
  return 'sold_after';
}

/**
 * Leituras do Tracker. Tudo aqui é GLOBAL (mesmo resultado para todo PRO),
 * exceto o "seguindo" do Discovery — por isso as leituras pesadas passam por
 * um cache curto no Redis: com N usuários na tela, o banco vê ~1 consulta por
 * TTL, não N.
 */
@Injectable()
export class TrackerReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly wallets: TrackerWalletsService,
  ) {}

  // ─────────────────────────────── Feed ───────────────────────────────

  async feed(q: TrackerFeedQueryDto): Promise<TrackerFeedPage> {
    const key = `tracker:feed:${createHash('sha1').update(JSON.stringify(q)).digest('hex')}`;
    return this.cached(key, FEED_TTL_S, () => this.loadFeed(q));
  }

  private async loadFeed(q: TrackerFeedQueryDto): Promise<TrackerFeedPage> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const where: Prisma.TrackerThreadWhereInput = {};
    if (q.chain) where.chain = q.chain;
    // Carteira avulsa do Wallet Copy só aparece quando pedida pelo id (linha do
    // tempo dela no Copy Trade); o feed geral do Tracker é só de KOL.
    where.kolId = q.kols ? { in: q.kols.split(',') } : { not: { startsWith: COPY_WALLET_PREFIX } };
    if (q.minUsd) where.maxUsd = { gte: q.minUsd };
    if (q.event === 'buys') where.hasBuy = true;
    if (q.event === 'sells') where.hasSell = true;
    if (q.event === 'calls') where.callMessageId = { not: null };
    if (q.event === 'strikes') where.isStrike = true;
    if (q.source) {
      const i = q.source.indexOf(':');
      where.callPlatform = q.source.slice(0, i) as FeedPlatform;
      where.callGroup = q.source.slice(i + 1);
    }
    if (q.cursor) {
      const [iso, id] = q.cursor.split('|');
      const at = new Date(iso);
      where.OR = [{ lastActivityAt: { lt: at } }, { lastActivityAt: at, id: { lt: id } }];
    }

    const threads = await this.prisma.getReadClient().trackerThread.findMany({
      where,
      orderBy: [{ lastActivityAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = threads.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      threads.length > limit && last ? `${last.lastActivityAt.toISOString()}|${last.id}` : null;
    if (!page.length) return { items: [], nextCursor };

    const db = this.prisma.getReadClient();
    const kolIds = page.map((t) => t.kolId);
    const chains = page.map((t) => t.chain);
    const mints = page.map((t) => t.mint);
    const msgIds = page.map((t) => t.callMessageId).filter((v): v is string => !!v);

    const [tokens, messages, trades, totals] = await Promise.all([
      this.tokens(page),
      msgIds.length
        ? db.capturedMessage.findMany({
            where: { id: { in: msgIds } },
            select: { id: true, text: true, platform: true, guildName: true, createdAt: true },
          })
        : Promise.resolve([]),
      db.$queryRaw<
        Array<{
          id: string;
          kolId: string;
          chain: Chain;
          mint: string;
          side: TradeSide;
          quoteSymbol: string;
          quoteAmount: Prisma.Decimal;
          usdValue: Prisma.Decimal;
          mcUsd: Prisma.Decimal | null;
          blockTime: Date;
          isStrike: boolean;
          medianMultiple: Prisma.Decimal | null;
          balancePct: Prisma.Decimal | null;
          largest30d: boolean;
        }>
      >`
        SELECT * FROM (
          SELECT t."id", t."kolId", t."chain", t."mint", t."side", t."quoteSymbol",
                 t."quoteAmount", t."usdValue", t."mcUsd", t."blockTime", t."isStrike",
                 t."medianMultiple", t."balancePct", t."largest30d",
                 ROW_NUMBER() OVER (PARTITION BY t."kolId", t."chain", t."mint"
                                    ORDER BY t."blockTime" DESC) AS rn
            FROM "TrackerTrade" t
            JOIN UNNEST(${kolIds}::text[], ${chains}::"Chain"[], ${mints}::text[]) AS k(kol, chain, mint)
              ON t."kolId" = k.kol AND t."chain" = k.chain AND t."mint" = k.mint
        ) x WHERE x.rn <= ${TRADES_PER_CARD}`,
      db.$queryRaw<
        Array<{
          kolId: string;
          chain: Chain;
          mint: string;
          buyUsd: Prisma.Decimal;
          sellUsd: Prisma.Decimal;
          buyQty: Prisma.Decimal;
          sellQty: Prisma.Decimal;
        }>
      >`
        SELECT t."kolId", t."chain", t."mint",
               SUM(CASE WHEN t."side" = 'BUY' THEN t."usdValue" ELSE 0 END) AS "buyUsd",
               SUM(CASE WHEN t."side" = 'SELL' THEN t."usdValue" ELSE 0 END) AS "sellUsd",
               SUM(CASE WHEN t."side" = 'BUY' THEN t."tokenAmount" ELSE 0 END) AS "buyQty",
               SUM(CASE WHEN t."side" = 'SELL' THEN t."tokenAmount" ELSE 0 END) AS "sellQty"
          FROM "TrackerTrade" t
          JOIN UNNEST(${kolIds}::text[], ${chains}::"Chain"[], ${mints}::text[]) AS k(kol, chain, mint)
            ON t."kolId" = k.kol AND t."chain" = k.chain AND t."mint" = k.mint
         GROUP BY t."kolId", t."chain", t."mint"`,
    ]);

    const strikeKols = [...new Set(trades.filter((t) => t.isStrike).map((t) => t.kolId))];
    const hits = strikeKols.length ? await this.hitsHistory(strikeKols) : new Map<string, boolean[]>();

    const msgById = new Map(messages.map((m) => [m.id, m]));
    const tradesBy = new Map<string, typeof trades>();
    for (const t of trades) {
      const k = `${t.kolId}|${t.chain}|${t.mint}`;
      const list = tradesBy.get(k) ?? [];
      list.push(t);
      tradesBy.set(k, list);
    }
    const totalsBy = new Map(totals.map((t) => [`${t.kolId}|${t.chain}|${t.mint}`, t]));

    const items: TrackerFeedItem[] = [];
    for (const th of page) {
      const kol =
        this.wallets.kol(th.kolId) ??
        (isCopyWalletId(th.kolId)
          ? { id: th.kolId, name: copyWalletLabel(th.kolId), relevance: 0, handle: null, types: [] }
          : null);
      if (!kol) continue; // KOL saiu do preset
      const key = `${th.kolId}|${th.chain}|${th.mint}`;
      const token = tokens.get(tokenKey(th.chain, th.mint)) ?? this.bareToken(th.chain, th.mint);
      const msg = th.callMessageId ? msgById.get(th.callMessageId) : undefined;
      const callAt = th.callAt ?? null;
      const rows = (tradesBy.get(key) ?? []).sort((a, b) => a.blockTime.getTime() - b.blockTime.getTime());

      const tradeViews: TrackerTradeView[] = rows.map((t) => {
        const diff = callAt ? t.blockTime.getTime() - callAt.getTime() : null;
        return {
          id: t.id,
          side: t.side,
          quoteSymbol: t.quoteSymbol,
          quoteAmount: Number(t.quoteAmount),
          usdValue: Number(t.usdValue),
          mcUsd: n(t.mcUsd),
          at: t.blockTime.toISOString(),
          relation:
            diff != null && Math.abs(diff) <= CALL_RELATION_WINDOW_MS
              ? { kind: diff < 0 ? 'before' : 'after', minutes: Math.max(1, Math.round(Math.abs(diff) / 60_000)) }
              : null,
        };
      });

      const strikeRow = [...rows].reverse().find((t) => t.isStrike);
      const tot = totalsBy.get(key);
      let pnlUsd: number | null = null;
      if (tot) {
        const held = Math.max(0, Number(tot.buyQty) - Number(tot.sellQty));
        const price = tokens.get(tokenKey(th.chain, th.mint))?.priceUsd ?? null;
        if (held === 0 || price != null) {
          pnlUsd = Math.round(Number(tot.sellUsd) - Number(tot.buyUsd) + held * (price ?? 0));
        }
      }

      items.push({
        id: th.id,
        status: threadStatus(
          rows.map((r) => ({ side: r.side, at: r.blockTime, isStrike: r.isStrike })),
          callAt,
        ),
        kol: { id: kol.id, name: kol.name, handle: kol.handle, relevance: kol.relevance },
        token: { chain: token.chain, mint: token.mint, symbol: token.symbol, name: token.name, imageUrl: token.imageUrl, mcUsd: token.mcUsd },
        call:
          msg && callAt
            ? {
                messageId: msg.id,
                // O card mostra um balão curto; o texto inteiro fica no Radar.
                text: msg.text.slice(0, 600),
                platform: msg.platform,
                group: th.callGroup ?? msg.guildName,
                at: callAt.toISOString(),
              }
            : null,
        trades: tradeViews,
        pnlUsd,
        strike: strikeRow
          ? {
              medianMultiple: Number(strikeRow.medianMultiple ?? 0),
              balancePct: n(strikeRow.balancePct),
              largest30d: strikeRow.largest30d,
              hits: hits.get(th.kolId) ?? [],
            }
          : null,
        lastActivityAt: th.lastActivityAt.toISOString(),
      });
    }
    return { items, nextCursor };
  }

  /** Últimas compras RESOLVIDAS de cada KOL (mais antiga → mais nova). */
  private async hitsHistory(kolIds: string[]): Promise<Map<string, boolean[]>> {
    const rows = await this.prisma.getReadClient().$queryRaw<
      Array<{ kolId: string; hit: boolean; blockTime: Date }>
    >`
      SELECT "kolId", "hit", "blockTime" FROM (
        SELECT "kolId", "hit", "blockTime",
               ROW_NUMBER() OVER (PARTITION BY "kolId" ORDER BY "blockTime" DESC) AS rn
          FROM "TrackerTrade"
         WHERE "kolId" = ANY(${kolIds}::text[]) AND "side" = 'BUY' AND "hit" IS NOT NULL
      ) x WHERE x.rn <= ${HITS_HISTORY}
      ORDER BY "blockTime" ASC`;
    const out = new Map<string, boolean[]>();
    for (const r of rows) {
      const list = out.get(r.kolId) ?? [];
      list.push(r.hit);
      out.set(r.kolId, list);
    }
    return out;
  }

  // ─────────────────────────────── Painéis ───────────────────────────────

  async confluence(): Promise<ConfluenceItem[]> {
    return this.cached('tracker:confluence', PANEL_TTL_S, async () => {
      const since = new Date(Date.now() - CONFLUENCE_WINDOW_MS);
      const groups = await this.buyGroups(since, CONFLUENCE_MIN_WALLETS);
      const tokens = await this.tokens(groups);
      const now = Date.now();
      const items = groups.map((g): ConfluenceItem => {
        const distinct = [...new Set(g.kols)];
        const rel = distinct.map((id) => this.wallets.kol(id)?.relevance ?? 0);
        const avg = rel.reduce((a, b) => a + b, 0) / Math.max(rel.length, 1);
        const third = this.nthDistinctTime(g.kols, g.times, 3);
        const tok = tokens.get(tokenKey(g.chain, g.mint));
        const firstPrice = n(g.firstPrice);
        return {
          token: this.tokenView(g.chain, g.mint, tok),
          score: confluenceScore(
            distinct.length,
            avg,
            third ? (third.getTime() - g.firstAt.getTime()) / 1000 : null,
          ),
          wallets: distinct.length,
          changeSinceFirst:
            tok?.priceUsd != null && firstPrice ? tok.priceUsd / firstPrice - 1 : null,
          firstBuyAt: g.firstAt.toISOString(),
          live: now - g.lastAt.getTime() <= LIVE_WINDOW_MS,
        };
      });
      return items.sort((a, b) => b.score - a.score || b.wallets - a.wallets).slice(0, 20);
    });
  }

  async multiBuys(): Promise<MultiBuyItem[]> {
    return this.cached('tracker:multibuys', PANEL_TTL_S, async () => {
      const since = new Date(Date.now() - MULTI_BUY_WINDOW_MS);
      const groups = await this.buyGroups(since, MULTI_BUY_MIN_WALLETS);
      const tokens = await this.tokens(groups);
      return groups.map((g): MultiBuyItem => {
        const distinct = [...new Set(g.kols)];
        return {
          token: this.tokenView(g.chain, g.mint, tokens.get(tokenKey(g.chain, g.mint))),
          wallets: distinct.length,
          kols: distinct.map((id) => {
            const k = this.wallets.kol(id);
            return { id, name: k?.name ?? id, relevance: k?.relevance ?? 0 };
          }),
          buyUsd: Math.round(Number(g.buyUsd)),
          lastBuyAt: g.lastAt.toISOString(),
        };
      });
    });
  }

  async netFlows(): Promise<NetFlowItem[]> {
    return this.cached('tracker:netflows', PANEL_TTL_S, async () => {
      const since = new Date(Date.now() - NET_FLOW_WINDOW_MS);
      const rows = await this.prisma.getReadClient().$queryRaw<
        Array<{ chain: Chain; mint: string; buyUsd: Prisma.Decimal; sellUsd: Prisma.Decimal; wallets: bigint }>
      >`
        SELECT "chain", "mint",
               SUM(CASE WHEN "side" = 'BUY' THEN "usdValue" ELSE 0 END) AS "buyUsd",
               SUM(CASE WHEN "side" = 'SELL' THEN "usdValue" ELSE 0 END) AS "sellUsd",
               COUNT(DISTINCT "kolId") AS "wallets"
          FROM "TrackerTrade"
         WHERE "blockTime" >= ${since} AND "kolId" NOT LIKE ${`${COPY_WALLET_PREFIX}%`}
         GROUP BY "chain", "mint"
         ORDER BY ABS(SUM(CASE WHEN "side" = 'BUY' THEN "usdValue" ELSE -"usdValue" END)) DESC
         LIMIT 30`;
      const tokens = await this.tokens(rows);
      return rows.map((r) => {
        const buy = Number(r.buyUsd);
        const sell = Number(r.sellUsd);
        return {
          token: this.tokenView(r.chain, r.mint, tokens.get(tokenKey(r.chain, r.mint))),
          buyUsd: Math.round(buy),
          sellUsd: Math.round(sell),
          netUsd: Math.round(buy - sell),
          wallets: Number(r.wallets),
        };
      });
    });
  }

  async topSources(period: SourcePeriod): Promise<TopSourceItem[]> {
    return this.cached(`tracker:sources:${period}`, SOURCES_TTL_S, async () => {
      const since = new Date(Date.now() - SOURCE_PERIODS[period] * 86_400_000);
      const rows = await this.prisma.getReadClient().$queryRaw<
        Array<{
          platform: FeedPlatform;
          groupName: string;
          calls: bigint;
          hits: bigint;
          bestChain: Chain | null;
          bestMint: string | null;
          bestMultiple: Prisma.Decimal | null;
        }>
      >`
        SELECT "platform", "groupName",
               COUNT(*) AS "calls",
               COUNT(*) FILTER (WHERE "hit") AS "hits",
               (ARRAY_AGG("chain" ORDER BY "multiple" DESC NULLS LAST))[1] AS "bestChain",
               (ARRAY_AGG("mint" ORDER BY "multiple" DESC NULLS LAST))[1] AS "bestMint",
               MAX("multiple") AS "bestMultiple"
          FROM "TrackerCallOutcome"
         WHERE "calledAt" >= ${since} AND "hit" IS NOT NULL
           AND "platform"::text NOT IN (${Prisma.join(NON_GROUP_PLATFORMS)})
         GROUP BY "platform", "groupName"
        HAVING COUNT(*) >= ${SOURCES_MIN_CALLS}
         ORDER BY COUNT(*) FILTER (WHERE "hit")::float / COUNT(*) DESC, COUNT(*) DESC
         LIMIT 20`;
      const tokens = await this.tokens(
        rows.filter((r) => r.bestChain && r.bestMint).map((r) => ({ chain: r.bestChain!, mint: r.bestMint! })),
      );
      return rows.map((r) => {
        const calls = Number(r.calls);
        const hits = Number(r.hits);
        const best =
          r.bestChain && r.bestMint && r.bestMultiple
            ? {
                symbol: tokens.get(tokenKey(r.bestChain, r.bestMint))?.symbol ?? null,
                multiple: Number(r.bestMultiple),
              }
            : null;
        return { platform: r.platform, group: r.groupName, calls, hits, hitRate: hits / calls, best };
      });
    });
  }

  async discovery(userId: string): Promise<DiscoveryItem[]> {
    const rows = await this.cached('tracker:discovery', DISCOVERY_TTL_S, () =>
      this.prisma.getReadClient().trackerDiscoveredWallet.findMany({
        orderBy: { score: 'desc' },
        take: 30,
      }),
    );
    const follows = await this.prisma.getReadClient().trackerFollow.findMany({
      where: { userId },
      select: { chain: true, address: true },
    });
    const followed = new Set(follows.map((f) => `${f.chain}:${f.address}`));
    const items = rows.map((r): DiscoveryItem => {
      const toks = Array.isArray(r.recentTokens) ? (r.recentTokens as any[]) : [];
      return {
        chain: r.chain,
        address: r.address,
        pnl30dUsd: n(r.pnl30dUsd as any),
        runnersCaught: r.runnersCaught,
        runnersTotal: r.runnersTotal,
        pattern: [...r.pattern].reverse(),
        tokens: toks.slice(0, 3).map((t) => ({
          chain: (t?.chain ?? r.chain) as Chain,
          mint: String(t?.mint ?? ''),
          symbol: t?.symbol ?? null,
        })),
        following: followed.has(`${r.chain}:${r.address}`),
      };
    });
    // Seguidas primeiro (é o "favorito"), mantendo a ordem do score.
    return items.sort((a, b) => Number(b.following) - Number(a.following));
  }

  async follow(userId: string, chain: Chain, address: string): Promise<{ ok: true }> {
    const addr = chain === Chain.SOLANA ? address : address.toLowerCase();
    await this.prisma.getWriteClient().trackerFollow.upsert({
      where: { userId_chain_address: { userId, chain, address: addr } },
      create: { userId, chain, address: addr },
      update: {},
    });
    return { ok: true };
  }

  async unfollow(userId: string, chain: Chain, address: string): Promise<{ ok: true }> {
    const addr = chain === Chain.SOLANA ? address : address.toLowerCase();
    await this.prisma.getWriteClient().trackerFollow.deleteMany({ where: { userId, chain, address: addr } });
    return { ok: true };
  }

  filterOptions(): TrackerFilterOptions {
    const kols = this.wallets
      .allKols()
      .sort((a, b) => b.relevance - a.relevance || a.name.localeCompare(b.name))
      .map((k) => ({ id: k.id, name: k.name, relevance: k.relevance }));
    return { kols, totalKols: kols.length };
  }

  // ─────────────────────────────── Helpers ───────────────────────────────

  /** Compras agrupadas por token desde `since`, com ≥ `minWallets` KOLs distintos. */
  private buyGroups(since: Date, minWallets: number) {
    return this.prisma.getReadClient().$queryRaw<
      Array<{
        chain: Chain;
        mint: string;
        kols: string[];
        times: Date[];
        firstPrice: Prisma.Decimal | null;
        firstAt: Date;
        lastAt: Date;
        buyUsd: Prisma.Decimal;
      }>
    >`
      SELECT "chain", "mint",
             ARRAY_AGG("kolId" ORDER BY "blockTime") AS "kols",
             ARRAY_AGG("blockTime" ORDER BY "blockTime") AS "times",
             (ARRAY_AGG("priceUsd" ORDER BY "blockTime"))[1] AS "firstPrice",
             MIN("blockTime") AS "firstAt",
             MAX("blockTime") AS "lastAt",
             SUM("usdValue") AS "buyUsd"
        FROM "TrackerTrade"
       WHERE "side" = 'BUY' AND "blockTime" >= ${since}
         AND "kolId" NOT LIKE ${`${COPY_WALLET_PREFIX}%`}
       GROUP BY "chain", "mint"
      HAVING COUNT(DISTINCT "kolId") >= ${minWallets}
       ORDER BY COUNT(DISTINCT "kolId") DESC, MAX("blockTime") DESC
       LIMIT 30`;
  }

  /** Instante da n-ésima carteira DISTINTA a comprar (rapidez da confluência). */
  private nthDistinctTime(kols: string[], times: Date[], nth: number): Date | null {
    const seen = new Set<string>();
    for (let i = 0; i < kols.length; i++) {
      seen.add(kols[i]);
      if (seen.size === nth) return times[i];
    }
    return null;
  }

  private async tokens(
    refs: Array<{ chain: Chain; mint: string }>,
  ): Promise<Map<string, TrackerTokenView & { priceUsd: number | null }>> {
    const out = new Map<string, TrackerTokenView & { priceUsd: number | null }>();
    if (!refs.length) return out;
    const rows = await this.prisma.getReadClient().trackerToken.findMany({
      where: { OR: refs.map((r) => ({ chain: r.chain, mint: r.mint })) },
      select: { chain: true, mint: true, symbol: true, name: true, imageUrl: true, mcUsd: true, priceUsd: true },
    });
    for (const r of rows) {
      out.set(tokenKey(r.chain, r.mint), {
        chain: r.chain,
        mint: r.mint,
        symbol: r.symbol,
        name: r.name,
        imageUrl: r.imageUrl,
        mcUsd: n(r.mcUsd),
        priceUsd: n(r.priceUsd),
      });
    }
    return out;
  }

  private tokenView(chain: Chain, mint: string, t?: TrackerTokenView): TrackerTokenView {
    if (!t) return this.bareToken(chain, mint);
    return { chain, mint, symbol: t.symbol, name: t.name, imageUrl: t.imageUrl, mcUsd: t.mcUsd };
  }

  private bareToken(chain: Chain, mint: string): TrackerTokenView & { priceUsd: null } {
    return { chain, mint, symbol: null, name: null, imageUrl: null, mcUsd: null, priceUsd: null };
  }

  private async cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = await this.cache.getJson<T>(key);
    if (hit) return hit;
    const value = await load();
    await this.cache.setJson(key, value, ttl);
    return value;
  }
}
