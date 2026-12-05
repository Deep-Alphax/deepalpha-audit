import { PublicKey, SystemProgram } from '@solana/web3.js';

/*
 * Política do signer (decisão 2026-10-20): ÚLTIMA barreira antes de assinar
 * com a chave da W1. PURA — recebe a mensagem já com as contas resolvidas
 * (inclusive as de lookup table) e responde se pode assinar.
 *
 * Premissa: a transação de swap vem de FORA (API do Jupiter). Se essa API for
 * comprometida e devolver uma tx que drena a carteira, é aqui que ela para.
 * A simulação (`checkSimulation`) é a segunda barreira, para o que acontece
 * dentro de CPIs (o swap em si), que a leitura das instruções de topo não vê.
 */

export const PROGRAMS = {
  system: SystemProgram.programId.toBase58(),
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  jupiter: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  memo: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
} as const;

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/** Contas de gorjeta da Jito (anti-MEV). Fonte: docs da Jito (getTipAccounts). */
export const JITO_TIP_ACCOUNTS: ReadonlySet<string> = new Set([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);

const ALLOWED_SWAP_PROGRAMS: ReadonlySet<string> = new Set([
  PROGRAMS.system,
  PROGRAMS.computeBudget,
  PROGRAMS.token,
  PROGRAMS.token2022,
  PROGRAMS.ata,
  PROGRAMS.jupiter,
  PROGRAMS.memo,
]);

/** Instrução de topo com as contas já resolvidas (base58). */
export interface ResolvedIx {
  programId: string;
  accounts: string[];
  data: Uint8Array;
}

export interface ResolvedMessage {
  feePayer: string;
  numRequiredSignatures: number;
  instructions: ResolvedIx[];
}

export interface SwapPolicy {
  wallet: string;
  /** Teto da gorjeta Jito (lamports). */
  maxTipLamports: number;
  /** Teto da taxa de prioridade (lamports = microLamports × CU ÷ 1e6). */
  maxPriorityLamports: number;
}

export type PolicyResult = { ok: true; reason?: undefined } | { ok: false; reason: string };

const deny = (reason: string): PolicyResult => ({ ok: false, reason });

/** ATA de wSOL da carteira — o único destino de transfer de SOL num swap. */
export function wsolAta(wallet: string, tokenProgram: string = PROGRAMS.token): string {
  const [ata] = PublicKey.findProgramAddressSync(
    [new PublicKey(wallet).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(WSOL_MINT).toBuffer()],
    new PublicKey(PROGRAMS.ata),
  );
  return ata.toBase58();
}

/** Valida a tx de SWAP (compra ou venda via Jupiter) antes de assinar. */
export function checkSwapTx(msg: ResolvedMessage, p: SwapPolicy): PolicyResult {
  if (msg.feePayer !== p.wallet) return deny('fee_payer_not_wallet');
  if (msg.numRequiredSignatures !== 1) return deny('extra_signers');
  if (!msg.instructions.length) return deny('empty');

  const ownWsol = new Set([wsolAta(p.wallet), wsolAta(p.wallet, PROGRAMS.token2022)]);
  let cuPrice = 0;
  let cuLimit = 200_000;
  let tipped = 0;
  let sawJupiter = false;

  for (const ix of msg.instructions) {
    if (!ALLOWED_SWAP_PROGRAMS.has(ix.programId)) return deny(`program_not_allowed:${ix.programId}`);

    if (ix.programId === PROGRAMS.jupiter) {
      sawJupiter = true;
      continue;
    }
    if (ix.programId === PROGRAMS.memo) continue;

    if (ix.programId === PROGRAMS.computeBudget) {
      const kind = ix.data[0];
      if (kind === 2) cuLimit = u32(ix.data, 1);
      else if (kind === 3) cuPrice = Number(u64(ix.data, 1));
      else if (kind !== 1) return deny('compute_budget_kind');
      continue;
    }

    if (ix.programId === PROGRAMS.system) {
      if (u32(ix.data, 0) !== 2) return deny('system_not_transfer');
      const [from, to] = ix.accounts;
      if (from !== p.wallet) return deny('transfer_from_other');
      const lamports = Number(u64(ix.data, 4));
      if (ownWsol.has(to)) continue;
      if (JITO_TIP_ACCOUNTS.has(to)) {
        tipped += lamports;
        if (tipped > p.maxTipLamports) return deny('tip_above_cap');
        continue;
      }
      return deny('transfer_to_foreign');
    }

    if (ix.programId === PROGRAMS.ata) {
      // create (vazio) / createIdempotent (1): [payer, ata, owner, mint, system, token]
      const kind = ix.data.length ? ix.data[0] : 0;
      if (kind !== 0 && kind !== 1) return deny('ata_kind');
      if (ix.accounts[0] !== p.wallet || ix.accounts[2] !== p.wallet) return deny('ata_foreign_owner');
      continue;
    }

    // Token / Token-2022 no topo: só o que o wrap/unwrap de SOL usa.
    const kind = ix.data[0];
    if (kind === 17) continue; // SyncNative
    if (kind === 9) {
      // CloseAccount: [conta, destino, dono] — o SOL tem que voltar para a W1.
      if (ix.accounts[1] !== p.wallet || ix.accounts[2] !== p.wallet) return deny('close_to_foreign');
      continue;
    }
    return deny(`token_ix_not_allowed:${kind}`);
  }

  if (!sawJupiter) return deny('no_swap');
  const priorityLamports = Math.ceil((cuPrice * cuLimit) / 1e6);
  if (priorityLamports > p.maxPriorityLamports) return deny('priority_above_cap');
  return { ok: true };
}

/**
 * Valida a tx de SAQUE (montada por nós): no máximo compute budget e UM
 * transfer de SOL da W1 para o endereço verificado, no valor pedido.
 */
export function checkWithdrawalTx(
  msg: ResolvedMessage,
  p: { wallet: string; to: string; lamports: bigint },
): PolicyResult {
  if (msg.feePayer !== p.wallet) return deny('fee_payer_not_wallet');
  if (msg.numRequiredSignatures !== 1) return deny('extra_signers');
  let transfers = 0;
  for (const ix of msg.instructions) {
    if (ix.programId === PROGRAMS.computeBudget) continue;
    if (ix.programId !== PROGRAMS.system || u32(ix.data, 0) !== 2) return deny('withdrawal_ix_not_allowed');
    if (ix.accounts[0] !== p.wallet || ix.accounts[1] !== p.to) return deny('withdrawal_wrong_accounts');
    if (u64(ix.data, 4) !== p.lamports) return deny('withdrawal_wrong_amount');
    transfers++;
  }
  return transfers === 1 ? { ok: true } : deny('withdrawal_transfer_count');
}

// ───────────────────── Tesouraria do depósito via Pix (2026-10-22) ─────────────────────

/** Programa de origem do deBridge DLN na Solana (docs: deployed contracts). */
export const DLN_SOURCE_PROGRAM = 'src5qyZHqTqecJV4aY6Cb6zDZLMDzrDKKezs22MPHr4';

const ALLOWED_BRIDGE_PROGRAMS: ReadonlySet<string> = new Set([
  PROGRAMS.system,
  PROGRAMS.computeBudget,
  PROGRAMS.token,
  PROGRAMS.token2022,
  PROGRAMS.ata,
  PROGRAMS.jupiter,
  PROGRAMS.memo,
  DLN_SOURCE_PROGRAM,
]);

/**
 * Tx da ORDEM do deBridge (montada pela API deles) antes da tesouraria
 * assinar. Mesma premissa do swap: se a API for comprometida, para aqui; o que
 * acontece dentro do programa (CPI) é conferido na simulação
 * (`checkTreasurySimulation`: SOL e USDT da tesouraria).
 */
export function checkBridgeTx(msg: ResolvedMessage, p: { wallet: string; maxPriorityLamports: number }): PolicyResult {
  if (msg.feePayer !== p.wallet) return deny('fee_payer_not_wallet');
  if (msg.numRequiredSignatures !== 1) return deny('extra_signers');
  const ownWsol = new Set([wsolAta(p.wallet), wsolAta(p.wallet, PROGRAMS.token2022)]);
  let cuPrice = 0;
  let cuLimit = 200_000;
  let sawDln = false;
  for (const ix of msg.instructions) {
    if (!ALLOWED_BRIDGE_PROGRAMS.has(ix.programId)) return deny(`program_not_allowed:${ix.programId}`);
    if (ix.programId === DLN_SOURCE_PROGRAM) {
      sawDln = true;
      continue;
    }
    if (ix.programId === PROGRAMS.jupiter || ix.programId === PROGRAMS.memo) continue;
    if (ix.programId === PROGRAMS.computeBudget) {
      const kind = ix.data[0];
      if (kind === 2) cuLimit = u32(ix.data, 1);
      else if (kind === 3) cuPrice = Number(u64(ix.data, 1));
      else if (kind !== 1) return deny('compute_budget_kind');
      continue;
    }
    if (ix.programId === PROGRAMS.system) {
      if (u32(ix.data, 0) !== 2) return deny('system_not_transfer');
      if (ix.accounts[0] !== p.wallet) return deny('transfer_from_other');
      if (!ownWsol.has(ix.accounts[1])) return deny('transfer_to_foreign');
      continue;
    }
    if (ix.programId === PROGRAMS.ata) {
      // Criar ATA só custa o aluguel de quem paga; o dono pode ser a conta da ordem.
      const kind = ix.data.length ? ix.data[0] : 0;
      if (kind !== 0 && kind !== 1) return deny('ata_kind');
      if (ix.accounts[0] !== p.wallet) return deny('ata_foreign_payer');
      continue;
    }
    const kind = ix.data[0];
    if (kind === 17) continue; // SyncNative
    if (kind === 9) {
      if (ix.accounts[1] !== p.wallet || ix.accounts[2] !== p.wallet) return deny('close_to_foreign');
      continue;
    }
    return deny(`token_ix_not_allowed:${kind}`);
  }
  if (!sawDln) return deny('no_order');
  if (Math.ceil((cuPrice * cuLimit) / 1e6) > p.maxPriorityLamports) return deny('priority_above_cap');
  return { ok: true };
}

/**
 * Tx de ENTREGA na Solana (montada por nós): compute budget, criar a ATA do
 * destinatário (paga pela tesouraria) e UM envio — SOL para `to`, ou
 * `transferChecked` do mint esperado da ATA da tesouraria para a ATA de `to`,
 * no valor exato.
 */
export function checkDeliveryTx(
  msg: ResolvedMessage,
  p: { wallet: string; to: string; amount: bigint; mint: string | null },
): PolicyResult {
  if (msg.feePayer !== p.wallet) return deny('fee_payer_not_wallet');
  if (msg.numRequiredSignatures !== 1) return deny('extra_signers');
  const fromAta = p.mint ? ataOf(p.wallet, p.mint) : null;
  const toAta = p.mint ? ataOf(p.to, p.mint) : null;
  let sends = 0;
  for (const ix of msg.instructions) {
    if (ix.programId === PROGRAMS.computeBudget) continue;
    if (ix.programId === PROGRAMS.ata) {
      // createIdempotent: [payer, ata, owner, mint, system, token]
      if (!p.mint || ix.data[0] !== 1) return deny('ata_kind');
      if (ix.accounts[0] !== p.wallet || ix.accounts[1] !== toAta || ix.accounts[2] !== p.to || ix.accounts[3] !== p.mint) {
        return deny('ata_wrong_accounts');
      }
      continue;
    }
    if (!p.mint && ix.programId === PROGRAMS.system && u32(ix.data, 0) === 2) {
      if (ix.accounts[0] !== p.wallet || ix.accounts[1] !== p.to) return deny('delivery_wrong_accounts');
      if (u64(ix.data, 4) !== p.amount) return deny('delivery_wrong_amount');
      sends++;
      continue;
    }
    if (p.mint && ix.programId === PROGRAMS.token && ix.data[0] === 12) {
      // transferChecked: [origem, mint, destino, dono]
      const [src, mint, dst, owner] = ix.accounts;
      if (src !== fromAta || mint !== p.mint || dst !== toAta || owner !== p.wallet) return deny('delivery_wrong_accounts');
      if (u64(ix.data, 1) !== p.amount) return deny('delivery_wrong_amount');
      sends++;
      continue;
    }
    return deny('delivery_ix_not_allowed');
  }
  return sends === 1 ? { ok: true } : deny('delivery_send_count');
}

/**
 * Simulação da tx da tesouraria: o SOL não cai mais que `maxSolLamports`
 * (taxas + taxa fixa do deBridge + aluguel) e o token (USDT) não cai mais que
 * `maxTokenDrop`. Pega o que acontece dentro do programa, que a política de
 * instruções não vê.
 */
export function checkTreasurySimulation(p: {
  preLamports: number;
  postLamports: number;
  maxSolLamports: number;
  preToken: bigint;
  postToken: bigint;
  maxTokenDrop: bigint;
}): PolicyResult {
  if (p.postLamports < p.preLamports - p.maxSolLamports) return deny('simulation_sol_overspend');
  if (p.postToken < p.preToken - p.maxTokenDrop) return deny('simulation_token_overspend');
  return { ok: true };
}

/** ATA (SPL Token clássico) de `owner` para `mint`. */
export function ataOf(owner: string, mint: string): string {
  const [ata] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(PROGRAMS.token).toBuffer(), new PublicKey(mint).toBuffer()],
    new PublicKey(PROGRAMS.ata),
  );
  return ata.toBase58();
}

/**
 * 2ª barreira: resultado da SIMULAÇÃO. O SOL da W1 não pode cair mais do que
 * o planejado (compra) + taxas + aluguel de contas novas. Pega o que acontece
 * dentro do swap (CPI), que `checkSwapTx` não enxerga.
 */
export function checkSimulation(p: {
  preLamports: number;
  postLamports: number;
  /** Quanto a ordem pode gastar de SOL (compra = valor; venda = 0). */
  spendLamports: number;
  maxFeesLamports: number;
}): PolicyResult {
  const RENT_BUFFER = 3_000_000; // ~2 ATAs + folga
  const floor = p.preLamports - p.spendLamports - p.maxFeesLamports - RENT_BUFFER;
  return p.postLamports >= floor ? { ok: true } : deny('simulation_overspend');
}

function u32(d: Uint8Array, o: number): number {
  return Buffer.from(d).readUInt32LE(o);
}

function u64(d: Uint8Array, o: number): bigint {
  return Buffer.from(d).readBigUInt64LE(o);
}
