import { createHmac } from 'node:crypto';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  BillingProvider,
  PixPaymentStatus,
  Plan,
  SubscriptionStatus,
} from '@prisma/client';
import { PLAN_CHANGED_EVENT } from '../plan-events';
import { PixPaymentsService } from './pix-payments.service';
import { VdcError, type VdcIntent, type VdcOrder } from './vdc.client';

/*
 * Testes do SERVIÇO de Pix: criação da cobrança, webhook, varredura, crédito e
 * estorno. Banco fake em memória (só a semântica usada: filtros, updateMany
 * condicional, rollback de transação); API da Vai de Cripto mockada. As
 * regras puras estão em `pix-rules.spec.ts`.
 */

const DAY = 24 * 60 * 60 * 1000;
const SECRET = 'a'.repeat(32);
const QR = '00020101021226...6304ABCD';
/** 100 × 5,9136 = 591,36. */
const BRL = 59_136;

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    const v = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return (cond.in as unknown[]).includes(v);
      if ('not' in cond) return v !== cond.not;
      if ('gt' in cond) return v != null && v > cond.gt;
      if ('lt' in cond) return v != null && v < cond.lt;
    }
    return v === cond;
  });
}

class FakeDb {
  pix: Row[] = [];
  subs: Row[] = [];
  private seq = 0;

  client(): any {
    const db = this;
    const pixPayment = {
      findFirst: async ({ where }: any) => {
        const r = db.pix.find((x) => matches(x, where));
        return r ? { ...r } : null;
      },
      findUnique: async ({ where }: any) => {
        const r = db.pix.find((x) => matches(x, where));
        return r ? { ...r } : null;
      },
      findMany: async ({ where, take }: any) =>
        db.pix
          .filter((r) => matches(r, where))
          .slice(0, take ?? Infinity)
          .map((r) => ({ ...r })),
      count: async ({ where }: any) =>
        db.pix.filter((r) => matches(r, where)).length,
      create: async ({ data }: any) => {
        const row = {
          id: `pix_${++db.seq}`,
          orderId: null,
          usdtAmount: null,
          qrCopyPaste: null,
          status: PixPaymentStatus.PENDING,
          providerStatus: 'CREATING',
          blockchainTxId: null,
          pixTxId: null,
          expiresAt: null,
          confirmedAt: null,
          refundedAt: null,
          refundReason: null,
          checkedAt: null,
          createdAt: new Date(),
          ...data,
        };
        db.pix.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const r = db.pix.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return { ...r };
      },
      updateMany: async ({ where, data }: any) => {
        const hits = db.pix.filter((r) => matches(r, where));
        hits.forEach((r) => Object.assign(r, data));
        return { count: hits.length };
      },
    };
    const subscription = {
      findUnique: async ({ where }: any) => {
        const s = db.subs.find((r) => r.userId === where.userId);
        return s ? { ...s } : null;
      },
      upsert: async ({ where, create, update }: any) => {
        const s = db.subs.find((r) => r.userId === where.userId);
        if (s) Object.assign(s, update);
        else db.subs.push({ ...create });
      },
      update: async ({ where, data }: any) => {
        Object.assign(db.subs.find((r) => r.userId === where.userId)!, data);
      },
    };
    const tx = { pixPayment, subscription };
    return {
      ...tx,
      $transaction: async (fn: (t: any) => Promise<unknown>) => {
        const snapshot = structuredClone({ pix: db.pix, subs: db.subs });
        try {
          return await fn(tx);
        } catch (err) {
          db.pix = snapshot.pix;
          db.subs = snapshot.subs;
          throw err;
        }
      },
    };
  }
}

