import { createHmac } from 'node:crypto';
import {
  BillingProvider,
  PixPaymentStatus,
  Plan,
  SubscriptionStatus,
} from '@prisma/client';
import {
  amountMatches,
  formatRateMicros,
  nextQuoteAmount,
  parseBrlCents,
  parseRateMicros,
  PIX_PRICE_USD_CENTS,
  pixAction,
  pixRefusal,
  pixTransition,
  revokedPeriodEnd,
  matchSignature,
  usdToBrlCents,
  webhookRefs,
} from './pix-rules';

const NOW = new Date('2026-10-21T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

describe('cotação', () => {
  it('lê a cotação em milionésimos sem float', () => {
    expect(parseRateMicros('5.9136')).toBe(5_913_600);
    expect(parseRateMicros('5.91365')).toBe(5_913_650);
    expect(parseRateMicros('5.9136005')).toBe(5_913_601); // 7ª casa arredonda
    expect(parseRateMicros((5.9136).toFixed(8))).toBe(5_913_600);
    expect(formatRateMicros(5_913_600)).toBe('5.913600');
  });

  it('recusa cotação fora da faixa ou malformada', () => {
    expect(() => parseRateMicros('0.17')).toThrow('out of range'); // invertida
    expect(() => parseRateMicros('59.13')).toThrow('out of range');
    expect(() => parseRateMicros('5,91')).toThrow('Invalid');
    expect(() => parseRateMicros('-5.9')).toThrow('Invalid');
  });

  it('converte US$ 100 arredondando para CIMA', () => {
    expect(PIX_PRICE_USD_CENTS).toBe(10_000);
    expect(usdToBrlCents(10_000, 5_913_600)).toBe(59_136);
    expect(usdToBrlCents(10_000, 5_400_000)).toBe(54_000); // exato, não sobe
    expect(usdToBrlCents(10_000, 5_400_001)).toBe(54_001);
  });

  it('nunca fica abaixo do mínimo da Vai de Cripto (US$ 100 ≈ R$ 504,96)', () => {
    // 422 MIN_LIMIT: "Valor mínimo de compra é US$ 10000.00 (~R$ 50495.73)",
    // em centavos. Na cotação deles (5,049573), o preço cobre o mínimo.
    expect(PIX_PRICE_USD_CENTS).toBeGreaterThanOrEqual(10_000);
    expect(
      usdToBrlCents(PIX_PRICE_USD_CENTS, 5_049_573),
    ).toBeGreaterThanOrEqual(50_496);
  });
});

describe('nextQuoteAmount', () => {
  it('aceita quando o valor cotado rende US$ 100 com folga pequena', () => {
    expect(nextQuoteAmount(59_136, 5_913_600)).toBeNull(); // exato
    expect(nextQuoteAmount(59_168, 5_913_600)).toBeNull(); // 32 centavos a mais
  });

  it('cota de novo se renderia menos de US$ 100', () => {
    expect(nextQuoteAmount(59_135, 5_913_600)).toBe(59_136);
  });

  it('cota de novo se cobraria demais do usuário', () => {
    expect(nextQuoteAmount(60_000, 5_913_600)).toBe(59_136);
  });
});

describe('parseBrlCents / amountMatches', () => {
  it('lê os formatos que a API devolve', () => {
    expect(parseBrlCents('5000.00000000')).toBe(500_000);
    expect(parseBrlCents('295.68')).toBe(29_568);
    expect(parseBrlCents(295.68)).toBe(29_568);
    expect(parseBrlCents(5000)).toBe(500_000);
    expect(parseBrlCents('295.675')).toBe(29_568);
    expect(parseBrlCents('abc')).toBeNull();
    expect(parseBrlCents(null)).toBeNull();
  });

  it('confere quando informado e não reprova quando ausente', () => {
    expect(amountMatches(29_568, '295.68')).toBe(true);
    expect(amountMatches(29_568, 295.68)).toBe(true);
    expect(amountMatches(29_568, '295.00')).toBe(false);
    expect(amountMatches(29_568, 'lixo')).toBe(false);
    expect(amountMatches(29_568, undefined)).toBe(true);
    expect(amountMatches(29_568, null)).toBe(true);
  });
});

describe('pixAction', () => {
  it.each([
    ['RECEIVED', null, 'CREDIT'],
    ['received', null, 'CREDIT'],
    ['PENDING', 'DONE', 'CREDIT'], // ordem concluída credita mesmo com parcela atrasada
    ['CREATING', null, 'WAIT'],
    ['PENDING', 'PENDING', 'WAIT'],
    ['EXPIRED', null, 'EXPIRE'],
    ['CANCELED', null, 'EXPIRE'],
    ['FAILED', null, 'FAIL'],
    ['REFUNDED', null, 'REFUND'],
    ['RECEIVED', 'REFUNDED', 'REFUND'],
    ['STATUS_NOVO', null, 'WAIT'],
    [null, null, 'WAIT'],
  ])('%s / %s → %s', (intent, order, action) => {
    expect(pixAction(intent, order)).toBe(action);
  });
});

describe('pixTransition', () => {
  const { PENDING, CONFIRMED, EXPIRED, FAILED, REFUNDED } = PixPaymentStatus;

  it('credita de PENDING, EXPIRED e FAILED (dinheiro recebido nunca fica sem acesso)', () => {
    expect(pixTransition(PENDING, 'CREDIT')).toBe('credit');
    expect(pixTransition(EXPIRED, 'CREDIT')).toBe('credit');
    expect(pixTransition(FAILED, 'CREDIT')).toBe('credit');
  });

  it('pago não volta para trás; só sai por estorno', () => {
    expect(pixTransition(CONFIRMED, 'CREDIT')).toBe('none');
    expect(pixTransition(CONFIRMED, 'WAIT')).toBe('none');
    expect(pixTransition(CONFIRMED, 'EXPIRE')).toBe('none');
    expect(pixTransition(CONFIRMED, 'FAIL')).toBe('none');
    expect(pixTransition(CONFIRMED, 'REFUND')).toBe('revoke');
  });

  it('estorno de algo nunca creditado só marca', () => {
    expect(pixTransition(PENDING, 'REFUND')).toBe('mark_refunded');
    expect(pixTransition(EXPIRED, 'REFUND')).toBe('mark_refunded');
  });

  it('REFUNDED é terminal', () => {
    for (const a of ['CREDIT', 'REFUND', 'EXPIRE', 'FAIL', 'WAIT'] as const) {
      expect(pixTransition(REFUNDED, a)).toBe('none');
    }
  });

  it('vence/falha só a partir de PENDING', () => {
    expect(pixTransition(PENDING, 'EXPIRE')).toBe('expire');
    expect(pixTransition(PENDING, 'FAIL')).toBe('fail');
    expect(pixTransition(EXPIRED, 'FAIL')).toBe('none');
    expect(pixTransition(PENDING, 'WAIT')).toBe('none');
  });
});

describe('pixRefusal', () => {
  it('timeout, credencial nossa, 429 e 5xx são indisponibilidade', () => {
    for (const s of [null, 401, 403, 429, 500, 502, 503, 504]) {
      expect(pixRefusal({ httpStatus: s }).transient).toBe(true);
    }
  });

  it('4xx de negócio é recusa (400) e sugere outro meio', () => {
    const r = pixRefusal({ httpStatus: 422 });
    expect(r.transient).toBe(false);
    expect(r.message).toMatch(/card or USDC/);
  });
});

describe('matchSignature', () => {
  const secret = 's'.repeat(32);
  const body = Buffer.from(
    '{"event":"OTC_TRANSFER_COMPLETED","external_id":"x"}',
  );
  const ts = '1761072592';
  const hmac = (payload: string | Buffer) =>
    createHmac('sha256', secret).update(payload).digest();
  const mac = hmac(body);

  it('só o corpo: hex (maiúsculo ou com prefixo) e base64', () => {
    expect(matchSignature(body, mac.toString('hex'), secret)).toBe('corpo/hex');
    expect(
      matchSignature(body, mac.toString('hex').toUpperCase(), secret),
    ).toBe('corpo/hex');
    expect(matchSignature(body, `sha256=${mac.toString('hex')}`, secret)).toBe(
      'corpo/hex',
    );
    expect(matchSignature(body, mac.toString('base64'), secret)).toBe(
      'corpo/base64',
    );
  });

  it('timestamp + corpo, com o timestamp do header', () => {
    const dot = hmac(`${ts}.${body}`).toString('hex');
    const plain = hmac(`${ts}${body}`).toString('base64');
    expect(matchSignature(body, dot, secret, ts)).toBe('ts.corpo/hex');
    expect(matchSignature(body, plain, secret, ts)).toBe('ts+corpo/base64');
    // Sem o timestamp, a mesma assinatura não confere.
    expect(matchSignature(body, dot, secret)).toBeNull();
  });

  it('formato t=…,v1=…', () => {
    const v1 = hmac(`${ts}.${body}`).toString('hex');
    expect(matchSignature(body, `t=${ts},v1=${v1}`, secret)).toBe(
      'ts.corpo/hex',
    );
  });

  it('recusa corpo alterado, secret errado, timestamp trocado e header ausente', () => {
    const sig = mac.toString('hex');
    expect(matchSignature(Buffer.from(`${body} `), sig, secret)).toBeNull();
    expect(matchSignature(body, sig, 'o'.repeat(32))).toBeNull();
    const dot = hmac(`${ts}.${body}`).toString('hex');
    expect(matchSignature(body, dot, secret, '1761072593')).toBeNull();
    expect(matchSignature(body, undefined, secret)).toBeNull();
    expect(matchSignature(body, '', secret)).toBeNull();
  });
});

describe('webhookRefs', () => {
  it('acha external_id e ordem no topo ou aninhados', () => {
    expect(
      webhookRefs({ event: 'X', data: { external_id: 'pix_1', id: 'ORD1' } }),
    ).toEqual({ externalIds: ['pix_1'], orderIds: ['ORD1'] });
    expect(webhookRefs({ order_id: 'ORD2', payment_id: 'pix_2' })).toEqual({
      externalIds: ['pix_2'],
      orderIds: ['ORD2'],
    });
  });

  it('ignora lixo e corpo vazio', () => {
    expect(webhookRefs(null)).toEqual({ externalIds: [], orderIds: [] });
    expect(
      webhookRefs({ id: 42, external_id: 'x'.repeat(101), data: 'str' }),
    ).toEqual({ externalIds: [], orderIds: [] });
  });
});

describe('revokedPeriodEnd', () => {
  const sub = (
    over: Partial<Parameters<typeof revokedPeriodEnd>[0] & object> = {},
  ) => ({
    plan: Plan.PRO,
    status: SubscriptionStatus.ACTIVE,
    currentPeriodEnd: new Date(NOW.getTime() + 50 * DAY),
    cancelAtPeriodEnd: true,
    provider: BillingProvider.PIX,
    ...over,
  });

  it('tira os dias do pagamento estornado', () => {
    expect(revokedPeriodEnd(sub(), 30, NOW)).toEqual(
      new Date(NOW.getTime() + 20 * DAY),
    );
  });

  it('vale também com o período empilhado por USDC', () => {
    expect(
      revokedPeriodEnd(sub({ provider: BillingProvider.CRYPTO }), 30, NOW),
    ).toEqual(new Date(NOW.getTime() + 20 * DAY));
  });

  it('se o que sobra já passou, acaba agora', () => {
    const s = sub({ currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY) });
    expect(revokedPeriodEnd(s, 30, NOW)).toEqual(NOW);
  });

  it('não mexe em assinatura de cartão nem na ausência dela', () => {
    expect(
      revokedPeriodEnd(sub({ provider: BillingProvider.STRIPE }), 30, NOW),
    ).toBeNull();
    expect(revokedPeriodEnd(null, 30, NOW)).toBeNull();
  });
});
