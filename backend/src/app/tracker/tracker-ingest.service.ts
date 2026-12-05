import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
  CapturedMessage,
  Chain,
  ChainType,
  FeedPlatform,
  Prisma,
  TradeSide,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FEED_CAPTURED_EVENT } from '../feed/feed.service';
import { DexScreenerClient, TokenMarket } from './market/dexscreener.client';
import { TokenMetadataService } from './market/token-metadata.service';
import { TrackerWalletsService } from './tracker-wallets.service';
import {
  CALL_RELATION_WINDOW_MS,
  STRIKE_LOOKBACK_MS,
  STRIKE_MIN_SAMPLES,
  STRIKE_MULTIPLE,
  TRACKER_TRADE_CREATED_EVENT,
  TRACKER_UPDATED_EVENT,
  TrackerTradeCreatedEvent,
  TrackerUpdatedEvent,
} from './tracker.constants';
import type { TrackerSwapInput } from './tracker.types';

/** Cotações em nativo (preço via DexScreener do wrapped). */
const NATIVE_QUOTES = new Set(['SOL', 'WSOL', 'ETH', 'WETH', 'BNB', 'WBNB', 'MATIC', 'POL']);
/** Cotações em dólar (valor USD = quantidade). */
const STABLE_QUOTES = new Set(['USDC', 'USDT', 'DAI', 'USDB', 'USDE', 'FDUSD', 'PYUSD']);

export const chainTypeOf = (chain: Chain): ChainType =>
  chain === Chain.SOLANA ? ChainType.SOLANA : ChainType.EVM;

/** Mediana de uma lista (vazia → null). */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Métricas de uma compra contra o histórico 30d da MESMA carteira de KOL:
 * múltiplo da mediana (strike) e se é a maior compra do período. Função pura
 * (testada à parte).
 */
export function buyMetrics(
  usd: number,
  priorBuysUsd: number[],
): { medianMultiple: number | null; largest30d: boolean; isStrike: boolean } {
  const med = median(priorBuysUsd);
  const medianMultiple =
    med && med > 0 && priorBuysUsd.length >= STRIKE_MIN_SAMPLES ? usd / med : null;
  const largest30d =
    priorBuysUsd.length >= STRIKE_MIN_SAMPLES && usd > Math.max(...priorBuysUsd);
  return {
    medianMultiple,
    largest30d,
    isStrike: medianMultiple != null && medianMultiple >= STRIKE_MULTIPLE,
  };
}

const dec = (n: number | null | undefined): Prisma.Decimal | null =>
  n == null || !Number.isFinite(n) ? null : new Prisma.Decimal(n.toFixed(2));

/**
 * Ingestão do Tracker — único ponto de escrita de trades e cards:
 *  - `ingestSwap`: chamado pelos webhooks (Helius/Moralis) com o swap já
 *    normalizado. Idempotente (unique do trade): reentrega não duplica nem
 *    reemite evento.
 *  - `onCaptured`: escuta o feed (Discord + Telegram). Call com CA vira
 *    desfecho avaliável (Top sources) e, se o autor for um KOL, atualiza o
 *    card dele.
 *
 * Nada aqui roda no request path do usuário; o webhook responde 200 depois de
 * enfileirar (ver os controllers de webhook).
 */
@Injectable()
export class TrackerIngestService {
  private readonly logger = new Logger(TrackerIngestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly wallets: TrackerWalletsService,
    private readonly dex: DexScreenerClient,
    private readonly events: EventEmitter2,
    private readonly metadata: TokenMetadataService,
  ) {}

  // ─────────────────────────────── Trades ───────────────────────────────

