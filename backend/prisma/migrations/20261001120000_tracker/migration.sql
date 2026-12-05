-- Tracker (SocialFi Wallet Tracker, Figma 1311:47443). Colunas novas em
-- tabelas grandes usam DEFAULT constante (sem rewrite no PG 11+). O índice de
-- MessageCall fica na migration seguinte (CONCURRENTLY).

-- CreateEnum
CREATE TYPE "FeedPlatform" AS ENUM ('DISCORD', 'TELEGRAM');

-- AlterTable
ALTER TABLE "CapturedMessage" ADD COLUMN     "platform" "FeedPlatform" NOT NULL DEFAULT 'DISCORD';

-- AlterTable
ALTER TABLE "MessageCall" ADD COLUMN     "authorKey" TEXT,
ADD COLUMN     "platform" "FeedPlatform" NOT NULL DEFAULT 'DISCORD';

-- AlterTable
ALTER TABLE "KolPreset" ADD COLUMN     "discordHandle" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "telegramHandle" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "TrackerWallet" (
    "chainType" "ChainType" NOT NULL,
    "address" TEXT NOT NULL,
    "kolId" TEXT NOT NULL,
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackerWallet_pkey" PRIMARY KEY ("chainType","address")
);

-- CreateTable
CREATE TABLE "TrackerToken" (
    "chain" "Chain" NOT NULL,
    "mint" TEXT NOT NULL,
    "symbol" TEXT,
    "name" TEXT,
    "imageUrl" TEXT,
    "priceUsd" DECIMAL(38,18),
    "mcUsd" DECIMAL(38,2),
    "liquidityUsd" DECIMAL(38,2),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstMcUsd" DECIMAL(38,2),
    "peakMcUsd" DECIMAL(38,2),
    "peakAt" TIMESTAMP(3),
    "runnerAt" TIMESTAMP(3),
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "marketAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackerToken_pkey" PRIMARY KEY ("chain","mint")
);

