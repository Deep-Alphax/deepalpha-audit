import {
  BillingProvider,
  Chain,
  Plan,
  SubscriptionStatus,
} from '@prisma/client';
import bs58 from 'bs58';
import { hashMessage, Wallet } from 'ethers';
import {
  addressTopic,
  blocksFor,
  cryptoBlockReason,
  decodeUsdcTransfer,
  EIP1271_MAGIC,
  EVM,
  type EvmChain,
  type EvmLog,
  evmMissingReceiptPlan,
  type EvmReceipt,
  evmReceiptPayment,
  isEip1271Magic,
  isEoaSignature,
  isPrepaidProvider,
  matchReplacementTransfer,
  NEVER_SEEN_DROP_MS,
  nextCryptoPeriodEnd,
  normalizePayerAddress,
  normalizeSignature,
  normalizeTxHash,
  ownershipMessage,
  PRO_PRICE_UNITS,
  REPLACEMENT_LOOKBACK_MS,
  REPLACEMENT_MAX_CHUNKS,
  replacementScanRange,
  SEEN_THEN_GONE_DROP_MS,
  solanaPayment,
  solanaSubmittedPayment,
  type SolanaTx,
  stripeEventShadowedByCrypto,
  type SubscriptionSnapshot,
  toTokenUnits,
  TRANSFER_TOPIC,
  unitsToCents,
  unitsToDecimal,
  USDC,
} from './crypto-rules';

const NOW = new Date('2026-09-22T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function sub(over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    plan: Plan.PRO,
    status: SubscriptionStatus.ACTIVE,
    currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY),
    cancelAtPeriodEnd: false,
    provider: BillingProvider.STRIPE,
    ...over,
  };
}

describe('unitsToDecimal / unitsToCents', () => {
  it('formata sem float e sem zeros à direita', () => {
    expect(unitsToDecimal(BigInt(50_000_000))).toBe('50');
    expect(unitsToDecimal(BigInt(50_012_345))).toBe('50.012345');
    expect(unitsToDecimal(BigInt(50_000_001))).toBe('50.000001');
    expect(unitsToDecimal(BigInt(500_000))).toBe('0.5');
  });

  it('centavos truncam frações de centavo', () => {
    expect(unitsToCents(BigInt(50_000_000))).toBe(5000);
    expect(unitsToCents(BigInt(50_099_999))).toBe(5009);
  });
});

describe('cryptoBlockReason', () => {
  it('sem assinatura: libera', () => {
    expect(cryptoBlockReason(null, NOW)).toBeNull();
  });

  it('cartão ativo renovando: bloqueia', () => {
    expect(cryptoBlockReason(sub(), NOW)).toBe('CARD_SUBSCRIPTION_ACTIVE');
  });

  it('cartão já cancelado (acaba no fim do período): libera', () => {
    expect(cryptoBlockReason(sub({ cancelAtPeriodEnd: true }), NOW)).toBeNull();
  });

  it('cartão vencido ou PAST_DUE: libera', () => {
    expect(
      cryptoBlockReason(
        sub({ currentPeriodEnd: new Date(NOW.getTime() - DAY) }),
        NOW,
      ),
    ).toBeNull();
    expect(
      cryptoBlockReason(sub({ status: SubscriptionStatus.PAST_DUE }), NOW),
    ).toBeNull();
  });

  it('pré-pago cripto vigente: libera (renovação antecipada)', () => {
    expect(
      cryptoBlockReason(sub({ provider: BillingProvider.CRYPTO }), NOW),
    ).toBeNull();
  });
});

