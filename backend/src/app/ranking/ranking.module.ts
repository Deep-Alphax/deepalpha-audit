import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';
import { TrackerModule } from '../tracker/tracker.module';
import { RankingController } from './ranking.controller';
import { RankingAdminController } from './ranking-admin.controller';
import { RankingService } from './ranking.service';
import { RankingAdminService } from './ranking-admin.service';

/**
 * Deep Ranking: temporadas (admin) e classificação dos KOLs do índice pelas
 * calls (`TrackerCallOutcome`). Depende do Tracker só pelo mapa autor → KOL.
 */
@Module({
  imports: [PrismaModule, CommonModule, TrackerModule],
  controllers: [RankingController, RankingAdminController],
  providers: [RankingService, RankingAdminService],
})
export class RankingModule {}
