import { BillingService } from './billing.service';

/*
 * Webhook do Stripe → livro-caixa, e a correção da idempotência: um evento cujo
 * processamento FALHA não pode ficar marcado como processado (senão a
 * reentrega do Stripe é descartada e o evento se perde).
 */

function setup(
  opts: { subscriptionUser?: string | null; retrieveFails?: boolean } = {},
) {
  const billingEvent = {
    create: jest.fn(async () => ({})),
    delete: jest.fn(async () => ({})),
  };
  const prisma: any = {
    billingEvent,
    subscription: {
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async () => ({})),
    },
  };
  const retrieve = jest.fn(async () => {
    if (opts.retrieveFails) throw new Error('stripe fora do ar');
    return {
      id: 'sub_1',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      canceled_at: null,
      metadata:
        opts.subscriptionUser === null
          ? {}
          : { deepAlphaUserId: opts.subscriptionUser ?? 'u1' },
      items: {
        data: [{ current_period_end: Math.floor(Date.now() / 1000) + 86400 }],
      },
    };
  });
  const stripeService: any = { stripe: { subscriptions: { retrieve } } };
  const ledger = {
    recordStripeInvoice: jest.fn(async () => undefined),
    recordStripeRefund: jest.fn(async () => undefined),
  };
  const affiliates: any = { accrueForInvoice: jest.fn(async () => undefined) };
  const service = new BillingService(
    prisma,
    stripeService,
    { get: () => undefined } as any,
    affiliates,
    { emit: jest.fn() } as any,
    ledger as any,
  );
  return { service, ledger, billingEvent, affiliates };
}

const invoice = (over: Record<string, unknown> = {}) => ({
  id: 'in_1',
  amount_paid: 5000,
  amount_due: 5000,
  currency: 'usd',
  parent: { subscription_details: { subscription: 'sub_1' } },
  ...over,
});

const event = (type: string, object: unknown, id = 'evt_1') =>
  ({ id, type, data: { object } }) as any;

describe('webhook → livro-caixa', () => {
  it('invoice.paid registra como PAID, com o usuário da assinatura', async () => {
    const { service, ledger } = setup();
    await service.handleEvent(event('invoice.paid', invoice()));
    expect(ledger.recordStripeInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'in_1' }),
      'u1',
      'PAID',
    );
  });

  it('invoice.payment_failed registra como FAILED', async () => {
    const { service, ledger } = setup();
    await service.handleEvent(
      event('invoice.payment_failed', invoice({ amount_paid: 0 })),
    );
    expect((ledger.recordStripeInvoice.mock.calls[0] as unknown[])[2]).toBe(
      'FAILED',
    );
  });

  it('fatura sem assinatura (ou sem usuário) ainda entra no livro-caixa, sem usuário', async () => {
    const { service, ledger } = setup();
    await service.handleEvent(event('invoice.paid', invoice({ parent: null })));
    expect(ledger.recordStripeInvoice).toHaveBeenCalledWith(
      expect.anything(),
      null,
      'PAID',
    );

    const s2 = setup({ subscriptionUser: null });
    await s2.service.handleEvent(event('invoice.paid', invoice(), 'evt_2'));
    expect(s2.ledger.recordStripeInvoice).toHaveBeenCalledWith(
      expect.anything(),
      null,
      'PAID',
    );
  });

  it('charge.refunded vai para o registro de reembolso', async () => {
    const { service, ledger } = setup();
    const charge = {
      id: 'ch_1',
      payment_intent: 'pi_1',
      amount_refunded: 2000,
    };
    await expect(
      service.handleEvent(event('charge.refunded', charge)),
    ).resolves.toEqual({
      handled: true,
    });
    expect(ledger.recordStripeRefund).toHaveBeenCalledWith(charge);
  });
});

describe('idempotência do webhook', () => {
  it('processamento que FALHA desfaz a marca de processado e propaga (Stripe reentrega)', async () => {
    const { service, billingEvent } = setup({ retrieveFails: true });
    await expect(
      service.handleEvent(event('invoice.paid', invoice())),
    ).rejects.toThrow('stripe fora do ar');
    expect(billingEvent.create).toHaveBeenCalledWith({
      data: { id: 'evt_1', type: 'invoice.paid' },
    });
    expect(billingEvent.delete).toHaveBeenCalledWith({
      where: { id: 'evt_1' },
    });
  });

  it('processamento que dá certo mantém a marca (reentrega será descartada)', async () => {
    const { service, billingEvent } = setup();
    await service.handleEvent(event('invoice.paid', invoice()));
    expect(billingEvent.delete).not.toHaveBeenCalled();
  });
});
