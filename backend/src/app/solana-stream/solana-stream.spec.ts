import { createHash } from 'crypto';
import { join } from 'path';
import * as protoLoader from '@grpc/proto-loader';
import { Keypair, PublicKey } from '@solana/web3.js';
import { TradeSide } from '@prisma/client';
import { parseGeyserUrl } from './geyser.client';
import { decodePumpEvents, mcFromReserves, PUMP_MINT_AUTHORITY, PUMP_PROGRAM } from './pump.events';
import { base58, normalizeTx, SolanaTx } from './solana-tx';
import { buildSubscribeRequest, FILTER, PUMP_AMM_PROGRAM } from './stream-filters';
import { swapsFromTx } from './swap-from-tx';
import { SolanaStreamService } from './solana-stream.service';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const key = () => Keypair.generate().publicKey.toBase58();
const KOL = key();
const OTHER = key();
const MINT = key();

function tx(over: Partial<SolanaTx> = {}): SolanaTx {
  return {
    signature: 'sig1',
    slot: 1,
    accounts: [KOL, OTHER],
    preBalances: [10e9, 5e9],
    postBalances: [10e9, 5e9],
    preTokenBalances: [],
    postTokenBalances: [],
    fee: 5000,
    failed: false,
    logs: [],
    innerInstructions: [],
    ...over,
  };
}

describe('base58', () => {
  it('bate com o PublicKey da web3.js, inclusive zeros à esquerda', () => {
    for (let i = 0; i < 20; i++) {
      const pk = Keypair.generate().publicKey;
      expect(base58(pk.toBuffer())).toBe(pk.toBase58());
    }
    expect(base58(new Uint8Array(32))).toBe('11111111111111111111111111111111');
  });
});

describe('swapsFromTx', () => {
  const watched = (a: string) => a === KOL;

  it('compra na pump.fun: SOL nativo sai, token entra; saldo antes exato', () => {
    const swaps = swapsFromTx(
      tx({
        preBalances: [10e9, 5e9],
        postBalances: [8.5e9, 5e9],
        postTokenBalances: [{ accountIndex: 5, mint: MINT, owner: KOL, amount: 1_000_000 }],
      }),
      watched,
    );
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toMatchObject({
      wallet: KOL, side: TradeSide.BUY, mint: MINT, tokenAmount: '1000000',
      quoteSymbol: 'SOL', quoteAmount: '1.5', usdValue: null, nativeBalanceBeforeSol: 10, txHash: 'sig1',
    });
  });

  it('venda com perna em USDC: valor em dólar direto', () => {
    const swaps = swapsFromTx(
      tx({
        preTokenBalances: [
          { accountIndex: 4, mint: MINT, owner: KOL, amount: 500 },
          { accountIndex: 6, mint: USDC, owner: KOL, amount: 10 },
        ],
        postTokenBalances: [
          { accountIndex: 4, mint: MINT, owner: KOL, amount: 0 },
          { accountIndex: 6, mint: USDC, owner: KOL, amount: 260 },
        ],
      }),
      watched,
    );
    expect(swaps[0]).toMatchObject({ side: TradeSide.SELL, tokenAmount: '500', quoteSymbol: 'USDC', quoteAmount: '250', usdValue: '250' });
  });

  it('WSOL persistente da carteira vira a perna SOL quando o nativo é só rent', () => {
    const swaps = swapsFromTx(
      tx({
        preBalances: [10e9, 5e9],
        postBalances: [10e9 - 2_039_280, 5e9],
        preTokenBalances: [{ accountIndex: 3, mint: WSOL, owner: KOL, amount: 5 }],
        postTokenBalances: [
          { accountIndex: 3, mint: WSOL, owner: KOL, amount: 3 },
          { accountIndex: 7, mint: MINT, owner: KOL, amount: 42 },
        ],
      }),
      watched,
    );
    expect(swaps[0]).toMatchObject({ side: TradeSide.BUY, quoteSymbol: 'SOL', quoteAmount: '2' });
  });

  it('tx que falhou, transferência simples e carteira não vigiada não viram swap', () => {
    const buy = {
      preBalances: [10e9, 5e9],
      postBalances: [9e9, 5e9],
      postTokenBalances: [{ accountIndex: 5, mint: MINT, owner: KOL, amount: 1 }],
    };
    expect(swapsFromTx(tx({ ...buy, failed: true }), watched)).toEqual([]);
    expect(swapsFromTx(tx(buy), () => false)).toEqual([]);
    // só SOL mudou (transfer), nenhum token
    expect(swapsFromTx(tx({ preBalances: [10e9, 5e9], postBalances: [9e9, 6e9] }), watched)).toEqual([]);
  });

  it('carteira que só aparece como dona de conta de token também é lida', () => {
    const swaps = swapsFromTx(
      tx({
        accounts: [OTHER],
        preBalances: [5e9],
        postBalances: [5e9],
        preTokenBalances: [{ accountIndex: 2, mint: USDC, owner: KOL, amount: 100 }],
        postTokenBalances: [
          { accountIndex: 2, mint: USDC, owner: KOL, amount: 0 },
          { accountIndex: 3, mint: MINT, owner: KOL, amount: 7 },
        ],
      }),
      watched,
    );
    expect(swaps[0]).toMatchObject({ side: TradeSide.BUY, quoteSymbol: 'USDC', quoteAmount: '100', nativeBalanceBeforeSol: null });
  });
});