describe('nextCryptoPeriodEnd', () => {
  it('sem acesso: 30 dias a partir de agora', () => {
    expect(nextCryptoPeriodEnd(null, 30, NOW)).toEqual(
      new Date(NOW.getTime() + 30 * DAY),
    );
  });

  it('renovação antecipada empilha a partir do fim atual', () => {
    const current = sub({ provider: BillingProvider.CRYPTO });
    expect(nextCryptoPeriodEnd(current, 30, NOW)).toEqual(
      new Date(NOW.getTime() + 40 * DAY),
    );
  });

  it('cartão cancelado: os dias entram depois do fim do cartão', () => {
    expect(
      nextCryptoPeriodEnd(sub({ cancelAtPeriodEnd: true }), 30, NOW),
    ).toEqual(new Date(NOW.getTime() + 40 * DAY));
  });

  it('período vencido não empilha (não devolve dias perdidos)', () => {
    const expired = sub({
      currentPeriodEnd: new Date(NOW.getTime() - 5 * DAY),
    });
    expect(nextCryptoPeriodEnd(expired, 30, NOW)).toEqual(
      new Date(NOW.getTime() + 30 * DAY),
    );
  });

  it('status que não concede não empilha, mesmo com data futura', () => {
    const pastDue = sub({ status: SubscriptionStatus.PAST_DUE });
    expect(nextCryptoPeriodEnd(pastDue, 30, NOW)).toEqual(
      new Date(NOW.getTime() + 30 * DAY),
    );
  });
});

describe('stripeEventShadowedByCrypto', () => {
  const crypto = sub({ provider: BillingProvider.CRYPTO });

  it('cancelamento do cartão antigo não derruba o pré-pago vigente', () => {
    expect(
      stripeEventShadowedByCrypto(crypto, SubscriptionStatus.CANCELED, NOW),
    ).toBe(true);
    expect(
      stripeEventShadowedByCrypto(crypto, SubscriptionStatus.PAST_DUE, NOW),
    ).toBe(true);
  });

  it('nova assinatura de cartão (concede) passa', () => {
    expect(
      stripeEventShadowedByCrypto(crypto, SubscriptionStatus.ACTIVE, NOW),
    ).toBe(false);
  });

  it('cupom vigente: checkout que falha não apaga os dias grátis; assinar passa', () => {
    const coupon = sub({ provider: BillingProvider.COUPON, cancelAtPeriodEnd: true });
    expect(
      stripeEventShadowedByCrypto(coupon, SubscriptionStatus.INCOMPLETE, NOW),
    ).toBe(true);
    expect(
      stripeEventShadowedByCrypto(coupon, SubscriptionStatus.CANCELED, NOW),
    ).toBe(true);
    expect(
      stripeEventShadowedByCrypto(coupon, SubscriptionStatus.ACTIVE, NOW),
    ).toBe(false);
  });

  it('cupom não bloqueia abrir checkout nem pagar em cripto/Pix', () => {
    const coupon = sub({ provider: BillingProvider.COUPON, cancelAtPeriodEnd: true });
    expect(isPrepaidProvider(BillingProvider.COUPON)).toBe(false);
    expect(cryptoBlockReason(coupon, NOW)).toBeNull();
    // Os dias pagos entram DEPOIS do fim do cupom.
    expect(nextCryptoPeriodEnd(coupon, 30, NOW)).toEqual(
      new Date(coupon.currentPeriodEnd!.getTime() + 30 * DAY),
    );
  });

  it('pré-pago vencido não protege nada', () => {
    const expired = sub({
      provider: BillingProvider.CRYPTO,
      currentPeriodEnd: new Date(NOW.getTime() - DAY),
    });
    expect(
      stripeEventShadowedByCrypto(expired, SubscriptionStatus.CANCELED, NOW),
    ).toBe(false);
  });

  it('assinatura do Stripe segue o fluxo normal', () => {
    expect(
      stripeEventShadowedByCrypto(sub(), SubscriptionStatus.CANCELED, NOW),
    ).toBe(false);
    expect(
      stripeEventShadowedByCrypto(null, SubscriptionStatus.CANCELED, NOW),
    ).toBe(false);
  });
});

