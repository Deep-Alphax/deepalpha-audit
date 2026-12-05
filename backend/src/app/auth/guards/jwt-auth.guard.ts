import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { Role } from '@prisma/client';

import { EntitlementsService } from '../../billing/entitlements.service';
import { ALLOW_RESTRICTED } from '../decorators/allow-restricted.decorator';

/**
 * Autentica pelo JWT e, em seguida, aplica a restrição do cargo Elixir Alpha.
 *
 * A restrição mora AQUI porque este guard é o ponto por onde passa toda rota
 * autenticada: um guard global rodaria antes do `request.user` existir, e um
 * guard à parte dependeria de alguém lembrar de pô-lo em cada controller novo.
 *
 * Custo: só a conta ELIXIR_ALPHA paga a consulta de acesso (linha em cache no
 * Redis, ver `EntitlementsService`); o `role` já vem fresco do banco na
 * `JwtStrategy`, então os demais usuários não ganham round-trip nenhum.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlements: EntitlementsService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const authenticated = (await super.canActivate(context)) as boolean;
    if (!authenticated) return false;

    const user = context.switchToHttp().getRequest().user as
      | { id: string; role?: Role }
      | undefined;
    if (!user || user.role !== Role.ELIXIR_ALPHA) return true;

    const allowed = this.reflector.getAllAndOverride<boolean | undefined>(
      ALLOW_RESTRICTED,
      [context.getHandler(), context.getClass()],
    );
    if (allowed) return true;

    // Elixir Alpha com PRO ativo usa tudo — só o FREE é restrito.
    if (!(await this.entitlements.accessFor(user.id)).restricted) return true;

    throw new ForbiddenException({
      code: 'ACCESS_RESTRICTED',
      message: "This feature isn't included in your access.",
    });
  }
}