function setup(env: Record<string, string> = { VDC_WEBHOOK_SECRET: SECRET }) {
  const db = new FakeDb();
  /** Estado da parcela e da ordem na Vai de Cripto, por cobrança nossa. */
  const intents: Record<string, Partial<VdcIntent>> = {};
  const orders: Record<string, Partial<VdcOrder>> = {};
  const vdc = {
    configured: true,
    quote: jest.fn(async (amountCents: number) => ({
      quoteId: `q_${amountCents}`,
      price: 5.9136 as number | string,
      lockSeconds: 20,
    })),
    buy: jest.fn(async (_quoteId: string, externalId: string) => ({
      id: `ORD_${externalId}`,
      status: 'PENDING',
      total_usdt: 100,
    })),
    createPayment: jest.fn(async () => undefined),
    payment: jest.fn(async (_orderId: string, paymentId: string) => ({
      intents: [
        {
          intent_uuid: `int_${paymentId}`,
          status: 'PENDING',
          amount_brl: '591.36',
          qr_code: QR,
          expires_at: new Date(Date.now() + DAY).toISOString(),
          ...intents[paymentId],
        } as VdcIntent,
      ],
    })),
    retryPayment: jest.fn(async () => undefined),
    order: jest.fn(
      async (orderId: string): Promise<VdcOrder> => ({
        id: orderId,
        status: 'PENDING',
        hash: null,
        ...orders[orderId],
      }),
    ),
  };
  const affiliates = {
    accrueForInvoice: jest.fn(async () => undefined),
    reverseForInvoice: jest.fn(async () => undefined),
  };
  const ledger = {
    recordPixPayment: jest.fn(async () => undefined),
    markPixRefunded: jest.fn(async () => undefined),
  };
  const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const config = { get: (k: string) => env[k] };
  const service = new PixPaymentsService(
    db.client(),
    config as any,
    vdc as any,
    affiliates as any,
    events as any,
    ledger as any,
  );
  // Sem espera real entre as consultas do QR.
  (service as any).delay = async () => undefined;
  return { db, vdc, intents, orders, affiliates, ledger, events, service };
}