describe('Solana', () => {
  const RECEIVER = 'Rcv1111111111111111111111111111111111111111';
  const PAYER = 'Pay1111111111111111111111111111111111111111';
  const REF = 'Ref1111111111111111111111111111111111111111';
  const MINT = USDC[Chain.SOLANA];
  const CREATED_SEC = 1_800_000_000;

  function tx(
    over: {
      err?: unknown;
      keys?: string[];
      pre?: string;
      post?: string;
      mint?: string;
      owner?: string;
      loaded?: string[];
      blockTime?: number | null;
    } = {},
  ): SolanaTx & { blockTime?: number | null } {
    const bal = (amount: string) => [
      {
        accountIndex: 2,
        mint: over.mint ?? MINT,
        owner: over.owner ?? RECEIVER,
        uiTokenAmount: { amount },
      },
    ];
    return {
      blockTime:
        over.blockTime === undefined ? CREATED_SEC + 30 : over.blockTime,
      transaction: {
        message: { accountKeys: over.keys ?? [PAYER, 'ata', 'ata2', REF] },
      },
      meta: {
        err: over.err ?? null,
        loadedAddresses: { writable: [], readonly: over.loaded ?? [] },
        preTokenBalances: bal(over.pre ?? '1000000'),
        postTokenBalances: bal(over.post ?? '101000000'),
      },
    };
  }
  const expected = {
    reference: REF,
    receiver: RECEIVER,
    units: PRO_PRICE_UNITS,
    payer: PAYER,
    notBeforeSec: CREATED_SEC - 60,
  };

  describe('solanaPayment (efeito na nossa carteira)', () => {
    it('devolve o pagador e quanto entrou', () => {
      expect(solanaPayment(tx(), expected)).toEqual({
        payer: PAYER,
        received: BigInt(100_000_000),
      });
    });

    it('aceita a reference vinda de address lookup table', () => {
      expect(
        solanaPayment(
          tx({ keys: [PAYER, 'ata', 'ata2'], loaded: [REF] }),
          expected,
        ),
      ).not.toBeNull();
    });

    it('recusa: tx falhou, sem reference, mint falso, outra carteira recebeu, sem meta', () => {
      expect(
        solanaPayment(tx({ err: { InstructionError: [0, 'x'] } }), expected),
      ).toBeNull();
      expect(
        solanaPayment(tx({ keys: [PAYER, 'ata', 'ata2'] }), expected),
      ).toBeNull();
      expect(
        solanaPayment(
          tx({ mint: 'FakeUSDC111111111111111111111111111111111' }),
          expected,
        ),
      ).toBeNull();
      expect(solanaPayment(tx({ owner: PAYER }), expected)).toBeNull();
      expect(solanaPayment(null, expected)).toBeNull();
      expect(solanaPayment({ ...tx(), meta: null }, expected)).toBeNull();
    });
  });

  describe('solanaSubmittedPayment (assinatura informada pelo front)', () => {
    it('100 exatos, com a reference, da carteira conectada → PAID', () => {
      expect(solanaSubmittedPayment(tx(), expected)).toEqual({
        status: 'PAID',
        payer: PAYER,
      });
    });

    it.each([
      ['100.000001 (a mais)', '101000001'],
      ['99.999999 (a menos)', '100999999'],
      ['110 (bem a mais)', '111000000'],
      ['50 (preço antigo)', '51000000'],
    ])('valor %s → WRONG_AMOUNT, com detalhe para o suporte', (_l, post) => {
      const v = solanaSubmittedPayment(tx({ post }), expected);
      expect(v).toMatchObject({ status: 'INVALID', reason: 'WRONG_AMOUNT' });
      expect((v as { detail?: string }).detail).toMatch(/esperado 100/);
    });

    it('cobrança aberta a 50 (antes da troca de preço) é paga com 50: compara com o valor GRAVADO', () => {
      const old = { ...expected, units: BigInt(50_000_000) };
      expect(solanaSubmittedPayment(tx({ post: '51000000' }), old)).toEqual({
        status: 'PAID',
        payer: PAYER,
      });
      expect(solanaSubmittedPayment(tx(), old)).toMatchObject({
        status: 'INVALID',
        reason: 'WRONG_AMOUNT',
      });
    });

    it('sem a reference desta cobrança → NOT_THIS_PAYMENT', () => {
      expect(
        solanaSubmittedPayment(tx({ keys: [PAYER, 'ata', 'ata2'] }), expected),
      ).toMatchObject({ status: 'INVALID', reason: 'NOT_THIS_PAYMENT' });
    });

    it('pago por OUTRA carteira (fee payer diferente) → WRONG_SENDER', () => {
      expect(
        solanaSubmittedPayment(
          tx({ keys: ['Other1111', 'ata', 'ata2', REF] }),
          expected,
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'WRONG_SENDER' });
    });

    it('anterior à cobrança (ou sem blockTime) → TX_TOO_OLD', () => {
      expect(
        solanaSubmittedPayment(tx({ blockTime: CREATED_SEC - 61 }), expected),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_TOO_OLD' });
      expect(
        solanaSubmittedPayment(tx({ blockTime: null }), expected),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_TOO_OLD' });
    });

    it('falhou → TX_FAILED; sem meta → TX_NOT_FOUND', () => {
      expect(
        solanaSubmittedPayment(
          tx({ err: { InstructionError: [0, 'x'] } }),
          expected,
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_FAILED' });
      expect(
        solanaSubmittedPayment({ ...tx(), meta: null }, expected),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_NOT_FOUND' });
    });
  });
});

describe('normalizeTxHash', () => {
  it('EVM: 0x + 64 hex, guardado em minúsculo', () => {
    const h = '0x' + 'AB'.repeat(32);
    expect(normalizeTxHash(Chain.BASE, ` ${h} `)).toBe(h.toLowerCase());
  });

  it('EVM: recusa curto, sem 0x, não-hex, assinatura Solana', () => {
    expect(() => normalizeTxHash(Chain.BASE, '0x1234')).toThrow();
    expect(() => normalizeTxHash(Chain.BASE, 'ab'.repeat(32))).toThrow();
    expect(() => normalizeTxHash(Chain.BASE, '0x' + 'zz'.repeat(32))).toThrow();
    expect(() =>
      normalizeTxHash(Chain.BASE, bs58.encode(Buffer.alloc(64, 1))),
    ).toThrow();
  });

  it('Solana: base58 de 64 bytes, preservado', () => {
    const sig = bs58.encode(Buffer.alloc(64, 9));
    expect(normalizeTxHash(Chain.SOLANA, sig)).toBe(sig);
  });

  it('Solana: recusa 32 bytes, hash EVM e lixo', () => {
    expect(() =>
      normalizeTxHash(Chain.SOLANA, bs58.encode(Buffer.alloc(32, 9))),
    ).toThrow();
    expect(() =>
      normalizeTxHash(Chain.SOLANA, '0x' + 'ab'.repeat(32)),
    ).toThrow();
    expect(() => normalizeTxHash(Chain.SOLANA, 'nao-e-base58-0OIl')).toThrow();
  });
});

describe('prova de posse (EVM)', () => {
  const wallet = new Wallet('0x' + '11'.repeat(32));
  const other = new Wallet('0x' + '22'.repeat(32));
  const msg = ownershipMessage('pay_1', Chain.BASE);

  it('mensagem determinística, com a cobrança e a rede, sem a carteira', () => {
    expect(msg).toBe(
      'DeepAlpha — confirm USDC payment\nPayment: pay_1\nNetwork: BASE',
    );
    expect(ownershipMessage('pay_1', Chain.BASE)).toBe(msg);
    expect(ownershipMessage('pay_2', Chain.BASE)).not.toBe(msg);
    expect(ownershipMessage('pay_1', Chain.ARBITRUM)).not.toBe(msg);
  });

  it('EOA: assinatura do dono confere (endereço em qualquer caixa)', async () => {
    const sig = await wallet.signMessage(msg);
    expect(isEoaSignature(msg, sig, wallet.address)).toBe(true);
    expect(isEoaSignature(msg, sig, wallet.address.toLowerCase())).toBe(true);
  });

  it('assinatura de OUTRA carteira, de outra mensagem ou malformada não confere', async () => {
    expect(
      isEoaSignature(msg, await other.signMessage(msg), wallet.address),
    ).toBe(false);
    expect(
      isEoaSignature(
        msg,
        await wallet.signMessage(ownershipMessage('pay_2', Chain.BASE)),
        wallet.address,
      ),
    ).toBe(false);
    expect(isEoaSignature(msg, '0x1234', wallet.address)).toBe(false);
  });

  it('normalizeSignature: exige hex com 0x; aceita as longas do EIP-1271', () => {
    expect(() => normalizeSignature(undefined)).toThrow(/required/);
    expect(() => normalizeSignature('')).toThrow();
    expect(() => normalizeSignature('abcd')).toThrow();
    expect(() => normalizeSignature('0xabc')).toThrow(); // bytes incompletos
    expect(normalizeSignature('0x' + 'AB'.repeat(65))).toBe(
      '0x' + 'ab'.repeat(65),
    );
    expect(normalizeSignature('0x' + 'ab'.repeat(1500))).toHaveLength(3002);
    expect(() => normalizeSignature('0x' + 'ab'.repeat(2049))).toThrow();
  });

  it('EIP-1271: só o valor mágico vale', () => {
    expect(EIP1271_MAGIC).toBe('0x1626ba7e');
    expect(isEip1271Magic('0x1626ba7e' + '0'.repeat(56))).toBe(true);
    expect(isEip1271Magic('0x1626BA7E' + '0'.repeat(56))).toBe(true);
    expect(isEip1271Magic('0xffffffff' + '0'.repeat(56))).toBe(false);
    expect(isEip1271Magic('0x')).toBe(false);
    expect(isEip1271Magic(null)).toBe(false);
    // o hash enviado ao contrato é o EIP-191 da mesma mensagem
    expect(hashMessage(msg)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('EVM', () => {
  const RECEIVER = '0x1111111111111111111111111111111111111111';
  const PAYER = '0x2222222222222222222222222222222222222222';

  function log(
    chain: EvmChain,
    value: bigint,
    over: Partial<EvmLog> = {},
  ): EvmLog {
    return {
      address: EVM[chain].usdc.toLowerCase(),
      topics: [TRANSFER_TOPIC, addressTopic(PAYER), addressTopic(RECEIVER)],
      data: '0x' + value.toString(16).padStart(64, '0'),
      transactionHash: '0xABC',
      blockNumber: '0x64',
      ...over,
    };
  }

  it('decodifica o Transfer do USDC da rede', () => {
    expect(
      decodeUsdcTransfer(log(Chain.BASE, BigInt(50_012_345)), Chain.BASE),
    ).toEqual({
      chain: Chain.BASE,
      from: PAYER,
      to: RECEIVER,
      value: BigInt(50_012_345),
      txHash: '0xabc',
      blockNumber: BigInt(100),
    });
  });

  it('ignora o USDC de OUTRA rede (contrato não bate)', () => {
    expect(
      decodeUsdcTransfer(log(Chain.ARBITRUM, BigInt(1)), Chain.BASE),
    ).toBeNull();
  });

  it('ignora outro contrato, outro evento e log removido por reorg', () => {
    expect(
      decodeUsdcTransfer(
        log(Chain.BASE, BigInt(1), { address: '0x' + '3'.repeat(40) }),
        Chain.BASE,
      ),
    ).toBeNull();
    expect(
      decodeUsdcTransfer(
        log(Chain.BASE, BigInt(1), { topics: ['0xdead', 'a', 'b'] }),
        Chain.BASE,
      ),
    ).toBeNull();
    expect(
      decodeUsdcTransfer(
        log(Chain.BASE, BigInt(1), { removed: true }),
        Chain.BASE,
      ),
    ).toBeNull();
  });

  it('toTokenUnits: 6 casas nas nativas, 18 na BSC', () => {
    expect(toTokenUnits(BigInt(50_012_345), Chain.ARBITRUM)).toBe(
      BigInt(50_012_345),
    );
    expect(toTokenUnits(BigInt(50_012_345), Chain.BSC)).toBe(
      BigInt('50012345000000000000'),
    );
  });

  function receipt(logs: EvmLog[], over: Partial<EvmReceipt> = {}): EvmReceipt {
    return { status: '0x1', blockNumber: '0x64', logs, ...over };
  }
  const expected = (
    over: Partial<Parameters<typeof evmReceiptPayment>[1]> = {},
  ) => ({
    chain: Chain.BASE as EvmChain,
    receiver: RECEIVER,
    amountUnits: PRO_PRICE_UNITS,
    payer: PAYER,
    fromBlock: BigInt(90),
    ...over,
  });

  describe('evmReceiptPayment', () => {
    it('100 exatos do USDC da rede, da carteira provada, para a nossa → PAID', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)]),
          expected(),
        ),
      ).toEqual({ status: 'PAID', payer: PAYER });
    });

    it('BSC: 100 em 18 casas', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BSC, toTokenUnits(PRO_PRICE_UNITS, Chain.BSC))]),
          expected({ chain: Chain.BSC }),
        ),
      ).toMatchObject({ status: 'PAID' });
      // o valor cru de 6 casas na BSC seria 0,00000000005 USDC
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BSC, PRO_PRICE_UNITS)]),
          expected({ chain: Chain.BSC }),
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'WRONG_AMOUNT' });
    });

    it('revertida → TX_FAILED', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)], { status: '0x0' }),
          expected(),
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_FAILED' });
    });

    it('token de outro contrato (USDC falso) → NO_USDC_TRANSFER', () => {
      expect(
        evmReceiptPayment(
          receipt([
            log(Chain.BASE, PRO_PRICE_UNITS, {
              address: '0x' + '9'.repeat(40),
            }),
          ]),
          expected(),
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'NO_USDC_TRANSFER' });
    });

    it('para OUTRO destinatário → NO_USDC_TRANSFER', () => {
      const l = log(Chain.BASE, PRO_PRICE_UNITS);
      l.topics[2] = addressTopic('0x' + '3'.repeat(40));
      expect(evmReceiptPayment(receipt([l]), expected())).toMatchObject({
        status: 'INVALID',
        reason: 'NO_USDC_TRANSFER',
      });
    });

    it.each([
      ['100.000001', BigInt(100_000_001)],
      ['99.999999', BigInt(99_999_999)],
      ['50 (preço antigo)', BigInt(50_000_000)],
    ])('valor %s → WRONG_AMOUNT (só 100 exatos)', (_l, value) => {
      const v = evmReceiptPayment(
        receipt([log(Chain.BASE, value)]),
        expected(),
      );
      expect(v).toMatchObject({ status: 'INVALID', reason: 'WRONG_AMOUNT' });
      expect((v as { detail?: string }).detail).toContain(value.toString());
    });

    it('cobrança aberta a 50 (antes da troca de preço) é paga com 50: compara com o valor GRAVADO', () => {
      const old = expected({ amountUnits: BigInt(50_000_000) });
      expect(
        evmReceiptPayment(receipt([log(Chain.BASE, BigInt(50_000_000))]), old),
      ).toEqual({ status: 'PAID', payer: PAYER });
      expect(
        evmReceiptPayment(receipt([log(Chain.BASE, PRO_PRICE_UNITS)]), old),
      ).toMatchObject({ status: 'INVALID', reason: 'WRONG_AMOUNT' });
    });

    it('de OUTRA carteira (não a provada) → WRONG_SENDER', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)]),
          expected({ payer: '0x' + '4'.repeat(40) }),
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'WRONG_SENDER' });
    });

    it('antes do bloco em que a cobrança nasceu → TX_TOO_OLD', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)], { blockNumber: '0x59' }),
          expected({ fromBlock: BigInt(90) }),
        ),
      ).toMatchObject({ status: 'INVALID', reason: 'TX_TOO_OLD' });
      // sem piso conhecido não barra
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)], { blockNumber: '0x1' }),
          expected({ fromBlock: null }),
        ),
      ).toMatchObject({ status: 'PAID' });
    });

    it('carteira informada em checksum casa com o log em minúsculo', () => {
      expect(
        evmReceiptPayment(
          receipt([log(Chain.BASE, PRO_PRICE_UNITS)]),
          expected({ payer: PAYER.toUpperCase().replace('0X', '0x') }),
        ),
      ).toMatchObject({ status: 'PAID' });
    });
  });

  describe('transação substituída (speed up / cancel)', () => {
    const at = (
      block: number,
      value = PRO_PRICE_UNITS,
      over: Partial<EvmLog> = {},
    ) =>
      log(Chain.BASE, value, {
        blockNumber: '0x' + block.toString(16),
        transactionHash: '0xtx' + block,
        ...over,
      });
    const exp = {
      chain: Chain.BASE as EvmChain,
      receiver: RECEIVER,
      payer: PAYER,
      amountUnits: PRO_PRICE_UNITS,
      floorBlock: BigInt(100),
    };

    it('acha a substituta com 100 exatos da carteira provada', () => {
      expect(matchReplacementTransfer([at(150)], exp)).toMatchObject({
        txHash: '0xtx150',
        from: PAYER,
      });
    });

    it('substituta com valor diferente de 100 NÃO casa', () => {
      expect(
        matchReplacementTransfer([at(150, BigInt(100_000_001))], exp),
      ).toBeNull();
      expect(
        matchReplacementTransfer([at(150, BigInt(99_999_999))], exp),
      ).toBeNull();
      expect(
        matchReplacementTransfer([at(150, BigInt(50_000_000))], exp),
      ).toBeNull();
    });

    it('Transfer de OUTRA carteira NÃO casa', () => {
      const l = at(150);
      l.topics[1] = addressTopic('0x' + '5'.repeat(40));
      expect(matchReplacementTransfer([l], exp)).toBeNull();
    });

    it('abaixo do piso não casa', () => {
      expect(matchReplacementTransfer([at(99)], exp)).toBeNull();
    });

    it('pula hash que já creditou alguma cobrança; várias → a mais antiga', () => {
      const logs = [at(170), at(150), at(160)];
      expect(matchReplacementTransfer(logs, exp)?.txHash).toBe('0xtx150');
      expect(
        matchReplacementTransfer(logs, exp, new Set(['0xtx150']))?.txHash,
      ).toBe('0xtx160');
      expect(
        matchReplacementTransfer(
          logs,
          exp,
          new Set(['0xtx150', '0xtx160', '0xtx170']),
        ),
      ).toBeNull();
    });

    describe('replacementScanRange', () => {
      const base = {
        chain: Chain.BASE as EvmChain,
        head: BigInt(10_000),
        confirmations: BigInt(30),
        fromBlock: null as bigint | null,
        submittedBlock: BigInt(9_000) as bigint | null,
        submittedAt: new Date('2026-09-23T12:00:00Z'),
        now: new Date('2026-09-23T12:05:00Z'),
      };
      const back = blocksFor(REPLACEMENT_LOOKBACK_MS, EVM.BASE.minBlockTimeMs);

      it('de (bloco do envio − 10 min) até o último bloco confirmado', () => {
        expect(back).toBe(BigInt(600));
        expect(replacementScanRange(base)).toEqual({
          from: BigInt(8_400),
          to: BigInt(9_970),
        });
      });

      it('o bloco de criação da cobrança é piso', () => {
        expect(
          replacementScanRange({ ...base, fromBlock: BigInt(8_900) })?.from,
        ).toBe(BigInt(8_900));
      });

      it('sem bloco do envio: estima pelo tempo desde o envio', () => {
        // 5 min na Base = 300 blocos → âncora 9.700; − 600 = 9.100
        expect(
          replacementScanRange({ ...base, submittedBlock: null })?.from,
        ).toBe(BigInt(9_100));
      });

      it('intervalo LIMITADO: nunca mais que REPLACEMENT_MAX_CHUNKS × logChunk', () => {
        const r = replacementScanRange({
          ...base,
          head: BigInt(10_000_000),
          submittedBlock: BigInt(1_000),
        })!;
        expect(r.to - r.from + BigInt(1)).toBe(
          BigInt(EVM.BASE.logChunk * REPLACEMENT_MAX_CHUNKS),
        );
      });

      it('nada confirmado ainda depois do piso → null', () => {
        expect(
          replacementScanRange({
            ...base,
            fromBlock: BigInt(9_990),
          }),
        ).toBeNull();
      });

      it('nunca negativo', () => {
        expect(
          replacementScanRange({
            ...base,
            head: BigInt(500),
            submittedBlock: BigInt(100),
            confirmations: BigInt(1),
          })?.from,
        ).toBe(BigInt(0));
      });
    });

    describe('evmMissingReceiptPlan', () => {
      const p = (over: Partial<Parameters<typeof evmMissingReceiptPlan>[0]>) =>
        evmMissingReceiptPlan({
          txVisible: false,
          everSeen: true,
          nonceConsumedLatest: false,
          nonceConsumedSafe: false,
          sinceSubmitMs: 60_000,
          ...over,
        });

      it('presa na mempool: nunca descarta, nem depois de horas, e não busca', () => {
        expect(
          p({ txVisible: true, sinceSubmitMs: 10 * 60 * 60 * 1000 }),
        ).toEqual({
          scan: false,
          drop: false,
        });
      });

      it('visível mas nonce já usado por outra: busca a substituta, não descarta', () => {
        expect(p({ txVisible: true, nonceConsumedLatest: true })).toEqual({
          scan: true,
          drop: false,
        });
      });

      it('speed up / cancel: sumiu e nonce usado num bloco confirmado → busca e descarta se nada', () => {
        expect(
          p({ nonceConsumedLatest: true, nonceConsumedSafe: true }),
        ).toEqual({ scan: true, drop: true });
      });

      it('sumiu, nonce usado mas ainda não confirmado → busca, espera', () => {
        expect(p({ nonceConsumedLatest: true })).toEqual({
          scan: true,
          drop: false,
        });
      });

      it('nunca vista: espera 30 min, depois descarta', () => {
        expect(
          p({ everSeen: false, sinceSubmitMs: NEVER_SEEN_DROP_MS - 1 }),
        ).toEqual({
          scan: true,
          drop: false,
        });
        expect(
          p({ everSeen: false, sinceSubmitMs: NEVER_SEEN_DROP_MS }),
        ).toEqual({
          scan: true,
          drop: true,
        });
      });

      it('vista, sumiu, nonce livre: segura até a válvula de 24h', () => {
        expect(p({ sinceSubmitMs: 2 * 60 * 60 * 1000 }).drop).toBe(false);
        expect(p({ sinceSubmitMs: SEEN_THEN_GONE_DROP_MS }).drop).toBe(true);
      });
    });
  });
});

