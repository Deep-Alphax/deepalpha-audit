import { BadRequestException } from '@nestjs/common';

import { KolIndexService } from './kol-index.service';

/**
 * Tetos da conta nas edições do índice — o que estes testes travam:
 *  - KOL próprio, KOLs editados e fotos próprias têm teto por conta;
 *  - o import cabe inteiro ou nada entra (não grava metade);
 *  - a listagem não carrega a coluna de foto dos overrides (até 400 KB cada);
 *    as fotos vêm só para a página.
 */

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function make(
  opts: {
    total?: number;
    customs?: number;
    /** kolIds da conta que já têm foto própria. */
    avatars?: string[];
    /** O KOL editado já existe na conta? */
    existing?: { avatar: string | null } | null;
  } = {},
) {
  const calls: { createMany: any[]; create: any[]; upsert: any[]; findMany: any[] } = {
    createMany: [],
    create: [],
    upsert: [],
    findMany: [],
  };
  const client = {
    $queryRaw: jest.fn(async () => []),
    kolPreset: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      findFirst: jest.fn(async () => ({ id: 'k1', access: 'FREE' })),
    },
    kolUserOverride: {
      count: jest.fn(async ({ where }: any) => (where?.isCustom ? opts.customs ?? 0 : where?.avatar ? (opts.avatars ?? []).length : opts.total ?? 0)),
      findUnique: jest.fn(async () => opts.existing ?? null),
      findFirst: jest.fn(async () => ({ id: 'row' })),
      findMany: jest.fn(async (args: any) => {
        calls.findMany.push(args);
        if (args?.where?.avatar) return (opts.avatars ?? []).map((kolId) => ({ kolId }));
        return [];
      }),
      createMany: jest.fn(async ({ data }: any) => {
        calls.createMany.push(...data);
        return { count: data.length };
      }),
      create: jest.fn(async ({ data }: any) => {
        calls.create.push(data);
        return { ...data, deleted: false, updatedAt: new Date() };
      }),
      update: jest.fn(async () => ({})),
      upsert: jest.fn(async (args: any) => {
        calls.upsert.push(args);
        return { kolId: 'k1', isCustom: false, deleted: false, updatedAt: new Date(), ...args.update };
      }),
    },
  };
  const service = new KolIndexService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { limitsFor: async () => ({ kolWallets: true }) } as any,
  );
  // KOL conhecido e liberado: o teste é sobre os tetos, não sobre o acesso.
  (service as any).isKnownKol = async () => true;
  (service as any).presetAccess = async () => 'FREE';
  return { service, calls };
}

const code = (e: unknown) => (e as BadRequestException).getResponse?.() as { code?: string };

describe('tetos da conta — KOL próprio', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('passa do teto de KOLs próprios: 400 e nada é criado', async () => {
    process.env.KOL_MAX_CUSTOM_PER_ACCOUNT = '2';
    const { service, calls } = make({ customs: 2 });
    const err = await service.createCustom('u1', { name: 'x' } as any).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(code(err).code).toBe('ACCOUNT_LIMIT');
    expect(calls.create).toHaveLength(0);
  });

  it('passa do teto de KOLs editados: 400', async () => {
    process.env.KOL_MAX_OVERRIDES_PER_ACCOUNT = '5';
    const { service } = make({ total: 5 });
    await expect(service.createCustom('u1', { name: 'x' } as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('abaixo dos tetos: cria', async () => {
    const { service, calls } = make({ customs: 1, total: 10 });
    await service.createCustom('u1', { name: 'x' } as any);
    expect(calls.create).toHaveLength(1);
  });
});

describe('tetos da conta — edição de um KOL', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('linha nova com a conta no teto: 400', async () => {
    process.env.KOL_MAX_OVERRIDES_PER_ACCOUNT = '3';
    const { service, calls } = make({ total: 3, existing: null });
    await expect(service.upsertOverride('u1', 'k1', { notes: 'x' } as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(calls.upsert).toHaveLength(0);
  });

  it('linha que já existe continua editável com a conta no teto', async () => {
    process.env.KOL_MAX_OVERRIDES_PER_ACCOUNT = '3';
    const { service, calls } = make({ total: 3, existing: { avatar: null } });
    await service.upsertOverride('u1', 'k1', { notes: 'x' } as any);
    expect(calls.upsert).toHaveLength(1);
  });

  it('foto nova com as fotos no teto: 400', async () => {
    process.env.KOL_MAX_AVATARS_PER_ACCOUNT = '2';
    const { service } = make({ avatars: ['a', 'b'], existing: { avatar: null } });
    await expect(service.upsertOverride('u1', 'k1', { avatar: PNG } as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('trocar a foto que já existe e limpar a foto passam', async () => {
    process.env.KOL_MAX_AVATARS_PER_ACCOUNT = '2';
    const swap = make({ avatars: ['k1', 'b'], existing: { avatar: PNG } });
    await swap.service.upsertOverride('u1', 'k1', { avatar: PNG } as any);
    expect(swap.calls.upsert).toHaveLength(1);
    const clear = make({ avatars: ['a', 'b'], existing: { avatar: null } });
    await clear.service.upsertOverride('u1', 'k1', { avatar: '' } as any);
    expect(clear.calls.upsert).toHaveLength(1);
  });
});

describe('tetos da conta — import', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  const file = (n: number, extra: Record<string, unknown> = {}) => ({
    overrides: Array.from({ length: n }, (_, i) => ({ kolId: `custom-${i}`, name: `K${i}`, ...extra })),
  });

  it('arquivo que passaria do teto de edições: 400 e nada entra', async () => {
    process.env.KOL_MAX_OVERRIDES_PER_ACCOUNT = '10';
    const { service, calls } = make({ total: 8 });
    await expect(service.importBackup('u1', file(3) as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(calls.createMany).toHaveLength(0);
  });

  it('arquivo que passaria do teto de KOLs próprios: 400', async () => {
    process.env.KOL_MAX_CUSTOM_PER_ACCOUNT = '4';
    const { service } = make({ customs: 2 });
    await expect(service.importBackup('u1', file(3) as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('arquivo com fotos demais: 400', async () => {
    process.env.KOL_MAX_AVATARS_PER_ACCOUNT = '2';
    const { service } = make({ avatars: ['x'] });
    await expect(service.importBackup('u1', file(2, { avatar: PNG }) as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('dentro dos tetos: entra num createMany só', async () => {
    const { service, calls } = make();
    const out = await service.importBackup('u1', file(3) as any);
    expect(out.imported).toBe(3);
    expect(calls.createMany).toHaveLength(3);
  });
});

describe('listagem sem as fotos da conta', () => {
  it('a leitura de todos os overrides não traz a coluna avatar', async () => {
    const { service, calls } = make();
    await service.getIndex('u1', {});
    const all = calls.findMany.find((a) => a?.where?.userId === 'u1' && !a?.where?.kolId);
    expect(all.select).toBeDefined();
    expect(all.select.avatar).toBeUndefined();
  });
});
