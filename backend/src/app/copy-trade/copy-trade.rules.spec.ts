import {
  STATS_WINDOW_DAYS,
  StatTrade,
  TOP_HIT_MIN_RESOLVED,
  kolStats,
  rankKols,
  summary,
} from './copy-trade.rules';

const now = new Date('2026-10-20T12:00:00Z');
const H = 60 * 60 * 1000;
const ago = (hours: number) => new Date(now.getTime() - hours * H);

const buy = (p: Partial<StatTrade>): StatTrade => ({
  mint: 'm1',
  side: 'BUY',
  tokenAmount: 100,
  quoteAmount: 1,
  at: ago(10),
  hit: null,
  ...p,
});
const sell = (p: Partial<StatTrade>): StatTrade => buy({ side: 'SELL', ...p });

describe('kolStats', () => {
  it('realiza vendas pelo custo médio', () => {
    const s = kolStats(
      [
        buy({ tokenAmount: 100, quoteAmount: 1, at: ago(30) }),
        buy({ tokenAmount: 100, quoteAmount: 3, at: ago(29) }),
        // custo médio 0,02 SOL/token; vende metade por 6 SOL → +4
        sell({ tokenAmount: 100, quoteAmount: 6, at: ago(5) }),
      ],
      now,
    );
    expect(s.pnlSol).toBe(4);
    expect(s.pnl24hSol).toBe(4);
    expect(s.avgBetSol).toBe(2);
    expect(s.buys).toBe(2);
    expect(s.sells).toBe(1);
    // ainda tem metade: posição não encerrada, sem tempo de holding
    expect(s.avgHoldMs).toBeNull();
  });

  it('mede o holding da abertura até a venda que encerra', () => {
    const s = kolStats(
      [buy({ at: ago(10) }), sell({ quoteAmount: 2, at: ago(8) })],
      now,
    );
    expect(s.avgHoldMs).toBe(2 * H);
    expect(s.pnlSol).toBe(1);
  });

  it('ignora venda sem compra conhecida e só realiza a parte coberta', () => {
    const s = kolStats(
      [
        sell({ mint: 'old', quoteAmount: 50, at: ago(3) }),
        buy({ tokenAmount: 100, quoteAmount: 1, at: ago(4) }),
        // vende 200 tendo 100: realiza metade da entrada (5 de 10) − custo 1
        sell({ tokenAmount: 200, quoteAmount: 10, at: ago(2) }),
      ],
      now,
    );
    expect(s.pnlSol).toBe(4);
    expect(s.sells).toBe(1);
  });

  it('usa compra anterior à janela como custo, sem contá-la nas métricas', () => {
    const before = ago(STATS_WINDOW_DAYS * 24 + 48);
    const s = kolStats(
      [buy({ quoteAmount: 2, at: before, hit: true }), sell({ quoteAmount: 3, at: ago(1) })],
      now,
    );
    expect(s.pnlSol).toBe(1);
    expect(s.buys).toBe(0);
    expect(s.resolved).toBe(0);
    expect(s.hitRate).toBeNull();
    expect(s.avgBetSol).toBeNull();
  });

  it('separa o resultado das últimas 24h', () => {
    const s = kolStats(
      [
        buy({ mint: 'a', at: ago(100) }),
        sell({ mint: 'a', quoteAmount: 3, at: ago(50) }),
        buy({ mint: 'b', at: ago(20) }),
        sell({ mint: 'b', quoteAmount: 0.5, at: ago(2) }),
      ],
      now,
    );
    expect(s.pnlSol).toBe(1.5);
    expect(s.pnl24hSol).toBe(-0.5);
  });

  it('acerto = compras com hit sobre compras avaliadas', () => {
    const s = kolStats(
      [
        buy({ hit: true }),
        buy({ mint: 'b', hit: false }),
        buy({ mint: 'c', hit: true }),
        buy({ mint: 'd', hit: null }),
      ],
      now,
    );
    expect(s.resolved).toBe(3);
    expect(s.hitRate).toBe(67);
    expect(s.tokens).toBe(4);
  });

  it('série acumulada fecha no resultado total, um ponto por dia', () => {
    const s = kolStats(
      [
        buy({ mint: 'a', at: ago(24 * 20) }),
        sell({ mint: 'a', quoteAmount: 3, at: ago(24 * 19) }),
        buy({ mint: 'b', at: ago(5) }),
        sell({ mint: 'b', quoteAmount: 0.5, at: ago(1) }),
      ],
      now,
    );
    expect(s.series).toHaveLength(STATS_WINDOW_DAYS);
    expect(s.series[0]).toBe(0);
    expect(s.series[STATS_WINDOW_DAYS - 1]).toBe(1.5);
    expect(Math.max(...s.series)).toBe(2);
  });

  it('recompra depois de sair abre posição nova', () => {
    const s = kolStats(
      [
        buy({ at: ago(10), quoteAmount: 1 }),
        sell({ at: ago(9), quoteAmount: 2 }),
        buy({ at: ago(8), quoteAmount: 4 }),
        sell({ at: ago(6), quoteAmount: 2 }),
      ],
      now,
    );
    // +1 na 1ª ida, −2 na 2ª (custo da recompra, não médio das duas)
    expect(s.pnlSol).toBe(-1);
    expect(s.avgHoldMs).toBe(1.5 * H);
  });

  it('agrega resultado por token, mais recente primeiro', () => {
    const s = kolStats(
      [
        buy({ mint: 'a', at: ago(10) }),
        buy({ mint: 'b', at: ago(9), quoteAmount: 2 }),
        sell({ mint: 'a', at: ago(1), quoteAmount: 3 }),
      ],
      now,
    );
    expect(s.tokenResults.map((t) => t.mint)).toEqual(['a', 'b']);
    expect(s.tokenResults[0]).toMatchObject({ boughtSol: 1, soldSol: 3, pnlSol: 2 });
    expect(s.tokenResults[1]).toMatchObject({ boughtSol: 2, soldSol: 0, pnlSol: 0 });
  });

  it('token: MC de entrada, aberto/fechado e quando fechou', () => {
    const s = kolStats(
      [
        buy({ mint: 'a', at: ago(10), mcUsd: 410_000 }),
        buy({ mint: 'a', at: ago(9), mcUsd: 900_000 }),
        sell({ mint: 'a', tokenAmount: 200, quoteAmount: 6, at: ago(2) }),
        buy({ mint: 'b', at: ago(5), mcUsd: 86_000 }),
      ],
      now,
    );
    const a = s.tokenResults.find((t) => t.mint === 'a')!;
    const b = s.tokenResults.find((t) => t.mint === 'b')!;
    expect(a).toMatchObject({ entryMcUsd: 410_000, open: false, firstBuyAt: ago(10), closedAt: ago(2) });
    expect(b).toMatchObject({ entryMcUsd: 86_000, open: true, closedAt: null });
  });

  it('o resumo não carrega série nem tokens', () => {
    const s = summary(kolStats([buy({})], now));
    expect(s).not.toHaveProperty('series');
    expect(s).not.toHaveProperty('tokenResults');
  });
});

