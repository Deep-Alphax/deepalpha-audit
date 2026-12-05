import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { LeaderboardIngestGuard } from './leaderboard-ingest.guard';
import { LeaderboardService } from './leaderboard.service';

/**
 * Ingestão da foto diária (coletor no servidor do Murilo → API).
 *
 * SEM JWT de propósito: quem autentica é o header `X-Leaderboard-Key`
 * (`LeaderboardIngestGuard`). Controller separado do de leitura para o
 * `JwtAuthGuard` de classe não valer aqui.
 *
 * `@Body() body: unknown`: o ValidationPipe global não valida JSON livre; o
 * saneamento campo a campo é do `sanitizeLeaderboardSnapshot`.
 */
@ApiTags('Leaderboard')
@UseGuards(LeaderboardIngestGuard)
@RawResponse()
@Controller('api/v1/leaderboard')
export class LeaderboardIngestController {
  constructor(private readonly leaderboard: LeaderboardService) {}

  @Post('ingest')
  @HttpCode(200)
  @ApiHeader({ name: 'X-Leaderboard-Key', required: true })
  @ApiOperation({
    summary: 'Recebe a foto do dia (reenviar o mesmo dia UTC substitui)',
  })
  ingest(@Body() body: unknown) {
    return this.leaderboard.ingest(body);
  }
}
