import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CopyPriceService } from '../engine/copy-price.service';
import { ExecConfig, execConfigFromEnv, isSimulated, modeFor } from '../engine/execution-config';
import { PumpLaunchesService } from './pump-launches.service';
import { SolanaStreamService } from '../../solana-stream/solana-stream.service';
import {
  PUMP_MIGRATION_EVENT,
  PUMP_TRADE_EVENT,
  PumpMigrationEvent,
  PumpTradeEvent,
} from '../../solana-stream/pump.events';
import { SnipeConfig, sellDelay } from './snipe-config';
import { entryPrice, ruleToFire, sellRunAt } from './snipe.rules';

const D = Prisma.Decimal;
/** Posições abertas em memória (o trade do stream não pode esperar o banco). */
const REFRESH_MS = 3_000;
/** Sem trade no stream há isto → preço pelo Jupiter (token migrado/parado). */
const STALE_PRICE_MS = 30_000;
/** Lançamentos recentes de devs acompanhados entram no stream (MC ao vivo na tabela). */
const RECENT_LAUNCH_MS = 60 * 60 * 1000;
/** Topo só vai para o banco quando sobe ≥ 1% (o trailing usa o da memória). */
const PEAK_PERSIST_STEP = 1.01;

interface OpenPos {
  snipeId: string;
  userId: string;
  dev: string;
  mint: string;
  simulated: boolean;
  tokens: number;
  costSol: number;
  peak: number;
  rulesFired: number[];
  openedAt: Date;
  config: SnipeConfig;
}

/**
 * Vigia das regras de venda do Dev Snipe (decisão 2026-10-22). Roda na
 * instância líder do stream gRPC: cada trade de um token com posição aberta
 * reavalia as regras NA HORA (preço = MC ÷ supply). Migração e venda do dev
 * chegam pelo mesmo stream. Token sem trade há 30 s (migrado para AMM que o
 * stream não cobre, ou parado) cai no preço do Jupiter a cada 15 s.
 *
 * Disparo = ordem de venda na fila do signer (`SnipeEvent` SELL) com `runAt`
 * do atraso geral, e a regra marcada na posição NA MESMA transação — cada
 * regra dispara uma vez por posição, mesmo com dois trades simultâneos.
 */
