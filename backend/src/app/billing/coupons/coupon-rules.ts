/**
 * Regras do cupom de PRO grátis (decisão 2026-11-09). Funções PURAS: decidem
 * quem resgata e o que o resgate concede, sem Prisma, para serem testadas sem
 * banco — é a regra que libera recurso pago de graça.
 */

export const COUPON_CODE_RE = /^[A-Z0-9-]{3,32}$/;
export const COUPON_MAX_DAYS = 365;
export const COUPON_MAX_REDEMPTIONS = 100_000;
export const COUPON_NOTE_MAX = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Normaliza o que o usuário digitou ou o link trouxe. `null` quando nem dá para
 * ser um código — o serviço responde "Invalid coupon code." sem ir ao banco.
 */
export function normalizeCouponCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return COUPON_CODE_RE.test(code) ? code : null;
}

/** O que a decisão de resgate precisa do cupom. */
export interface CouponSnapshot {
  active: boolean;
  expiresAt: Date | null;
  redeemedCount: number;
  maxRedemptions: number;
}

/**
 * Por que o CUPOM não aceita resgate agora, ou `null` se aceita.
 * Desativado responde como inexistente (`INVALID`): o admin desligou, o código
 * deixou de existir para quem está fora.
 */
export function couponBlockReason(
  coupon: CouponSnapshot | null,
  now: Date,
): 'INVALID' | 'EXPIRED' | 'EXHAUSTED' | null {
  if (!coupon || !coupon.active) return 'INVALID';
  if (coupon.expiresAt && coupon.expiresAt <= now) return 'EXPIRED';
  if (coupon.redeemedCount >= coupon.maxRedemptions) return 'EXHAUSTED';
  return null;
}

/** Histórico de PRO da conta — o que define "usuário novo de PRO". */
export interface ProHistory {
  isAdmin: boolean;
  /** PRO vigente agora (qualquer provedor). */
  entitledNow: boolean;
  /**
   * Assinatura em status que só existe depois de um PRO real (ACTIVE,
   * TRIALING, PAST_DUE). CANCELED fica de fora de propósito: o Stripe também
   * manda `incomplete_expired` → CANCELED para checkout que nunca foi pago.
   */
  subscriptionEverActive: boolean;
  /** Linha no livro-caixa que não seja FAILED (pagou, mesmo se estornou). */
  hasPaidPayment: boolean;
  /** Cobrança em cripto ou Pix confirmada (cobre o que veio antes do livro-caixa). */
  hasConfirmedPrepaid: boolean;
  alreadyRedeemed: boolean;
}

/**
 * Por que a CONTA não pode resgatar, ou `null` se pode. Só quem nunca teve PRO
 * (decisão do usuário): impede o assinante de trocar o pagamento pelo cupom e
 * o resgate em sequência de códigos diferentes.
 */
export function redeemerBlockReason(
  h: ProHistory,
): 'ADMIN' | 'ALREADY_REDEEMED' | 'PRO_ACTIVE' | 'HAD_PRO' | null {
  if (h.isAdmin) return 'ADMIN';
  if (h.alreadyRedeemed) return 'ALREADY_REDEEMED';
  if (h.entitledNow) return 'PRO_ACTIVE';
  if (h.subscriptionEverActive || h.hasPaidPayment || h.hasConfirmedPrepaid) {
    return 'HAD_PRO';
  }
  return null;
}

/** Fim do PRO grátis: conta a partir de agora (quem resgata nunca teve PRO). */
export function couponPeriodEnd(days: number, now: Date): Date {
  return new Date(now.getTime() + days * DAY_MS);
}

/** Mensagens que chegam ao usuário — em inglês, como toda a UI. */
export const COUPON_MESSAGES = {
  INVALID: 'Invalid coupon code.',
  EXPIRED: 'This coupon has expired.',
  EXHAUSTED: 'This coupon has reached its redemption limit.',
  ADMIN: 'Admin accounts already have PRO.',
  ALREADY_REDEEMED: 'You have already used a coupon on this account.',
  PRO_ACTIVE: 'You already have an active PRO plan.',
  HAD_PRO: 'Coupons are only for accounts that never had PRO.',
} as const;
