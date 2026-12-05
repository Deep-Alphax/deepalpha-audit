import { median, pyRound, pySum, toFloat } from './py';

/*
 * Leitura da GMGN → métricas por wallet. Porte de kol-radar/scripts/gmgn_metricas.py.
 * Não chama API: recebe o que `GmgnScanner` leu (ou um cache, no teste de paridade).
 *
 * Métricas (30 dias, salvo indicação): giro e acerto, lucro realizado em 30 dias
 * e o resultado do histórico inteiro, mediana do tempo das posições fechadas,
 * parte do lucro que veio do melhor token, parte da venda que veio de tokens
 * recebidos por transferência, tokens criados, saldo nativo e marcações da GMGN.
 */

export const GMGN_CHAINS = ['sol', 'bsc', 'base', 'eth'] as const;
export type GmgnChain = (typeof GMGN_CHAINS)[number];
export const EVM_CHAINS: GmgnChain[] = ['bsc', 'base', 'eth'];

/** O que a GMGN devolveu para uma wallet numa rede (o `data` da resposta). */
export interface ChainReading {
  profits: Record<string, unknown> | null;
  stats: Record<string, unknown> | null;
  holdings: Record<string, unknown> | null;
}
export type WalletReadings = Partial<Record<GmgnChain, ChainReading>>;

export interface WalletMetrics {
  chain: GmgnChain;
  buys: number;
  sells: number;
  tokens: number | null;
  winrate: number | null;
  x5: number | null;
  /** lucro realizado em 30 dias (USD) */
  pnl30: number;
  /** resultado do histórico inteiro (realizado + aberto) */
  pnlAll: number;
  holdMedianS: number | null;
  closedPositions: number;
  top1Pct: number;
  soldReceivedPct: number | null;
  soldUsd: number;
  created: number;
  nativeBalance: number;
  tags: string[];
  createdAt: number | null;
  suspiciousPnl: boolean;
}

/**
 * Lista de tokens criados de uma wallet, por rede: [itens na lista, quantos são
 * lançamento de verdade]. Vem da base do radar (a lista é lida na pesquisa).
 */
export type LaunchLists = Partial<Record<GmgnChain, [number, number]>>;

/**
 * Tokens que a wallet lançou de verdade (`lancamentos` no Python). O contador da GMGN
 * soma tudo o que a wallet cunhou: além de token de launchpad, entram NFT de coleção
 * e NFT de posição de liquidez. Quando a lista de criados foi lida, vale a contagem
 * dela; a lista para em 100 itens, e se a maioria é lançamento o total real passa
 * de 100 e o contador fica. Sem lista, fica o contador.
 */
export function launchCount(counted: number, list?: [number, number]): number {
  if (!list) return counted;
  const [listed, real] = list;
  if (listed >= 100 && real >= 0.5 * listed) return Math.max(counted, real);
  return real;
}

/** Lucro de 30 dias acima disto, concentrado num token, é preço de token sem liquidez. */
const SUSPICIOUS_PNL = 3_000_000;

const obj = (v: unknown): Record<string, any> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {};
const isEmpty = (v: Record<string, unknown> | null): boolean => !v || Object.keys(v).length === 0;
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** `x or 0` do Python para contadores que já vêm como número. */
const orZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Métricas da rede onde a wallet mais opera, ou null. */
export function walletMetrics(readings: WalletReadings, launches?: LaunchLists): WalletMetrics | null {
  let best: WalletMetrics | null = null;
  for (const chain of GMGN_CHAINS) {
    const r = readings[chain];
    const pr = r?.profits ?? null;
    if (!pr || isEmpty(pr) || orZero(pr.buy) + orZero(pr.sell) === 0) continue;
    const s = obj(r?.stats);
    const h: Record<string, any>[] = Array.isArray(obj(r?.holdings).list) ? obj(r?.holdings).list : [];
    const c = obj(s.common);
    const ps = obj(s.pnl_stat);

    const closed = h
      .filter(
        (x) =>
          x.end_holding_at &&
          x.start_holding_at &&
          x.end_holding_at >= x.start_holding_at,
      )
      .map((x) => x.end_holding_at - x.start_holding_at)
      .sort((a, b) => a - b);
    const positives = h
      .map((x) => toFloat(x.realized_profit))
      .filter((v) => v > 0)
      .sort((a, b) => b - a);
    const sold = pySum(h.map((x) => toFloat(x.history_sold_income)));
    const soldReceived = pySum(
      h
        .filter(
          (x) =>
            toFloat(x.history_sold_amount) > 0 &&
            toFloat(x.history_transfer_in_amount) > toFloat(x.history_bought_amount),
        )
        .map((x) => toFloat(x.history_sold_income)),
    );
    const pnl30 = toFloat(pr.realized_profit);
    let hold: number | null = closed.length >= 5 ? median(closed) : null;
    // a GMGN devolve até 50 posições: em wallet que gira muito, posições antigas distorcem a mediana
    if (hold && hold > 30 * 86400 && orZero(ps.token_num) > 300) hold = null;
    const top1 = positives.length ? positives[0] / pySum(positives) : 0;
    const m: WalletMetrics = {
      chain,
      buys: orZero(pr.buy),
      sells: orZero(pr.sell),
      tokens: numOrNull(ps.token_num),
      winrate: numOrNull(ps.winrate),
      x5: numOrNull(ps.pnl_gt_5x_num),
      pnl30: pyRound(pnl30),
      pnlAll: pyRound(toFloat(pr.total_profit)),
      holdMedianS: hold,
      closedPositions: closed.length,
      top1Pct: pyRound(top1 * 100),
      soldReceivedPct: sold > 1000 ? pyRound((soldReceived / sold) * 100) : null,
      soldUsd: pyRound(sold),
      created: launchCount(orZero(c.created_token_count), launches?.[chain]),
      nativeBalance: pyRound(toFloat(s.native_balance), 2),
      tags: Array.isArray(c.tags) ? c.tags.filter((t: unknown) => typeof t === 'string') : [],
      createdAt: numOrNull(c.created_at),
      suspiciousPnl: pnl30 > SUSPICIOUS_PNL && top1 > 0.7,
    };
    if (!best || m.buys + m.sells > best.buys + best.sells) best = m;
  }
  return best;
}