  /** Grava um swap de carteira de KOL. Retorna o id do card, ou null se ignorado. */
  async ingestSwap(input: TrackerSwapInput): Promise<string | null> {
    const kolId = this.wallets.kolForWallet(chainTypeOf(input.chain), input.wallet);
    if (!kolId) return null;

    const tokenAmount = Number(input.tokenAmount);
    const quoteAmount = Number(input.quoteAmount);
    if (!(tokenAmount > 0) || !(quoteAmount > 0)) return null;

    const quote = input.quoteSymbol.toUpperCase();
    const market = await this.dex.market(input.chain, input.mint);
    const usd = await this.usdOf(input, quote, quoteAmount);
    if (usd == null) return null;

    await this.touchToken(input.chain, input.mint, market, input.blockTime);

    const db = this.prisma.getWriteClient();
    let metrics: ReturnType<typeof buyMetrics> = {
      medianMultiple: null,
      largest30d: false,
      isStrike: false,
    };
    let balancePct: number | null = null;
    if (input.side === TradeSide.BUY) {
      const prior = await this.prisma.getReadClient().trackerTrade.findMany({
        where: {
          kolId,
          side: TradeSide.BUY,
          blockTime: { gte: new Date(input.blockTime.getTime() - STRIKE_LOOKBACK_MS), lt: input.blockTime },
        },
        select: { usdValue: true },
        take: 500,
      });
      metrics = buyMetrics(usd, prior.map((p) => Number(p.usdValue)));
      if (NATIVE_QUOTES.has(quote)) {
        // Saldo sob demanda: só strike precisa dele (economiza 1 RPC por compra).
        const before =
          input.nativeBalanceBefore ??
          (metrics.isStrike ? await input.resolveNativeBalanceBefore?.().catch(() => null) : null);
        if (before && before > 0) balancePct = Math.min(100, (quoteAmount / before) * 100);
      }
    }

    let created: { id: string };
    try {
      created = await db.trackerTrade.create({
        select: { id: true },
        data: {
          kolId,
          chain: input.chain,
          wallet: input.wallet,
          txHash: input.txHash,
          blockTime: input.blockTime,
          side: input.side,
          mint: input.mint,
          tokenAmount: new Prisma.Decimal(input.tokenAmount),
          quoteSymbol: quote.replace(/^W(SOL|ETH|BNB)$/, '$1'),
          quoteAmount: new Prisma.Decimal(input.quoteAmount),
          usdValue: new Prisma.Decimal(usd.toFixed(2)),
          priceUsd: usd > 0 ? new Prisma.Decimal((usd / tokenAmount).toPrecision(18)) : null,
          mcUsd: dec(market?.mcUsd),
          balancePct: dec(balancePct),
          medianMultiple: dec(metrics.medianMultiple),
          largest30d: metrics.largest30d,
          isStrike: metrics.isStrike,
        },
      });
    } catch (e) {
      // Reentrega do mesmo evento (unique) → já processado, sem novo aviso.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return null;
      throw e;
    }
    // Copy Trade: avisa o executor ANTES do trabalho lento do card (latência
    // da cópia). Só swaps on-chain — o FOMO (sem tx) não dispara cópia.
    this.events.emit(TRACKER_TRADE_CREATED_EVENT, {
      id: created.id,
      kolId,
      chain: input.chain,
      wallet: input.wallet,
      mint: input.mint,
      side: input.side,
      tokenAmount,
      quoteSymbol: quote.replace(/^W(SOL|ETH|BNB)$/, '$1'),
      quoteAmount,
      mcUsd: market?.mcUsd ?? null,
      blockTime: input.blockTime,
    } satisfies TrackerTradeCreatedEvent);
    // A tx on-chain é a verdade: a mesma compra reportada antes pelo app
    // social (FOMO, sem tx) sai, para não contar 2× no PnL/volume.
    await db.trackerTrade.deleteMany({
      where: {
        kolId,
        mint: input.mint,
        side: input.side,
        wallet: 'fomo',
        blockTime: {
          gte: new Date(input.blockTime.getTime() - 120_000),
          lte: new Date(input.blockTime.getTime() + 120_000),
        },
      },
    });

    const call = await this.findKolCall(kolId, input.chain, input.mint, input.blockTime);
    const threadId = await this.upsertThread({
      kolId,
      chain: input.chain,
      mint: input.mint,
      at: input.blockTime,
      side: input.side,
      usd,
      isStrike: metrics.isStrike,
      call,
    });
    this.emit(threadId, 'trade');
    return threadId;
  }

