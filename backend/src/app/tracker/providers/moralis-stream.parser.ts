import { Chain, TradeSide } from '@prisma/client';
import type { TrackerSwapInput } from '../tracker.types';

/*
 * Parser PURO do webhook da Moralis Streams (EVM) → swaps normalizados.
 *
 * A Moralis não entrega "swap": entrega as pernas soltas do bloco (erc20Transfers,
 * txs nativas, txsInternal). Aqui reconstruímos o swap pelo DELTA LÍQUIDO da
 * carteira observada em cada tx: o que entrou − o que saiu, por ativo.
 *  - quote = nativo (ETH/BNB, wrapped conta como nativo) ou stablecoin conhecida;
 *  - base  = token não-quote com maior |delta|;
 *  - BUY se o base entrou, SELL se saiu; exige perna de quote no sentido oposto
 *    (transferência simples / airdrop / token→token não viram trade).
 *
 * Nunca lança: payload malformado vira lista vazia (o webhook já respondeu 200).
 * Gas não entra no delta (não vem no payload como transferência) — irrelevante
 * para o tamanho do trade.
 */

/** chainId (hex) da Moralis → Chain. Só as chains que o stream observa. */
export const MORALIS_STREAM_CHAINS: Record<string, Chain> = {
  '0x1': Chain.ETHEREUM,
  '0x2105': Chain.BASE,
  '0x38': Chain.BSC,
};

const NATIVE_SYMBOL: Partial<Record<Chain, string>> = {
  [Chain.ETHEREUM]: 'ETH',
  [Chain.BASE]: 'ETH',
  [Chain.BSC]: 'BNB',
};

/** Wrapped nativo por chain (o delta dele soma no nativo). */
const WRAPPED_NATIVE: Partial<Record<Chain, string>> = {
  [Chain.ETHEREUM]: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  [Chain.BASE]: '0x4200000000000000000000000000000000000006',
  [Chain.BSC]: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
};

/** Stablecoins por contrato (allowlist: símbolo do token NÃO é confiável). */
const STABLES: Partial<Record<Chain, Record<string, string>>> = {
  [Chain.ETHEREUM]: {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
    '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI',
  },
  [Chain.BASE]: {
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC',
    '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca': 'USDC', // USDbC (bridged)
    '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2': 'USDT',
    '0x50c5725949a6f0c72e6c4a641f24049a917db0cb': 'DAI',
  },
  [Chain.BSC]: {
    '0x55d398326f99059ff775485246999027b3197955': 'USDT',
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 'USDC',
    '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3': 'DAI',
    '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409': 'FDUSD',
  },
};

/** Chave do delta nativo dentro do mapa de ativos (não colide com 0x…). */
const NATIVE = 'native';
/** Abaixo disto o delta é ruído (arredondamento / dust). */
const EPS = 1e-12;
const HEX_ADDR = /^0x[0-9a-f]{40}$/;
const HEX_HASH = /^0x[0-9a-f]{64}$/;

const lower = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** Inteiro em string (wei / unidades mínimas) ÷ 10^decimals, sem estourar o double na divisão. */
export function scaleUnits(raw: unknown, decimals: number): number | null {
  const s = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!/^\d+$/.test(s) || !Number.isInteger(decimals) || decimals < 0 || decimals > 77) return null;
  if (decimals === 0) return Number(s);
  const padded = s.padStart(decimals + 1, '0');
  const n = Number(`${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`);
  return Number.isFinite(n) ? n : null;
}

/** Quantidade decimal de uma transferência ERC20 (prefere `valueWithDecimals`). */
function erc20Amount(t: any): number | null {
  if (typeof t?.valueWithDecimals === 'string' && t.valueWithDecimals.trim() !== '') {
    const n = Number(t.valueWithDecimals);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const decimals = Number(t?.tokenDecimals);
  if (t?.tokenDecimals == null || t.tokenDecimals === '' || !Number.isInteger(decimals)) return null;
  return scaleUnits(t?.value, decimals);
}

/** Número → string decimal sem notação científica (o Decimal do Prisma aceita, mas fica legível). */
function fmt(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e21 || a < 1e-6) return a.toPrecision(15).replace(/\.?0+(e|$)/, '$1');
  return String(a);
}

type Deltas = Map<string, number>; // ativo (contrato | 'native') → delta líquido

