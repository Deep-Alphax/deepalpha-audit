import { Chain, TradeSide } from '@prisma/client';
import { parseHeliusWebhook } from './helius-webhook.parser';
import { isValidWebhookAuth } from './helius-webhook.controller';
import { HeliusWebhookSyncService } from './helius-webhook-sync.service';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MEME = 'MEMEmint111111111111111111111111111111111111';
const KOL_A = 'KoLAwallet1111111111111111111111111111111111';
const KOL_B = 'KoLBwallet1111111111111111111111111111111111';
const POOL = 'PooLacct11111111111111111111111111111111111';
const TS = 1_790_000_000;

const watched = (set: string[]) => (a: string) => set.includes(a);

/** Compra pump.fun: paga 1,02 SOL nativo (inclui fee/tip) e recebe 1000 MEME. */
const buyTx = {
  signature: 'sigBUY',
  timestamp: TS,
  feePayer: KOL_A,
  fee: 5000,
  source: 'PUMP_FUN',
  transactionError: null,
  tokenTransfers: [
    { fromUserAccount: POOL, toUserAccount: KOL_A, mint: MEME, tokenAmount: 1000 },
  ],
  nativeTransfers: [{ fromUserAccount: KOL_A, toUserAccount: POOL, amount: 1_000_000_000 }],
  accountData: [
    { account: KOL_A, nativeBalanceChange: -1_020_000_000 },
    { account: POOL, nativeBalanceChange: 1_000_000_000 },
  ],
};

describe('parseHeliusWebhook', () => {
  it('BUY em SOL nativo: mint = base, quote SOL, usdValue null, delta nativo', () => {
    const out = parseHeliusWebhook([buyTx], watched([KOL_A]));
    expect(out).toHaveLength(1);
    const s = out[0];
    expect(s).toMatchObject({
      chain: Chain.SOLANA,
      wallet: KOL_A,
      txHash: 'sigBUY',
      side: TradeSide.BUY,
      mint: MEME,
      quoteSymbol: 'SOL',
      usdValue: null,
    });
    expect(Number(s.tokenAmount)).toBe(1000);
    expect(Number(s.quoteAmount)).toBeCloseTo(1.02, 9);
    expect(s.nativeBalanceChangeSol).toBeCloseTo(-1.02, 9);
    expect(s.blockTime.getTime()).toBe(TS * 1000);
  });

  it('SELL com perna WSOL', () => {
    const tx = {
      signature: 'sigSELL',
      timestamp: TS,
      feePayer: KOL_A,
      fee: 5000,
      tokenTransfers: [
        { fromUserAccount: KOL_A, toUserAccount: POOL, mint: MEME, tokenAmount: 500 },
        { fromUserAccount: POOL, toUserAccount: KOL_A, mint: WSOL, tokenAmount: 2.5 },
      ],
      accountData: [{ account: KOL_A, nativeBalanceChange: -5000 }],
    };
    const [s] = parseHeliusWebhook([tx], watched([KOL_A]));
    expect(s.side).toBe(TradeSide.SELL);
    expect(s.quoteSymbol).toBe('SOL');
    expect(Number(s.quoteAmount)).toBe(2.5);
    expect(Number(s.tokenAmount)).toBe(500);
  });

  it('quote em stablecoin: quoteSymbol USDC e usdValue = quoteAmount', () => {
    const tx = {
      signature: 'sigUSDC',
      timestamp: TS,
      feePayer: KOL_A,
      tokenTransfers: [
        { fromUserAccount: KOL_A, toUserAccount: POOL, mint: USDC, tokenAmount: 250 },
        { fromUserAccount: POOL, toUserAccount: KOL_A, mint: MEME, tokenAmount: 10 },
      ],
      accountData: [{ account: KOL_A, nativeBalanceChange: -5000 }],
    };
    const [s] = parseHeliusWebhook([tx], watched([KOL_A]));
    expect(s.side).toBe(TradeSide.BUY);
    expect(s.quoteSymbol).toBe('USDC');
    expect(s.usdValue).toBe('250');
  });

  it('duas carteiras observadas na mesma tx → dois swaps; não observada é ignorada', () => {
    const tx = {
      signature: 'sigMULTI',
      timestamp: TS,
      feePayer: KOL_A,
      tokenTransfers: [
        { fromUserAccount: POOL, toUserAccount: KOL_A, mint: MEME, tokenAmount: 100 },
        { fromUserAccount: KOL_B, toUserAccount: POOL, mint: MEME, tokenAmount: 40 },
        { fromUserAccount: POOL, toUserAccount: KOL_B, mint: WSOL, tokenAmount: 0.4 },
        { fromUserAccount: KOL_A, toUserAccount: POOL, mint: WSOL, tokenAmount: 1 },
      ],
      accountData: [
        { account: KOL_A, nativeBalanceChange: -5000 },
        { account: KOL_B, nativeBalanceChange: 0 },
      ],
    };
    const out = parseHeliusWebhook([tx], watched([KOL_A, KOL_B]));
    const byWallet = new Map(out.map((s) => [s.wallet, s]));
    expect(out).toHaveLength(2);
    expect(byWallet.get(KOL_A)?.side).toBe(TradeSide.BUY);
    expect(byWallet.get(KOL_B)?.side).toBe(TradeSide.SELL);
    expect(parseHeliusWebhook([tx], watched([]))).toHaveLength(0);
  });

  it('tx com transactionError é ignorada', () => {
    const failed = { ...buyTx, transactionError: { InstructionError: [0, 'Custom'] } };
    expect(parseHeliusWebhook([failed], watched([KOL_A]))).toHaveLength(0);
  });

  it('input malformado nunca lança', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      42,
      {},
      [],
      [null, 1, 'a', {}],
      [{ signature: 'sig', tokenTransfers: 'nope', accountData: {} }],
      [{ signature: 'sig', feePayer: KOL_A, tokenTransfers: [null, { mint: 5 }] }],
      [{ ...buyTx, signature: undefined }],
    ];
    for (const b of bad) {
      expect(() => parseHeliusWebhook(b, watched([KOL_A]))).not.toThrow();
      expect(parseHeliusWebhook(b, watched([KOL_A]))).toEqual([]);
    }
    // isWatched que lança só derruba a tx afetada.
    expect(
      parseHeliusWebhook([buyTx], () => {
        throw new Error('boom');
      }),
    ).toEqual([]);
  });
});

