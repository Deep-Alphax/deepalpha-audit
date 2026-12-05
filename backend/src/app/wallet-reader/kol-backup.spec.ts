import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ImportKolBackupDto, UpdateKolOverrideDto } from './dto/kol.dto';
import { forEachLimit, KolIndexService } from './kol-index.service';

/**
 * Backup da conta (export → arquivo → import).
 *
 * O que estes testes travam:
 *  - o que o EXPORT devolve passa na validação do IMPORT (ida e volta), inclusive
 *    avatar limpo (`""`) e campos `null`;
 *  - o avatar vazio é aceito também no PATCH ("remover foto" respondia 400);
 *  - campo desconhecido continua recusado (o ValidationPipe roda com
 *    `forbidNonWhitelisted`) — é por isso que o front normaliza o arquivo;
 *  - o import só consulta o preset pelos ids do ARQUIVO e marca como custom o
 *    que não é do preset;
 *  - FREE não grava carteiras pelo import.
 */

/** As mesmas opções do ValidationPipe global (`main.ts`). */
async function errorsOf<T extends object>(cls: new () => T, body: unknown) {
  const dto = plainToInstance(cls, body);
  const errors = await validate(dto as object, {
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
  });
  return errors;
}

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

type Row = Record<string, unknown> & { kolId: string; isCustom?: boolean };

function makeService(
  opts: {
    presetIds?: string[];
    /** KOLs do preset liberados (access FREE); o resto é PRO. */
    free?: string[];
    wallets?: boolean;
    rows?: Row[];
    /** kolIds que a conta JÁ tem (o import atualiza em vez de criar). */
    own?: string[];
  } = {},
) {
  const created: any[] = [];
  const updated: any[] = [];
  const client = {
    // Export usa o mesmo recorte da listagem (que lê os KOLs já escaneados).
    $queryRaw: jest.fn(async () => []),
    kolPreset: {
      findMany: jest.fn(async ({ where }: any) =>
        (opts.presetIds ?? [])
          .filter((id) => !where?.id?.in || where.id.in.includes(id))
          .map((id) => ({ id, access: (opts.free ?? []).includes(id) ? 'FREE' : 'PRO' })),
      ),
    },
    kolUserOverride: {
      // Tetos da conta (`assertImportFits`): conta vazia por padrão.
      count: jest.fn(async () => 0),
      createMany: jest.fn(async ({ data }: any) => {
        created.push(...data);
        return { count: data.length };
      }),
      update: jest.fn(async (args: any) => {
        updated.push(args);
        return {};
      }),
      // Export lê as linhas; o import pergunta só quais kolIds já existem.
      findMany: jest.fn(async ({ select }: any) =>
        select?.kolId && Object.keys(select).length === 1
          ? (opts.own ?? []).map((kolId) => ({ kolId }))
          : (opts.rows ?? []),
      ),
    },
  };
  const service = new KolIndexService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { limitsFor: async () => ({ kolWallets: opts.wallets ?? true }) } as any,
  );
  return { service, client, created, updated };
}

describe('backup de KOLs — validação', () => {
  it('aceita o formato que o próprio export produz (ida e volta)', async () => {
    const { service } = makeService({
      rows: [
        {
          kolId: 'k1',
          name: null,
          relevance: 70,
          types: ['caller'],
          squads: ['Lair'],
          twitter: null,
          notes: 'x',
          avatar: '',
          walletsAdded: [{ name: 'main', address: 'So1' }],
          walletsRemoved: ['So2'],
          dismissedSidewallets: null,
          deleted: false,
          isCustom: false,
        },
        {
          kolId: 'custom-abc',
          name: 'Meu KOL',
          relevance: 20,
          types: [],
          squads: null,
          twitter: null,
          notes: null,
          avatar: PNG,
          walletsAdded: [],
          walletsRemoved: null,
          dismissedSidewallets: null,
          deleted: false,
          isCustom: true,
        },
      ],
    });
    const exported = await service.exportBackup('u1');
    const body = {
      overrides: Object.entries(exported.overrides).map(([kolId, o]) => ({
        ...(o as object),
        kolId,
      })),
    };
    expect(await errorsOf(ImportKolBackupDto, body)).toEqual([]);
  });

  it('aceita avatar vazio no PATCH (remover foto)', async () => {
    expect(await errorsOf(UpdateKolOverrideDto, { avatar: '' })).toEqual([]);
  });

  it('continua recusando avatar que não é imagem raster', async () => {
    const svg = 'data:image/svg+xml;base64,PHN2Zz4=';
    expect(await errorsOf(UpdateKolOverrideDto, { avatar: svg })).not.toEqual(
      [],
    );
    expect(
      await errorsOf(UpdateKolOverrideDto, { avatar: '/memes/doge.png' }),
    ).not.toEqual([]);
  });

  it('recusa campo desconhecido no override (por isso o front normaliza)', async () => {
    const errors = await errorsOf(ImportKolBackupDto, {
      overrides: [{ kolId: 'k1', name: 'A', updatedAt: 1 }],
    });
    expect(errors).not.toEqual([]);
  });

  it('aceita backup antigo com groups + fnfGroups', async () => {
    const errors = await errorsOf(ImportKolBackupDto, {
      overrides: [{ kolId: 'k1', fnfGroups: ['g1'] }],
      groups: [{ id: 'g1', name: 'Lair' }],
    });
    expect(errors).toEqual([]);
  });
});