// ── eventos da pump.fun ─────────────────────────────────────────────────────

const disc = (n: string) => createHash('sha256').update(`event:${n}`).digest().subarray(0, 8);
const TAG = createHash('sha256').update('anchor:event').digest().subarray(0, 8);
const pk = (a: string) => new PublicKey(a).toBuffer();
const str = (s: string) => {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(4);
  l.writeUInt32LE(b.length);
  return Buffer.concat([l, b]);
};
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const i64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(n);
  return b;
};
const DEV = key();
const createEvent = (extra = true) =>
  Buffer.concat([
    disc('CreateEvent'), str('Glub'), str('GLUB'), str('https://x/y.json'), pk(MINT), pk(key()), pk(DEV),
    ...(extra ? [pk(DEV), i64(BigInt(1_700_000_000)), u64(BigInt(1_073_000_000_000_000)), u64(BigInt(30_000_000_000))] : []),
  ]);
const tradeEvent = (isBuy: boolean) =>
  Buffer.concat([
    disc('TradeEvent'), pk(MINT), u64(BigInt(2_000_000_000)), u64(BigInt(50_000_000_000)), Buffer.from([isBuy ? 1 : 0]),
    pk(DEV), i64(BigInt(1_700_000_000)), u64(BigInt(60_000_000_000)), u64(BigInt(500_000_000_000_000)), Buffer.alloc(40),
  ]);

const logsFor = (payloads: Buffer[], program = PUMP_PROGRAM) => [
  `Program ComputeBudget111111111111111111111111111111 invoke [1]`,
  `Program ComputeBudget111111111111111111111111111111 success`,
  `Program ${program} invoke [1]`,
  `Program log: Instruction: Create`,
  ...payloads.map((p) => `Program data: ${p.toString('base64')}`),
  `Program ${program} consumed 100 of 200 compute units`,
  `Program ${program} success`,
];

