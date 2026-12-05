import { BadRequestException } from '@nestjs/common';
import { Plan } from '@prisma/client';

import { limitsFor } from '../billing/plan-limits';
import { KolIndexService } from './kol-index.service';
import { profileSummary, sanitizeKolProfile, withoutWalletStats } from './kol-profile';

/**
 * Perfil de dados do KOL. O que estes testes travam:
 *  - o que chega do importador é saneado antes de ir para o banco (links só
 *    http/https, textos e listas com teto, números finitos);
 *  - o resumo do card é DERIVADO do perfil — o cliente não o envia;
 *  - a listagem filtra/ordena pelo resumo, sem ler foto nem perfil de todos;
 *  - o FREE não recebe as estatísticas por carteira (a chave é o endereço).
 */

const FULL = {
  v: 1,
  asOf: '2026-11-28',
  sources: ['GMGN', 'X'],
  risk: { band: 'high', score: 100, reasons: ['Median hold of 88 seconds'], caps: ['High farm risk'], capTier: 'Diamond' },
  perf: { pnl30d: 132293, winRate: 0.36, medianHoldS: 88, tokens30d: 4284, top1Pct: 25, nativeUsd: 183527, wallets: 7 },
  traits: [
    { kind: 'buff', id: 'hunter5x', label: '5x hunter ×4', why: 'Tokens that did 5x' },
    { kind: 'debuff', id: 'washFlag', label: 'GMGN wash label', why: 'GMGN label' },
    { kind: 'buff', id: 'sevenFigure', label: '7-figure lifetime', why: '' },
  ],
  attributes: [{ id: 'copy', score: 0, weight: 25 }],
  radarTier: 'diamond',
  reach: { followers: 242201, smartFollowers: 836 },
  research: {
    confidence: 'high',
    style: 'Scalper',
    styleSource: 'described by third parties',
    history: [{ when: 'Nov 2026', text: 'Bubblemaps report', source: 'bubblemaps.io', url: 'https://blog.bubblemaps.io/x' }],
    alerts: [{ kind: 'Allegation', text: 'About 30 linked wallets', source: 'cryptobriefing.com', url: 'https://cryptobriefing.com/x' }],
    affiliations: ['Axiom'],
  },
  walletStats: { So1Wallet: { pnl30d: 128859, flags: ['wash trader'] } },
};

describe('sanitizeKolProfile', () => {
  it('mantém um perfil válido como veio', () => {
    expect(sanitizeKolProfile(FULL)).toEqual(FULL);
  });

  it('null apaga o perfil; o que não é objeto v1 é recusado', () => {
    expect(sanitizeKolProfile(null)).toBeNull();
    expect(() => sanitizeKolProfile({ asOf: '2026-11-28' })).toThrow(BadRequestException);
    expect(() => sanitizeKolProfile([])).toThrow(BadRequestException);
    expect(() => sanitizeKolProfile({ v: 1, asOf: 'ontem' })).toThrow(BadRequestException);
  });

  it('link de fonte só http/https — o resto vira vazio, o texto fica', () => {
    const p = sanitizeKolProfile({
      ...FULL,
      research: {
        ...FULL.research,
        history: [
          { when: '2026', text: 'a', source: 's', url: 'javascript:alert(1)' },
          { when: '2026', text: 'b', source: 's', url: 'data:text/html,x' },
          { when: '2026', text: 'c', source: 's', url: 'http://ok.example/x' },
        ],
      },
    })!;
    expect(p.research!.history.map((h) => h.url)).toEqual(['', '', 'http://ok.example/x']);
    expect(p.research!.history.map((h) => h.text)).toEqual(['a', 'b', 'c']);
  });

  it('corta textos e listas no teto e descarta o que não tem forma', () => {
    const p = sanitizeKolProfile({
      v: 1,
      asOf: '2026-11-28',
      risk: { band: 'explosivo', score: 900, reasons: Array(50).fill('x'.repeat(999)) },
      perf: { pnl30d: Number.NaN, winRate: 7, medianHoldS: -5 },
      traits: [{ kind: 'buff', id: '', label: 'sem id' }, 'lixo', { id: 'ok', label: 'Ok' }],
      attributes: [{ id: 'copy', score: 'alto' }],
      radarTier: 'mythic',
      inventado: { a: 1 },
    })!;
    expect(p.risk.band).toBe('unrated');
    expect(p.risk.score).toBe(100);
    expect(p.risk.reasons).toHaveLength(20);
    expect(p.risk.reasons[0]).toHaveLength(300);
    expect(p.perf).toEqual({
      pnl30d: null, winRate: 1, medianHoldS: 0, tokens30d: null, top1Pct: null, nativeUsd: null, wallets: null,
    });
    expect(p.traits).toEqual([{ kind: 'buff', id: 'ok', label: 'Ok', why: '' }]);
    expect(p.attributes).toEqual([]);
    expect(p.radarTier).toBeNull();
    expect(p.research).toBeNull();
    expect(p).not.toHaveProperty('inventado');
  });

  it('recusa perfil grande demais', () => {
    const walletStats = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => ['W'.repeat(100) + i, { pnl30d: 1, flags: Array(6).fill('f'.repeat(40)) }]),
    );
    expect(() => sanitizeKolProfile({ ...FULL, walletStats })).toThrow(BadRequestException);
  });
});

