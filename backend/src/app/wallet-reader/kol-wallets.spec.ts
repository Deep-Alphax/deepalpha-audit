import { ForbiddenException } from '@nestjs/common';
import { Plan } from '@prisma/client';
import { limitsFor } from '../billing/plan-limits';
import { KolIndexService } from './kol-index.service';

/**
 * Acesso por KOL (decisão 2026-11-30) — o que estes testes travam:
 *  - PRO vê tudo;
 *  - KOL do PRO, para quem não é PRO: card com cadeado na lista (nada que
 *    identifique: nem nome, nem id, nem foto), 403 no detalhe e na edição, e a
 *    busca (por nome ou endereço) não o acha;
 *  - KOL liberado (FREE): aberto por inteiro, carteiras inclusive;
 *  - KOL criado na conta do FREE continua sem carteiras.
 */

function preset(access: 'FREE' | 'PRO') {
  return {
    id: 'ansem',
    name: 'Ansem',
    wallets: [{ name: 'main', address: 'So1AnsemWallet' }],
    squads: ['Lair'],
    relevance: 90,
    types: ['trencher'],
    twitter: 'blknoiz06',
    notes: 'x',
    avatar: 'data:image/png;base64,AAA',
    farmRisk: 'low',
    pnl30d: 1000,
    winRate: 0.6,
    researched: true,
    medals: [],
    access,
    deletedAt: null,
  };
}

function makeService(plan: Plan, access: 'FREE' | 'PRO' = 'PRO', opts: { custom?: boolean } = {}) {
  const upserts: any[] = [];
  const PRESET = preset(access);
  const client = {
    kolPreset: {
      findFirst: jest.fn(async () => (opts.custom ? null : PRESET)),
      findUnique: jest.fn(async () => (opts.custom ? null : PRESET)),
      findMany: jest.fn(async (args: any) =>
        args?.select?.avatar && !args?.select?.name ? [{ id: PRESET.id, avatar: PRESET.avatar }] : [PRESET],
      ),
      count: jest.fn(async () => (opts.custom ? 0 : 1)),
    },
    kolUserOverride: {
      count: jest.fn(async () => (opts.custom ? 1 : 0)),
      findUnique: jest.fn(async () => null),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      upsert: jest.fn(async (args: any) => {
        upserts.push(args);
        return { kolId: 'ansem', isCustom: false, deleted: false, updatedAt: new Date(), ...args.update };
      }),
    },
    $queryRaw: jest.fn(async () => []),
  };
  const service = new KolIndexService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { limitsFor: async () => limitsFor(plan) } as any,
  );
  return { service, upserts };
}

describe('KOL index — PRO vê tudo', () => {
  it('modal com carteiras; busca por endereço acha', async () => {
    const { service } = makeService(Plan.PRO, 'PRO');
    const kol = await service.getOne('u1', 'ansem');
    expect(kol.wallets).toHaveLength(1);
    expect(kol.walletsLocked).toBe(false);
    expect((await service.getIndex('u1', { search: 'so1ansem' })).total).toBe(1);
  });

  it('Salvar com wallets=[] grava a remoção (comportamento de sempre)', async () => {
    const { service, upserts } = makeService(Plan.PRO, 'PRO');
    await service.upsertOverride('u1', 'ansem', { wallets: [] } as any);
    expect(upserts[0].update.walletsRemoved).toEqual(['So1AnsemWallet']);
  });
});