-- CreateTable
CREATE TABLE "TrackerTrade" (
    "id" TEXT NOT NULL,
    "kolId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "wallet" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "blockTime" TIMESTAMP(3) NOT NULL,
    "side" "TradeSide" NOT NULL,
    "mint" TEXT NOT NULL,
    "tokenAmount" DECIMAL(38,18) NOT NULL,
    "quoteSymbol" TEXT NOT NULL,
    "quoteAmount" DECIMAL(38,18) NOT NULL,
    "usdValue" DECIMAL(38,2) NOT NULL,
    "priceUsd" DECIMAL(38,18),
    "mcUsd" DECIMAL(38,2),
    "balancePct" DECIMAL(7,2),
    "medianMultiple" DECIMAL(12,2),
    "largest30d" BOOLEAN NOT NULL DEFAULT false,
    "isStrike" BOOLEAN NOT NULL DEFAULT false,
    "peakMcUsd" DECIMAL(38,2),
    "hit" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackerTrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackerThread" (
    "id" TEXT NOT NULL,
    "kolId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "mint" TEXT NOT NULL,
    "firstAt" TIMESTAMP(3) NOT NULL,
    "lastActivityAt" TIMESTAMP(3) NOT NULL,
    "callMessageId" TEXT,
    "callAt" TIMESTAMP(3),
    "callPlatform" "FeedPlatform",
    "callGroup" TEXT,
    "hasBuy" BOOLEAN NOT NULL DEFAULT false,
    "hasSell" BOOLEAN NOT NULL DEFAULT false,
    "isStrike" BOOLEAN NOT NULL DEFAULT false,
    "maxUsd" DECIMAL(38,2) NOT NULL DEFAULT 0,

    CONSTRAINT "TrackerThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackerCallOutcome" (
    "callId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "mint" TEXT NOT NULL,
    "platform" "FeedPlatform" NOT NULL,
    "groupName" TEXT NOT NULL,
    "calledAt" TIMESTAMP(3) NOT NULL,
    "mcAtCall" DECIMAL(38,2),
    "peakMcUsd" DECIMAL(38,2),
    "multiple" DECIMAL(12,2),
    "hit" BOOLEAN,

    CONSTRAINT "TrackerCallOutcome_pkey" PRIMARY KEY ("callId")
);

-- CreateTable
CREATE TABLE "TrackerRunnerBuyer" (
    "chain" "Chain" NOT NULL,
    "mint" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "firstBuyAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackerRunnerBuyer_pkey" PRIMARY KEY ("chain","mint","address")
);

-- CreateTable
CREATE TABLE "TrackerDiscoveredWallet" (
    "chain" "Chain" NOT NULL,
    "address" TEXT NOT NULL,
    "runnersCaught" INTEGER NOT NULL,
    "runnersTotal" INTEGER NOT NULL,
    "pattern" BOOLEAN[],
    "recentTokens" JSONB NOT NULL DEFAULT '[]',
    "pnl30dUsd" DECIMAL(38,2),
    "score" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackerDiscoveredWallet_pkey" PRIMARY KEY ("chain","address")
);

-- CreateTable
CREATE TABLE "TrackerFollow" (
    "userId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "address" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackerFollow_pkey" PRIMARY KEY ("userId","chain","address")
);

-- CreateTable
CREATE TABLE "TrackerProviderState" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackerProviderState_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "TrackerWallet_kolId_idx" ON "TrackerWallet"("kolId");

-- CreateIndex
CREATE INDEX "TrackerToken_lastActivityAt_idx" ON "TrackerToken"("lastActivityAt");

-- CreateIndex
CREATE INDEX "TrackerToken_runnerAt_idx" ON "TrackerToken"("runnerAt");

-- CreateIndex
CREATE INDEX "TrackerTrade_blockTime_idx" ON "TrackerTrade"("blockTime");

-- CreateIndex
CREATE INDEX "TrackerTrade_kolId_blockTime_idx" ON "TrackerTrade"("kolId", "blockTime");

-- CreateIndex
CREATE INDEX "TrackerTrade_chain_mint_blockTime_idx" ON "TrackerTrade"("chain", "mint", "blockTime");

-- CreateIndex
CREATE INDEX "TrackerTrade_side_hit_blockTime_idx" ON "TrackerTrade"("side", "hit", "blockTime");

-- CreateIndex
CREATE UNIQUE INDEX "TrackerTrade_chain_txHash_wallet_mint_side_key" ON "TrackerTrade"("chain", "txHash", "wallet", "mint", "side");

-- CreateIndex
CREATE INDEX "TrackerThread_lastActivityAt_id_idx" ON "TrackerThread"("lastActivityAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "TrackerThread_callGroup_lastActivityAt_idx" ON "TrackerThread"("callGroup", "lastActivityAt" DESC);

-- CreateIndex
CREATE INDEX "TrackerThread_chain_lastActivityAt_idx" ON "TrackerThread"("chain", "lastActivityAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "TrackerThread_kolId_chain_mint_key" ON "TrackerThread"("kolId", "chain", "mint");

-- CreateIndex
CREATE INDEX "TrackerCallOutcome_calledAt_idx" ON "TrackerCallOutcome"("calledAt");

-- CreateIndex
CREATE INDEX "TrackerCallOutcome_platform_groupName_calledAt_idx" ON "TrackerCallOutcome"("platform", "groupName", "calledAt");

-- CreateIndex
CREATE INDEX "TrackerCallOutcome_hit_calledAt_idx" ON "TrackerCallOutcome"("hit", "calledAt");

-- CreateIndex
CREATE INDEX "TrackerRunnerBuyer_chain_address_idx" ON "TrackerRunnerBuyer"("chain", "address");

-- CreateIndex
CREATE INDEX "TrackerDiscoveredWallet_score_idx" ON "TrackerDiscoveredWallet"("score" DESC);


-- CreateIndex
CREATE INDEX "KolPreset_telegramHandle_idx" ON "KolPreset"("telegramHandle");

-- CreateIndex
CREATE INDEX "KolPreset_discordHandle_idx" ON "KolPreset"("discordHandle");

-- AddForeignKey
ALTER TABLE "TrackerCallOutcome" ADD CONSTRAINT "TrackerCallOutcome_callId_fkey" FOREIGN KEY ("callId") REFERENCES "MessageCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackerFollow" ADD CONSTRAINT "TrackerFollow_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
