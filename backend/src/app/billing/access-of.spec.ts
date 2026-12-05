import { Plan, Role, SubscriptionStatus } from '@prisma/client';

import { accessOf } from './entitlement';

const now = new Date('2026-11-24T12:00:00Z');
const activePro = {
  plan: Plan.PRO,
  status: SubscriptionStatus.ACTIVE,
  currentPeriodEnd: new Date('2026-12-24T12:00:00Z'),
};
const expiredPro = { ...activePro, currentPeriodEnd: new Date('2026-11-01T00:00:00Z') };

describe('accessOf (cargo Elixir Alpha)', () => {
  it('USER sem assinatura: FREE, sem mentoria, não restrito', () => {
    expect(accessOf(Role.USER, null, now)).toEqual({
      role: Role.USER,
      plan: Plan.FREE,
      restricted: false,
      mentorship: false,
    });
  });

  it('USER com PRO: mentoria liberada', () => {
    expect(accessOf(Role.USER, activePro, now)).toMatchObject({
      plan: Plan.PRO,
      restricted: false,
      mentorship: true,
    });
  });

  it('ELIXIR_ALPHA sem PRO: restrito, com mentoria', () => {
    expect(accessOf(Role.ELIXIR_ALPHA, null, now)).toEqual({
      role: Role.ELIXIR_ALPHA,
      plan: Plan.FREE,
      restricted: true,
      mentorship: true,
    });
  });

  it('ELIXIR_ALPHA com PRO ativo: PRO libera tudo', () => {
    expect(accessOf(Role.ELIXIR_ALPHA, activePro, now)).toMatchObject({
      plan: Plan.PRO,
      restricted: false,
      mentorship: true,
    });
  });

  it('ELIXIR_ALPHA com PRO vencido volta a ser restrito', () => {
    expect(accessOf(Role.ELIXIR_ALPHA, expiredPro, now)).toMatchObject({
      plan: Plan.FREE,
      restricted: true,
    });
  });

  it('ADMIN conta como PRO mesmo sem assinatura', () => {
    expect(accessOf(Role.ADMIN, null, now)).toMatchObject({
      plan: Plan.PRO,
      restricted: false,
      mentorship: true,
    });
  });
});
