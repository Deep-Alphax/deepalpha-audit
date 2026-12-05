import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Role } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import {
  SESSIONS_REVOKED_EVENT,
  type SessionsRevokedEvent,
} from '../auth/session-rules';

export interface AccountStatusResult {
  id: string;
  email: string;
  active: boolean;
}

/**
 * Desativa e reativa uma conta (ADMIN). Antes não havia como cortar o acesso
 * de alguém: o único caminho que gravava `isActive=false` era a exclusão feita
 * pelo próprio usuário.
 *
 * Desativar:
 *  - `isActive=false` → REST (JwtStrategy), refresh, login por senha e pelo
 *    Google e o handshake do socket recusam;
 *  - `passwordChangedAt=agora` → todo access e refresh emitido antes fica
 *    inválido para sempre, então reativar NÃO ressuscita sessão antiga (a pessoa
 *    entra de novo);
 *  - evento `SESSIONS_REVOKED_EVENT` → o gateway derruba os sockets abertos.
 *
 * A escrita em `User` entra na auditoria pela extensão do Prisma (com o diff),
 * como a troca de cargo.
 */
@Injectable()
export class AccountStatusService {
  private readonly logger = new Logger(AccountStatusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {}

  async setActive(actorId: string, userId: string, active: boolean): Promise<AccountStatusResult> {
    if (actorId === userId) {
      throw new BadRequestException("You can't change the status of your own account.");
    }
    const current = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true, email: true, role: true, isActive: true },
    });
    if (!current) throw new NotFoundException('User not found.');
    // Admin não é desativado direto: tira o cargo antes. Evita um admin
    // trancar outro fora por engano.
    if (!active && current.role === Role.ADMIN) {
      throw new BadRequestException('Remove the admin role before deactivating this account.');
    }
    if (current.isActive === active) {
      return { id: current.id, email: current.email, active };
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: active ? { isActive: true } : { isActive: false, passwordChangedAt: new Date() },
    });

    if (!active) {
      this.events.emit(SESSIONS_REVOKED_EVENT, {
        userId,
        reason: 'deactivated',
      } satisfies SessionsRevokedEvent);
    }
    this.logger.log(`Conta ${userId} ${active ? 'reativada' : 'desativada'} (por ${actorId})`);
    return { id: current.id, email: current.email, active };
  }
}
