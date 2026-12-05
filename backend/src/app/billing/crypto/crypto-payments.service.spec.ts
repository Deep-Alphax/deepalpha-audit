import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  BillingProvider,
  Chain,
  CryptoPaymentStatus,
  Plan,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import bs58 from 'bs58';
import { Wallet } from 'ethers';
import { PLAN_CHANGED_EVENT } from '../plan-events';
import {
  addressTopic,
  DETECTION_WINDOW_MS,
  EIP1271_MAGIC,
  EVM,
  EVM_CHAINS,
  type EvmChain,
  NEVER_SEEN_DROP_MS,
  ownershipMessage,
  PRO_PRICE_UNITS,
  REPLACEMENT_MAX_CHUNKS,
  SEEN_THEN_GONE_DROP_MS,
  toTokenUnits,
  TRANSFER_TOPIC,
  USDC,
} from './crypto-rules';

/*
 * Testes do SERVIÇO de pagamento em cripto — o "enviei" com hash, a prova de
 * posse, a re-verificação periódica e o que ela faz com o banco e com as
 * respostas de RPC. As regras puras estão em `crypto-rules.spec.ts`.
 *
 * O banco é um fake em memória que reproduz só a semântica que o serviço usa
 * (filtros, updateMany condicional, trava única (chain, txHash) com P2002 e
 * rollback de transação). O RPC é um mock roteado por URL. A prova contra o
 * Postgres real está em `crypto-payments.db.spec.ts`.
 */

jest.mock('./json-rpc', () => ({ jsonRpc: jest.fn() }));

import { jsonRpc } from './json-rpc';
import {
  CryptoPaymentsService,
  SOLANA_NOT_FOUND_DROP_MS,
} from './crypto-payments.service';

const rpc = jsonRpc as jest.MockedFunction<typeof jsonRpc>;

const SOL_RECEIVER = 'BLNe5umxS7QGZPxvYAq3Favrs4hdeS47nThytnfFoE4u';
const EVM_RECEIVER = '0x184f309b7D9f4c2430506831778173ecDAC55B84';
const WALLET = new Wallet('0x' + '11'.repeat(32));
const OTHER_WALLET = new Wallet('0x' + '22'.repeat(32));
const PAYER = WALLET.address.toLowerCase();
const SOL_PAYER = bs58.encode(Buffer.alloc(32, 7));
const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

/** Hash EVM de teste. */
const h = (n: number) => '0x' + n.toString(16).padStart(64, '0');
/** Assinatura Solana de teste (64 bytes). */
const sig = (n: number) => bs58.encode(Buffer.alloc(64, n));

// ─── Banco fake ──────────────────────────────────────────────────────────────

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    const v = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return (cond.in as unknown[]).includes(v);
      if ('not' in cond) return v !== cond.not;
      if ('gt' in cond) return v !== null && v !== undefined && v > cond.gt;
      if ('lt' in cond) return v !== null && v !== undefined && v < cond.lt;
    }
    if (cond instanceof Date)
      return v instanceof Date && v.getTime() === cond.getTime();
    return v === cond;
  });
}

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

class FakeDb {
  payments: Row[] = [];
  subscriptions: Row[] = [];
  private seq = 0;

  private assertUniqueTx(rows: Row[]) {
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.txHash) continue;
      const k = `${r.chain}:${r.txHash}`;
      if (seen.has(k)) throw p2002();
      seen.add(k);
    }
  }

  private sortRows(rows: Row[], orderBy?: Row): Row[] {
    if (!orderBy) return rows;
    const [[field, dir]] = Object.entries(orderBy);
    const desc = dir === 'desc';
    const nullsFirst = typeof dir === 'object' && dir.nulls === 'first';
    return [...rows].sort((a, b) => {
      const av = a[field];
      const bv = b[field];
      if (av == null && bv == null) return 0;
      if (av == null) return nullsFirst ? -1 : 1;
      if (bv == null) return nullsFirst ? 1 : -1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * (desc ? -1 : 1);
    });
  }

  client(): any {
    const db = this;
    const cryptoPayment = {
      findFirst: async ({ where, orderBy }: any) => {
        const r = db.sortRows(
          db.payments.filter((x) => matches(x, where)),
          orderBy,
        )[0];
        return r ? { ...r } : null;
      },
      findUnique: async ({ where }: any) => {
        const r = db.payments.find((x) => x.id === where.id);
        return r ? { ...r } : null;
      },
      findMany: async ({ where, orderBy, take }: any = {}) =>
        db
          .sortRows(
            db.payments.filter((r) => matches(r, where)),
            orderBy,
          )
          .slice(0, take ?? Infinity)
          .map((r) => ({ ...r })),
      count: async ({ where }: any) =>
        db.payments.filter((r) => matches(r, where)).length,
      create: async ({ data }: any) => {
        const row = {
          id: `pay_${++db.seq}`,
          status: CryptoPaymentStatus.PENDING,
          reference: null,
          fromBlock: null,
          txHash: null,
          payer: null,
          confirmedAt: null,
          checkedAt: null,
          declaredPayer: null,
          payerSignature: null,
          submittedTxHash: null,
          submittedAt: null,
          submittedFrom: null,
          submittedNonce: null,
          submittedBlock: null,
          createdAt: new Date(),
          ...data,
        };
        db.payments.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const hits = db.payments.filter((r) => matches(r, where));
        const next = db.payments.map((r) =>
          hits.includes(r) ? { ...r, ...data } : r,
        );
        db.assertUniqueTx(next);
        hits.forEach((r) => Object.assign(r, data));
        return { count: hits.length };
      },
    };
    const subscription = {
      findUnique: async ({ where }: any) => {
        const s = db.subscriptions.find((r) => r.userId === where.userId);
        return s ? { ...s } : null;
      },
      upsert: async ({ where, create, update }: any) => {
        const s = db.subscriptions.find((r) => r.userId === where.userId);
        if (s) Object.assign(s, update);
        else db.subscriptions.push({ ...create });
        return db.subscriptions.find((r) => r.userId === where.userId);
      },
    };
    const tx = { cryptoPayment, subscription };
    return {
      ...tx,
      $transaction: jest.fn(async (fn: (t: any) => Promise<unknown>) => {
        // Rollback de verdade: um throw no meio não pode deixar escrita parcial.
        const snapshot = structuredClone({
          payments: db.payments,
          subscriptions: db.subscriptions,
        });
        try {
          return await fn(tx);
        } catch (err) {
          db.payments = snapshot.payments;
          db.subscriptions = snapshot.subscriptions;
          throw err;
        }
      }),
    };
  }
}

// ─── RPC fake ────────────────────────────────────────────────────────────────

interface Transfer {
  value?: bigint;
  from?: string;
  to?: string;
  token?: string;
}

interface EvmWorld {
  head: bigint;
  /** Recibos por hash (tx minerada). */
  receipts?: Record<
    string,
    { status?: string; block: bigint; transfers?: Transfer[] }
  >;
  /** Txs visíveis em `eth_getTransactionByHash` (mempool ou minerada). */
  txs?: Record<string, { from: string; nonce: number }>;
  /** Nonce da carteira em `latest` e num bloco confirmado (ou falha). */
  nonce?: { latest?: number; safe?: number | 'fail' };
  /** Transferências visíveis em `eth_getLogs`. */
  logs?: Array<Transfer & { block: bigint; tx: string }>;
  /** Retorno do `eth_call` (EIP-1271) por contrato; ausente = revert. */
  eip1271?: Record<string, string>;
  fail?: string;
}

