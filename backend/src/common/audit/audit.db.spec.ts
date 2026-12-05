import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../app/audit/audit.service';
import { auditBuffer } from './audit-buffer';
import { runWithAuditContext, setAuditActor } from './audit-context';
import { REDACTED } from './audit-rules';

/*
 * Integração contra o POSTGRES REAL, com o PrismaService DE VERDADE (com a
 * extensão de auditoria). Prova o que os testes de unidade não provam: que a
 * extensão intercepta as gravações do Prisma, lê o "antes" do banco e grava o
 * log com o autor da requisição.
 *
 * Só roda com `DB_IT=1` (Postgres do docker compose, migrations aplicadas).
 *   DB_IT=1 npx jest audit.db
 */

const run = process.env.DB_IT === '1' ? describe : describe.skip;

/** DATABASE_URL do .env (jest não carrega .env sozinho). */
function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const env = readFileSync(join(__dirname, '../../../.env'), 'utf8');
  const m = env.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
  if (!m) throw new Error('DATABASE_URL não encontrado no .env');
  return m[1];
}

run('Auditoria × Postgres real', () => {
  const url = databaseUrl();
  const prisma = new PrismaService({
    get: (k: string) => (k === 'DATABASE_URL' ? url : undefined),
  } as never);
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const audit = new AuditService(prisma);
  const marker = `zz-audit-${Date.now()}`;
  const userIds: string[] = [];
  const monitorIds: string[] = [];

  const asUser = <T>(id: string, fn: () => Promise<T>) =>
    runWithAuditContext(
      {
        actorId: null,
        actorEmail: null,
        actorRole: null,
        ip: '198.51.100.9',
        userAgent: 'jest',
        path: '/api/v1/test',
        method: 'PATCH',
      },
      async () => {
        setAuditActor({ id, email: `${marker}@test.local`, role: 'ADMIN' });
        return fn();
      },
    );

  const logsFor = async (entityId: string) => {
    await auditBuffer.flush();
    return raw.auditLog.findMany({
      where: { entityId },
      orderBy: { id: 'asc' },
    });
  };

  beforeAll(async () => {
    await prisma.onModuleInit();
  });

  afterAll(async () => {
    await auditBuffer.flush();
    await raw.discordMonitor.deleteMany({ where: { id: { in: monitorIds } } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.auditLog.deleteMany({
      where: {
        OR: [
          { actorEmail: { contains: marker } },
          { entityId: { in: [...userIds, ...monitorIds] } },
          { path: { startsWith: `/${marker}` } },
        ],
      },
    });
    await prisma.onModuleDestroy();
    await raw.$disconnect();
  });

  async function newUser() {
    const u = await raw.user.create({
      data: {
        email: `${marker}-${userIds.length}@test.local`,
        firstName: 'Ana',
      },
    });
    userIds.push(u.id);
    return u;
  }

  it('UPDATE: grava antes → depois, com autor, IP e rota da requisição', async () => {
    const u = await newUser();
    await asUser('admin-1', () =>
      prisma.user.update({ where: { id: u.id }, data: { firstName: 'Bia' } }),
    );
    const [log] = await logsFor(u.id);
    expect(log).toMatchObject({
      action: 'UPDATE',
      entity: 'User',
      entityId: u.id,
      actorKind: 'USER',
      actorId: 'admin-1',
      actorRole: 'ADMIN',
      ip: '198.51.100.9',
      path: '/api/v1/test',
      method: 'PATCH',
      changes: { firstName: { old: 'Ana', new: 'Bia' } },
    });
  });

  it('valor antigo vazio ("") e null sobrevivem no log', async () => {
    const u = await newUser();
    await asUser('admin-1', () =>
      prisma.user.update({ where: { id: u.id }, data: { lastName: 'Silva' } }),
    );
    await asUser('admin-1', () =>
      prisma.user.update({
        where: { id: u.id },
        data: { avatarUrl: 'https://x/a.png' },
      }),
    );
    const logs = await logsFor(u.id);
    expect(logs.map((l) => l.changes)).toEqual([
      { lastName: { old: '', new: 'Silva' } },
      { avatarUrl: { old: null, new: 'https://x/a.png' } },
    ]);
  });

  it('senha: registra QUE mudou, nunca o valor', async () => {
    const u = await newUser();
    await asUser('admin-1', () =>
      prisma.user.update({
        where: { id: u.id },
        data: { password: 'hash-novo' },
      }),
    );
    const [log] = await logsFor(u.id);
    expect(log.changes).toEqual({ password: { old: REDACTED, new: REDACTED } });
    expect(JSON.stringify(log.changes)).not.toContain('hash-novo');
  });

  it('só campo técnico (lastLoginAt): nenhum log', async () => {
    const u = await newUser();
    await asUser('admin-1', () =>
      prisma.user.update({
        where: { id: u.id },
        data: { lastLoginAt: new Date() },
      }),
    );
    expect(await logsFor(u.id)).toHaveLength(0);
  });

  it('CREATE e DELETE guardam os valores (de null → valor; de valor → null)', async () => {
    const m = await asUser('admin-1', () =>
      prisma.discordMonitor.create({
        data: { name: `${marker}-grupo`, telegramChatId: '-100' },
      }),
    );
    monitorIds.push(m.id);
    await asUser('admin-1', () =>
      prisma.discordMonitor.delete({ where: { id: m.id } }),
    );
    const [created, deleted] = await logsFor(m.id);
    expect(created).toMatchObject({
      action: 'CREATE',
      entity: 'DiscordMonitor',
    });
    expect((created.changes as Record<string, unknown>).name).toEqual({
      old: null,
      new: `${marker}-grupo`,
    });
    expect(deleted).toMatchObject({ action: 'DELETE' });
    expect((deleted.changes as Record<string, unknown>).name).toEqual({
      old: `${marker}-grupo`,
      new: null,
    });
  });

  it('dentro de $transaction interativa também audita', async () => {
    const u = await newUser();
    await asUser('admin-1', () =>
      prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: u.id },
          data: { firstName: 'Tx' },
        });
      }),
    );
    const [log] = await logsFor(u.id);
    expect(log.changes).toEqual({ firstName: { old: 'Ana', new: 'Tx' } });
  });

  it('updateMany: resumo com as linhas e o antes/depois de cada uma', async () => {
    const a = await newUser();
    const b = await newUser();
    await asUser('admin-1', () =>
      prisma.user.updateMany({
        where: { id: { in: [a.id, b.id] } },
        data: { language: 'PT' },
      }),
    );
    await auditBuffer.flush();
    const [log] = await raw.auditLog.findMany({
      where: {
        action: 'UPDATE_MANY',
        entity: 'User',
        actorId: 'admin-1',
        createdAt: { gt: new Date(Date.now() - 60_000) },
      },
      orderBy: { id: 'desc' },
      take: 1,
    });
    const meta = log.meta as {
      count: number;
      rows: Array<{ id: string; changes: unknown }>;
    };
    expect(meta.count).toBe(2);
    expect(meta.rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(meta.rows[0].changes).toEqual({
      language: { old: 'EN', new: 'PT' },
    });
  });

  it('fora de requisição (cron/varredura): autor SYSTEM', async () => {
    const u = await newUser();
    await prisma.user.update({
      where: { id: u.id },
      data: { firstName: 'Sistema' },
    });
    const [log] = await logsFor(u.id);
    expect(log).toMatchObject({ actorKind: 'SYSTEM', actorId: null, ip: null });
  });

  it('tabela fora da auditoria (ingestão em volume): nenhum log', async () => {
    const before = await raw.auditLog.count({
      where: { entity: 'CryptoScanCursor' },
    });
    await prisma.cryptoScanCursor.upsert({
      where: { chain: 'OPTIMISM' },
      create: { chain: 'OPTIMISM', lastBlock: BigInt(1) },
      update: { lastBlock: BigInt(2) },
    });
    await auditBuffer.flush();
    expect(
      await raw.auditLog.count({ where: { entity: 'CryptoScanCursor' } }),
    ).toBe(before);
    await raw.cryptoScanCursor.delete({ where: { chain: 'OPTIMISM' } });
  });

  it('listagem do admin: filtros, cursor e null preservado', async () => {
    const u = await newUser();
    for (const name of ['A', 'B', 'C']) {
      await asUser('admin-1', () =>
        prisma.user.update({ where: { id: u.id }, data: { firstName: name } }),
      );
    }
    await auditBuffer.flush();
    const first = await audit.list({
      entity: 'User',
      entityId: u.id,
      limit: 2,
    });
    expect(first.items).toHaveLength(2);
    expect(first.items[0].changes).toEqual({
      firstName: { old: 'B', new: 'C' },
    }); // mais recente primeiro
    expect(first.nextCursor).not.toBeNull();
    const second = await audit.list({
      entity: 'User',
      entityId: u.id,
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((i) => i.changes)).toEqual([
      { firstName: { old: 'Ana', new: 'A' } },
    ]);
    expect(second.nextCursor).toBeNull();
    expect(first.items[0].actor).toEqual({
      kind: 'user',
      id: 'admin-1',
      email: `${marker}@test.local`,
      role: 'ADMIN',
    });

    const byEmail = await audit.list({ actor: marker, entityId: u.id });
    expect(byEmail.items.length).toBe(3);
  });

  it('page view: guarda só o caminho (sem query string)', async () => {
    await runWithAuditContext(
      {
        actorId: 'u-view',
        actorEmail: `${marker}@test.local`,
        actorRole: 'USER',
        ip: '1.1.1.1',
        userAgent: 'jest',
        path: '/api/v1/audit/page-view',
        method: 'POST',
      },
      async () => audit.recordPageView(`/${marker}/radar?token=segredo`),
    );
    await auditBuffer.flush();
    const [log] = await raw.auditLog.findMany({
      where: { path: { startsWith: `/${marker}` } },
    });
    expect(log).toMatchObject({
      action: 'PAGE_VIEW',
      path: `/${marker}/radar`,
      method: null,
      actorId: 'u-view',
    });
  });

  it('retenção: apaga views > 90 dias e o resto > 2 anos; mantém o recente', async () => {
    const day = 24 * 60 * 60 * 1000;
    const mk = (action: 'PAGE_VIEW' | 'UPDATE', ageDays: number) =>
      raw.auditLog.create({
        data: {
          action,
          actorKind: 'SYSTEM',
          path: `/${marker}/ret-${action}-${ageDays}`,
          createdAt: new Date(Date.now() - ageDays * day),
        },
      });
    const oldView = await mk('PAGE_VIEW', 91);
    const newView = await mk('PAGE_VIEW', 10);
    const oldChange = await mk('UPDATE', 731);
    const keptChange = await mk('UPDATE', 200);
    await audit.enforceRetention();
    const left = await raw.auditLog.findMany({
      where: {
        id: { in: [oldView.id, newView.id, oldChange.id, keptChange.id] },
      },
    });
    expect(left.map((l) => l.id).sort()).toEqual(
      [newView.id, keptChange.id].sort(),
    );
  });
});