describe('profileSummary', () => {
  it('deriva o resumo do card: até 3 medalhas, só de pontos fortes', () => {
    expect(profileSummary(sanitizeKolProfile(FULL))).toEqual({
      farmRisk: 'high', pnl30d: 132293, winRate: 0.36, researched: true, medals: ['hunter5x', 'sevenFigure'],
    });
  });

  it('sem perfil: tudo vazio', () => {
    expect(profileSummary(null)).toEqual({
      farmRisk: null, pnl30d: null, winRate: null, researched: false, medals: [],
    });
  });
});

// ── Serviço ──────────────────────────────────────────────────────────────────

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  wallets: [{ name: 'main', address: `So1${id}` }],
  squads: [],
  relevance: 50,
  types: [],
  twitter: '',
  telegramHandle: '',
  discordHandle: '',
  fomoHandle: '',
  notes: '',
  avatar: `data:image/png;base64,${id}`,
  profile: null,
  farmRisk: null,
  pnl30d: null,
  winRate: null,
  researched: false,
  medals: [],
  deletedAt: null,
  ...extra,
});

const ROWS = [
  row('semPerfil'),
  row('alto', { farmRisk: 'high', pnl30d: 132293, winRate: 0.36, researched: true, medals: ['hunter5x'], profile: FULL }),
  row('baixo', { farmRisk: 'low', pnl30d: 86499, winRate: 0.41 }),
  row('negativo', { farmRisk: 'medium', pnl30d: -90502, winRate: 0.46 }),
];

function makeService(plan: Plan = Plan.PRO, overrides: any[] = []) {
  const writes: any[] = [];
  const findMany = jest.fn(async (args: any = {}) => {
    const ids: string[] | undefined = args.where?.id?.in;
    return ids ? ROWS.filter((r) => ids.includes(r.id)) : ROWS;
  });
  const client = {
    kolPreset: {
      findMany,
      findFirst: jest.fn(async (args: any) => ROWS.find((r) => r.id === args.where.id) ?? null),
      findUnique: jest.fn(async (args: any) => ROWS.find((r) => r.id === args.where.id) ?? null),
      count: jest.fn(async () => ROWS.length),
      create: jest.fn(async (args: any) => {
        writes.push(args.data);
        return row('novo', args.data);
      }),
      update: jest.fn(async (args: any) => {
        writes.push(args.data);
        return row(args.where.id, args.data);
      }),
    },
    kolUserOverride: {
      findMany: jest.fn(async () => overrides),
      findUnique: jest.fn(async () => null),
      count: jest.fn(async () => 0),
    },
    $queryRaw: jest.fn(async () => []),
  };
  const service = new KolIndexService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { limitsFor: async () => limitsFor(plan) } as any,
  );
  return { service, writes, findMany };
}

