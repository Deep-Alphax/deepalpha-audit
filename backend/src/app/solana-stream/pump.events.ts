import { createHash } from 'crypto';
import { base58, SolanaTx } from './solana-tx';

/*
 * Eventos da pump.fun lidos direto da chain (gRPC). Substitui o PumpPortal:
 * mesmos tipos e nomes de evento interno, então o motor e o vigia do Dev
 * Snipe e a tabela PumpLaunch não mudaram.
 *
 * O programa emite eventos Anchor de duas formas, e as duas são lidas:
 *  - log `Program data: <base64>` (emit!) — atribuído ao programa que está
 *    executando, pela pilha de `invoke`/`success` dos logs;
 *  - instrução interna para o próprio programa com o prefixo de evento do
 *    Anchor (emit_cpi!).
 * Layout (borsh): discriminador de 8 bytes = sha256("event:<Nome>")[0..8].
 * Só os campos do INÍCIO de cada evento são lidos: versões novas do programa
 * acrescentam campos no fim, sem quebrar a leitura.
 */

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
/** Mint authority da pump.fun: só aparece na tx que CRIA um token. */
export const PUMP_MINT_AUTHORITY = 'TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM';

const TOKEN_DECIMALS = 1e6;
const LAMPORTS = 1e9;
/** Supply fixo de todo token da pump.fun (1 bi) para o market cap. */
const TOTAL_SUPPLY = 1e9;

export interface PumpLaunchEvent {
  kind: 'launch';
  mint: string;
  creator: string;
  symbol: string | null;
  name: string | null;
  signature: string | null;
  mcSol: number | null;
  at: Date;
}

export interface PumpTradeEvent {
  kind: 'trade';
  mint: string;
  trader: string;
  side: 'BUY' | 'SELL';
  solAmount: number;
  tokenAmount: number;
  mcSol: number | null;
  at: Date;
}

export interface PumpMigrationEvent {
  kind: 'migration';
  mint: string;
  at: Date;
}

export type PumpEvent = PumpLaunchEvent | PumpTradeEvent | PumpMigrationEvent;

/** Eventos internos (EventEmitter2) — emitidos na instância líder do stream. */
export const PUMP_LAUNCH_EVENT = 'pump.launch';
export const PUMP_TRADE_EVENT = 'pump.trade';
export const PUMP_MIGRATION_EVENT = 'pump.migration';

const disc = (name: string): string =>
  createHash('sha256').update(`event:${name}`).digest().subarray(0, 8).toString('hex');
const EVENT_IX_TAG = createHash('sha256').update('anchor:event').digest().subarray(0, 8).toString('hex');
const CREATE = disc('CreateEvent');
const TRADE = disc('TradeEvent');
const COMPLETE = disc('CompleteEvent');
const MIGRATED = disc('CompletePumpAmmMigrationEvent');

/** Leitor borsh mínimo; lança se faltar byte (o chamador trata). */
class Reader {
  private o = 0;
  constructor(private readonly b: Buffer) {}
  get left(): number {
    return this.b.length - this.o;
  }
  u64(): bigint {
    const v = this.b.readBigUInt64LE(this.o);
    this.o += 8;
    return v;
  }
  i64(): bigint {
    const v = this.b.readBigInt64LE(this.o);
    this.o += 8;
    return v;
  }
  bool(): boolean {
    return this.b.readUInt8(this.o++) !== 0;
  }
  key(): string {
    if (this.left < 32) throw new RangeError('pubkey');
    const k = base58(this.b.subarray(this.o, this.o + 32));
    this.o += 32;
    return k;
  }
  str(max = 200): string {
    const n = this.b.readUInt32LE(this.o);
    this.o += 4;
    if (n > 10_000 || this.left < n) throw new RangeError('string');
    const s = this.b.subarray(this.o, this.o + n).toString('utf8');
    this.o += n;
    return s.trim().slice(0, max);
  }
}

