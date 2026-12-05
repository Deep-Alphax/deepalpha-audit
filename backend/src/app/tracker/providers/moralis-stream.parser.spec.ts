import { Chain, TradeSide } from '@prisma/client';
import { keccak256 } from 'ethers';
import { parseMoralisStream, scaleUnits } from './moralis-stream.parser';
import { verifyMoralisSignature } from './moralis-stream.controller';

const KOL = '0x1111111111111111111111111111111111111111';
const ROUTER = '0x2222222222222222222222222222222222222222';
const POOL = '0x3333333333333333333333333333333333333333';
const OTHER = '0x4444444444444444444444444444444444444444';
const TOKEN = '0x5555555555555555555555555555555555555555';
const TX = `0x${'ab'.repeat(32)}`;
const WETH_ETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const isWatched = (a: string) => a === KOL;

const payload = (over: Record<string, unknown>) => ({
  confirmed: false,
  chainId: '0x1',
  streamId: 's1',
  block: { number: '1', hash: `0x${'cd'.repeat(32)}`, timestamp: '1700000000' },
  logs: [],
  txs: [],
  txsInternal: [],
  erc20Transfers: [],
  ...over,
});

const erc20 = (contract: string, from: string, to: string, value: string, decimals = '18', vwd?: string) => ({
  transactionHash: TX,
  logIndex: '1',
  contract,
  from,
  to,
  value,
  tokenDecimals: decimals,
  tokenSymbol: 'TKN',
  ...(vwd !== undefined ? { valueWithDecimals: vwd } : {}),
});

describe('parseMoralisStream', () => {
  it('compra com ETH (valor da tx) → BUY cotado em ETH, sem usdValue', () => {
    const out = parseMoralisStream(
      payload({
        txs: [{ hash: TX, fromAddress: KOL.toUpperCase().replace('0X', '0x'), toAddress: ROUTER, value: '500000000000000000', receiptStatus: '1' }],
        erc20Transfers: [
          erc20(WETH_ETH, ROUTER, POOL, '500000000000000000'),
          erc20(TOKEN.toUpperCase().replace('0X', '0x'), POOL, KOL, '1000000000000000000000', '18', '1000'),
        ],
      }),
      isWatched,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      chain: Chain.ETHEREUM,
      wallet: KOL,
      txHash: TX,
      side: TradeSide.BUY,
      mint: TOKEN,
      tokenAmount: '1000',
      quoteSymbol: 'ETH',
      quoteAmount: '0.5',
      usdValue: null,
    });
    expect(out[0].blockTime.toISOString()).toBe(new Date(1700000000 * 1000).toISOString());
  });

  it('venda recebendo ETH via tx interna → SELL', () => {
    const out = parseMoralisStream(
      payload({
        txs: [{ hash: TX, fromAddress: KOL, toAddress: ROUTER, value: '0' }],
        txsInternal: [{ transactionHash: TX, from: ROUTER, to: KOL, value: '1200000000000000000' }],
        erc20Transfers: [erc20(TOKEN, KOL, POOL, '250000000', '6')],
      }),
      isWatched,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      side: TradeSide.SELL,
      mint: TOKEN,
      tokenAmount: '250',
      quoteSymbol: 'ETH',
      quoteAmount: '1.2',
    });
  });

  it('BSC: WBNB conta como nativo (BNB)', () => {
    const out = parseMoralisStream(
      payload({
        chainId: '0x38',
        erc20Transfers: [
          erc20(WBNB, KOL, POOL, '2000000000000000000'),
          erc20(TOKEN, POOL, KOL, '5000000000000000000000'),
        ],
      }),
      isWatched,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      chain: Chain.BSC,
      side: TradeSide.BUY,
      quoteSymbol: 'BNB',
      quoteAmount: '2',
      tokenAmount: '5000',
      usdValue: null,
    });
  });

  it('Base: cotado em USDC → usdValue = quantidade', () => {
    const out = parseMoralisStream(
      payload({
        chainId: '0x2105',
        erc20Transfers: [
          erc20(USDC_BASE, KOL, POOL, '1500250000', '6'),
          erc20(TOKEN, POOL, KOL, '42000000000000000000'),
        ],
      }),
      isWatched,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      chain: Chain.BASE,
      side: TradeSide.BUY,
      quoteSymbol: 'USDC',
      quoteAmount: '1500.25',
      usdValue: '1500.25',
      tokenAmount: '42',
    });
  });

  it('transferência simples (só uma perna) é ignorada', () => {
    expect(
      parseMoralisStream(payload({ erc20Transfers: [erc20(TOKEN, KOL, OTHER, '1000')] }), isWatched),
    ).toEqual([]);
    expect(
      parseMoralisStream(
        payload({ txs: [{ hash: TX, fromAddress: KOL, toAddress: OTHER, value: '1000000000000000000' }] }),
        isWatched,
      ),
    ).toEqual([]);
  });

  it('carteira não observada é ignorada', () => {
    const out = parseMoralisStream(
      payload({
        erc20Transfers: [erc20(WETH_ETH, OTHER, POOL, '1'), erc20(TOKEN, POOL, OTHER, '1')],
      }),
      isWatched,
    );
    expect(out).toEqual([]);
  });

  it('tx com receiptStatus 0 (falhou) é ignorada', () => {
    const out = parseMoralisStream(
      payload({
        txs: [{ hash: TX, fromAddress: KOL, toAddress: ROUTER, value: '1000000000000000000', receiptStatus: '0' }],
        erc20Transfers: [erc20(TOKEN, POOL, KOL, '1000')],
      }),
      isWatched,
    );
    expect(out).toEqual([]);
  });

  it('chain desconhecida é ignorada', () => {
    const out = parseMoralisStream(
      payload({
        chainId: '0x89',
        erc20Transfers: [erc20(WETH_ETH, KOL, POOL, '1'), erc20(TOKEN, POOL, KOL, '1')],
      }),
      isWatched,
    );
    expect(out).toEqual([]);
  });

  it('payload malformado nunca lança', () => {
    for (const bad of [
      null,
      undefined,
      42,
      'x',
      [],
      {},
      { chainId: '0x1' },
      { chainId: '0x1', block: { timestamp: 'abc' } },
      payload({ txs: 'nope', erc20Transfers: [null, 1, { contract: 5 }], txsInternal: [{}] }),
      payload({ erc20Transfers: [erc20(TOKEN, POOL, KOL, 'not-a-number', 'x')] }),
    ]) {
      expect(() => parseMoralisStream(bad, isWatched)).not.toThrow();
      expect(parseMoralisStream(bad, isWatched)).toEqual([]);
    }
    expect(parseMoralisStream(payload({}), () => {
      throw new Error('boom');
    })).toEqual([]);
  });
});

