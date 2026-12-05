import { Chain, FeedPlatform, TradeSide } from '@prisma/client';
import { extractCalls } from '../../feed/ca-extract';
import { classifyFomoAlert } from './fomo-feed.service';
import { selectFreshCallouts, toPumpCapture, type PumpCallout } from './pump-callouts.service';
import { RateGovernor } from './rate-governor';

const SOL_MINT = '28ZqhjdtPy8HCZG2zqe5cMLDrD9nXeDUiEsF2LS6rJB6';

describe('pump.fun callouts', () => {
  const now = Date.parse('2026-10-01T12:00:00Z');
  const c = (id: string, minsAgo: number, mint = SOL_MINT): PumpCallout => ({
    calloutId: id,
    userId: 'W',
    coinMint: mint,
    createdAt: now - minsAgo * 60_000,
    thesis: 'Following Limfork here.',
    marketCap: 8860,
  });

  it('só os mais novos que a marca e recentes (≤15 min), em ordem cronológica', () => {
    const mark = now - 10 * 60_000;
    const out = selectFreshCallouts([c('a', 2), c('b', 12), c('c', 5), c('old', 60)], mark, now);
    expect(out.map((x) => x.calloutId)).toEqual(['c', 'a']);
  });

  it('descarta mint inválido (vai no link do feed)', () => {
    expect(selectFreshCallouts([c('x', 1, 'not-a-mint')], 0, now)).toEqual([]);
  });

  it('vira captura PUMPFUN com o CA extraível pelo link e o MC da call', () => {
    const cap = toPumpCapture(c('a', 1), 'WalletAbc');
    expect(cap).toMatchObject({
      platform: FeedPlatform.PUMPFUN,
      guildName: 'pump.fun',
      authorTag: 'WalletAbc',
      discordMessageId: 'pump:a',
      text: 'Following Limfork here.',
      embed: { marketCap: 8860 },
    });
    expect(extractCalls(cap.text, cap.links).mints).toEqual([{ chainType: 'SOLANA', mint: SOL_MINT }]);
  });
});

describe('FOMO alerts', () => {
  const base = {
    type: 'alert',
    eventId: 'e1',
    tradeId: 't1',
    trader: 'FrankDegods',
    token: 'PONS',
    tokenAddress: '0x39DBED3A00000000000000000000000000000001',
    chain: 'base',
    usdValue: 4000,
    ts: 1788378000000,
  };

  it('buy/sell viram trade (handle normalizado, EVM minúsculo, ref idempotente)', () => {
    expect(classifyFomoAlert({ ...base, alertType: 'buy' })).toMatchObject({
      kind: 'trade',
      handle: 'frankdegods',
      chain: Chain.BASE,
      mint: '0x39dbed3a00000000000000000000000000000001',
      side: TradeSide.BUY,
      usd: 4000,
      ref: 'fomo:t1',
    });
    expect(classifyFomoAlert({ ...base, alertType: 'sell' })).toMatchObject({ side: TradeSide.SELL });
  });

  it('thesis vira call com o texto', () => {
    expect(classifyFomoAlert({ ...base, alertType: 'thesis', thesis: 'dev is based' })).toMatchObject({
      kind: 'thesis',
      text: 'dev is based',
      ref: 'fomo:e1',
    });
  });

  it('ignora chain fora do Tracker, sem valor, sem token ou tipo desconhecido', () => {
    expect(classifyFomoAlert({ ...base, alertType: 'buy', chain: 'robinhood' })).toBeNull();
    expect(classifyFomoAlert({ ...base, alertType: 'buy', usdValue: 0 })).toBeNull();
    expect(classifyFomoAlert({ ...base, alertType: 'buy', tokenAddress: '' })).toBeNull();
    expect(classifyFomoAlert({ ...base, alertType: 'push' })).toBeNull();
    expect(classifyFomoAlert({ ...base, type: 'hello', alertType: 'buy' })).toBeNull();
  });
});

describe('RateGovernor (AIMD)', () => {
  it('sobe devagar com sucesso, corta pela metade e pausa no 429', () => {
    const g = new RateGovernor({ startPerMin: 20, minPerMin: 6, maxPerMin: 40 });
    for (let i = 0; i < 20; i++) g.onSuccess();
    expect(g.perMinute).toBeCloseTo(21, 0);
    const now = 1_000_000;
    g.onRateLimited(60_000, now);
    expect(g.perMinute).toBeCloseTo(10.5, 0);
    expect(g.nextDelayMs(now)).toBe(60_000);
    expect(g.nextDelayMs(now + 60_000)).toBeCloseTo(60_000 / g.perMinute, -2);
  });

  it('nunca passa do piso nem do teto', () => {
    const g = new RateGovernor({ startPerMin: 6, minPerMin: 6, maxPerMin: 8 });
    g.onRateLimited(0);
    expect(g.perMinute).toBe(6);
    for (let i = 0; i < 1000; i++) g.onSuccess();
    expect(g.perMinute).toBe(8);
  });
});

describe('RateGovernor — pausa limitada', () => {
  it('Retry-After absurdo vira no máximo 15 min de pausa', () => {
    const g = new RateGovernor({ startPerMin: 20, minPerMin: 6, maxPerMin: 40 });
    const now = 0;
    g.onRateLimited(3_600_000, now);
    expect(g.pausedForSec(now)).toBe(900);
    const h = new RateGovernor({ startPerMin: 2, minPerMin: 0.5, maxPerMin: 6 });
    h.onRateLimited(600_000, now); // pedido real da pump.fun: respeitado inteiro
    expect(h.pausedForSec(now)).toBe(600);
  });
});
