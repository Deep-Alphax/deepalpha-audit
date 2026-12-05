import { HttpException, UnprocessableEntityException } from '@nestjs/common';

import { KolIndexController } from './kol-index.controller';
import { KolQuotaService } from './kol-quota.service';

/**
 * Cotas por conta no índice de KOLs — o que estes testes travam:
 *  - dentro do teto passa; o pedido que passa do teto recebe 429 com a
 *    mensagem para a tela;
 *  - o teto é POR CONTA (outra conta tem o seu) e ADMIN não conta;
 *  - sem Redis, conta em memória (não abre a porta);
 *  - a seleção em massa recusa recorte grande demais e gasta a cota do dia
 *    pelo número de carteiras entregues;
 *  - o backup não gasta a cota de carteiras (não leva carteira do índice).
 */

const user = (id = 'u1', role = 'USER') => ({ id, role });

async function status(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof HttpException) return e.getStatus();
    throw e;
  }
}

describe('KolQuotaService', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('passa até o teto e recusa o pedido seguinte com 429', async () => {
    process.env.KOL_PROFILES_PER_DAY = '3';
    const q = new KolQuotaService();
    for (let i = 0; i < 3; i++) expect(await status(q.consume(user(), 'profiles'))).toBe('ok');
    expect(await status(q.consume(user(), 'profiles'))).toBe(429);
  });

  it('a mensagem diz o teto e quando volta', async () => {
    process.env.KOL_PROFILES_PER_DAY = '1';
    const q = new KolQuotaService();
    await q.consume(user(), 'profiles');
    const err = await q.consume(user(), 'profiles').catch((e) => e);
    expect(err.getResponse()).toMatchObject({
      code: 'ACCOUNT_LIMIT',
      bucket: 'profiles',
      limit: 1,
      message: expect.stringContaining('00:00 UTC'),
    });
  });

  it('cada conta tem a sua cota', async () => {
    process.env.KOL_PROFILES_PER_DAY = '1';
    const q = new KolQuotaService();
    await q.consume(user('a'), 'profiles');
    expect(await status(q.consume(user('b'), 'profiles'))).toBe('ok');
    expect(await status(q.consume(user('a'), 'profiles'))).toBe(429);
  });

  it('ADMIN não conta', async () => {
    process.env.KOL_PROFILES_PER_DAY = '1';
    const q = new KolQuotaService();
    for (let i = 0; i < 5; i++) {
      expect(await status(q.consume(user('adm', 'ADMIN'), 'profiles'))).toBe('ok');
    }
  });

  it('gasta pelo tamanho quando o pedido entrega vários itens', async () => {
    process.env.KOL_WALLETS_PER_DAY = '10';
    const q = new KolQuotaService();
    expect(await status(q.consume(user(), 'wallets', 7))).toBe('ok');
    expect(await status(q.consume(user(), 'wallets', 4))).toBe(429);
  });

  it('usa o Redis quando ele responde', async () => {
    process.env.KOL_READS_PER_MINUTE = '2';
    const counts = new Map<string, number>();
    const redis = {
      incrWithTtl: jest.fn(async (key: string, by: number) => {
        counts.set(key, (counts.get(key) ?? 0) + by);
        return counts.get(key)!;
      }),
    };
    const q = new KolQuotaService(redis as any);
    await q.consume(user(), 'reads');
    await q.consume(user(), 'reads');
    expect(await status(q.consume(user(), 'reads'))).toBe(429);
    expect(redis.incrWithTtl).toHaveBeenCalledWith(expect.stringMatching(/^kolq:reads:u1:/), 1, 120);
  });

  it('Redis fora do ar: conta em memória, não libera', async () => {
    process.env.KOL_READS_PER_MINUTE = '1';
    const q = new KolQuotaService({ incrWithTtl: async () => null } as any);
    await q.consume(user(), 'reads');
    expect(await status(q.consume(user(), 'reads'))).toBe(429);
  });
});

describe('KolIndexController — seleção e backup', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  const selection = (walletCount: number) => ({
    kols: [{ id: 'k1', name: 'K1', squads: [], wallets: [] }],
    walletCount,
  });

  function make(walletCount: number) {
    const kols = {
      selectionWallets: jest.fn(async () => selection(walletCount)),
      exportBackup: jest.fn(async () => ({ kols: [], overrides: {} })),
    };
    const quota = new KolQuotaService();
    const consume = jest.spyOn(quota, 'consume');
    return { ctrl: new KolIndexController(kols as any, quota), consume };
  }

  it('recorte acima do teto por pedido: 422 com o número e o teto', async () => {
    process.env.KOL_WALLETS_PER_SELECTION = '300';
    const { ctrl } = make(301);
    const err = await ctrl.selection({ user: user() }, {}).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(err.getResponse()).toMatchObject({ code: 'SELECTION_TOO_LARGE', limit: 300, walletCount: 301 });
  });

  it('dentro do teto: entrega e gasta a cota do dia pelas carteiras', async () => {
    const { ctrl, consume } = make(40);
    const out = await ctrl.selection({ user: user() }, {});
    expect(out.walletCount).toBe(40);
    expect(consume).toHaveBeenCalledWith(user(), 'wallets', 40);
  });

  it('a cota do dia corta a segunda seleção grande', async () => {
    process.env.KOL_WALLETS_PER_DAY = '500';
    const { ctrl } = make(300);
    expect(await status(ctrl.selection({ user: user() }, {}))).toBe('ok');
    expect(await status(ctrl.selection({ user: user() }, {}))).toBe(429);
  });

  it('backup gasta só a cota por minuto', async () => {
    const { ctrl, consume } = make(0);
    await ctrl.backup({ user: user() }, {});
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith(user(), 'reads');
  });
});