describe('normalizePayerAddress (carteira digitada pelo usuário)', () => {
  const EVM_ADDR = '0x184f309b7D9f4c2430506831778173ecDAC55B84';
  const SOL_ADDR = 'BLNe5umxS7QGZPxvYAq3Favrs4hdeS47nThytnfFoE4u';

  it('EVM: aceita checksum ou minúsculo, com espaços, e guarda em minúsculo', () => {
    expect(normalizePayerAddress(Chain.BASE, `  ${EVM_ADDR} `)).toBe(
      EVM_ADDR.toLowerCase(),
    );
    expect(normalizePayerAddress(Chain.BSC, EVM_ADDR.toLowerCase())).toBe(
      EVM_ADDR.toLowerCase(),
    );
  });

  it('EVM: recusa checksum errado, tamanho errado, endereço Solana e vazio', () => {
    expect(() =>
      normalizePayerAddress(Chain.BASE, EVM_ADDR.replace('b7D9', 'B7d9')),
    ).toThrow();
    expect(() => normalizePayerAddress(Chain.BASE, '0x1234')).toThrow();
    expect(() => normalizePayerAddress(Chain.BASE, SOL_ADDR)).toThrow();
    expect(() => normalizePayerAddress(Chain.BASE, '   ')).toThrow(
      /Enter the wallet/,
    );
  });

  it('Solana: aceita 32 bytes em base58, preservando maiúsculas', () => {
    expect(normalizePayerAddress(Chain.SOLANA, ` ${SOL_ADDR} `)).toBe(SOL_ADDR);
  });

  it('Solana: recusa endereço EVM, base58 inválido e tamanho errado', () => {
    expect(() => normalizePayerAddress(Chain.SOLANA, EVM_ADDR)).toThrow();
    expect(() =>
      normalizePayerAddress(Chain.SOLANA, 'nao-e-base58-0OIl'),
    ).toThrow();
    expect(() =>
      normalizePayerAddress(Chain.SOLANA, SOL_ADDR.slice(0, 20)),
    ).toThrow();
  });
});