describe('PixPaymentsService.create', () => {
  it('cota, abre a ordem com o NOSSO id e devolve o QR', async () => {
    const { db, vdc, service } = setup();
    const view = await service.create('u1');

    // Sem preço em cache: estima a 6,00 (R$ 600), vê 5,9136 e cota o exato.
    expect(vdc.quote.mock.calls.map((c) => c[0])).toEqual([60_000, BRL]);
    expect(vdc.buy).toHaveBeenCalledWith(`q_${BRL}`, 'pix_1');
    expect(vdc.createPayment).toHaveBeenCalledWith('ORD_pix_1', 'pix_1');
    expect(view).toMatchObject({
      status: 'PENDING',
      amountBrlCents: BRL,
      amountUsdCents: 10_000,
      fxRate: '5.913600',
      qrCopyPaste: QR,
    });
    expect(view.qrImage).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(db.pix[0]).toMatchObject({
      orderId: 'ORD_pix_1',
      usdtAmount: '100',
      fxSource: 'vaidecripto',
      providerStatus: 'PENDING',
    });
  });

  it('a próxima cobrança usa o preço em cache (uma cotação só)', async () => {
    const { vdc, service } = setup();
    await service.create('u1');
    vdc.quote.mockClear();
    await service.create('u2');
    expect(vdc.quote.mock.calls.map((c) => c[0])).toEqual([BRL]);
  });

  it('QR assíncrono: devolve sem QR e o GET busca depois', async () => {
    const { db, intents, service } = setup();
    intents.pix_1 = { status: 'CREATING', qr_code: null };
    const view = await service.create('u1');
    expect(view.qrCopyPaste).toBeNull();
    expect(view.qrImage).toBeNull();

    intents.pix_1 = {};
    db.pix[0].checkedAt = new Date(Date.now() - 5_000);
    const later = await service.get('u1', view.id);
    expect(later.qrCopyPaste).toBe(QR);
  });

  it('QR que falhou ao ser gerado é pedido de novo, sem falhar a cobrança', async () => {
    const { db, vdc, intents, service } = setup();
    intents.pix_1 = { status: 'FAILED', qr_code: null, create_attempts: 1 };
    await service.create('u1');
    expect(vdc.retryPayment).toHaveBeenCalledWith('int_pix_1');
    expect(db.pix[0].status).toBe(PixPaymentStatus.PENDING);
  });

  it('recusa com cartão renovando (o Stripe regravaria o período)', async () => {
    const { db, vdc, service } = setup();
    db.subs.push({
      userId: 'u1',
      plan: Plan.PRO,
      status: SubscriptionStatus.ACTIVE,
      provider: BillingProvider.STRIPE,
      currentPeriodEnd: new Date(Date.now() + 10 * DAY),
      cancelAtPeriodEnd: false,
    });
    await expect(service.create('u1')).rejects.toThrow(/card subscription/);
    expect(vdc.quote).not.toHaveBeenCalled();
  });

  it('limita cobranças abertas por usuário', async () => {
    const { service } = setup();
    for (let i = 0; i < 3; i++) await service.create('u1');
    await expect(service.create('u1')).rejects.toThrow(/Too many open/);
  });

  it('cotação absurda: 503 e nenhuma ordem aberta', async () => {
    const { db, vdc, service } = setup();
    vdc.quote.mockResolvedValueOnce({
      quoteId: 'q',
      price: 0.17,
      lockSeconds: 20,
    });
    await expect(service.create('u1')).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(vdc.buy).not.toHaveBeenCalled();
    expect(db.pix).toHaveLength(0);
  });

  it('credencial recusada é indisponibilidade (503)', async () => {
    const { service, vdc } = setup();
    vdc.quote.mockRejectedValueOnce(new VdcError('Credenciais inválidas', 401));
    await expect(service.create('u1')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('ordem recusada: cobrança FAILED e 400', async () => {
    const { db, vdc, service } = setup();
    vdc.buy.mockRejectedValueOnce(new VdcError('Quote expired', 422));
    await expect(service.create('u1')).rejects.toThrow(BadRequestException);
    expect(db.pix[0]).toMatchObject({
      status: PixPaymentStatus.FAILED,
      orderId: null,
    });
    expect(vdc.createPayment).not.toHaveBeenCalled();
  });

  it('parcela com resultado incerto segue e consulta', async () => {
    const { vdc, service } = setup();
    vdc.createPayment.mockRejectedValueOnce(new VdcError('timeout', null));
    const view = await service.create('u1');
    expect(view.qrCopyPaste).toBe(QR);
  });
});

describe('PixPaymentsService.get', () => {
  it('só o dono vê; QR some depois de pago', async () => {
    const { db, service } = setup();
    const { id } = await service.create('u1');
    await expect(service.get('u2', id)).rejects.toThrow(NotFoundException);

    db.pix[0].status = PixPaymentStatus.CONFIRMED;
    const view = await service.get('u1', id);
    expect(view.qrCopyPaste).toBeNull();
    expect(view.qrImage).toBeNull();
  });
});

describe('webhook', () => {
  const raw = Buffer.from('{"external_id":"pix_1"}');
  const sig = createHmac('sha256', SECRET).update(raw).digest('hex');

  it('confere o HMAC do corpo cru', () => {
    const { service } = setup();
    expect(service.isWebhookAuthorized(raw, sig)).toBe(true);
    expect(service.isWebhookAuthorized(raw, `${sig}0`)).toBe(false);
    expect(service.isWebhookAuthorized(Buffer.from('{}'), sig)).toBe(false);
    expect(service.isWebhookAuthorized(undefined, sig)).toBe(false);
  });

  it('aceita o HMAC de timestamp.corpo (X-Webhook-Timestamp)', () => {
    const { service } = setup();
    const ts = '1761072592';
    const tsSig = createHmac('sha256', SECRET)
      .update(`${ts}.${raw.toString()}`)
      .digest('hex');
    expect(service.isWebhookAuthorized(raw, tsSig, ts)).toBe(true);
    expect(service.isWebhookAuthorized(raw, tsSig)).toBe(false);
  });

  it('sem secret configurado (ou curto demais) recusa tudo', () => {
    expect(setup({}).service.isWebhookAuthorized(raw, sig)).toBe(false);
    const short = createHmac('sha256', 'curto').update(raw).digest('hex');
    expect(
      setup({ VDC_WEBHOOK_SECRET: 'curto' }).service.isWebhookAuthorized(
        raw,
        short,
      ),
    ).toBe(false);
  });

  it('credita pelo status OFICIAL, não pelo corpo do webhook', async () => {
    const { db, intents, service, events } = setup();
    await service.create('u1');

    // Corpo diz recebido, a API ainda diz pendente → nada acontece.
    await service.handleWebhook({ external_id: 'pix_1', status: 'RECEIVED' });
    expect(db.pix[0].status).toBe(PixPaymentStatus.PENDING);
    expect(events.emit).not.toHaveBeenCalled();

    intents.pix_1 = { status: 'RECEIVED' };
    await service.handleWebhook({ data: { id: 'ORD_pix_1' } });
    expect(db.pix[0].status).toBe(PixPaymentStatus.CONFIRMED);
    expect(db.subs[0]).toMatchObject({
      plan: Plan.PRO,
      provider: BillingProvider.PIX,
      status: SubscriptionStatus.ACTIVE,
      cancelAtPeriodEnd: true,
    });
  });

  it('crédito dispara plano, livro-caixa (USD) e afiliado uma vez só', async () => {
    const { intents, service, events, ledger, affiliates } = setup();
    await service.create('u1');
    intents.pix_1 = { status: 'RECEIVED' };

    await Promise.all([
      service.handleWebhook({ external_id: 'pix_1' }),
      service.handleWebhook({ external_id: 'pix_1' }),
    ]);

    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(PLAN_CHANGED_EVENT, {
      userId: 'u1',
    });
    expect(ledger.recordPixPayment).toHaveBeenCalledTimes(1);
    expect(ledger.recordPixPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'ORD_pix_1',
        amountUsdCents: 10_000,
      }),
    );
    expect(affiliates.accrueForInvoice).toHaveBeenCalledTimes(1);
    expect(affiliates.accrueForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        providerInvoiceId: 'pix:ORD_pix_1',
        paidAmountCents: 10_000,
        currency: 'usd',
      }),
    );
  });

  it('cobrança aberta a US$ 50 antes da troca de preço: credita pelo valor GRAVADO nela', async () => {
    const { db, intents, service, ledger, affiliates } = setup();
    await service.create('u1');
    Object.assign(db.pix[0], { amountUsdCents: 5_000, amountBrlCents: 29_568 });
    intents.pix_1 = { status: 'RECEIVED', amount_brl: '295.68' };

    await service.handleWebhook({ external_id: 'pix_1' });

    expect(db.pix[0].status).toBe(PixPaymentStatus.CONFIRMED);
    expect(ledger.recordPixPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountUsdCents: 5_000 }),
    );
    expect(affiliates.accrueForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ paidAmountCents: 5_000 }),
    );
  });

  it('empilha sobre os dias que faltam', async () => {
    const { db, intents, service } = setup();
    const end = new Date(Date.now() + 10 * DAY);
    db.subs.push({
      userId: 'u1',
      plan: Plan.PRO,
      status: SubscriptionStatus.ACTIVE,
      provider: BillingProvider.CRYPTO,
      currentPeriodEnd: end,
      cancelAtPeriodEnd: true,
    });
    await service.create('u1');
    intents.pix_1 = { status: 'RECEIVED' };
    await service.handleWebhook({ external_id: 'pix_1' });
    expect(db.subs[0].currentPeriodEnd).toEqual(
      new Date(end.getTime() + 30 * DAY),
    );
  });

  it('valor diferente do QR não credita (fica para revisão)', async () => {
    const { db, intents, service } = setup();
    await service.create('u1');
    intents.pix_1 = { status: 'RECEIVED', amount_brl: '1.00' };
    await service.handleWebhook({ external_id: 'pix_1' });
    expect(db.pix[0].status).toBe(PixPaymentStatus.PENDING);
    expect(db.subs).toHaveLength(0);
  });

  it('cobrança desconhecida é ignorada', async () => {
    const { vdc, service } = setup();
    await service.handleWebhook({ external_id: 'outro' });
    await service.handleWebhook({ event: 'OTC_TRANSFER_COMPLETED' });
    expect(vdc.payment).not.toHaveBeenCalled();
  });

  it('QR vencido aqui e pago depois ainda credita, com o hash do USDT', async () => {
    const { db, intents, orders, service } = setup();
    await service.create('u1');
    db.pix[0].status = PixPaymentStatus.EXPIRED;
    intents.pix_1 = { status: 'RECEIVED' };
    orders.ORD_pix_1 = { status: 'DONE', hash: 'solTx' };
    await service.handleWebhook({ external_id: 'pix_1' });
    expect(db.pix[0]).toMatchObject({
      status: PixPaymentStatus.CONFIRMED,
      blockchainTxId: 'solTx',
    });
  });
});

