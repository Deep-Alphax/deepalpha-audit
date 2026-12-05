import { PUMP_DECIMALS, SnipeConfig, SnipeRule } from './snipe-config';

/*
 * Regras PURAS do Dev Snipe (decisão 2026-10-22) — sem Prisma, testáveis com
 * objetos na mão (`snipe.rules.spec.ts`): estatística do dev, decisão de
 * compra no lançamento e quais regras de venda disparam.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Janela de "taxa de migração" e "Devs em alta". */
export const DEV_WINDOW_DAYS = 30;
/** Barrinhas de lançamentos no card do dev. */
export const DEV_RECENT_LAUNCHES = 12;
/** "Devs em alta": mínimo de tokens na janela para a taxa valer alguma coisa. */
export const TRENDING_MIN_LAUNCHES = 5;
export const TRENDING_COUNT = 4;

// ───────────────────────────── Dev ─────────────────────────────

export interface LaunchFact {
  createdAt: Date;
  migrated: boolean;
  launchMcSol: number | null;
  peakMcSol: number | null;
}

export interface DevStats {
  tokens: number;
  migrated: number;
  /** % dos tokens da janela de 30 dias que migraram; null = nenhum token na janela. */
  migrationRate: number | null;
  bestMultiple: number | null;
  lastLaunchAt: string | null;
  /** Últimos lançamentos, do mais antigo ao mais novo: migrou? */
  recent: boolean[];
}

/** Estatística do dev a partir dos lançamentos dele (qualquer ordem). */
export function devStats(launches: LaunchFact[], now: Date): DevStats | null {
  if (!launches.length) return null;
  const sorted = [...launches].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const since = now.getTime() - DEV_WINDOW_DAYS * DAY_MS;
  const window = sorted.filter((l) => l.createdAt.getTime() >= since);
  const multiples = sorted
    .map((l) => (l.launchMcSol && l.peakMcSol ? l.peakMcSol / l.launchMcSol : null))
    .filter((m): m is number => m != null && Number.isFinite(m) && m > 0);
  return {
    tokens: sorted.length,
    migrated: sorted.filter((l) => l.migrated).length,
    migrationRate: window.length ? Math.round((window.filter((l) => l.migrated).length / window.length) * 100) : null,
    bestMultiple: multiples.length ? round1(Math.max(...multiples)) : null,
    lastLaunchAt: sorted[sorted.length - 1].createdAt.toISOString(),
    recent: sorted.slice(-DEV_RECENT_LAUNCHES).map((l) => l.migrated),
  };
}

// ───────────────────────────── Compra ─────────────────────────────

export type BuyVerdict =
  | { decision: 'PENDING'; planSol: number }
  | { decision: 'NOT_COPIED'; reason: string };

/** Lançamento de um dev snipado: compra? (o limite de tokens é checado à parte, atômico). */
export function decideLaunchBuy(p: {
  status: 'ACTIVE' | 'PAUSED' | 'DONE' | 'ENDED';
  config: SnipeConfig;
  globalMaxBuySol: number;
}): BuyVerdict {
  if (p.status === 'PAUSED') return { decision: 'NOT_COPIED', reason: 'paused' };
  if (p.status !== 'ACTIVE') return { decision: 'NOT_COPIED', reason: 'inactive' };
  return { decision: 'PENDING', planSol: Math.min(p.config.amountSol, p.globalMaxBuySol) };
}

// ───────────────────────────── Venda ─────────────────────────────

export interface RuleFacts {
  /** Preço de entrada e atual em SOL por token (UI). */
  entryPrice: number;
  price: number;
  /** Maior preço desde a compra (inclui o atual). */
  peak: number;
  rulesFired: number[];
  migrated: boolean;
  devSold: boolean;
}

/**
 * Regra que dispara agora (índice + fração da posição ATUAL a vender). Cada
 * regra dispara uma vez por posição; se várias dispararem juntas, a maior
 * fração vence (vender 100% torna as outras inúteis) — como as metas do copy.
 * "Atraso" nunca dispara: é ajuste de todas as vendas.
 */
export function ruleToFire(rules: SnipeRule[], f: RuleFacts): { index: number; fraction: number } | null {
  if (!(f.entryPrice > 0) || !(f.price > 0)) return null;
  const change = (f.price / f.entryPrice - 1) * 100;
  const fromPeak = f.peak > 0 ? (1 - f.price / f.peak) * 100 : 0;
  let best: { index: number; fraction: number } | null = null;
  rules.forEach((r, index) => {
    if (f.rulesFired.includes(index)) return;
    if (!fires(r, change, fromPeak, f)) return;
    const fraction = 'sellPct' in r ? Math.max(0.01, Math.min(1, r.sellPct / 100)) : 0;
    if (fraction > 0 && (!best || fraction > best.fraction)) best = { index, fraction };
  });
  return best;
}

/** Folga de ponto flutuante: 1 − 1,6/2 dá 19,999…%, não 20%. */
const EPS = 1e-9;

function fires(r: SnipeRule, change: number, fromPeak: number, f: RuleFacts): boolean {
  switch (r.kind) {
    case 'tp':
      return change >= r.atPct - EPS;
    case 'sl':
      return change <= r.atPct + EPS;
    case 'trail_tp':
      // Só arma depois de subir; dispara no recuo AINDA em lucro (abaixo da entrada é o stop).
      return f.peak > f.entryPrice && f.price > f.entryPrice && fromPeak >= r.pullbackPct - EPS;
    case 'trail_sl':
      return fromPeak >= r.dropPct - EPS;
    case 'dev_sold':
      return f.devSold;
    case 'migrated':
      return f.migrated;
    default:
      return false;
  }
}

/** Preço de entrada (SOL por token UI) de uma posição em unidades mínimas. */
export function entryPrice(costSol: number, rawTokens: number): number {
  const ui = rawTokens / 10 ** PUMP_DECIMALS;
  return ui > 0 ? costSol / ui : 0;
}

/** Instante de execução de uma venda com o atraso geral (sorteado em [min, max]). */
export function sellRunAt(now: Date, delay: { minS: number; maxS: number } | null, rand: () => number = Math.random): Date {
  if (!delay) return now;
  const s = delay.minS + (delay.maxS - delay.minS) * rand();
  return new Date(now.getTime() + Math.round(s * 1000));
}

const round1 = (n: number) => Math.round(n * 10) / 10;
