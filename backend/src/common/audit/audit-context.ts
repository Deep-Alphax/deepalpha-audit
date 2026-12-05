import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { MAX_USER_AGENT, sanitizePath } from './audit-rules';

/**
 * Contexto da requisição para a auditoria: QUEM está agindo e DE ONDE.
 *
 * Vive num AsyncLocalStorage para chegar à extensão do Prisma (que grava o log
 * de alterações) sem que nenhum serviço precise repassar "quem é o usuário" em
 * cada chamada. Fora de uma requisição (cron, varredura, socket) não há
 * contexto → o autor é o SISTEMA.
 *
 * O objeto é MUTÁVEL de propósito: o middleware nasce antes dos guards e não
 * sabe quem é o usuário; o `AuditActorInterceptor`, que roda depois do
 * JwtAuthGuard, completa `actor*` no mesmo objeto.
 */
export interface AuditRequestContext {
  actorId: string | null;
  actorEmail: string | null;
  actorRole: 'USER' | 'ADMIN' | 'ELIXIR_ALPHA' | null;
  ip: string | null;
  userAgent: string | null;
  path: string | null;
  method: string | null;
}

const storage = new AsyncLocalStorage<AuditRequestContext>();

export function currentAuditContext(): AuditRequestContext | undefined {
  return storage.getStore();
}

/** Executa `fn` com um contexto próprio (testes e jobs que agem "como alguém"). */
export function runWithAuditContext<T>(
  ctx: AuditRequestContext,
  fn: () => T,
): T {
  return storage.run(ctx, fn);
}

/** Middleware Express: abre o contexto de cada requisição. */
export function auditContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const ua = req.headers['user-agent'];
  storage.run(
    {
      actorId: null,
      actorEmail: null,
      actorRole: null,
      // `trust proxy` está ligado no main.ts: req.ip já é o do cliente, não o do proxy.
      ip: req.ip ?? null,
      userAgent: typeof ua === 'string' ? ua.slice(0, MAX_USER_AGENT) : null,
      path: sanitizePath(req.originalUrl),
      method: req.method ?? null,
    },
    () => next(),
  );
}

/** Completa o autor no contexto atual (chamado depois da autenticação). */
export function setAuditActor(
  user:
    | {
        id?: string;
        email?: string;
        role?: string;
      }
    | null
    | undefined,
): void {
  const ctx = storage.getStore();
  if (!ctx || !user?.id) return;
  ctx.actorId = user.id;
  ctx.actorEmail = user.email ?? null;
  ctx.actorRole =
    user.role === 'ADMIN' || user.role === 'ELIXIR_ALPHA' ? user.role : 'USER';
}
