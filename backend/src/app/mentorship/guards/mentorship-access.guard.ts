import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Plan } from '@prisma/client';

import { EntitlementsService } from '../../billing/entitlements.service';

/**
 * Mentoria = PRO (inclui ADMIN) ou cargo ELIXIR_ALPHA (decisão 2026-11-24).
 * FREE comum recebe o MESMO 403 do `PlanGuard` (`PLAN_REQUIRED`), então o
 * front reaproveita o upsell de /plans. Roda depois do `JwtAuthGuard`.
 */
@Injectable()
export class MentorshipAccessGuard implements CanActivate {
  constructor(private readonly entitlements: EntitlementsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const userId = context.switchToHttp().getRequest().user?.id as
      | string
      | undefined;
    if (!userId) throw new UnauthorizedException('Not signed in');

    if ((await this.entitlements.accessFor(userId)).mentorship) return true;

    throw new ForbiddenException({
      code: 'PLAN_REQUIRED',
      requiredPlan: Plan.PRO,
      message: 'Mentorship is part of the PRO plan.',
    });
  }
}
