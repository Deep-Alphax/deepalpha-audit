import type { ProviderSwap } from '../analytics/providers/market-data-provider.interface';
import { KolStats, StatTrade, kolStats, summary } from './copy-trade.rules';

/*
 * Wallet Copy de QUALQUER carteira Solana (decisão do usuário 2026-10-22,
 * Figma 1646:34851 / 1646:35765). Regras PURAS da prévia "carteira
 * encontrada" e do backfill — sem Prisma, testáveis com objetos na mão.
 *
 * A prévia mede o histórico on-chain sob demanda (provider de swaps), porque
 * a carteira ainda não está no Tracker. Acerto (MC ≥2x em 24h) NÃO sai do
 * histórico: o provider não traz o MC da época. Ele passa a contar com os
 * swaps ao vivo, depois que alguém copia a carteira.
 */

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/** Histórico sob demanda: no máximo N páginas (~100 swaps cada)… */
export const HISTORY_MAX_PAGES = 5;
/** …e este tempo total — a prévia não pode segurar o drawer. */
export const HISTORY_DEADLINE_MS = 12_000;
/** Prévia em cache: colar de novo (ou outro usuário) não repete a busca paga. */
export const HISTORY_TTL_S = 15 * 60;

/**
 * Carteiras avulsas por usuário com copy não encerrado. Cada carteira entra no
 * webhook da Helius (cobra por entrega) e no refresh de mercado do Tracker —
 * teto contra custo descontrolado, não regra de produto.
 */
export const MAX_WALLET_COPIES = 10;

/** Dono de uma conta "carteira de gente" na Solana. */
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/** Swap normalizado como "o token X contra SOL", do ponto de vista da carteira. */
export interface WalletSwap {
  txHash: string;
  at: Date;
  side: 'BUY' | 'SELL';
  mint: string;
  tokenAmount: number;
  solAmount: number;
  usdValue: number;
}

/**
 * Perna negociada contra SOL. O provider descreve o swap como base/quote com
 * `side` relativo à base; quando a base é o próprio SOL (perna invertida), o
 * token negociado é a quote e o lado se inverte. Swap sem SOL (stable↔token)
 * ou SOL↔SOL fica de fora — as métricas da tela são em SOL.
 */
export function solLeg(sw: ProviderSwap): WalletSwap | null {
  const baseSol = sw.baseMint === WSOL_MINT;
  const quoteSol = sw.quoteMint === WSOL_MINT;
  if (baseSol === quoteSol) return null;
  const tokenAmount = Number(baseSol ? sw.quoteAmount : sw.baseAmount);
  const solAmount = Number(baseSol ? sw.baseAmount : sw.quoteAmount);
  const usdValue = Number(sw.usdValue);
  if (!(tokenAmount > 0) || !(solAmount > 0) || !Number.isFinite(usdValue) || usdValue < 0) return null;
  if (!sw.txHash || Number.isNaN(sw.blockTime.getTime())) return null;
  const baseBought = sw.side === 'BUY';
  return {
    txHash: sw.txHash,
    at: sw.blockTime,
    side: baseSol ? (baseBought ? 'SELL' : 'BUY') : baseBought ? 'BUY' : 'SELL',
    mint: baseSol ? sw.quoteMint : sw.baseMint,
    tokenAmount,
    solAmount,
    usdValue,
  };
}

/** Swaps do histórico → o formato das métricas (sem desfecho de acerto). */
export function toStatTrades(swaps: WalletSwap[]): StatTrade[] {
  return swaps.map((s) => ({
    mint: s.mint,
    side: s.side,
    tokenAmount: s.tokenAmount,
    quoteAmount: s.solAmount,
    at: s.at,
    hit: null,
    mcUsd: null,
  }));
}

/** KPIs do cartão "carteira encontrada". */
export interface WalletPreviewStats {
  /** null = sem compra avaliada (histórico não tem MC; só swaps ao vivo contam). */
  hitRate: number | null;
  pnlSol: number;
  /** Compras + vendas em SOL nos últimos 30d. */
  trades: number;
  /** O histórico foi cortado no teto de páginas/tempo — `trades` é um piso. */
  partial: boolean;
}

/** Métricas de 30d a partir de `KolStats` (do Tracker ou do histórico). null = sem atividade. */
export function previewStats(s: KolStats | null, partial: boolean): WalletPreviewStats | null {
  if (!s || s.buys + s.sells === 0) return null;
  return { hitRate: s.hitRate, pnlSol: s.pnlSol, trades: s.buys + s.sells, partial };
}

/** Histórico → KPIs de 30d (sem acerto). */
export function historyStats(swaps: WalletSwap[], now: Date, partial: boolean): WalletPreviewStats | null {
  return previewStats(summary(kolStats(toStatTrades(swaps), now)), partial);
}