function chainOfUrl(url: string): EvmChain | 'SOLANA' {
  const evm = EVM_CHAINS.find((c) => EVM[c].defaultRpc === url);
  return evm ?? 'SOLANA';
}

function transferLog(chain: EvmChain, t: Transfer, tx: string, block: bigint) {
  return {
    address: (t.token ?? EVM[chain].usdc).toLowerCase(),
    topics: [
      TRANSFER_TOPIC,
      addressTopic(t.from ?? PAYER),
      addressTopic(t.to ?? EVM_RECEIVER),
    ],
    data:
      '0x' +
      (t.value ?? toTokenUnits(PRO_PRICE_UNITS, chain))
        .toString(16)
        .padStart(64, '0'),
    transactionHash: tx,
    blockNumber: '0x' + block.toString(16),
  };
}

/** Mundo simulado: cada rede EVM com seu estado; Solana por assinatura. */
function installRpc(
  opts: {
    evm?: Partial<Record<EvmChain, EvmWorld>>;
    solana?: Record<string, any>;
    solanaFail?: boolean;
  } = {},
) {
  const calls: Array<{ chain: string; method: string; params: any[] }> = [];
  let blockhashes = 0;
  rpc.mockImplementation(async (url: string, method: string, params: any[]) => {
    const chain = chainOfUrl(url);
    calls.push({ chain, method, params });
    if (chain === 'SOLANA') {
      if (opts.solanaFail) throw new Error('solana down');
      if (method === 'getTransaction') return opts.solana?.[params[0]] ?? null;
      if (method === 'getLatestBlockhash')
        return {
          context: { slot: 1 },
          value: { blockhash: `BH${++blockhashes}`, lastValidBlockHeight: 99 },
        };
      throw new Error(`unexpected ${method}`);
    }
    const w = opts.evm?.[chain] ?? { head: BigInt(1_000_000) };
    if (w.fail === method) throw new Error(`${chain} ${method} down`);
    switch (method) {
      case 'eth_blockNumber':
        return '0x' + w.head.toString(16);
      case 'eth_getTransactionReceipt': {
        const r = w.receipts?.[params[0]];
        if (!r) return null;
        return {
          status: r.status ?? '0x1',
          blockNumber: '0x' + r.block.toString(16),
          logs: (r.transfers ?? [{}]).map((t) =>
            transferLog(chain, t, params[0], r.block),
          ),
        };
      }
      case 'eth_getTransactionByHash': {
        const t = w.txs?.[params[0]];
        return t ? { from: t.from, nonce: '0x' + t.nonce.toString(16) } : null;
      }
      case 'eth_getTransactionCount': {
        const n = params[1] === 'latest' ? w.nonce?.latest : w.nonce?.safe;
        if (n === 'fail') throw new Error('missing trie node');
        return '0x' + (n ?? 0).toString(16);
      }
      case 'eth_getLogs': {
        const f = params[0];
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        return (w.logs ?? [])
          .filter((l) => l.block >= from && l.block <= to)
          .map((l) => transferLog(chain, l, l.tx, l.block))
          .filter(
            (l) =>
              l.topics[1] === f.topics[1] &&
              l.topics[2] === f.topics[2] &&
              l.address === f.address.toLowerCase(),
          );
      }
      case 'eth_call': {
        const r = w.eip1271?.[params[0].to.toLowerCase()];
        if (r === undefined) throw new Error('execution reverted');
        return r;
      }
    }
    throw new Error(`unexpected ${method}`);
  });
  return calls;
}

/** Transação Solana pagando `units` a `receiver` com a `reference`. */
function solTx(
  reference: string,
  units: bigint = PRO_PRICE_UNITS,
  over: {
    err?: unknown;
    receiver?: string;
    payer?: string;
    blockTime?: number;
  } = {},
) {
  const bal = (amount: bigint) => [
    {
      accountIndex: 2,
      mint: USDC[Chain.SOLANA],
      owner: over.receiver ?? SOL_RECEIVER,
      uiTokenAmount: { amount: amount.toString() },
    },
  ];
  return {
    blockTime: over.blockTime ?? Math.floor(Date.now() / 1000),
    transaction: {
      message: {
        accountKeys: [over.payer ?? SOL_PAYER, 'ata', 'ata2', reference],
      },
    },
    meta: {
      err: over.err ?? null,
      preTokenBalances: [],
      postTokenBalances: bal(units),
    },
  };
}

// ─── Montagem ────────────────────────────────────────────────────────────────

function setup(env: Record<string, string | undefined> = {}) {
  const db = new FakeDb();
  const prisma = db.client();
  const config = {
    get: (k: string) =>
      ({
        CRYPTO_RECEIVER_SOLANA: SOL_RECEIVER,
        CRYPTO_RECEIVER_EVM: EVM_RECEIVER,
        ...env,
      })[k],
  };
  const affiliates = { accrueForInvoice: jest.fn(async () => undefined) };
  const events = { emit: jest.fn() };
  const ledger = { recordCryptoPayment: jest.fn(async () => undefined) };
  const svc = new CryptoPaymentsService(
    prisma,
    config as any,
    affiliates as any,
    events as any,
    ledger as any,
  );
  svc.onModuleInit();
  return { svc, db, prisma, affiliates, events, ledger };
}

function row(db: FakeDb, id: string) {
  return db.payments.find((p) => p.id === id)!;
}

/** Assinatura da prova de posse da cobrança pela carteira. */
function prove(id: string, chain: EvmChain, wallet: Wallet = WALLET) {
  return wallet.signMessage(ownershipMessage(id, chain));
}

/** Silencia (e devolve) o logger do serviço num nível. */
function quiet(
  s: ReturnType<typeof setup>,
  level: 'warn' | 'error' | 'log' = 'warn',
) {
  return jest
    .spyOn((s.svc as any).logger, level)
    .mockImplementation(() => undefined);
}

beforeEach(() => {
  rpc.mockReset();
  installRpc();
});

afterEach(() => jest.restoreAllMocks());

// ═════════════════════════════════════════════════════════════════════════════