  /**
   * Trade reportado por uma plataforma social (FOMO), sem tx on-chain: só
   * KOL + token + lado + USD. A quantidade sai do preço atual (DexScreener);
   * sem preço não há como estimar PnL e o trade é ignorado.
   *
   * Dedupe com o webhook: a mesma compra pode chegar pela carteira on-chain
   * (Helius/Moralis) e pelo app. Se já existe trade do KOL no token, no mesmo
   * lado, a ±2 min, este é descartado — senão PnL e volume contariam 2×.
   */
  async ingestExternalTrade(p: {
    kolId: string;
    chain: Chain;
    mint: string;
    side: TradeSide;
    usd: number;
    at: Date;
    /** Id estável na origem (ex.: `fomo:<tradeId>`) — idempotência. */
    ref: string;
  }): Promise<string | null> {
    if (!(p.usd > 0) || !this.wallets.kol(p.kolId)) return null;
    const near = await this.prisma.getReadClient().trackerTrade.findFirst({
      where: {
        kolId: p.kolId,
        mint: p.mint,
        side: p.side,
        blockTime: {
          gte: new Date(p.at.getTime() - 120_000),
          lte: new Date(p.at.getTime() + 120_000),
        },
      },
      select: { id: true },
    });
    if (near) return null;

    const market = await this.dex.market(p.chain, p.mint);
    if (!market?.priceUsd) return null;
    await this.touchToken(p.chain, p.mint, market, p.at);

    let metrics: ReturnType<typeof buyMetrics> = { medianMultiple: null, largest30d: false, isStrike: false };
    if (p.side === TradeSide.BUY) {
      const prior = await this.prisma.getReadClient().trackerTrade.findMany({
        where: {
          kolId: p.kolId,
          side: TradeSide.BUY,
          blockTime: { gte: new Date(p.at.getTime() - STRIKE_LOOKBACK_MS), lt: p.at },
        },
        select: { usdValue: true },
        take: 500,
      });
      metrics = buyMetrics(p.usd, prior.map((x) => Number(x.usdValue)));
    }

    try {
      await this.prisma.getWriteClient().trackerTrade.create({
        data: {
          kolId: p.kolId,
          chain: p.chain,
          wallet: p.ref.split(':')[0], // origem ("fomo") no lugar da carteira
          txHash: p.ref,
          blockTime: p.at,
          side: p.side,
          mint: p.mint,
          tokenAmount: new Prisma.Decimal((p.usd / market.priceUsd).toPrecision(18)),
          quoteSymbol: 'USD',
          quoteAmount: new Prisma.Decimal(p.usd.toFixed(2)),
          usdValue: new Prisma.Decimal(p.usd.toFixed(2)),
          priceUsd: new Prisma.Decimal(market.priceUsd.toPrecision(18)),
          mcUsd: dec(market.mcUsd),
          medianMultiple: dec(metrics.medianMultiple),
          largest30d: metrics.largest30d,
          isStrike: metrics.isStrike,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return null;
      throw e;
    }

    const call = await this.findKolCall(p.kolId, p.chain, p.mint, p.at);
    const threadId = await this.upsertThread({
      kolId: p.kolId,
      chain: p.chain,
      mint: p.mint,
      at: p.at,
      side: p.side,
      usd: p.usd,
      isStrike: metrics.isStrike,
      call,
    });
    this.emit(threadId, 'trade');
    return threadId;
  }

  /** USD do trade: informado pelo provider, ou quantidade × preço do nativo. */
  private async usdOf(
    input: TrackerSwapInput,
    quote: string,
    quoteAmount: number,
  ): Promise<number | null> {
    if (input.usdValue != null && Number(input.usdValue) > 0) return Number(input.usdValue);
    if (STABLE_QUOTES.has(quote)) return quoteAmount;
    if (NATIVE_QUOTES.has(quote)) {
      const px = await this.dex.nativeUsd(input.chain);
      return px ? quoteAmount * px : null;
    }
    return null;
  }

  // ─────────────────────────────── Calls ───────────────────────────────

  /**
   * Toda captura do feed passa aqui. Só interessa call com CA (avaliável):
   * vira `TrackerCallOutcome` e, se o autor for KOL, card no feed.
   * Listener async: erro é logado, nunca propagado (derrubaria o processo).
   */
  @OnEvent(FEED_CAPTURED_EVENT, { async: true })
  async onCaptured(message: CapturedMessage): Promise<void> {
    try {
      const calls = await this.prisma.getReadClient().messageCall.findMany({
        where: { capturedMessageId: message.id, mint: { not: null } },
        select: {
          id: true,
          mint: true,
          chainType: true,
          platform: true,
          authorKey: true,
          guildName: true,
          calledAt: true,
        },
      });
      for (const c of calls) await this.processCall(c, message);
    } catch (e: any) {
      this.logger.warn(`Tracker: falha ao processar captura ${message.id}: ${e?.message}`);
    }
  }

  private async processCall(
    c: {
      id: string;
      mint: string | null;
      chainType: ChainType | null;
      platform: FeedPlatform;
      authorKey: string | null;
      guildName: string | null;
      calledAt: Date;
    },
    message: CapturedMessage,
  ): Promise<void> {
    if (!c.mint) return;
    const chain =
      c.chainType === ChainType.SOLANA ? Chain.SOLANA : await this.dex.resolveEvmChain(c.mint);
    if (!chain) return;

    const market = await this.dex.market(chain, c.mint);
    await this.touchToken(chain, c.mint, market, c.calledAt);

    // Callout da pump.fun traz o MC do momento da call (token ainda na
    // bonding curve costuma não ter par no DexScreener).
    const embedMc = Number((message.embed as { marketCap?: unknown } | null)?.marketCap);
    const mcAtCall = market?.mcUsd ?? (Number.isFinite(embedMc) && embedMc > 0 ? embedMc : null);

    const group = c.guildName ?? message.channelName ?? null;
    if (group && mcAtCall) {
      await this.prisma
        .getWriteClient()
        .trackerCallOutcome.upsert({
          where: { callId: c.id },
          create: {
            callId: c.id,
            chain,
            mint: c.mint,
            platform: c.platform,
            groupName: group,
            calledAt: c.calledAt,
            mcAtCall: dec(mcAtCall),
          },
          update: {},
        })
        .catch((e) => this.logger.warn(`outcome ${c.id}: ${e?.message}`));
    }

    const kolId = this.wallets.kolForAuthor(c.platform, c.authorKey);
    if (!kolId) return;
    const threadId = await this.upsertThread({
      kolId,
      chain,
      mint: c.mint,
      at: c.calledAt,
      call: { messageId: message.id, at: c.calledAt, platform: c.platform, group },
    });
    this.emit(threadId, 'call');
  }

  /** Call MAIS RECENTE do KOL sobre o token, até 24h antes do trade. */
  private async findKolCall(
    kolId: string,
    chain: Chain,
    mint: string,
    at: Date,
  ): Promise<ThreadCall | null> {
    const thread = await this.prisma.getReadClient().trackerThread.findUnique({
      where: { kolId_chain_mint: { kolId, chain, mint } },
      select: { callMessageId: true, callAt: true, callPlatform: true, callGroup: true },
    });
    if (thread?.callMessageId && thread.callAt && thread.callPlatform) {
      if (Math.abs(at.getTime() - thread.callAt.getTime()) <= CALL_RELATION_WINDOW_MS) {
        return {
          messageId: thread.callMessageId,
          at: thread.callAt,
          platform: thread.callPlatform,
          group: thread.callGroup,
        };
      }
    }
    return null;
  }

  // ─────────────────────────────── Cards ───────────────────────────────

  /**
   * Upsert do card (KOL × token). `lastActivityAt` só anda para frente: um
   * webhook atrasado não "desce" o card. A call mais nova substitui a antiga.
   */
  private async upsertThread(p: {
    kolId: string;
    chain: Chain;
    mint: string;
    at: Date;
    side?: TradeSide;
    usd?: number;
    isStrike?: boolean;
    call?: ThreadCall | null;
  }): Promise<string> {
    const db = this.prisma.getWriteClient();
    const callData = p.call
      ? {
          callMessageId: p.call.messageId,
          callAt: p.call.at,
          callPlatform: p.call.platform,
          callGroup: p.call.group,
        }
      : {};
    const row = await db.trackerThread.upsert({
      where: { kolId_chain_mint: { kolId: p.kolId, chain: p.chain, mint: p.mint } },
      create: {
        kolId: p.kolId,
        chain: p.chain,
        mint: p.mint,
        firstAt: p.at,
        lastActivityAt: p.at,
        hasBuy: p.side === TradeSide.BUY,
        hasSell: p.side === TradeSide.SELL,
        isStrike: !!p.isStrike,
        maxUsd: new Prisma.Decimal((p.usd ?? 0).toFixed(2)),
        ...callData,
      },
      update: {
        ...callData,
        ...(p.side === TradeSide.BUY ? { hasBuy: true } : {}),
        ...(p.side === TradeSide.SELL ? { hasSell: true } : {}),
        ...(p.isStrike ? { isStrike: true } : {}),
      },
      select: { id: true },
    });
    // Monotônicos (GREATEST) num UPDATE só — sem corrida entre dois webhooks.
    await db.$executeRaw`
      UPDATE "TrackerThread"
         SET "lastActivityAt" = GREATEST("lastActivityAt", ${p.at}),
             "maxUsd" = GREATEST("maxUsd", ${new Prisma.Decimal((p.usd ?? 0).toFixed(2))})
       WHERE "id" = ${row.id}`;
    return row.id;
  }

  /** Cria/atualiza o token: metadados, MC atual e âncora do runner. */
  private async touchToken(
    chain: Chain,
    mint: string,
    market: TokenMarket | null,
    at: Date,
  ): Promise<void> {
    const mc = dec(market?.mcUsd);
    const meta = {
      symbol: market?.symbol ?? undefined,
      name: market?.name ?? undefined,
      imageUrl: market?.imageUrl ?? undefined,
      priceUsd: market?.priceUsd != null ? new Prisma.Decimal(market.priceUsd.toPrecision(18)) : undefined,
      mcUsd: mc ?? undefined,
      liquidityUsd: dec(market?.liquidityUsd) ?? undefined,
      marketAt: market ? new Date() : undefined,
    };
    const db = this.prisma.getWriteClient();
    await db.trackerToken.upsert({
      where: { chain_mint: { chain, mint } },
      create: {
        chain,
        mint,
        ...meta,
        firstSeenAt: at,
        firstMcUsd: mc,
        peakMcUsd: mc,
        peakAt: mc ? new Date() : null,
        lastActivityAt: at,
      },
      update: meta,
    });
    await db.$executeRaw`
      UPDATE "TrackerToken"
         SET "lastActivityAt" = GREATEST("lastActivityAt", ${at}),
             "firstMcUsd" = COALESCE("firstMcUsd", ${mc}),
             "peakMcUsd" = GREATEST(COALESCE("peakMcUsd", 0), COALESCE(${mc}, 0))
       WHERE "chain" = ${chain}::"Chain" AND "mint" = ${mint}`;
    // Sem nome no DexScreener (token novo): busca na fonte da chain já, em vez
    // de esperar o cron — o card nasce com "$SIMBOLO", não com o contrato.
    if (!market?.symbol) {
      await this.metadata
        .fill(chain, [mint])
        .catch((e) => this.logger.debug(`metadata ${mint}: ${e?.message}`));
    }
  }

  private emit(threadId: string, kind: TrackerUpdatedEvent['kind']): void {
    this.events.emit(TRACKER_UPDATED_EVENT, { threadId, kind } satisfies TrackerUpdatedEvent);
  }
}

interface ThreadCall {
  messageId: string;
  at: Date;
  platform: FeedPlatform;
  group: string | null;
}