describe('backup de KOLs — importBackup', () => {
  it('novos entram num createMany só; custom = fora do preset', async () => {
    const { service, client, created } = makeService({
      presetIds: ['k1', 'k2'],
    });
    const res = await service.importBackup('u1', {
      overrides: [
        { kolId: 'k1', name: 'A' },
        { kolId: 'custom-x', name: 'B' },
      ],
    } as any);

    expect(res).toEqual({ imported: 2, skipped: 0 });
    expect(client.kolUserOverride.createMany).toHaveBeenCalledTimes(1);
    expect(
      client.kolUserOverride.createMany.mock.calls[0][0].skipDuplicates,
    ).toBe(true);
    expect(client.kolPreset.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['k1', 'custom-x'] } },
      select: { id: true, access: true },
    });
    expect(created).toEqual([
      { userId: 'u1', kolId: 'k1', isCustom: false, name: 'A' },
      { userId: 'u1', kolId: 'custom-x', isCustom: true, name: 'B' },
    ]);
  });

  it('existentes são atualizados (sem tocar isCustom) e não recriados', async () => {
    const { service, client, created, updated } = makeService({
      presetIds: ['k1'],
      own: ['k1'],
    });
    await service.importBackup('u1', {
      overrides: [{ kolId: 'k1', name: 'A' }],
    } as any);
    expect(created).toEqual([]);
    expect(client.kolUserOverride.createMany).not.toHaveBeenCalled();
    expect(updated).toEqual([
      {
        where: { userId_kolId: { userId: 'u1', kolId: 'k1' } },
        data: { name: 'A' },
      },
    ]);
  });

  it('kolId repetido no arquivo: campos se somam, a última ocorrência vence', async () => {
    const { service, created } = makeService({ presetIds: ['k1'] });
    const res = await service.importBackup('u1', {
      overrides: [
        { kolId: 'k1', name: 'A', relevance: 10 },
        { kolId: 'k1', relevance: 90 },
      ],
    } as any);
    expect(res).toEqual({ imported: 1, skipped: 0 });
    expect(created).toEqual([
      { userId: 'u1', kolId: 'k1', isCustom: false, name: 'A', relevance: 90 },
    ]);
  });

  it('existente sem nenhum campo no arquivo: nem vai ao banco', async () => {
    const { service, updated } = makeService({ own: ['k1'] });
    await service.importBackup('u1', { overrides: [{ kolId: 'k1' }] } as any);
    expect(updated).toEqual([]);
  });

  it('não consulta nada quando o arquivo não tem overrides', async () => {
    const { service, client } = makeService();
    expect(await service.importBackup('u1', {} as any)).toEqual({
      imported: 0,
      skipped: 0,
    });
    expect(client.kolPreset.findMany).not.toHaveBeenCalled();
    expect(client.kolUserOverride.findMany).not.toHaveBeenCalled();
  });

  it('traduz fnfGroups antigos para nomes de squad', async () => {
    const { service, created } = makeService({ presetIds: ['k1'] });
    await service.importBackup('u1', {
      overrides: [{ kolId: 'k1', fnfGroups: ['g1', 'desconhecido'] }],
      groups: [{ id: 'g1', name: 'Lair' }],
    } as any);
    expect(created[0].squads).toEqual(['Lair']);
  });

  const withWallets = (kolId: string) => ({
    kolId,
    name: 'A',
    walletsAdded: [{ name: 'w', address: 'So1' }],
    walletsRemoved: ['So2'],
  });

  it('FREE: edição de KOL do PRO no arquivo é pulada (nem enxerga o KOL)', async () => {
    const { service, updated } = makeService({ presetIds: ['k1'], own: ['k1'], wallets: false });
    const res = await service.importBackup('u1', { overrides: [withWallets('k1')] } as any);
    expect(res).toEqual({ imported: 0, skipped: 1 });
    expect(updated).toEqual([]);
  });

  it('FREE: KOL liberado leva as carteiras; KOL da conta continua sem', async () => {
    const { service, updated } = makeService({
      presetIds: ['k1'],
      free: ['k1'],
      own: ['k1', 'custom-x'],
      wallets: false,
    });
    await service.importBackup('u1', { overrides: [withWallets('k1'), withWallets('custom-x')] } as any);
    const byKol = Object.fromEntries(updated.map((u: any) => [u.where.userId_kolId.kolId, u.data]));
    expect(byKol['k1']).toMatchObject({ name: 'A', walletsRemoved: ['So2'] });
    expect(byKol['custom-x']).toEqual({ name: 'A' });
  });
});