describe('KOL index — KOL do PRO para quem é FREE', () => {
  it('lista: card com cadeado, sem nada que identifique o KOL', async () => {
    const { service } = makeService(Plan.FREE, 'PRO');
    const page = await service.getIndex('u1', {});
    expect(page.total).toBe(1);
    expect(page.walletsLocked).toBe(true);
    const [card] = page.items;
    expect(card).toMatchObject({
      locked: true, access: 'PRO', name: 'PRO KOL', avatar: null, twitter: '', notes: '',
      types: [], squads: [], walletCount: 0, farmRisk: null, pnl30d: null, winRate: null,
      walletsLocked: true, relevance: 90,
    });
    // o id do seed é o nome: o card leva um id opaco
    expect(card.id).toMatch(/^locked-[0-9a-f]{12}$/);
    expect(JSON.stringify(page)).not.toMatch(/ansem|blknoiz|Lair|So1Ansem/i);
  });

  it('busca por nome ou endereço não acha; filtro de tipo/squad/risco não traz o card', async () => {
    const { service } = makeService(Plan.FREE, 'PRO');
    expect((await service.getIndex('u1', { search: 'ansem' })).total).toBe(0);
    expect((await service.getIndex('u1', { search: 'so1ansem' })).total).toBe(0);
    expect((await service.getIndex('u1', { types: 'trencher' })).total).toBe(0);
    expect((await service.getIndex('u1', { risks: 'low' })).total).toBe(0);
    const page = await service.getIndex('u1', {});
    expect(page.counts.byType).toEqual({});
    expect(page.counts.byRisk).toEqual({});
  });

  it('detalhe e edição: 403 PLAN_REQUIRED', async () => {
    const { service, upserts } = makeService(Plan.FREE, 'PRO');
    const err = await service.getOne('u1', 'ansem').catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'PLAN_REQUIRED' });
    await expect(service.upsertOverride('u1', 'ansem', { notes: 'hi' } as any)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(upserts).toEqual([]);
  });

  it('backup não leva o card fechado', async () => {
    const { service } = makeService(Plan.FREE, 'PRO');
    const out = await service.exportBackup('u1', {});
    expect(out.kols).toEqual([]);
  });
});

describe('KOL index — KOL liberado (FREE)', () => {
  it('FREE vê tudo, carteiras inclusive; busca por endereço acha', async () => {
    const { service } = makeService(Plan.FREE, 'FREE');
    const kol = await service.getOne('u1', 'ansem');
    expect(kol.wallets).toHaveLength(1);
    expect(kol.walletsLocked).toBe(false);
    expect(kol.locked).toBe(false);
    const page = await service.getIndex('u1', { search: 'so1ansem' });
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ name: 'Ansem', walletsLocked: false, access: 'FREE' });
    // a página continua dizendo "não é PRO" (upsell dos fechados)
    expect(page.walletsLocked).toBe(true);
  });

  it('FREE edita as carteiras do KOL liberado', async () => {
    const { service, upserts } = makeService(Plan.FREE, 'FREE');
    await service.upsertOverride('u1', 'ansem', { wallets: [] } as any);
    expect(upserts[0].update.walletsRemoved).toEqual(['So1AnsemWallet']);
  });

  it('seleção do FREE leva as carteiras do KOL liberado', async () => {
    const { service } = makeService(Plan.FREE, 'FREE');
    const out = await service.selectionWallets('u1', {});
    expect(out.kols[0].wallets).toEqual([{ name: 'main', address: 'So1AnsemWallet' }]);
    expect(out.walletCount).toBe(1);
  });

  it('seleção do FREE não leva KOL do PRO', async () => {
    const { service } = makeService(Plan.FREE, 'PRO');
    const out = await service.selectionWallets('u1', {});
    expect(out.kols).toEqual([]);
    expect(out.walletCount).toBe(0);
  });

  it('backup não leva KOL do índice, nem liberado', async () => {
    const { service } = makeService(Plan.FREE, 'FREE');
    const out = await service.exportBackup('u1', {});
    expect(out.kols).toEqual([]);
  });
});

describe('KOL index — KOL criado na conta', () => {
  it('FREE: Salvar com carteiras não grava carteira (regra antiga)', async () => {
    const { service, upserts } = makeService(Plan.FREE, 'PRO', { custom: true });
    await service.upsertOverride('u1', 'custom-1', {
      wallets: [{ name: 'x', address: 'So1Other' }],
      notes: 'hi',
    } as any);
    const { update } = upserts[0];
    expect(update.notes).toBe('hi');
    expect(update).not.toHaveProperty('walletsAdded');
    expect(update).not.toHaveProperty('walletsRemoved');
  });
});