describe('decodePumpEvents', () => {
  const at = new Date('2026-11-30T12:00:00Z');

  it('lançamento pelo log: criador = quem assinou, MC pelas reservas', () => {
    const [ev] = decodePumpEvents(tx({ logs: logsFor([createEvent()]) }), at);
    expect(ev).toMatchObject({ kind: 'launch', mint: MINT, creator: DEV, name: 'Glub', symbol: 'GLUB', signature: 'sig1', at });
    expect((ev as any).mcSol).toBeCloseTo(mcFromReserves(BigInt(30e9), BigInt(1_073_000_000_000_000))!, 6);
    // layout antigo (sem os campos novos no fim): MC desconhecido
    expect(decodePumpEvents(tx({ logs: logsFor([createEvent(false)]) }), at)[0]).toMatchObject({ kind: 'launch', mcSol: null });
  });

  it('trade pela instrução interna de evento (emit_cpi)', () => {
    const evs = decodePumpEvents(
      tx({ innerInstructions: [{ programId: PUMP_PROGRAM, data: Buffer.concat([TAG, tradeEvent(false)]) }] }),
      at,
    );
    expect(evs).toEqual([
      { kind: 'trade', mint: MINT, trader: DEV, side: 'SELL', solAmount: 2, tokenAmount: 50_000, mcSol: expect.any(Number), at },
    ]);
    // 60 SOL / 500 mi de tokens na curva → 0,00000012 SOL por token → MC 120 SOL
    expect((evs[0] as any).mcSol).toBeCloseTo(120, 6);
  });

  it('migração (CompleteEvent) e o mesmo evento no log e no CPI conta uma vez', () => {
    const complete = Buffer.concat([disc('CompleteEvent'), pk(DEV), pk(MINT), pk(key()), i64(BigInt(1))]);
    const evs = decodePumpEvents(
      tx({
        logs: logsFor([complete]),
        innerInstructions: [{ programId: PUMP_PROGRAM, data: Buffer.concat([TAG, complete]) }],
      }),
      at,
    );
    expect(evs).toEqual([{ kind: 'migration', mint: MINT, at }]);
  });

  it('evento de OUTRO programa (fork com o mesmo layout) é ignorado; tx falha também', () => {
    expect(decodePumpEvents(tx({ logs: logsFor([createEvent()], key()) }), at)).toEqual([]);
    expect(decodePumpEvents(tx({ logs: logsFor([createEvent()]), failed: true }), at)).toEqual([]);
    // payload truncado não derruba
    expect(decodePumpEvents(tx({ logs: logsFor([createEvent().subarray(0, 30)]) }), at)).toEqual([]);
  });
});

// ── assinatura e proto ─────────────────────────────────────────────────────

describe('buildSubscribeRequest', () => {
  it('filtro sem endereço não entra (vazio = a Solana inteira)', () => {
    const r: any = buildSubscribeRequest({ wallets: [], watchedMints: [], commitment: 'CONFIRMED' });
    expect(Object.keys(r.transactions).sort()).toEqual([FILTER.pumpCreate, FILTER.pumpMigrate].sort());
    expect(r.transactions[FILTER.pumpCreate]).toMatchObject({ vote: false, failed: false, account_include: [PUMP_PROGRAM], account_required: [PUMP_MINT_AUTHORITY] });
    expect(r.transactions[FILTER.pumpMigrate].account_required).toEqual([PUMP_AMM_PROGRAM]);
    expect(r.from_slot).toBeUndefined();
  });

  it('com carteiras, tokens acompanhados e retomada pelo slot', () => {
    const r: any = buildSubscribeRequest({ wallets: [KOL], watchedMints: [MINT], commitment: 'PROCESSED', fromSlot: 123 });
    expect(r.transactions[FILTER.wallets].account_include).toEqual([KOL]);
    expect(r.transactions[FILTER.pumpWatch]).toMatchObject({ account_include: [MINT], account_required: [PUMP_PROGRAM] });
    expect(r.commitment).toBe('PROCESSED');
    expect(r.from_slot).toBe('123');
  });

  it('serializa no proto oficial sem perder os filtros', () => {
    const def = protoLoader.loadSync('geyser.proto', {
      includeDirs: [join(__dirname, 'proto')], keepCase: true, longs: String, enums: String, defaults: false, oneofs: true,
    });
    const m: any = (def['geyser.Geyser'] as any).Subscribe;
    const req = { ...buildSubscribeRequest({ wallets: [KOL], watchedMints: [], commitment: 'CONFIRMED', fromSlot: 9 }), ping: { id: 3 } };
    const back = m.requestDeserialize(m.requestSerialize(req));
    expect(back.transactions[FILTER.wallets].account_include).toEqual([KOL]);
    expect(back.commitment).toBe('CONFIRMED');
    expect(back.from_slot).toBe('9');
    expect(back.ping).toEqual({ id: 3 });
  });
});

