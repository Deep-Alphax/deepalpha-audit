import { Chain } from '@prisma/client';

/*
 * Catálogo do depósito via Pix (decisão 2026-10-22): o que dá para receber e
 * em qual rede. Endereços de contrato FIXOS e conferidos (USDC/USDT oficiais
 * de cada rede) — nunca resolvidos por símbolo em runtime, para um token falso
 * com o mesmo nome não entrar. Nativo: o identificador do deBridge (zero
 * address no EVM).
 */

/** USDT na Solana: o que a Vai de Cripto entrega na tesouraria. */
export const SOLANA_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOLANA_WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const EVM_NATIVE = '0x0000000000000000000000000000000000000000';
export const USDT_DECIMALS = 6;

/** Id da rede no deBridge (DLN). */
export const DLN_CHAIN_ID: Record<Chain, number> = {
  SOLANA: 7565164,
  ETHEREUM: 1,
  BSC: 56,
  BASE: 8453,
  ARBITRUM: 42161,
  POLYGON: 137,
  OPTIMISM: 10,
};

export interface DepositAsset {
  chain: Chain;
  symbol: string;
  name: string;
  native: boolean;
  /** Mint (Solana) ou contrato (EVM); nativo EVM = zero address, SOL = wSOL (Jupiter). */
  token: string;
  decimals: number;
}

export const DEPOSIT_ASSETS: readonly DepositAsset[] = [
  { chain: 'SOLANA', symbol: 'SOL', name: 'Solana', native: true, token: SOLANA_WSOL_MINT, decimals: 9 },
  { chain: 'SOLANA', symbol: 'USDC', name: 'USD Coin', native: false, token: SOLANA_USDC_MINT, decimals: 6 },
  { chain: 'SOLANA', symbol: 'USDT', name: 'Tether', native: false, token: SOLANA_USDT_MINT, decimals: 6 },
  { chain: 'BSC', symbol: 'BNB', name: 'BNB', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'BSC', symbol: 'USDT', name: 'Tether', native: false, token: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
  { chain: 'ETHEREUM', symbol: 'ETH', name: 'Ether', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'ETHEREUM', symbol: 'USDC', name: 'USD Coin', native: false, token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  { chain: 'ETHEREUM', symbol: 'USDT', name: 'Tether', native: false, token: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  { chain: 'BASE', symbol: 'ETH', name: 'Ether', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'BASE', symbol: 'USDC', name: 'USD Coin', native: false, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
  { chain: 'ARBITRUM', symbol: 'ETH', name: 'Ether', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'ARBITRUM', symbol: 'USDC', name: 'USD Coin', native: false, token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
  { chain: 'OPTIMISM', symbol: 'ETH', name: 'Ether', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'OPTIMISM', symbol: 'USDC', name: 'USD Coin', native: false, token: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
  { chain: 'POLYGON', symbol: 'POL', name: 'Polygon', native: true, token: EVM_NATIVE, decimals: 18 },
  { chain: 'POLYGON', symbol: 'USDC', name: 'USD Coin', native: false, token: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
];

export function findAsset(chain: string, symbol: string): DepositAsset | null {
  return DEPOSIT_ASSETS.find((a) => a.chain === chain && a.symbol === symbol.toUpperCase()) ?? null;
}

const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Endereço de destino no formato da rede. EVM: recusa o zero address (queima).
 * O formato não prova que a carteira é do usuário — o front avisa que envio
 * on-chain não volta.
 */
export function validDestination(chain: Chain, address: string): boolean {
  const a = address.trim();
  if (chain === 'SOLANA') return SOLANA_ADDR.test(a);
  return EVM_ADDR.test(a) && a.toLowerCase() !== EVM_NATIVE;
}

export const solscanTx = (sig: string) => `https://solscan.io/tx/${sig}`;
export const debridgeOrderUrl = (orderId: string) => `https://app.debridge.finance/order?orderId=${orderId}`;
