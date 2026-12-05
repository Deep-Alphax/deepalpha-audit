/*
 * Configuração de um copy (drawer "Configurar copy", Figma 1618:29922) —
 * guardada como JSON versionado em `Copy.config`. Validação de forma no DTO
 * (`dto/copy.dto.ts`); aqui os tipos, o padrão do Figma e os limites que o
 * servidor impõe por cima do que o usuário escolhe.
 */

export type BuyMode = 'match' | 'fixed' | 'percent';
export type SellMode = 'follow' | 'targets' | 'none';

export interface CopyTarget {
  kind: 'profit' | 'loss';
  /** Variação da posição que dispara: +100 = dobrou; −50 = metade. */
  atPct: number;
  /** % da posição ATUAL a vender quando dispara (1–100). */
  sellPct: number;
}

export interface CopyConfig {
  v: 1;
  buy: {
    /** match = igual a ele (até o teto) · fixed = valor fixo · percent = % do valor dele (até o teto). */
    mode: BuyMode;
    /** Teto (match/percent) ou o valor (fixed), em SOL. */
    amountSol: number;
    /** Só `percent`. */
    percent: number;
  };
  sell: {
    mode: SellMode;
    /** Só `targets` ("Minhas metas"). */
    targets: CopyTarget[];
  };
  protection: {
    /** Deep Score mínimo do token (0–100); null = sem mínimo. */
    minDeepScore: number | null;
    /**
     * Ainda sem fonte de dados (sinais `dev`/`bundle` são sempre "unknown" no
     * Tracker). Guardados para quando houver fonte; hoje o front os mostra
     * desabilitados e o motor os IGNORA — tratar desconhecido como "barra"
     * travaria todo copy, e como "passa" mentiria proteção.
     */
    skipIfDevSold: boolean;
    maxBundlePct: number | null;
    /** Para o copy (STOPPED · LOSS_LIMIT) se perder X% em 24 h; null = desligado. */
    pauseOnLossPct24h: number | null;
  };
  filters: {
    mcMinUsd: number | null;
    mcMaxUsd: number | null;
    liqMinUsd: number | null;
    maxBuysPerDay: number | null;
    /** Ignora recompras do mesmo token. */
    oncePerToken: boolean;
  };
  execution: {
    /** Taxa de prioridade por transação, em SOL. */
    priorityFeeSol: number;
    /** Envia via Jito (bundle) em vez do RPC público. */
    antiMev: boolean;
    /** Slippage máximo (bps). */
    slippageBps: number;
  };
}

/** Padrão do Figma ("Configurar copy · Padrão"). */
export const DEFAULT_COPY_CONFIG: CopyConfig = {
  v: 1,
  buy: { mode: 'match', amountSol: 0.5, percent: 10 },
  sell: {
    mode: 'follow',
    targets: [
      { kind: 'profit', atPct: 100, sellPct: 50 },
      { kind: 'profit', atPct: 300, sellPct: 100 },
      { kind: 'loss', atPct: -50, sellPct: 100 },
    ],
  },
  protection: { minDeepScore: 60, skipIfDevSold: false, maxBundlePct: null, pauseOnLossPct24h: null },
  filters: { mcMinUsd: 50_000, mcMaxUsd: 5_000_000, liqMinUsd: 20_000, maxBuysPerDay: 5, oncePerToken: true },
  execution: { priorityFeeSol: 0.008, antiMev: true, slippageBps: 1500 },
};

/** Limites do servidor — valem mesmo que o front mande outra coisa. */
export const LIMITS = {
  minBuySol: 0.01,
  maxBuySol: 50,
  maxPriorityFeeSol: 0.05,
  minSlippageBps: 50,
  maxSlippageBps: 5000,
  maxTargets: 6,
} as const;
