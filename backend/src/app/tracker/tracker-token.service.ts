import { Injectable } from '@nestjs/common';
import {
  Chain,
  ChainType,
  FeedPlatform,
  Prisma,
  TradeSide,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { tierOf } from '../wallet-reader/kol-index.service';
import { DexScreenerClient } from './market/dexscreener.client';
import { TokenHoldersService } from './market/token-holders.service';
import { TrackerWalletsService } from './tracker-wallets.service';
import { isGroupPlatform } from '../feed/feed-access.service';
import {
  buildSignals,
  deepScore,
  explorerUrl,
  holderRows,
  launchpadLabel,
  liquidityDrop,
  mcDropFromHigh,
  tokenStatus,
} from './token-detail.rules';
import { CHART_WINDOW_MS, COPY_WALLET_PREFIX, EXIT_LIQ_WINDOW_MS } from './tracker.constants';
import type {
  TokenCallView,
  TokenDetail,
  TokenWalletActivity,
  TrackerKolView,
} from './tracker.types';

/** Detalhe é GLOBAL (igual para todo PRO): uma montagem serve a todos por 10s. */
const DETAIL_TTL_S = 10;
/** Mercado "ao vivo" = o cron atualizou o token há pouco. */
const LIVE_MARKET_MS = 5 * 60_000;
const MAX_WALLETS = 50;
const MAX_CALLS = 20;
const MAX_MARKERS = 60;
/** Fração da compra que ainda conta como "segurando" (poeira não conta). */
const DUST_FRACTION = 0.01;

const n = (
  v: Prisma.Decimal | number | bigint | null | undefined,
): number | null => (v == null ? null : Number(v));

/**
 * Drawer do token no Tracker (Figma 1411:34396 + estados Carregando, Risco e
 * Rugado). Junta, numa leitura:
 *  - mercado do melhor par (DexScreener, cache 30s) + "DS pago" (10 min);
 *  - série curta do cron (TrackerTokenTick) → gráfico de 1h e quedas;
 *  - trades e calls que o próprio Tracker já ingeriu;
 *  - holders (Helius/Birdeye/Moralis, cache 2 min).
 * Tudo best-effort: provider fora do ar vira "—" no campo, nunca 500.
 */
@Injectable()
export class TrackerTokenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly dex: DexScreenerClient,
    private readonly holders: TokenHoldersService,
    private readonly wallets: TrackerWalletsService,
  ) {}

  async detail(chain: Chain, rawMint: string): Promise<TokenDetail> {
    const mint = chain === Chain.SOLANA ? rawMint : rawMint.toLowerCase();
    const key = `tracker:token:${chain}:${mint}`;
    const hit = await this.cache.getJson<TokenDetail>(key);
    if (hit) return hit;
    const value = await this.load(chain, mint);
    await this.cache.setJson(key, value, DETAIL_TTL_S);
    return value;
  }

  private async load(chain: Chain, mint: string): Promise<TokenDetail> {
    const db = this.prisma.getReadClient();
    const now = Date.now();
    const since = new Date(now - CHART_WINDOW_MS);

    const [row, pair, dexPaid, ticks, activity, buyMarkers, calls] =
      await Promise.all([
        db.trackerToken.findUnique({ where: { chain_mint: { chain, mint } } }),
        this.dex.detail(chain, mint),
        this.dex.dexPaid(chain, mint),
        db.trackerTokenTick.findMany({
          where: { chain, mint, at: { gte: since } },
          orderBy: { at: 'asc' },
          select: { at: true, mcUsd: true, liquidityUsd: true },
        }),
        this.walletRows(chain, mint),
        db.trackerTrade.findMany({
          where: {
            chain,
            mint,
            side: TradeSide.BUY,
            blockTime: { gte: since },
          },
          orderBy: { blockTime: 'asc' },
          take: MAX_MARKERS,
          select: { kolId: true, blockTime: true },
        }),
        this.callRows(chain, mint),
      ]);
    const holderStats = await this.holders.stats(
      chain,
      mint,
      pair?.pairAddress ?? null,
    );

    const mcUsd = pair?.mcUsd ?? n(row?.mcUsd);
    const priceUsd = pair?.priceUsd ?? n(row?.priceUsd);
    // Supply ≈ FDV ÷ preço (memecoin: supply total ≈ circulante).
    const supply = pair?.fdvUsd && priceUsd ? pair.fdvUsd / priceUsd : null;

    // ── Carteiras do índice ──
    const callers = new Set(
      calls.map((c) => c.kolId).filter((v): v is string => !!v),
    );
    const items: TokenWalletActivity[] = [];
    let smartMoneyUsd = 0;
    for (const a of activity) {
      const kol = this.wallets.kol(a.kolId);
      if (!kol) continue;
      const buyQty = Number(a.buyQty);
      const held = Math.max(0, buyQty - Number(a.sellQty));
      const exited = Number(a.sellQty) > 0 && held <= buyQty * DUST_FRACTION;
      const buyUsd = Number(a.buyUsd);
      smartMoneyUsd += buyUsd;
      const entry = n(a.entryMc);
      const action =
        exited || (a.lastSide === TradeSide.SELL && held === 0)
          ? TradeSide.SELL
          : TradeSide.BUY;
      const oneQuote = Number(a.quotes) === 1;
      const quoteAmount =
        action === TradeSide.SELL
          ? oneQuote
            ? Number(a.sellQuote)
            : Number(a.sellUsd)
          : oneQuote
            ? Number(a.buyQuote)
            : buyUsd;
      items.push({
        kol: this.kolView(kol),
        types: kol.types,
        callOwner: callers.has(a.kolId),
        action,
        quoteSymbol: oneQuote ? a.quoteSymbol : 'USD',
        quoteAmount: round(quoteAmount, 4),
        entryMcUsd: entry,
        supplyPct:
          supply && !exited
            ? round((held / supply) * 100, 2)
            : supply
              ? 0
              : null,
        lastAt: a.lastAt.toISOString(),
        pnlUsd:
          held === 0 || priceUsd != null
            ? Math.round(
                Number(a.sellUsd) -
                  buyUsd +
                  (exited ? 0 : held) * (priceUsd ?? 0),
              )
            : null,
        multiple: entry && mcUsd ? round(mcUsd / entry, 1) : null,
        exited,
      });
    }

    // ── Calls ──
    const tradesByKol = new Map(activity.map((a) => [a.kolId, a]));
    const callViews: TokenCallView[] = calls.map((c) => {
      const kol = c.kolId ? this.wallets.kol(c.kolId) : null;
      const a = c.kolId ? tradesByKol.get(c.kolId) : undefined;
      let relation: TokenCallView['relation'] = null;
      if (a) {
        if (a.lastSellAt && a.lastSellAt >= c.calledAt) relation = 'sold_after';
        else if (a.firstBuyAt && a.firstBuyAt < c.calledAt)
          relation = 'bought_before';
        else if (a.firstBuyAt) relation = 'entered_after';
      }
      const mcAtCall = n(c.mcAtCall);
      return {
        id: c.id,
        author: kol?.handle
          ? `@${kol.handle}`
          : (kol?.name ?? c.authorTag ?? 'Unknown'),
        platform: c.platform,
        group: c.groupName ?? c.guildName,
        at: c.calledAt.toISOString(),
        text: c.text.slice(0, 280),
        relation,
        mcAtCall,
        multiple: mcAtCall && mcUsd ? round(mcUsd / mcAtCall, 1) : null,
      };
    });

    // ── Mercado, quedas e estado ──
    const series = ticks.map((t) => ({
      t: t.at.toISOString(),
      mc: Number(t.mcUsd),
    }));
    const liqTicks = ticks
      .filter((t) => now - t.at.getTime() <= EXIT_LIQ_WINDOW_MS)
      .map((t) => ({ at: t.at, liq: n(t.liquidityUsd) }));
    const liqDrop = liquidityDrop(liqTicks, now);
    const mcDrop = mcDropFromHigh(series.map((p) => p.mc));
    const rugAt = row?.rugAt ?? null;
    const status = tokenStatus({
      rugAt,
      liquidityDrop: liqDrop,
      mcDropFromHigh: mcDrop,
    });
    const dexId = pair?.dexId ?? null;
    const signals = buildSignals({
      kolBuys: activity.filter((a) => Number(a.buyQty) > 0).length,
      // "Groups called": callout da pump.fun / thesis do FOMO não é grupo.
      calls: calls.filter((c) => isGroupPlatform(c.platform)).length,
      volume: pair ? { h1: pair.volume.h1, h6: pair.volume.h6 } : null,
      top10Pct: holderStats?.top10Pct ?? null,
      dexId,
      rugged: status === 'rugged',
      liquidityDropping: !!liqDrop,
    });

    const markers: TokenDetail['chart']['markers'] = [
      ...buyMarkers.map((b) => {
        const kol = this.wallets.kol(b.kolId);
        return {
          t: b.blockTime.toISOString(),
          kind: kol?.types.includes('sniper')
            ? 'sniper'
            : tierOf(kol?.relevance ?? 0),
        };
      }),
      ...calls
        .filter((c) => c.calledAt >= since)
        .map((c) => ({ t: c.calledAt.toISOString(), kind: 'call' })),
    ].sort((a, b) => a.t.localeCompare(b.t));

    return {
      token: {
        chain,
        mint,
        symbol: row?.symbol ?? pair?.symbol ?? null,
        name: row?.name ?? pair?.name ?? null,
        imageUrl: row?.imageUrl ?? pair?.imageUrl ?? null,
        mcUsd,
      },
      status,
      live:
        status !== 'rugged' &&
        !!row?.marketAt &&
        now - row.marketAt.getTime() <= LIVE_MARKET_MS,
      launchpad: launchpadLabel(dexId),
      launchedAt: pair?.pairCreatedAt?.toISOString() ?? null,
      kpis: {
        mcUsd,
        change24h: pair?.change24h ?? null,
        liquidityUsd: pair?.liquidityUsd ?? n(row?.liquidityUsd),
        volume24hUsd: pair?.volume.h24 ?? null,
        holders: holderStats?.holders ?? null,
      },
      links: {
        explorer: explorerUrl(chain, mint),
        twitter: pair?.twitter ?? null,
        telegram: pair?.telegram ?? null,
        website: pair?.website ?? null,
        dexUrl: pair?.dexUrl ?? null,
        dexPaid,
      },
      exit: {
        liquidityDrop: liqDrop,
        mcDropFromHigh: mcDrop,
        exitedKols: items
          .filter((i) => i.exited)
          .map((i) => (i.kol.handle ? `@${i.kol.handle}` : i.kol.name)),
        rugAt: rugAt?.toISOString() ?? null,
        stuckWallets: rugAt
          ? items.filter((i) => !i.exited && i.action === TradeSide.BUY).length
          : 0,
      },
      signals,
      deepScore: deepScore(signals, status),
      chart: { points: series, markers },
      holders: {
        rows: holderRows({ top10Pct: holderStats?.top10Pct ?? null, dexId }),
        // "Updated …" só quando alguma fonte respondeu (provider fora = sem carimbo).
        updatedAt:
          holderStats &&
          (holderStats.top10Pct != null || holderStats.holders != null)
            ? holderStats.at
            : null,
      },
      wallets: { smartMoneyUsd: Math.round(smartMoneyUsd), items },
      calls: callViews,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /** Posição de cada KOL no token (uma linha por KOL, mais recente primeiro). */
  private walletRows(chain: Chain, mint: string) {
    return this.prisma.getReadClient().$queryRaw<
      Array<{
        kolId: string;
        buyQty: Prisma.Decimal;
        sellQty: Prisma.Decimal;
        buyUsd: Prisma.Decimal;
        sellUsd: Prisma.Decimal;
        buyQuote: Prisma.Decimal;
        sellQuote: Prisma.Decimal;
        quotes: bigint;
        quoteSymbol: string;
        entryMc: Prisma.Decimal | null;
        firstBuyAt: Date | null;
        lastSellAt: Date | null;
        lastAt: Date;
        lastSide: TradeSide;
      }>
    >`
      SELECT "kolId",
             SUM(CASE WHEN "side" = 'BUY' THEN "tokenAmount" ELSE 0 END) AS "buyQty",
             SUM(CASE WHEN "side" = 'SELL' THEN "tokenAmount" ELSE 0 END) AS "sellQty",
             SUM(CASE WHEN "side" = 'BUY' THEN "usdValue" ELSE 0 END) AS "buyUsd",
             SUM(CASE WHEN "side" = 'SELL' THEN "usdValue" ELSE 0 END) AS "sellUsd",
             SUM(CASE WHEN "side" = 'BUY' THEN "quoteAmount" ELSE 0 END) AS "buyQuote",
             SUM(CASE WHEN "side" = 'SELL' THEN "quoteAmount" ELSE 0 END) AS "sellQuote",
             COUNT(DISTINCT "quoteSymbol") AS "quotes",
             MIN("quoteSymbol") AS "quoteSymbol",
             (ARRAY_AGG("mcUsd" ORDER BY "blockTime") FILTER (WHERE "side" = 'BUY'))[1] AS "entryMc",
             MIN("blockTime") FILTER (WHERE "side" = 'BUY') AS "firstBuyAt",
             MAX("blockTime") FILTER (WHERE "side" = 'SELL') AS "lastSellAt",
             MAX("blockTime") AS "lastAt",
             (ARRAY_AGG("side" ORDER BY "blockTime" DESC))[1] AS "lastSide"
        FROM "TrackerTrade"
       WHERE "chain" = ${chain}::"Chain" AND "mint" = ${mint}
         -- Carteira avulsa do Wallet Copy não é KOL: fora da lista e do Deep Score.
         AND "kolId" NOT LIKE ${`${COPY_WALLET_PREFIX}%`}
       GROUP BY "kolId"
       ORDER BY MAX("blockTime") DESC
       LIMIT ${MAX_WALLETS}`;
  }

  /** Calls capturadas do token (grupos Discord/Telegram, pump.fun, FOMO). */
  private async callRows(chain: Chain, mint: string) {
    const chainType = chain === Chain.SOLANA ? ChainType.SOLANA : ChainType.EVM;
    const rows = await this.prisma.getReadClient().messageCall.findMany({
      where: { chainType, mint },
      orderBy: { calledAt: 'desc' },
      take: MAX_CALLS,
      select: {
        id: true,
        calledAt: true,
        platform: true,
        guildName: true,
        authorKey: true,
        capturedMessage: { select: { text: true, authorTag: true } },
        outcome: { select: { chain: true, groupName: true, mcAtCall: true } },
      },
    });
    return (
      rows
        // Mesmo endereço EVM em outra chain: a call fica com a chain que a apurou.
        .filter((r) => !r.outcome || r.outcome.chain === chain)
        .map((r) => ({
          id: r.id,
          calledAt: r.calledAt,
          platform: r.platform as FeedPlatform,
          guildName: r.guildName,
          groupName: r.outcome?.groupName ?? null,
          mcAtCall: r.outcome?.mcAtCall ?? null,
          text: r.capturedMessage.text,
          authorTag: r.capturedMessage.authorTag,
          kolId: this.wallets.kolForAuthor(r.platform, r.authorKey),
        }))
    );
  }

  private kolView(k: {
    id: string;
    name: string;
    handle: string | null;
    relevance: number;
  }): TrackerKolView {
    return { id: k.id, name: k.name, handle: k.handle, relevance: k.relevance };
  }
}

const round = (v: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
