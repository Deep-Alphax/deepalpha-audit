import { KEEP_SNAPSHOTS, LeaderboardService } from './leaderboard.service';
import { sanitizeLeaderboardSnapshot } from './leaderboard-snapshot';

/**
 * Leaderboard servido da memória. O que estes testes travam:
 *  - casamento com o índice (handle do X normalizado ou alguma wallet), só
 *    preset não apagado, nível oficial = `tierOf(relevance)`;
 *  - filtro pelo nível EXIBIDO, ordem, página;
 *  - `change7d` contra a foto de ≥7 dias antes (não a de ontem);
 *  - endereço só para quem tem `kolWallets`;
 *  - sugestões do admin pela distância entre níveis;
 *  - a foto não é relida por requisição; ingestão substitui o dia e poda.
 */

const SOL_A = 'A1iceWa11etxxxxxxxxxxxxxxxxxxxxxxxxxx1';
const EVM_B = '0xb0b0000000000000000000000000000000000001';
const SOL_X = 'XunknownWa11etxxxxxxxxxxxxxxxxxxxxxxxx1';
const SOL_Y = 'YghostWa11etxxxxxxxxxxxxxxxxxxxxxxxxxx1';

const trader = (handle: string, over: Record<string, unknown> = {}) => ({
  handle,
  name: `${handle[0].toUpperCase()}${handle.slice(1)} Name`,
  avatarUrl: null,
  radarTier: 'gold',
  score: 50,
  pnlAll: null,
  pnl30: null,
  winRate: null,
  holdSec: null,
  tokens30: null,
  chains: ['solana'],
  risk: 'low',
  smartFollowers: null,
  followers: null,
  alerts: 0,
  breakdown: [],
  traits: [],
  reasons: [],
  wallets: [],
  ...over,
});

const wallet = (address: string, over: Record<string, unknown> = {}) => ({
  address,
  chain: address.startsWith('0x') ? 'bsc' : 'solana',
  ownerHandle: null,
  pnl30: null,
  pnlAll: null,
  winRate: null,
  holdSec: null,
  tokens30: null,
  washFlag: false,
  created: 0,
  ...over,
});

const snapshot = (
  takenAt: string,
  traders: unknown[],
  wallets: unknown[] = [],
) =>
  sanitizeLeaderboardSnapshot(
    { version: 1, takenAt, traders, wallets },
    new Date('2030-01-01'),
  );

const LATEST = snapshot(
  '2026-11-28T06:00:00Z',
  [
    trader('alice', {
      radarTier: 'super-alpha',
      score: 95,
      pnl30: 100,
      wallets: [SOL_A],
      smartFollowers: 10,
    }),
    trader('bob', {
      radarTier: 'gold',
      score: 60,
      pnl30: 500,
      chains: ['bsc'],
      wallets: [EVM_B],
    }),
    trader('carol', { radarTier: 'wood', score: 30 }),
    trader('dave', {
      radarTier: 'alpha',
      score: 85,
      pnl30: 900,
      risk: 'high',
      smartFollowers: 99,
    }),
  ],
  [
    wallet(SOL_A, { ownerHandle: 'Alice', pnl30: 10 }),
    wallet(EVM_B, { ownerHandle: 'bob', pnl30: 50, pnlAll: 10 }),
    wallet(SOL_X, { pnlAll: 5 }),
    wallet(SOL_Y, { ownerHandle: 'ghost', pnl30: 50, pnlAll: 100 }),
  ],
);

/** 8 dias antes: é a base do change7d. */
const BASE = snapshot(
  '2026-11-20T06:00:00Z',
  [trader('bob'), trader('alice'), trader('dave')],
  [wallet(EVM_B, { pnl30: 100 }), wallet(SOL_A, { pnl30: 50 })],
);

/** 3 dias antes: NÃO pode virar base (menos de 7 dias). */
const RECENT = snapshot('2026-11-25T06:00:00Z', [
  trader('dave'),
  trader('carol'),
  trader('alice'),
]);