describe('configuração', () => {
  it('liga Solana + as 6 EVM com as duas carteiras', () => {
    const { svc } = setup();
    expect(svc.options()).toEqual({
      token: 'USDC',
      amount: '100',
      periodDays: 30,
      chains: [Chain.SOLANA, ...EVM_CHAINS],
    });
  });

  it('sem carteira nenhuma: tudo desligado e a verificação nem chama RPC', async () => {
    const { svc } = setup({
      CRYPTO_RECEIVER_SOLANA: undefined,
      CRYPTO_RECEIVER_EVM: undefined,
    });
    expect(svc.options().chains).toEqual([]);
    await svc.sweep();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('endereço Solana inválido desliga só a Solana', () => {
    const { svc } = setup({ CRYPTO_RECEIVER_SOLANA: 'nao-e-base58-0OIl' });
    expect(svc.options().chains).toEqual([...EVM_CHAINS]);
  });

  it('endereço Solana com tamanho errado desliga a Solana', () => {
    const { svc } = setup({
      CRYPTO_RECEIVER_SOLANA: bs58.encode(Buffer.alloc(31, 1)),
    });
    expect(svc.options().chains).not.toContain(Chain.SOLANA);
  });

  it('endereço EVM inválido desliga todas as EVM', () => {
    const { svc } = setup({ CRYPTO_RECEIVER_EVM: '0x123' });
    expect(svc.options().chains).toEqual([Chain.SOLANA]);
  });

  it('endereço EVM com checksum errado é recusado (typo não vira carteira de outro)', () => {
    const bad = EVM_RECEIVER.replace('b7D9', 'B7d9');
    const { svc } = setup({ CRYPTO_RECEIVER_EVM: bad });
    expect(svc.options().chains).toEqual([Chain.SOLANA]);
  });

  it('CRYPTO_EVM_CHAINS restringe as redes e ignora nome desconhecido', () => {
    const { svc } = setup({ CRYPTO_EVM_CHAINS: 'base, arbitrum ,FOO' });
    expect(svc.options().chains).toEqual([
      Chain.SOLANA,
      Chain.BASE,
      Chain.ARBITRUM,
    ]);
  });
});

describe('criar cobrança', () => {
  it('Solana: 100 exatos, reference aleatória de 32 bytes, sem QR/URI', async () => {
    const { svc, db } = setup();
    const view = await svc.create('u1', Chain.SOLANA);
    expect(db.payments[0].amountUnits).toBe(PRO_PRICE_UNITS);
    expect(view).toMatchObject({
      chain: Chain.SOLANA,
      amount: '100',
      token: 'USDC',
      tokenAddress: USDC[Chain.SOLANA],
      tokenDecimals: 6,
      chainId: null,
      receiver: SOL_RECEIVER,
      ownershipMessage: null,
      status: CryptoPaymentStatus.PENDING,
      submittedTxHash: null,
    });
    expect(bs58.decode(view.reference!)).toHaveLength(32);
    expect(view).not.toHaveProperty('qrDataUrl');
    expect(view).not.toHaveProperty('paymentUri');
  });

  it('Solana: duas cobranças nunca repetem a reference', async () => {
    const { svc } = setup();
    const a = await svc.create('u1', Chain.SOLANA);
    const b = await svc.create('u2', Chain.SOLANA);
    expect(a.reference).not.toBe(b.reference);
  });

  it('EVM: 100 exatos, bloco inicial da rede, chain id e mensagem de posse', async () => {
    installRpc({ evm: { ARBITRUM: { head: BigInt(777) } } });
    const { svc, db } = setup();
    const view = await svc.create('u1', Chain.ARBITRUM);
    const r = row(db, view.id);
    expect(r.amountUnits).toBe(PRO_PRICE_UNITS);
    expect(r.fromBlock).toBe(BigInt(777));
    expect(r.reference).toBeNull();
    expect(view).toMatchObject({
      amount: '100',
      receiver: EVM_RECEIVER,
      tokenAddress: EVM.ARBITRUM.usdc,
      tokenDecimals: 6,
      chainId: 42161,
      reference: null,
      ownershipMessage: ownershipMessage(view.id, Chain.ARBITRUM),
    });
  });

  it('BSC: 18 casas e chain id 56', async () => {
    const { svc } = setup();
    const view = await svc.create('u1', Chain.BSC);
    expect(view).toMatchObject({ tokenDecimals: 18, chainId: 56 });
  });

  it('EVM: RPC fora do ar não impede abrir a cobrança (fromBlock fica nulo)', async () => {
    installRpc({ evm: { BASE: { head: BigInt(1), fail: 'eth_blockNumber' } } });
    const s = setup();
    quiet(s);
    const view = await s.svc.create('u1', Chain.BASE);
    expect(row(s.db, view.id).fromBlock).toBeNull();
  });

  it('rede desligada → 400', async () => {
    const { svc } = setup({ CRYPTO_EVM_CHAINS: 'BASE' });
    await expect(svc.create('u1', Chain.BSC)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('cartão ativo renovando → 400 e nada é criado', async () => {
    const { svc, db } = setup();
    db.subscriptions.push({
      userId: 'u1',
      plan: Plan.PRO,
      provider: BillingProvider.STRIPE,
      status: SubscriptionStatus.ACTIVE,
      currentPeriodEnd: new Date(Date.now() + 10 * DAY),
      cancelAtPeriodEnd: false,
    });
    await expect(svc.create('u1', Chain.SOLANA)).rejects.toThrow(
      /active card subscription/,
    );
    expect(db.payments).toHaveLength(0);
  });

  it('cartão já cancelado (acaba no fim do período) → pode pagar em cripto', async () => {
    const s = setup();
    s.db.subscriptions.push({
      userId: 'u1',
      plan: Plan.PRO,
      provider: BillingProvider.STRIPE,
      status: SubscriptionStatus.ACTIVE,
      currentPeriodEnd: new Date(Date.now() + 10 * DAY),
      cancelAtPeriodEnd: true,
    });
    await expect(s.svc.create('u1', Chain.SOLANA)).resolves.toBeDefined();
  });

  it('reaproveita a cobrança aberta da mesma rede (duplo clique = a mesma)', async () => {
    const { svc, db } = setup();
    const a = await svc.create('u1', Chain.BASE);
    const b = await svc.create('u1', Chain.BASE);
    expect(b.id).toBe(a.id);
    expect(db.payments).toHaveLength(1);
  });

  it('não reaproveita cobrança perto de expirar (< 5 min)', async () => {
    const { svc, db } = setup();
    const a = await svc.create('u1', Chain.BASE);
    row(db, a.id).expiresAt = new Date(Date.now() + 60_000);
    const b = await svc.create('u1', Chain.BASE);
    expect(b.id).not.toBe(a.id);
  });

  it('com hash em verificação, devolve ELA mesmo vencida (não oferece pagar de novo)', async () => {
    const { svc, db } = setup();
    const a = await svc.create('u1', Chain.BASE);
    Object.assign(row(db, a.id), {
      submittedTxHash: h(1),
      expiresAt: new Date(Date.now() - DAY),
    });
    const b = await svc.create('u1', Chain.BASE);
    expect(b.id).toBe(a.id);
    expect(b.submittedTxHash).toBe(h(1));
  });

  it('não reaproveita cobrança antiga com centavos únicos (o front agora envia o valor redondo)', async () => {
    const { svc, db } = setup();
    const a = await svc.create('u1', Chain.BASE);
    row(db, a.id).amountUnits = PRO_PRICE_UNITS + BigInt(12_345);
    const b = await svc.create('u1', Chain.BASE);
    expect(b.id).not.toBe(a.id);
    expect(b.amount).toBe('100');
  });

  it('não reaproveita cobrança aberta no preço antigo (50): a nova sai a 100', async () => {
    const { svc, db } = setup();
    const a = await svc.create('u1', Chain.BASE);
    row(db, a.id).amountUnits = BigInt(50_000_000);
    const b = await svc.create('u1', Chain.BASE);
    expect(b.id).not.toBe(a.id);
    expect(b.amount).toBe('100');
    // a antiga continua mostrando (e cobrando) o valor dela
    expect((await svc.get('u1', a.id)).amount).toBe('50');
  });

  it('não reaproveita cobrança de outro usuário nem de outra rede', async () => {
    const { svc } = setup();
    const a = await svc.create('u1', Chain.BASE);
    expect((await svc.create('u2', Chain.BASE)).id).not.toBe(a.id);
    expect((await svc.create('u1', Chain.ARBITRUM)).id).not.toBe(a.id);
  });

  it('máximo de 3 cobranças abertas por usuário', async () => {
    const { svc } = setup();
    await svc.create('u1', Chain.BASE);
    await svc.create('u1', Chain.ARBITRUM);
    await svc.create('u1', Chain.SOLANA);
    await expect(svc.create('u1', Chain.POLYGON)).rejects.toThrow(
      /Too many open payments/,
    );
  });
});

describe('consultar cobrança', () => {
  it('dono vê; outro usuário recebe 404 (não descobre que o id existe)', async () => {
    const { svc } = setup();
    const a = await svc.create('u1', Chain.SOLANA);
    await expect(svc.get('u1', a.id)).resolves.toMatchObject({ id: a.id });
    await expect(svc.get('u2', a.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.get('u1', 'nao-existe')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('creditar', () => {
  async function pending(
    s: ReturnType<typeof setup>,
    chain: Chain = Chain.SOLANA,
    user = 'u1',
  ) {
    const v = await s.svc.create(user, chain as any);
    return { ...row(s.db, v.id) } as any;
  }

  it('primeiro crédito: PRO via CRYPTO por 30 dias, não renova, evento, livro-caixa e comissão', async () => {
    const s = setup();
    const p = await pending(s);
    const t0 = Date.now();
    await expect(s.svc.credit(p, 'sigA', 'payer', Chain.SOLANA)).resolves.toBe(
      true,
    );

    const sub = s.db.subscriptions[0];
    expect(sub).toMatchObject({
      userId: 'u1',
      plan: Plan.PRO,
      provider: BillingProvider.CRYPTO,
      status: SubscriptionStatus.ACTIVE,
      cancelAtPeriodEnd: true,
      canceledAt: null,
      providerSubscriptionId: null,
    });
    expect(
      Math.abs(sub.currentPeriodEnd.getTime() - (t0 + 30 * DAY)),
    ).toBeLessThan(5_000);

    expect(row(s.db, p.id)).toMatchObject({
      status: 'CONFIRMED',
      txHash: 'sigA',
      payer: 'payer',
      chain: Chain.SOLANA,
    });
    expect(s.events.emit).toHaveBeenCalledWith(PLAN_CHANGED_EVENT, {
      userId: 'u1',
    });
    expect(s.ledger.recordCryptoPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountUnits: PRO_PRICE_UNITS, txHash: 'sigA' }),
    );
    expect(s.affiliates.accrueForInvoice).toHaveBeenCalledWith({
      referredUserId: 'u1',
      providerInvoiceId: 'crypto:SOLANA:sigA',
      paidAmountCents: 10_000,
      currency: 'usd',
    });
  });

  it('crédito repetido da mesma cobrança é no-op: sem dias extras, evento ou comissão', async () => {
    const s = setup();
    const p = await pending(s);
    await s.svc.credit(p, 'sigA', 'payer', Chain.SOLANA);
    const end = s.db.subscriptions[0].currentPeriodEnd;
    s.events.emit.mockClear();
    s.affiliates.accrueForInvoice.mockClear();

    await expect(s.svc.credit(p, 'sigA', 'payer', Chain.SOLANA)).resolves.toBe(
      false,
    );
    expect(s.db.subscriptions[0].currentPeriodEnd).toEqual(end);
    expect(s.events.emit).not.toHaveBeenCalled();
    expect(s.affiliates.accrueForInvoice).not.toHaveBeenCalled();
  });

  it('a mesma transação não credita uma SEGUNDA cobrança (P2002) — e nada muda', async () => {
    const s = setup();
    quiet(s);
    const a = await pending(s, Chain.SOLANA, 'u1');
    const b = await pending(s, Chain.SOLANA, 'u2');
    await s.svc.credit(a, 'sigA', 'p', Chain.SOLANA);

    await expect(s.svc.credit(b, 'sigA', 'p', Chain.SOLANA)).resolves.toBe(
      false,
    );
    expect(row(s.db, b.id).status).toBe(CryptoPaymentStatus.PENDING);
    expect(s.db.subscriptions.find((x) => x.userId === 'u2')).toBeUndefined();
  });

  it('renovação antecipada empilha 30 dias sobre o fim atual', async () => {
    const s = setup();
    const t0 = Date.now();
    await s.svc.credit(await pending(s), 'sig1', 'p', Chain.SOLANA);
    await s.svc.credit(await pending(s), 'sig2', 'p', Chain.SOLANA);
    const end = s.db.subscriptions[0].currentPeriodEnd.getTime();
    expect(Math.abs(end - (t0 + 60 * DAY))).toBeLessThan(5_000);
  });

  it('pré-pago vencido: novo pagamento conta de agora, não do fim antigo', async () => {
    const s = setup();
    s.db.subscriptions.push({
      userId: 'u1',
      plan: Plan.PRO,
      provider: BillingProvider.CRYPTO,
      status: SubscriptionStatus.ACTIVE,
      currentPeriodEnd: new Date(Date.now() - 3 * DAY),
      cancelAtPeriodEnd: true,
    });
    const t0 = Date.now();
    await s.svc.credit(await pending(s), 'sig1', 'p', Chain.SOLANA);
    expect(
      Math.abs(
        s.db.subscriptions[0].currentPeriodEnd.getTime() - (t0 + 30 * DAY),
      ),
    ).toBeLessThan(5_000);
  });

  it('cartão cancelado ainda vigente: os dias entram depois do fim do cartão e o customer é preservado', async () => {
    const s = setup();
    const cardEnd = new Date(Date.now() + 10 * DAY);
    s.db.subscriptions.push({
      userId: 'u1',
      plan: Plan.PRO,
      provider: BillingProvider.STRIPE,
      status: SubscriptionStatus.ACTIVE,
      currentPeriodEnd: cardEnd,
      cancelAtPeriodEnd: true,
      providerCustomerId: 'cus_123',
      providerSubscriptionId: 'sub_123',
    });
    await s.svc.credit(await pending(s), 'sig1', 'p', Chain.SOLANA);
    const sub = s.db.subscriptions[0];
    expect(sub.currentPeriodEnd.getTime()).toBe(cardEnd.getTime() + 30 * DAY);
    expect(sub.provider).toBe(BillingProvider.CRYPTO);
    expect(sub.providerCustomerId).toBe('cus_123');
    expect(sub.providerSubscriptionId).toBeNull();
  });

  it('erro no meio da transação: rollback total (cobrança continua PENDING)', async () => {
    const s = setup();
    const p = await pending(s);
    s.prisma.$transaction.mockImplementationOnce(async () => {
      throw new Error('db caiu');
    });
    await expect(s.svc.credit(p, 'sig1', 'p', Chain.SOLANA)).rejects.toThrow(
      'db caiu',
    );
    expect(row(s.db, p.id).status).toBe(CryptoPaymentStatus.PENDING);
    expect(s.db.subscriptions).toHaveLength(0);
    expect(s.affiliates.accrueForInvoice).not.toHaveBeenCalled();
  });

  it('usa isolamento Serializable (dois créditos paralelos não perdem dias)', async () => {
    const s = setup();
    await s.svc.credit(await pending(s), 'sig1', 'p', Chain.SOLANA);
    expect(s.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  });
});

// ─── "Enviei" EVM ───────────────────────────────────────────────────────────

describe('"enviei" EVM — hash + prova de posse', () => {
  const HEAD = BigInt(10_000);
  const MINED = BigInt(9_000); // bem mais que 30 confirmações na Base

  /** Cobrança BASE aberta com o bloco inicial 8.000. */
  async function open(s: ReturnType<typeof setup>, user = 'u1') {
    installRpc({ evm: { BASE: { head: BigInt(8_000) } } });
    return s.svc.create(user, Chain.BASE);
  }

  /** Mundo: a tx `hash` saiu de PAYER, minerada e paga 100 exatos (ou `over`). */
  function paid(
    hash: string,
    over: Partial<EvmWorld> & { transfer?: Transfer; status?: string } = {},
  ) {
    const { transfer, status, ...world } = over;
    return installRpc({
      evm: {
        BASE: {
          head: HEAD,
          receipts: {
            [hash]: { status, block: MINED, transfers: [transfer ?? {}] },
          },
          txs: { [hash]: { from: PAYER, nonce: 5 } },
          ...world,
        },
      },
    });
  }

  it('assinatura válida + recibo confirmado → CONFIRMED na hora, prova e remetente gravados', async () => {
    const s = setup();
    const v = await open(s);
    paid(h(1));
    const out = await s.svc.submit(
      'u1',
      v.id,
      h(1).toUpperCase().replace('0X', '0x'),
      WALLET.address,
      await prove(v.id, Chain.BASE),
    );
    expect(out.status).toBe(CryptoPaymentStatus.CONFIRMED);
    const r = row(s.db, v.id);
    expect(r).toMatchObject({
      txHash: h(1),
      payer: PAYER,
      declaredPayer: PAYER,
      submittedTxHash: h(1),
      submittedFrom: PAYER,
      submittedNonce: 5,
      submittedBlock: HEAD,
    });
    expect(r.payerSignature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(s.db.subscriptions[0].plan).toBe(Plan.PRO);
  });

  it('assinatura de OUTRA carteira → 400 "Wallet signature is invalid." e nada é gravado', async () => {
    const s = setup();
    const v = await open(s);
    paid(h(1));
    await expect(
      s.svc.submit(
        'u1',
        v.id,
        h(1),
        WALLET.address,
        await prove(v.id, Chain.BASE, OTHER_WALLET),
      ),
    ).rejects.toThrow('Wallet signature is invalid.');
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
    expect(row(s.db, v.id).status).toBe(CryptoPaymentStatus.PENDING);
  });

  it('assinatura da mensagem de OUTRA cobrança não serve', async () => {
    const s = setup();
    const v = await open(s);
    paid(h(1));
    const sigOther = await WALLET.signMessage(
      ownershipMessage('pay_outra', Chain.BASE),
    );
    await expect(
      s.svc.submit('u1', v.id, h(1), WALLET.address, sigOther),
    ).rejects.toThrow('Wallet signature is invalid.');
  });

  it('sem assinatura → 400', async () => {
    const s = setup();
    const v = await open(s);
    await expect(
      s.svc.submit('u1', v.id, h(1), WALLET.address),
    ).rejects.toThrow(/signature is required/);
  });

  it('golpe: citar o hash de OUTRA pessoa assinando com a própria carteira → 400, nada creditado', async () => {
    const s = setup();
    const v = await open(s);
    const victim = '0x' + '9'.repeat(40);
    // A tx pública é da vítima; o golpista prova a posse da carteira DELE.
    paid(h(1), {
      txs: { [h(1)]: { from: victim, nonce: 1 } },
      transfer: { from: victim },
    });
    await expect(
      s.svc.submit(
        'u1',
        v.id,
        h(1),
        WALLET.address,
        await prove(v.id, Chain.BASE),
      ),
    ).rejects.toThrow(
      'This transaction was not sent from the connected wallet.',
    );
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
    expect(s.db.subscriptions).toHaveLength(0);
  });

  it('EIP-1271 (carteira-contrato): valor mágico → aceita; outro retorno → 400', async () => {
    const s = setup();
    const v = await open(s);
    const safe = '0x' + '5'.repeat(40);
    // A "assinatura" do Safe não é ECDSA da carteira; quem valida é o contrato.
    const blob = '0x' + 'ab'.repeat(200);
    const calls = paid(h(1), {
      txs: { [h(1)]: { from: safe, nonce: 0 } },
      transfer: { from: safe },
      eip1271: { [safe]: EIP1271_MAGIC + '0'.repeat(56) },
    });
    const out = await s.svc.submit('u1', v.id, h(1), safe, blob);
    expect(out.status).toBe(CryptoPaymentStatus.CONFIRMED);
    expect(calls.some((c) => c.method === 'eth_call')).toBe(true);

    const s2 = setup();
    const v2 = await open(s2);
    installRpc({
      evm: {
        BASE: {
          head: HEAD,
          eip1271: { [safe]: '0xffffffff' + '0'.repeat(56) },
        },
      },
    });
    await expect(s2.svc.submit('u1', v2.id, h(2), safe, blob)).rejects.toThrow(
      'Wallet signature is invalid.',
    );
  });

  it.each([
    ['100.000001', BigInt(100_000_001)],
    ['99.999999', BigInt(99_999_999)],
    ['50 (preço antigo)', BigInt(50_000_000)],
  ])(
    'valor %s → 400 (só 100 exatos), hash descartado e logado como erro',
    async (_l, value) => {
      const s = setup();
      const v = await open(s);
      paid(h(1), { transfer: { value } });
      const err = quiet(s, 'error');
      await expect(
        s.svc.submit(
          'u1',
          v.id,
          h(1),
          WALLET.address,
          await prove(v.id, Chain.BASE),
        ),
      ).rejects.toThrow(/exactly 100 USDC/);
      expect(row(s.db, v.id)).toMatchObject({
        status: CryptoPaymentStatus.PENDING,
        submittedTxHash: null,
        submittedFrom: null,
      });
      expect(err).toHaveBeenCalledWith(expect.stringContaining('WRONG_AMOUNT'));
    },
  );

  it('revertida → 400 e pode pagar de novo', async () => {
    const s = setup();
    const v = await open(s);
    paid(h(1), { status: '0x0' });
    quiet(s);
    await expect(
      s.svc.submit(
        'u1',
        v.id,
        h(1),
        WALLET.address,
        await prove(v.id, Chain.BASE),
      ),
    ).rejects.toThrow(/failed on-chain/);
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
  });

  it('USDC falso / outro destinatário → 400', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    paid(h(1), { transfer: { token: '0x' + '6'.repeat(40) } });
    await expect(
      s.svc.submit(
        'u1',
        v.id,
        h(1),
        WALLET.address,
        await prove(v.id, Chain.BASE),
      ),
    ).rejects.toThrow('This transaction does not pay this charge.');

    const s2 = setup();
    quiet(s2);
    const v2 = await open(s2);
    paid(h(2), { transfer: { to: '0x' + '7'.repeat(40) } });
    await expect(
      s2.svc.submit(
        'u1',
        v2.id,
        h(2),
        WALLET.address,
        await prove(v2.id, Chain.BASE),
      ),
    ).rejects.toThrow('This transaction does not pay this charge.');
  });

  it('confirmações insuficientes → PENDING; o ciclo credita quando aprofunda', async () => {
    const s = setup();
    const v = await open(s);
    installRpc({
      evm: {
        BASE: {
          head: BigInt(9_010),
          receipts: { [h(1)]: { block: BigInt(9_000) } },
          txs: { [h(1)]: { from: PAYER, nonce: 5 } },
        },
      },
    });
    const out = await s.svc.submit(
      'u1',
      v.id,
      h(1),
      WALLET.address,
      await prove(v.id, Chain.BASE),
    );
    expect(out.status).toBe(CryptoPaymentStatus.PENDING);
    expect(out.submittedTxHash).toBe(h(1));

    installRpc({
      evm: {
        BASE: {
          head: BigInt(9_029), // 30 confirmações (9000..9029)
          receipts: { [h(1)]: { block: BigInt(9_000) } },
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).status).toBe(CryptoPaymentStatus.CONFIRMED);
  });

  it('tx ainda invisível → PENDING só com o bloco; o ciclo completa remetente/nonce quando ela aparece', async () => {
    const s = setup();
    const v = await open(s);
    installRpc({ evm: { BASE: { head: HEAD } } });
    await s.svc.submit(
      'u1',
      v.id,
      h(1),
      WALLET.address,
      await prove(v.id, Chain.BASE),
    );
    expect(row(s.db, v.id)).toMatchObject({
      submittedBlock: HEAD,
      submittedFrom: null,
      submittedNonce: null,
    });

    installRpc({
      evm: {
        BASE: { head: HEAD, txs: { [h(1)]: { from: PAYER, nonce: 8 } } },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      submittedFrom: PAYER,
      submittedNonce: 8,
      status: CryptoPaymentStatus.PENDING,
    });
  });

  it('RPC fora do ar no "enviei" → PENDING (não 400); o ciclo tenta de novo', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    const proof = await prove(v.id, Chain.BASE);
    rpc.mockImplementation(async () => {
      throw new Error('down');
    });
    const out = await s.svc.submit('u1', v.id, h(1), WALLET.address, proof);
    expect(out.status).toBe(CryptoPaymentStatus.PENDING);
    expect(out.submittedTxHash).toBe(h(1));
  });

  it('hash que já creditou OUTRA cobrança → 400 TX_ALREADY_USED e esta segue pagável', async () => {
    const s = setup();
    quiet(s);
    const a = await open(s, 'u1');
    const b = await open(s, 'u2');
    paid(h(1));
    await s.svc.submit(
      'u1',
      a.id,
      h(1),
      WALLET.address,
      await prove(a.id, Chain.BASE),
    );
    expect(row(s.db, a.id).status).toBe(CryptoPaymentStatus.CONFIRMED);

    await expect(
      s.svc.submit(
        'u2',
        b.id,
        h(1),
        WALLET.address,
        await prove(b.id, Chain.BASE),
      ),
    ).rejects.toThrow(/already used/);
    expect(row(s.db, b.id)).toMatchObject({
      status: CryptoPaymentStatus.PENDING,
      submittedTxHash: null,
    });
  });

  it('hash mal formado → 400; cobrança de outro usuário → 404', async () => {
    const s = setup();
    const v = await open(s);
    const proof = await prove(v.id, Chain.BASE);
    await expect(
      s.svc.submit('u1', v.id, '0x1234', WALLET.address, proof),
    ).rejects.toThrow('Invalid transaction hash.');
    await expect(
      s.svc.submit('u2', v.id, h(1), WALLET.address, proof),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('já existe OUTRO hash em verificação → 400; o mesmo hash de novo é idempotente', async () => {
    const s = setup();
    const v = await open(s);
    installRpc({ evm: { BASE: { head: HEAD } } });
    const proof = await prove(v.id, Chain.BASE);
    await s.svc.submit('u1', v.id, h(1), WALLET.address, proof);
    await expect(
      s.svc.submit('u1', v.id, h(2), WALLET.address, proof),
    ).rejects.toThrow('A payment for this charge is already being confirmed.');
    await expect(
      s.svc.submit('u1', v.id, h(1), WALLET.address, proof),
    ).resolves.toMatchObject({ submittedTxHash: h(1) });
  });

  it('clicar "enviei" de novo em menos de 10s não repete a consulta on-chain', async () => {
    const s = setup();
    const v = await open(s);
    const calls = installRpc({ evm: { BASE: { head: HEAD } } });
    const proof = await prove(v.id, Chain.BASE);
    await s.svc.submit('u1', v.id, h(1), WALLET.address, proof);
    const receipts = () =>
      calls.filter((c) => c.method === 'eth_getTransactionReceipt').length;
    const before = receipts();
    await s.svc.submit('u1', v.id, h(1), WALLET.address, proof);
    expect(receipts()).toBe(before);
  });

  it('cobrança já paga: devolve como está, sem regravar nada', async () => {
    const s = setup();
    const v = await open(s);
    paid(h(1));
    const proof = await prove(v.id, Chain.BASE);
    await s.svc.submit('u1', v.id, h(1), WALLET.address, proof);
    const out = await s.svc.submit('u1', v.id, h(2), WALLET.address, proof);
    expect(out).toMatchObject({
      status: CryptoPaymentStatus.CONFIRMED,
      txHash: h(1),
    });
  });
});

// ─── "Enviei" Solana ─────────────────────────────────────────────────────────

describe('"enviei" Solana — assinatura + reference', () => {
  const open = (s: ReturnType<typeof setup>) =>
    s.svc.create('u1', Chain.SOLANA);

  it('100 exatos com a reference, da carteira conectada → CONFIRMED (sem prova de posse)', async () => {
    const s = setup();
    const v = await open(s);
    const calls = installRpc({ solana: { [sig(1)]: solTx(v.reference!) } });
    const out = await s.svc.submit('u1', v.id, sig(1), SOL_PAYER);
    expect(out.status).toBe(CryptoPaymentStatus.CONFIRMED);
    expect(row(s.db, v.id)).toMatchObject({ txHash: sig(1), payer: SOL_PAYER });
    // pede `finalized` (não credita o que ainda pode sumir)
    expect(
      calls.find((c) => c.method === 'getTransaction')!.params[1].commitment,
    ).toBe('finalized');
  });

  it.each([
    ['100.000001', BigInt(100_000_001)],
    ['99.999999', BigInt(99_999_999)],
    ['50 (preço antigo)', BigInt(50_000_000)],
  ])('valor %s → 400 e hash descartado', async (_l, units) => {
    const s = setup();
    const v = await open(s);
    installRpc({ solana: { [sig(1)]: solTx(v.reference!, units) } });
    quiet(s, 'error');
    await expect(s.svc.submit('u1', v.id, sig(1), SOL_PAYER)).rejects.toThrow(
      /exactly 100 USDC/,
    );
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
  });

  it('cobrança aberta a 50 antes da troca de preço: paga com 50 → CONFIRMED, livro-caixa e comissão sobre 50', async () => {
    const s = setup();
    const v = await open(s);
    row(s.db, v.id).amountUnits = BigInt(50_000_000);
    installRpc({
      solana: { [sig(1)]: solTx(v.reference!, BigInt(50_000_000)) },
    });
    const out = await s.svc.submit('u1', v.id, sig(1), SOL_PAYER);
    expect(out).toMatchObject({
      status: CryptoPaymentStatus.CONFIRMED,
      amount: '50',
    });
    expect(s.ledger.recordCryptoPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountUnits: BigInt(50_000_000) }),
    );
    expect(s.affiliates.accrueForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ paidAmountCents: 5_000 }),
    );
  });

  it('cobrança aberta a 50 e paga com 100 → 400 citando o valor DELA (50)', async () => {
    const s = setup();
    const v = await open(s);
    row(s.db, v.id).amountUnits = BigInt(50_000_000);
    installRpc({ solana: { [sig(1)]: solTx(v.reference!, PRO_PRICE_UNITS) } });
    quiet(s, 'error');
    await expect(s.svc.submit('u1', v.id, sig(1), SOL_PAYER)).rejects.toThrow(
      /exactly 50 USDC/,
    );
  });

  it('sem a reference desta cobrança (tx de outra pessoa) → 400', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    installRpc({
      solana: { [sig(1)]: solTx('OutraRef111111111111111111111111') },
    });
    await expect(s.svc.submit('u1', v.id, sig(1), SOL_PAYER)).rejects.toThrow(
      'This transaction does not pay this charge.',
    );
  });

  it('pago por outra carteira → 400', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    installRpc({
      solana: {
        [sig(1)]: solTx(v.reference!, PRO_PRICE_UNITS, {
          payer: bs58.encode(Buffer.alloc(32, 8)),
        }),
      },
    });
    await expect(s.svc.submit('u1', v.id, sig(1), SOL_PAYER)).rejects.toThrow(
      'This transaction was not sent from the connected wallet.',
    );
  });

  it('anterior à cobrança → 400', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    installRpc({
      solana: {
        [sig(1)]: solTx(v.reference!, PRO_PRICE_UNITS, {
          blockTime: Math.floor(Date.now() / 1000) - 3600,
        }),
      },
    });
    await expect(s.svc.submit('u1', v.id, sig(1), SOL_PAYER)).rejects.toThrow(
      'This transaction is older than this charge.',
    );
  });

  it('assinatura mal formada → 400', async () => {
    const s = setup();
    const v = await open(s);
    await expect(s.svc.submit('u1', v.id, h(1), SOL_PAYER)).rejects.toThrow(
      'Invalid transaction signature.',
    );
  });

  it('ainda não finalizada → PENDING; nunca aparece em 5 min → descartada', async () => {
    const s = setup();
    quiet(s);
    const v = await open(s);
    installRpc();
    const out = await s.svc.submit('u1', v.id, sig(1), SOL_PAYER);
    expect(out.status).toBe(CryptoPaymentStatus.PENDING);

    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(sig(1));

    row(s.db, v.id).submittedAt = new Date(
      Date.now() - SOLANA_NOT_FOUND_DROP_MS - 1000,
    );
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.PENDING,
      submittedTxHash: null,
    });
  });
});

// ─── Speed up / cancel (EVM) ────────────────────────────────────────────────

describe('transação substituída (speed up / cancel)', () => {
  const HEAD = BigInt(20_000);
  const SUBMITTED = BigInt(19_000);

  /** Cobrança BASE com hash h(1) já informado, visto na mempool (nonce 5). */
  async function submitted(
    s: ReturnType<typeof setup>,
    over: Record<string, unknown> = {},
  ) {
    installRpc({ evm: { BASE: { head: BigInt(18_000) } } });
    const v = await s.svc.create('u1', Chain.BASE);
    Object.assign(row(s.db, v.id), {
      submittedTxHash: h(1),
      submittedAt: new Date(Date.now() - 2 * MIN),
      submittedFrom: PAYER,
      submittedNonce: 5,
      submittedBlock: SUBMITTED,
      declaredPayer: PAYER,
      ...over,
    });
    return v;
  }

  it('speed up: original sumiu, nonce usado, substituta paga 100 → credita com o hash DA SUBSTITUTA', async () => {
    const s = setup();
    quiet(s, 'log');
    const v = await submitted(s);
    installRpc({
      evm: {
        BASE: {
          head: HEAD,
          nonce: { latest: 6, safe: 6 },
          logs: [{ block: BigInt(19_010), tx: h(2) }],
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.CONFIRMED,
      txHash: h(2),
      payer: PAYER,
    });
  });

  it('cancel: nonce usado (confirmado) e NENHUM Transfer de 100 → descarta (pode pagar de novo)', async () => {
    const s = setup();
    quiet(s);
    const v = await submitted(s);
    installRpc({
      evm: { BASE: { head: HEAD, nonce: { latest: 6, safe: 6 }, logs: [] } },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.PENDING,
      submittedTxHash: null,
      submittedFrom: null,
      submittedNonce: null,
      submittedBlock: null,
    });
    // e a cobrança volta a ser reaproveitável
    expect((await s.svc.create('u1', Chain.BASE)).id).toBe(v.id);
  });

  it('nonce usado mas ainda sem confirmações: não descarta', async () => {
    const s = setup();
    const v = await submitted(s);
    installRpc({
      evm: { BASE: { head: HEAD, nonce: { latest: 6, safe: 5 }, logs: [] } },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(h(1));
  });

  it('nó sem estado histórico do nonce: não descarta por esta via', async () => {
    const s = setup();
    quiet(s);
    const v = await submitted(s);
    installRpc({
      evm: {
        BASE: { head: HEAD, nonce: { latest: 6, safe: 'fail' }, logs: [] },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(h(1));
  });

  it('presa na mempool: NÃO descarta nem depois de horas, e não varre logs', async () => {
    const s = setup();
    const v = await submitted(s, {
      submittedAt: new Date(Date.now() - 3 * 60 * MIN),
    });
    const calls = installRpc({
      evm: {
        BASE: {
          head: HEAD,
          txs: { [h(1)]: { from: PAYER, nonce: 5 } },
          nonce: { latest: 5 },
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(h(1));
    expect(calls.some((c) => c.method === 'eth_getLogs')).toBe(false);
  });

  it('presa há muito tempo é re-verificada espaçada (a cada 5 min), não todo ciclo', async () => {
    const s = setup();
    const v = await submitted(s, {
      submittedAt: new Date(Date.now() - 3 * 60 * MIN),
      checkedAt: new Date(Date.now() - MIN),
    });
    const calls = installRpc({
      evm: {
        BASE: { head: HEAD, txs: { [h(1)]: { from: PAYER, nonce: 5 } } },
      },
    });
    await s.svc.sweep();
    expect(calls).toHaveLength(0);
    row(s.db, v.id).checkedAt = new Date(Date.now() - 6 * MIN);
    await s.svc.sweep();
    expect(calls.length).toBeGreaterThan(0);
  });

  it('substituta com valor diferente de 100 NÃO credita', async () => {
    const s = setup();
    const v = await submitted(s);
    installRpc({
      evm: {
        BASE: {
          head: HEAD,
          nonce: { latest: 6, safe: 5 },
          logs: [
            { block: BigInt(19_010), tx: h(2), value: BigInt(100_000_001) },
          ],
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.PENDING,
      txHash: null,
    });
  });

  it('Transfer de OUTRA carteira NÃO credita (a busca filtra pela carteira provada)', async () => {
    const s = setup();
    const v = await submitted(s);
    installRpc({
      evm: {
        BASE: {
          head: HEAD,
          nonce: { latest: 6, safe: 5 },
          logs: [
            { block: BigInt(19_010), tx: h(2), from: '0x' + '9'.repeat(40) },
          ],
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).status).toBe(CryptoPaymentStatus.PENDING);
  });

  it('pula a transferência que já creditou outra cobrança e usa a próxima', async () => {
    const s = setup();
    quiet(s, 'log');
    const v = await submitted(s);
    s.db.payments.push({
      id: 'antiga',
      userId: 'u1',
      chain: Chain.BASE,
      status: CryptoPaymentStatus.CONFIRMED,
      txHash: h(2),
      amountUnits: PRO_PRICE_UNITS,
      createdAt: new Date(Date.now() - DAY),
    });
    installRpc({
      evm: {
        BASE: {
          head: HEAD,
          nonce: { latest: 6, safe: 6 },
          logs: [
            { block: BigInt(19_005), tx: h(2) },
            { block: BigInt(19_010), tx: h(3) },
          ],
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.CONFIRMED,
      txHash: h(3),
    });
  });

  it('nunca vista: busca e espera até 30 min; depois descarta (se nada chegou)', async () => {
    const s = setup();
    quiet(s);
    const v = await submitted(s, { submittedFrom: null, submittedNonce: null });
    const calls = installRpc({ evm: { BASE: { head: HEAD, logs: [] } } });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(h(1));
    expect(calls.some((c) => c.method === 'eth_getLogs')).toBe(true);

    row(s.db, v.id).submittedAt = new Date(
      Date.now() - NEVER_SEEN_DROP_MS - 1000,
    );
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
  });

  it('nunca vista mas o dinheiro chegou: a busca credita ANTES de descartar', async () => {
    const s = setup();
    quiet(s, 'log');
    const v = await submitted(s, {
      submittedFrom: null,
      submittedNonce: null,
      submittedAt: new Date(Date.now() - NEVER_SEEN_DROP_MS - 1000),
    });
    installRpc({
      evm: {
        BASE: { head: HEAD, logs: [{ block: BigInt(19_100), tx: h(4) }] },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id)).toMatchObject({
      status: CryptoPaymentStatus.CONFIRMED,
      txHash: h(4),
    });
  });

  it('vista, sumiu, nonce livre: segura até a válvula de 24h', async () => {
    const s = setup();
    quiet(s);
    const v = await submitted(s, {
      submittedAt: new Date(Date.now() - 2 * 60 * MIN),
    });
    installRpc({
      evm: { BASE: { head: HEAD, nonce: { latest: 5 }, logs: [] } },
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBe(h(1));

    Object.assign(row(s.db, v.id), {
      submittedAt: new Date(Date.now() - SEEN_THEN_GONE_DROP_MS - 1000),
      checkedAt: null,
    });
    await s.svc.sweep();
    expect(row(s.db, v.id).submittedTxHash).toBeNull();
  });

  it('a busca é LIMITADA: perto do envio, só blocos confirmados, poucas páginas, filtro dirigido', async () => {
    const s = setup();
    await submitted(s, { submittedBlock: BigInt(1_000) });
    const calls = installRpc({
      evm: {
        BASE: {
          head: BigInt(10_000_000),
          nonce: { latest: 6, safe: 5 },
          logs: [],
        },
      },
    });
    await s.svc.sweep();
    const pages = calls.filter((c) => c.method === 'eth_getLogs');
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.length).toBeLessThanOrEqual(REPLACEMENT_MAX_CHUNKS);
    const from = BigInt(pages[0].params[0].fromBlock);
    const to = BigInt(pages[pages.length - 1].params[0].toBlock);
    expect(to - from + BigInt(1)).toBeLessThanOrEqual(
      BigInt(EVM.BASE.logChunk * REPLACEMENT_MAX_CHUNKS),
    );
    expect(to).toBeLessThanOrEqual(BigInt(10_000_000) - BigInt(30));
    expect(pages[0].params[0]).toMatchObject({
      address: EVM.BASE.usdc,
      topics: [TRANSFER_TOPIC, addressTopic(PAYER), addressTopic(EVM_RECEIVER)],
    });
  });
});

// ─── Ciclo ──────────────────────────────────────────────────────────────────

describe('ciclo de re-verificação', () => {
  it('cobranças abertas SEM hash informado não gastam RPC nenhum', async () => {
    const s = setup();
    await s.svc.create('u1', Chain.SOLANA);
    await s.svc.create('u1', Chain.BASE);
    const calls = installRpc();
    await s.svc.sweep();
    expect(calls).toHaveLength(0);
  });

  it('sem hash e com mais de 24h vira EXPIRED; com hash, não', async () => {
    const s = setup();
    const a = await s.svc.create('u1', Chain.SOLANA);
    const b = await s.svc.create('u2', Chain.SOLANA);
    const old = new Date(Date.now() - DETECTION_WINDOW_MS - 1000);
    row(s.db, a.id).createdAt = old;
    Object.assign(row(s.db, b.id), {
      createdAt: old,
      submittedTxHash: sig(1),
      submittedAt: new Date(),
      declaredPayer: SOL_PAYER,
    });
    installRpc();
    await s.svc.sweep();
    expect(row(s.db, a.id).status).toBe(CryptoPaymentStatus.EXPIRED);
    expect(row(s.db, b.id).status).toBe(CryptoPaymentStatus.PENDING);
  });

  it('cobrança paga NÃO vira EXPIRED depois', async () => {
    const s = setup();
    const v = await s.svc.create('u1', Chain.SOLANA);
    const r = row(s.db, v.id);
    await s.svc.credit({ ...r } as any, 'sig', 'p', Chain.SOLANA);
    r.createdAt = new Date(Date.now() - DETECTION_WINDOW_MS - 1000);
    await s.svc.sweep();
    expect(r.status).toBe(CryptoPaymentStatus.CONFIRMED);
  });

  it('RPC da Solana fora do ar não impede as EVM', async () => {
    const s = setup();
    quiet(s);
    const sol = await s.svc.create('u1', Chain.SOLANA);
    Object.assign(row(s.db, sol.id), {
      submittedTxHash: sig(1),
      submittedAt: new Date(),
      declaredPayer: SOL_PAYER,
    });
    installRpc({ evm: { BASE: { head: BigInt(8_000) } } });
    const evm = await s.svc.create('u2', Chain.BASE);
    Object.assign(row(s.db, evm.id), {
      submittedTxHash: h(1),
      submittedAt: new Date(),
      declaredPayer: PAYER,
    });
    installRpc({
      solanaFail: true,
      evm: {
        BASE: {
          head: BigInt(10_000),
          receipts: { [h(1)]: { block: BigInt(9_000) } },
        },
      },
    });
    await s.svc.sweep();
    expect(row(s.db, evm.id).status).toBe(CryptoPaymentStatus.CONFIRMED);
    expect(row(s.db, sol.id).status).toBe(CryptoPaymentStatus.PENDING);
  });

  it('duas varreduras simultâneas: a segunda sai sem fazer nada', async () => {
    const s = setup();
    const v = await s.svc.create('u1', Chain.SOLANA);
    Object.assign(row(s.db, v.id), {
      submittedTxHash: sig(1),
      submittedAt: new Date(),
      declaredPayer: SOL_PAYER,
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let txCalls = 0;
    rpc.mockImplementation(async (_url: string, method: string) => {
      if (method === 'getTransaction') {
        txCalls++;
        await gate;
      }
      return null as any;
    });
    const first = s.svc.sweep();
    await new Promise((r) => setImmediate(r));
    await s.svc.sweep(); // entra enquanto a primeira está presa no RPC
    release();
    await first;
    expect(txCalls).toBe(1);
  });

  it('uma exceção inesperada não deixa a varredura travada para sempre', async () => {
    const s = setup();
    await s.svc.create('u1', Chain.SOLANA);
    s.prisma.cryptoPayment.updateMany = jest.fn(async () => {
      throw new Error('db caiu');
    });
    quiet(s, 'error');
    await expect(s.svc.sweep()).resolves.toBeUndefined();
    expect((s.svc as any).sweeping).toBe(false);
  });
});

// ─── Blockhash Solana ───────────────────────────────────────────────────────

describe('blockhash Solana (para o front montar a transação)', () => {
  it('devolve blockhash + altura e cacheia por 5s (várias chamadas = 1 RPC)', async () => {
    const s = setup();
    const calls = installRpc();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const a = await s.svc.solanaBlockhash();
    const b = await s.svc.solanaBlockhash();
    expect(a).toEqual({ blockhash: 'BH1', lastValidBlockHeight: 99 });
    expect(b).toEqual(a);
    expect(calls.filter((c) => c.method === 'getLatestBlockhash')).toHaveLength(
      1,
    );
    expect(calls[0].params).toEqual([{ commitment: 'confirmed' }]);

    now.mockReturnValue(1_005_000);
    expect((await s.svc.solanaBlockhash()).blockhash).toBe('BH2');
  });

  it('erro de RPC → 400 e NÃO fica em cache', async () => {
    const s = setup();
    quiet(s);
    installRpc({ solanaFail: true });
    await expect(s.svc.solanaBlockhash()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    installRpc();
    await expect(s.svc.solanaBlockhash()).resolves.toMatchObject({
      blockhash: 'BH1',
    });
  });

  it('Solana desligada → 400 sem chamar RPC', async () => {
    const s = setup({ CRYPTO_RECEIVER_SOLANA: undefined });
    const calls = installRpc();
    await expect(s.svc.solanaBlockhash()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(calls).toHaveLength(0);
  });
});
