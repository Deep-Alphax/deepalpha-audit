/*
 * Modo de execução do Copy Trade (rollout decidido em 2026-10-20):
 *
 *   off     → o motor nem cria ordens; telas mostram os copies sem execução.
 *   shadow  → o motor decide de verdade e o signer cota no Jupiter, mas NÃO
 *             assina nem envia: grava o que faria (decision SHADOW).
 *   live    → assina e envia — SÓ para os usuários de `COPY_LIVE_USER_IDS`
 *             (allowlist); os demais seguem em shadow. Fase 3 = `*`.
 *
 * Tetos de valor valem em qualquer modo e por cima do que o usuário escolher.
 */

export type ExecMode = 'off' | 'shadow' | 'live';

export interface ExecConfig {
  mode: ExecMode;
  /** `*` libera todos (fase 3). */
  liveUserIds: ReadonlySet<string>;
  globalMaxBuySol: number;
  maxDailySolPerUser: number;
  maxTipLamports: number;
  maxPriorityLamports: number;
  /** Gorjeta Jito por tx quando o copy pede anti-MEV. */
  jitoTipLamports: number;
}

export function execConfigFromEnv(env: (k: string) => string | undefined): ExecConfig {
  const mode = env('COPY_EXECUTION_MODE');
  const num = (k: string, d: number) => {
    const v = Number(env(k));
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    mode: mode === 'shadow' || mode === 'live' ? mode : 'off',
    liveUserIds: new Set(
      (env('COPY_LIVE_USER_IDS') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    globalMaxBuySol: num('COPY_GLOBAL_MAX_BUY_SOL', 1),
    maxDailySolPerUser: num('COPY_MAX_DAILY_SOL', 5),
    maxTipLamports: num('COPY_MAX_TIP_LAMPORTS', 1_000_000),
    maxPriorityLamports: num('COPY_MAX_PRIORITY_LAMPORTS', 50_000_000),
    jitoTipLamports: num('COPY_JITO_TIP_LAMPORTS', 100_000),
  };
}

/** Modo que vale para UM usuário: live só com allowlist. */
export function modeFor(cfg: ExecConfig, userId: string): ExecMode {
  if (cfg.mode !== 'live') return cfg.mode;
  return cfg.liveUserIds.has('*') || cfg.liveUserIds.has(userId) ? 'live' : 'shadow';
}

/**
 * Shadow e live NUNCA se misturam (decisão 2026-10-20): posições e resultados
 * do modo atual do usuário. `off` conta como simulado — nada executa.
 */
export function isSimulated(mode: ExecMode): boolean {
  return mode !== 'live';
}

/** Decisões que contam como "operou" no modo: live = COPIED, shadow/off = SHADOW. */
export function filledDecisions(mode: ExecMode): Array<'COPIED' | 'SHADOW'> {
  return isSimulated(mode) ? ['SHADOW'] : ['COPIED'];
}

/** Ordens em andamento + as que operaram no modo (compras do dia, "já comprou"). */
export function activeDecisions(mode: ExecMode): Array<'PENDING' | 'EXECUTING' | 'COPIED' | 'SHADOW'> {
  return ['PENDING', 'EXECUTING', ...filledDecisions(mode)];
}
