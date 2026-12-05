-- CreateEnum
CREATE TYPE "PixPaymentStatus" AS ENUM ('PENDING', 'CONFIRMED', 'EXPIRED', 'FAILED', 'REFUNDED');

-- AlterEnum
ALTER TYPE "BillingProvider" ADD VALUE 'PIX';

-- CreateTable
CREATE TABLE "PixPayment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT,
    "amountBrlCents" INTEGER NOT NULL,
    "amountUsdCents" INTEGER NOT NULL,
    "fxRate" TEXT NOT NULL,
    "fxSource" TEXT NOT NULL,
    "usdtAmount" TEXT,
    "periodDays" INTEGER NOT NULL,
    "qrCopyPaste" TEXT,
    "status" "PixPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "providerStatus" TEXT NOT NULL DEFAULT 'CREATING',
    "blockchainTxId" TEXT,
    "pixTxId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "refundReason" TEXT,
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PixPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PixPayment_orderId_key" ON "PixPayment"("orderId");

-- CreateIndex
CREATE INDEX "PixPayment_status_createdAt_idx" ON "PixPayment"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PixPayment_status_confirmedAt_idx" ON "PixPayment"("status", "confirmedAt");

-- CreateIndex
CREATE INDEX "PixPayment_userId_createdAt_idx" ON "PixPayment"("userId", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "PixPayment" ADD CONSTRAINT "PixPayment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
