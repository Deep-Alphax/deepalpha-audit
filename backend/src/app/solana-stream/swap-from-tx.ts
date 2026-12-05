import { Chain, TradeSide } from '@prisma/client';
import { HELIUS_STABLES, HELIUS_USDC, HELIUS_USDT, HELIUS_WSOL } from '../analytics/providers/helius-reconstruct';
import { TrackerSwapInput } from '../tracker/tracker.types';
import { SolanaTx } from './solana-tx';

/*
 * Swaps das carteiras observadas numa transação crua (gRPC). Mesma regra do
 * `reconstructHeliusSwap` (webhook antigo), só que lendo os SALDOS antes/depois
 * da tx em vez dos "transfers" que a Helius montava:
 *  - Δ de cada token = saldo depois − antes das contas de token cujo dono é a carteira;
 *  - quote = WSOL ou stable movida; base = outro token de maior |Δ|;
 *  - sem perna WSOL/stable → o SOL nativo líquido é o quote (pump.fun etc.);
 *  - recebeu base = BUY; entregou base = SELL.
 * Conta de WSOL temporária (aberta e fechada na mesma tx) não aparece nos saldos;
 * o valor dela fica no Δ nativo, que já é o líquido real (com taxas e tips).
 *
 * Bônus do gRPC: o saldo ANTES do trade é exato (`preBalances`), sem RPC.
 */

export type StreamSwap = TrackerSwapInput & { nativeBalanceBeforeSol: number | null };

const QUOTE_SYMBOL: Record<string, string> = {
  [HELIUS_WSOL]: 'SOL',
  [HELIUS_USDC]: 'USDC',
  [HELIUS_USDT]: 'USDT',
};

/** Δ por mint das contas de token de `owner` (depois − antes, pareado por conta). */
function tokenDeltas(tx: SolanaTx, owner: string): Map<string, number> {
  const byAccount = new Map<number, { mint: string; pre: number; post: number }>();
  for (const t of tx.preTokenBalances) {
    if (t.owner !== owner) continue;
    byAccount.set(t.accountIndex, { mint: t.mint, pre: t.amount, post: 0 });
  }
  for (const t of tx.postTokenBalances) {
    if (t.owner !== owner) continue;
    const cur = byAccount.get(t.accountIndex);
    if (cur) cur.post = t.amount;
    else byAccount.set(t.accountIndex, { mint: t.mint, pre: 0, post: t.amount });
  }
  const net = new Map<string, number>();
  for (const { mint, pre, post } of byAccount.values()) {
    const d = post - pre;
    if (d !== 0) net.set(mint, (net.get(mint) ?? 0) + d);
  }
  return net;
}

/** Carteiras que aparecem na tx: contas da mensagem e donos de contas de token. */
function partiesOf(tx: SolanaTx): Set<string> {
  const out = new Set<string>(tx.accounts);
  for (const t of tx.preTokenBalances) if (t.owner) out.add(t.owner);
  for (const t of tx.postTokenBalances) if (t.owner) out.add(t.owner);
  return out;
}

export function swapsFromTx(
  tx: SolanaTx,
  isWatched: (address: string) => boolean,
  receivedAt: Date = new Date(),
): StreamSwap[] {
  if (tx.failed) return [];
  const out: StreamSwap[] = [];
  for (const wallet of partiesOf(tx)) {
    if (!isWatched(wallet)) continue;
    try {
      const net = tokenDeltas(tx, wallet);
      let baseMint: string | null = null;
      let baseAbs = 0;
      for (const [m, d] of net) {
        if (m === HELIUS_WSOL || HELIUS_STABLES.has(m)) continue;
        if (Math.abs(d) > baseAbs) {
          baseAbs = Math.abs(d);
          baseMint = m;
        }
      }
      if (!baseMint || baseAbs < 1e-12) continue;

      const idx = tx.accounts.indexOf(wallet);
      const pre = idx >= 0 ? tx.preBalances[idx] : undefined;
      const post = idx >= 0 ? tx.postBalances[idx] : undefined;
      const solNative = pre !== undefined && post !== undefined ? (post - pre) / 1e9 : 0;
      const hasNative = solNative !== 0;

      let quoteMint: string | null = null;
      for (const m of net.keys()) {
        if (HELIUS_STABLES.has(m)) {
          quoteMint = m;
          break;
        }
      }
      let quoteAmount: number;
      if (quoteMint) {
        quoteAmount = Math.abs(net.get(quoteMint) ?? 0);
      } else {
        const wsolLeg = Math.abs(net.get(HELIUS_WSOL) ?? 0);
        quoteMint = HELIUS_WSOL;
        if (wsolLeg >= 1e-12 && Math.abs(solNative) < 0.5 * wsolLeg) quoteAmount = wsolLeg;
        else if (hasNative && Math.abs(solNative) > 1e-9) quoteAmount = Math.abs(solNative);
        else quoteAmount = wsolLeg;
      }
      if (!(quoteAmount >= 1e-12)) continue;
      const quoteSymbol = QUOTE_SYMBOL[quoteMint];
      if (!quoteSymbol) continue;
      const side = (net.get(baseMint) ?? 0) > 0 ? TradeSide.BUY : TradeSide.SELL;
      out.push({
        chain: Chain.SOLANA,
        wallet,
        txHash: tx.signature,
        blockTime: receivedAt,
        side,
        mint: baseMint,
        tokenAmount: String(baseAbs),
        quoteSymbol,
        quoteAmount: String(quoteAmount),
        usdValue: quoteMint === HELIUS_WSOL ? null : String(quoteAmount),
        nativeBalanceBeforeSol: pre !== undefined ? pre / 1e9 : null,
      });
    } catch {
      /* carteira com dado estranho nesta tx → só ela fica de fora */
    }
  }
  return out;
}
