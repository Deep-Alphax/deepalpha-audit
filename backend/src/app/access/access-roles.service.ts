import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, Role } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { CacheRedisService } from '../../common/services/cache-redis.service';
import { EntitlementsService, entitlementCacheKey } from '../billing/entitlements.service';
import { PLAN_CHANGED_EVENT, type PlanChangedEvent } from '../billing/plan-events';
import { normalizeEmails, type BulkRole } from './access-rules';

const DEFAULT_PAGE = 25;

const ROW_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  createdAt: true,
  lastLoginAt: true,
  isActive: true,
} satisfies Prisma.UserSelect;

type RowSource = Prisma.UserGetPayload<{ select: typeof ROW_SELECT }>;

export interface AdminUserRow {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  plan: 'FREE' | 'PRO';
  createdAt: string;
  lastLoginAt: string | null;
  /** `false` = desativada pelo admin (ver `AccountStatusService`). */
  active: boolean;
}

export interface BulkRoleResult {
  updated: string[];
  unchanged: string[];
  skippedAdmins: string[];
  notFound: string[];
}

/**
 * Troca de cargo — o ÚNICO caminho que grava `User.role` (admin individual, em
 * lote e o set-role legado por e-mail). Toda troca passa por `afterRoleChange`:
 * o cache do acesso guarda o cargo, então sem isso a conta ficaria até 30 s com
 * o acesso antigo, e o socket aberto seguiria na sala de feed antiga.
 */
@Injectable()
export class AccessRolesService {
  private readonly logger = new Logger(AccessRolesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheRedisService,
    private readonly events: EventEmitter2,
    private readonly entitlements: EntitlementsService,
  ) {}

  /**
   * Página de usuários, mais recentes primeiro (keyset por id via cursor do
   * Prisma). A busca é `contains` sem caixa — varredura, aceitável numa tela de
   * admin; se a base crescer muito, entra índice trigram em e-mail.
   */
  async list(q: {
    search?: string;
    role?: Role;
    cursor?: string;
    limit?: number;
  }): Promise<{ items: AdminUserRow[]; nextCursor: string | null }> {
    const take = q.limit ?? DEFAULT_PAGE;
    const search = q.search?.trim();
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(q.role ? { role: q.role } : {}),
      ...(search
        ? {
            OR: [
              { email: { contains: search, mode: 'insensitive' } },
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.getReadClient().user.findMany({
      where,
      select: ROW_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });

    const page = rows.slice(0, take);
    return {
      items: await this.toRows(page),
      nextCursor: rows.length > take ? page[page.length - 1].id : null,
    };
  }

  /** Troca o cargo de UM usuário. Ninguém muda o próprio (evita se trancar fora do admin). */
  async setRole(actorId: string, userId: string, role: Role): Promise<AdminUserRow> {
    if (actorId === userId) {
      throw new BadRequestException("You can't change your own role.");
    }
    const current = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { role: true },
    });
    if (!current) throw new NotFoundException('User not found.');

    const row = await this.prisma.user.update({
      where: { id: userId },
      data: { role },
      select: ROW_SELECT,
    });
    if (current.role !== role) {
      await this.afterRoleChange([userId]);
      this.logger.log(`Cargo de ${userId}: ${current.role} → ${role} (por ${actorId})`);
    }
    return (await this.toRows([row]))[0];
  }

  /** Set-role legado (por e-mail), mantido para o `POST /users/set-role`. */
  async setRoleByEmail(actorId: string, email: string, role: Role) {
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' }, deletedAt: null },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const row = await this.setRole(actorId, user.id, role);
    return { id: row.id, email: row.email, role: row.role };
  }

  /**
   * Aplica USER ou ELIXIR_ALPHA a uma lista de e-mails. ADMIN nunca é tocado
   * (nem rebaixado, nem promovido) em lote. Duas queries: a busca (por
   * `lower(email)`, que é como o cadastro grava) e um `updateMany` só nos que
   * mudam — com `role: { not: ADMIN }` no WHERE para uma promoção a ADMIN
   * entre a leitura e a escrita não ser desfeita.
   */
  async bulkSetRole(rawEmails: readonly string[], role: BulkRole): Promise<BulkRoleResult> {
    const emails = normalizeEmails(rawEmails);
    const found = await this.prisma.$queryRaw<{ id: string; email: string; role: Role }[]>`
      SELECT "id", lower("email") AS "email", "role"
      FROM "User"
      WHERE lower("email") = ANY(${emails}::text[]) AND "deletedAt" IS NULL
    `;
    const byEmail = new Map(found.map((u) => [u.email, u]));

    const result: BulkRoleResult = { updated: [], unchanged: [], skippedAdmins: [], notFound: [] };
    const toUpdate: string[] = [];
    for (const email of emails) {
      const user = byEmail.get(email);
      if (!user) result.notFound.push(email);
      else if (user.role === Role.ADMIN) result.skippedAdmins.push(email);
      else if (user.role === role) result.unchanged.push(email);
      else {
        result.updated.push(email);
        toUpdate.push(user.id);
      }
    }

    if (toUpdate.length > 0) {
      await this.prisma.user.updateMany({
        where: { id: { in: toUpdate }, role: { not: Role.ADMIN } },
        data: { role },
      });
      await this.afterRoleChange(toUpdate);
      this.logger.log(`Cargo ${role} aplicado em lote a ${toUpdate.length} conta(s)`);
    }
    return result;
  }

  /**
   * Apaga o acesso em cache ANTES de avisar: o gateway relê o acesso no
   * listener do evento, e a ordem entre listeners não é garantida.
   */
  async afterRoleChange(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.cache.del(userIds.map(entitlementCacheKey));
    for (const userId of userIds) {
      this.events.emit(PLAN_CHANGED_EVENT, { userId } satisfies PlanChangedEvent);
    }
  }

  private async toRows(users: RowSource[]): Promise<AdminUserRow[]> {
    const accesses = await this.entitlements.accessesFor(users.map((u) => u.id));
    return users.map((u) => ({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      role: u.role,
      plan: accesses.get(u.id)?.plan ?? 'FREE',
      createdAt: u.createdAt.toISOString(),
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      active: u.isActive,
    }));
  }
}
