import { auditBuffer } from './audit-buffer';
import {
  runWithAuditContext,
  setAuditActor,
  type AuditRequestContext,
} from './audit-context';

const ctx = (over: Partial<AuditRequestContext> = {}): AuditRequestContext => ({
  actorId: null,
  actorEmail: null,
  actorRole: null,
  ip: '203.0.113.7',
  userAgent: 'Mozilla/5.0',
  path: '/api/v1/feed/monitors',
  method: 'PATCH',
  ...over,
});

beforeEach(() => auditBuffer.reset());

describe('autor do registro', () => {
  it('usuário logado: USER com id, e-mail, papel, IP, user-agent e rota', () => {
    runWithAuditContext(ctx(), () => {
      setAuditActor({ id: 'u1', email: 'a@b.com', role: 'ADMIN' });
      auditBuffer.push({
        action: 'UPDATE',
        entity: 'DiscordMonitor',
        entityId: 'm1',
      });
    });
    expect(auditBuffer.pending()[0]).toMatchObject({
      actorKind: 'USER',
      actorId: 'u1',
      actorEmail: 'a@b.com',
      actorRole: 'ADMIN',
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0',
      path: '/api/v1/feed/monitors',
      method: 'PATCH',
    });
  });

  it('fora de requisição (cron, varredura on-chain): SYSTEM', () => {
    auditBuffer.push({ action: 'UPDATE', entity: 'Subscription' });
    expect(auditBuffer.pending()[0]).toMatchObject({
      actorKind: 'SYSTEM',
      actorId: null,
      ip: null,
    });
  });

  it('webhook (sem usuário, rota de sistema): SYSTEM', () => {
    runWithAuditContext(
      ctx({ path: '/api/v1/billing/webhook/stripe', method: 'POST' }),
      () => auditBuffer.push({ action: 'UPDATE', entity: 'Subscription' }),
    );
    expect(auditBuffer.pending()[0].actorKind).toBe('SYSTEM');
  });

  it('requisição sem usuário em rota comum (ex.: cadastro): ANONYMOUS', () => {
    runWithAuditContext(
      ctx({ path: '/api/v1/auth/register', method: 'POST' }),
      () => auditBuffer.push({ action: 'CREATE', entity: 'User' }),
    );
    expect(auditBuffer.pending()[0].actorKind).toBe('ANONYMOUS');
  });

  it('LOGIN: autor explícito (o contexto ainda não sabe quem é)', () => {
    runWithAuditContext(ctx({ path: '/api/v1/auth/login' }), () =>
      auditBuffer.push({
        action: 'LOGIN',
        actor: { id: 'u9', email: 'x@y', role: 'USER' },
      }),
    );
    expect(auditBuffer.pending()[0]).toMatchObject({
      actorKind: 'USER',
      actorId: 'u9',
      actorRole: 'USER',
    });
  });

  it('LOGIN_FAILED: anônimo mesmo se houver usuário no contexto', () => {
    runWithAuditContext(ctx(), () => {
      setAuditActor({ id: 'u1', email: 'a@b', role: 'USER' });
      auditBuffer.push({
        action: 'LOGIN_FAILED',
        anonymous: true,
        meta: { email: 'z@z' },
      });
    });
    expect(auditBuffer.pending()[0]).toMatchObject({
      actorKind: 'ANONYMOUS',
      actorId: null,
      actorEmail: null,
      meta: { email: 'z@z' },
      ip: '203.0.113.7',
    });
  });

  it('PAGE_VIEW: path da PÁGINA (não da rota da API) e sem método', () => {
    runWithAuditContext(
      ctx({ path: '/api/v1/audit/page-view', method: 'POST' }),
      () => {
        setAuditActor({ id: 'u1' });
        auditBuffer.push({ action: 'PAGE_VIEW', path: '/radar' });
      },
    );
    expect(auditBuffer.pending()[0]).toMatchObject({
      path: '/radar',
      method: null,
    });
  });
});

describe('descarregamento', () => {
  it('grava em lote e esvazia a fila', async () => {
    const createMany = jest.fn(async () => ({ count: 2 }));
    auditBuffer.start({ auditLog: { createMany } } as never);
    auditBuffer.push({ action: 'LOGOUT' });
    auditBuffer.push({ action: 'LOGOUT' });
    await auditBuffer.flush();
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(
      (createMany.mock.calls[0] as unknown as [{ data: unknown[] }])[0].data,
    ).toHaveLength(2);
    expect(auditBuffer.pending()).toHaveLength(0);
    await auditBuffer.stop();
  });

  it('banco fora: não lança e mantém os registros para a próxima tentativa', async () => {
    const createMany = jest.fn(async () => {
      throw new Error('db down');
    });
    auditBuffer.start({ auditLog: { createMany } } as never);
    auditBuffer.push({ action: 'LOGOUT' });
    await expect(auditBuffer.flush()).resolves.toBeUndefined();
    expect(auditBuffer.pending()).toHaveLength(1);
    await auditBuffer.stop().catch(() => undefined);
    auditBuffer.reset();
  });
});
