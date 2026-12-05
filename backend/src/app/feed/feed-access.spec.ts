import { FeedPlatform, Plan, Prisma } from '@prisma/client';
import { limitsFor } from '../billing/plan-limits';
import {
  FeedAccessService,
  FREE_MONITORS_CACHE_KEY,
  isGroupPlatform,
} from './feed-access.service';

/** pump.fun / FOMO não são grupos: fora do Radar (decisão 2026-10-08). */
const ONLY_GROUPS = {
  platform: { notIn: [FeedPlatform.PUMPFUN, FeedPlatform.FOMO] },
};

/** Redis de mentira com a mesma semântica fail-open do `CacheRedisService`. */
function makeCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    getJson: jest.fn(async (k: string) => (store.has(k) ? store.get(k) : null)),
    setJson: jest.fn(async (k: string, v: unknown) => void store.set(k, v)),
    del: jest.fn(async (k: string) => void store.delete(k)),
  };
}

function makeService(plan: Plan, freeIds: string[]) {
  const findMany = jest.fn(async () => freeIds.map((id) => ({ id })));
  const prisma: any = {
    getReadClient: () => ({ discordMonitor: { findMany } }),
  };
  const entitlements: any = { limitsFor: async () => limitsFor(plan) };
  const cache = makeCache();
  return {
    service: new FeedAccessService(prisma, entitlements, cache as any),
    findMany,
    cache,
  };
}

/** Renderiza o Prisma.Sql como o Postgres o receberia (texto + parâmetros). */
const render = (sql: Prisma.Sql) => ({ text: sql.sql, values: sql.values });

describe('FeedAccessService', () => {
  it('PRO: todos os grupos (sem pump.fun/FOMO), e nem consulta os liberados', async () => {
    const { service, findMany } = makeService(Plan.PRO, ['m1']);
    expect(await service.whereFor('u')).toEqual(ONLY_GROUPS);
    expect(render(await service.sqlFor('u')).text).toBe('TRUE');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('FREE: só os monitores liberados', async () => {
    const { service } = makeService(Plan.FREE, ['m1', 'm2']);
    expect(await service.whereFor('u')).toEqual({
      monitorId: { in: ['m1', 'm2'] },
    });
    const sql = render(await service.sqlFor('u', 'cm'));
    expect(sql.text).toBe('cm."monitorId" IN (?,?)');
    expect(sql.values).toEqual(['m1', 'm2']); // parametrizado, sem concatenação
  });

  it('FREE sem nenhum grupo liberado: não vê nada (fail-closed)', async () => {
    const { service } = makeService(Plan.FREE, []);
    expect(await service.whereFor('u')).toEqual({ monitorId: { in: [] } });
    expect(render(await service.sqlFor('u')).text).toBe('FALSE');
  });

  it('FREE sem nenhum grupo: a lista vazia também é cacheada', async () => {
    const { service, findMany } = makeService(Plan.FREE, []);
    await service.whereFor('u');
    await service.whereFor('u');
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('monitores liberados vêm do cache depois da 1ª leitura', async () => {
    const { service, findMany } = makeService(Plan.FREE, ['m1']);
    await service.whereFor('a');
    await service.whereFor('b');
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('mudança de monitor apaga o cache → próxima leitura vai ao banco', async () => {
    const { service, findMany, cache } = makeService(Plan.FREE, ['m1']);
    await service.whereFor('u');
    await service.onMonitorsChanged();
    expect(cache.del).toHaveBeenCalledWith(FREE_MONITORS_CACHE_KEY);
    await service.whereFor('u');
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('Redis fora do ar: lê do banco a cada vez, sem errar o recorte', async () => {
    const { service, findMany, cache } = makeService(Plan.FREE, ['m1']);
    cache.getJson.mockResolvedValue(null);
    cache.setJson.mockResolvedValue(undefined);
    expect(await service.whereFor('u')).toEqual({ monitorId: { in: ['m1'] } });
    expect(await service.whereFor('u')).toEqual({ monitorId: { in: ['m1'] } });
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('whereForIds / sqlForIds servem o mesmo recorte já resolvido', () => {
    expect(FeedAccessService.whereForIds(null)).toEqual(ONLY_GROUPS);
    expect(FeedAccessService.whereForIds(['m1'])).toEqual({
      monitorId: { in: ['m1'] },
    });
    expect(render(FeedAccessService.sqlForIds([])).text).toBe('FALSE');
  });

  it('pump.fun e FOMO não são grupos; Discord e Telegram são', () => {
    expect(isGroupPlatform(FeedPlatform.DISCORD)).toBe(true);
    expect(isGroupPlatform(FeedPlatform.TELEGRAM)).toBe(true);
    expect(isGroupPlatform(FeedPlatform.PUMPFUN)).toBe(false);
    expect(isGroupPlatform(FeedPlatform.FOMO)).toBe(false);
  });
});
