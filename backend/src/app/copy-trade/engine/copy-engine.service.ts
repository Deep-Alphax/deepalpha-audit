import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { Chain, Copy, Prisma, TradeSide } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheRedisService } from '../../../common/services/cache-redis.service';
import { TrackerTokenService } from '../../tracker/tracker-token.service';
import {
  TRACKER_TRADE_CREATED_EVENT,
  TrackerTradeCreatedEvent,
  copyWalletId,
  isCopyWalletId,
} from '../../tracker/tracker.constants';
import { W1Service } from '../custody/w1.service';
import { CopyConfig } from './copy-config';
import {
  BuyFacts,
  balanceRecovered,
  decideBuy,
  decideSell,
  lossLimitHit,
  targetsToFire,
  Verdict,
} from './copy-engine.rules';
import { CopyPriceService } from './copy-price.service';
import {
  ExecConfig,
  activeDecisions,
  execConfigFromEnv,
  filledDecisions,
  isSimulated,
  modeFor,
} from './execution-config';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Fatos do token (Deep Score, liquidez) não podem atrasar a cópia demais. */
const TOKEN_FACTS_TIMEOUT_MS = 6_000;
const MONITOR_LOCK = 'copytrade:monitor';
const BALANCE_LOCK = 'copytrade:balance';

/**
 * Motor do Copy Trade (decisão 2026-10-20) — roda na API, NÃO assina nada.
 * Para cada swap novo de KOL: decide por copy (regras puras em
 * `copy-engine.rules`) e grava o `CopyEvent`. Se for PENDING, é a ordem que o
 * signer vai executar (outbox: decisão e job no mesmo registro).
 *
 * Monitores (lock no Redis, idempotentes): saldo recuperado reativa copy
 * parado; metas de "Minhas metas" viram ordens de venda; limite de perda em
 * 24 h para o copy.
 */
