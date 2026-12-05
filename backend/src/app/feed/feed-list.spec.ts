import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { FeedQueryDto } from './dto/monitor.dto';
import { encodeFeedCursor, parseFeedCursor, pageOf } from './feed-cursor';
import { buildGroupTree, FeedService } from './feed.service';

/**
 * Leitura do feed (Radar).
 *
 * O que estes testes travam:
 *  - `hasMore`/`nextCursor` vêm de UMA linha a mais na página, sem COUNT;
 *  - com cursor, a página não usa `skip` e só pede capturas mais antigas que ele
 *    (desempate por id no mesmo milissegundo);
 *  - `withTotal=false` pula o COUNT; o padrão continua contando (admin);
 *  - a árvore de grupos sai da tabela de contadores, não das capturas;
 *  - toda captura soma no contador.
 */

const at = (i: number) =>
  new Date(Date.UTC(2026, 8, 28, 12, 0, 0, 0) - i * 1000);

function makeService(opts: { rows?: number; total?: number } = {}) {
  const rows = Array.from({ length: opts.rows ?? 0 }, (_, i) => ({
    id: `m${String(i).padStart(3, '0')}`,
    createdAt: at(i),
  }));
  const client = {
    capturedMessage: {
      findMany: jest.fn(async ({ take }: any) => rows.slice(0, take)),
      count: jest.fn(async (_args?: any) => opts.total ?? rows.length),
      create: jest.fn(async ({ data }: any) => ({
        id: 'new',
        createdAt: at(0),
        ...data,
      })),
    },
    messageCall: { createMany: jest.fn() },
  };
  const access = {
    whereFor: jest.fn(async () => ({})),
    allowedMonitorIds: jest.fn(async () => null),
  };
  const stats = {
    record: jest.fn(async () => undefined),
    channels: jest.fn(async () => []),
  };
  const events = { emit: jest.fn() };
  const service = new FeedService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    events as any,
    access as any,
    stats as any,
  );
  return { service, client, stats, events };
}

describe('FeedService.list', () => {
  it('hasMore + nextCursor quando existe uma linha além do limite', async () => {
    const { service, client } = makeService({ rows: 21 });
    const res = await service.list('u1', { limit: 20, withTotal: false });
    expect(res.items).toHaveLength(20);
    expect(res.hasMore).toBe(true);
    expect(res.nextCursor).toBe(encodeFeedCursor(res.items[19]));
    expect(client.capturedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 21, skip: 0 }),
    );
  });

  it('última página: sem hasMore e sem cursor', async () => {
    const { service } = makeService({ rows: 20 });
    const res = await service.list('u1', { limit: 20, withTotal: false });
    expect(res.hasMore).toBe(false);
    expect(res).not.toHaveProperty('nextCursor');
  });

  it('com cursor: sem skip, só capturas mais antigas, ordem estável', async () => {
    const { service, client } = makeService({ rows: 5 });
    const before = '2026-09-28T11:59:00.000Z|m042';
    await service.list('u1', { limit: 20, before, page: 7, withTotal: false });
    const args = client.capturedMessage.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('skip');
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    const cursorFilter = args.where.AND[1];
    expect(cursorFilter).toEqual({
      createdAt: { lte: new Date('2026-09-28T11:59:00.000Z') },
      OR: [
        { createdAt: { lt: new Date('2026-09-28T11:59:00.000Z') } },
        { id: { lt: 'm042' } },
      ],
    });
  });

  it('cursor não entra no COUNT (é o total do filtro)', async () => {
    const { service, client } = makeService({ rows: 5, total: 99 });
    await service.list('u1', {
      limit: 20,
      before: '2026-09-28T11:59:00.000Z|m1',
    });
    const countWhere = client.capturedMessage.count.mock.calls[0][0].where;
    expect(JSON.stringify(countWhere)).not.toContain('m1');
  });

  it('withTotal=false não faz COUNT nem devolve total', async () => {
    const { service, client } = makeService({ rows: 5 });
    const res = await service.list('u1', {
      page: 2,
      limit: 20,
      withTotal: false,
    });
    expect(client.capturedMessage.count).not.toHaveBeenCalled();
    expect(res).not.toHaveProperty('total');
  });

  it('por padrão conta (paginação numerada do admin, por offset)', async () => {
    const { service, client } = makeService({ rows: 5, total: 45 });
    const res = await service.list('u1', { page: 2, limit: 20 });
    expect(client.capturedMessage.count).toHaveBeenCalledTimes(1);
    expect(client.capturedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 20 }),
    );
    expect(res.totalPages).toBe(3);
  });

  it('filtra por servidor', async () => {
    const { service, client } = makeService();
    await service.list('u1', { guildName: 'Lair', withTotal: false });
    expect(client.capturedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ guildName: 'Lair' }),
      }),
    );
  });
});

