import { Keypair, SystemProgram } from '@solana/web3.js';
import {
  JITO_TIP_ACCOUNTS,
  PROGRAMS,
  ResolvedIx,
  ResolvedMessage,
  checkSimulation,
  checkSwapTx,
  checkWithdrawalTx,
  wsolAta,
} from './tx-policy';

const wallet = Keypair.generate().publicKey.toBase58();
const attacker = Keypair.generate().publicKey.toBase58();
const mint = Keypair.generate().publicKey.toBase58();
const tip = [...JITO_TIP_ACCOUNTS][0];
const policy = { wallet, maxTipLamports: 1_000_000, maxPriorityLamports: 10_000_000 };

const transfer = (from: string, to: string, lamports: number | bigint): ResolvedIx => {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return { programId: PROGRAMS.system, accounts: [from, to], data };
};
const cuPrice = (micro: number): ResolvedIx => {
  const d = Buffer.alloc(9);
  d[0] = 3;
  d.writeBigUInt64LE(BigInt(micro), 1);
  return { programId: PROGRAMS.computeBudget, accounts: [], data: d };
};
const cuLimit = (units: number): ResolvedIx => {
  const d = Buffer.alloc(5);
  d[0] = 2;
  d.writeUInt32LE(units, 1);
  return { programId: PROGRAMS.computeBudget, accounts: [], data: d };
};
const jup: ResolvedIx = { programId: PROGRAMS.jupiter, accounts: [wallet], data: Buffer.from([1, 2, 3]) };
const ataCreate: ResolvedIx = {
  programId: PROGRAMS.ata,
  accounts: [wallet, wsolAta(wallet), wallet, mint, PROGRAMS.system, PROGRAMS.token],
  data: Buffer.from([1]),
};
const syncNative: ResolvedIx = { programId: PROGRAMS.token, accounts: [wsolAta(wallet)], data: Buffer.from([17]) };
const close = (dest: string): ResolvedIx => ({
  programId: PROGRAMS.token,
  accounts: [wsolAta(wallet), dest, wallet],
  data: Buffer.from([9]),
});

const msg = (instructions: ResolvedIx[], over: Partial<ResolvedMessage> = {}): ResolvedMessage => ({
  feePayer: wallet,
  numRequiredSignatures: 1,
  instructions,
  ...over,
});

/** Formato típico de compra do Jupiter: budget, ATA, wrap, swap, unwrap, gorjeta. */
const typicalBuy = () => [
  cuLimit(400_000),
  cuPrice(10_000),
  ataCreate,
  transfer(wallet, wsolAta(wallet), 500_000_000),
  syncNative,
  jup,
  close(wallet),
  transfer(wallet, tip, 100_000),
];

