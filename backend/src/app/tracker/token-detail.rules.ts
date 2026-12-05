import { Chain } from '@prisma/client';
import {
  CLEAN_TOP10_PCT,
  DEEP_SCORE_MODERATE,
  DEEP_SCORE_STRONG,
  EXIT_LIQ_DROP,
  EXIT_LIQ_WINDOW_MS,
  EXIT_MC_DROP,
  VOLUME_ACCEL_FACTOR,
} from './tracker.constants';
import type {
  DeepScoreTier,
  HolderRowId,
  TokenDetailStatus,
  TokenHolderRow,
  TokenSignal,
} from './tracker.types';

/*
 * Regras PURAS do drawer do token (Figma 1411:34396) — testadas em
 * token-detail.rules.spec.ts. Decisão 2026-10-08: só dado real; o que não tem
 * fonte hoje (Rick, dev, bundle, snipers/insiders on-chain) fica `unknown` e
 * NÃO entra no score, em vez de ser inventado.
 */

/**
 * DEX onde a liquidez não pode ser puxada pelo dev: a bonding curve da
 * pump.fun (não há LP) e a PumpSwap (a pump.fun queima o LP na migração).
 */
const PROTOCOL_LOCKED_DEX = new Set(['pumpfun', 'pumpswap']);

/** Volume da última hora ≥ fator × média horária das últimas 6h. null = sem dado. */
export function volumeAccelerating(
  v: { h1: number | null; h6: number | null } | null,
): boolean | null {
  if (!v || v.h1 == null || v.h6 == null || v.h6 <= 0) return null;
  return v.h1 > 0 && v.h1 >= VOLUME_ACCEL_FACTOR * (v.h6 / 6);
}

/**
 * Queda de liquidez na janela curta: pico da janela → último ponto. Devolve
 * só quando passa do limiar (é um "sinal de saída"), com os minutos desde o pico.
 */
export function liquidityDrop(
  ticks: Array<{ at: Date; liq: number | null }>,
  now: number,
): { pct: number; minutes: number } | null {
  const recent = ticks.filter(
    (t) => t.liq != null && now - t.at.getTime() <= EXIT_LIQ_WINDOW_MS,
  );
  if (recent.length < 2) return null;
  const last = recent[recent.length - 1];
  let peak = recent[0];
  for (const t of recent)
    if ((t.liq as number) > (peak.liq as number)) peak = t;
  if (!peak.liq || peak.liq <= 0 || peak === last) return null;
  const pct = 1 - (last.liq as number) / peak.liq;
  if (pct < EXIT_LIQ_DROP) return null;
  return {
    pct: round2(pct),
    minutes: Math.max(1, Math.round((now - peak.at.getTime()) / 60_000)),
  };
}

/** Queda do MC desde o topo da série (última hora), só a partir do limiar. */
export function mcDropFromHigh(series: number[]): number | null {
  if (series.length < 2) return null;
  const high = Math.max(...series);
  const last = series[series.length - 1];
  if (high <= 0) return null;
  const drop = 1 - last / high;
  return drop >= EXIT_MC_DROP ? round2(drop) : null;
}

export function tokenStatus(input: {
  rugAt: Date | null;
  liquidityDrop: unknown;
  mcDropFromHigh: number | null;
}): TokenDetailStatus {
  if (input.rugAt) return 'rugged';
  if (input.liquidityDrop || input.mcDropFromHigh != null) return 'risk';
  return 'normal';
}

/** Os 8 sinais da Confluence, na ordem do Figma. */
export function buildSignals(input: {
  kolBuys: number;
  calls: number;
  volume: { h1: number | null; h6: number | null } | null;
  top10Pct: number | null;
  dexId: string | null;
  rugged: boolean;
  liquidityDropping: boolean;
}): TokenSignal[] {
  const vol = volumeAccelerating(input.volume);
  const liquidity: TokenSignal['state'] =
    input.rugged || input.liquidityDropping
      ? 'bad'
      : input.dexId && PROTOCOL_LOCKED_DEX.has(input.dexId)
        ? 'good'
        : 'unknown';
  return [
    { id: 'kols_bought', state: input.kolBuys > 0 ? 'good' : 'off' },
    { id: 'groups_called', state: input.calls > 0 ? 'good' : 'off' },
    { id: 'rick', state: 'unknown' },
    { id: 'volume', state: vol == null ? 'unknown' : vol ? 'good' : 'off' },
    {
      id: 'holders',
      state:
        input.top10Pct == null
          ? 'unknown'
          : input.top10Pct <= CLEAN_TOP10_PCT
            ? 'good'
            : 'bad',
    },
    { id: 'liquidity', state: liquidity },
    { id: 'dev', state: 'unknown' },
    { id: 'bundle', state: 'unknown' },
  ];
}