describe('KOL index — perfil de dados', () => {
  it('a listagem não lê foto nem perfil do preset inteiro; busca as fotos só da página', async () => {
    const { service, findMany } = makeService();
    const page = await service.getIndex('u1', { limit: 2, sort: 'name' });

    const [all, avatars] = findMany.mock.calls.map((c) => c[0]);
    expect(all.select.avatar).toBeUndefined();
    expect(all.select.profile).toBeUndefined();
    expect(avatars.where.id.in).toEqual(page.items.map((i) => i.id));
    expect(avatars.select).toEqual({ id: true, avatar: true });
    expect(page.items.map((i) => i.avatar)).toEqual(page.items.map((i) => `data:image/png;base64,${i.id}`));
  });

  it('a foto da conta vence a do preset, e "" limpa', async () => {
    const o = (kolId: string, avatar: string) => ({
      kolId, avatar, name: null, relevance: null, types: null, squads: null, twitter: null, notes: null,
      walletsAdded: null, walletsRemoved: null, dismissedSidewallets: null, isCustom: false, deleted: false,
    });
    const { service } = makeService(Plan.PRO, [o('alto', 'data:image/png;base64,MINHA'), o('baixo', '')]);
    const page = await service.getIndex('u1', {});
    const by = Object.fromEntries(page.items.map((i) => [i.id, i.avatar]));
    expect(by.alto).toBe('data:image/png;base64,MINHA');
    expect(by.baixo).toBeNull();
    expect(by.semPerfil).toBe('data:image/png;base64,semPerfil');
  });

  it('cada item leva o resumo do card; KOL sem perfil conta como "unrated"', async () => {
    const { service } = makeService();
    const page = await service.getIndex('u1', {});
    const alto = page.items.find((i) => i.id === 'alto')!;
    expect(alto).toMatchObject({ farmRisk: 'high', pnl30d: 132293, winRate: 0.36, researched: true, medals: ['hunter5x'] });
    expect(alto).not.toHaveProperty('profile');
    expect(page.counts.byRisk).toEqual({ unrated: 1, high: 1, low: 1, medium: 1 });
    expect(page.viewCounts.researched).toBe(1);
  });

  it('filtra por risco e pelo recorte "researched"', async () => {
    const { service } = makeService();
    const ids = async (q: any) => (await service.getIndex('u1', q)).items.map((i) => i.id).sort();
    expect(await ids({ risks: 'high,unrated' })).toEqual(['alto', 'semPerfil']);
    expect(await ids({ risks: 'low' })).toEqual(['baixo']);
    expect(await ids({ view: 'researched' })).toEqual(['alto']);
  });

  it('ordena por PnL e por acerto, com quem não tem número no fim', async () => {
    const { service } = makeService();
    const ids = async (sort: any) => (await service.getIndex('u1', { sort })).items.map((i) => i.id);
    expect(await ids('pnl')).toEqual(['alto', 'baixo', 'negativo', 'semPerfil']);
    expect(await ids('winRate')).toEqual(['negativo', 'baixo', 'alto', 'semPerfil']);
  });

  it('o detalhe leva o perfil inteiro; KOL do PRO dá 403 para o FREE', async () => {
    const pro = await makeService(Plan.PRO).service.getOne('u1', 'alto');
    expect(pro.profile?.walletStats).toEqual(FULL.walletStats);

    // `alto` não tem `access` → conta como PRO (o padrão): fechado para o FREE
    await expect(makeService(Plan.FREE).service.getOne('u1', 'alto')).rejects.toMatchObject({
      response: { code: 'PLAN_REQUIRED' },
    });

    expect((await makeService().service.getOne('u1', 'semPerfil')).profile).toBeNull();
  });

  it('gravar o perfil saneia e deriva o resumo; ausente não mexe; null apaga', async () => {
    const { service, writes } = makeService();

    await service.updatePreset('alto', { profile: { ...FULL, inventado: 1 } as any });
    expect(writes[0].profile).toEqual(FULL);
    expect(writes[0]).toMatchObject({ farmRisk: 'high', pnl30d: 132293, winRate: 0.36, researched: true, medals: ['hunter5x', 'sevenFigure'] });

    await service.updatePreset('alto', { notes: 'só a nota' });
    expect(writes[1]).toEqual({ notes: 'só a nota' });

    await service.updatePreset('alto', { profile: null });
    expect(writes[2]).toMatchObject({ farmRisk: null, pnl30d: null, winRate: null, researched: false, medals: [] });
    expect(writes[2].profile).not.toEqual(FULL);

    await expect(service.updatePreset('alto', { profile: { v: 2 } as any })).rejects.toThrow(BadRequestException);
  });

  it('withoutWalletStats não muta o perfil original', () => {
    const p = sanitizeKolProfile(FULL)!;
    expect(withoutWalletStats(p)!.walletStats).toEqual({});
    expect(p.walletStats).toEqual(FULL.walletStats);
  });
});