describe('scaleUnits', () => {
  it('divide por 10^decimals sem perder a escala', () => {
    expect(scaleUnits('1500000', 6)).toBe(1.5);
    expect(scaleUnits('1', 18)).toBe(1e-18);
    expect(scaleUnits('123', 0)).toBe(123);
    expect(scaleUnits('-1', 18)).toBeNull();
    expect(scaleUnits('1.5', 18)).toBeNull();
  });
});

describe('verifyMoralisSignature', () => {
  const secret = 'streams-secret';
  const body = { confirmed: false, chainId: '0x1', txs: [] };
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const sig = keccak256(Buffer.concat([raw, Buffer.from(secret)]));

  it('aceita a assinatura correta (corpo cru e re-serializado)', () => {
    expect(verifyMoralisSignature(raw, body, sig, secret)).toBe(true);
    expect(verifyMoralisSignature(undefined, body, sig, secret)).toBe(true);
    expect(verifyMoralisSignature(raw, body, sig.toUpperCase().replace('0X', '0x'), secret)).toBe(true);
  });

  it('rejeita assinatura errada, ausente, secret errado ou corpo adulterado', () => {
    expect(verifyMoralisSignature(raw, body, undefined, secret)).toBe(false);
    expect(verifyMoralisSignature(raw, body, '0x1234', secret)).toBe(false);
    expect(verifyMoralisSignature(raw, body, sig, 'other')).toBe(false);
    expect(verifyMoralisSignature(raw, body, sig, '')).toBe(false);
    const tampered = { ...body, confirmed: true };
    expect(
      verifyMoralisSignature(Buffer.from(JSON.stringify(tampered)), tampered, sig, secret),
    ).toBe(false);
  });
});
