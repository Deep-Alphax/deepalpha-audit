import {
  couponBlockReason,
  couponPeriodEnd,
  normalizeCouponCode,
  redeemerBlockReason,
  type CouponSnapshot,
  type ProHistory,
} from './coupon-rules';

const NOW = new Date('2026-11-09T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

describe('normalizeCouponCode', () => {
  it('aceita o que o usuário digita (espaços, minúsculas)', () => {
    expect(normalizeCouponCode('  launch-30 ')).toBe('LAUNCH-30');
  });

  it('recusa formato que não pode existir, sem ir ao banco', () => {
    expect(normalizeCouponCode('ab')).toBeNull();
    expect(normalizeCouponCode('A'.repeat(33))).toBeNull();
    expect(normalizeCouponCode('LAUNCH 30')).toBeNull();
    expect(normalizeCouponCode("X'; DROP")).toBeNull();
    expect(normalizeCouponCode(42)).toBeNull();
  });
});

describe('couponBlockReason', () => {
  const coupon = (over: Partial<CouponSnapshot> = {}): CouponSnapshot => ({
    active: true,
    expiresAt: null,
    redeemedCount: 0,
    maxRedemptions: 10,
    ...over,
  });

  it('cupom válido passa', () => {
    expect(couponBlockReason(coupon(), NOW)).toBeNull();
    expect(
      couponBlockReason(coupon({ expiresAt: new Date(NOW.getTime() + DAY) }), NOW),
    ).toBeNull();
  });

  it('inexistente e desativado respondem igual', () => {
    expect(couponBlockReason(null, NOW)).toBe('INVALID');
    expect(couponBlockReason(coupon({ active: false }), NOW)).toBe('INVALID');
  });

  it('vencido no instante exato já não vale', () => {
    expect(couponBlockReason(coupon({ expiresAt: NOW }), NOW)).toBe('EXPIRED');
  });

  it('teto atingido', () => {
    expect(
      couponBlockReason(coupon({ redeemedCount: 10, maxRedemptions: 10 }), NOW),
    ).toBe('EXHAUSTED');
  });
});

describe('redeemerBlockReason — só quem nunca teve PRO', () => {
  const fresh: ProHistory = {
    isAdmin: false,
    entitledNow: false,
    subscriptionEverActive: false,
    hasPaidPayment: false,
    hasConfirmedPrepaid: false,
    alreadyRedeemed: false,
  };

  it('conta nova resgata', () => {
    expect(redeemerBlockReason(fresh)).toBeNull();
  });

  it.each([
    ['isAdmin', 'ADMIN'],
    ['alreadyRedeemed', 'ALREADY_REDEEMED'],
    ['entitledNow', 'PRO_ACTIVE'],
    ['subscriptionEverActive', 'HAD_PRO'],
    ['hasPaidPayment', 'HAD_PRO'],
    ['hasConfirmedPrepaid', 'HAD_PRO'],
  ] as const)('%s → %s', (field, reason) => {
    expect(redeemerBlockReason({ ...fresh, [field]: true })).toBe(reason);
  });
});

describe('couponPeriodEnd', () => {
  it('conta N dias a partir de agora', () => {
    expect(couponPeriodEnd(30, NOW)).toEqual(new Date(NOW.getTime() + 30 * DAY));
  });
});
