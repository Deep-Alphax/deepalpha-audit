import { PUMP_MINT_AUTHORITY, PUMP_PROGRAM } from './pump.events';

/*
 * Filtros da assinatura do Yellowstone. CUIDADO: `account_include` VAZIO no
 * Yellowstone significa "sem restrição" = TODAS as transações da Solana. Filtro
 * sem endereço não entra na assinatura.
 */

/** PumpSwap (AMM da pump.fun): a migração cria o pool nele. */
export const PUMP_AMM_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';

export const FILTER = {
  /** Carteiras do Tracker (KOLs + copiadas) → Tracker → Copy Trade. */
  wallets: 'wallets',
  /** Toda criação de token na pump.fun → Dev Snipe e histórico dos devs. */
  pumpCreate: 'pump_create',
  /** Trades dos tokens que o Dev Snipe acompanha (preço, "dev vendeu"). */
  pumpWatch: 'pump_watch',
  /** Migração da curva para o PumpSwap (todo token). */
  pumpMigrate: 'pump_migrate',
} as const;

export type Commitment = 'PROCESSED' | 'CONFIRMED';

export interface FilterInput {
  wallets: string[];
  watchedMints: string[];
  commitment: Commitment;
  /** Retomar do slot (reconexão), se o provedor aceitar. */
  fromSlot?: number | null;
}

const tx = (include: string[], required: string[] = []) => ({
  vote: false,
  failed: false,
  account_include: include,
  account_exclude: [],
  account_required: required,
});

export function buildSubscribeRequest(f: FilterInput): Record<string, unknown> {
  const transactions: Record<string, unknown> = {
    [FILTER.pumpCreate]: tx([PUMP_PROGRAM], [PUMP_MINT_AUTHORITY]),
    [FILTER.pumpMigrate]: tx([PUMP_PROGRAM], [PUMP_AMM_PROGRAM]),
  };
  if (f.wallets.length) transactions[FILTER.wallets] = tx(f.wallets);
  if (f.watchedMints.length) transactions[FILTER.pumpWatch] = tx(f.watchedMints, [PUMP_PROGRAM]);
  const req: Record<string, unknown> = {
    accounts: {},
    slots: {},
    transactions,
    transactions_status: {},
    blocks: {},
    blocks_meta: {},
    entry: {},
    accounts_data_slice: [],
    commitment: f.commitment,
  };
  if (f.fromSlot) req.from_slot = String(f.fromSlot);
  return req;
}
