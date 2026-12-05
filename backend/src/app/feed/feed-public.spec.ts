import { Prisma } from '@prisma/client';

import { FEED_PUBLIC_SELECT, publicEmbed, toPublicCapture } from './feed-public';
import { FeedService } from './feed.service';
import { FavoritesService } from './favorites.service';

/**
 * Recorte público das capturas do Radar.
 *
 * O que estes testes travam:
 *  - lista, detalhe e favoritos pedem ao banco só as colunas públicas, e o
 *    item que sai não tem os ids de origem da mensagem (servidor, mensagem,
 *    autor, monitor), a regra de captura nem o estado do repasse;
 *  - o ADMIN continua recebendo a linha inteira na lista e no detalhe;
 *  - o embed sai tratado: só tipo, url, título e mídia.
 */

/** Campos que NUNCA podem sair para quem não é admin. */
const INTERNAL = [
  'guildId',
  'guildIconUrl',
  'discordMessageId',
  'authorId',
  'monitorId',
  'matchedPattern',
  'sentToTelegram',
  'telegramError',
  'platform',
] as const;

const PUBLIC_KEYS = [
  'id',
  'guildName',
  'channelId',
  'channelName',
  'authorTag',
  'text',
  'embed',
  'links',
  'createdAt',
];

const createdAt = new Date(Date.UTC(2026, 11, 4, 12, 0, 0));

function fullRow(over: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    monitorId: 'mon-1',
    guildName: 'Grupo',
    guildId: '111111111111111111',
    guildIconUrl: 'https://cdn.discordapp.com/icons/1/a.png',
    channelId: '222222222222222222',
    channelName: 'calls',
    authorTag: 'autor',
    authorId: '333333333333333333',
    matchedPattern: '0x[a-f0-9]{40}',
    discordMessageId: '444444444444444444',
    text: 'texto',
    embed: [
      {
        type: 'gifv',
        url: 'https://tenor.com/x',
        title: 'gif',
        description: 'descrição longa',
        author: { name: 'alguém', url: 'https://discord.com/users/1' },
        footer: { text: 'rodapé' },
        fields: [{ name: 'a', value: 'b' }],
        video: { url: 'https://v/x.mp4', proxyURL: 'https://media.discordapp.net/x.mp4', width: 10, height: 20 },
        thumbnail: { url: 'https://t/x.png', proxy_url: 'https://media.discordapp.net/x.png' },
      },
    ],
    links: ['https://tenor.com/x'],
    sentToTelegram: true,
    telegramError: 'erro',
    platform: 'DISCORD',
    createdAt,
    ...over,
  };
}

describe('recorte público da captura', () => {
  it('FEED_PUBLIC_SELECT pede só as colunas públicas', () => {
    expect(Object.keys(FEED_PUBLIC_SELECT).sort()).toEqual([...PUBLIC_KEYS].sort());
  });

  it('toPublicCapture copia só os campos públicos de uma linha inteira', () => {
    const out = toPublicCapture(fullRow() as any);
    expect(Object.keys(out).sort()).toEqual([...PUBLIC_KEYS].sort());
    for (const k of INTERNAL) expect(out).not.toHaveProperty(k);
    expect(out).toMatchObject({
      id: 'm1',
      guildName: 'Grupo',
      channelId: '222222222222222222',
      channelName: 'calls',
      authorTag: 'autor',
      text: 'texto',
      links: ['https://tenor.com/x'],
      createdAt,
    });
  });

  it('publicEmbed guarda só tipo, url, título e mídia', () => {
    const out = publicEmbed(fullRow().embed as Prisma.JsonValue) as any[];
    expect(out).toEqual([
      {
        type: 'gifv',
        url: 'https://tenor.com/x',
        title: 'gif',
        video: {
          url: 'https://v/x.mp4',
          proxyURL: 'https://media.discordapp.net/x.mp4',
          width: 10,
          height: 20,
        },
        // `proxy_url` (formato da API) vira `proxyURL`, que é o que o front lê
        thumbnail: { url: 'https://t/x.png', proxyURL: 'https://media.discordapp.net/x.png' },
      },
    ]);
  });

  it('publicEmbed: sem array (ou só lixo) vira null', () => {
    expect(publicEmbed(null)).toBeNull();
    expect(publicEmbed({ a: 1 } as any)).toBeNull();
    expect(publicEmbed([null, 'x', 3] as any)).toBeNull();
  });
});

function feedService(rows: unknown[]) {
  const client = {
    capturedMessage: {
      findMany: jest.fn(async ({ take }: any) => rows.slice(0, take)),
      findFirst: jest.fn(async () => rows[0] ?? null),
      count: jest.fn(async () => rows.length),
    },
  };
  const access = {
    whereFor: jest.fn(async () => ({})),
    allowedMonitorIds: jest.fn(async () => null),
  };
  const service = new FeedService(
    { getReadClient: () => client, getWriteClient: () => client } as any,
    { emit: jest.fn() } as any,
    access as any,
    { record: jest.fn(), channels: jest.fn(async () => []) } as any,
  );
  return { service, client };
}

describe('FeedService: lista e detalhe no recorte público', () => {
  it('usuário comum: a lista pede o select público e o item sai sem ids de origem', async () => {
    const { service, client } = feedService([fullRow()]);
    const page = await service.list('u1', {});

    expect(client.capturedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: FEED_PUBLIC_SELECT }),
    );
    for (const k of INTERNAL) expect(page.items[0]).not.toHaveProperty(k);
    expect((page.items[0] as any).embed[0]).not.toHaveProperty('author');
  });

  it('ADMIN: a lista devolve a linha inteira', async () => {
    const { service, client } = feedService([fullRow()]);
    const page = await service.list('admin', {}, true);

    const args = client.capturedMessage.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('select');
    expect(page.items[0]).toMatchObject({ discordMessageId: '444444444444444444', sentToTelegram: true });
  });

  it('usuário comum: o detalhe pede o select público', async () => {
    const { service, client } = feedService([fullRow()]);
    const item = await service.getById('u1', 'm1');

    expect(client.capturedMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: FEED_PUBLIC_SELECT }),
    );
    for (const k of INTERNAL) expect(item).not.toHaveProperty(k);
  });

  it('ADMIN: o detalhe devolve a linha inteira', async () => {
    const { service } = feedService([fullRow()]);
    const item = await service.getById('admin', 'm1', true);
    expect(item).toMatchObject({ guildId: '111111111111111111', telegramError: 'erro' });
  });

  it('detalhe fora do recorte continua 404', async () => {
    const { service } = feedService([]);
    await expect(service.getById('u1', 'nada')).rejects.toThrow('Capture not found');
  });
});

describe('FavoritesService.listMessages no recorte público', () => {
  it('pede o select público e devolve itens sem ids de origem', async () => {
    const client = {
      favoriteAuthor: { findMany: jest.fn(async () => [{ authorId: 'autor' }]) },
      capturedMessage: {
        findMany: jest.fn(async () => [fullRow()]),
        count: jest.fn(async () => 1),
      },
    };
    const service = new FavoritesService(
      { getReadClient: () => client, getWriteClient: () => client } as any,
      { get: jest.fn() } as any,
      { whereFor: jest.fn(async () => ({})) } as any,
    );

    const page = await service.listMessages('u1', {} as any);

    expect(client.capturedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: FEED_PUBLIC_SELECT }),
    );
    expect(page.items).toHaveLength(1);
    for (const k of INTERNAL) expect(page.items[0]).not.toHaveProperty(k);
  });
});
