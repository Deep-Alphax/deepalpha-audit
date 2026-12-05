import { TradeSide } from '@prisma/client';
import { ProviderSwap } from './market-data-provider.interface';

/*
 * Reconstrução PURA de um swap a partir de uma Enhanced Transaction do Helius.
 * Extraída do HeliusSolanaProvider para ser reusada pelo webhook do Tracker: o
 * payload "enhanced" do webhook tem o MESMO formato da Enhanced Transactions API.
 * Sem I/O, sem estado → testável e barata no hot path do webhook.
 */

/** Wrapped SOL — perna quote padrão dos swaps de memecoin. */
export const HELIUS_WSOL = 'So11111111111111111111111111111111111111112';
export const HELIUS_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const HELIUS_USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
/** Stablecoins tratadas como quote com valor USD direto. */
export const HELIUS_STABLES: ReadonlySet<string> = new Set<string>([
  HELIUS_USDC,
  HELIUS_USDT,
]);

/**
 * Delta de SOL NATIVO da carteira na tx (em SOL) e se houve movimento nativo.
 * FONTE = `accountData[].nativeBalanceChange` (mudança LÍQUIDA de saldo), NÃO a soma
 * de `nativeTransfers`: em vendas pagas em SOL nativo (pump.fun/bonding curve), os
 * proventos NÃO aparecem como nativeTransfer — só como balance change — então somar
 * transfers capturava apenas as taxas (saídas) e zerava a venda (prejuízo fantasma).
 */
export function heliusNativeDelta(
  t: any,
  address: string,
): { sol: number; hasNative: boolean } {
  let sol = 0;
  let hasNative = false;
  const accountData = Array.isArray(t?.accountData) ? t.accountData : [];
  const selfAcct = accountData.find((a: any) => a?.account === address);
  if (selfAcct && Number.isFinite(Number(selfAcct.nativeBalanceChange))) {
    sol = Number(selfAcct.nativeBalanceChange) / 1e9;
    hasNative = sol !== 0;
  } else {
    // Fallback (sem accountData): soma dos transfers, comportamento antigo.
    const transfers = Array.isArray(t?.nativeTransfers) ? t.nativeTransfers : [];
    for (const n of transfers) {
      const a = (Number(n?.amount) || 0) / 1e9;
      if (n?.fromUserAccount === address) {
        sol -= a;
        hasNative = true;
      }
      if (n?.toUserAccount === address) {
        sol += a;
        hasNative = true;
      }
    }
  }
  return { sol, hasNative };
}

/**
 * Deriva um swap do delta líquido de tokens da carteira na transação. Regras:
 *  - quote = WSOL ou stablecoin movida pela carteira; base = outro token de maior |Δ|;
 *  - sem perna WSOL/stable nos tokens → usa o SOL nativo líquido como quote;
 *  - side: recebeu base (Δ>0) = BUY; entregou base (Δ<0) = SELL;
 *  - fee = fee da tx se a carteira for o feePayer.
 * Retorna null quando a tx não é um swap (transfer simples, mint/burn, etc.).
 * `usdValue`/`priceUsd` saem zerados: precificar é responsabilidade do chamador.
 */
export function reconstructHeliusSwap(
  t: any,
  address: string,
): ProviderSwap | null {
  const net = new Map<string, number>();
  const tokenTransfers = Array.isArray(t?.tokenTransfers) ? t.tokenTransfers : [];
  for (const tt of tokenTransfers) {
    const amt = Number(tt?.tokenAmount);
    if (!Number.isFinite(amt) || amt === 0) continue;
    if (typeof tt?.mint !== 'string' || !tt.mint) continue;
    if (tt.fromUserAccount === address)
      net.set(tt.mint, (net.get(tt.mint) ?? 0) - amt);
    if (tt.toUserAccount === address)
      net.set(tt.mint, (net.get(tt.mint) ?? 0) + amt);
  }

  // base = token não-quote com maior movimento absoluto.
  let baseMint: string | null = null;
  let baseAbs = 0;
  for (const [m, d] of net) {
    if (m === HELIUS_WSOL || HELIUS_STABLES.has(m)) continue;
    if (Math.abs(d) > baseAbs) {
      baseAbs = Math.abs(d);
      baseMint = m;
    }
  }
  if (!baseMint || baseAbs < 1e-12) return null;

  const baseFee = t?.feePayer === address ? (Number(t?.fee) || 0) / 1e9 : 0;

  // Delta nativo REAL: já líquido de taxa da plataforma (ex.: 1% da Axiom), tips do
  // Jito, base fee e rent. A perna WSOL bruta NÃO reflete esses custos.
  const { sol: solNative, hasNative } = heliusNativeDelta(t, address);

  // quote: stablecoin tem valor USD direto; senão a contraparte é SOL.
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
    // SOL: preferimos o delta nativo REAL. A perna WSOL (bruta) é usada quando o
    // movimento nativo é pequeno perto dela (rent incidental) ou inexistente. Sem
    // perna WSOL nem movimento nativo real → não há contraparte SOL (não é swap).
    const wsolLeg = Math.abs(net.get(HELIUS_WSOL) ?? 0);
    quoteMint = HELIUS_WSOL;
    if (wsolLeg >= 1e-12 && Math.abs(solNative) < 0.5 * wsolLeg) {
      quoteAmount = wsolLeg; // nativo incidental → perna WSOL
    } else if (hasNative && Math.abs(solNative) > 1e-9) {
      // Swap liquidado em SOL nativo: a mudança líquida de saldo (já inclui a base
      // fee/tips) É o valor real do swap. feeNative registra a base fee à parte.
      quoteAmount = Math.abs(solNative);
    } else {
      quoteAmount = wsolLeg; // 0 quando não há perna SOL → filtrado abaixo
    }
  }
  if (!(quoteAmount >= 1e-12)) return null;

  const baseDelta = net.get(baseMint) ?? 0;
  const side = baseDelta > 0 ? TradeSide.BUY : TradeSide.SELL;

  return {
    txHash: String(t?.signature ?? ''),
    blockTime: new Date((Number(t?.timestamp) || 0) * 1000),
    side,
    baseMint,
    baseSymbol: null, // Helius não traz símbolo aqui (enriquecível depois via token-metadata)
    baseAmount: String(baseAbs),
    quoteMint,
    quoteSymbol: quoteMint === HELIUS_WSOL ? 'SOL' : null,
    quoteAmount: String(quoteAmount),
    usdValue: '0', // preenchido pelo chamador (priceInUsd no provider)
    priceUsd: '0',
    feeNative: String(baseFee),
    feeUsd: null,
    priceResolved: false,
    dexProgram: t?.source ?? null,
    raw: t,
  };
}