@Injectable()
export class SnipeWatchService {
  private readonly logger = new Logger(SnipeWatchService.name);
  private readonly exec: ExecConfig;
  private byMint = new Map<string, OpenPos[]>();
  private lastPriceAt = new Map<string, number>();
  private lastPrice = new Map<string, number>();
  private migrated = new Set<string>();
  private devSold = new Set<string>();
  private busy = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stream: SolanaStreamService,
    private readonly launches: PumpLaunchesService,
    private readonly prices: CopyPriceService,
    config: ConfigService,
  ) {
    this.exec = execConfigFromEnv((k) => config.get<string>(k));
  }

  // ───────────────────────────── Estado ─────────────────────────────

  @Interval(REFRESH_MS)
  async refresh(): Promise<void> {
    if (this.exec.mode === 'off' || !this.stream.status().leader) return;
    try {
      const rows = await this.prisma.getReadClient().snipePosition.findMany({
        where: { closedAt: null, snipe: { status: { not: 'ENDED' } } },
        include: { snipe: { select: { userId: true, dev: true, config: true } } },
        take: 5_000,
      });
      const byMint = new Map<string, OpenPos[]>();
      for (const r of rows) {
        // Só a posição do MODO atual do dono (shadow e live nunca se misturam).
        if (r.simulated !== isSimulated(modeFor(this.exec, r.snipe.userId))) continue;
        const config = r.snipe.config as unknown as SnipeConfig;
        if (config.sell.mode !== 'rules') continue;
        const tokens = Number(r.tokens);
        const costSol = Number(r.costSol);
        const entry = entryPrice(costSol, tokens);
        const prev = this.byMint.get(r.mint)?.find((p) => p.snipeId === r.snipeId && p.simulated === r.simulated);
        const list = byMint.get(r.mint) ?? [];
        list.push({
          snipeId: r.snipeId,
          userId: r.snipe.userId,
          dev: r.snipe.dev,
          mint: r.mint,
          simulated: r.simulated,
          tokens,
          costSol,
          peak: Math.max(prev?.peak ?? 0, Number(r.peakPriceSol ?? 0), entry),
          rulesFired: r.rulesFired,
          openedAt: r.openedAt,
          config,
        });
        byMint.set(r.mint, list);
      }
      this.byMint = byMint;
      // Memória só dos tokens com posição aberta (o resto some no próximo ciclo).
      for (const map of [this.lastPrice, this.lastPriceAt]) for (const m of [...map.keys()]) if (!byMint.has(m)) map.delete(m);
      for (const set of [this.devSold, this.migrated]) for (const m of [...set]) if (!byMint.has(m)) set.delete(m);
      const migrated = await this.launches.migratedSet([...byMint.keys()]);
      migrated.forEach((m) => this.migrated.add(m));
      await this.updateWatched();
      // Migração vista antes da posição abrir (ou durante um restart).
      for (const mint of migrated) await this.evaluate(mint, null);
    } catch (e: any) {
      this.logger.warn(`Snipe: vigia não atualizou: ${e?.message}`);
    }
  }

  /** Stream: posições abertas + lançamentos da última hora dos devs acompanhados. */
  private async updateWatched(): Promise<void> {
    const snipers = await this.prisma.getReadClient().devSnipe.findMany({
      where: { status: { in: ['ACTIVE', 'PAUSED', 'DONE'] } },
      select: { dev: true },
      distinct: ['dev'],
      take: 2_000,
    });
    const { watched } = await this.launches.trending();
    const devs = [...new Set([...snipers.map((s) => s.dev), ...watched])];
    const recent = await this.launches.recentMints(devs, RECENT_LAUNCH_MS);
    this.stream.setWatchedMints([...this.byMint.keys(), ...recent]);
  }

  // ───────────────────────────── Eventos ─────────────────────────────

  @OnEvent(PUMP_TRADE_EVENT, { async: true })
  async onTrade(ev: PumpTradeEvent): Promise<void> {
    const list = this.byMint.get(ev.mint);
    if (!list?.length) return;
    // Preço em SOL por token (UI): MC ÷ 1 bi de supply; sem MC, o preço do próprio trade.
    const price = ev.mcSol != null ? ev.mcSol / 1e9 : ev.solAmount / ev.tokenAmount;
    if (ev.side === 'SELL' && list.some((p) => p.dev === ev.trader)) this.devSold.add(ev.mint);
    this.lastPriceAt.set(ev.mint, Date.now());
    await this.evaluate(ev.mint, price);
  }

  @OnEvent(PUMP_MIGRATION_EVENT, { async: true })
  async onMigration(ev: PumpMigrationEvent): Promise<void> {
    this.migrated.add(ev.mint);
    if (this.byMint.has(ev.mint)) await this.evaluate(ev.mint, null);
  }

  /** Preço de reserva (Jupiter) para posições sem trade recente no stream. */
  @Interval(15_000)
  async stalePrices(): Promise<void> {
    if (this.exec.mode === 'off' || !this.stream.status().leader) return;
    const now = Date.now();
    const stale = [...this.byMint.keys()].filter((m) => now - (this.lastPriceAt.get(m) ?? 0) > STALE_PRICE_MS);
    if (!stale.length) return;
    try {
      const values = await this.prices.valueSol(stale.map((mint) => ({ mint, rawTokens: '1000000' })));
      for (let i = 0; i < stale.length; i++) {
        // 10^6 unidades mínimas = 1 token (pump.fun: 6 casas) → valor = preço por token.
        const v = values[i];
        if (v != null && v > 0) await this.evaluate(stale[i], v);
      }
    } catch (e: any) {
      this.logger.debug(`Snipe: preço de reserva falhou: ${e?.message}`);
    }
  }

  // ───────────────────────────── Regras ─────────────────────────────

  /** Reavalia as posições do token. `price` null = só eventos (migração). */
  private async evaluate(mint: string, price: number | null): Promise<void> {
    if (this.busy.has(mint)) return; // um trade por vez por token; o próximo reavalia
    this.busy.add(mint);
    try {
      if (price != null) this.lastPrice.set(mint, price);
      const last = price ?? this.lastPrice.get(mint) ?? null;
      for (const p of this.byMint.get(mint) ?? []) {
        const entry = entryPrice(p.costSol, p.tokens);
        if (last != null && last > p.peak) await this.raisePeak(p, last);
        // Sem preço conhecido: só as regras de evento (preço = topo = entrada não dispara as de %).
        const hit = ruleToFire(p.config.sell.rules, {
          entryPrice: entry,
          price: last ?? entry,
          peak: last == null ? entry : p.peak,
          rulesFired: p.rulesFired,
          migrated: this.migrated.has(mint),
          devSold: this.devSold.has(mint),
        });
        if (hit) await this.fire(p, hit.index, hit.fraction);
      }
    } finally {
      this.busy.delete(mint);
    }
  }

  private async raisePeak(p: OpenPos, price: number): Promise<void> {
    const old = p.peak;
    p.peak = price;
    if (price < old * PEAK_PERSIST_STEP) return;
    await this.prisma.getWriteClient().snipePosition.updateMany({
      where: { snipeId: p.snipeId, mint: p.mint, simulated: p.simulated, closedAt: null },
      data: { peakPriceSol: new D(price.toPrecision(20)) },
    });
  }

  /** Ordem de venda + regra marcada, numa transação (dispara uma vez por posição). */
  private async fire(p: OpenPos, index: number, fraction: number): Promise<void> {
    p.rulesFired = [...p.rulesFired, index];
    const runAt = sellRunAt(new Date(), sellDelay(p.config));
    const sourceId = `rule:${index}:${p.openedAt.getTime()}`;
    try {
      await this.prisma.getWriteClient().$transaction(async (tx) => {
        const pos = await tx.snipePosition.findUnique({
          where: { snipeId_mint_simulated: { snipeId: p.snipeId, mint: p.mint, simulated: p.simulated } },
          select: { rulesFired: true, closedAt: true },
        });
        if (!pos || pos.closedAt || pos.rulesFired.includes(index)) return;
        await tx.snipePosition.update({
          where: { snipeId_mint_simulated: { snipeId: p.snipeId, mint: p.mint, simulated: p.simulated } },
          data: { rulesFired: { push: index } },
        });
        await tx.snipeEvent.create({
          data: {
            snipeId: p.snipeId,
            userId: p.userId,
            trigger: 'RULE',
            sourceId,
            side: 'SELL',
            mint: p.mint,
            decision: 'PENDING',
            reason: `rule:${p.config.sell.rules[index]?.kind ?? 'unknown'}`,
            planFraction: new D(fraction.toFixed(6)),
            runAt,
          },
        });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
      this.logger.error(`Snipe ${p.snipeId}: regra ${index} de ${p.mint} não disparou: ${(e as Error).message}`);
    }
  }
}
