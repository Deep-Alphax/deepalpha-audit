import type { Chain, FeedPlatform, TradeSide } from '@prisma/client';

/*
 * Contrato HTTP do Tracker (espelhado em frontend/src/lib/api/tracker.ts).
 * Dinheiro viaja como NUMBER já arredondado: é exibição, não contabilidade —
 * a fonte com precisão total é o Decimal no banco.
 */

/** Token como o card mostra (ícone = imagem do DexScreener ou letra). */
export interface TrackerTokenView {
  chain: Chain;
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  mcUsd: number | null;
}

/** KOL dono da carteira (identidade pública do índice). */
export interface TrackerKolView {
  id: string;
  name: string;
  /** Handle exibido no card ("@pointfarmcap"): telegram, discord ou twitter. */
  handle: string | null;
  /** Relevância 0–100 → nível (Wood…Super alpha) no front, mesma régua do índice. */
  relevance: number;
}

/** Relação de um trade com a call do mesmo KOL. */
export interface TradeRelation {
  /** before = trade antes da call; after = depois. */
  kind: 'before' | 'after';
  minutes: number;
}

export interface TrackerTradeView {
  id: string;
  side: TradeSide;
  quoteSymbol: string;
  quoteAmount: number;
  usdValue: number;
  mcUsd: number | null;
  at: string;
  relation: TradeRelation | null;
}

/** Bloco extra do card de Heavy strike. */
export interface StrikeView {
  medianMultiple: number;
  balancePct: number | null;
  largest30d: boolean;
  /** Últimas compras resolvidas do KOL (mais antiga → mais nova). */
  hits: boolean[];
}

export interface TrackerCallView {
  messageId: string;
  text: string;
  platform: FeedPlatform;
  group: string | null;
  at: string;
}

/** Status do card (Figma: "card - wallet conversa" → Status). */
export type ThreadStatus =
  | 'bought_before' // comprou antes da call (verde)
  | 'sold_after' // vendeu depois da call (vermelho)
  | 'bought_sold' // comprou e vendeu
  | 'entered_after' // comprou depois da call (âmbar)
  | 'talk_only' // só falou (cinza)
  | 'silent_buy' // comprou sem call (dourado)
  | 'strike'; // aposta fora do padrão

export interface TrackerFeedItem {
  id: string;
  status: ThreadStatus;
  kol: TrackerKolView;
  token: TrackerTokenView;
  call: TrackerCallView | null;
  /** Trades mais recentes do card (até 4), do mais antigo ao mais novo. */
  trades: TrackerTradeView[];
  /** PnL estimado do KOL no token (vendido − comprado + posição × preço). */
  pnlUsd: number | null;
  strike: StrikeView | null;
  lastActivityAt: string;
}

export interface TrackerFeedPage {
  items: TrackerFeedItem[];
  nextCursor: string | null;
}

export interface ConfluenceItem {
  token: TrackerTokenView;
  /** 0–10 (nº de carteiras, rank delas, rapidez). */
  score: number;
  wallets: number;
  /** Variação do preço desde a 1ª compra do grupo (fração: 0.38 = +38%). */
  changeSinceFirst: number | null;
  firstBuyAt: string;
  live: boolean;
}

export interface MultiBuyItem {
  token: TrackerTokenView;
  wallets: number;
  kols: Array<{ id: string; name: string; relevance: number }>;
  buyUsd: number;
  lastBuyAt: string;
}

export interface NetFlowItem {
  token: TrackerTokenView;
  buyUsd: number;
  sellUsd: number;
  netUsd: number;
  wallets: number;
}

export interface TopSourceItem {
  platform: FeedPlatform;
  group: string;
  calls: number;
  hits: number;
  hitRate: number;
  best: { symbol: string | null; multiple: number } | null;
}

export interface DiscoveryItem {
  chain: Chain;
  address: string;
  pnl30dUsd: number | null;
  runnersCaught: number;
  runnersTotal: number;
  /** Mais antigo → mais novo (a régua de pontos do card). */
  pattern: boolean[];
  tokens: Array<{ chain: Chain; mint: string; symbol: string | null }>;
  following: boolean;
}

/** Opções dos filtros (wallets do índice com trades + grupos com calls). */
export interface TrackerFilterOptions {
  kols: Array<{ id: string; name: string; relevance: number }>;
  totalKols: number;
}

