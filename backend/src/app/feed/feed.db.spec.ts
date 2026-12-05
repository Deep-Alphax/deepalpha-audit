import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaService } from '../../prisma/prisma.service';
import { FeedAccessService } from './feed-access.service';
import { FeedChannelStatsService } from './feed-channel-stats.service';
import { FeedService } from './feed.service';
import { KolIndexService } from '../wallet-reader/kol-index.service';

/*
 * Integração contra o POSTGRES REAL: o SQL cru dos contadores (upsert com
 * ON CONFLICT, reconstrução, agregação por recorte), a paginação por cursor
 * com empate no mesmo milissegundo e o import de backup em lote. Nada disso é
 * provado por mock — é o tipo de erro que só o banco pega.
 *
 * Só roda com `DB_IT=1` (migrations aplicadas). Use um banco DESCARTÁVEL: a
 * reconstrução apaga e refaz `FeedChannelStat` inteira.
 *   DB_IT=1 DATABASE_URL=... npx jest feed.db
 */

const run = process.env.DB_IT === '1' ? describe : describe.skip;

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const env = readFileSync(join(__dirname, '../../../.env'), 'utf8');
  const m = env.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
  if (!m) throw new Error('DATABASE_URL não encontrado no .env');
  return m[1];
}

run('Feed × Postgres real', () => {
  const url = databaseUrl();
  const prisma = new PrismaService({
    get: (k: string) => (k === 'DATABASE_URL' ? url : undefined),
  } as never);
  const stats = new FeedChannelStatsService(prisma);
  const marker = `zzit${Date.now()}`;
  const ch = (n: number) => `${marker}-ch${n}`;
  const mon = (n: number) => `${marker}-mon${n}`;

  /** Recorte fixo (PRO) — o de plano tem teste próprio. */
  const access = {
    whereFor: async () => ({}),
    allowedMonitorIds: async () => null,
  } as unknown as FeedAccessService;
  const feed = new FeedService(
    prisma,
    { emit: () => true } as never,
    access,
    stats,
  );

  const db = () => prisma.getWriteClient();

  beforeAll(async () => {
    await prisma.onModuleInit();
    await db().discordMonitor.createMany({
      data: [1, 2].map((n) => ({
        id: mon(n),
        name: mon(n),
        guildId: 'g',
        telegramChatId: '0',
        freeTier: n === 1,
      })),
    });
  });

  afterAll(async () => {
    await db().capturedMessage.deleteMany({
      where: { channelId: { startsWith: marker } },
    });
    await db()
      .$executeRaw`DELETE FROM "FeedChannelStat" WHERE "channelId" LIKE ${marker + '%'}`;
    await db().discordMonitor.deleteMany({
      where: { id: { startsWith: marker } },
    });
    await db().kolUserOverride.deleteMany({
      where: { userId: `${marker}-user` },
    });
    await db().user.deleteMany({ where: { id: `${marker}-user` } });
    await prisma.onModuleDestroy?.();
  });

  const statOf = async (monitorId: string, channelId: string) =>
    (
      await db().$queryRaw<
        {
          count: number;
          channelName: string | null;
          guildIconUrl: string | null;
        }[]
      >`
        SELECT "count", "channelName", "guildIconUrl" FROM "FeedChannelStat"
        WHERE "monitorId" = ${monitorId} AND "channelId" = ${channelId}`
    )[0];

  it('50 capturas simultâneas no mesmo canal: nenhum incremento perdido', async () => {
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        feed.create({
          monitorId: mon(1),
          guildName: `${marker}-guild`,
          channelId: ch(1),
          channelName: 'calls',
          text: `msg ${i}`,
          links: [],
          sentToTelegram: false,
        }),
      ),
    );
    expect((await statOf(mon(1), ch(1))).count).toBe(50);
  });

  it('captura mais antiga não troca o nome; null não apaga', async () => {
    const base = {
      monitorId: mon(1),
      channelId: ch(2),
      text: 't',
      links: [],
      sentToTelegram: false,
    };
    const newer = await db().capturedMessage.create({
      data: {
        ...base,
        channelName: 'novo',
        guildIconUrl: 'icon.png',
        createdAt: new Date(),
      },
    });
    await stats.record(newer);
    const older = await db().capturedMessage.create({
      data: {
        ...base,
        channelName: 'antigo',
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    await stats.record(older);
    const nullName = await db().capturedMessage.create({
      data: {
        ...base,
        channelName: null,
        guildIconUrl: null,
        createdAt: new Date(Date.now() + 1000),
      },
    });
    await stats.record(nullName);

    expect(await statOf(mon(1), ch(2))).toEqual({
      count: 3,
      channelName: 'novo',
      guildIconUrl: 'icon.png',
    });
  });

  it('canais: soma entre monitores e respeita o recorte FREE', async () => {
    await feed.create({
      monitorId: mon(2),
      guildName: `${marker}-guild`,
      channelId: ch(1),
      channelName: 'calls',
      text: 'pro',
      links: [],
      sentToTelegram: false,
    });
    const all = (await stats.channels(FeedAccessService.sqlForIds(null))).find(
      (c) => c.channelId === ch(1),
    );
    expect(all?.count).toBe(51);
    const free = (
      await stats.channels(FeedAccessService.sqlForIds([mon(1)]))
    ).find((c) => c.channelId === ch(1));
    expect(free?.count).toBe(50);
    expect(await stats.channels(FeedAccessService.sqlForIds([]))).toEqual([]);
  });

  it('reconstrução corrige deriva e bate com as capturas', async () => {
    await db().$executeRaw`
      UPDATE "FeedChannelStat" SET "count" = 999
      WHERE "monitorId" = ${mon(1)} AND "channelId" = ${ch(1)}`;
    await stats.reconcile();
    expect((await statOf(mon(1), ch(1))).count).toBe(50);
    expect((await statOf(mon(1), ch(2))).channelName).toBe('novo');
  });

  it('cursor percorre tudo, sem repetir nem pular, com empate no mesmo ms', async () => {
    const same = new Date('2026-01-01T00:00:00.000Z');
    await db().capturedMessage.createMany({
      data: Array.from({ length: 25 }, (_, i) => ({
        monitorId: mon(1),
        channelId: ch(3),
        text: `tie ${i}`,
        links: [],
        sentToTelegram: false,
        // 10 capturas no MESMO milissegundo, no meio das outras.
        createdAt:
          i >= 8 && i < 18 ? same : new Date(same.getTime() + (i - 12) * 1000),
      })),
    });

    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await feed.list('u', {
        channelId: ch(3),
        limit: 4,
        before,
        withTotal: false,
      });
      seen.push(...page.items.map((m) => m.id));
      if (!page.hasMore) break;
      before = page.nextCursor;
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });

  it('import de backup em lote: cria, atualiza e grava null como NULL', async () => {
    const userId = `${marker}-user`;
    await db().user.create({
      data: { id: userId, email: `${marker}@test.local` } as never,
    });
    const kols = new KolIndexService(prisma, {
      limitsFor: async () => ({ kolWallets: true }),
    } as never);
    await db().kolUserOverride.create({
      data: { userId, kolId: `${marker}-k1`, name: 'velho' },
    });

    const res = await kols.importBackup(userId, {
      overrides: [
        { kolId: `${marker}-k1`, name: 'novo', types: null },
        {
          kolId: `${marker}-k2`,
          name: 'criado',
          squads: ['Lair'],
          walletsRemoved: null,
        },
        { kolId: `${marker}-k2`, relevance: 70 },
      ],
    } as never);

    expect(res).toEqual({ imported: 2 });
    const rows = await db().kolUserOverride.findMany({
      where: { userId },
      orderBy: { kolId: 'asc' },
    });
    expect(rows.map((r) => [r.kolId, r.name, r.isCustom])).toEqual([
      [`${marker}-k1`, 'novo', false], // linha existente: isCustom intocado
      [`${marker}-k2`, 'criado', true],
    ]);
    // Repetido no arquivo: os campos se somam, a última ocorrência vence.
    expect(rows[1].relevance).toBe(70);
    expect(rows[1].squads).toEqual(['Lair']);
    expect(rows[1].walletsRemoved).toBeNull();
  });
});
