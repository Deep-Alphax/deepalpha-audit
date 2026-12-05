import { Chain, PaymentStatus } from '@prisma/client';
import {
  cryptoProviderRef,
  decodeCursor,
  encodeCursor,
  explorerUrl,
  mergeInvoiceStatus,
  statusAfterRefund,
} from './ledger-rules';

describe('statusAfterRefund', () => {
  it('total → REFUNDED; parcial → PARTIALLY_REFUNDED; zero → PAID', () => {
    expect(statusAfterRefund(5000, 5000)).toBe(PaymentStatus.REFUNDED);
    expect(statusAfterRefund(5000, 6000)).toBe(PaymentStatus.REFUNDED);
    expect(statusAfterRefund(5000, 1000)).toBe(
      PaymentStatus.PARTIALLY_REFUNDED,
    );
    expect(statusAfterRefund(5000, 0)).toBe(PaymentStatus.PAID);
  });
});

describe('mergeInvoiceStatus (eventos fora de ordem e reentregues)', () => {
  it('primeiro evento define o status', () => {
    expect(mergeInvoiceStatus(null, 'PAID')).toBe(PaymentStatus.PAID);
    expect(mergeInvoiceStatus(null, 'FAILED')).toBe(PaymentStatus.FAILED);
  });

  it('falha ATRASADA nunca rebaixa uma fatura já paga', () => {
    expect(mergeInvoiceStatus(PaymentStatus.PAID, 'FAILED')).toBe(
      PaymentStatus.PAID,
    );
  });

  it('nova tentativa que deu certo: FAILED → PAID', () => {
    expect(mergeInvoiceStatus(PaymentStatus.FAILED, 'PAID')).toBe(
      PaymentStatus.PAID,
    );
  });

  it('reembolso registrado não é apagado por evento de pagamento reentregue', () => {
    expect(mergeInvoiceStatus(PaymentStatus.REFUNDED, 'PAID')).toBe(
      PaymentStatus.REFUNDED,
    );
    expect(mergeInvoiceStatus(PaymentStatus.PARTIALLY_REFUNDED, 'PAID')).toBe(
      PaymentStatus.PARTIALLY_REFUNDED,
    );
    expect(mergeInvoiceStatus(PaymentStatus.REFUNDED, 'FAILED')).toBe(
      PaymentStatus.REFUNDED,
    );
  });
});

describe('explorerUrl / cryptoProviderRef', () => {
  it('link do explorer de cada rede', () => {
    expect(explorerUrl(Chain.SOLANA, 'sig1')).toBe(
      'https://solscan.io/tx/sig1',
    );
    expect(explorerUrl(Chain.BASE, '0xabc')).toBe(
      'https://basescan.org/tx/0xabc',
    );
    expect(explorerUrl(Chain.BSC, '0xabc')).toBe(
      'https://bscscan.com/tx/0xabc',
    );
    expect(explorerUrl(Chain.ETHEREUM, '0xabc')).toBe(
      'https://etherscan.io/tx/0xabc',
    );
  });

  it('hash com caractere estranho é escapado (nada de URL injetada)', () => {
    expect(explorerUrl(Chain.BASE, 'x?y=1#z')).toBe(
      'https://basescan.org/tx/x%3Fy%3D1%23z',
    );
  });

  it('chave do pagamento cripto: "<CHAIN>:<tx>"', () => {
    expect(cryptoProviderRef(Chain.POLYGON, '0xabc')).toBe('POLYGON:0xabc');
  });
});

describe('cursor', () => {
  it('ida e volta', () => {
    const d = new Date('2026-09-22T12:00:00.123Z');
    expect(decodeCursor(encodeCursor(d, 'cabc123'))).toEqual({
      paidAt: d,
      id: 'cabc123',
    });
  });

  it('inválido → null', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor('lixo')).toBeNull();
    expect(decodeCursor('nao-e-data|x')).toBeNull();
  });
});