const PRESETS = [
  // Handle pelo link do perfil; relevance 80 = alpha.
  {
    id: 'k1',
    name: 'Alice KOL',
    twitter: 'https://x.com/Alice',
    wallets: [],
    relevance: 80,
    deletedAt: null,
  },
  // Sem X: casa pela wallet (caixa diferente, EVM); relevance 50 = gold.
  {
    id: 'k2',
    name: 'Bob KOL',
    twitter: '',
    wallets: [
      { name: 'main', address: EVM_B.toUpperCase().replace('0X', '0x') },
    ],
    relevance: 50,
    deletedAt: null,
  },
  // Apagado: não casa.
  {
    id: 'k3',
    name: 'Carol KOL',
    twitter: 'carol',
    wallets: [],
    relevance: 90,
    deletedAt: new Date(),
  },
  // relevance 20 = wood; o radar diz alpha (5 níveis de distância).
  {
    id: 'k4',
    name: 'Dave KOL',
    twitter: '@Dave',
    wallets: [],
    relevance: 20,
    deletedAt: null,
  },
];

interface Row {
  id: string;
  day: Date;
  updatedAt: Date;
  data: unknown;
  takenAt?: Date;
}

const dayOf = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);

function makeService(
  initial: Array<{ data: ReturnType<typeof snapshot> }> = [
    LATEST,
    BASE,
    RECENT,
  ].map((data) => ({ data })),
) {
  let clock = 1;
  let seq = 0;
  const table: Row[] = initial.map(({ data }) => ({
    id: `s${++seq}`,
    day: dayOf(data.takenAt),
    updatedAt: new Date(clock++),
    data,
  }));
  const byDayDesc = () =>
    [...table].sort((a, b) => b.day.getTime() - a.day.getTime());
  const client = {
    leaderboardSnapshot: {
      findFirst: jest.fn(async ({ where }: any = {}) => {
        const lte: Date | undefined = where?.day?.lte;
        return (
          byDayDesc().find((r) => !lte || r.day.getTime() <= lte.getTime()) ??
          null
        );
      }),
      findMany: jest.fn(async ({ skip = 0 }: any = {}) =>
        byDayDesc()
          .slice(skip)
          .map((r) => ({ id: r.id })),
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const found = table.find(
          (r) => r.day.getTime() === where.day.getTime(),
        );
        if (found) {
          Object.assign(found, update, { updatedAt: new Date(clock++) });
          return { id: found.id };
        }
        const row = {
          id: `s${++seq}`,
          ...create,
          updatedAt: new Date(clock++),
        };
        table.push(row);
        return { id: row.id };
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const ids = new Set<string>(where.id.in);
        for (let i = table.length - 1; i >= 0; i--)
          if (ids.has(table[i].id)) table.splice(i, 1);
        return { count: ids.size };
      }),
    },
    kolPreset: {
      findMany: jest.fn(async ({ where }: any) =>
        PRESETS.filter((p) =>
          where?.deletedAt === null ? p.deletedAt === null : true,
        ),
      ),
    },
  };
  const service = new LeaderboardService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    {
      limitsFor: async (userId: string) => ({ kolWallets: userId === 'pro' }),
    } as any,
  );
  return {
    service,
    client,
    table,
    addRow: (data: ReturnType<typeof snapshot>) => {
      table.push({
        id: `s${++seq}`,
        day: dayOf(data.takenAt),
        updatedAt: new Date(clock++),
        data,
      });
    },
  };
}

