import { CopyConfig, DEFAULT_COPY_CONFIG } from './copy-config';
import {
  BuyFacts,
  FEE_RESERVE_SOL,
  SellFacts,
  balanceRecovered,
  buyAmount,
  decideBuy,
  decideSell,
  lossLimitHit,
  sellFraction,
  targetsToFire,
} from './copy-engine.rules';

const cfg = (over: Partial<CopyConfig> = {}): CopyConfig => ({ ...DEFAULT_COPY_CONFIG, ...over });

const buyFacts = (over: Partial<BuyFacts> = {}): BuyFacts => ({
  status: 'ACTIVE',
  stopReason: null,
  config: cfg(),
  kolQuoteSol: 3.5,
  token: { mcUsd: 400_000, liquidityUsd: 60_000, deepScore: 70 },
  buysToday: 0,
  alreadyBought: false,
  balanceSol: 10,
  globalMaxBuySol: 5,
  ...over,
});

describe('buyAmount', () => {
  it('igual a ele até o teto', () => {
    expect(buyAmount(cfg(), 3.5, 5)).toBe(0.5);
    expect(buyAmount(cfg(), 0.2, 5)).toBe(0.2);
  });
  it('valor fixo ignora o valor dele', () => {
    expect(buyAmount(cfg({ buy: { mode: 'fixed', amountSol: 0.25, percent: 10 } }), 9, 5)).toBe(0.25);
  });
  it('% dele até o teto', () => {
    const c = cfg({ buy: { mode: 'percent', amountSol: 1, percent: 10 } });
    expect(buyAmount(c, 3.5, 5)).toBe(0.35);
    expect(buyAmount(c, 30, 5)).toBe(1);
  });
  it('teto global vence o do usuário', () => {
    expect(buyAmount(cfg({ buy: { mode: 'fixed', amountSol: 3, percent: 10 } }), 1, 2)).toBe(2);
  });
});

describe('decideBuy', () => {
  it('copia quando tudo passa', () => {
    expect(decideBuy(buyFacts())).toEqual({ decision: 'PENDING', planSol: 0.5 });
  });

  it('pausado e parado não copiam', () => {
    expect(decideBuy(buyFacts({ status: 'PAUSED' }))).toMatchObject({ decision: 'NOT_COPIED', reason: 'paused' });
    expect(decideBuy(buyFacts({ status: 'STOPPED', stopReason: 'LOW_BALANCE' }))).toMatchObject({
      decision: 'NOT_COPIED',
      reason: 'low_balance',
    });
    expect(decideBuy(buyFacts({ status: 'STOPPED', stopReason: 'LOSS_LIMIT' }))).toMatchObject({
      reason: 'stopped:loss_limit',
    });
  });

  it('Deep Score abaixo do mínimo e desconhecido são ignorados (fail secure)', () => {
    expect(decideBuy(buyFacts({ token: { mcUsd: 400_000, liquidityUsd: 60_000, deepScore: 48 } }))).toMatchObject({
      decision: 'IGNORED',
      reason: 'deep_score:48',
    });
    expect(decideBuy(buyFacts({ token: { mcUsd: 400_000, liquidityUsd: 60_000, deepScore: null } }))).toMatchObject({
      reason: 'deep_score_unknown',
    });
  });

  it('sem mínimo de Deep Score, score desconhecido passa', () => {
    const c = cfg({ protection: { ...DEFAULT_COPY_CONFIG.protection, minDeepScore: null } });
    expect(decideBuy(buyFacts({ config: c, token: { mcUsd: 400_000, liquidityUsd: 60_000, deepScore: null } })).decision).toBe(
      'PENDING',
    );
  });

  it('filtros de MC e liquidez', () => {
    expect(decideBuy(buyFacts({ token: { mcUsd: 20_000, liquidityUsd: 60_000, deepScore: 70 } }))).toMatchObject({
      reason: 'mc_below_min',
    });
    expect(decideBuy(buyFacts({ token: { mcUsd: 9e6, liquidityUsd: 60_000, deepScore: 70 } }))).toMatchObject({
      reason: 'mc_above_max',
    });
    expect(decideBuy(buyFacts({ token: { mcUsd: null, liquidityUsd: 60_000, deepScore: 70 } }))).toMatchObject({
      reason: 'mc_unknown',
    });
    expect(decideBuy(buyFacts({ token: { mcUsd: 400_000, liquidityUsd: 5_000, deepScore: 70 } }))).toMatchObject({
      reason: 'liquidity_below_min',
    });
  });

  it('compra única por token e limite do dia', () => {
    expect(decideBuy(buyFacts({ alreadyBought: true }))).toMatchObject({ decision: 'IGNORED', reason: 'already_bought' });
    expect(decideBuy(buyFacts({ buysToday: 5 }))).toMatchObject({ decision: 'NOT_COPIED', reason: 'daily_limit' });
  });

  it('saldo baixo para o copy; leitura falha não compra', () => {
    const low = decideBuy(buyFacts({ balanceSol: 0.5 }));
    expect(low).toMatchObject({ decision: 'NOT_COPIED', reason: 'low_balance', stopForBalance: true });
    expect(decideBuy(buyFacts({ balanceSol: null }))).toMatchObject({ reason: 'balance_unavailable' });
    // Exatamente o necessário (compra + reserva + prioridade) passa.
    const exact = 0.5 + FEE_RESERVE_SOL + DEFAULT_COPY_CONFIG.execution.priorityFeeSol;
    expect(decideBuy(buyFacts({ balanceSol: exact })).decision).toBe('PENDING');
  });

  it('valor pequeno demais não vale a taxa', () => {
    expect(decideBuy(buyFacts({ kolQuoteSol: 0.001 }))).toMatchObject({ reason: 'amount_too_small' });
  });
});