describe('backup de KOLs — itens "cria se faltar" (lista kols do export)', () => {
  it('KOL que a conta já enxerga é ignorado (não vira edição congelando o preset)', async () => {
    const { service, created, updated } = makeService({ presetIds: ['p1'], own: ['o1'] });
    const res = await service.importBackup('u1', {
      overrides: [
        { kolId: 'p1', name: 'P1', ifMissing: true },
        { kolId: 'o1', name: 'O1', ifMissing: true },
      ],
    } as any);
    expect(res).toEqual({ imported: 0, skipped: 2 });
    expect(created).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it('KOL que não existe na conta é criado como custom com o estado do arquivo', async () => {
    const { service, created } = makeService({ presetIds: [] });
    const res = await service.importBackup('u1', {
      overrides: [
        { kolId: 'novo', name: 'Novo', relevance: 70, walletsAdded: [{ name: 'main', address: 'So1' }], ifMissing: true },
      ],
    } as any);
    expect(res).toEqual({ imported: 1, skipped: 0 });
    expect(created[0]).toMatchObject({ kolId: 'novo', isCustom: true, name: 'Novo', relevance: 70 });
  });

  it('o DTO aceita ifMissing', async () => {
    expect(
      await errorsOf(ImportKolBackupDto, { overrides: [{ kolId: 'x', name: 'X', ifMissing: true }] }),
    ).toEqual([]);
  });
});

describe('backup de KOLs — export respeita os filtros da tela', () => {
  const preset = (id: string, relevance: number, squads: string[]) => ({
    id,
    name: id.toUpperCase(),
    wallets: [{ name: 'main', address: `${id}-wallet` }],
    squads,
    relevance,
    types: [],
    twitter: '',
    notes: '',
    avatar: null,
  });
  const edit = (kolId: string, notes: string) => ({
    kolId,
    name: null,
    relevance: null,
    types: null,
    squads: null,
    twitter: null,
    notes,
    avatar: null,
    walletsAdded: null,
    walletsRemoved: null,
    dismissedSidewallets: null,
    isCustom: false,
    deleted: false,
    updatedAt: new Date(),
  });

  function make(wallets = true, extra: any[] = []) {
    const client = {
      $queryRaw: jest.fn(async () => []),
      kolPreset: {
        findMany: jest.fn(async () => [
          preset('a', 90, ['Lair']),
          preset('b', 20, []),
          preset('c', 50, ['Lair']),
        ]),
      },
      kolUserOverride: {
        findMany: jest.fn(async () => [edit('b', 'nota b'), edit('c', 'nota c'), ...extra]),
      },
    };
    return new KolIndexService(
      { getReadClient: () => client, getWriteClient: () => client } as any,
      { limitsFor: async () => ({ kolWallets: wallets }) } as any,
    );
  }

  // O arquivo é da CONTA: o índice da casa (KOLs do preset e as carteiras
  // deles) não sai por aqui. Antes uma conta PRO levava o índice inteiro numa
  // requisição.
  const custom = {
    ...edit('custom-1', 'meu'),
    name: 'Meu KOL',
    relevance: 40,
    isCustom: true,
    walletsAdded: [{ name: 'minha', address: 'custom-wallet' }],
  };

  it('filtrado: só as edições da conta no recorte; nenhum KOL do índice', async () => {
    const out = await make().exportBackup('u1', { squads: 'Lair' });
    expect(out.kols).toEqual([]);
    expect(Object.keys(out.overrides)).toEqual(['c']);
  });

  it('sem filtro: todas as edições da conta, nenhum KOL do índice', async () => {
    const out = await make().exportBackup('u1', {});
    expect(out.kols).toEqual([]);
    expect(Object.keys(out.overrides).sort()).toEqual(['b', 'c']);
  });

  it('KOL criado pela conta vai inteiro, com as carteiras dela', async () => {
    const out = await make(true, [custom]).exportBackup('u1', {});
    expect(out.kols.map((k) => k.id)).toEqual(['custom-1']);
    expect(out.kols[0]).toMatchObject({
      name: 'Meu KOL',
      isCustom: true,
      wallets: [{ name: 'minha', address: 'custom-wallet' }],
    });
    expect(out.customIds).toEqual(['custom-1']);
  });

  it('nenhum endereço do índice aparece no arquivo', async () => {
    const out = await make(true, [custom]).exportBackup('u1', {});
    const text = JSON.stringify(out);
    for (const id of ['a', 'b', 'c']) expect(text).not.toContain(`${id}-wallet`);
  });

  it('FREE: o export sai sem endereços', async () => {
    const out = await make(false).exportBackup('u1', {});
    expect(out.kols.every((k) => (k.wallets as unknown[]).length === 0)).toBe(true);
  });
});

describe('forEachLimit', () => {
  it('nunca passa do limite de concorrência e processa todos', async () => {
    let inFlight = 0;
    let peak = 0;
    const done: number[] = [];
    await forEachLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      done.push(n);
      inFlight--;
    });
    expect(peak).toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('lista vazia não chama nada; erro propaga', async () => {
    const fn = jest.fn();
    await forEachLimit([], 4, fn);
    expect(fn).not.toHaveBeenCalled();
    await expect(
      forEachLimit([1], 4, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });
});