describe('checkSwapTx', () => {
  it('aceita a compra típica do Jupiter', () => {
    expect(checkSwapTx(msg(typicalBuy()), policy)).toEqual({ ok: true });
  });

  it('recusa transfer de SOL para terceiro (dreno)', () => {
    expect(checkSwapTx(msg([...typicalBuy(), transfer(wallet, attacker, 1)]), policy)).toEqual({
      ok: false,
      reason: 'transfer_to_foreign',
    });
  });

  it('recusa fee payer diferente e assinante extra', () => {
    expect(checkSwapTx(msg(typicalBuy(), { feePayer: attacker }), policy)).toMatchObject({ reason: 'fee_payer_not_wallet' });
    expect(checkSwapTx(msg(typicalBuy(), { numRequiredSignatures: 2 }), policy)).toMatchObject({ reason: 'extra_signers' });
  });

  it('recusa programa fora da lista', () => {
    const evil: ResolvedIx = { programId: attacker, accounts: [], data: Buffer.from([0]) };
    expect(checkSwapTx(msg([...typicalBuy(), evil]), policy)).toMatchObject({ reason: `program_not_allowed:${attacker}` });
  });

  it('recusa SetAuthority/Approve/Transfer de token no topo e close para terceiro', () => {
    for (const kind of [3, 4, 6, 12]) {
      const ix: ResolvedIx = { programId: PROGRAMS.token, accounts: [wallet], data: Buffer.from([kind]) };
      expect(checkSwapTx(msg([...typicalBuy(), ix]), policy)).toMatchObject({ reason: `token_ix_not_allowed:${kind}` });
    }
    expect(checkSwapTx(msg([...typicalBuy().slice(0, 6), close(attacker)]), policy)).toMatchObject({
      reason: 'close_to_foreign',
    });
  });

  it('recusa gorjeta e prioridade acima do teto', () => {
    expect(checkSwapTx(msg([...typicalBuy(), transfer(wallet, tip, 2_000_000)]), policy)).toMatchObject({
      reason: 'tip_above_cap',
    });
    // 1_000_000 µlamports × 400k CU = 400_000 lamports… com 100M µlamports = 40M lamports > 10M
    expect(checkSwapTx(msg([cuLimit(400_000), cuPrice(100_000_000), jup]), policy)).toMatchObject({
      reason: 'priority_above_cap',
    });
  });

  it('recusa ATA criada para outro dono e tx sem swap', () => {
    const foreign: ResolvedIx = { ...ataCreate, accounts: [wallet, wsolAta(attacker), attacker, mint] };
    expect(checkSwapTx(msg([foreign, jup]), policy)).toMatchObject({ reason: 'ata_foreign_owner' });
    expect(checkSwapTx(msg([cuPrice(1)]), policy)).toMatchObject({ reason: 'no_swap' });
  });

  it('recusa instrução do System que não é transfer (ex.: assign)', () => {
    const assign = SystemProgram.assign({
      accountPubkey: Keypair.generate().publicKey,
      programId: Keypair.generate().publicKey,
    });
    const ix: ResolvedIx = { programId: PROGRAMS.system, accounts: [wallet], data: assign.data };
    expect(checkSwapTx(msg([...typicalBuy(), ix]), policy)).toMatchObject({ reason: 'system_not_transfer' });
  });
});

describe('checkWithdrawalTx', () => {
  const to = Keypair.generate().publicKey.toBase58();
  const p = { wallet, to, lamports: BigInt(1_500_000_000) };

  it('aceita um transfer exato para o endereço verificado', () => {
    expect(checkWithdrawalTx(msg([cuPrice(1000), transfer(wallet, to, BigInt(1_500_000_000))]), p)).toEqual({ ok: true });
  });
  it('recusa destino, valor ou quantidade diferentes', () => {
    expect(checkWithdrawalTx(msg([transfer(wallet, attacker, BigInt(1_500_000_000))]), p)).toMatchObject({
      reason: 'withdrawal_wrong_accounts',
    });
    expect(checkWithdrawalTx(msg([transfer(wallet, to, BigInt(1))]), p)).toMatchObject({ reason: 'withdrawal_wrong_amount' });
    expect(
      checkWithdrawalTx(msg([transfer(wallet, to, BigInt(1_500_000_000)), transfer(wallet, to, BigInt(1_500_000_000))]), p),
    ).toMatchObject({ reason: 'withdrawal_transfer_count' });
    expect(checkWithdrawalTx(msg([jup]), p)).toMatchObject({ reason: 'withdrawal_ix_not_allowed' });
  });
});

describe('checkSimulation', () => {
  it('aceita gasto dentro do plano e recusa dreno escondido no swap', () => {
    const base = { preLamports: 10e9, spendLamports: 0.5e9, maxFeesLamports: 0.01e9 };
    expect(checkSimulation({ ...base, postLamports: 9.49e9 })).toEqual({ ok: true });
    expect(checkSimulation({ ...base, postLamports: 2e9 })).toEqual({ ok: false, reason: 'simulation_overspend' });
  });
});