@Injectable()
export class CopyEngineService {
  private readonly logger = new Logger(CopyEngineService.name);
  private readonly exec: ExecConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly tokens: TrackerTokenService,
    private readonly w1: W1Service,
    private readonly prices: CopyPriceService,
    config: ConfigService,
  ) {
    this.exec = execConfigFromEnv((k) => config.get<string>(k));
  }

  // ───────────────────────────── Swap do KOL ─────────────────────────────

  @OnEvent(TRACKER_TRADE_CREATED_EVENT, { async: true })
  async onKolTrade(ev: TrackerTradeCreatedEvent): Promise<void> {
    if (this.exec.mode === 'off') return;
    if (ev.chain !== Chain.SOLANA || ev.quoteSymbol !== 'SOL') return;
    try {
      // Carteira copiada como avulsa (`wallet:<addr>`) que depois entrou no
      // índice: o Tracker passa a gravá-la sob o KOL, e esses copies continuam.
      const ids = isCopyWalletId(ev.kolId) ? [ev.kolId] : [ev.kolId, copyWalletId(ev.wallet)];
      const copies = await this.prisma.getReadClient().copy.findMany({
        where: { kolId: { in: ids }, status: { not: 'ENDED' } },
      });
      if (!copies.length) return;
      if (ev.side === TradeSide.BUY) await this.onBuy(ev, copies);
      else await this.onSell(ev, copies);
    } catch (e: any) {
      this.logger.error(`Copy: decisão do trade ${ev.id} falhou: ${e?.message}`, e?.stack);
    }
  }

  private async onBuy(ev: TrackerTradeCreatedEvent, copies: Copy[]): Promise<void> {
    const token = await this.tokenFacts(ev, copies);
    const since = new Date(Date.now() - DAY_MS);
    const db = this.prisma.getReadClient();

    for (const copy of copies) {
      const config = copy.config as unknown as CopyConfig;
      // Contadores do modo ATUAL: compra simulada não gasta o limite do dia
      // nem a "compra única" de quem acabou de ser promovido a live.
      const counted = activeDecisions(modeFor(this.exec, copy.userId));
      const [buysToday, bought, wallet] = await Promise.all([
        db.copyEvent.count({
          where: { copyId: copy.id, side: 'BUY', createdAt: { gte: since }, decision: { in: counted } },
        }),
        db.copyEvent.findFirst({
          where: { copyId: copy.id, side: 'BUY', mint: ev.mint, decision: { in: counted } },
          select: { id: true },
        }),
        this.w1.walletOf(copy.userId),
      ]);
      const facts: BuyFacts = {
        status: copy.status,
        stopReason: copy.stopReason,
        config,
        kolQuoteSol: ev.quoteAmount,
        token,
        buysToday,
        alreadyBought: !!bought,
        balanceSol: wallet ? await this.w1.balanceSol(wallet.address, true) : 0,
        globalMaxBuySol: this.exec.globalMaxBuySol,
      };
      const v = decideBuy(facts);
      await this.record(copy, ev, v);
      if (v.stopForBalance && copy.status === 'ACTIVE') {
        await this.prisma.getWriteClient().copy.update({
          where: { id: copy.id },
          data: { status: 'STOPPED', stopReason: 'LOW_BALANCE', statusAt: new Date() },
        });
      }
    }
  }

  private async onSell(ev: TrackerTradeCreatedEvent, copies: Copy[]): Promise<void> {
    const db = this.prisma.getReadClient();
    const heldBefore = await this.kolHeldBefore(ev);
    for (const copy of copies) {
      // Só a posição do modo atual do usuário — simulada e real não se misturam.
      const simulated = isSimulated(modeFor(this.exec, copy.userId));
      const pos = await db.copyPosition.findUnique({
        where: { copyId_mint_simulated: { copyId: copy.id, mint: ev.mint, simulated } },
      });
      const v = decideSell({
        status: copy.status,
        stopReason: copy.stopReason,
        config: copy.config as unknown as CopyConfig,
        positionTokens: pos && !pos.closedAt ? Number(pos.tokens) : 0,
        kolSoldTokens: ev.tokenAmount,
        kolHeldBefore: heldBefore,
      });
      if (v) await this.record(copy, ev, v);
    }
  }

  /** Grava a decisão (idempotente: o unique ignora reentrega do mesmo trade). */
  private async record(copy: Copy, ev: TrackerTradeCreatedEvent, v: Verdict) {
    await this.prisma.getWriteClient().copyEvent.createMany({
      skipDuplicates: true,
      data: [
        {
          copyId: copy.id,
          userId: copy.userId,
          trigger: 'KOL_TRADE',
          sourceId: ev.id,
          side: ev.side,
          mint: ev.mint,
          decision: v.decision,
          reason: 'reason' in v ? v.reason : null,
          kolQuoteSol: new Prisma.Decimal(ev.quoteAmount),
          kolMcUsd: ev.mcUsd != null ? new Prisma.Decimal(ev.mcUsd.toFixed(2)) : null,
          kolMultiple: ev.side === 'SELL' ? await this.kolMultiple(ev) : null,
          planSol: v.planSol != null ? new Prisma.Decimal(v.planSol) : null,
          planFraction: v.planFraction != null ? new Prisma.Decimal(v.planFraction) : null,
        },
      ],
    });
  }

  /**
   * Deep Score e liquidez — só se algum copy pede (é a parte lenta). Falha ou
   * demora → null, e a regra trata desconhecido como "não compra".
   */
  private async tokenFacts(ev: TrackerTradeCreatedEvent, copies: Copy[]): Promise<BuyFacts['token']> {
    const needs = copies.some((c) => {
      const cfg = c.config as unknown as CopyConfig;
      return cfg.protection.minDeepScore != null || cfg.filters.liqMinUsd != null;
    });
    if (!needs) return { mcUsd: ev.mcUsd, liquidityUsd: null, deepScore: null };
    try {
      const d = await withTimeout(this.tokens.detail(Chain.SOLANA, ev.mint), TOKEN_FACTS_TIMEOUT_MS);
      return {
        mcUsd: d.kpis.mcUsd ?? ev.mcUsd,
        liquidityUsd: d.kpis.liquidityUsd,
        deepScore: d.deepScore?.score ?? null,
      };
    } catch (e: any) {
      this.logger.warn(`Copy: fatos do token ${ev.mint} indisponíveis: ${e?.message}`);
      return { mcUsd: ev.mcUsd, liquidityUsd: null, deepScore: null };
    }
  }

  /** Quanto do token a carteira do KOL tinha antes desta venda (null = comprou antes do Tracker). */
  private async kolHeldBefore(ev: TrackerTradeCreatedEvent): Promise<number | null> {
    const rows = await this.prisma.getReadClient().trackerTrade.groupBy({
      by: ['side'],
      where: { kolId: ev.kolId, wallet: ev.wallet, mint: ev.mint, id: { not: ev.id }, blockTime: { lte: ev.blockTime } },
      _sum: { tokenAmount: true },
    });
    const bought = Number(rows.find((r) => r.side === 'BUY')?._sum.tokenAmount ?? 0);
    const sold = Number(rows.find((r) => r.side === 'SELL')?._sum.tokenAmount ?? 0);
    const held = bought - sold;
    return bought > 0 && held > 0 ? held : null;
  }

  /** Múltiplo da venda do KOL (MC da venda ÷ MC da 1ª compra dele no token). */
  private async kolMultiple(ev: TrackerTradeCreatedEvent): Promise<Prisma.Decimal | null> {
    if (ev.mcUsd == null) return null;
    const first = await this.prisma.getReadClient().trackerTrade.findFirst({
      where: { kolId: ev.kolId, mint: ev.mint, side: 'BUY', mcUsd: { not: null } },
      orderBy: { blockTime: 'asc' },
      select: { mcUsd: true },
    });
    const base = Number(first?.mcUsd ?? 0);
    return base > 0 ? new Prisma.Decimal((ev.mcUsd / base).toFixed(2)) : null;
  }

  // ───────────────────────────── Monitores ─────────────────────────────

  /** Copy PARADO por saldo volta a ATIVO quando o depósito cai (design: "volta sozinho"). */
  @Interval(30_000)
  async balanceWatch(): Promise<void> {
    if (this.exec.mode === 'off') return;
    if (!(await this.cache.tryLock(BALANCE_LOCK, 25))) return;
    try {
      const stopped = await this.prisma.getReadClient().copy.findMany({
        where: { status: 'STOPPED', stopReason: 'LOW_BALANCE' },
        take: 200,
      });
      for (const c of stopped) {
        const w = await this.w1.walletOf(c.userId);
        const bal = w ? await this.w1.balanceSol(w.address) : null;
        if (bal != null && balanceRecovered(c.config as unknown as CopyConfig, bal)) {
          await this.prisma.getWriteClient().copy.updateMany({
            where: { id: c.id, status: 'STOPPED', stopReason: 'LOW_BALANCE' },
            data: { status: 'ACTIVE', stopReason: null, statusAt: new Date() },
          });
        }
      }
    } catch (e: any) {
      this.logger.error(`Copy: monitor de saldo falhou: ${e?.message}`);
    } finally {
      await this.cache.unlock(BALANCE_LOCK);
    }
  }

  /** Metas ("Minhas metas") e limite de perda em 24 h, sobre as posições abertas. */
  @Interval(15_000)
  async positionWatch(): Promise<void> {
    if (this.exec.mode === 'off') return;
    if (!(await this.cache.tryLock(MONITOR_LOCK, 14))) return;
    try {
      const db = this.prisma.getReadClient();
      const positions = (
        await db.copyPosition.findMany({
          where: { closedAt: null, copy: { status: { in: ['ACTIVE', 'STOPPED'] } } },
          include: { copy: true },
          take: 500,
        })
      ).filter((p) => p.simulated === isSimulated(modeFor(this.exec, p.copy.userId)));
      if (!positions.length) return;
      const values = await this.prices.valueSol(positions.map((p) => ({ mint: p.mint, rawTokens: p.tokens.toFixed(0) })));

      // Metas: uma ordem de venda por meta disparada (sourceId único por posição).
      for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        const cfg = p.copy.config as unknown as CopyConfig;
        const value = values[i];
        if (cfg.sell.mode !== 'targets' || value == null || p.copy.status !== 'ACTIVE') continue;
        const fire = targetsToFire(
          { tokens: Number(p.tokens), costSol: Number(p.costSol), valueSol: value, targetsHit: p.targetsHit },
          cfg.sell.targets,
        );
        if (!fire) continue;
        const write = this.prisma.getWriteClient();
        await write.$transaction([
          write.copyEvent.createMany({
            skipDuplicates: true,
            data: [
              {
                copyId: p.copyId,
                userId: p.copy.userId,
                trigger: 'TARGET',
                sourceId: `target:${fire.index}:${p.openedAt.getTime()}`,
                side: 'SELL',
                mint: p.mint,
                decision: 'PENDING',
                reason: `target:${cfg.sell.targets[fire.index].kind}:${cfg.sell.targets[fire.index].atPct}`,
                planFraction: new Prisma.Decimal(fire.fraction),
              },
            ],
          }),
          write.copyPosition.update({
            where: { copyId_mint_simulated: { copyId: p.copyId, mint: p.mint, simulated: p.simulated } },
            data: { targetsHit: { push: fire.index } },
          }),
        ]);
      }

      await this.lossLimits(positions, values);
    } catch (e: any) {
      this.logger.error(`Copy: monitor de posições falhou: ${e?.message}`);
    } finally {
      await this.cache.unlock(MONITOR_LOCK);
    }
  }

  private async lossLimits(
    positions: Array<{ copyId: string; costSol: Prisma.Decimal; openedAt: Date; copy: Copy }>,
    values: Array<number | null>,
  ): Promise<void> {
    const since = new Date(Date.now() - DAY_MS);
    const byCopy = new Map<string, { copy: Copy; unrealized: number }>();
    positions.forEach((p, i) => {
      const cfg = p.copy.config as unknown as CopyConfig;
      if (cfg.protection.pauseOnLossPct24h == null || p.copy.status !== 'ACTIVE') return;
      const cur = byCopy.get(p.copyId) ?? { copy: p.copy, unrealized: 0 };
      if (values[i] != null && p.openedAt >= since) cur.unrealized += values[i]! - Number(p.costSol);
      byCopy.set(p.copyId, cur);
    });
    for (const { copy, unrealized } of byCopy.values()) {
      const agg = await this.prisma.getReadClient().copyEvent.groupBy({
        by: ['side'],
        where: { copyId: copy.id, executedAt: { gte: since }, decision: { in: filledDecisions(modeFor(this.exec, copy.userId)) } },
        _sum: { filledSol: true, pnlSol: true },
      });
      const deployed = Number(agg.find((a) => a.side === 'BUY')?._sum.filledSol ?? 0);
      const realized = Number(agg.find((a) => a.side === 'SELL')?._sum.pnlSol ?? 0);
      const limit = (copy.config as unknown as CopyConfig).protection.pauseOnLossPct24h;
      if (lossLimitHit(limit, { realizedSol: realized, unrealizedSol: unrealized, deployedSol: deployed })) {
        await this.prisma.getWriteClient().copy.updateMany({
          where: { id: copy.id, status: 'ACTIVE' },
          data: { status: 'STOPPED', stopReason: 'LOSS_LIMIT', statusAt: new Date() },
        });
      }
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