describe('estorno (não documentado pela Vai de Cripto)', () => {
  it('REFUNDED tira os 30 dias, marca o livro-caixa e desfaz a comissão', async () => {
    const { db, intents, service, ledger, affiliates, events } = setup();
    await service.create('u1');
    intents.pix_1 = { status: 'RECEIVED' };
    await service.handleWebhook({ external_id: 'pix_1' });
    db.subs[0].currentPeriodEnd = new Date(Date.now() + 50 * DAY);
    events.emit.mockClear();

    intents.pix_1 = { status: 'REFUNDED' };
    await service.handleWebhook({ external_id: 'pix_1' });

    expect(db.pix[0]).toMatchObject({
      status: PixPaymentStatus.REFUNDED,
      refundReason: 'REFUNDED',
    });
    const left = (db.subs[0].currentPeriodEnd as Date).getTime() - Date.now();
    expect(Math.round(left / DAY)).toBe(20);
    expect(ledger.markPixRefunded).toHaveBeenCalledWith('ORD_pix_1');
    expect(affiliates.reverseForInvoice).toHaveBeenCalledWith('pix:ORD_pix_1');
    expect(events.emit).toHaveBeenCalledWith(PLAN_CHANGED_EVENT, {
      userId: 'u1',
    });
  });
});

