import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';
import { AccessInvitesService } from './access-invites.service';
import { AccessRolesService } from './access-roles.service';
import { AccountStatusService } from './account-status.service';
import {
  AccessInvitesAdminController,
  AccessInvitesController,
  AccessUsersAdminController,
} from './access.controller';

/**
 * Cargos e convites (Elixir Alpha, 2026-11-24). A RESTRIÇÃO em si mora no
 * `JwtAuthGuard` + `accessOf`; aqui fica só quem grava o cargo.
 * `AccessRolesService` é exportado para o `POST /users/set-role` legado.
 */
@Module({
  imports: [PrismaModule, CommonModule],
  controllers: [
    AccessInvitesController,
    AccessInvitesAdminController,
    AccessUsersAdminController,
  ],
  providers: [AccessRolesService, AccessInvitesService, AccountStatusService],
  exports: [AccessRolesService],
})
export class AccessModule {}
