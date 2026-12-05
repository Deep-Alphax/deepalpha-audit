import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Plan } from '@prisma/client';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanGuard } from '../billing/guards/plan.guard';
import { RequiresPlan } from '../billing/decorators/requires-plan.decorator';
import { TrackerReadService } from './tracker-read.service';
import { TrackerTokenService } from './tracker-token.service';
import {
  TrackerFeedQueryDto,
  TrackerFollowDto,
  TrackerSourcesQueryDto,
  TrackerTokenParamsDto,
} from './dto/tracker.dto';

/**
 * Tracker (SocialFi Wallet Tracker) — só PRO (decisão 2026-10-01). O FREE
 * recebe 403 `PLAN_REQUIRED` e o front mostra a tela borrada com o upsell.
 *
 * `@RawResponse`: o interceptor de compressão tira `null` e trunca arrays >100,
 * e aqui `null` carrega significado (sem call, sem MC, PnL desconhecido).
 */
@ApiTags('Tracker')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlanGuard)
@RequiresPlan(Plan.PRO)
@RawResponse()
@Controller('api/v1/tracker')
export class TrackerController {
  constructor(
    private readonly read: TrackerReadService,
    private readonly tokens: TrackerTokenService,
  ) {}

  @Get('feed')
  @ApiOperation({ summary: 'Cards do feed (KOL × token), paginados por cursor' })
  feed(@Query() q: TrackerFeedQueryDto) {
    return this.read.feed(q);
  }

  @Get('confluence')
  @ApiOperation({ summary: 'Tokens comprados por ≥3 KOLs na última hora, com score 0–10' })
  confluence() {
    return this.read.confluence();
  }

  @Get('multi-buys')
  @ApiOperation({ summary: 'Tokens com 2+ KOLs comprando nas últimas 6h' })
  multiBuys() {
    return this.read.multiBuys();
  }

  @Get('net-flows')
  @ApiOperation({ summary: 'Compras − vendas (USD) por token nas últimas 24h' })
  netFlows() {
    return this.read.netFlows();
  }

  @Get('sources')
  @ApiOperation({ summary: 'Ranking dos grupos de call por % de acerto (7D/15D)' })
  sources(@Query() q: TrackerSourcesQueryDto) {
    return this.read.topSources(q.period ?? '7d');
  }

  @Get('discovery')
  @ApiOperation({ summary: 'Carteiras fora do índice que pegaram runners cedo' })
  discovery(@Request() req) {
    return this.read.discovery(req.user.id);
  }

  @Post('follows')
  @ApiOperation({ summary: 'Segue (favorita) uma carteira do Discovery' })
  follow(@Request() req, @Body() dto: TrackerFollowDto) {
    return this.read.follow(req.user.id, dto.chain, dto.address);
  }

  @Delete('follows')
  @ApiOperation({ summary: 'Deixa de seguir uma carteira do Discovery' })
  unfollow(@Request() req, @Body() dto: TrackerFollowDto) {
    return this.read.unfollow(req.user.id, dto.chain, dto.address);
  }

  @Get('token/:chain/:mint')
  @ApiOperation({ summary: 'Drawer do token: mercado, sinais, gráfico 1h, holders, carteiras e calls' })
  token(@Param() p: TrackerTokenParamsDto) {
    return this.tokens.detail(p.chain, p.mint);
  }

  @Get('filters')
  @ApiOperation({ summary: 'Opções dos filtros (KOLs observados)' })
  filters() {
    return this.read.filterOptions();
  }
}
