import { USDT_DECIMALS } from './onramp.assets';

/*
 * Regras PURAS do depósito via Pix (decisão 2026-10-22): limites, taxa e
 * conversões. Antifraude escolhido pelo usuário = SÓ LIMITES, envio na hora
 * (sem carência nem KYC): o teto por depósito, por usuário/dia e global/dia é
 * a única barreira contra Pix de golpe (MED de até 80 dias). Valores por env.
 */

export interface OnrampConfig {
  /** Sem "shadow": o Pix é dinheiro de verdade — ou entrega, ou nem cobra. */
  mode: 'off' | 'live';
  /** Mínimo do provedor (Vai de Cripto: US$ 100 por ordem). */
  minUsd: number;
  maxBrlCentsPerDeposit: number;
  maxBrlCentsPerUserDay: number;
  maxBrlCentsGlobalDay: number;
  /** Taxa de serviço sobre o USDT (bps). */
  feeBps: number;
  /** Taxa fixa por envio cross-chain (USDT) — cobre o 0,015 SOL do deBridge. */
  evmFeeUsdt: number;
}

export function onrampConfigFromEnv(env: (k: string) => string | undefined): OnrampConfig {
  const num = (k: string, d: number) => {
    const v = Number(env(k));
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const mode = env('ONRAMP_MODE');
  return {
    mode: mode === 'live' ? 'live' : 'off',
    minUsd: num('ONRAMP_MIN_USD', 100),
    maxBrlCentsPerDeposit: Math.round(num('ONRAMP_MAX_BRL_PER_DEPOSIT', 5_000) * 100),
    maxBrlCentsPerUserDay: Math.round(num('ONRAMP_MAX_BRL_PER_USER_DAY', 10_000) * 100),
    maxBrlCentsGlobalDay: Math.round(num('ONRAMP_MAX_BRL_GLOBAL_DAY', 200_000) * 100),
    feeBps: Math.min(2_000, Math.round(num('ONRAMP_FEE_BPS', 0))),
    evmFeeUsdt: num('ONRAMP_EVM_FEE_USDT', 0),
  };
}

/** Mínimo em reais (centavos, para cima) para render `minUsd` na cotação `brlPerUsdt`. */
export function minBrlCents(c: OnrampConfig, brlPerUsdt: number): number {
  return Math.ceil(c.minUsd * brlPerUsdt * 100);
}

/** Motivo para recusar o valor pedido, ou null. */
export function amountRefusal(
  c: OnrampConfig,
  p: { amountBrlCents: number; brlPerUsdt: number; spentUserDay: number; spentGlobalDay: number },
): string | null {
  if (!Number.isInteger(p.amountBrlCents) || p.amountBrlCents <= 0) return 'Enter an amount.';
  const min = minBrlCents(c, p.brlPerUsdt);
  if (p.amountBrlCents < min) return `The minimum deposit is ${brl(min)}.`;
  if (p.amountBrlCents > c.maxBrlCentsPerDeposit) return `The maximum per deposit is ${brl(c.maxBrlCentsPerDeposit)}.`;
  if (p.spentUserDay + p.amountBrlCents > c.maxBrlCentsPerUserDay) {
    return `Daily limit reached. You can still deposit ${brl(Math.max(0, c.maxBrlCentsPerUserDay - p.spentUserDay))} today.`;
  }
  if (p.spentGlobalDay + p.amountBrlCents > c.maxBrlCentsGlobalDay) {
    return 'Deposits are temporarily unavailable. Try again later.';
  }
  return null;
}

/** USDT (micro) que vai para o envio: comprado − taxa de serviço − taxa fixa cross-chain. */
export function sendMicros(c: OnrampConfig, usdtMicros: bigint, crossChain: boolean): bigint {
  const fee = (usdtMicros * BigInt(c.feeBps)) / BigInt(10_000);
  const fixed = crossChain ? BigInt(Math.round(c.evmFeeUsdt * 10 ** USDT_DECIMALS)) : BigInt(0);
  const out = usdtMicros - fee - fixed;
  return out > BigInt(0) ? out : BigInt(0);
}

/** "123.456789" (USDT da ordem) → micro-USDT. null = valor inválido. */
export function usdtToMicros(v: string | number | null | undefined): bigint | null {
  if (v == null) return null;
  const s = typeof v === 'number' ? v.toFixed(USDT_DECIMALS) : String(v).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? '').slice(0, USDT_DECIMALS).padEnd(USDT_DECIMALS, '0');
  return BigInt(m[1]) * BigInt(10 ** USDT_DECIMALS) + BigInt(frac);
}

/** Unidade mínima → decimal string sem zeros sobrando ("1500000", 6 → "1.5"). */
export function fromRaw(raw: string | bigint, decimals: number): string {
  const s = BigInt(raw).toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

/** Estado da ordem do deBridge → nosso. Fulfilled = já chegou na carteira dele. */
export function dlnOutcome(status: string | null | undefined): 'delivered' | 'cancelled' | 'pending' {
  switch (status) {
    case 'Fulfilled':
    case 'SentUnlock':
    case 'ClaimedUnlock':
      return 'delivered';
    case 'OrderCancelled':
    case 'SentOrderCancel':
    case 'ClaimedOrderCancel':
      return 'cancelled';
    default:
      return 'pending';
  }
}

const brl = (cents: number) =>
  `R$ ${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
