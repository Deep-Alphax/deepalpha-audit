import { ValidationArguments, ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator';

/*
 * Rede de uma carteira de KOL (decisão 2026-10-09) — as do selo "badge - rede"
 * do Figma (1371:32284). Solana pela Helius e Ethereum/Base/BNB pelo stream da
 * Moralis são acompanhadas pelo Tracker; Robinhood Chain (EVM) é só cadastro
 * por enquanto. Fica no Json da carteira (`{ name, address, chain }`), sem
 * migration; carteira antiga sem `chain` continua válida.
 */
export const WALLET_CHAINS = ['SOLANA', 'ETHEREUM', 'BASE', 'BSC', 'ROBINHOOD'] as const;
export type WalletChain = (typeof WALLET_CHAINS)[number];

const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/** O endereço tem o formato da rede? (Solana = base58; demais = 0x EVM). */
export function addressMatchesChain(address: string, chain: WalletChain): boolean {
  const a = address.trim();
  return chain === 'SOLANA' ? SOLANA_ADDR.test(a) : EVM_ADDR.test(a);
}

/**
 * Validação cruzada do DTO: `chain` informada tem que bater com o formato do
 * `address` — sem isso um endereço 0x marcado como Solana viraria filtro
 * mentiroso no modal.
 */
@ValidatorConstraint({ name: 'walletChainMatchesAddress', async: false })
export class WalletChainMatchesAddress implements ValidatorConstraintInterface {
  validate(chain: unknown, args: ValidationArguments): boolean {
    if (chain === undefined || chain === null) return true;
    const address = (args.object as { address?: unknown }).address;
    return (
      typeof address === 'string' &&
      (WALLET_CHAINS as readonly unknown[]).includes(chain) &&
      addressMatchesChain(address, chain as WalletChain)
    );
  }

  defaultMessage(): string {
    return 'The wallet address does not match the selected network';
  }
}
