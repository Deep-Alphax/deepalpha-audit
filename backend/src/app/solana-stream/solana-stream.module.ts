import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CommonModule } from '../../common/common.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { TrackerModule } from '../tracker/tracker.module';
import { SolanaStreamService } from './solana-stream.service';

/**
 * Stream gRPC da Solana (Yellowstone): fonte on-chain do Tracker de Solana,
 * do Copy Trade e do Dev Snipe. Ver solana-stream.service.ts.
 */
@Module({
  imports: [ConfigModule, CommonModule, PrismaModule, TrackerModule],
  providers: [SolanaStreamService],
  exports: [SolanaStreamService],
})
export class SolanaStreamModule {}
