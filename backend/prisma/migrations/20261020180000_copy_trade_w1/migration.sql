-- Copy Trade com execução real (decisão 2026-10-20): W1 custodial, copies,
-- decisões/fila do signer (CopyEvent), posições e saques.
-- Aditiva: só tipos, tabelas e valores de enum novos (gerada por
-- `prisma migrate diff --from-migrations`). User → TradingWallet/Withdrawal é
-- RESTRICT de propósito: conta com W1 não some com fundos dentro.
-- CopyPosition.simulated entra na chave: shadow e live nunca se misturam.

-- CreateEnum
CREATE TYPE "CopyStatus" AS ENUM ('ACTIVE', 'PAUSED', 'STOPPED', 'ENDED');

-- CreateEnum
CREATE TYPE "CopyStopReason" AS ENUM ('LOW_BALANCE', 'LOSS_LIMIT');

-- CreateEnum
CREATE TYPE "CopyTrigger" AS ENUM ('KOL_TRADE', 'TARGET');

-- CreateEnum
CREATE TYPE "CopyDecision" AS ENUM ('PENDING', 'EXECUTING', 'COPIED', 'IGNORED', 'NOT_COPIED', 'FAILED', 'SHADOW');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('PENDING', 'EXECUTING', 'SENT', 'FAILED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'W1_CREATED';
ALTER TYPE "AuditAction" ADD VALUE 'WITHDRAW_REQUESTED';
ALTER TYPE "AuditAction" ADD VALUE 'WITHDRAW_SENT';
ALTER TYPE "AuditAction" ADD VALUE 'WITHDRAW_ADDRESS_ADDED';
ALTER TYPE "AuditAction" ADD VALUE 'WITHDRAW_ADDRESS_CONFIRMED';

-- CreateTable
CREATE TABLE "TradingWallet" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "secretCiphertext" BYTEA NOT NULL,
    "dekCiphertext" BYTEA NOT NULL,
    "kekId" TEXT NOT NULL,
    "envelopeVersion" INTEGER NOT NULL DEFAULT 1,
    "balanceLamports" BIGINT,
    "balanceAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TradingWallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Copy" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kolId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "status" "CopyStatus" NOT NULL DEFAULT 'ACTIVE',
    "stopReason" "CopyStopReason",
    "config" JSONB NOT NULL,
    "statusAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "Copy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CopyEvent" (
    "id" TEXT NOT NULL,
    "copyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "trigger" "CopyTrigger" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "side" "TradeSide" NOT NULL,
    "mint" TEXT NOT NULL,
    "decision" "CopyDecision" NOT NULL,
    "reason" TEXT,
    "kolQuoteSol" DECIMAL(38,18),
    "kolMcUsd" DECIMAL(38,2),
    "kolMultiple" DECIMAL(12,2),
    "planSol" DECIMAL(38,18),
    "planFraction" DECIMAL(7,6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "txSignature" TEXT,
    "filledSol" DECIMAL(38,18),
    "filledTokens" DECIMAL(38,18),
    "pnlSol" DECIMAL(38,18),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "executedAt" TIMESTAMP(3),

    CONSTRAINT "CopyEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CopyPosition" (
    "copyId" TEXT NOT NULL,
    "mint" TEXT NOT NULL,
    "tokens" DECIMAL(38,18) NOT NULL,
    "costSol" DECIMAL(38,18) NOT NULL,
    "realizedSol" DECIMAL(38,18) NOT NULL DEFAULT 0,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "targetsHit" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CopyPosition_pkey" PRIMARY KEY ("copyId","mint","simulated")
);

-- CreateTable
CREATE TABLE "WithdrawalAddress" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "confirmedAt" TIMESTAMP(3),
    "activeAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WithdrawalAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Withdrawal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "lamports" BIGINT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "txSignature" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "Withdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TradingWallet_userId_key" ON "TradingWallet"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "TradingWallet_address_key" ON "TradingWallet"("address");

-- CreateIndex
CREATE INDEX "Copy_kolId_status_idx" ON "Copy"("kolId", "status");

-- CreateIndex
CREATE INDEX "Copy_userId_status_idx" ON "Copy"("userId", "status");

-- CreateIndex
CREATE INDEX "CopyEvent_decision_createdAt_idx" ON "CopyEvent"("decision", "createdAt");

-- CreateIndex
CREATE INDEX "CopyEvent_userId_createdAt_id_idx" ON "CopyEvent"("userId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "CopyEvent_copyId_createdAt_idx" ON "CopyEvent"("copyId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "CopyEvent_copyId_sourceId_side_key" ON "CopyEvent"("copyId", "sourceId", "side");

-- CreateIndex
CREATE INDEX "CopyPosition_closedAt_idx" ON "CopyPosition"("closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawalAddress_userId_address_key" ON "WithdrawalAddress"("userId", "address");

-- CreateIndex
CREATE INDEX "Withdrawal_status_createdAt_idx" ON "Withdrawal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Withdrawal_userId_createdAt_idx" ON "Withdrawal"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "TradingWallet" ADD CONSTRAINT "TradingWallet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Copy" ADD CONSTRAINT "Copy_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CopyEvent" ADD CONSTRAINT "CopyEvent_copyId_fkey" FOREIGN KEY ("copyId") REFERENCES "Copy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CopyPosition" ADD CONSTRAINT "CopyPosition_copyId_fkey" FOREIGN KEY ("copyId") REFERENCES "Copy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WithdrawalAddress" ADD CONSTRAINT "WithdrawalAddress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Withdrawal" ADD CONSTRAINT "Withdrawal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

