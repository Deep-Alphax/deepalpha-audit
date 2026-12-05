import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { AdminGuard } from '../../auth/guards/admin.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CreateCouponDto, RedeemCouponDto, UpdateCouponDto } from './coupons.dto';
import { CouponsService } from './coupons.service';
import { AllowRestricted } from '../../auth/decorators/allow-restricted.decorator';

type AuthedRequest = Request & { user: { id: string } };

/**
 * Resgate do cupom pelo usuário logado.
 *
 * Throttle apertado: o código é compartilhável (não é segredo), mas sem limite
 * a rota vira um oráculo para varrer códigos de campanhas ainda não divulgadas.
 */
@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
// Liberado para a conta restrita (Elixir Alpha): resgatar cupom de PRO.
@AllowRestricted()
@Controller('api/v1/billing/coupons')
export class CouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Post('redeem')
  @HttpCode(200)
  @Throttle({ short: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Resgata um cupom de PRO grátis' })
  @ApiResponse({ status: 404, description: 'Código inexistente ou desativado' })
  @ApiResponse({ status: 409, description: 'Conta não elegível' })
  @ApiResponse({ status: 410, description: 'Cupom vencido ou esgotado' })
  redeem(@Req() req: AuthedRequest, @Body() dto: RedeemCouponDto) {
    return this.coupons.redeem(req.user.id, dto.code);
  }
}

/**
 * Gestão de cupons — SÓ ADMIN. Cada cupom dá PRO de graça, então nenhuma destas
 * rotas pode ficar atrás só do login. As escritas entram na auditoria pela
 * extensão do Prisma (o modelo não está em `UNAUDITED_MODELS`).
 */
@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/billing/coupons/admin')
export class CouponsAdminController {
  constructor(private readonly coupons: CouponsService) {}

  @Get()
  @ApiOperation({ summary: 'Cupons, mais recentes primeiro' })
  list() {
    return this.coupons.list();
  }

  @Post()
  @ApiOperation({ summary: 'Cria um cupom' })
  @ApiResponse({ status: 409, description: 'Código já existe' })
  create(@Req() req: AuthedRequest, @Body() dto: CreateCouponDto) {
    return this.coupons.create(dto, req.user.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Ativa/desativa, muda teto, validade ou nota' })
  @ApiResponse({ status: 404, description: 'Cupom não encontrado' })
  update(@Param('id') id: string, @Body() dto: UpdateCouponDto) {
    return this.coupons.update(id, dto);
  }

  @Get(':id/redemptions')
  @ApiOperation({ summary: 'Quem resgatou este cupom' })
  @ApiResponse({ status: 404, description: 'Cupom não encontrado' })
  redemptions(@Param('id') id: string) {
    return this.coupons.redemptions(id);
  }
}
