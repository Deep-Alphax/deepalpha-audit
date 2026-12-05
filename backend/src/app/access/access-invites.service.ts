import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AccessInvite, Prisma, Role } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { AccessRolesService } from './access-roles.service';
import {
  INVITE_MESSAGES,
  generateInviteCode,
  inviteBlockReason,
  normalizeInviteCode,
} from './access-rules';
import type { CreateInviteDto, UpdateInviteDto } from './access.dto';

const ADMIN_LIST_LIMIT = 500;
const CODE_ATTEMPTS = 3;

export interface InviteRedemptionResult {
  role: Role;
  changed: boolean;
}

function blockError(reason: 'INVALID' | 'EXPIRED' | 'EXHAUSTED'): HttpException {
  if (reason === 'INVALID') return new NotFoundException(INVITE_MESSAGES.INVALID);
  return new GoneException(INVITE_MESSAGES[reason]);
}

/** Sinal interno para desfazer a transação quando o cargo mudou no meio. */
class RoleChangedMidway extends Error {}

/**
 * Convites que dão o cargo ELIXIR_ALPHA. O link é público (é para circular na
 * comunidade parceira), então o que protege é: teto de usos e validade no
 * próprio convite, throttle no resgate, e o fato de que o cargo só RESTRINGE —
 * o pior que um convite vazado faz é dar Mentoria a quem não devia.
 */
@Injectable()
export class AccessInvitesService {
  private readonly logger = new Logger(AccessInvitesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly roles: AccessRolesService,
  ) {}

  // ─── Usuário ──────────────────────────────────────────────────────────────

  /**
   * Aceita o convite. ADMIN não aceita (seria rebaixado); quem já é
   * ELIXIR_ALPHA recebe `changed: false` e o uso não conta. USER → ELIXIR_ALPHA
   * numa transação: o contador sobe com teto/validade no WHERE (corrida no
   * último uso não estoura) e o cargo só muda se ainda for USER.
   */
  async redeem(userId: string, rawCode: string): Promise<InviteRedemptionResult> {
    const code = normalizeInviteCode(rawCode);
    if (!code) throw new NotFoundException(INVITE_MESSAGES.INVALID);

    const invite = await this.prisma.accessInvite.findUnique({ where: { code } });
    const block = inviteBlockReason(invite, new Date());
    if (block || !invite) throw blockError(block ?? 'INVALID');

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (!user) throw new NotFoundException('User not found.');
    if (user.role === Role.ADMIN) throw new ConflictException(INVITE_MESSAGES.ADMIN);
    if (user.role === Role.ELIXIR_ALPHA) return { role: user.role, changed: false };

    try {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.$executeRaw`
          UPDATE "AccessInvite"
          SET "usedCount" = "usedCount" + 1, "updatedAt" = now()
          WHERE "id" = ${invite.id}
            AND "active" = true
            AND "role" = 'ELIXIR_ALPHA'::"Role"
            AND ("expiresAt" IS NULL OR "expiresAt" > now())
            AND ("maxUses" IS NULL OR "usedCount" < "maxUses")
        `;
        if (claimed === 0) {
          // Mudou entre a leitura e agora (último uso, desativado, venceu).
          const fresh = await tx.accessInvite.findUnique({ where: { id: invite.id } });
          throw blockError(inviteBlockReason(fresh, new Date()) ?? 'EXHAUSTED');
        }
        const changed = await tx.user.updateMany({
          where: { id: userId, role: Role.USER },
          data: { role: Role.ELIXIR_ALPHA },
        });
        if (changed.count === 0) throw new RoleChangedMidway();
      });
    } catch (err) {
      if (err instanceof RoleChangedMidway) {
        // Outro caminho trocou o cargo no meio (admin, outro clique): a
        // transação desfez o uso. Responde conforme o cargo de agora.
        const again = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { role: true },
        });
        if (again?.role === Role.ELIXIR_ALPHA) return { role: again.role, changed: false };
        throw new ConflictException(INVITE_MESSAGES.ADMIN);
      }
      throw err;
    }

    await this.roles.afterRoleChange([userId]);
    this.logger.log(`Convite ${code} aceito por ${userId}: USER → ELIXIR_ALPHA`);
    return { role: Role.ELIXIR_ALPHA, changed: true };
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  async list() {
    const rows = await this.prisma.accessInvite.findMany({
      orderBy: { createdAt: 'desc' },
      take: ADMIN_LIST_LIMIT,
    });
    return rows.map(toAdminInvite);
  }

  async create(dto: CreateInviteDto, adminId: string) {
    const expiresAt = futureDateOrNull(dto.expiresAt);
    // Código gerado colide com chance desprezível; ainda assim tenta de novo.
    // Código escolhido pelo admin que já existe é 409 na hora.
    for (let attempt = 1; ; attempt++) {
      const code = dto.code ?? generateInviteCode();
      try {
        const row = await this.prisma.accessInvite.create({
          data: {
            code,
            role: Role.ELIXIR_ALPHA,
            maxUses: dto.maxUses ?? null,
            expiresAt,
            note: cleanNote(dto.note),
            createdById: adminId,
          },
        });
        return toAdminInvite(row);
      } catch (err) {
        const duplicate =
          err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
        if (duplicate && !dto.code && attempt < CODE_ATTEMPTS) continue;
        if (duplicate) throw new ConflictException('An invite with this code already exists.');
        throw err;
      }
    }
  }

  async update(id: string, dto: UpdateInviteDto) {
    const data: Prisma.AccessInviteUpdateManyMutationInput = {};
    if (dto.active !== undefined) data.active = dto.active;
    if (dto.expiresAt !== undefined) data.expiresAt = futureDateOrNull(dto.expiresAt);
    if (dto.note !== undefined) data.note = cleanNote(dto.note);

    if (dto.maxUses !== undefined && dto.maxUses !== null) {
      // Condicional no WHERE: um uso entre ler e gravar não deixa o teto
      // ficar abaixo do que já foi usado.
      const res = await this.prisma.accessInvite.updateMany({
        where: { id, usedCount: { lte: dto.maxUses } },
        data: { ...data, maxUses: dto.maxUses },
      });
      if (res.count === 0) {
        const exists = await this.prisma.accessInvite.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!exists) throw new NotFoundException('Invite not found.');
        throw new BadRequestException('Max uses cannot be lower than the number already used.');
      }
      return toAdminInvite(await this.prisma.accessInvite.findUniqueOrThrow({ where: { id } }));
    }
    if (dto.maxUses === null) data.maxUses = null;

    try {
      return toAdminInvite(await this.prisma.accessInvite.update({ where: { id }, data }));
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        throw new NotFoundException('Invite not found.');
      }
      throw err;
    }
  }
}

function futureDateOrNull(iso: string | null | undefined): Date | null {
  if (iso == null) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date <= new Date()) {
    throw new BadRequestException('Expiry date must be in the future.');
  }
  return date;
}

function cleanNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim();
  return trimmed ? trimmed : null;
}

function toAdminInvite(i: AccessInvite) {
  return {
    id: i.id,
    code: i.code,
    role: i.role,
    maxUses: i.maxUses,
    usedCount: i.usedCount,
    expiresAt: i.expiresAt?.toISOString() ?? null,
    active: i.active,
    note: i.note,
    createdAt: i.createdAt.toISOString(),
  };
}
