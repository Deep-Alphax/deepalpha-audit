import { Logger } from '@nestjs/common';
import type {
  AuditAction,
  AuditActorKind,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { currentAuditContext } from './audit-context';
import type { Changes } from './audit-rules';

/**
 * Fila de registros de auditoria, gravada EM LOTE fora do caminho da
 * requisição: a alteração do usuário nunca espera o log (nem falha por causa
 * dele). Descarrega a cada segundo ou a cada 200 registros, e no desligamento.
 *
 * Trade-off aceito: se o processo morrer de forma abrupta, perde-se no máximo
 * ~1 s de log. Gravar síncrono dobraria a latência de toda escrita do sistema.
 */

export interface AuditEntry {
  action: AuditAction;
  entity?: string | null;
  entityId?: string | null;
  changes?: Changes | null;
  meta?: Record<string, unknown> | null;
  /** Sobrescreve o contexto (ex.: PAGE_VIEW manda o path da PÁGINA, não da API). */
  path?: string | null;
  /** Força o autor (ex.: LOGIN, quando o contexto ainda não sabe quem é). */
  actor?: { id: string; email?: string | null; role?: string | null } | null;
  /** Força "anônimo" (ex.: LOGIN_FAILED). */
  anonymous?: boolean;
}

/**
 * Rotas chamadas por SISTEMAS, não por pessoas: sem usuário logado, quem age é
 * o sistema (ex.: o webhook do Stripe mudando a assinatura), não um anônimo.
 */
const SYSTEM_PATHS = [/\/webhook(\/|$)/];

function actorKindFor(
  entry: AuditEntry,
  actorId: string | null,
  path: string | null,
  inRequest: boolean,
): AuditActorKind {
  if (entry.anonymous) return 'ANONYMOUS';
  if (actorId) return 'USER';
  // Fora de requisição (cron, varredura on-chain, socket) → sistema.
  if (!inRequest) return 'SYSTEM';
  return path && SYSTEM_PATHS.some((re) => re.test(path))
    ? 'SYSTEM'
    : 'ANONYMOUS';
}

const FLUSH_MS = 1_000;
const FLUSH_SIZE = 200;
/** Teto da fila: se o banco ficar fora, não deixa a memória crescer sem limite. */
const MAX_QUEUE = 20_000;

class AuditBuffer {
  private readonly logger = new Logger('AuditBuffer');
  private queue: Prisma.AuditLogCreateManyInput[] = [];
  private client: PrismaClient | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private dropped = 0;

  /** Liga o descarregamento. O cliente tem que ser o SEM a extensão de auditoria. */
  start(client: PrismaClient): void {
    this.client = client;
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  /** Enfileira um registro, completando autor/IP/rota com o contexto atual. */
  push(entry: AuditEntry): void {
    const ctx = currentAuditContext();
    const actorId = entry.anonymous
      ? null
      : (entry.actor?.id ?? ctx?.actorId ?? null);
    const role = entry.actor?.role ?? ctx?.actorRole ?? null;
    const row: Prisma.AuditLogCreateManyInput = {
      actorKind: actorKindFor(entry, actorId, ctx?.path ?? null, !!ctx),
      actorId,
      actorEmail: entry.anonymous
        ? null
        : (entry.actor?.email ?? ctx?.actorEmail ?? null),
      actorRole: entry.anonymous
        ? null
        : role === 'ADMIN'
          ? 'ADMIN'
          : actorId
            ? 'USER'
            : null,
      action: entry.action,
      entity: entry.entity ?? null,
      entityId: entry.entityId ?? null,
      changes: (entry.changes ?? undefined) as
        | Prisma.InputJsonValue
        | undefined,
      meta: (entry.meta ?? undefined) as Prisma.InputJsonValue | undefined,
      path: entry.path !== undefined ? entry.path : (ctx?.path ?? null),
      method: entry.path !== undefined ? null : (ctx?.method ?? null),
      ip: ctx?.ip ?? null,
      userAgent: ctx?.userAgent ?? null,
    };
    if (this.queue.length >= MAX_QUEUE) {
      this.dropped++;
      return;
    }
    this.queue.push(row);
    if (this.queue.length >= FLUSH_SIZE) void this.flush();
  }

  /** Descarrega a fila. Nunca lança: log de auditoria não derruba o sistema. */
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.client || this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.flushing = (async () => {
      try {
        await this.client!.auditLog.createMany({ data: batch });
      } catch (err) {
        // Devolve à fila (na frente) para a próxima tentativa, respeitando o teto.
        this.queue = [...batch, ...this.queue].slice(0, MAX_QUEUE);
        this.logger.error(
          `Falha ao gravar ${batch.length} registros de auditoria: ${(err as Error).message}`,
        );
      } finally {
        if (this.dropped > 0) {
          this.logger.error(
            `${this.dropped} registros de auditoria descartados (fila cheia).`,
          );
          this.dropped = 0;
        }
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  /** Só para testes. */
  pending(): readonly Prisma.AuditLogCreateManyInput[] {
    return this.queue;
  }

  /** Só para testes. */
  reset(): void {
    this.queue = [];
    this.dropped = 0;
  }
}

/** Instância única do processo (a extensão do Prisma não passa por DI). */
export const auditBuffer = new AuditBuffer();
