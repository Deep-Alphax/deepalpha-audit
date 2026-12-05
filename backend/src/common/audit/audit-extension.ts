import { Logger } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { auditBuffer } from './audit-buffer';
import {
  appliedChanges,
  createdChanges,
  deletedChanges,
  diffRecords,
  IGNORED_FIELDS,
  isAudited,
  MANY_ROWS_DETAIL_LIMIT,
  recordId,
  toJsonValue,
} from './audit-rules';

/*
 * Extensão do Prisma que registra TODA gravação nas tabelas auditadas, com o
 * valor antigo e o novo, sem que nenhum serviço precise fazer nada.
 *
 * Como o "antes" é obtido: um SELECT pelo mesmo `where` imediatamente antes da
 * gravação, feito pelo cliente BASE (sem esta extensão → sem recursão). Custa
 * uma leitura por escrita auditada — aceitável para o volume de escritas de
 * pessoas; as tabelas de alto volume ficam fora (`UNAUDITED_MODELS`).
 *
 * Limitação conhecida: dentro de uma transação interativa, a leitura do "antes"
 * roda FORA da transação. Um registro criado e alterado na MESMA transação
 * aparece como alteração sem "antes" (não gera diff). Os fluxos atuais não
 * fazem isso com dados de pessoas.
 *
 * Nada aqui pode quebrar a gravação do usuário: qualquer falha da auditoria é
 * logada e engolida — a operação original segue.
 */

const logger = new Logger('AuditExtension');

type Row = Record<string, unknown>;
type Delegate = {
  findUnique(args: { where: unknown }): Promise<Row | null>;
  findMany(args: { where: unknown; take: number }): Promise<Row[]>;
};

function delegateFor(base: PrismaClient, model: string): Delegate | null {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  return ((base as unknown as Record<string, Delegate>)[key] ??
    null) as Delegate | null;
}

async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`Leitura de auditoria falhou: ${(err as Error).message}`);
    return fallback;
  }
}

function record(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    logger.error(`Registro de auditoria falhou: ${(err as Error).message}`);
  }
}

/** Só campos técnicos no `data` → não há o que auditar (nem vale a leitura). */
function onlyIgnoredFields(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const keys = Object.keys(data as object);
  return keys.length > 0 && keys.every((k) => IGNORED_FIELDS.has(k));
}

export function withAudit<T extends PrismaClient>(base: T) {
  return base.$extends({
    name: 'audit',
    query: {
      $allModels: {
        async create({ model, args, query }) {
          const result = (await query(args)) as Row;
          if (isAudited(model)) {
            record(() =>
              auditBuffer.push({
                action: 'CREATE',
                entity: model,
                entityId: recordId(result),
                changes: createdChanges(result),
              }),
            );
          }
          return result;
        },

        async update({ model, args, query }) {
          if (!isAudited(model) || onlyIgnoredFields(args.data))
            return query(args);
          const d = delegateFor(base, model);
          const before = d
            ? await safe(() => d.findUnique({ where: args.where }), null)
            : null;
          const result = (await query(args)) as Row;
          record(() => {
            const changes = diffRecords(before, result);
            if (changes) {
              auditBuffer.push({
                action: 'UPDATE',
                entity: model,
                entityId: recordId(result) ?? recordId(before),
                changes,
              });
            }
          });
          return result;
        },

        async upsert({ model, args, query }) {
          if (!isAudited(model)) return query(args);
          const d = delegateFor(base, model);
          const before = d
            ? await safe(() => d.findUnique({ where: args.where }), null)
            : null;
          const result = (await query(args)) as Row;
          record(() => {
            if (!before) {
              auditBuffer.push({
                action: 'CREATE',
                entity: model,
                entityId: recordId(result),
                changes: createdChanges(result),
              });
              return;
            }
            const changes = diffRecords(before, result);
            if (changes) {
              auditBuffer.push({
                action: 'UPDATE',
                entity: model,
                entityId: recordId(result) ?? recordId(before),
                changes,
              });
            }
          });
          return result;
        },

        async delete({ model, args, query }) {
          if (!isAudited(model)) return query(args);
          const d = delegateFor(base, model);
          const before = d
            ? await safe(() => d.findUnique({ where: args.where }), null)
            : null;
          const result = (await query(args)) as Row;
          record(() => {
            const gone = before ?? result;
            auditBuffer.push({
              action: 'DELETE',
              entity: model,
              entityId: recordId(gone),
              changes: deletedChanges(gone),
            });
          });
          return result;
        },

        async createMany({ model, args, query }) {
          const result = (await query(args)) as { count: number };
          if (isAudited(model) && result.count > 0) {
            record(() =>
              auditBuffer.push({
                action: 'CREATE_MANY',
                entity: model,
                meta: { count: result.count },
              }),
            );
          }
          return result;
        },

        async updateMany({ model, args, query }) {
          if (!isAudited(model) || onlyIgnoredFields(args.data))
            return query(args);
          const d = delegateFor(base, model);
          const rows = d
            ? await safe(
                () =>
                  d.findMany({
                    where: args.where,
                    take: MANY_ROWS_DETAIL_LIMIT + 1,
                  }),
                [],
              )
            : [];
          const result = (await query(args)) as { count: number };
          if (result.count === 0) return result;
          record(() => {
            const detailed = rows.length <= MANY_ROWS_DETAIL_LIMIT;
            const perRow = detailed
              ? rows
                  .map((r) => ({
                    id: recordId(r),
                    changes: appliedChanges(r, args.data as Row),
                  }))
                  .filter((r) => r.changes)
              : [];
            // Detalhado e nada relevante mudou em nenhuma linha → sem log.
            if (detailed && perRow.length === 0) return;
            auditBuffer.push({
              action: 'UPDATE_MANY',
              entity: model,
              entityId: perRow.length === 1 ? perRow[0].id : null,
              changes: perRow.length === 1 ? perRow[0].changes : null,
              meta: {
                count: result.count,
                where: toJsonValue(args.where),
                ...(detailed
                  ? { rows: perRow }
                  : { data: toJsonValue(args.data) }),
              },
            });
          });
          return result;
        },

        async deleteMany({ model, args, query }) {
          if (!isAudited(model)) return query(args);
          const d = delegateFor(base, model);
          const rows = d
            ? await safe(
                () =>
                  d.findMany({
                    where: args.where,
                    take: MANY_ROWS_DETAIL_LIMIT + 1,
                  }),
                [],
              )
            : [];
          const result = (await query(args)) as { count: number };
          if (result.count === 0) return result;
          record(() => {
            const detailed = rows.length <= MANY_ROWS_DETAIL_LIMIT;
            auditBuffer.push({
              action: 'DELETE_MANY',
              entity: model,
              meta: {
                count: result.count,
                where: toJsonValue(args.where),
                ...(detailed
                  ? {
                      rows: rows.map((r) => ({
                        id: recordId(r),
                        changes: deletedChanges(r),
                      })),
                    }
                  : {}),
              },
            });
          });
          return result;
        },
      },
    },
  });
}

/** Tipo do cliente com auditoria (para quem precisar declarar). */
export type AuditedPrismaClient = ReturnType<typeof withAudit<PrismaClient>>;
