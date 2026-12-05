import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';
import { EntitlementsModule } from '../billing/entitlements.module';
import { TrackerModule } from '../tracker/tracker.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { SolanaStreamModule } from '../solana-stream/solana-stream.module';
import { EmailService } from '../../common/services/email.service';
import { CopyTradeAvatarController, CopyTradeController } from './copy-trade.controller';
import { CopyTradeService } from './copy-trade.service';
import { CopiesController, W1Controller } from './copies.controller';
import { CopiesService } from './copies.service';
import { CopyWalletsService } from './copy-wallets.service';
import { W1Service } from './custody/w1.service';
import { WithdrawalsService } from './custody/withdrawals.service';
import { CopyEngineService } from './engine/copy-engine.service';
import { CopyPriceService } from './engine/copy-price.service';
import { PumpLaunchesService } from './snipe/pump-launches.service';
import { SnipeEngineService } from './snipe/snipe-engine.service';
import { SnipeWatchService } from './snipe/snipe-watch.service';
import { SnipesController } from './snipe/snipes.controller';
import { SnipesService } from './snipe/snipes.service';

/**
 * Copy Trade (Figma 1578:26210 e estados): vitrine dos KOLs do índice com o
 * histórico de 30d medido sobre os swaps do Tracker, os copies do usuário,
 * a W1 custodial e o motor de decisão (decisão 2026-10-20). Dev Snipe
 * (2026-10-22): lançamentos da pump.fun (stream gRPC desde 30/11), snipes e vigia das regras.
 *
 * Este módulo roda na API e NUNCA assina: cria a W1 (kms:GenerateDataKey),
 * decide e enfileira. Quem assina é o processo separado `src/signer.ts`.
 */
@Module({
  // Analytics: provider de swaps para o histórico da carteira avulsa (Wallet Copy).
  imports: [PrismaModule, CommonModule, ConfigModule, EntitlementsModule, TrackerModule, AnalyticsModule, SolanaStreamModule],
  controllers: [CopyTradeController, CopyTradeAvatarController, CopiesController, W1Controller, SnipesController],
  providers: [
    PumpLaunchesService,
    SnipesService,
    SnipeEngineService,
    SnipeWatchService,
    CopyTradeService,
    CopiesService,
    CopyWalletsService,
    W1Service,
    WithdrawalsService,
    CopyEngineService,
    CopyPriceService,
    EmailService,
  ],
})
export class CopyTradeModule {}
