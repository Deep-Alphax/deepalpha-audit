import { CLOSURE_DUST_LAMPORTS, ClosureFacts, closureBlock } from './account-closure';

const facts = (p: Partial<ClosureFacts> = {}): ClosureFacts => ({
  hasWallet: true,
  pendingWithdrawals: 0,
  openPositions: 0,
  balanceLamports: BigInt(0),
  ...p,
});

describe('closureBlock — excluir conta com W1', () => {
  it('sem W1 ou W1 vazia: pode excluir', () => {
    expect(closureBlock(facts({ hasWallet: false, balanceLamports: null }))).toBeNull();
    expect(closureBlock(facts())).toBeNull();
    expect(closureBlock(facts({ balanceLamports: CLOSURE_DUST_LAMPORTS - BigInt(1) }))).toBeNull();
  });

  it('com SOL na W1: recusa e diz quanto', () => {
    expect(closureBlock(facts({ balanceLamports: BigInt(1_500_000_000) }))).toBe(
      'Your W1 still has 1.5 SOL. Withdraw it before deleting your account.',
    );
    expect(closureBlock(facts({ balanceLamports: CLOSURE_DUST_LAMPORTS }))).not.toBeNull();
  });

  it('saldo ilegível recusa (fail secure)', () => {
    expect(closureBlock(facts({ balanceLamports: null }))).toMatch(/couldn't check/);
  });

  it('saque em andamento ou posição real aberta recusam, mesmo com saldo zero', () => {
    expect(closureBlock(facts({ pendingWithdrawals: 1 }))).toMatch(/withdrawal/);
    expect(closureBlock(facts({ openPositions: 2 }))).toMatch(/still hold tokens/);
  });
});
