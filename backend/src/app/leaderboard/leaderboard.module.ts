import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CommonModule } from '../../common/common.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { EntitlementsModule } from '../billing/entitlements.module';
import { LeaderboardCollectorService } from './collector/leaderboard-collector.service';
import { LeaderboardAdminController } from './leaderboard-admin.controller';
import { LeaderboardController } from './leaderboard.controller';
import { LeaderboardIngestController } from './leaderboard-ingest.controller';
import { LeaderboardIngestGuard } from './leaderboard-ingest.guard';
import { LeaderboardService } from './leaderboard.service';

/**
 * Leaderboard: foto diária do radar, servida da memória. A foto vem do coletor
 * que roda aqui mesmo (`collector/`, cron diário) ou da rota de ingestão.
 * Lê o `KolPreset` só para casar pessoas e mostrar o nível oficial — não
 * depende do módulo do índice nem do Tracker, e não escreve em nenhum dos dois.
 */
@Module({
  imports: [PrismaModule, EntitlementsModule, CommonModule, ConfigModule],
  controllers: [
    LeaderboardController,
    LeaderboardIngestController,
    LeaderboardAdminController,
  ],
  providers: [LeaderboardService, LeaderboardIngestGuard, LeaderboardCollectorService],
})
export class LeaderboardModule {}
