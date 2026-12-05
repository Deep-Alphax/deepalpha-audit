import { Chain } from '@prisma/client';
import {
  HELIUS_USDC,
  HELIUS_USDT,
  HELIUS_WSOL,
  heliusNativeDelta,
  reconstructHeliusSwap,
} from '../../analytics/providers/helius-reconstruct';
import { TrackerSwapInput } from '../tracker.types';

/** Swap do webhook + delta nativo da carteira (p/ derivar o saldo ANTES do trade). */
export type HeliusWebhookSwap = TrackerSwapInput & {
  /** Mudança líquida de SOL nativo da carteira na tx (negativa numa compra). */
  nativeBalanceChangeSol: number;
};

/**
 * Teto de txs lidas por entrega. O Helius manda lotes pequenos; o teto só existe
 * para um payload anômalo não virar CPU ilimitada no event loop.
 */
const MAX_TXS_PER_DELIVERY = 2_000;

const QUOTE_SYMBOL: Record<string, string> = {
  [HELIUS_WSOL]: 'SOL',
  [HELIUS_USDC]: 'USDC',
  [HELIUS_USDT]: 'USDT',
};

/** Toda conta que "aparece" na tx: feePayer, accountData e partes dos transfers. */
function partiesOf(tx: any): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string' && v) out.add(v);
  };
  add(tx?.feePayer);
  for (const a of Array.isArray(tx?.accountData) ? tx.accountData : []) add(a?.account);
  for (const t of Array.isArray(tx?.tokenTransfers) ? tx.tokenTransfers : []) {
    add(t?.fromUserAccount);
    add(t?.toUserAccount);
  }
  for (const n of Array.isArray(tx?.nativeTransfers) ? tx.nativeTransfers : []) {
    add(n?.fromUserAccount);
    add(n?.toUserAccount);
  }
  return out;
}

/**
 * Converte o corpo de um webhook "enhanced" do Helius (array de Enhanced
 * Transactions) nos swaps das carteiras observadas. Uma tx pode gerar N swaps
 * (ex.: duas carteiras de KOL no mesmo bundle). Puro e TOTAL: input malformado
 * vira lista vazia/parcial, nunca exceção — o controller já respondeu 200.
 *
 * Txs com `transactionError` são descartadas (não movimentaram saldo de fato).
 */
export function parseHeliusWebhook(
  body: unknown,
  isWatched: (addr: string) => boolean,
): HeliusWebhookSwap[] {
  const txs: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === 'object'
      ? [body]
      : [];
  const out: HeliusWebhookSwap[] = [];

  for (const tx of txs.slice(0, MAX_TXS_PER_DELIVERY)) {
    try {
      if (!tx || typeof tx !== 'object') continue;
      const t = tx as any;
      if (t.transactionError != null) continue;
      const signature = typeof t.signature === 'string' ? t.signature : '';
      if (!signature) continue;

      for (const wallet of partiesOf(t)) {
        if (!isWatched(wallet)) continue;
        const s = reconstructHeliusSwap(t, wallet);
        if (!s) continue;
        const quoteSymbol = QUOTE_SYMBOL[s.quoteMint];
        if (!quoteSymbol) continue;
        const stable = s.quoteMint !== HELIUS_WSOL;
        const tsMs = (Number(t.timestamp) || 0) * 1000;
        out.push({
          chain: Chain.SOLANA,
          wallet,
          txHash: signature,
          // Sem timestamp (não deveria acontecer) → hora do recebimento.
          blockTime: tsMs > 0 ? new Date(tsMs) : new Date(),
          side: s.side,
          mint: s.baseMint,
          tokenAmount: s.baseAmount,
          quoteSymbol,
          quoteAmount: s.quoteAmount,
          usdValue: stable ? s.quoteAmount : null,
          nativeBalanceChangeSol: heliusNativeDelta(t, wallet).sol,
        });
      }
    } catch {
      /* tx malformada → ignora só ela */
    }
  }
  return out;
}