describe('rankKols', () => {
  const stats = (p: Partial<ReturnType<typeof summary>>) => ({
    ...summary(kolStats([], now)),
    buys: 1,
    ...p,
  });

  it('ordena por resultado, inativos por último, empate por id', () => {
    const r = rankKols(
      [
        { id: 'c', stats: null },
        { id: 'b', stats: stats({ pnlSol: 5 }) },
        { id: 'a', stats: stats({ pnlSol: 5 }) },
        { id: 'd', stats: stats({ pnlSol: 9 }) },
      ],
      'pnl',
    );
    expect(r.map((x) => x.id)).toEqual(['d', 'a', 'b', 'c']);
  });

  it('"maior acerto" exige amostra mínima', () => {
    const r = rankKols(
      [
        { id: 'small', stats: stats({ hitRate: 100, resolved: 3 }) },
        { id: 'big', stats: stats({ hitRate: 60, resolved: TOP_HIT_MIN_RESOLVED }) },
      ],
      'hit',
    );
    expect(r.map((x) => x.id)).toEqual(['big', 'small']);
  });

  it('"hoje" ordena pelo resultado de 24h', () => {
    const r = rankKols(
      [
        { id: 'a', stats: stats({ pnlSol: 100, pnl24hSol: 1 }) },
        { id: 'b', stats: stats({ pnlSol: 1, pnl24hSol: 7 }) },
      ],
      'today',
    );
    expect(r.map((x) => x.id)).toEqual(['b', 'a']);
  });
});
