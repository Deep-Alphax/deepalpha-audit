import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AuditAction, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { auditBuffer } from '../../common/audit/audit-buffer';
import { isAudited, sanitizePath } from '../../common/audit/audit-rules';

/** Retenção (decisão do produto): visualizações 90 dias; o resto, 2 anos. */
export const PAGE_VIEW_RETENTION_DAYS = 90;
export const AUDIT_RETENTION_DAYS = 730;
/** Apaga em lotes: um DELETE gigante seguraria lock e I/O da VPS de uma vez. */
const RETENTION_BATCH = 10_000;

export interface AuditLogFilters {
  action?: AuditAction;
  /** Id exato OU trecho do e-mail do autor. */
  actor?: string;
  entity?: string;
  entityId?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export interface AuditLogItem {
  id: string;
  createdAt: string;
  actor: {
    kind: 'user' | 'system' | 'anonymous';
    id: string | null;
    email: string | null;
    role: 'USER' | 'ADMIN' | 'ELIXIR_ALPHA' | null;
  };
  action: AuditAction;
  entity: string | null;
  entityId: string | null;
  changes: Prisma.JsonValue | null;
  meta: Prisma.JsonValue | null;
  path: string | null;
  method: string | null;
  ip: string | null;
  userAgent: string | null;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Página aberta por um usuário logado (só o caminho — nunca a query string). */
  recordPageView(path: string): void {
    const clean = sanitizePath(path);
    if (!clean) return;
    auditBuffer.push({ action: 'PAGE_VIEW', path: clean });
  }

  /**
   * Listagem para o admin, mais recentes primeiro. Paginação por cursor (id):
   * estável com inserções acontecendo e sem OFFSET, que fica lento com a tabela
   * crescendo.
   */
  async list(
    filters: AuditLogFilters,
  ): Promise<{ items: AuditLogItem[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
    const where: Prisma.AuditLogWhereInput = {};
    if (filters.action) where.action = filters.action;
    if (filters.entity) where.entity = filters.entity;
    if (filters.entityId) where.entityId = filters.entityId;
    if (filters.actor) {
      const actor = filters.actor.trim();
      // Id exato OU trecho do e-mail — o admin digita o que tiver à mão.
      where.OR = [
        { actorId: actor },
        { actorEmail: { contains: actor, mode: 'insensitive' } },
      ];
    }
    if (filters.from || filters.to) {
      where.createdAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }
    if (filters.cursor) where.id = { lt: BigInt(filters.cursor) };

    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        id: r.id.toString(),
        createdAt: r.createdAt.toISOString(),
        actor: {
          kind:
            r.actorKind === 'USER'
              ? 'user'
              : r.actorKind === 'SYSTEM'
                ? 'system'
                : 'anonymous',
          id: r.actorId,
          email: r.actorEmail,
          role: r.actorRole,
        },
        action: r.action,
        entity: r.entity,
        entityId: r.entityId,
        changes: r.changes ?? null,
        meta: r.meta ?? null,
        path: r.path,
        method: r.method,
        ip: r.ip,
        userAgent: r.userAgent,
      })),
      nextCursor:
        rows.length > limit ? page[page.length - 1].id.toString() : null,
    };
  }

  /** Tabelas auditadas — o filtro "entidade" da tela. */
  entities(): string[] {
    return Object.values(Prisma.ModelName)
      .filter((m) => isAudited(m))
      .sort();
  }

  /**
   * Retenção. Diária, de madrugada, em lotes. É o ÚNICO lugar que apaga log —
   * a aplicação não expõe edição nem exclusão de registro de auditoria.
   */
  @Cron('30 4 * * *')
  async enforceRetention(): Promise<void> {
    try {
      const views = await this.deleteOlderThan(true, PAGE_VIEW_RETENTION_DAYS);
      const rest = await this.deleteOlderThan(false, AUDIT_RETENTION_DAYS);
      if (views + rest > 0) {
        this.logger.log(
          `Retenção: ${views} visualizações e ${rest} registros antigos removidos.`,
        );
      }
    } catch (err) {
      this.logger.error(
        `Retenção da auditoria falhou: ${(err as Error).message}`,
      );
    }
  }

  private async deleteOlderThan(
    pageViews: boolean,
    days: number,
  ): Promise<number> {
    let total = 0;
    for (;;) {
      // Parâmetros fixos (sem entrada de usuário) → sem superfície de injeção.
      // `::int`: o Prisma manda o número como bigint e `make_interval` só aceita
      // int — sem o cast a query falha e a retenção nunca apagaria nada.
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "AuditLog" WHERE id IN (
          SELECT id FROM "AuditLog"
          WHERE ${pageViews ? Prisma.sql`action = 'PAGE_VIEW'` : Prisma.sql`action <> 'PAGE_VIEW'`}
            AND "createdAt" < now() - make_interval(days => ${days}::int)
          LIMIT ${RETENTION_BATCH}
        )`;
      total += deleted;
      if (deleted < RETENTION_BATCH) return total;
    }
  }
}
