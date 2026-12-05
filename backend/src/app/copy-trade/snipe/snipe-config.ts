import { BadRequestException } from '@nestjs/common';

/*
 * Configuração de um Dev Snipe (drawer "Novo Dev Snipe", Figma 1646:36228 /
 * 1646:36614 e tipos de regra 1661:42194) — guardada como JSON versionado em
 * `DevSnipe.config`. Forma no DTO; aqui os tipos, o padrão do Figma, os
 * limites do servidor e as regras entre campos (`checkSnipeConfig`).
 * Espelhada em `frontend/src/lib/api/devSnipe.ts`.
 */

export type SnipeRule =
  /** Lucro: vende `sellPct` quando o preço sobe `atPct` acima da entrada. */
  | { kind: 'tp'; atPct: number; sellPct: number }
  /** Perda: vende `sellPct` quando o preço cai a `atPct` (negativo). */
  | { kind: 'sl'; atPct: number; sellPct: number }
  /** Trailing de lucro: em lucro, acompanha o topo e vende se recuar `pullbackPct`. */
  | { kind: 'trail_tp'; pullbackPct: number; sellPct: number }
  /** Trailing de perda: vende se cair `dropPct` do maior preço desde a compra. */
  | { kind: 'trail_sl'; dropPct: number; sellPct: number }
  /** Atraso: AJUSTE GERAL (decisão 2026-10-22) — toda venda espera entre `minS` e `maxS`. */
  | { kind: 'delay'; minS: number; maxS: number }
  /** Vende quando a carteira do dev vender o token. */
  | { kind: 'dev_sold'; sellPct: number }
  /** Vende quando o token sai da bonding curve. */
  | { kind: 'migrated'; sellPct: number };

export type SnipeRuleKind = SnipeRule['kind'];
export const RULE_KINDS: readonly SnipeRuleKind[] = ['tp', 'sl', 'trail_tp', 'trail_sl', 'delay', 'dev_sold', 'migrated'];

export interface SnipeConfig {
  v: 1;
  /** "Valor por snipe" (SOL) — comprado em cada token novo do dev. */
  amountSol: number;
  /** "Snipes: para depois de N tokens"; null = sem limite. */
  maxTokens: number | null;
  sell: { mode: 'none' | 'rules'; rules: SnipeRule[] };
  /** slippage null = automático (`AUTO_SLIPPAGE_BPS`). */
  execution: { slippageBps: number | null; priorityFeeSol: number; antiMev: boolean };
}

/** Padrão do Figma ("Novo Dev Snipe · vazio"). */
export const DEFAULT_SNIPE_CONFIG: SnipeConfig = {
  v: 1,
  amountSol: 0.5,
  maxTokens: 1,
  sell: { mode: 'none', rules: [] },
  execution: { slippageBps: null, priorityFeeSol: 0.008, antiMev: true },
};

/**
 * "Slippage auto": token recém-lançado anda muito no primeiro minuto, e uma
 * compra que falha por slippage perde o lançamento inteiro. Venda tolera um
 * pouco menos (sempre dá para tentar de novo).
 */
export const AUTO_SLIPPAGE_BPS = { buy: 3000, sell: 2500 } as const;

export const SNIPE_LIMITS = {
  minBuySol: 0.01,
  maxBuySol: 10,
  maxTokens: 100,
  maxRules: 10,
  maxPriorityFeeSol: 0.05,
  minSlippageBps: 100,
  maxSlippageBps: 5000,
  maxTpPct: 100_000,
  maxDelayS: 600,
} as const;

/** Casas decimais de todo token da pump.fun (supply fixo de 1 bilhão). */
export const PUMP_DECIMALS = 6;

export function slippageFor(c: SnipeConfig, side: 'BUY' | 'SELL'): number {
  return c.execution.slippageBps ?? (side === 'BUY' ? AUTO_SLIPPAGE_BPS.buy : AUTO_SLIPPAGE_BPS.sell);
}

/** Atraso geral das vendas (a regra "delay"); null = vende na hora. */
export function sellDelay(c: SnipeConfig): { minS: number; maxS: number } | null {
  if (c.sell.mode !== 'rules') return null;
  const d = c.sell.rules.find((r): r is Extract<SnipeRule, { kind: 'delay' }> => r.kind === 'delay');
  return d ? { minS: d.minS, maxS: d.maxS } : null;
}