describe('Leaderboard — casamento com o índice', () => {
  it('casa por handle (link/@) e por wallet; ignora preset apagado; nível = tierOf', async () => {
    const { service } = makeService();
    const { rows } = await service.traders('pro', {});
    const by = Object.fromEntries(rows.map((r) => [r.handle, r]));
    expect(by.alice.kol).toEqual({
      id: 'k1',
      name: 'Alice KOL',
      tier: 'alpha',
    });
    expect(by.bob.kol).toEqual({ id: 'k2', name: 'Bob KOL', tier: 'gold' });
    expect(by.carol.kol).toBeNull();
    expect(by.dave.kol).toEqual({ id: 'k4', name: 'Dave KOL', tier: 'wood' });
    // Exibido = índice quando há par, senão radar.
    expect(rows.map((r) => [r.handle, r.tier, r.radarTier])).toEqual([
      ['alice', 'alpha', 'super-alpha'],
      ['bob', 'gold', 'gold'],
      ['carol', 'wood', 'wood'],
      ['dave', 'wood', 'alpha'],
    ]);
  });
});

describe('Leaderboard — traders: filtro, ordem e página', () => {
  const handles = (rows: Array<{ handle: string }>) =>
    rows.map((r) => r.handle);

  it('ordem padrão = rank da foto, com total', async () => {
    const { service } = makeService();
    const page = await service.traders('pro', {});
    expect(handles(page.rows)).toEqual(['alice', 'bob', 'carol', 'dave']);
    expect(page.rows.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    expect(page.total).toBe(4);
  });

  it('tier compara com o nível EXIBIDO (lista por vírgula)', async () => {
    const { service } = makeService();
    expect(
      handles((await service.traders('pro', { tier: 'alpha' })).rows),
    ).toEqual(['alice']);
    expect((await service.traders('pro', { tier: 'super-alpha' })).total).toBe(
      0,
    );
    expect(
      handles((await service.traders('pro', { tier: 'wood,gold' })).rows),
    ).toEqual(['bob', 'carol', 'dave']);
  });

  it('chain, risk, inIndex e busca (sem @, sem caixa, handle ou nome)', async () => {
    const { service } = makeService();
    expect(
      handles((await service.traders('pro', { chain: 'bsc' })).rows),
    ).toEqual(['bob']);
    expect(
      handles((await service.traders('pro', { risk: 'high' })).rows),
    ).toEqual(['dave']);
    expect(
      handles((await service.traders('pro', { inIndex: 'true' })).rows),
    ).toEqual(['alice', 'bob', 'dave']);
    expect(
      handles((await service.traders('pro', { search: '@ALI' })).rows),
    ).toEqual(['alice']);
    expect(
      handles((await service.traders('pro', { search: 'carol name' })).rows),
    ).toEqual(['carol']);
  });

  it('ordena por campo com null no fim e pagina', async () => {
    const { service } = makeService();
    expect(
      handles((await service.traders('pro', { sort: 'pnl30' })).rows),
    ).toEqual(['dave', 'bob', 'alice', 'carol']);
    expect(
      handles((await service.traders('pro', { sort: 'smart' })).rows),
    ).toEqual(['dave', 'alice', 'bob', 'carol']);
    expect(
      handles((await service.traders('pro', { sort: 'score' })).rows),
    ).toEqual(['alice', 'dave', 'bob', 'carol']);
    const page = await service.traders('pro', { offset: 1, limit: 2 });
    expect(handles(page.rows)).toEqual(['bob', 'carol']);
    expect(page.total).toBe(4);
  });
});

describe('Leaderboard — change7d', () => {
  it('compara com a foto de ≥7 dias antes; sem base = null', async () => {
    const { service } = makeService();
    const { rows } = await service.traders('pro', {});
    // Base: bob 1, alice 2, dave 3 (carol ausente).
    expect(rows.map((r) => [r.handle, r.change7d])).toEqual([
      ['alice', 1],
      ['bob', -1],
      ['carol', null],
      ['dave', -1],
    ]);
  });

  it('wallets: posição pelo PnL 30d (empate pelo histórico) e change7d', async () => {
    const { service } = makeService();
    const { rows } = await service.wallets('pro', {});
    expect(rows.map((r) => [r.address, r.rank, r.change7d])).toEqual([
      [SOL_Y, 1, null],
      [EVM_B, 2, -1],
      [SOL_A, 3, -1],
      [SOL_X, 4, null],
    ]);
  });

  it('só uma foto (ou todas com menos de 7 dias) → change7d null', async () => {
    const { service } = makeService([{ data: LATEST }, { data: RECENT }]);
    const { rows } = await service.traders('pro', {});
    expect(rows.every((r) => r.change7d === null)).toBe(true);
  });
});

describe('Leaderboard — wallets por plano', () => {
  it('sem kolWallets: traders sem endereço (com a contagem) e aba Wallets travada', async () => {
    const { service } = makeService();
    const traders = await service.traders('free', {});
    expect(traders.rows[0].wallets).toEqual([]);
    expect(traders.rows[0].walletCount).toBe(1);
    expect(await service.wallets('free', { search: SOL_A })).toEqual({
      locked: true,
      rows: [],
      total: 0,
    });
    expect((await service.overview('free')).walletsLocked).toBe(true);
  });

  it('com kolWallets: endereços, dono com nível exibido e kolId', async () => {
    const { service } = makeService();
    expect((await service.traders('pro', {})).rows[0].wallets).toEqual([SOL_A]);
    const page = await service.wallets('pro', {});
    expect(page.locked).toBe(false);
    expect(page.total).toBe(4);
    const b = page.rows.find((r) => r.address === EVM_B)!;
    expect(b.owner).toEqual({
      handle: 'bob',
      name: 'Bob Name',
      avatarUrl: null,
      tier: 'gold',
      kolId: 'k2',
    });
    expect(b).not.toHaveProperty('ownerHandle');
    // Dono desconhecido (handle fora da foto) = null.
    expect(page.rows.find((r) => r.address === SOL_Y)!.owner).toBeNull();
  });

  it('filtro de wallets: tier do dono, chain e busca por endereço ou dono', async () => {
    const { service } = makeService();
    const addrs = async (q: object) =>
      (await service.wallets('pro', q)).rows.map((r) => r.address);
    expect(await addrs({ tier: 'gold' })).toEqual([EVM_B]);
    expect(await addrs({ chain: 'bsc' })).toEqual([EVM_B]);
    expect(await addrs({ search: '@alice' })).toEqual([SOL_A]);
    expect(await addrs({ search: '0xB0B0' })).toEqual([EVM_B]);
    expect(await addrs({ sort: 'pnlAll' })).toEqual([
      SOL_Y,
      EVM_B,
      SOL_X,
      SOL_A,
    ]);
  });
});

describe('Leaderboard — visão geral e sugestões do admin', () => {
  it('visão geral: data, contagens e níveis do radar', async () => {
    const { service } = makeService();
    const o = await service.overview('pro');
    expect(o.snapshot).toEqual({
      takenAt: '2026-11-28T06:00:00.000Z',
      traders: 4,
      wallets: 4,
    });
    expect(o.tiers).toMatchObject({
      'super-alpha': 1,
      alpha: 1,
      gold: 1,
      wood: 1,
      diamond: 0,
    });
    expect(o.walletsLocked).toBe(false);
  });

  it('sem foto no banco', async () => {
    const { service } = makeService([]);
    const o = await service.overview('pro');
    expect(o.snapshot).toBeNull();
    expect(o.tiers.wood).toBe(0);
    expect(await service.traders('pro', {})).toEqual({ rows: [], total: 0 });
    expect(await service.suggestions()).toEqual({ rows: [] });
  });

  it('só KOLs do índice com nível diferente, maior distância primeiro', async () => {
    const { service } = makeService();
    expect((await service.suggestions()).rows).toEqual([
      {
        kolId: 'k4',
        name: 'Dave KOL',
        handle: 'dave',
        indexTier: 'wood',
        radarTier: 'alpha',
        score: 85,
      },
      {
        kolId: 'k1',
        name: 'Alice KOL',
        handle: 'alice',
        indexTier: 'alpha',
        radarTier: 'super-alpha',
        score: 95,
      },
    ]);
  });
});

describe('Leaderboard — cache e ingestão', () => {
  // Só o relógio é falso: a ingestão recusa `takenAt` no futuro.
  beforeAll(() => {
    jest.useFakeTimers({
      now: new Date('2026-11-29T00:00:00Z'),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
      ],
    });
  });
  afterAll(() => jest.useRealTimers());

  it('não relê a foto por requisição; edição do índice só refaz o casamento', async () => {
    const { service, client } = makeService();
    await service.overview('pro');
    await service.traders('pro', { sort: 'score' });
    await service.wallets('pro', {});
    // 1ª carga: a mais recente + a base. Nada depois.
    expect(client.leaderboardSnapshot.findFirst).toHaveBeenCalledTimes(2);
    expect(client.kolPreset.findMany).toHaveBeenCalledTimes(1);

    service.onPresetChanged();
    await service.traders('pro', {});
    expect(client.leaderboardSnapshot.findFirst).toHaveBeenCalledTimes(2);
    expect(client.kolPreset.findMany).toHaveBeenCalledTimes(2);
  });

  it('ingestão: grava, responde contagens e o cache passa a servir a foto nova', async () => {
    const { service, client } = makeService();
    await service.overview('pro');
    const res = await service.ingest({
      version: 1,
      takenAt: new Date().toISOString(),
      traders: [trader('zed', { radarTier: 'diamond' }), { handle: '' }],
      wallets: [],
    });
    expect(res).toEqual({
      id: expect.any(String),
      takenAt: expect.any(String),
      traders: 1,
      wallets: 0,
    });
    expect(client.leaderboardSnapshot.upsert).toHaveBeenCalledTimes(1);
    const page = await service.traders('pro', {});
    expect(page.rows.map((r) => r.handle)).toEqual(['zed']);
  });

  it('reenviar o mesmo dia UTC substitui a foto', async () => {
    const { service, table } = makeService([]);
    await service.ingest({
      version: 1,
      takenAt: '2026-11-28T01:00:00Z',
      traders: [trader('a')],
      wallets: [],
    });
    await service.ingest({
      version: 1,
      takenAt: '2026-11-28T20:00:00Z',
      traders: [trader('b')],
      wallets: [],
    });
    expect(table).toHaveLength(1);
    expect(
      (await service.traders('pro', {})).rows.map((r) => r.handle),
    ).toEqual(['b']);
  });

  it(`guarda só as últimas ${KEEP_SNAPSHOTS} fotos`, async () => {
    const old = Array.from({ length: KEEP_SNAPSHOTS }, (_, i) => ({
      data: snapshot(new Date(Date.UTC(2026, 9, 1 + i)).toISOString(), [
        trader('x'),
      ]),
    }));
    const { service, table } = makeService(old);
    await service.ingest({
      version: 1,
      takenAt: '2026-11-28T06:00:00Z',
      traders: [trader('y')],
      wallets: [],
    });
    expect(table).toHaveLength(KEEP_SNAPSHOTS);
    expect(table.some((r) => r.day.getTime() === Date.UTC(2026, 9, 1))).toBe(
      false,
    );
  });

  it('ingestão inválida não grava nada', async () => {
    const { service, client } = makeService();
    await expect(service.ingest({ version: 2 })).rejects.toThrow();
    expect(client.leaderboardSnapshot.upsert).not.toHaveBeenCalled();
  });

  it('conferência periódica pega foto nova de outra instância', async () => {
    const { service, addRow } = makeService();
    await service.overview('pro');
    addRow(snapshot('2026-11-29T06:00:00Z', [trader('nova')]));
    await service.refreshTick();
    expect(
      (await service.traders('pro', {})).rows.map((r) => r.handle),
    ).toEqual(['nova']);
  });
});
