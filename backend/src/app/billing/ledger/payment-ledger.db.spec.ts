import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chain, PrismaClient } from '@prisma/client';
import { PaymentLedgerService } from './payment-ledger.service';

/*
 * Livro-caixa contra o POSTGRES REAL. O Stripe é um fake mínimo (listas
 * iteráveis como as do SDK). Só roda com `DB_IT=1`.
 *   DB_IT=1 npx jest payment-ledger.db
 */

const run = process.env.DB_IT === '1' ? describe : describe.skip;

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const env = readFileSync(join(__dirname, '../../../../.env'), 'utf8');
  const m = env.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
  if (!m) throw new Error('DATABASE_URL não encontrado no .env');
  return m[1];
}

/** Lista paginada no formato do SDK (for await). */
function list<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const i of items) yield i;
    },
  };
}

run('Livro-caixa × Postgres real', () => {
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl() } },
  });
  const marker = `zz-ledger-${Date.now()}`;
  const userIds: string[] = [];
  const refs: string[] = [];
  const invoicePaymentsByInvoice = new Map<string, string>(); // invoice → pi
  const stripeInvoices: any[] = [];
  const stripeCharges: any[] = [];

  const stripeService: any = {
    enabled: true,
    stripe: {
      invoicePayments: {
        list: jest.fn(async (params: any) => {
          if (params.invoice) {
            const pi = invoicePaymentsByInvoice.get(params.invoice);
            return {
              data: pi
                ? [{ invoice: params.invoice, payment: { payment_intent: pi } }]
                : [],
            };
          }
          const pi = params.payment?.payment_intent;
          const inv = [...invoicePaymentsByInvoice.entries()].find(
            ([, p]) => p === pi,
          )?.[0];
          return {
            data: inv
              ? [{ invoice: inv, payment: { payment_intent: pi } }]
              : [],
          };
        }),
      },
      invoices: { list: jest.fn(() => list(stripeInvoices)) },
      charges: { list: jest.fn(() => list(stripeCharges)) },
    },
  };
  const ledger = new PaymentLedgerService(prisma as any, stripeService);

  const ref = (s: string) => {
    const r = `${marker}-${s}`;
    refs.push(r);
    return r;
  };
  const load = (
    providerRef: string,
    provider: 'STRIPE' | 'CRYPTO' = 'STRIPE',
  ) =>
    prisma.payment.findUniqueOrThrow({
      where: { provider_providerRef: { provider, providerRef } },
    });

  afterAll(async () => {
    await prisma.payment.deleteMany({
      where: {
        OR: [
          { providerRef: { startsWith: marker } },
          { providerRef: { contains: marker } },
        ],
      },
    });
    await prisma.cryptoPayment.deleteMany({
      where: { userId: { in: userIds } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  async function newUser() {
    const u = await prisma.user.create({
      data: { email: `${marker}-${userIds.length}@test.local` },
    });
    userIds.push(u.id);
    return u;
  }

  const invoice = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      amount_paid: 5000,
      amount_due: 5000,
      currency: 'usd',
      hosted_invoice_url: `https://invoice.stripe.com/${id}`,
      status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
      created: Math.floor(Date.now() / 1000),
      customer_email: 'cliente@x.com',
      ...over,
    }) as any;

  it('fatura paga: PAID com valor, e-mail do usuário, comprovante e PI', async () => {
    const u = await newUser();
    const id = ref('in-paid');
    invoicePaymentsByInvoice.set(id, `pi_${id}`);
    await ledger.recordStripeInvoice(invoice(id), u.id, 'PAID');
    expect(await load(id)).toMatchObject({
      status: 'PAID',
      amountCents: 5000,
      userId: u.id,
      userEmail: u.email,
      receiptUrl: `https://invoice.stripe.com/${id}`,
      paymentIntentId: `pi_${id}`,
    });
  });

  it('reentrega do mesmo evento não duplica', async () => {
    const id = ref('in-dup');
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    expect(await prisma.payment.count({ where: { providerRef: id } })).toBe(1);
  });

  it('falha ATRASADA não rebaixa a fatura paga nem troca o valor', async () => {
    const id = ref('in-late-fail');
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    await ledger.recordStripeInvoice(
      invoice(id, { amount_due: 9999 }),
      null,
      'FAILED',
    );
    expect(await load(id)).toMatchObject({ status: 'PAID', amountCents: 5000 });
  });

  it('falhou e depois pagou: FAILED → PAID', async () => {
    const id = ref('in-retry');
    await ledger.recordStripeInvoice(
      invoice(id, { amount_paid: 0 }),
      null,
      'FAILED',
    );
    expect((await load(id)).status).toBe('FAILED');
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    expect((await load(id)).status).toBe('PAID');
  });

  it('fatura de valor zero (trial) não entra', async () => {
    const id = ref('in-zero');
    await ledger.recordStripeInvoice(
      invoice(id, { amount_paid: 0 }),
      null,
      'PAID',
    );
    expect(await prisma.payment.count({ where: { providerRef: id } })).toBe(0);
  });

  it('reembolso parcial e depois total, achando a fatura pela PI gravada', async () => {
    const id = ref('in-refund');
    invoicePaymentsByInvoice.set(id, `pi_${id}`);
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    await ledger.recordStripeRefund({
      payment_intent: `pi_${id}`,
      amount_refunded: 2000,
    } as any);
    expect(await load(id)).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      refundedCents: 2000,
    });
    await ledger.recordStripeRefund({
      payment_intent: `pi_${id}`,
      amount_refunded: 5000,
    } as any);
    expect(await load(id)).toMatchObject({
      status: 'REFUNDED',
      refundedCents: 5000,
    });
  });

  it('reembolso sem PI gravada: acha a fatura perguntando ao Stripe', async () => {
    const id = ref('in-refund-lookup');
    // Gravada SEM PI (ex.: chave sem "Invoices: Read" no momento do pagamento).
    await ledger.recordStripeInvoice(invoice(id), null, 'PAID');
    await prisma.payment.update({
      where: { provider_providerRef: { provider: 'STRIPE', providerRef: id } },
      data: { paymentIntentId: null },
    });
    invoicePaymentsByInvoice.set(id, `pi_late_${id}`);
    await ledger.recordStripeRefund({
      payment_intent: `pi_late_${id}`,
      amount_refunded: 5000,
    } as any);
    expect(await load(id)).toMatchObject({
      status: 'REFUNDED',
      paymentIntentId: `pi_late_${id}`,
    });
  });

  it('pagamento cripto: PAID, centavos, rede, carteira e link do explorer', async () => {
    const u = await newUser();
    const tx = `0x${marker}`;
    await ledger.recordCryptoPayment({
      userId: u.id,
      amountUnits: BigInt(50_014_635),
      chain: Chain.BASE,
      txHash: tx,
      payer: '0xpayer',
      paidAt: new Date(),
    });
    expect(await load(`BASE:${tx}`, 'CRYPTO')).toMatchObject({
      status: 'PAID',
      amountCents: 5001,
      chain: 'BASE',
      payer: '0xpayer',
      userEmail: u.email,
      receiptUrl: `https://basescan.org/tx/${encodeURIComponent(tx)}`,
    });
  });

  it('listagem: filtros, cursor estável e resumo sobre os mesmos filtros', async () => {
    const u = await newUser();
    const base = Date.now() - 60_000;
    for (let i = 0; i < 3; i++) {
      const id = ref(`in-list-${i}`);
      await ledger.recordStripeInvoice(
        invoice(id, {
          status_transitions: { paid_at: Math.floor((base + i * 1000) / 1000) },
        }),
        u.id,
        'PAID',
      );
    }
    await ledger.recordStripeInvoice(
      invoice(ref('in-list-fail'), { amount_paid: 0 }),
      u.id,
      'FAILED',
    );

    const p1 = await ledger.list({ user: u.id, provider: 'STRIPE', limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(
      p1.items[0].providerRef.endsWith('in-list-fail') ||
        p1.items[0].providerRef.endsWith('in-list-2'),
    ).toBe(true);
    expect(p1.summary).toMatchObject({
      receivedCents: 15000,
      paidCount: 3,
      failedCount: 1,
      currency: 'usd',
    });
    const p2 = await ledger.list({
      user: u.id,
      provider: 'STRIPE',
      limit: 2,
      cursor: p1.nextCursor!,
    });
    const all = [...p1.items, ...p2.items].map((i) => i.providerRef);
    expect(new Set(all).size).toBe(4); // nada repetido, nada pulado
    expect(p2.nextCursor).toBeNull();

    const onlyFailed = await ledger.list({
      user: u.email.slice(0, 20),
      status: 'FAILED',
    });
    expect(onlyFailed.items.map((i) => i.status)).toEqual(['FAILED']);
  });

  it('Sync: importa cripto confirmado e faturas do Stripe; segunda vez importa 0', async () => {
    const u = await newUser();
    await prisma.subscription.create({
      data: {
        userId: u.id,
        providerCustomerId: `cus_${marker}`,
        status: 'ACTIVE',
      },
    });
    const tx = `sig-${marker}`;
    await prisma.cryptoPayment.create({
      data: {
        userId: u.id,
        chain: 'SOLANA',
        amountUnits: BigInt(50_000_000),
        receiver: 'R',
        periodDays: 30,
        status: 'CONFIRMED',
        txHash: tx,
        confirmedAt: new Date(),
        expiresAt: new Date(),
      },
    });
    const byMeta = ref('in-sync-meta');
    const byCustomer = ref('in-sync-cus');
    stripeInvoices.push(
      invoice(byMeta, {
        parent: {
          subscription_details: { metadata: { deepAlphaUserId: u.id } },
        },
      }),
      invoice(byCustomer, { customer: `cus_${marker}` }),
    );

    const first = await ledger.sync();
    expect(first.errors).toEqual([]);
    expect(first.crypto.imported).toBeGreaterThanOrEqual(1);
    expect(first.stripe.imported).toBe(2);
    expect((await load(byMeta)).userId).toBe(u.id);
    expect((await load(byCustomer)).userId).toBe(u.id); // mapeado pelo customer
    expect((await load(`SOLANA:${tx}`, 'CRYPTO')).amountCents).toBe(5000);

    const second = await ledger.sync();
    expect(second.stripe.imported).toBe(0);
    expect(second.crypto.imported).toBe(0);
    await prisma.subscription.deleteMany({ where: { userId: u.id } });
  });
});