describe('parseGeyserUrl', () => {
  it('https, http e host:porta', () => {
    expect(parseGeyserUrl('https://grpc.example.com')).toEqual({ address: 'grpc.example.com:443', tls: true });
    expect(parseGeyserUrl('http://10.0.0.5:10000')).toEqual({ address: '10.0.0.5:10000', tls: false });
    expect(parseGeyserUrl('grpc.example.com:443')).toEqual({ address: 'grpc.example.com:443', tls: true });
    expect(parseGeyserUrl('127.0.0.1:10000')).toEqual({ address: '127.0.0.1:10000', tls: false });
  });
});

describe('normalizeTx + SolanaStreamService.onUpdate', () => {
  const sigBytes = Buffer.alloc(64, 7);
  const rawUpdate = (filters: string[], logs: string[] = []) => ({
    filters,
    transaction: {
      slot: '321',
      transaction: {
        signature: sigBytes,
        transaction: { signatures: [sigBytes], message: { account_keys: [pk(KOL), pk(OTHER)] } },
        meta: {
          fee: '5000',
          pre_balances: ['10000000000', '5000000000'],
          post_balances: ['9000000000', '5000000000'],
          post_token_balances: [
            { account_index: 2, mint: MINT, owner: KOL, ui_token_amount: { ui_amount_string: '1234.5', decimals: 6, amount: '1234500000' } },
          ],
          log_messages: logs,
          loaded_writable_addresses: [],
          loaded_readonly_addresses: [],
        },
      },
    },
  });

  it('normaliza a tx crua do proto', () => {
    const t = normalizeTx(rawUpdate([]).transaction.transaction, '321')!;
    expect(t).toMatchObject({ signature: base58(sigBytes), slot: 321, accounts: [KOL, OTHER], preBalances: [10e9, 5e9], failed: false });
    expect(t.postTokenBalances[0]).toEqual({ accountIndex: 2, mint: MINT, owner: KOL, amount: 1234.5 });
    expect(normalizeTx({ signature: sigBytes, meta: {} }, 1)).toBeNull();
  });

  function service() {
    const accepted: any[] = [];
    const emitted: Array<[string, any]> = [];
    const svc = new SolanaStreamService(
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      { emit: (n: string, e: any) => emitted.push([n, e]) } as any,
      { kolForWallet: (_c: unknown, a: string) => (a === KOL ? 'kol-1' : null) } as any,
      { acceptSwaps: (s: any[]) => accepted.push(...s) } as any,
    );
    return { svc: svc as any, accepted, emitted };
  }

  it('roteia pelo filtro, descarta repetida e emite o lançamento uma vez', () => {
    const { svc, accepted, emitted } = service();
    svc.onUpdate(rawUpdate([FILTER.wallets]));
    svc.onUpdate(rawUpdate([FILTER.wallets])); // mesma assinatura (replay)
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ wallet: KOL, side: TradeSide.BUY, quoteAmount: '1', nativeBalanceBeforeSol: 10 });
    expect(svc.status().lastSlot).toBe(321);

    const launch = { ...rawUpdate([FILTER.pumpCreate], logsFor([createEvent()])) };
    (launch.transaction.transaction as any).signature = Buffer.alloc(64, 9);
    svc.onUpdate(launch);
    const again = rawUpdate([FILTER.pumpCreate], logsFor([createEvent()]));
    (again.transaction.transaction as any).signature = Buffer.alloc(64, 10);
    svc.onUpdate(again); // outra tx com o mesmo mint → não repete o lançamento
    expect(emitted.filter(([n]) => n === 'pump.launch')).toHaveLength(1);
    // tx de pump sem o filtro de carteiras não vira swap do Tracker
    expect(accepted).toHaveLength(1);
  });

  it('ping/pong do servidor só conta como atividade', () => {
    const { svc, accepted, emitted } = service();
    svc.onUpdate({ filters: [], ping: {} });
    expect(accepted).toEqual([]);
    expect(emitted).toEqual([]);
  });
});
