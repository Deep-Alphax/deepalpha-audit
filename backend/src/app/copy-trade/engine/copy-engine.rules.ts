import { CopyConfig, CopyTarget, LIMITS } from './copy-config';

/*
 * Regras PURAS do executor de copy (decisão 2026-10-20) — sem Prisma, sem RPC,
 * testáveis com objetos na mão (`copy-engine.rules.spec.ts`). O serviço junta
 * os fatos (saldo, token, contadores) e grava o que estas funções decidirem.
 */

/** Saldo que a W1 sempre guarda para taxas (rede + prioridade + ATA). */
export const FEE_RESERVE_SOL = 0.02;
/** Abaixo disto não vale enviar (taxa come a compra). */
export const MIN_ORDER_SOL = LIMITS.minBuySol;

export type CopyState = 'ACTIVE' | 'PAUSED' | 'STOPPED' | 'ENDED';

export type Verdict =
  | { decision: 'PENDING'; planSol?: number; planFraction?: number }
  | { decision: 'IGNORED' | 'NOT_COPIED'; reason: string; planSol?: number; planFraction?: number };

export interface BuyFacts {
  status: CopyState;
  stopReason: string | null;
  config: CopyConfig;
  /** Quanto o KOL pôs na compra (SOL). */
  kolQuoteSol: number;
  token: { mcUsd: number | null; liquidityUsd: number | null; deepScore: number | null };
  /** Compras COPIADAS (ou na fila) deste copy nas últimas 24 h. */
  buysToday: number;
  /** Este copy já comprou este token antes (qualquer momento). */
  alreadyBought: boolean;
  /** Saldo da W1 (SOL); null = leitura falhou. */
  balanceSol: number | null;
  /** Teto global por ordem (kill switch de valor), SOL. */
  globalMaxBuySol: number;
}

/** Quanto comprar pelas regras do copy (antes de saldo e filtros). */
export function buyAmount(config: CopyConfig, kolQuoteSol: number, globalMaxBuySol: number): number {
  const { mode, amountSol, percent } = config.buy;
  const raw =
    mode === 'fixed'
      ? amountSol
      : mode === 'percent'
        ? Math.min(amountSol, (kolQuoteSol * percent) / 100)
        : Math.min(amountSol, kolQuoteSol);
  return round9(Math.min(raw, globalMaxBuySol, LIMITS.maxBuySol));
}

/**
 * Decide uma COMPRA do KOL. Ordem importa: estado do copy → regras do usuário
 * (filtros e proteção: IGNORED) → condições da conta (limite do dia, saldo:
 * NOT_COPIED). Assim a linha do tempo diz o motivo mais útil.
 */
export function decideBuy(f: BuyFacts): Verdict & { stopForBalance?: boolean } {
  if (f.status === 'PAUSED') return { decision: 'NOT_COPIED', reason: 'paused' };
  if (f.status === 'STOPPED') return { decision: 'NOT_COPIED', reason: stopReasonCode(f.stopReason) };

  const planSol = buyAmount(f.config, f.kolQuoteSol, f.globalMaxBuySol);
  const flt = f.config.filters;
  const prot = f.config.protection;

  if (planSol < MIN_ORDER_SOL) return { decision: 'IGNORED', reason: 'amount_too_small', planSol };
  if (flt.oncePerToken && f.alreadyBought) return { decision: 'IGNORED', reason: 'already_bought', planSol };
  if (flt.mcMinUsd != null || flt.mcMaxUsd != null) {
    if (f.token.mcUsd == null) return { decision: 'IGNORED', reason: 'mc_unknown', planSol };
    if (flt.mcMinUsd != null && f.token.mcUsd < flt.mcMinUsd) return { decision: 'IGNORED', reason: 'mc_below_min', planSol };
    if (flt.mcMaxUsd != null && f.token.mcUsd > flt.mcMaxUsd) return { decision: 'IGNORED', reason: 'mc_above_max', planSol };
  }
  if (flt.liqMinUsd != null) {
    if (f.token.liquidityUsd == null) return { decision: 'IGNORED', reason: 'liquidity_unknown', planSol };
    if (f.token.liquidityUsd < flt.liqMinUsd) return { decision: 'IGNORED', reason: 'liquidity_below_min', planSol };
  }
  if (prot.minDeepScore != null) {
    // Sem score (provider fora/sem crédito) NÃO compra — fail secure.
    if (f.token.deepScore == null) return { decision: 'IGNORED', reason: 'deep_score_unknown', planSol };
    if (f.token.deepScore < prot.minDeepScore) {
      return { decision: 'IGNORED', reason: `deep_score:${f.token.deepScore}`, planSol };
    }
  }
  if (flt.maxBuysPerDay != null && f.buysToday >= flt.maxBuysPerDay) {
    return { decision: 'NOT_COPIED', reason: 'daily_limit', planSol };
  }
  if (f.balanceSol == null) return { decision: 'NOT_COPIED', reason: 'balance_unavailable', planSol };
  if (f.balanceSol < planSol + FEE_RESERVE_SOL + f.config.execution.priorityFeeSol) {
    return { decision: 'NOT_COPIED', reason: 'low_balance', planSol, stopForBalance: true };
  }
  return { decision: 'PENDING', planSol };
}

