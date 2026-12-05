import { BadRequestException } from '@nestjs/common';
import { BillingProvider, Plan, SubscriptionStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BillingService } from './billing.service';
import {
  CreateCryptoPaymentDto,
  SubmitCryptoPaymentDto,
} from './crypto/crypto-payments.controller';

/*
 * Onde o cartão (Stripe) e o pré-pago em cripto se encontram. São as travas que
 * impedem um provedor de apagar os dias pagos no outro:
 *  - checkout de cartão recusado enquanto o pré-pago cripto vale;
 *  - evento do Stripe que NÃO concede é ignorado enquanto o pré-pago vale;
 *  - evento do Stripe que concede passa e marca provider STRIPE.
 */

const DAY = 24 * 60 * 60 * 1000;
const future = () => new Date(Date.now() + 10 * DAY);
const past = () => new Date(Date.now() - DAY);

function setup(sub: Record<string, unknown> | null) {
  const upserts: any[] = [];
  const prisma: any = {
    user: {
      findUnique: jest.fn(async () => ({
        id: 'u1',
        email: 'u1@x.com',
        subscription: sub,
      })),
    },
    subscription: {
      findUnique: jest.fn(async () => sub),
      upsert: jest.fn(async (args: any) => {
        upserts.push(args);
        return args;
      }),
    },
    billingEvent: { create: jest.fn(async () => ({})) },
  };
  const checkoutCreate = jest.fn(async () => ({ url: 'https://checkout' }));
  const stripeService: any = {
    proPriceId: 'price_x',
    stripe: { checkout: { sessions: { create: checkoutCreate } } },
  };
  const config: any = { get: () => 'http://app' };
  const affiliates: any = { accrueForInvoice: jest.fn() };
  const events: any = { emit: jest.fn() };
  const ledger: any = {
    recordStripeInvoice: jest.fn(),
    recordStripeRefund: jest.fn(),
  };
  const service = new BillingService(
    prisma,
    stripeService,
    config,
    affiliates,
    events,
    ledger,
  );
  return { service, prisma, upserts, checkoutCreate, events };
}

const cryptoSub = (over: Record<string, unknown> = {}) => ({
  plan: Plan.PRO,
  provider: BillingProvider.CRYPTO,
  status: SubscriptionStatus.ACTIVE,
  currentPeriodEnd: future(),
  cancelAtPeriodEnd: true,
  ...over,
});

const stripeSub = (over: Record<string, unknown> = {}) => ({
  plan: Plan.PRO,
  provider: BillingProvider.STRIPE,
  status: SubscriptionStatus.ACTIVE,
  currentPeriodEnd: future(),
  cancelAtPeriodEnd: false,
  providerCustomerId: 'cus_1',
  ...over,
});

/** Evento `customer.subscription.*` no formato da API (período em items). */
function subscriptionEvent(status: string, id = 'evt_1') {
  return {
    id,
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: 'sub_1',
        status,
        customer: 'cus_1',
        metadata: { deepAlphaUserId: 'u1' },
        cancel_at_period_end: false,
        canceled_at: null,
        items: {
          data: [{ current_period_end: Math.floor(Date.now() / 1000) + 86400 }],
        },
      },
    },
  } as any;
}

