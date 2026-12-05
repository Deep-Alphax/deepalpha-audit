import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RankingStandingsQueryDto } from './dto/ranking.dto';
import { RankingService } from './ranking.service';
import { AllowRestricted } from '../auth/decorators/allow-restricted.decorator';

/**
 * Deep Ranking — leitura para qualquer usuário logado (FREE incluso): mostra
 * nome, handle, pontos e acerto dos KOLs, nunca carteiras (essas seguem PRO).
 *
 * `@RawResponse`: `null` carrega significado (sem variação, sem prêmio) e o
 * interceptor de compressão o removeria.
 */
@ApiTags('Ranking')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RawResponse()
// Liberado para a conta restrita (Elixir Alpha): leitura do Deep Ranking (só banco).
@AllowRestricted()
@Controller('api/v1/ranking')
export class RankingController {
  constructor(private readonly ranking: RankingService) {}

  @Get()
  @ApiOperation({ summary: 'Temporada exibida + pódio (top 3)' })
  overview() {
    return this.ranking.overview();
  }

  @Get('standings')
  @ApiOperation({ summary: 'Classificação paginada, com busca por @usuário' })
  standings(@Query() q: RankingStandingsQueryDto) {
    return this.ranking.standings(q);
  }
}