export interface SellFacts {
  status: CopyState;
  stopReason: string | null;
  config: CopyConfig;
  /** Tokens que este copy segura do token (0 = nada a vender). */
  positionTokens: number;
  /** Tokens que o KOL vendeu e o que ele tinha ANTES da venda (null = desconhecido). */
  kolSoldTokens: number;
  kolHeldBefore: number | null;
}

/**
 * Decide uma VENDA do KOL. `null` = nada a registrar (não temos posição).
 * "Vender junto" vende a mesma FRAÇÃO que ele vendeu; posição do KOL
 * desconhecida (comprou antes do Tracker) → vende tudo, o mais seguro para
 * quem copia.
 */
export function decideSell(f: SellFacts): Verdict | null {
  if (!(f.positionTokens > 0)) return null;
  if (f.status === 'PAUSED') return { decision: 'NOT_COPIED', reason: 'paused' };
  if (f.config.sell.mode === 'none') return { decision: 'IGNORED', reason: 'manual_sell' };
  if (f.config.sell.mode === 'targets') return { decision: 'IGNORED', reason: 'own_targets' };
  // STOPPED por saldo ainda vende junto: vender devolve SOL e reduz o risco.
  if (f.status === 'STOPPED' && f.stopReason === 'LOSS_LIMIT') {
    return { decision: 'NOT_COPIED', reason: 'stopped:loss_limit' };
  }
  const fraction = sellFraction(f.kolSoldTokens, f.kolHeldBefore);
  return { decision: 'PENDING', planFraction: fraction };
}

export function sellFraction(sold: number, heldBefore: number | null): number {
  if (heldBefore == null || !(heldBefore > 0) || !(sold > 0)) return 1;
  const fr = sold / heldBefore;
  // Vendeu ≥ 98%: trata como "tudo" (poeira não vira posição órfã).
  return fr >= 0.98 ? 1 : Math.max(0.01, Math.min(1, round6(fr)));
}

export interface PositionFacts {
  tokens: number;
  costSol: number;
  /** Valor atual da posição em SOL. */
  valueSol: number;
  targetsHit: number[];
}

/**
 * Metas de "Minhas metas" que disparam agora (índice + fração a vender da
 * posição atual). Lucro: variação ≥ atPct; perda: variação ≤ atPct. Cada meta
 * dispara uma vez por posição. Se várias dispararem juntas, a maior fração vence
 * (vender 100% torna as outras inúteis).
 */
export function targetsToFire(p: PositionFacts, targets: CopyTarget[]): { index: number; fraction: number } | null {
  if (!(p.tokens > 0) || !(p.costSol > 0)) return null;
  const changePct = ((p.valueSol - p.costSol) / p.costSol) * 100;
  let best: { index: number; fraction: number } | null = null;
  targets.forEach((t, index) => {
    if (p.targetsHit.includes(index)) return;
    const fires = t.kind === 'profit' ? changePct >= t.atPct : changePct <= t.atPct;
    if (!fires) return;
    const fraction = Math.max(0.01, Math.min(1, t.sellPct / 100));
    if (!best || fraction > best.fraction) best = { index, fraction };
  });
  return best;
}

/**
 * Limite de perda em 24 h ("Pausar se perder 20% em 24 h"): resultado das
 * últimas 24 h (realizado + aberto) sobre o capital posto nesse período.
 */
export function lossLimitHit(
  limitPct: number | null,
  window: { realizedSol: number; unrealizedSol: number; deployedSol: number },
): boolean {
  if (limitPct == null || !(window.deployedSol > 0)) return false;
  const pct = ((window.realizedSol + window.unrealizedSol) / window.deployedSol) * 100;
  return pct <= -Math.abs(limitPct);
}

/** Copy STOPPED por saldo volta sozinho quando o saldo cobre a próxima compra. */
export function balanceRecovered(config: CopyConfig, balanceSol: number): boolean {
  return balanceSol >= config.buy.amountSol + FEE_RESERVE_SOL + config.execution.priorityFeeSol;
}

function stopReasonCode(r: string | null): string {
  return r === 'LOSS_LIMIT' ? 'stopped:loss_limit' : 'low_balance';
}

const round9 = (n: number) => Math.round(n * 1e9) / 1e9;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