describe('checkout de cartão × pré-pago cripto', () => {
  it('recusa checkout enquanto o pré-pago cripto vale (não sobrescreve dias pagos)', async () => {
    const { service, checkoutCreate } = setup(cryptoSub());
    await expect(service.createCheckoutSession('u1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(checkoutCreate).not.toHaveBeenCalled();
  });

  it('pré-pago vencido: checkout liberado', async () => {
    const { service, checkoutCreate } = setup(
      cryptoSub({ currentPeriodEnd: past() }),
    );
    await expect(service.createCheckoutSession('u1')).resolves.toEqual({
      url: 'https://checkout',
    });
    expect(checkoutCreate).toHaveBeenCalled();
  });

  it('sem assinatura: checkout liberado', async () => {
    const { service } = setup(null);
    await expect(service.createCheckoutSession('u1')).resolves.toBeDefined();
  });
});

describe('webhook do Stripe × pré-pago cripto', () => {
  it('cancelamento do cartão antigo NÃO derruba o pré-pago cripto vigente', async () => {
    const { service, upserts, events } = setup(cryptoSub());
    await service.handleEvent(subscriptionEvent('canceled'));
    expect(upserts).toHaveLength(0);
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('past_due/unpaid do cartão antigo também é ignorado', async () => {
    for (const status of ['past_due', 'unpaid', 'incomplete_expired']) {
      const { service, upserts } = setup(cryptoSub());
      await service.handleEvent(subscriptionEvent(status, `evt_${status}`));
      expect(upserts).toHaveLength(0);
    }
  });

  it('nova assinatura de cartão ATIVA passa e volta o provider para STRIPE', async () => {
    const { service, upserts } = setup(cryptoSub());
    await service.handleEvent(subscriptionEvent('active'));
    expect(upserts).toHaveLength(1);
    expect(upserts[0].update).toMatchObject({
      provider: BillingProvider.STRIPE,
      status: SubscriptionStatus.ACTIVE,
    });
  });

  it('pré-pago vencido não protege: o cancelamento é gravado normalmente', async () => {
    const { service, upserts } = setup(cryptoSub({ currentPeriodEnd: past() }));
    await service.handleEvent(subscriptionEvent('canceled'));
    expect(upserts).toHaveLength(1);
    expect(upserts[0].update.status).toBe(SubscriptionStatus.CANCELED);
  });

  it('assinante de cartão: cancelamento segue o fluxo normal', async () => {
    const { service, upserts } = setup(stripeSub());
    await service.handleEvent(subscriptionEvent('canceled'));
    expect(upserts).toHaveLength(1);
    expect(upserts[0].update).toMatchObject({
      provider: BillingProvider.STRIPE,
      status: SubscriptionStatus.CANCELED,
    });
  });
});

describe('billingStatus (o que a tela de planos mostra)', () => {
  it('pré-pago vigente: provider, fim e "não renova"', async () => {
    const end = future();
    const { service } = setup(cryptoSub({ currentPeriodEnd: end }));
    await expect(service.billingStatus('u1')).resolves.toEqual({
      provider: BillingProvider.CRYPTO,
      currentPeriodEnd: end.toISOString(),
      cancelAtPeriodEnd: true,
    });
  });

  it('sem assinatura viva: null (nunca expõe cobrança vencida como vigente)', async () => {
    await expect(setup(null).service.billingStatus('u1')).resolves.toBeNull();
    await expect(
      setup(cryptoSub({ currentPeriodEnd: past() })).service.billingStatus(
        'u1',
      ),
    ).resolves.toBeNull();
    await expect(
      setup(
        stripeSub({ status: SubscriptionStatus.PAST_DUE }),
      ).service.billingStatus('u1'),
    ).resolves.toBeNull();
  });
});

describe('CreateCryptoPaymentDto (entrada do POST /billing/crypto/payments)', () => {
  const errorsFor = async (body: unknown) =>
    validate(plainToInstance(CreateCryptoPaymentDto, body as object));

  it.each([
    'SOLANA',
    'ETHEREUM',
    'BASE',
    'ARBITRUM',
    'OPTIMISM',
    'POLYGON',
    'BSC',
  ])('aceita %s', async (chain) => {
    expect(await errorsFor({ chain })).toHaveLength(0);
  });

  it.each([
    ['rede fora da lista', { chain: 'AVALANCHE' }],
    ['minúsculo', { chain: 'base' }],
    ['vazio', {}],
    ['número', { chain: 1 }],
    ['objeto (injeção)', { chain: { $ne: null } }],
  ])('recusa %s', async (_label, body) => {
    expect((await errorsFor(body)).length).toBeGreaterThan(0);
  });
});

describe('SubmitCryptoPaymentDto (entrada do POST /billing/crypto/payments/:id/submit)', () => {
  const errorsFor = async (body: unknown) =>
    validate(plainToInstance(SubmitCryptoPaymentDto, body as object));
  const hash = '0x' + 'ab'.repeat(32);
  const payer = '0x' + '12'.repeat(20);

  it('aceita hash + carteira (Solana, sem assinatura) e com assinatura (EVM)', async () => {
    expect(await errorsFor({ txHash: hash, payer })).toHaveLength(0);
    expect(
      await errorsFor({
        txHash: hash,
        payer,
        signature: '0x' + 'cd'.repeat(65),
      }),
    ).toHaveLength(0);
    // EIP-1271 pode ser longa
    expect(
      await errorsFor({
        txHash: hash,
        payer,
        signature: '0x' + 'cd'.repeat(2000),
      }),
    ).toHaveLength(0);
  });

  it.each([
    ['sem hash', { payer }],
    ['sem carteira', { txHash: hash }],
    ['hash não-string', { txHash: 1, payer }],
    ['hash gigante', { txHash: 'x'.repeat(101), payer }],
    [
      'assinatura gigante',
      { txHash: hash, payer, signature: 'x'.repeat(4201) },
    ],
    [
      'assinatura objeto (injeção)',
      { txHash: hash, payer, signature: { $ne: null } },
    ],
  ])('recusa %s', async (_label, body) => {
    expect((await errorsFor(body)).length).toBeGreaterThan(0);
  });
});
