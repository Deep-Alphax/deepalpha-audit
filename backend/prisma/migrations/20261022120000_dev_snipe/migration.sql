-- Dev Snipe (decisão 2026-10-22): lançamentos da pump.fun (PumpPortal),
-- snipes do usuário, decisões/fila do signer (SnipeEvent) e posições.
-- Aditiva: só tipos e tabelas novos. Escrita à mão no formato do Prisma
-- (o engine local é bloqueado pelo Windows) — conferir com
-- `prisma migrate diff --from-migrations … --to-schema-datamodel` no Docker.

-- CreateEnum
CREATE TYPE "SnipeStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DONE', 'ENDED');

-- CreateEnum
CREATE TYPE "SnipeTrigger" AS ENUM ('LAUNCH', 'RULE');

-- CreateTable
CREATE TABLE "PumpLaunch" (
    "mint" TEXT NOT NULL,
    "creator" TEXT NOT NULL,
    "symbol" TEXT,
    "name" TEXT,
    "signature" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "launchMcSol" DECIMAL(24,6),
    "lastMcSol" DECIMAL(24,6),
    "peakMcSol" DECIMAL(24,6),
    "mcAt" TIMESTAMP(3),
    "migrated" BOOLEAN NOT NULL DEFAULT false,
    "migratedAt" TIMESTAMP(3),
    "indexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PumpLaunch_pkey" PRIMARY KEY ("mint")
);

-- CreateTable
CREATE TABLE "DevSnipe" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "dev" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "status" "SnipeStatus" NOT NULL DEFAULT 'ACTIVE',
    "config" JSONB NOT NULL,
    "sniped" INTEGER NOT NULL DEFAULT 0,
    "statusAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "DevSnipe_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SnipeEvent" (
    "id" TEXT NOT NULL,
    "snipeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "trigger" "SnipeTrigger" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "side" "TradeSide" NOT NULL,
    "mint" TEXT NOT NULL,
    "decision" "CopyDecision" NOT NULL,
    "reason" TEXT,
    "planSol" DECIMAL(38,18),
    "planFraction" DECIMAL(7,6),
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "txSignature" TEXT,
    "filledSol" DECIMAL(38,18),
    "filledTokens" DECIMAL(38,18),
    "pnlSol" DECIMAL(38,18),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "executedAt" TIMESTAMP(3),

    CONSTRAINT "SnipeEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SnipePosition" (
    "snipeId" TEXT NOT NULL,
    "mint" TEXT NOT NULL,
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "tokens" DECIMAL(38,18) NOT NULL,
    "costSol" DECIMAL(38,18) NOT NULL,
    "realizedSol" DECIMAL(38,18) NOT NULL DEFAULT 0,
    "peakPriceSol" DECIMAL(38,24),
    "rulesFired" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SnipePosition_pkey" PRIMARY KEY ("snipeId","mint","simulated")
);

-- CreateIndex
CREATE INDEX "PumpLaunch_creator_createdAt_idx" ON "PumpLaunch"("creator", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "PumpLaunch_createdAt_idx" ON "PumpLaunch"("createdAt");

-- CreateIndex
CREATE INDEX "PumpLaunch_migrated_migratedAt_idx" ON "PumpLaunch"("migrated", "migratedAt");

-- CreateIndex
CREATE INDEX "DevSnipe_dev_status_idx" ON "DevSnipe"("dev", "status");

-- CreateIndex
CREATE INDEX "DevSnipe_userId_status_idx" ON "DevSnipe"("userId", "status");

-- CreateIndex
CREATE INDEX "SnipeEvent_decision_runAt_idx" ON "SnipeEvent"("decision", "runAt");

-- CreateIndex
CREATE INDEX "SnipeEvent_userId_createdAt_idx" ON "SnipeEvent"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SnipeEvent_mint_side_decision_idx" ON "SnipeEvent"("mint", "side", "decision");

-- CreateIndex
CREATE UNIQUE INDEX "SnipeEvent_snipeId_sourceId_side_key" ON "SnipeEvent"("snipeId", "sourceId", "side");

-- CreateIndex
CREATE INDEX "SnipePosition_closedAt_idx" ON "SnipePosition"("closedAt");

-- AddForeignKey
ALTER TABLE "DevSnipe" ADD CONSTRAINT "DevSnipe_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnipeEvent" ADD CONSTRAINT "SnipeEvent_snipeId_fkey" FOREIGN KEY ("snipeId") REFERENCES "DevSnipe"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnipePosition" ADD CONSTRAINT "SnipePosition_snipeId_fkey" FOREIGN KEY ("snipeId") REFERENCES "DevSnipe"("id") ON DELETE CASCADE ON UPDATE CASCADE;
