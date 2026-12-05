import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AccessInvitesService } from './access-invites.service';
import { AccessRolesService } from './access-roles.service';
import { AccountStatusService } from './account-status.service';
import {
  BulkRoleDto,
  CreateInviteDto,
  ListUsersQueryDto,
  RedeemInviteDto,
  SetUserActiveDto,
  SetUserRoleDto,
  UpdateInviteDto,
} from './access.dto';

type AuthedRequest = Request & { user: { id: string } };

/*
 * Cargo Elixir Alpha (decisão 2026-11-24). Contrato em
 * `frontend/src/lib/api/access.ts`. As escritas em `User` e `AccessInvite`
 * entram na auditoria pela extensão do Prisma (exceto o contador do convite,
 * que sobe por SQL cru — a troca de cargo que vem junto é auditada).
 */

/**
 * Aceitar convite. Throttle apertado como o do cupom: o código circula, mas sem
 * limite a rota vira um oráculo para varrer convites ainda não divulgados.
 */
@ApiTags('Access')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
// Liberado para a conta restrita: quem já é Elixir Alpha pode abrir o link de novo.
@AllowRestricted()
@Controller('api/v1/access/invites')
export class AccessInvitesController {
  constructor(private readonly invites: AccessInvitesService) {}

  @Post('redeem')
  @HttpCode(200)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Aceita um convite Elixir Alpha' })
  @ApiResponse({ status: 404, description: 'Código inexistente ou desativado' })
  @ApiResponse({ status: 409, description: 'Conta ADMIN' })
  @ApiResponse({ status: 410, description: 'Convite vencido ou esgotado' })
  redeem(@Req() req: AuthedRequest, @Body() dto: RedeemInviteDto) {
    return this.invites.redeem(req.user.id, dto.code);
  }
}

/** Gestão de convites — SÓ ADMIN. */
@ApiTags('Access')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/access/invites/admin')
export class AccessInvitesAdminController {
  constructor(private readonly invites: AccessInvitesService) {}

  @Get()
  @ApiOperation({ summary: 'Convites, mais recentes primeiro' })
  list() {
    return this.invites.list();
  }

  @Post()
  @ApiOperation({ summary: 'Cria um convite (código gerado se omitido)' })
  @ApiResponse({ status: 409, description: 'Código já existe' })
  create(@Req() req: AuthedRequest, @Body() dto: CreateInviteDto) {
    return this.invites.create(dto, req.user.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Ativa/desativa, muda teto, validade ou nota' })
  @ApiResponse({ status: 404, description: 'Convite não encontrado' })
  update(@Param('id') id: string, @Body() dto: UpdateInviteDto) {
    return this.invites.update(id, dto);
  }
}

/** Usuários e cargos — SÓ ADMIN. */
@ApiTags('Access')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/users/admin')
export class AccessUsersAdminController {
  constructor(
    private readonly roles: AccessRolesService,
    private readonly status: AccountStatusService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Usuários (busca, filtro por cargo, paginação por cursor)' })
  list(@Query() q: ListUsersQueryDto) {
    return this.roles.list(q);
  }

  @Patch(':id/role')
  @ApiOperation({ summary: 'Troca o cargo de um usuário' })
  @ApiResponse({ status: 400, description: 'Tentou mudar o próprio cargo' })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado' })
  setRole(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: SetUserRoleDto) {
    return this.roles.setRole(req.user.id, id, dto.role);
  }

  @Patch(':id/active')
  @ApiOperation({
    summary:
      'Desativa ou reativa uma conta. Desativar derruba as sessões (access, ' +
      'refresh e socket); reativar exige login de novo.',
  })
  @ApiResponse({ status: 400, description: 'A própria conta, ou conta ADMIN' })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado' })
  setActive(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: SetUserActiveDto) {
    return this.status.setActive(req.user.id, id, dto.active);
  }

  @Post('bulk-role')
  @HttpCode(200)
  @ApiOperation({ summary: 'Aplica USER ou ELIXIR_ALPHA a uma lista de e-mails' })
  bulkRole(@Body() dto: BulkRoleDto) {
    return this.roles.bulkSetRole(dto.emails, dto.role);
  }
}