describe('decideSell', () => {
  const sellFacts = (over: Partial<SellFacts> = {}): SellFacts => ({
    status: 'ACTIVE',
    stopReason: null,
    config: cfg(),
    positionTokens: 1000,
    kolSoldTokens: 500,
    kolHeldBefore: 1000,
    ...over,
  });

  it('vende a mesma fração dele', () => {
    expect(decideSell(sellFacts())).toEqual({ decision: 'PENDING', planFraction: 0.5 });
  });
  it('sem posição: nada a registrar', () => {
    expect(decideSell(sellFacts({ positionTokens: 0 }))).toBeNull();
  });
  it('não vender / minhas metas / pausado', () => {
    expect(decideSell(sellFacts({ config: cfg({ sell: { mode: 'none', targets: [] } }) }))).toMatchObject({
      reason: 'manual_sell',
    });
    expect(decideSell(sellFacts({ config: cfg({ sell: { mode: 'targets', targets: [] } }) }))).toMatchObject({
      reason: 'own_targets',
    });
    expect(decideSell(sellFacts({ status: 'PAUSED' }))).toMatchObject({ reason: 'paused' });
  });
  it('parado por saldo ainda vende; por perda não', () => {
    expect(decideSell(sellFacts({ status: 'STOPPED', stopReason: 'LOW_BALANCE' }))?.decision).toBe('PENDING');
    expect(decideSell(sellFacts({ status: 'STOPPED', stopReason: 'LOSS_LIMIT' }))).toMatchObject({
      decision: 'NOT_COPIED',
    });
  });
  it('fração: desconhecida ou ≥98% vira tudo', () => {
    expect(sellFraction(5, null)).toBe(1);
    expect(sellFraction(990, 1000)).toBe(1);
    expect(sellFraction(1, 3)).toBe(0.333333);
  });
});

describe('targetsToFire', () => {
  const targets = DEFAULT_COPY_CONFIG.sell.targets; // +100→50%, +300→100%, −50→100%
  const pos = (valueSol: number, targetsHit: number[] = []) => ({ tokens: 100, costSol: 1, valueSol, targetsHit });

  it('lucro +100% vende metade, uma vez', () => {
    expect(targetsToFire(pos(2), targets)).toEqual({ index: 0, fraction: 0.5 });
    expect(targetsToFire(pos(2, [0]), targets)).toBeNull();
  });
  it('várias de uma vez: a maior fração vence', () => {
    expect(targetsToFire(pos(4.5), targets)).toEqual({ index: 1, fraction: 1 });
  });
  it('perda −50% vende tudo', () => {
    expect(targetsToFire(pos(0.4), targets)).toEqual({ index: 2, fraction: 1 });
    expect(targetsToFire(pos(0.8), targets)).toBeNull();
  });
});

describe('limites', () => {
  it('perda em 24 h', () => {
    expect(lossLimitHit(20, { realizedSol: -0.3, unrealizedSol: -0.1, deployedSol: 2 })).toBe(true);
    expect(lossLimitHit(20, { realizedSol: -0.1, unrealizedSol: 0, deployedSol: 2 })).toBe(false);
    expect(lossLimitHit(null, { realizedSol: -9, unrealizedSol: 0, deployedSol: 1 })).toBe(false);
    expect(lossLimitHit(20, { realizedSol: -1, unrealizedSol: 0, deployedSol: 0 })).toBe(false);
  });
  it('saldo recuperado reativa', () => {
    expect(balanceRecovered(cfg(), 0.6)).toBe(true);
    expect(balanceRecovered(cfg(), 0.3)).toBe(false);
  });
});