describe('feed-cursor', () => {
  it('ida e volta', () => {
    const m = { id: 'cm123', createdAt: new Date('2026-09-28T12:00:00.123Z') };
    expect(parseFeedCursor(encodeFeedCursor(m))).toEqual(m);
  });

  it('cursor malformado vira null', () => {
    expect(parseFeedCursor(undefined)).toBeNull();
    expect(parseFeedCursor('abc')).toBeNull();
    expect(parseFeedCursor('2026-13-45T99:99:99.000Z|x')).toBeNull();
  });

  it('pageOf corta a linha extra', () => {
    const rows = [0, 1, 2].map((i) => ({ id: `m${i}`, createdAt: at(i) }));
    expect(pageOf(rows, 2)).toEqual({
      items: rows.slice(0, 2),
      hasMore: true,
      nextCursor: encodeFeedCursor(rows[1]),
    });
    expect(pageOf(rows, 3)).toEqual({ items: rows, hasMore: false });
  });
});

describe('FeedService.getGroups', () => {
  it('lê a tabela de contadores no recorte do plano', async () => {
    const { service, stats } = makeService();
    stats.channels.mockResolvedValueOnce([
      {
        guildName: 'Den',
        guildIconUrl: null,
        channelId: 'c3',
        channelName: 'x',
        count: 9,
      },
      {
        guildName: 'Lair',
        guildIconUrl: 'i.png',
        channelId: 'c1',
        channelName: 'calls',
        count: 5,
      },
      {
        guildName: 'Lair',
        guildIconUrl: null,
        channelId: 'c2',
        channelName: null,
        count: 2,
      },
    ] as any);
    const tree = await service.getGroups('u1');
    expect(stats.channels).toHaveBeenCalledTimes(1);
    expect(tree.map((g) => [g.guildName, g.count])).toEqual([
      ['Den', 9],
      ['Lair', 7],
    ]);
    expect(tree[1].guildIconUrl).toBe('i.png');
  });
});

describe('buildGroupTree', () => {
  it('ordena servidores e canais por volume; servidor null é grupo próprio', () => {
    const tree = buildGroupTree([
      {
        guildName: 'A',
        guildIconUrl: null,
        channelId: 'a1',
        channelName: null,
        count: 1,
      },
      {
        guildName: null,
        guildIconUrl: null,
        channelId: 'n1',
        channelName: null,
        count: 4,
      },
      {
        guildName: 'A',
        guildIconUrl: null,
        channelId: 'a2',
        channelName: null,
        count: 6,
      },
    ]);
    expect(tree.map((g) => g.guildName)).toEqual(['A', null]);
    expect(tree[0].channels.map((c) => c.channelId)).toEqual(['a2', 'a1']);
  });
});

describe('FeedService.create', () => {
  it('soma a captura no contador antes de emitir o tempo real', async () => {
    const { service, stats, events } = makeService();
    await service.create({
      channelId: 'c1',
      text: 'oi',
      links: [],
      sentToTelegram: false,
    });
    expect(stats.record).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'c1' }),
    );
    expect(stats.record.mock.invocationCallOrder[0]).toBeLessThan(
      events.emit.mock.invocationCallOrder[0],
    );
  });
});

describe('FeedQueryDto', () => {
  const parse = async (q: Record<string, string>) => {
    const dto = plainToInstance(FeedQueryDto, q);
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return { dto, errors };
  };

  it('withTotal: converte a string da query', async () => {
    expect((await parse({ withTotal: 'false' })).dto.withTotal).toBe(false);
    expect((await parse({ withTotal: 'true' })).dto.withTotal).toBe(true);
    expect((await parse({})).dto.withTotal).toBeUndefined();
    expect((await parse({ withTotal: 'talvez' })).errors).not.toEqual([]);
  });

  it('before: aceita o cursor e recusa qualquer outra coisa', async () => {
    expect(
      (await parse({ before: '2026-09-28T12:00:00.000Z|cm1' })).errors,
    ).toEqual([]);
    expect((await parse({ before: "1' OR 1=1" })).errors).not.toEqual([]);
    expect((await parse({ before: '2026-09-28|cm1' })).errors).not.toEqual([]);
  });
});