/** Swap normalizado entregue pelos webhooks (Helius/Moralis) à ingestão. */
export interface TrackerSwapInput {
  chain: Chain;
  /** Carteira canônica (base58 no Solana; minúscula no EVM). */
  wallet: string;
  txHash: string;
  blockTime: Date;
  side: TradeSide;
  /** Token negociado (canônico: minúsculo no EVM). */
  mint: string;
  tokenAmount: string;
  /** SOL | ETH | BNB | USDC | USDT … */
  quoteSymbol: string;
  quoteAmount: string;
  /** USD já conhecido (perna estável); null = ingestão precifica pelo nativo. */
  usdValue: string | null;
  /** Saldo nativo da carteira ANTES do trade (para "% do saldo"), se conhecido. */
  nativeBalanceBefore?: number | null;
  /**
   * Busca o saldo sob demanda (custa RPC): a ingestão só chama quando a
   * compra é strike — o único card que mostra "% do saldo".
   */
  resolveNativeBalanceBefore?: () => Promise<number | null>;
}

// ───────────────────────── Drawer do token (Figma 1411:34396) ─────────────────────────

/** Estado do drawer: normal, com sinais de saída ou rugado. */
export type TokenDetailStatus = 'normal' | 'risk' | 'rugged';

/** Os 8 sinais da Confluence, na ordem do Figma. */
export type TokenSignalId =
  | 'kols_bought'
  | 'groups_called'
  | 'rick'
  | 'volume'
  | 'holders'
  | 'liquidity'
  | 'dev'
  | 'bundle';

/**
 * good/bad pontuam; `off` = medido e não aconteceu (cinza); `unknown` = sem
 * fonte de dados hoje (cinza, fora da conta do score — decisão 2026-10-08).
 */
export type SignalState = 'good' | 'bad' | 'off' | 'unknown';

export interface TokenSignal {
  id: TokenSignalId;
  state: SignalState;
}

export type DeepScoreTier = 'strong' | 'moderate' | 'danger';

/** Fatos por trás do aviso de saída/rug (o front monta o texto). */
export interface TokenExitFacts {
  /** Queda da liquidez na janela curta (fração 0–1) e a janela, em minutos. */
  liquidityDrop: { pct: number; minutes: number } | null;
  /** Queda do MC desde o topo da última hora (fração 0–1). */
  mcDropFromHigh: number | null;
  /** KOLs do índice que já zeraram a posição (handle ou nome). */
  exitedKols: string[];
  /** Rug: quando a liquidez sumiu e quantas carteiras do índice ficaram presas. */
  rugAt: string | null;
  stuckWallets: number;
}

export interface TokenChart {
  /** Série do MC (≈1/min), mais antiga → mais nova. */
  points: Array<{ t: string; mc: number }>;
  /** `kind`: "call" (call em grupo), "sniper" (KOL do tipo sniper) ou o id do nível do KOL. */
  markers: Array<{ t: string; kind: string }>;
}

export type HolderRowId = 'top10' | 'dev' | 'snipers' | 'insiders' | 'bundlers' | 'lp' | 'fresh';

export interface TokenHolderRow {
  id: HolderRowId;
  /** % (0–100); null = sem fonte de dados. */
  pct: number | null;
  tone: 'good' | 'warn' | 'bad' | 'none';
}

export interface TokenWalletActivity {
  kol: TrackerKolView;
  types: string[];
  callOwner: boolean;
  /** BUY = ainda posicionado (ou só comprou); SELL = vendeu tudo/última ação foi venda. */
  action: TradeSide;
  quoteSymbol: string;
  quoteAmount: number;
  entryMcUsd: number | null;
  /** % do supply que a carteira ainda segura (null = supply desconhecido). */
  supplyPct: number | null;
  lastAt: string;
  pnlUsd: number | null;
  /** MC atual ÷ MC de entrada (null sem os dois). */
  multiple: number | null;
  exited: boolean;
}

export interface TokenCallView {
  id: string;
  author: string;
  platform: FeedPlatform;
  group: string | null;
  at: string;
  text: string;
  /** Relação do autor (se for KOL com trades) com a própria call. */
  relation: 'bought_before' | 'sold_after' | 'entered_after' | null;
  mcAtCall: number | null;
  /** MC atual ÷ MC da call. */
  multiple: number | null;
}

export interface TokenDetail {
  token: TrackerTokenView;
  status: TokenDetailStatus;
  /** Mercado sendo atualizado agora (cron do Tracker, últimos minutos). */
  live: boolean;
  launchpad: string | null;
  launchedAt: string | null;
  kpis: {
    mcUsd: number | null;
    change24h: number | null;
    liquidityUsd: number | null;
    volume24hUsd: number | null;
    holders: number | null;
  };
  links: {
    explorer: string;
    twitter: string | null;
    telegram: string | null;
    website: string | null;
    dexUrl: string | null;
    dexPaid: boolean | null;
  };
  exit: TokenExitFacts;
  signals: TokenSignal[];
  deepScore: { score: number; tier: DeepScoreTier };
  chart: TokenChart;
  holders: { rows: TokenHolderRow[]; updatedAt: string | null };
  wallets: { smartMoneyUsd: number; items: TokenWalletActivity[] };
  calls: TokenCallView[];
  updatedAt: string;
}
