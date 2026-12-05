import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { WalletRefDto } from './dto/kol.dto';
import { addressMatchesChain } from './wallet-chain';

const SOL = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const EVM = '0x' + 'ab'.repeat(20);

const errors = (plain: object) =>
  validateSync(plainToInstance(WalletRefDto, plain)).flatMap((e) => Object.keys(e.constraints ?? {}));

describe('rede da carteira', () => {
  it('formato do endereço por rede', () => {
    expect(addressMatchesChain(SOL, 'SOLANA')).toBe(true);
    expect(addressMatchesChain(EVM, 'BASE')).toBe(true);
    expect(addressMatchesChain(EVM, 'SOLANA')).toBe(false);
    expect(addressMatchesChain(SOL, 'ETHEREUM')).toBe(false);
  });

  it('DTO: chain opcional (carteira antiga) e coerente com o endereço', () => {
    expect(errors({ name: 'Main', address: SOL })).toEqual([]);
    expect(errors({ name: 'Main', address: SOL, chain: 'SOLANA' })).toEqual([]);
    expect(errors({ name: 'Main', address: EVM, chain: 'BSC' })).toEqual([]);
    expect(errors({ name: 'Main', address: EVM, chain: 'SOLANA' })).toEqual([
      'walletChainMatchesAddress',
    ]);
    expect(errors({ name: 'Main', address: EVM, chain: 'POLYGON' })).toContain('isIn');
  });
});
