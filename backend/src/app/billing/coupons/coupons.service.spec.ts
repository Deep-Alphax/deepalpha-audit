import {
  BadRequestException,
  ConflictException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import {
  BillingProvider,
  PaymentStatus,
  Plan,
  Prisma,
  Role,
  SubscriptionStatus,
} from '@prisma/client';

import { PLAN_CHANGED_EVENT } from '../plan-events';
import { CouponsService } from './coupons.service';

/*
 * Banco em memória só com o que o serviço usa. O `$transaction` desfaz tudo se
 * o callback lançar — é o que prova que um resgate recusado no meio (teto
 * estourado, conta inelegível) não deixa contador nem assinatura pela metade.
 */

const DAY = 24 * 60 * 60 * 1000;

type CouponRow = {
  id: string;
  code: string;
  days: number;
  maxRedemptions: number;
  redeemedCount: number;
  expiresAt: Date | null;
  active: boolean;
  note: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError(code, {
    code,
    clientVersion: 'test',
  });
}

function makeDb() {
  const db = {
    coupons: [] as CouponRow[],
    redemptions: [] as { id: string; couponId: string; userId: string; userEmail: string; periodEnd: Date; createdAt: Date }[],
    users: new Map<string, { email: string; role: Role }>(),
    subs: new Map<string, Record<string, unknown>>(),
    payments: [] as { userId: string; status: PaymentStatus }[],
    calls: 0,
  };

  const matches = (c: CouponRow, where: Record<string, any>) =>
    (where.id === undefined || c.id === where.id) &&
    (where.active === undefined || c.active === where.active) &&
    (where.redeemedCount?.lt === undefined || c.redeemedCount < where.redeemedCount.lt) &&
    (where.redeemedCount?.lte === undefined || c.redeemedCount <= where.redeemedCount.lte);

  const tx = {
    coupon: {
      findUnique: async ({ where }: any) => {
        db.calls++;
        return db.coupons.find((c) => (where.code ? c.code === where.code : c.id === where.id)) ?? null;
      },
      findUniqueOrThrow: async ({ where }: any) => db.coupons.find((c) => c.id === where.id)!,
      findMany: async () => [...db.coupons].reverse(),
      updateMany: async ({ where, data }: any) => {
        const hit = db.coupons.filter((c) => matches(c, where));
        for (const c of hit) {
          for (const [k, v] of Object.entries(data)) {
            (c as any)[k] = k === 'redeemedCount' && typeof v === 'object' ? c.redeemedCount + (v as any).increment : v;
          }
        }
        return { count: hit.length };
      },
      update: async ({ where, data }: any) => {
        const c = db.coupons.find((x) => x.id === where.id);
        if (!c) throw knownError('P2025');
        Object.assign(c, data);
        return c;
      },
      create: async ({ data }: any) => {
        if (db.coupons.some((c) => c.code === data.code)) throw knownError('P2002');
        const row: CouponRow = {
          id: `c${db.coupons.length + 1}`,
          redeemedCount: 0,
          active: true,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        db.coupons.push(row);
        return row;
      },
    },
    user: {
      findUnique: async ({ where }: any) => {
        const u = db.users.get(where.id);
        if (!u) return null;
        const sub = db.subs.get(where.id) as any;
        return {
          email: u.email,
          role: u.role,
          subscription: sub
            ? { plan: sub.plan, status: sub.status, currentPeriodEnd: sub.currentPeriodEnd }
            : null,
          couponRedemption: db.redemptions.find((r) => r.userId === where.id) ?? null,
        };
      },
    },
    payment: {
      findFirst: async ({ where }: any) =>
        db.payments.find((p) => p.userId === where.userId && p.status !== where.status.not) ?? null,
    },
    cryptoPayment: { findFirst: async () => null },
    pixPayment: { findFirst: async () => null },
    couponRedemption: {
      create: async ({ data }: any) => {
        if (db.redemptions.some((r) => r.userId === data.userId)) throw knownError('P2002');
        const row = { id: `r${db.redemptions.length + 1}`, createdAt: new Date(), ...data };
        db.redemptions.push(row);
        return row;
      },
      findMany: async ({ where }: any) => db.redemptions.filter((r) => r.couponId === where.couponId),
    },
    subscription: {
      upsert: async ({ where, create, update }: any) => {
        const prev = db.subs.get(where.userId);
        db.subs.set(where.userId, prev ? { ...prev, ...update } : { ...create });
      },
    },
  };

  let failNextTx: Error | null = null;
  const prisma = {
    ...tx,
    failNextTransactionWith: (err: Error) => {
      failNextTx = err;
    },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      if (failNextTx) {
        const err = failNextTx;
        failNextTx = null;
        throw err;
      }
      const snapshot = structuredClone({
        coupons: db.coupons,
        redemptions: db.redemptions,
        subs: [...db.subs],
      });
      try {
        return await fn(tx);
      } catch (err) {
        db.coupons.splice(0, db.coupons.length, ...snapshot.coupons);
        db.redemptions.splice(0, db.redemptions.length, ...snapshot.redemptions);
        db.subs = new Map(snapshot.subs);
        throw err;
      }
    },
  };
  return { db, prisma };
}

function setup() {
  const { db, prisma } = makeDb();
  const events = { emit: jest.fn() };
  const service = new CouponsService(prisma as any, events as any);
  db.users.set('u1', { email: 'u1@x.com', role: Role.USER });
  db.users.set('u2', { email: 'u2@x.com', role: Role.USER });
  return { db, prisma, events, service };
}

async function seedCoupon(service: CouponsService, over: Partial<{ code: string; days: number; maxRedemptions: number }> = {}) {
  return service.create(
    { code: 'LAUNCH30', days: 30, maxRedemptions: 100, ...over },
    'admin1',
  );
}

describe('CouponsService.redeem', () => {
  it('conta nova ganha N dias de PRO pelo provedor COUPON, sem renovação', async () => {
    const { db, events, service } = setup();
    await seedCoupon(service);
    const before = Date.now();

    const res = await service.redeem('u1', ' launch30 ');

    expect(res.plan).toBe('PRO');
    expect(res.days).toBe(30);
    const sub = db.subs.get('u1') as any;
    expect(sub).toMatchObject({
      plan: Plan.PRO,
      provider: BillingProvider.COUPON,
      status: SubscriptionStatus.ACTIVE,
      cancelAtPeriodEnd: true,
      providerSubscriptionId: null,
    });
    const end = (sub.currentPeriodEnd as Date).getTime();
    expect(end).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(end).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect(db.coupons[0].redeemedCount).toBe(1);
    expect(db.redemptions[0]).toMatchObject({ userId: 'u1', userEmail: 'u1@x.com' });
    expect(events.emit).toHaveBeenCalledWith(PLAN_CHANGED_EVENT, { userId: 'u1' });
  });

  it('código com formato impossível responde 404 sem ir ao banco', async () => {
    const { db, service } = setup();
    await expect(service.redeem('u1', 'no spaces allowed')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.calls).toBe(0);
  });

  it('cupom desativado responde como inexistente', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.coupons[0].active = false;
    await expect(service.redeem('u1', 'LAUNCH30')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cupom vencido → 410', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.coupons[0].expiresAt = new Date(Date.now() - 1000);
    await expect(service.redeem('u1', 'LAUNCH30')).rejects.toBeInstanceOf(GoneException);
  });

  it('teto: o segundo usuário de um cupom de 1 uso leva 410 e nada muda', async () => {
    const { db, service } = setup();
    await seedCoupon(service, { maxRedemptions: 1 });
    await service.redeem('u1', 'LAUNCH30');

    await expect(service.redeem('u2', 'LAUNCH30')).rejects.toBeInstanceOf(GoneException);
    expect(db.subs.has('u2')).toBe(false);
    expect(db.coupons[0].redeemedCount).toBe(1);
  });

  it('um cupom por conta, para sempre (mesmo outro código)', async () => {
    const { service } = setup();
    await seedCoupon(service);
    await seedCoupon(service, { code: 'KOL-X' });
    await service.redeem('u1', 'LAUNCH30');

    await expect(service.redeem('u1', 'KOL-X')).rejects.toBeInstanceOf(ConflictException);
  });

  it('quem já pagou não resgata, e o contador não anda', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.payments.push({ userId: 'u1', status: PaymentStatus.REFUNDED });

    await expect(service.redeem('u1', 'LAUNCH30')).rejects.toBeInstanceOf(ConflictException);
    expect(db.coupons[0].redeemedCount).toBe(0);
    expect(db.redemptions).toHaveLength(0);
  });

  it('pagamento que FALHOU não conta como ter tido PRO', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.payments.push({ userId: 'u1', status: PaymentStatus.FAILED });
    await expect(service.redeem('u1', 'LAUNCH30')).resolves.toMatchObject({ plan: 'PRO' });
  });

  it('checkout de cartão que nunca pagou (INCOMPLETE) não impede o resgate', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.subs.set('u1', {
      plan: Plan.PRO,
      status: SubscriptionStatus.INCOMPLETE,
      provider: BillingProvider.STRIPE,
      currentPeriodEnd: null,
      providerSubscriptionId: 'sub_123',
      providerCustomerId: 'cus_1',
    });

    await service.redeem('u1', 'LAUNCH30');
    expect(db.subs.get('u1')).toMatchObject({
      provider: BillingProvider.COUPON,
      providerSubscriptionId: null,
      providerCustomerId: 'cus_1',
    });
  });

  it('admin não resgata (já é PRO)', async () => {
    const { db, service } = setup();
    await seedCoupon(service);
    db.users.set('u1', { email: 'u1@x.com', role: Role.ADMIN });
    await expect(service.redeem('u1', 'LAUNCH30')).rejects.toBeInstanceOf(ConflictException);
  });

  it('conflito serializável (P2034) é refeito', async () => {
    const { prisma, service } = setup();
    await seedCoupon(service);
    prisma.failNextTransactionWith(knownError('P2034'));
    await expect(service.redeem('u1', 'LAUNCH30')).resolves.toMatchObject({ plan: 'PRO' });
  });

  it('corrida da mesma conta (P2002 no resgate) vira "já usou"', async () => {
    const { prisma, service } = setup();
    await seedCoupon(service);
    prisma.failNextTransactionWith(knownError('P2002'));
    await expect(service.redeem('u1', 'LAUNCH30')).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CouponsService admin', () => {
  it('código repetido → 409', async () => {
    const { service } = setup();
    await seedCoupon(service);
    await expect(seedCoupon(service)).rejects.toBeInstanceOf(ConflictException);
  });

  it('validade no passado → 400', async () => {
    const { service } = setup();
    await expect(
      service.create(
        { code: 'OLD', days: 7, maxRedemptions: 1, expiresAt: '2020-01-01T00:00:00.000Z' },
        'admin1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('teto não desce abaixo do que já foi usado', async () => {
    const { service } = setup();
    const c = await seedCoupon(service);
    await service.redeem('u1', 'LAUNCH30');
    await service.redeem('u2', 'LAUNCH30');

    await expect(service.update(c.id, { maxRedemptions: 1 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.update(c.id, { maxRedemptions: 2 })).resolves.toMatchObject({ maxRedemptions: 2 });
  });

  it('desativar não mexe em quem já resgatou', async () => {
    const { db, service } = setup();
    const c = await seedCoupon(service);
    await service.redeem('u1', 'LAUNCH30');

    await expect(service.update(c.id, { active: false })).resolves.toMatchObject({ active: false });
    expect((db.subs.get('u1') as any).provider).toBe(BillingProvider.COUPON);
    await expect(service.redemptions(c.id)).resolves.toHaveLength(1);
  });

  it('cupom inexistente → 404', async () => {
    const { service } = setup();
    await expect(service.update('nope', { active: false })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.redemptions('nope')).rejects.toBeInstanceOf(NotFoundException);
  });
});