export function parseMoralisStream(
  body: unknown,
  isWatched: (address: string) => boolean,
): TrackerSwapInput[] {
  try {
    const b = body as any;
    if (!b || typeof b !== 'object') return [];
    const chain = MORALIS_STREAM_CHAINS[lower(b.chainId)];
    if (!chain) return [];

    const ts = Number(b.block?.timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return [];
    const blockTime = new Date(ts * 1000);

    const wrapped = WRAPPED_NATIVE[chain];
    const stables = STABLES[chain] ?? {};

    // Txs que falharam on-chain não movem saldo (receiptStatus "0").
    const failed = new Set<string>();
    for (const tx of arr(b.txs)) {
      if (String(tx?.receiptStatus ?? '1') === '0') failed.add(lower(tx?.hash));
    }

    // `${txHash}|${wallet}` → deltas por ativo
    const groups = new Map<string, Deltas>();
    const add = (hash: string, wallet: string, asset: string, delta: number) => {
      if (!HEX_HASH.test(hash) || failed.has(hash) || !Number.isFinite(delta) || delta === 0) return;
      if (!HEX_ADDR.test(wallet) || !isWatched(wallet)) return;
      const key = `${hash}|${wallet}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = new Map()));
      g.set(asset, (g.get(asset) ?? 0) + delta);
    };
    const move = (hash: string, from: string, to: string, asset: string, amount: number | null) => {
      if (amount == null || !(amount > 0) || from === to) return;
      add(hash, from, asset, -amount);
      add(hash, to, asset, amount);
    };

    for (const t of arr(b.erc20Transfers)) {
      const contract = lower(t?.contract);
      if (!HEX_ADDR.test(contract)) continue;
      const asset = contract === wrapped ? NATIVE : contract;
      move(lower(t?.transactionHash), lower(t?.from), lower(t?.to), asset, erc20Amount(t));
    }
    for (const tx of arr(b.txs)) {
      move(
        lower(tx?.hash),
        lower(tx?.fromAddress ?? tx?.from),
        lower(tx?.toAddress ?? tx?.to),
        NATIVE,
        scaleUnits(tx?.value, 18),
      );
    }
    for (const it of arr(b.txsInternal)) {
      move(
        lower(it?.transactionHash ?? it?.hash),
        lower(it?.from ?? it?.fromAddress),
        lower(it?.to ?? it?.toAddress),
        NATIVE,
        scaleUnits(it?.value, 18),
      );
    }

    const out: TrackerSwapInput[] = [];
    for (const [key, deltas] of groups) {
      const [txHash, wallet] = key.split('|');
      const swap = toSwap(chain, wallet, txHash, blockTime, deltas, stables);
      if (swap) out.push(swap);
    }
    return out;
  } catch {
    return [];
  }
}

function toSwap(
  chain: Chain,
  wallet: string,
  txHash: string,
  blockTime: Date,
  deltas: Deltas,
  stables: Record<string, string>,
): TrackerSwapInput | null {
  // Base: token não-quote com maior |delta|.
  let base: string | null = null;
  let baseDelta = 0;
  for (const [asset, d] of deltas) {
    if (asset === NATIVE || stables[asset] || Math.abs(d) <= EPS) continue;
    if (Math.abs(d) > Math.abs(baseDelta)) {
      base = asset;
      baseDelta = d;
    }
  }
  if (!base) return null;

  const side = baseDelta > 0 ? TradeSide.BUY : TradeSide.SELL;
  // Quote: perna no sentido oposto. Estável primeiro (USD exato), depois nativo.
  const opposite = (d: number) => (side === TradeSide.BUY ? d < -EPS : d > EPS);
  let quoteSymbol: string | null = null;
  let quoteAmount = 0;
  let usdValue: string | null = null;
  for (const [asset, symbol] of Object.entries(stables)) {
    const d = deltas.get(asset) ?? 0;
    if (opposite(d) && Math.abs(d) > quoteAmount) {
      quoteSymbol = symbol;
      quoteAmount = Math.abs(d);
      usdValue = fmt(d);
    }
  }
  if (!quoteSymbol) {
    const d = deltas.get(NATIVE) ?? 0;
    if (!opposite(d)) return null;
    quoteSymbol = NATIVE_SYMBOL[chain] ?? null;
    quoteAmount = Math.abs(d);
  }
  if (!quoteSymbol) return null;

  return {
    chain,
    wallet,
    txHash,
    blockTime,
    side,
    mint: base,
    tokenAmount: fmt(baseDelta),
    quoteSymbol,
    quoteAmount: fmt(quoteAmount),
    usdValue,
  };
}