/**
 * Deep Score 0–100 (heurística, ajustável pelas constantes):
 *   50 + 50 × (bons − ruins) / 8, menos 30 com sinais de saída; rug = 0.
 * Dividir pelos 8 (e não pelos medidos) é de propósito: com poucos sinais
 * conhecidos o score fica perto do meio — pouco dado não vira "Strong".
 */
export function deepScore(
  signals: TokenSignal[],
  status: TokenDetailStatus,
): { score: number; tier: DeepScoreTier } {
  if (status === 'rugged') return { score: 0, tier: 'danger' };
  const good = signals.filter((s) => s.state === 'good').length;
  const bad = signals.filter((s) => s.state === 'bad').length;
  let score = 50 + (50 * (good - bad)) / 8;
  if (status === 'risk') score -= 30;
  score = Math.round(Math.max(0, Math.min(100, score)));
  const tier: DeepScoreTier =
    score >= DEEP_SCORE_STRONG
      ? 'strong'
      : score >= DEEP_SCORE_MODERATE
        ? 'moderate'
        : 'danger';
  return { score, tier };
}

/** Linhas de "Holder health" (ordem do Figma). Só top 10 e LP têm fonte hoje. */
export function holderRows(input: {
  top10Pct: number | null;
  dexId: string | null;
}): TokenHolderRow[] {
  const lp = input.dexId && PROTOCOL_LOCKED_DEX.has(input.dexId) ? 100 : null;
  const row = (
    id: HolderRowId,
    pct: number | null,
    tone: TokenHolderRow['tone'],
  ): TokenHolderRow => ({
    id,
    pct,
    tone: pct == null ? 'none' : tone,
  });
  const top10 = input.top10Pct;
  return [
    row(
      'top10',
      top10,
      top10 == null
        ? 'none'
        : top10 <= CLEAN_TOP10_PCT
          ? 'good'
          : top10 <= 50
            ? 'warn'
            : 'bad',
    ),
    row('dev', null, 'none'),
    row('snipers', null, 'none'),
    row('insiders', null, 'none'),
    row('bundlers', null, 'none'),
    row('lp', lp, 'good'),
    row('fresh', null, 'none'),
  ];
}

/** "Pump.fun", "PumpSwap", "Raydium"… a partir do `dexId` do DexScreener. */
export function launchpadLabel(dexId: string | null): string | null {
  if (!dexId) return null;
  const known: Record<string, string> = {
    pumpfun: 'Pump.fun',
    pumpswap: 'PumpSwap',
    raydium: 'Raydium',
    meteora: 'Meteora',
    meteoradbc: 'Meteora DBC',
    launchlab: 'LaunchLab',
    orca: 'Orca',
    uniswap: 'Uniswap',
    aerodrome: 'Aerodrome',
    pancakeswap: 'PancakeSwap',
    fourmeme: 'Four.meme',
  };
  return known[dexId] ?? dexId.charAt(0).toUpperCase() + dexId.slice(1);
}

/** Explorer do token (Solscan / Etherscan / Basescan / BscScan…). */
export function explorerUrl(chain: Chain, mint: string): string {
  const m = encodeURIComponent(mint);
  const base: Record<Chain, string> = {
    SOLANA: `https://solscan.io/token/${m}`,
    ETHEREUM: `https://etherscan.io/token/${m}`,
    BASE: `https://basescan.org/token/${m}`,
    BSC: `https://bscscan.com/token/${m}`,
    ARBITRUM: `https://arbiscan.io/token/${m}`,
    POLYGON: `https://polygonscan.com/token/${m}`,
    OPTIMISM: `https://optimistic.etherscan.io/token/${m}`,
  };
  return base[chain];
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
