-- Depósito via Pix (decisão 2026-10-22): Pix → USDT (Vai de Cripto, na
-- tesouraria) → Jupiter/deBridge → carteira do usuário. Aditiva. Escrita à mão
-- no formato do Prisma (engine bloqueado no Windows) — conferir com
-- `prisma migrate diff --from-migrations … --to-schema-datamodel` no Docker.
-- User → PixDeposit é RESTRICT: registro de dinheiro não some com a conta.

-- CreateEnum
CREATE TYPE "DepositStatus" AS ENUM ('PENDING', 'PAID', 'SENDING', 'SENT', 'DELIVERED', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "PixDeposit" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "symbol" TEXT NOT NULL,
    "toAddress" TEXT NOT NULL,
    "amountBrlCents" INTEGER NOT NULL,
    "brlPerUsdt" TEXT NOT NULL,
    "usdtMicros" BIGINT NOT NULL,
    "sendMicros" BIGINT NOT NULL,
    "status" "DepositStatus" NOT NULL DEFAULT 'PENDING',
    "orderId" TEXT,
    "providerStatus" TEXT,
    "qrCopyPaste" TEXT,
    "expiresAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "usdtTxHash" TEXT,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "swapSignature" TEXT,
    "swapOutRaw" TEXT,
    "txSignature" TEXT,
    "dlnOrderId" TEXT,
    "dstStatus" TEXT,
    "estimatedOutRaw" TEXT,
    "deliveredRaw" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PixDeposit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TreasuryWallet" (
    "id" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "secretCiphertext" BYTEA NOT NULL,
    "dekCiphertext" BYTEA NOT NULL,
    "kekId" TEXT NOT NULL,
    "envelopeVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TreasuryWallet_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PixDeposit_orderId_key" ON "PixDeposit"("orderId");

-- CreateIndex
CREATE INDEX "PixDeposit_status_runAt_idx" ON "PixDeposit"("status", "runAt");

-- CreateIndex
CREATE INDEX "PixDeposit_userId_createdAt_idx" ON "PixDeposit"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "PixDeposit_createdAt_idx" ON "PixDeposit"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryWallet_address_key" ON "TreasuryWallet"("address");

-- AddForeignKey
ALTER TABLE "PixDeposit" ADD CONSTRAINT "PixDeposit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
