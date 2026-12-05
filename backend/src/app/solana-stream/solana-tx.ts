/*
 * Transação crua do Yellowstone (gRPC) → forma normalizada e fácil de ler.
 * PURO e TOTAL: entrada malformada vira null, nunca exceção — um tx estranho
 * não pode derrubar o stream.
 *
 * Contas: as chaves estáticas da mensagem + as carregadas de lookup tables
 * (escrita, depois leitura). `pre/postBalances` seguem essa mesma ordem.
 */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Base58 (Bitcoin) — chaves (32 bytes) e assinaturas (64 bytes). */
export function base58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
  return out;
}

export interface TokenBalanceRow {
  accountIndex: number;
  mint: string;
  owner: string;
  /** Quantidade em unidades decimais (ui), como número. */
  amount: number;
}

export interface InstructionRow {
  programId: string;
  data: Buffer;
}

export interface SolanaTx {
  signature: string;
  slot: number;
  /** Todas as contas da tx, na ordem dos saldos. [0] = feePayer. */
  accounts: string[];
  /** Lamports. */
  preBalances: number[];
  postBalances: number[];
  preTokenBalances: TokenBalanceRow[];
  postTokenBalances: TokenBalanceRow[];
  /** Lamports. */
  fee: number;
  failed: boolean;
  logs: string[];
  /** Instruções internas (CPI), na ordem em que aconteceram. */
  innerInstructions: InstructionRow[];
}

type Obj = Record<string, any>;
const buf = (v: unknown): Buffer | null =>
  Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v) : null;
const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};
const keyOf = (v: unknown): string | null => {
  const b = buf(v);
  return b && b.length === 32 ? base58(b) : null;
};

function tokenRows(list: unknown): TokenBalanceRow[] {
  const out: TokenBalanceRow[] = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Obj;
    const ui = o.ui_token_amount ?? {};
    // ui_amount_string é exato; ui_amount (double) é a reserva.
    const amount = ui.ui_amount_string ? Number(ui.ui_amount_string) : num(ui.ui_amount);
    if (typeof o.mint !== 'string' || !o.mint || !Number.isFinite(amount)) continue;
    out.push({ accountIndex: num(o.account_index), mint: o.mint, owner: String(o.owner ?? ''), amount });
  }
  return out;
}

/**
 * `SubscribeUpdateTransaction.transaction` (SubscribeUpdateTransactionInfo,
 * decodificado pelo proto-loader com keepCase) → SolanaTx.
 */
export function normalizeTx(info: unknown, slot: unknown): SolanaTx | null {
  try {
    if (!info || typeof info !== 'object') return null;
    const i = info as Obj;
    const sig = buf(i.signature);
    const tx = i.transaction as Obj | undefined;
    const meta = i.meta as Obj | undefined;
    if (!sig || !tx?.message || !meta) return null;
    const accounts: string[] = [];
    for (const k of [
      ...(tx.message.account_keys ?? []),
      ...(meta.loaded_writable_addresses ?? []),
      ...(meta.loaded_readonly_addresses ?? []),
    ]) {
      const a = keyOf(k);
      if (!a) return null;
      accounts.push(a);
    }
    const inner: InstructionRow[] = [];
    for (const group of Array.isArray(meta.inner_instructions) ? meta.inner_instructions : []) {
      for (const ix of Array.isArray(group?.instructions) ? group.instructions : []) {
        const programId = accounts[num(ix?.program_id_index)];
        const data = buf(ix?.data);
        if (programId && data) inner.push({ programId, data });
      }
    }
    return {
      signature: base58(sig),
      slot: num(slot),
      accounts,
      preBalances: (meta.pre_balances ?? []).map(num),
      postBalances: (meta.post_balances ?? []).map(num),
      preTokenBalances: tokenRows(meta.pre_token_balances),
      postTokenBalances: tokenRows(meta.post_token_balances),
      fee: num(meta.fee),
      // `err` presente (com bytes) = a tx falhou e não mexeu em saldo.
      failed: !!(meta.err && buf(meta.err.err)?.length),
      logs: Array.isArray(meta.log_messages) ? meta.log_messages.filter((l: unknown) => typeof l === 'string') : [],
      innerInstructions: inner,
    };
  } catch {
    return null;
  }
}