const bad = (m: string) => new BadRequestException(m);
const between = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;

/**
 * Regras entre campos que o DTO não expressa (a forma de cada regra depende
 * do `kind`). Devolve a config normalizada (só os campos de cada regra).
 */
export function checkSnipeConfig(c: SnipeConfig): SnipeConfig {
  if (!between(c.amountSol, SNIPE_LIMITS.minBuySol, SNIPE_LIMITS.maxBuySol)) {
    throw bad(`Amount must be between ${SNIPE_LIMITS.minBuySol} and ${SNIPE_LIMITS.maxBuySol} SOL.`);
  }
  if (c.maxTokens != null && !(Number.isInteger(c.maxTokens) && between(c.maxTokens, 1, SNIPE_LIMITS.maxTokens))) {
    throw bad(`Stop after 1 to ${SNIPE_LIMITS.maxTokens} tokens, or no limit.`);
  }
  const e = c.execution;
  if (!between(e.priorityFeeSol, 0, SNIPE_LIMITS.maxPriorityFeeSol)) throw bad('Priority fee is out of range.');
  if (e.slippageBps != null && !between(e.slippageBps, SNIPE_LIMITS.minSlippageBps, SNIPE_LIMITS.maxSlippageBps)) {
    throw bad('Slippage is out of range.');
  }

  const rules = c.sell.mode === 'rules' ? c.sell.rules.map(normalizeRule) : [];
  if (rules.length > SNIPE_LIMITS.maxRules) throw bad(`Up to ${SNIPE_LIMITS.maxRules} rules.`);
  if (rules.filter((r) => r.kind === 'delay').length > 1) throw bad('Only one delay rule.');
  if (c.sell.mode === 'rules' && !rules.some((r) => r.kind !== 'delay')) {
    throw bad('Add at least one sell rule or pick "Don\'t sell".');
  }
  return {
    v: 1,
    amountSol: c.amountSol,
    maxTokens: c.maxTokens ?? null,
    sell: { mode: c.sell.mode, rules },
    execution: { slippageBps: e.slippageBps ?? null, priorityFeeSol: e.priorityFeeSol, antiMev: !!e.antiMev },
  };
}

function normalizeRule(r: SnipeRule): SnipeRule {
  const sell = (v: number) => {
    if (!(Number.isInteger(v) && between(v, 1, 100))) throw bad('Sell percentage must be 1 to 100.');
    return v;
  };
  switch (r.kind) {
    case 'tp':
      if (!between(r.atPct, 1, SNIPE_LIMITS.maxTpPct)) throw bad('Profit targets must be above 0%.');
      return { kind: 'tp', atPct: r.atPct, sellPct: sell(r.sellPct) };
    case 'sl':
      if (!between(r.atPct, -99, -1)) throw bad('Loss limits must be between −1% and −99%.');
      return { kind: 'sl', atPct: r.atPct, sellPct: sell(r.sellPct) };
    case 'trail_tp':
      if (!between(r.pullbackPct, 1, 99)) throw bad('Trailing pullback must be 1% to 99%.');
      return { kind: 'trail_tp', pullbackPct: r.pullbackPct, sellPct: sell(r.sellPct) };
    case 'trail_sl':
      if (!between(r.dropPct, 1, 99)) throw bad('Trailing drop must be 1% to 99%.');
      return { kind: 'trail_sl', dropPct: r.dropPct, sellPct: sell(r.sellPct) };
    case 'delay':
      if (!(between(r.minS, 0, SNIPE_LIMITS.maxDelayS) && between(r.maxS, r.minS, SNIPE_LIMITS.maxDelayS))) {
        throw bad(`Delay must be between 0 and ${SNIPE_LIMITS.maxDelayS} seconds, min ≤ max.`);
      }
      return { kind: 'delay', minS: Math.round(r.minS), maxS: Math.round(r.maxS) };
    case 'dev_sold':
      return { kind: 'dev_sold', sellPct: sell(r.sellPct) };
    case 'migrated':
      return { kind: 'migrated', sellPct: sell(r.sellPct) };
    default:
      throw bad('Unknown rule.');
  }
}