/** Market cap em SOL pelas reservas virtuais da curva. */
export function mcFromReserves(vSol: bigint, vTok: bigint): number | null {
  if (vTok <= BigInt(0) || vSol <= BigInt(0)) return null;
  const price = Number(vSol) / LAMPORTS / (Number(vTok) / TOKEN_DECIMALS);
  const mc = price * TOTAL_SUPPLY;
  return Number.isFinite(mc) && mc > 0 ? mc : null;
}

/** Payloads de evento (discriminador + dados) emitidos PELA pump.fun nesta tx. */
export function pumpEventPayloads(tx: SolanaTx): Buffer[] {
  const out: Buffer[] = [];
  const seen = new Set<string>();
  const push = (b: Buffer) => {
    const k = b.toString('base64');
    if (b.length >= 8 && !seen.has(k)) {
      seen.add(k);
      out.push(b);
    }
  };
  // 1. logs, com a pilha de chamadas para saber quem emitiu
  const stack: string[] = [];
  for (const line of tx.logs) {
    let m = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (m) {
      stack.push(m[1]);
      continue;
    }
    m = /^Program (\w+) (success|failed)/.exec(line);
    if (m) {
      stack.pop();
      continue;
    }
    if (line.startsWith('Program data: ') && stack[stack.length - 1] === PUMP_PROGRAM) {
      try {
        push(Buffer.from(line.slice('Program data: '.length).trim(), 'base64'));
      } catch {
        /* base64 inválido */
      }
    }
  }
  // 2. instruções internas de evento (emit_cpi!)
  for (const ix of tx.innerInstructions) {
    if (ix.programId !== PUMP_PROGRAM || ix.data.length < 16) continue;
    if (ix.data.subarray(0, 8).toString('hex') !== EVENT_IX_TAG) continue;
    push(ix.data.subarray(8));
  }
  return out;
}

/** Eventos da pump.fun numa tx (vazio se a tx falhou ou não é da pump.fun). */
export function decodePumpEvents(tx: SolanaTx, at: Date = new Date()): PumpEvent[] {
  if (tx.failed) return [];
  const out: PumpEvent[] = [];
  for (const p of pumpEventPayloads(tx)) {
    const d = p.subarray(0, 8).toString('hex');
    const r = new Reader(p.subarray(8));
    try {
      if (d === CREATE) {
        const name = r.str(64);
        const symbol = r.str(32);
        r.str(); // uri
        const mint = r.key();
        r.key(); // bonding curve
        const user = r.key(); // quem assinou a criação (o "dev" que o snipe segue)
        let mcSol: number | null = null;
        // versões novas: creator, timestamp e as reservas virtuais
        if (r.left >= 32 + 8 + 16) {
          r.key();
          r.i64();
          const vTok = r.u64();
          const vSol = r.u64();
          mcSol = mcFromReserves(vSol, vTok);
        }
        out.push({
          kind: 'launch', mint, creator: user, name: name || null, symbol: symbol || null,
          signature: tx.signature, mcSol, at,
        });
      } else if (d === TRADE) {
        const mint = r.key();
        const sol = r.u64();
        const tok = r.u64();
        const isBuy = r.bool();
        const user = r.key();
        r.i64(); // timestamp
        const vSol = r.u64();
        const vTok = r.u64();
        const solAmount = Number(sol) / LAMPORTS;
        const tokenAmount = Number(tok) / TOKEN_DECIMALS;
        if (!(solAmount > 0) || !(tokenAmount > 0)) continue;
        out.push({
          kind: 'trade', mint, trader: user, side: isBuy ? 'BUY' : 'SELL',
          solAmount, tokenAmount, mcSol: mcFromReserves(vSol, vTok), at,
        });
      } else if (d === COMPLETE) {
        r.key(); // user
        out.push({ kind: 'migration', mint: r.key(), at });
      } else if (d === MIGRATED) {
        r.key(); // user
        out.push({ kind: 'migration', mint: r.key(), at });
      }
    } catch {
      /* evento truncado/estranho → ignora só ele */
    }
  }
  return out;
}
