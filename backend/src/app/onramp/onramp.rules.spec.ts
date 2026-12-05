import { DEPOSIT_ASSETS, DLN_CHAIN_ID, EVM_NATIVE, findAsset, validDestination } from './onramp.assets';
import {
  OnrampConfig,
  amountRefusal,
  dlnOutcome,
  fromRaw,
  minBrlCents,
  onrampConfigFromEnv,
  sendMicros,
  usdtToMicros,
} from './onramp.rules';

const cfg = (p: Partial<OnrampConfig> = {}): OnrampConfig => ({ ...onrampConfigFromEnv(() => undefined), ...p });

describe('config', () => {
  it('padrão desligado; só "live" liga; limites em centavos', () => {
    const c = onrampConfigFromEnv(() => undefined);
    expect(c.mode).toBe('off');
    expect(onrampConfigFromEnv((k) => (k === 'ONRAMP_MODE' ? 'shadow' : undefined)).mode).toBe('off');
    expect(onrampConfigFromEnv((k) => (k === 'ONRAMP_MODE' ? 'live' : undefined)).mode).toBe('live');
    expect(c.maxBrlCentsPerDeposit).toBe(500_000);
    expect(c.minUsd).toBe(100);
  });
});

describe('limites', () => {
  const base = { brlPerUsdt: 5.05, spentUserDay: 0, spentGlobalDay: 0 };

  it('mínimo = US$ 100 na cotação, para cima', () => {
    expect(minBrlCents(cfg(), 5.05)).toBe(50_500);
    expect(amountRefusal(cfg(), { ...base, amountBrlCents: 50_499 })).toMatch(/minimum/);
    expect(amountRefusal(cfg(), { ...base, amountBrlCents: 50_500 })).toBeNull();
  });

  it('teto por depósito, por usuário/dia e global/dia', () => {
    expect(amountRefusal(cfg(), { ...base, amountBrlCents: 500_001 })).toMatch(/maximum per deposit/);
    expect(amountRefusal(cfg(), { ...base, amountBrlCents: 300_000, spentUserDay: 800_000 })).toMatch(/You can still deposit R\$ 2,000.00/);
    expect(amountRefusal(cfg(), { ...base, amountBrlCents: 100_000, spentGlobalDay: 19_950_000 })).toMatch(/temporarily unavailable/);
  });
});

describe('valores', () => {
  it('taxa de serviço e taxa fixa só no cross-chain', () => {
    const c = cfg({ feeBps: 100, evmFeeUsdt: 3 });
    expect(sendMicros(c, BigInt(100_000_000), false)).toBe(BigInt(99_000_000));
    expect(sendMicros(c, BigInt(100_000_000), true)).toBe(BigInt(96_000_000));
    expect(sendMicros(cfg({ evmFeeUsdt: 500 }), BigInt(100_000_000), true)).toBe(BigInt(0));
  });

  it('USDT da ordem → micro, e unidade mínima → decimal', () => {
    expect(usdtToMicros('99.123456789')).toBe(BigInt(99_123_456));
    expect(usdtToMicros(100)).toBe(BigInt(100_000_000));
    expect(usdtToMicros('abc')).toBeNull();
    expect(fromRaw('1500000', 6)).toBe('1.5');
    expect(fromRaw(BigInt(42), 9)).toBe('0.000000042');
    expect(fromRaw('1000000000000000000', 18)).toBe('1');
  });

  it('estado da ordem do deBridge', () => {
    expect(dlnOutcome('Fulfilled')).toBe('delivered');
    expect(dlnOutcome('ClaimedUnlock')).toBe('delivered');
    expect(dlnOutcome('OrderCancelled')).toBe('cancelled');
    expect(dlnOutcome('Created')).toBe('pending');
    expect(dlnOutcome(null)).toBe('pending');
  });
});

describe('catálogo', () => {
  it('toda rede tem id no deBridge; nativos EVM = zero address; contratos com formato válido', () => {
    for (const a of DEPOSIT_ASSETS) {
      expect(DLN_CHAIN_ID[a.chain]).toBeGreaterThan(0);
      if (a.chain !== 'SOLANA') {
        expect(a.token).toMatch(/^0x[0-9a-fA-F]{40}$/);
        expect(a.native).toBe(a.token === EVM_NATIVE);
      }
    }
    expect(findAsset('BSC', 'bnb')?.native).toBe(true);
    expect(findAsset('BSC', 'DOGE')).toBeNull();
  });

  it('endereço de destino pelo formato da rede', () => {
    expect(validDestination('SOLANA', '7xKXq2Nf8wTzR1bV9mYcA3dLpE6sJ4hU9fQ2')).toBe(true);
    expect(validDestination('SOLANA', '0x1111111111111111111111111111111111111111')).toBe(false);
    expect(validDestination('BSC', '0x1111111111111111111111111111111111111111')).toBe(true);
    expect(validDestination('BSC', EVM_NATIVE)).toBe(false);
    expect(validDestination('ETHEREUM', '7xKXq2Nf8wTzR1bV9mYcA3dLpE6sJ4hU9fQ2')).toBe(false);
  });
});
