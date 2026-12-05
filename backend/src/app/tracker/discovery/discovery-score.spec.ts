import { buildCandidates, discoveryScore, DiscoveryRunner } from './discovery-score';

const runners: DiscoveryRunner[] = [
  { chain: 'SOLANA', mint: 'm1', symbol: 'AAA' }, // mais novo
  { chain: 'SOLANA', mint: 'm2', symbol: 'BBB' },
  { chain: 'SOLANA', mint: 'm3', symbol: null },
  { chain: 'SOLANA', mint: 'm4', symbol: 'DDD' },
];

describe('buildCandidates', () => {
  it('monta pattern (mais novo primeiro), caught/total e recentTokens', () => {
    const out = buildCandidates(
      runners,
      [
        { mint: 'm1', address: 'w1' },
        { mint: 'm3', address: 'w1' },
        { mint: 'm4', address: 'w1' },
        { mint: 'm2', address: 'w2' },
      ],
      { minCaught: 2, topN: 30 },
    );
    expect(out).toEqual([
      {
        address: 'w1',
        runnersCaught: 3,
        runnersTotal: 4,
        pattern: [true, false, true, true],
        recentTokens: [
          { mint: 'm1', symbol: 'AAA', chain: 'SOLANA' },
          { mint: 'm3', symbol: null, chain: 'SOLANA' },
          { mint: 'm4', symbol: 'DDD', chain: 'SOLANA' },
        ],
      },
    ]);
  });

  it('limita recentTokens a 3 e ignora compradores duplicados e mints fora da lista', () => {
    const out = buildCandidates(
      runners,
      [
        { mint: 'm1', address: 'w' },
        { mint: 'm1', address: 'w' },
        { mint: 'm2', address: 'w' },
        { mint: 'm3', address: 'w' },
        { mint: 'm4', address: 'w' },
        { mint: 'old', address: 'x' },
        { mint: 'm1', address: 'x' },
      ],
      { minCaught: 2, topN: 30 },
    );
    expect(out).toHaveLength(1);
    expect(out[0].runnersCaught).toBe(4);
    expect(out[0].recentTokens.map((t) => t.mint)).toEqual(['m1', 'm2', 'm3']);
  });

  it('ordena por caught, depois por quem pegou o mais recente, e corta no topN', () => {
    const out = buildCandidates(
      runners,
      [
        { mint: 'm3', address: 'b' },
        { mint: 'm4', address: 'b' },
        { mint: 'm1', address: 'a' },
        { mint: 'm4', address: 'a' },
        { mint: 'm1', address: 'c' },
        { mint: 'm2', address: 'c' },
        { mint: 'm3', address: 'c' },
      ],
      { minCaught: 2, topN: 2 },
    );
    expect(out.map((c) => c.address)).toEqual(['c', 'a']);
  });

  it('sem runners → vazio', () => {
    expect(buildCandidates([], [{ mint: 'm1', address: 'w' }], { minCaught: 1, topN: 5 })).toEqual([]);
  });
});

describe('discoveryScore', () => {
  it('10 por runner + log10 do PnL positivo', () => {
    expect(discoveryScore(3, 1000)).toBe(33);
    expect(discoveryScore(2, null)).toBe(20);
    expect(discoveryScore(2, -5000)).toBe(20);
    expect(discoveryScore(2, 0.5)).toBe(20);
  });

  it('PnL não passa à frente de quem pegou mais runners', () => {
    expect(discoveryScore(3, 0)).toBeGreaterThan(discoveryScore(2, 1e9));
  });
});
