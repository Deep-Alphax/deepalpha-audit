/*
 * Regras de negócio do Tracker (decididas em 2026-10-01, ver
 * .claude/memory/decisions.md). Constantes NOMEADAS para ajustar sem migration.
 */

/** Acerto (call ou compra): MC chegou a ≥ HIT_MULTIPLE × o MC do momento… */
export const HIT_MULTIPLE = 2;
/** …dentro desta janela. */
export const HIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Runner: token que fez ≥ RUNNER_MULTIPLE do 1º MC visto… */
export const RUNNER_MULTIPLE = 5;
/** …em até esta janela desde o 1º MC visto. */
export const RUNNER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Heavy strike: compra ≥ STRIKE_MULTIPLE × a mediana das compras 30d. */
export const STRIKE_MULTIPLE = 5;
/** Mínimo de compras anteriores para a mediana valer algo. */
export const STRIKE_MIN_SAMPLES = 5;
export const STRIKE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/** Confluence: ≥ CONFLUENCE_MIN_WALLETS KOLs distintos comprando… */
export const CONFLUENCE_MIN_WALLETS = 3;
/** …dentro desta janela. */
export const CONFLUENCE_WINDOW_MS = 60 * 60 * 1000;
/** Token com compra mais nova que isto ganha o selo "Live". */
export const LIVE_WINDOW_MS = 15 * 60 * 1000;

/** Multi Buys: tokens com ≥ 2 KOLs comprando nesta janela. */
export const MULTI_BUY_MIN_WALLETS = 2;
export const MULTI_BUY_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Net Flows: compras − vendas (USD) por token nesta janela. */
export const NET_FLOW_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Top sources: mínimo de calls avaliadas no período para entrar no ranking. */
export const SOURCES_MIN_CALLS = 10;
export const SOURCE_PERIODS = { '7d': 7, '15d': 15 } as const;
export type SourcePeriod = keyof typeof SOURCE_PERIODS;

/** Relação call × trade: até quanto tempo um trade ainda "fala" com a call. */
export const CALL_RELATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Histórico de acertos do KOL exibido no card de strike ("8 de 11"). */
export const HITS_HISTORY = 11;

/** Discovery: quantos runners recentes entram na conta "pegou X dos últimos N". */
export const DISCOVERY_RUNNERS = 6;
/** Mínimo de runners pegos para a carteira aparecer. */
export const DISCOVERY_MIN_CAUGHT = 2;

// ───────────────────────── Drawer do token (2026-10-08) ─────────────────────────

/** Série de mercado (TrackerTokenTick): quanto fica guardado e a janela do gráfico. */
export const TICK_RETENTION_MS = 3 * 60 * 60 * 1000;
export const CHART_WINDOW_MS = 60 * 60 * 1000;

/** Rug: liquidez caiu a ≤ max(piso, fração do pico), depois de um pico relevante. */
export const RUG_MIN_PEAK_LIQ_USD = 5_000;
export const RUG_FLOOR_LIQ_USD = 500;
export const RUG_PEAK_FRACTION = 0.05;

/** Sinais de saída: queda de liquidez nesta janela, a partir desta fração… */
export const EXIT_LIQ_WINDOW_MS = 15 * 60 * 1000;
export const EXIT_LIQ_DROP = 0.4;
/** …ou MC abaixo do topo da última hora por esta fração. */
export const EXIT_MC_DROP = 0.5;

/** Holders limpos: top 10 (fora o pool) com no máximo esta % do supply. */
export const CLEAN_TOP10_PCT = 30;
/** Volume acelerando: volume da última hora ≥ fator × a média horária das 6h. */
export const VOLUME_ACCEL_FACTOR = 1.5;

/** Deep Score: faixas do rótulo (Strong / Moderate / Danger). */
export const DEEP_SCORE_STRONG = 65;
export const DEEP_SCORE_MODERATE = 40;

/** Evento interno: um card do feed mudou (WS empurra p/ a sala PRO). */
export const TRACKER_UPDATED_EVENT = 'tracker.updated';
/** Evento interno: o conjunto de carteiras observadas mudou (re-registrar webhooks). */
export const TRACKER_WALLETS_CHANGED_EVENT = 'tracker.wallets.changed';

// ───────────────────── Carteira avulsa do Copy Trade (2026-10-22) ─────────────────────

/**
 * Wallet Copy de QUALQUER carteira Solana: a carteira sem KOL do preset entra
 * no Tracker com um kolId sintético `wallet:<base58>`. Assim o pipeline
 * inteiro (webhook → TrackerTrade → `tracker.trade.created` → motor do copy)
 * funciona sem tabela nova. As telas do Tracker (feed, confluência, Deep
 * Score…) EXCLUEM esses ids — não é KOL, só alguém que um usuário copia.
 */
export const COPY_WALLET_PREFIX = 'wallet:';

export function copyWalletId(address: string): string {
  return `${COPY_WALLET_PREFIX}${address}`;
}

export function isCopyWalletId(kolId: string): boolean {
  return kolId.startsWith(COPY_WALLET_PREFIX);
}

/** Nome exibido da carteira avulsa: "7xKX…9fQ2" (aceita o endereço ou o kolId). */
export function copyWalletLabel(addressOrId: string): string {
  const a = isCopyWalletId(addressOrId) ? addressOrId.slice(COPY_WALLET_PREFIX.length) : addressOrId;
  return a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

/** Evento interno: o conjunto de carteiras avulsas copiadas mudou (copy criado/encerrado). */
export const COPY_WALLETS_CHANGED_EVENT = 'copy-trade.wallets.changed';

export interface TrackerUpdatedEvent {
  threadId: string;
  kind: 'trade' | 'call';
}

/**
 * Evento interno: um swap NOVO de carteira de KOL foi gravado (não reentregas).
 * Consumido pelo executor do Copy Trade — leva o trade inteiro para a decisão
 * não precisar reler o banco.
 */
export const TRACKER_TRADE_CREATED_EVENT = 'tracker.trade.created';

export interface TrackerTradeCreatedEvent {
  id: string;
  kolId: string;
  chain: string;
  wallet: string;
  mint: string;
  side: 'BUY' | 'SELL';
  /** Unidades do token (decimal, como o provider reporta). */
  tokenAmount: number;
  quoteSymbol: string;
  quoteAmount: number;
  mcUsd: number | null;
  blockTime: Date;
}
