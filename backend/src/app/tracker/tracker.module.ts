import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';
import { EntitlementsModule } from '../billing/entitlements.module';
import { FeedModule } from '../feed/feed.module';
import { DexScreenerClient } from './market/dexscreener.client';
import { TokenMetadataService } from './market/token-metadata.service';
import { TokenHoldersService } from './market/token-holders.service';
import { TrackerWalletsService } from './tracker-wallets.service';
import { TrackerIngestService } from './tracker-ingest.service';
import { TrackerMarketService } from './tracker-market.service';
import { TrackerReadService } from './tracker-read.service';
import { TrackerTokenService } from './tracker-token.service';
import { TrackerController } from './tracker.controller';
import {
  HeliusWebhookController,
  HeliusWebhookProcessor,
} from './providers/helius-webhook.controller';
import { HeliusWebhookSyncService } from './providers/helius-webhook-sync.service';
import { MoralisStreamController } from './providers/moralis-stream.controller';
import { MoralisStreamSyncService } from './providers/moralis-stream-sync.service';
import { PumpCalloutsService } from './social/pump-callouts.service';
import { FomoFeedService } from './social/fomo-feed.service';
import { SocialAdminController } from './social/social-admin.controller';
import { TrackerDiscoveryService } from './discovery/tracker-discovery.service';
import { TelegramReaderService } from './telegram/telegram-reader.service';
import { TelegramAdminController } from './telegram/telegram-admin.controller';

/**
 * Tracker (SocialFi Wallet Tracker, Figma 1311:47443) — feed global, PRO, das
 * carteiras dos KOLs do índice:
 *
 *  entrada   webhooks Helius (Solana) / Moralis Streams (EVM) → ingestSwap
 *            feed de grupos (Discord self-bot + Telegram MTProto) → onCaptured
 *            callouts da pump.fun (polling adaptativo) + FOMO (WebSocket)
 *  derivado  TrackerTrade, TrackerThread (card), TrackerToken (MC/pico/runner),
 *            TrackerCallOutcome (acerto das calls), Discovery
 *  crons     mercado/desfechos (1 min), carteiras do preset (5 min),
 *            registro dos webhooks (15 min), Discovery (30 min) — todos com
 *            lock no Redis (idempotentes em mais de uma instância)
 *
 * Env: HELIUS_API_KEY, HELIUS_WEBHOOK_SECRET, MORALIS_API_KEY,
 * MORALIS_STREAMS_SECRET, TRACKER_WEBHOOK_BASE_URL, TELEGRAM_API_ID,
 * TELEGRAM_API_HASH, TELEGRAM_SESSION, BIRDEYE_API_KEY, FOMO_API_KEY
 * (fomoapi.io) e PUMP_CALLOUTS_ENABLED (default ligado; "false" desliga). Sem elas, cada
 * integração fica inerte (log de aviso) e o resto do app sobe normalmente.
 */
@Module({
  imports: [
    PrismaModule,
    CommonModule,
    HttpModule,
    ConfigModule,
    EntitlementsModule,
    FeedModule,
  ],
  controllers: [
    TrackerController,
    HeliusWebhookController,
    MoralisStreamController,
    TelegramAdminController,
    SocialAdminController,
  ],
  providers: [
    DexScreenerClient,
    TokenMetadataService,
    TokenHoldersService,
    TrackerWalletsService,
    TrackerIngestService,
    TrackerMarketService,
    TrackerReadService,
    TrackerTokenService,
    HeliusWebhookProcessor,
    HeliusWebhookSyncService,
    MoralisStreamSyncService,
    TelegramReaderService,
    TrackerDiscoveryService,
    PumpCalloutsService,
    FomoFeedService,
  ],
  // Deep Ranking: autor da call → KOL (mesmo mapa em memória do Tracker).
  // Copy Trade: Deep Score / liquidez do token na decisão de compra.
  // Dev Snipe: MC dos tokens migrados e o preço do SOL (DexScreener).
  exports: [TrackerWalletsService, TrackerTokenService, DexScreenerClient, HeliusWebhookProcessor],
})
export class TrackerModule {}
