import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { AdminGuard } from '../auth/guards/admin.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { LeaderboardCollectorService } from './collector/leaderboard-collector.service';
import { LeaderboardService } from './leaderboard.service';

/**
 * Leaderboard — SÓ ADMIN. Lista os KOLs do índice em que o radar sugere outro
 * nível (só informa: o nível do `KolPreset` muda pela tela de admin do índice)
 * e acompanha/dispara o coletor diário que roda dentro da API.
 */
@ApiTags('Leaderboard')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@RawResponse()
@Controller('api/v1/leaderboard/admin')
export class LeaderboardAdminController {
  constructor(
    private readonly leaderboard: LeaderboardService,
    private readonly collector: LeaderboardCollectorService,
  ) {}

  @Get('suggestions')
  @ApiOperation({
    summary: 'KOLs cujo nível do radar difere do nível do índice',
  })
  suggestions() {
    return this.leaderboard.suggestions();
  }

  @Get('collector')
  @ApiOperation({ summary: 'Estado do coletor diário (última execução)' })
  collectorStatus() {
    return this.collector.status();
  }

  @Post('collector/run')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Dispara o coletor agora, em segundo plano (~25 min)',
  })
  runCollector() {
    return { started: this.collector.trigger() };
  }
}
