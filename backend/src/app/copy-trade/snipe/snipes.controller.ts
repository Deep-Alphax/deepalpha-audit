import { Body, Controller, Get, Param, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Plan } from '@prisma/client';
import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanGuard } from '../../billing/guards/plan.guard';
import { RequiresPlan } from '../../billing/decorators/requires-plan.decorator';
import { PumpLaunchesService } from './pump-launches.service';
import {
  CreateSnipeDto,
  LaunchesQueryDto,
  ResolveDevQueryDto,
  SnipeIdParamDto,
  UpdateSnipeDto,
} from './snipe.dto';
import { SnipesService } from './snipes.service';

/**
 * Dev Snipe — PRO (decisão 2026-10-22). `@RawResponse`: `null` carrega
 * significado (sem histórico, sem preço, sem W1).
 */
@ApiTags('Copy Trade · Dev Snipe')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlanGuard)
@RequiresPlan(Plan.PRO)
@RawResponse()
@Controller('api/v1/copy-trade/snipe')
export class SnipesController {
  constructor(
    private readonly snipes: SnipesService,
    private readonly launches: PumpLaunchesService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Aba Dev Snipe: modo, W1, snipes aguardando e últimos disparos' })
  overview(@Request() req) {
    return this.snipes.overview(req.user.id);
  }

  @Get('devs')
  @ApiOperation({ summary: '"Devs em alta": maior taxa de migração em 30 dias' })
  async devs() {
    return { items: (await this.launches.trending()).top };
  }

  @Get('launches')
  @ApiOperation({ summary: '"Lançamentos recentes" dos devs acompanhados (paginado)' })
  launchPage(@Request() req, @Query() q: LaunchesQueryDto) {
    return this.snipes.launchPage(req.user.id, q.page ?? 1, q.pageSize ?? 10);
  }

  @Get('resolve')
  // Pode chamar a API pública da pump.fun (backfill) — com cache, mas limitado.
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: '"Dev encontrado": histórico de lançamentos da carteira' })
  resolve(@Query() q: ResolveDevQueryDto) {
    return this.snipes.resolve(q.address);
  }

  @Post('snipes')
  @Throttle({ short: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Ativar Dev Snipe (cria a W1 se for a primeira ordem)' })
  create(@Request() req, @Body() dto: CreateSnipeDto) {
    return this.snipes.create(req.user.id, dto.dev, dto.config);
  }

  @Patch('snipes/:id')
  @Throttle({ short: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Ajustar valor, regras e execução' })
  update(@Request() req, @Param() p: SnipeIdParamDto, @Body() dto: UpdateSnipeDto) {
    return this.snipes.update(req.user.id, p.id, dto.config);
  }

  @Post('snipes/:id/pause')
  pause(@Request() req, @Param() p: SnipeIdParamDto) {
    return this.snipes.pause(req.user.id, p.id);
  }

  @Post('snipes/:id/resume')
  resume(@Request() req, @Param() p: SnipeIdParamDto) {
    return this.snipes.resume(req.user.id, p.id);
  }

  @Post('snipes/:id/end')
  end(@Request() req, @Param() p: SnipeIdParamDto) {
    return this.snipes.end(req.user.id, p.id);
  }
}
