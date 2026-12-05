import { Controller, Get, NotFoundException, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Plan } from '@prisma/client';
import type { Response } from 'express';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanGuard } from '../billing/guards/plan.guard';
import { RequiresPlan } from '../billing/decorators/requires-plan.decorator';
import { CopyTradeService } from './copy-trade.service';
import { CopyTradeKolParamDto, CopyTradeListQueryDto } from './dto/copy-trade.dto';

/**
 * Copy Trade — só PRO (decisão 2026-10-20, igual ao Tracker de onde vêm os
 * dados). O FREE recebe 403 `PLAN_REQUIRED` e o front mostra o upsell.
 *
 * `@RawResponse`: `null` carrega significado (sem histórico, sem avatar) e o
 * interceptor de compressão o removeria.
 */
@ApiTags('Copy Trade')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlanGuard)
@RequiresPlan(Plan.PRO)
@RawResponse()
@Controller('api/v1/copy-trade')
export class CopyTradeController {
  constructor(private readonly copy: CopyTradeService) {}

  @Get('home')
  @ApiOperation({ summary: 'Seções da home: para você, em alta hoje, maior acerto, novos no ranking' })
  home() {
    return this.copy.home();
  }

  @Get('kols')
  @ApiOperation({ summary: 'KOLs com métricas de 30d, ordenados e paginados' })
  list(@Query() q: CopyTradeListQueryDto) {
    return this.copy.list(q);
  }

  @Get('kols/:kolId')
  @ApiOperation({ summary: 'Detalhe: métricas, resultado acumulado 30d e tokens' })
  detail(@Param() p: CopyTradeKolParamDto) {
    return this.copy.detail(p.kolId);
  }
}

/**
 * Avatar do KOL (preset). Público — como a foto dos favoritos do radar: a
 * imagem não é secreta e precisa carregar num `<img>` sem cabeçalho de auth.
 * A URL é versionada (`?v=updatedAt`), então o cache pode ser longo: tirar a
 * foto do JSON da listagem é o que mantém a resposta pequena.
 */
@ApiTags('Copy Trade')
@Controller('api/v1/copy-trade/avatar')
export class CopyTradeAvatarController {
  constructor(private readonly copy: CopyTradeService) {}

  @Get(':kolId')
  @ApiOperation({ summary: 'Avatar de um KOL do índice. Público.' })
  async serve(@Param() p: CopyTradeKolParamDto, @Res() res: Response): Promise<void> {
    const img = await this.copy.avatar(p.kolId);
    if (!img) throw new NotFoundException('Avatar not found');
    res.setHeader('Content-Type', img.mime);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(img.data.length));
    res.end(img.data);
  }
}