describe('isValidWebhookAuth', () => {
  it('aceita só o segredo exato', () => {
    expect(isValidWebhookAuth('s3cret-value', 's3cret-value')).toBe(true);
    expect(isValidWebhookAuth('s3cret-valuX', 's3cret-value')).toBe(false);
    expect(isValidWebhookAuth('short', 's3cret-value')).toBe(false);
    expect(isValidWebhookAuth('Bearer s3cret-value', 's3cret-value')).toBe(false);
  });

  it('nega sem header ou sem segredo configurado (fail secure)', () => {
    expect(isValidWebhookAuth(undefined, 's3cret')).toBe(false);
    expect(isValidWebhookAuth('', 's3cret')).toBe(false);
    expect(isValidWebhookAuth('', '')).toBe(false);
    expect(isValidWebhookAuth('x', undefined)).toBe(false);
  });
});

describe('HeliusWebhookSyncService.buildWebhookUrl', () => {
  it('exige https e monta o path do webhook', () => {
    expect(HeliusWebhookSyncService.buildWebhookUrl('https://api.example.com/')).toBe(
      'https://api.example.com/api/v1/tracker/webhooks/helius',
    );
    expect(HeliusWebhookSyncService.buildWebhookUrl('http://api.example.com')).toBeNull();
    expect(HeliusWebhookSyncService.buildWebhookUrl('not a url')).toBeNull();
    expect(HeliusWebhookSyncService.buildWebhookUrl(undefined)).toBeNull();
  });
});
