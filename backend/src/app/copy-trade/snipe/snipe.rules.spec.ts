import { BadRequestException } from '@nestjs/common';
import { DEFAULT_SNIPE_CONFIG, SnipeConfig, SnipeRule, checkSnipeConfig, sellDelay, slippageFor } from './snipe-config';
import { decideLaunchBuy, devStats, entryPrice, ruleToFire, sellRunAt } from './snipe.rules';
import { backfillRow } from './pump-launches.service';

const now = new Date('2026-10-22T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const MINT = 'Tok1111111111111111111111111111111111111111';
const DEV = 'DEVx9rQ4mWbP2tLz8KcYv1HnA5sJ7dEk3Pa';

const cfg = (p: Partial<SnipeConfig> = {}): SnipeConfig => ({ ...structuredClone(DEFAULT_SNIPE_CONFIG), ...p });
const rules = (r: SnipeRule[]): SnipeConfig => cfg({ sell: { mode: 'rules', rules: r } });

describe('devStats', () => {
  it('taxa de migração de 30d, melhor múltiplo e as barrinhas do mais antigo ao mais novo', () => {
    const s = devStats(
      [
        { createdAt: daysAgo(40), migrated: true, launchMcSol: 28, peakMcSol: 28 * 18 },
        { createdAt: daysAgo(10), migrated: true, launchMcSol: 28, peakMcSol: 56 },
        { createdAt: daysAgo(5), migrated: false, launchMcSol: 28, peakMcSol: 30 },
        { createdAt: daysAgo(2), migrated: false, launchMcSol: null, peakMcSol: 90 },
      ],
      now,
    )!;
    expect(s.tokens).toBe(4);
    expect(s.migrated).toBe(2);
    expect(s.migrationRate).toBe(33); // 1 de 3 nos últimos 30 dias
    expect(s.bestMultiple).toBe(18);
    expect(s.recent).toEqual([true, true, false, false]);
    expect(s.lastLaunchAt).toBe(daysAgo(2).toISOString());
  });

  it('sem lançamento → null; sem token na janela → taxa null', () => {
    expect(devStats([], now)).toBeNull();
    expect(devStats([{ createdAt: daysAgo(60), migrated: true, launchMcSol: null, peakMcSol: null }], now)?.migrationRate).toBeNull();
  });
});

describe('decideLaunchBuy', () => {
  it('ativo compra o valor, limitado pelo teto global; pausado registra e não compra', () => {
    expect(decideLaunchBuy({ status: 'ACTIVE', config: cfg({ amountSol: 3 }), globalMaxBuySol: 1 })).toEqual({ decision: 'PENDING', planSol: 1 });
    expect(decideLaunchBuy({ status: 'PAUSED', config: cfg(), globalMaxBuySol: 1 })).toEqual({ decision: 'NOT_COPIED', reason: 'paused' });
    expect(decideLaunchBuy({ status: 'DONE', config: cfg(), globalMaxBuySol: 1 }).decision).toBe('NOT_COPIED');
  });
});

describe('ruleToFire', () => {
  const base = { entryPrice: 1, price: 1, peak: 1, rulesFired: [] as number[], migrated: false, devSold: false };

  it('lucro e perda pela variação sobre a entrada; cada regra uma vez', () => {
    const r: SnipeRule[] = [
      { kind: 'tp', atPct: 100, sellPct: 50 },
      { kind: 'sl', atPct: -50, sellPct: 100 },
    ];
    expect(ruleToFire(r, { ...base, price: 2, peak: 2 })).toEqual({ index: 0, fraction: 0.5 });
    expect(ruleToFire(r, { ...base, price: 2, peak: 2, rulesFired: [0] })).toBeNull();
    expect(ruleToFire(r, { ...base, price: 0.5 })).toEqual({ index: 1, fraction: 1 });
    expect(ruleToFire(r, { ...base, price: 1.5, peak: 1.5 })).toBeNull();
  });

  it('trailing de lucro: só depois de subir e ainda em lucro', () => {
    const r: SnipeRule[] = [{ kind: 'trail_tp', pullbackPct: 20, sellPct: 100 }];
    expect(ruleToFire(r, { ...base, price: 1.6, peak: 2 })).toEqual({ index: 0, fraction: 1 }); // recuou 20% do topo
    expect(ruleToFire(r, { ...base, price: 1.7, peak: 2 })).toBeNull(); // recuou 15%
    expect(ruleToFire(r, { ...base, price: 0.8, peak: 1 })).toBeNull(); // nunca subiu: é caso de stop
    expect(ruleToFire(r, { ...base, price: 0.9, peak: 2 })).toBeNull(); // abaixo da entrada
  });

  it('trailing de perda: cai X% do maior preço, em lucro ou não', () => {
    const r: SnipeRule[] = [{ kind: 'trail_sl', dropPct: 30, sellPct: 100 }];
    expect(ruleToFire(r, { ...base, price: 0.7 })).toEqual({ index: 0, fraction: 1 });
    expect(ruleToFire(r, { ...base, price: 2.8, peak: 4 })).toEqual({ index: 0, fraction: 1 });
    expect(ruleToFire(r, { ...base, price: 3, peak: 4 })).toBeNull();
  });

  it('eventos: dev vendeu e migrou; atraso nunca dispara; maior fração vence', () => {
    const r: SnipeRule[] = [
      { kind: 'delay', minS: 5, maxS: 30 },
      { kind: 'dev_sold', sellPct: 50 },
      { kind: 'migrated', sellPct: 100 },
    ];
    expect(ruleToFire(r, base)).toBeNull();
    expect(ruleToFire(r, { ...base, devSold: true })).toEqual({ index: 1, fraction: 0.5 });
    expect(ruleToFire(r, { ...base, devSold: true, migrated: true })).toEqual({ index: 2, fraction: 1 });
  });

  it('sem preço válido não decide nada', () => {
    expect(ruleToFire([{ kind: 'sl', atPct: -50, sellPct: 100 }], { ...base, entryPrice: 0 })).toBeNull();
  });
});

describe('preço e atraso', () => {
  it('entrada em SOL por token (6 casas)', () => {
    expect(entryPrice(0.5, 1_000_000 * 1e6)).toBeCloseTo(5e-7);
    expect(entryPrice(1, 0)).toBe(0);
  });

  it('venda com atraso sorteado entre min e max; sem atraso = agora', () => {
    expect(sellRunAt(now, null)).toEqual(now);
    expect(sellRunAt(now, { minS: 5, maxS: 30 }, () => 0).getTime()).toBe(now.getTime() + 5_000);
    expect(sellRunAt(now, { minS: 5, maxS: 30 }, () => 1).getTime()).toBe(now.getTime() + 30_000);
  });
});

describe('checkSnipeConfig', () => {
  it('normaliza e aceita o padrão e as 7 regras', () => {
    expect(checkSnipeConfig(cfg())).toEqual(DEFAULT_SNIPE_CONFIG);
    const all = rules([
      { kind: 'tp', atPct: 100, sellPct: 50 },
      { kind: 'sl', atPct: -50, sellPct: 100 },
      { kind: 'trail_tp', pullbackPct: 20, sellPct: 100 },
      { kind: 'trail_sl', dropPct: 30, sellPct: 100 },
      { kind: 'delay', minS: 5, maxS: 30 },
      { kind: 'dev_sold', sellPct: 100 },
      { kind: 'migrated', sellPct: 100 },
    ]);
    expect(checkSnipeConfig(all).sell.rules).toHaveLength(7);
    expect(sellDelay(all)).toEqual({ minS: 5, maxS: 30 });
  });

  it('recusa: dois atrasos, só atraso, perda positiva, min > max, valor fora da faixa', () => {
    const bad = (c: SnipeConfig) => expect(() => checkSnipeConfig(c)).toThrow(BadRequestException);
    bad(rules([{ kind: 'delay', minS: 1, maxS: 2 }, { kind: 'delay', minS: 1, maxS: 2 }, { kind: 'tp', atPct: 50, sellPct: 100 }]));
    bad(rules([{ kind: 'delay', minS: 1, maxS: 2 }]));
    bad(rules([{ kind: 'sl', atPct: 10, sellPct: 100 }]));
    bad(rules([{ kind: 'delay', minS: 30, maxS: 5 }, { kind: 'tp', atPct: 50, sellPct: 100 }]));
    bad(cfg({ amountSol: 0 }));
    bad(cfg({ maxTokens: 0 }));
  });

  it('modo "não vender" descarta as regras; slippage automático por lado', () => {
    const c = checkSnipeConfig(cfg({ sell: { mode: 'none', rules: [{ kind: 'tp', atPct: 50, sellPct: 100 }] } }));
    expect(c.sell.rules).toEqual([]);
    expect(slippageFor(c, 'BUY')).toBe(3000);
    expect(slippageFor({ ...c, execution: { ...c.execution, slippageBps: 800 } }, 'SELL')).toBe(800);
  });
});

describe('backfillRow', () => {
  it('moeda da pump.fun → lançamento; criador diferente ou sem data fica de fora', () => {
    const row = backfillRow({ mint: MINT, creator: DEV, symbol: 'GLUB', created_timestamp: 1_760_000_000_000, complete: true, market_cap: 400 }, DEV)!;
    expect(row).toMatchObject({ mint: MINT, creator: DEV, migrated: true, createdAt: new Date(1_760_000_000_000) });
    expect(Number(row.peakMcSol)).toBe(400);
    expect(backfillRow({ mint: MINT, creator: 'Other1111111111111111111111111111111111', created_timestamp: 1 }, DEV)).toBeNull();
    expect(backfillRow({ mint: MINT, creator: DEV }, DEV)).toBeNull();
  });
});