describe('varredura', () => {
  it('credita, falha, vence o que nunca resolveu e marca órfãs', async () => {
    const { db, intents, vdc, service } = setup();
    await service.create('u1'); // pix_1 → recebido
    await service.create('u2'); // pix_2 → FAILED sem tentativas sobrando
    await service.create('u3'); // pix_3 → antiga demais
    db.pix[2].createdAt = new Date(Date.now() - 3 * DAY);
    db.pix.push({
      ...db.pix[0],
      id: 'pix_orfa',
      orderId: null,
      status: PixPaymentStatus.PENDING,
      createdAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    db.pix.forEach((p) => (p.checkedAt = null));

    intents.pix_1 = { status: 'RECEIVED' };
    intents.pix_2 = { status: 'FAILED', create_attempts: 3 };
    vdc.payment.mockClear();
    await service.sweep();

    expect(db.pix.map((p) => p.status)).toEqual([
      PixPaymentStatus.CONFIRMED,
      PixPaymentStatus.FAILED,
      PixPaymentStatus.EXPIRED,
      PixPaymentStatus.FAILED,
    ]);
    const asked = vdc.payment.mock.calls.map((c) => c[1]);
    expect(asked).not.toContain('pix_3');
    expect(asked).not.toContain('pix_orfa');
  });

  it('pago sem hash: a varredura anexa a transferência do USDT', async () => {
    const { db, intents, orders, service, ledger } = setup();
    await service.create('u1');
    intents.pix_1 = { status: 'RECEIVED' };
    await service.handleWebhook({ external_id: 'pix_1' });
    expect(db.pix[0].blockchainTxId).toBeNull();
    ledger.recordPixPayment.mockClear();

    orders.ORD_pix_1 = { status: 'DONE', hash: 'solTx' };
    db.pix[0].checkedAt = new Date(Date.now() - 20 * 60 * 1000);
    await service.sweep();

    expect(db.pix[0].blockchainTxId).toBe('solTx');
    expect(ledger.recordPixPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'ORD_pix_1',
        blockchainTxId: 'solTx',
      }),
    );
  });

  it('uma consulta com erro não trava as outras', async () => {
    const { db, intents, vdc, service } = setup();
    await service.create('u1');
    await service.create('u2');
    db.pix.forEach((p) => (p.checkedAt = null));
    intents.pix_2 = { status: 'RECEIVED' };
    vdc.payment.mockRejectedValueOnce(new VdcError('down', 503));
    await service.sweep();
    expect(db.pix.map((p) => p.status)).toEqual([
      PixPaymentStatus.PENDING,
      PixPaymentStatus.CONFIRMED,
    ]);
  });

  it('desligada sem credenciais', async () => {
    const { vdc, service } = setup();
    vdc.configured = false;
    await service.sweep();
    expect(vdc.payment).not.toHaveBeenCalled();
  });
});

describe('options (preço do botão)', () => {
  const never = () => new Promise<never>(() => undefined);

  it('cotação lenta: responde sem valor em vez de segurar a página', async () => {
    const { vdc, service } = setup();
    vdc.quote.mockImplementation(never);
    const opts = await service.options();
    expect(opts).toMatchObject({ enabled: true, quoteBrlCents: null });
    expect(vdc.quote).toHaveBeenCalledTimes(1);
  });

  it('preço recente sai na hora, sem cotar', async () => {
    const { vdc, service } = setup();
    (service as any).price = { micros: 5_913_600, at: Date.now() };
    expect((await service.options()).quoteBrlCents).toBe(BRL);
    expect(vdc.quote).not.toHaveBeenCalled();
  });

  it('preço velho sai na hora e é renovado em segundo plano', async () => {
    const { vdc, service } = setup();
    vdc.quote.mockImplementation(never);
    (service as any).price = {
      micros: 5_913_600,
      at: Date.now() - 10 * 60_000,
    };
    expect((await service.options()).quoteBrlCents).toBe(BRL);
    expect(vdc.quote).toHaveBeenCalledTimes(1);
  });

  it('visitas simultâneas com cache frio geram UMA cotação', async () => {
    const { vdc, service } = setup();
    vdc.quote.mockImplementation(never);
    await Promise.all([
      service.options(),
      service.options(),
      service.options(),
    ]);
    expect(vdc.quote).toHaveBeenCalledTimes(1);
  });
});
