import { Plan, Role, SubscriptionStatus } from '@prisma/client';
import {
  entitlementCacheKey,
  EntitlementsService,
} from './entitlements.service';

/**
 * Cache do plano (Redis).
 *
 * O que estes testes travam:
 *  - a 2ª consulta do mesmo usuário não vai ao banco;
 *  - o cache guarda a LINHA, não o plano: assinatura que venceu depois de
 *    cacheada derruba o acesso na hora (a regra roda com o relógio de agora);
 *  - mudança de assinatura (`PLAN_CHANGED_EVENT`) apaga a chave;
 *  - usuário inexistente não é cacheado;
 *  - Redis fora do ar = leitura direta, mesmo resultado.
 */

type Sub = {
  plan: Plan;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
} | null;

function makeService(user: { role: Role; subscription: Sub } | null) {
  const findUnique = jest.fn(async () => user);
  const store = new Map<string, string>();
  // Serializa como o Redis de verdade (Date → string ISO).
  const cache = {
    getJson: jest.fn(async (k: string) =>
      store.has(k) ? JSON.parse(store.get(k)!) : null,
    ),
    setJson: jest.fn(
      async (k: string, v: unknown) => void store.set(k, JSON.stringify(v)),
    ),
    del: jest.fn(async (k: string) => void store.delete(k)),
  };
  const service = new EntitlementsService(
    { user: { findUnique } } as any,
    cache as any,
  );
  return { service, findUnique, cache, store };
}

const pro = (end: Date): Sub => ({
  plan: Plan.PRO,
  status: SubscriptionStatus.ACTIVE,
  currentPeriodEnd: end,
});

describe('EntitlementsService — cache do plano', () => {
  afterEach(() => jest.useRealTimers());

  it('2ª consulta vem do cache', async () => {
    const { service, findUnique } = makeService({
      role: Role.USER,
      subscription: pro(new Date(Date.now() + 86_400_000)),
    });
    expect(await service.planFor('u1')).toBe(Plan.PRO);
    expect(await service.planFor('u1')).toBe(Plan.PRO);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('vencimento é avaliado AGORA, mesmo com a linha em cache', async () => {
    jest.useFakeTimers({ now: new Date('2026-09-28T12:00:00Z') });
    const { service, findUnique } = makeService({
      role: Role.USER,
      subscription: pro(new Date('2026-09-28T12:00:10Z')),
    });
    expect(await service.planFor('u1')).toBe(Plan.PRO);
    jest.setSystemTime(new Date('2026-09-28T12:00:20Z'));
    expect(await service.planFor('u1')).toBe(Plan.FREE);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('PLAN_CHANGED apaga a chave → próxima consulta relê', async () => {
    const { service, findUnique, cache } = makeService({
      role: Role.USER,
      subscription: null,
    });
    await service.planFor('u1');
    await service.onPlanChanged({ userId: 'u1' });
    expect(cache.del).toHaveBeenCalledWith(entitlementCacheKey('u1'));
    await service.planFor('u1');
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('ADMIN continua PRO pelo cache', async () => {
    const { service } = makeService({ role: Role.ADMIN, subscription: null });
    expect(await service.planFor('a')).toBe(Plan.PRO);
    expect(await service.planFor('a')).toBe(Plan.PRO);
  });

  it('usuário inexistente: FREE e nada no cache', async () => {
    const { service, store } = makeService(null);
    expect(await service.planFor('ghost')).toBe(Plan.FREE);
    expect(store.size).toBe(0);
  });

  it('Redis fora do ar: lê do banco, mesmo resultado', async () => {
    const { service, findUnique, cache } = makeService({
      role: Role.USER,
      subscription: pro(new Date(Date.now() + 86_400_000)),
    });
    cache.getJson.mockResolvedValue(null);
    cache.setJson.mockResolvedValue(undefined);
    expect(await service.planFor('u1')).toBe(Plan.PRO);
    expect(await service.planFor('u1')).toBe(Plan.PRO);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('falha ao invalidar não rejeita (listener async derrubaria o processo)', async () => {
    const { service, cache } = makeService({
      role: Role.USER,
      subscription: null,
    });
    cache.del.mockRejectedValueOnce(new Error('redis down'));
    await expect(
      service.onPlanChanged({ userId: 'u1' }),
    ).resolves.toBeUndefined();
  });
});
