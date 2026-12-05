import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { JupBuild, JupInstruction } from './jupiter.client';
import { assembleSwap, assembleTransfer, resolveMessage } from './swap-builder';
import { JITO_TIP_ACCOUNTS, PROGRAMS, checkSwapTx, checkWithdrawalTx } from './tx-policy';

const wallet = Keypair.generate();
const W = wallet.publicKey;
const pool = Keypair.generate().publicKey.toBase58();
const blockhash = Keypair.generate().publicKey.toBase58();
const tipAccount = new PublicKey([...JITO_TIP_ACCOUNTS][0]);

const swapIx: JupInstruction = {
  programId: PROGRAMS.jupiter,
  accounts: [
    { pubkey: W.toBase58(), isSigner: true, isWritable: true },
    { pubkey: pool, isSigner: false, isWritable: true },
  ],
  data: Buffer.from([7, 7, 7]).toString('base64'),
};

const build = (over: Partial<JupBuild> = {}): JupBuild => ({
  inAmount: '500000000',
  outAmount: '123456',
  otherAmountThreshold: '120000',
  computeBudgetInstructions: [],
  setupInstructions: [],
  swapInstruction: swapIx,
  cleanupInstruction: null,
  otherInstructions: [],
  addressesByLookupTableAddress: null,
  ...over,
});

const policy = { wallet: W.toBase58(), maxTipLamports: 1_000_000, maxPriorityLamports: 10_000_000 };

describe('assembleSwap + resolveMessage', () => {
  it('a tx montada passa na política (o que é assinado é o que foi validado)', () => {
    const tx = assembleSwap({
      build: build(),
      wallet: W,
      priorityLamports: 8_000_000,
      tip: { account: tipAccount, lamports: 100_000 },
      blockhash,
      alts: [],
    });
    const resolved = resolveMessage(tx.message as never, []);
    expect(resolved.feePayer).toBe(W.toBase58());
    expect(resolved.instructions.map((i) => i.programId)).toEqual([
      PROGRAMS.computeBudget,
      PROGRAMS.computeBudget,
      PROGRAMS.jupiter,
      PROGRAMS.system,
    ]);
    expect(checkSwapTx(resolved, policy)).toEqual({ ok: true });
  });

  it('instrução maliciosa vinda do Jupiter é pega depois de compilar', () => {
    const drain = SystemProgram.transfer({
      fromPubkey: W,
      toPubkey: Keypair.generate().publicKey,
      lamports: 5_000_000_000,
    });
    const evil: JupInstruction = {
      programId: drain.programId.toBase58(),
      accounts: drain.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
      data: drain.data.toString('base64'),
    };
    const tx = assembleSwap({
      build: build({ setupInstructions: [evil] }),
      wallet: W,
      priorityLamports: 1000,
      tip: null,
      blockhash,
      alts: [],
    });
    expect(checkSwapTx(resolveMessage(tx.message as never, []), policy)).toEqual({
      ok: false,
      reason: 'transfer_to_foreign',
    });
  });

  it('segundo assinante exigido pelo Jupiter é recusado', () => {
    const other = Keypair.generate().publicKey.toBase58();
    const tx = assembleSwap({
      build: build({
        swapInstruction: { ...swapIx, accounts: [...swapIx.accounts, { pubkey: other, isSigner: true, isWritable: false }] },
      }),
      wallet: W,
      priorityLamports: 1000,
      tip: null,
      blockhash,
      alts: [],
    });
    expect(checkSwapTx(resolveMessage(tx.message as never, []), policy)).toMatchObject({ reason: 'extra_signers' });
  });
});

describe('assembleTransfer', () => {
  it('saque montado passa na política de saque', () => {
    const to = Keypair.generate().publicKey;
    const tx = assembleTransfer({ wallet: W, to, lamports: BigInt(1_000_000), priorityLamports: 5000, blockhash });
    expect(
      checkWithdrawalTx(resolveMessage(tx.message as never, []), {
        wallet: W.toBase58(),
        to: to.toBase58(),
        lamports: BigInt(1_000_000),
      }),
    ).toEqual({ ok: true });
  });
});
