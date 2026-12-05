import { Keypair, PublicKey } from '@solana/web3.js';
import { assembleDelivery, resolveMessage } from './swap-builder';
import {
  DLN_SOURCE_PROGRAM,
  PROGRAMS,
  ResolvedIx,
  ResolvedMessage,
  ataOf,
  checkBridgeTx,
  checkDeliveryTx,
  checkTreasurySimulation,
  wsolAta,
} from './tx-policy';

const treasury = Keypair.generate().publicKey;
const user = Keypair.generate().publicKey;
const attacker = Keypair.generate().publicKey.toBase58();
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const blockhash = Keypair.generate().publicKey.toBase58();

const delivery = (mint: string | null, amount: bigint) =>
  resolveMessage(
    assembleDelivery({
      wallet: treasury,
      to: user,
      mint: mint ? new PublicKey(mint) : null,
      amount,
      decimals: 6,
      priorityLamports: 5_000,
      blockhash,
    }).message as never,
    [],
  );

describe('checkDeliveryTx (tx montada por nós)', () => {
  const T = treasury.toBase58();
  const U = user.toBase58();

  it('aceita SOL e token no valor e destino exatos', () => {
    expect(checkDeliveryTx(delivery(null, BigInt(5_000_000)), { wallet: T, to: U, amount: BigInt(5_000_000), mint: null })).toEqual({ ok: true });
    expect(checkDeliveryTx(delivery(USDT, BigInt(99_500_000)), { wallet: T, to: U, amount: BigInt(99_500_000), mint: USDT })).toEqual({ ok: true });
  });

  it('recusa outro valor, outro destino ou outro mint', () => {
    const msg = delivery(USDT, BigInt(99_500_000));
    expect(checkDeliveryTx(msg, { wallet: T, to: U, amount: BigInt(1), mint: USDT }).ok).toBe(false);
    expect(checkDeliveryTx(msg, { wallet: T, to: attacker, amount: BigInt(99_500_000), mint: USDT }).ok).toBe(false);
    expect(checkDeliveryTx(delivery(null, BigInt(5)), { wallet: T, to: attacker, amount: BigInt(5), mint: null }).ok).toBe(false);
  });

  it('recusa instrução a mais (dois envios)', () => {
    const msg = delivery(null, BigInt(5));
    const doubled: ResolvedMessage = { ...msg, instructions: [...msg.instructions, msg.instructions[msg.instructions.length - 1]] };
    expect(checkDeliveryTx(doubled, { wallet: T, to: U, amount: BigInt(5), mint: null })).toEqual({ ok: false, reason: 'delivery_send_count' });
  });

  it('ATA derivada como o SPL Token', () => {
    expect(ataOf(T, USDT)).toBe(
      PublicKey.findProgramAddressSync(
        [treasury.toBuffer(), new PublicKey(PROGRAMS.token).toBuffer(), new PublicKey(USDT).toBuffer()],
        new PublicKey(PROGRAMS.ata),
      )[0].toBase58(),
    );
  });
});

describe('checkBridgeTx (tx do deBridge)', () => {
  const T = treasury.toBase58();
  const dln: ResolvedIx = { programId: DLN_SOURCE_PROGRAM, accounts: [T], data: Buffer.from([7]) };
  const msg = (instructions: ResolvedIx[]): ResolvedMessage => ({ feePayer: T, numRequiredSignatures: 1, instructions });
  const policy = { wallet: T, maxPriorityLamports: 10_000_000 };
  const transfer = (to: string): ResolvedIx => {
    const d = Buffer.alloc(12);
    d.writeUInt32LE(2, 0);
    d.writeBigUInt64LE(BigInt(1), 4);
    return { programId: PROGRAMS.system, accounts: [T, to], data: d };
  };

  it('aceita a ordem (com pré-swap do Jupiter e ATA paga pela tesouraria)', () => {
    const ata: ResolvedIx = { programId: PROGRAMS.ata, accounts: [T, attacker, attacker], data: Buffer.from([1]) };
    const jup: ResolvedIx = { programId: PROGRAMS.jupiter, accounts: [T], data: Buffer.from([1]) };
    expect(checkBridgeTx(msg([ata, jup, dln]), policy)).toEqual({ ok: true });
  });

  it('recusa sem ordem, programa estranho, SOL para fora e outro pagador', () => {
    expect(checkBridgeTx(msg([]), policy).ok).toBe(false);
    expect(checkBridgeTx(msg([dln, { programId: attacker, accounts: [], data: Buffer.from([0]) }]), policy).ok).toBe(false);
    expect(checkBridgeTx(msg([dln, transfer(attacker)]), policy)).toEqual({ ok: false, reason: 'transfer_to_foreign' });
    expect(checkBridgeTx(msg([dln, transfer(wsolAta(T))]), policy)).toEqual({ ok: true });
    expect(checkBridgeTx({ ...msg([dln]), feePayer: attacker }, policy).ok).toBe(false);
  });
});

describe('checkTreasurySimulation', () => {
  it('SOL e USDT dentro do teto passam; acima, não', () => {
    const base = { preLamports: 1e9, maxSolLamports: 20_000_000, preToken: BigInt(500e6), maxTokenDrop: BigInt(100e6) };
    expect(checkTreasurySimulation({ ...base, postLamports: 1e9 - 16_000_000, postToken: BigInt(400e6) }).ok).toBe(true);
    expect(checkTreasurySimulation({ ...base, postLamports: 1e9 - 30_000_000, postToken: BigInt(400e6) }).ok).toBe(false);
    expect(checkTreasurySimulation({ ...base, postLamports: 1e9, postToken: BigInt(399e6) }).ok).toBe(false);
  });
});
