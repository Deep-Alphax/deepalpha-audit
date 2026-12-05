import {
  CallOutcomeRow,
  MISS_POINTS,
  accuracyPct,
  buildStandings,
  overlaps,
  pickSeason,
  pointsFor,
  positionChange,
  prizeFor,
  searchPattern,
  xHandle,
} from './ranking.rules';

const t0 = new Date('2026-10-01T00:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);

const row = (p: Partial<CallOutcomeRow>): CallOutcomeRow => ({
  platform: 'DISCORD',
  authorKey: 'gary',
  chain: 'SOLANA',
  mint: 'm1',
  calledAt: at(0),
  multiple: 2,
  hit: true,
  ...p,
});

const KOLS: Record<string, string> = {
  'DISCORD:gary': 'k-gary',
  'TELEGRAM:gary_tg': 'k-gary',
  'DISCORD:owl': 'k-owl',
};
const kolOf = (platform: string, key: string) => KOLS[`${platform}:${key}`] ?? null;

describe('pointsFor', () => {
  it('degraus pelo múltiplo', () => {
    expect(pointsFor(12)).toBe(600);
    expect(pointsFor(10)).toBe(600);
    expect(pointsFor(5)).toBe(300);
    expect(pointsFor(3.2)).toBe(180);
    expect(pointsFor(2)).toBe(100);
    expect(pointsFor(1.7)).toBe(30);
  });

  it('abaixo de 1,5x ou sem MC perde pontos', () => {
    expect(pointsFor(1.2)).toBe(MISS_POINTS);
    expect(pointsFor(null)).toBe(MISS_POINTS);
    expect(pointsFor(Number.NaN)).toBe(MISS_POINTS);
  });
});

describe('buildStandings', () => {
  it('soma por KOL e ordena por pontos', () => {
    const s = buildStandings(
      [
        row({ mint: 'a', multiple: 5 }),
        row({ mint: 'b', multiple: 1.1, hit: false }),
        row({ authorKey: 'owl', mint: 'c', multiple: 12 }),
      ],
      kolOf,
    );
    expect(s).toEqual([
      { kolId: 'k-owl', position: 1, points: 600, calls: 1, hits: 1 },
      { kolId: 'k-gary', position: 2, points: 300 + MISS_POINTS, calls: 2, hits: 1 },
    ]);
  });

  it('mesmo token em vários grupos/plataformas conta UMA vez (a 1ª call)', () => {
    const s = buildStandings(
      [
        row({ mint: 'a', calledAt: at(10), multiple: 10 }),
        row({ platform: 'TELEGRAM', authorKey: 'gary_tg', mint: 'a', calledAt: at(0), multiple: 2 }),
      ],
      kolOf,
    );
    expect(s).toEqual([{ kolId: 'k-gary', position: 1, points: 100, calls: 1, hits: 1 }]);
  });

  it('1ª call ainda na janela: token pendente, não troca pela posterior', () => {
    const s = buildStandings(
      [
        row({ mint: 'a', calledAt: at(0), hit: null, multiple: null }),
        row({ mint: 'a', calledAt: at(5), multiple: 10 }),
      ],
      kolOf,
    );
    expect(s).toEqual([]);
  });

  it('autor que não é KOL do índice não entra', () => {
    expect(buildStandings([row({ authorKey: 'random' })], kolOf)).toEqual([]);
  });

  it('empate: mais acertos, depois menos calls', () => {
    const KOL2: Record<string, string> = { 'DISCORD:a': 'A', 'DISCORD:b': 'B', 'DISCORD:c': 'C' };
    const of = (p: string, k: string) => KOL2[`${p}:${k}`] ?? null;
    const s = buildStandings(
      [
        // A: 100 pts, 1 acerto, 1 call
        row({ authorKey: 'a', mint: 'x', multiple: 2 }),
        // B: 100 + 30 + 30 - 20 = 140 pts
        row({ authorKey: 'b', mint: 'x', multiple: 2.5 }),
        row({ authorKey: 'b', mint: 'y', multiple: 1.6, hit: false }),
        row({ authorKey: 'b', mint: 'z', multiple: 1.6, hit: false }),
        row({ authorKey: 'b', mint: 'w', multiple: 1, hit: false }),
        // C: 30 × 4 - 20 = 100 pts, 0 acertos → abaixo de A
        row({ authorKey: 'c', mint: 'x', multiple: 1.6, hit: false }),
        row({ authorKey: 'c', mint: 'y', multiple: 1.6, hit: false }),
        row({ authorKey: 'c', mint: 'z', multiple: 1.6, hit: false }),
        row({ authorKey: 'c', mint: 'w', multiple: 1.6, hit: false }),
        row({ authorKey: 'c', mint: 'v', multiple: 1, hit: false }),
      ],
      of,
    );
    // A=100 (1 acerto, 1 call), B=100+30+30-20=140, C=30*4-20=100 (0 acertos)
    expect(s.map((x) => [x.kolId, x.points, x.position])).toEqual([
      ['B', 140, 1],
      ['A', 100, 2],
      ['C', 100, 3],
    ]);
  });
});

describe('helpers', () => {
  it('acerto, variação e prêmio', () => {
    expect(accuracyPct(0, 0)).toBe(0);
    expect(accuracyPct(2, 3)).toBe(67);
    expect(positionChange(4, 6)).toBe(2);
    expect(positionChange(4, 2)).toBe(-2);
    expect(positionChange(4, null)).toBeNull();
    expect(prizeFor([10000, 5000, 2500], 2)).toBe(5000);
    expect(prizeFor([10000, 0], 2)).toBeNull();
    expect(prizeFor([10000], 4)).toBeNull();
  });

  it('pickSeason: ativa > encerrada há <7d > próxima > última encerrada', () => {
    const now = new Date('2026-10-20T00:00:00Z');
    const d = (s: string) => new Date(s);
    const active = { id: 'a', startsAt: d('2026-10-01'), endsAt: d('2026-11-01') };
    const recent = { id: 'r', startsAt: d('2026-09-01'), endsAt: d('2026-10-15') };
    const old = { id: 'o', startsAt: d('2026-08-01'), endsAt: d('2026-09-01') };
    const next = { id: 'n', startsAt: d('2026-11-01'), endsAt: d('2026-12-01') };
    expect(pickSeason([old, next, active], now)?.id).toBe('a');
    expect(pickSeason([old, next, recent], now)?.id).toBe('r');
    expect(pickSeason([old, next], now)?.id).toBe('n');
    expect(pickSeason([old], now)?.id).toBe('o');
    expect(pickSeason([], now)).toBeNull();
  });

  it('sobreposição meio-aberta', () => {
    const d = (s: string) => new Date(s);
    const a = { startsAt: d('2026-10-01'), endsAt: d('2026-11-01') };
    expect(overlaps(a, { startsAt: d('2026-11-01'), endsAt: d('2026-12-01') })).toBe(false);
    expect(overlaps(a, { startsAt: d('2026-10-31'), endsAt: d('2026-12-01') })).toBe(true);
  });

  it('handle do X só vira link se for válido', () => {
    expect(xHandle('@reefcalls')).toBe('reefcalls');
    expect(xHandle('https://x.com/evil')).toBeNull();
    expect(xHandle('a b')).toBeNull();
    expect(xHandle('')).toBeNull();
  });

  it('busca escapa curingas do ILIKE', () => {
    expect(searchPattern('@gary')).toBe('%gary%');
    expect(searchPattern('a%_b')).toBe('%a\\%\\_b%');
    expect(searchPattern('  ')).toBeNull();
  });
});
