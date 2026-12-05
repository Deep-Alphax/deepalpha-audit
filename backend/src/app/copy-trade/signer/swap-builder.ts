import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  MessageV0,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { JupBuild, toInstruction } from './jupiter.client';
import { ResolvedMessage } from './tx-policy';

/*
 * Monta a transação do swap a partir das instruções do Jupiter (/build) com
 * NOSSO compute budget e NOSSA gorjeta Jito — o preço de prioridade do
 * Jupiter é descartado. `resolveMessage` desfaz a compilação (lookup tables
 * incluídas) para a política validar exatamente o que vai ser assinado.
 */

export const SWAP_CU_LIMIT = 400_000;

export interface AssembleParams {
  build: JupBuild;
  wallet: PublicKey;
  /** Taxa de prioridade total desejada (lamports). */
  priorityLamports: number;
  tip: { account: PublicKey; lamports: number } | null;
  blockhash: string;
  /** Lidas do NOSSO RPC, nunca da resposta do Jupiter. */
  alts: AddressLookupTableAccount[];
}

export function assembleSwap(p: AssembleParams): VersionedTransaction {
  const microLamports = Math.floor((p.priorityLamports * 1e6) / SWAP_CU_LIMIT);
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: SWAP_CU_LIMIT }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ...p.build.setupInstructions.map(toInstruction),
    toInstruction(p.build.swapInstruction),
    ...(p.build.cleanupInstruction ? [toInstruction(p.build.cleanupInstruction)] : []),
    ...p.build.otherInstructions.map(toInstruction),
  ];
  if (p.tip) {
    ixs.push(SystemProgram.transfer({ fromPubkey: p.wallet, toPubkey: p.tip.account, lamports: p.tip.lamports }));
  }
  const message = new TransactionMessage({
    payerKey: p.wallet,
    recentBlockhash: p.blockhash,
    instructions: ixs,
  }).compileToV0Message(p.alts);
  return new VersionedTransaction(message);
}

/** Transfer simples de SOL (saque), já compilado. */
export function assembleTransfer(p: {
  wallet: PublicKey;
  to: PublicKey;
  lamports: bigint;
  priorityLamports: number;
  blockhash: string;
}): VersionedTransaction {
  const units = 1_000;
  const message = new TransactionMessage({
    payerKey: p.wallet,
    recentBlockhash: p.blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.floor((p.priorityLamports * 1e6) / units) }),
      SystemProgram.transfer({ fromPubkey: p.wallet, toPubkey: p.to, lamports: p.lamports }),
    ],
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

/**
 * Entrega do depósito via Pix na Solana (tesouraria → usuário): SOL por
 * transfer, ou token por `transferChecked` com a ATA do destinatário criada
 * (idempotente, aluguel pago pela tesouraria). Montado por nós; a política
 * `checkDeliveryTx` confere exatamente isto.
 */
export function assembleDelivery(p: {
  wallet: PublicKey;
  to: PublicKey;
  /** null = SOL nativo. */
  mint: PublicKey | null;
  amount: bigint;
  decimals: number;
  priorityLamports: number;
  blockhash: string;
}): VersionedTransaction {
  const units = p.mint ? 60_000 : 1_000;
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.floor((p.priorityLamports * 1e6) / units) }),
  ];
  if (!p.mint) {
    ixs.push(SystemProgram.transfer({ fromPubkey: p.wallet, toPubkey: p.to, lamports: p.amount }));
  } else {
    const token = new PublicKey(TOKEN_PROGRAM);
    const ata = new PublicKey(ATA_PROGRAM);
    const ataOf = (owner: PublicKey) =>
      PublicKey.findProgramAddressSync([owner.toBuffer(), token.toBuffer(), p.mint!.toBuffer()], ata)[0];
    const from = ataOf(p.wallet);
    const dest = ataOf(p.to);
    ixs.push(
      new TransactionInstruction({
        programId: ata,
        keys: [
          { pubkey: p.wallet, isSigner: true, isWritable: true },
          { pubkey: dest, isSigner: false, isWritable: true },
          { pubkey: p.to, isSigner: false, isWritable: false },
          { pubkey: p.mint, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: token, isSigner: false, isWritable: false },
        ],
        data: Buffer.from([1]), // CreateIdempotent
      }),
    );
    const data = Buffer.alloc(10);
    data[0] = 12; // TransferChecked
    data.writeBigUInt64LE(p.amount, 1);
    data[9] = p.decimals;
    ixs.push(
      new TransactionInstruction({
        programId: token,
        keys: [
          { pubkey: from, isSigner: false, isWritable: true },
          { pubkey: p.mint, isSigner: false, isWritable: false },
          { pubkey: dest, isSigner: false, isWritable: true },
          { pubkey: p.wallet, isSigner: true, isWritable: false },
        ],
        data,
      }),
    );
  }
  const message = new TransactionMessage({ payerKey: p.wallet, recentBlockhash: p.blockhash, instructions: ixs }).compileToV0Message();
  return new VersionedTransaction(message);
}

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/** Desfaz a compilação: programa e contas (base58) de cada instrução de topo. */
export function resolveMessage(msg: MessageV0, alts: AddressLookupTableAccount[]): ResolvedMessage {
  const keys = msg.getAccountKeys({ addressLookupTableAccounts: alts });
  const at = (i: number) => {
    const k = keys.get(i);
    if (!k) throw new Error(`unresolved_account_index:${i}`);
    return k.toBase58();
  };
  return {
    feePayer: msg.staticAccountKeys[0].toBase58(),
    numRequiredSignatures: msg.header.numRequiredSignatures,
    instructions: msg.compiledInstructions.map((ix) => ({
      programId: at(ix.programIdIndex),
      accounts: ix.accountKeyIndexes.map(at),
      data: ix.data,
    })),
  };
}
