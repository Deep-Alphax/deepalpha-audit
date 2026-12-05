import { Chain, PaymentStatus } from '@prisma/client';

/*
 * Regras PURAS do livro-caixa de pagamentos (`Payment`). Sem Prisma, sem
 * Stripe: é aqui que se decide o status de um pagamento — um erro vira
 * relatório financeiro errado. Ver `ledger-rules.spec.ts`.
 */

/**
 * Status depois de um reembolso. Reembolso total → REFUNDED; parcial →
 * PARTIALLY_REFUNDED; zero (ex.: reembolso revertido) → volta a PAID.
 */
export function statusAfterRefund(
  amountCents: number,
  refundedCents: number,
): PaymentStatus {
  if (refundedCents <= 0) return PaymentStatus.PAID;
  if (refundedCents >= amountCents) return PaymentStatus.REFUNDED;
  return PaymentStatus.PARTIALLY_REFUNDED;
}

/**
 * Status ao receber um evento de fatura, dado o que já está gravado. Eventos
 * do Stripe podem chegar FORA DE ORDEM (e são reentregues): um
 * `invoice.payment_failed` atrasado nunca pode rebaixar uma fatura já paga, e
 * um evento de pagamento não apaga o reembolso já registrado.
 */
export function mergeInvoiceStatus(
  existing: PaymentStatus | null,
  incoming: 'PAID' | 'FAILED',
): PaymentStatus {
  if (!existing) return incoming;
  if (existing === PaymentStatus.REFUNDED) return existing;
  if (existing === PaymentStatus.PARTIALLY_REFUNDED) return existing;
  if (existing === PaymentStatus.PAID) return PaymentStatus.PAID;
  // FAILED → a nova tentativa de cobrança pode ter dado certo.
  return incoming;
}

/** Link da transação no explorer de cada rede. */
const EXPLORER: Partial<Record<Chain, string>> = {
  [Chain.SOLANA]: 'https://solscan.io/tx/',
  [Chain.ETHEREUM]: 'https://etherscan.io/tx/',
  [Chain.BASE]: 'https://basescan.org/tx/',
  [Chain.ARBITRUM]: 'https://arbiscan.io/tx/',
  [Chain.OPTIMISM]: 'https://optimistic.etherscan.io/tx/',
  [Chain.POLYGON]: 'https://polygonscan.com/tx/',
  [Chain.BSC]: 'https://bscscan.com/tx/',
};

export function explorerUrl(chain: Chain, txHash: string): string | null {
  const base = EXPLORER[chain];
  return base ? base + encodeURIComponent(txHash) : null;
}

/** Chave do pagamento cripto no livro-caixa. */
export function cryptoProviderRef(chain: Chain, txHash: string): string {
  return `${chain}:${txHash}`;
}

/** Chave do Pix no livro-caixa — o id da ordem na Vai de Cripto. */
export function pixProviderRef(orderId: string): string {
  return `PIX:${orderId}`;
}

/*
 * Cursor da listagem: "paidAt|id". Ordenar só por paidAt empataria em
 * pagamentos do mesmo milissegundo (o Sync importa em lote); o id desempata.
 */
export function encodeCursor(paidAt: Date, id: string): string {
  return `${paidAt.toISOString()}|${id}`;
}

export function decodeCursor(
  cursor: string | undefined | null,
): { paidAt: Date; id: string } | null {
  if (!cursor) return null;
  const [iso, id] = cursor.split('|');
  const paidAt = new Date(iso);
  if (!id || Number.isNaN(paidAt.getTime())) return null;
  return { paidAt, id };
}
