-- CreateEnum
CREATE TYPE "CryptoPaymentStatus" AS ENUM ('PENDING', 'CONFIRMED', 'EXPIRED');

-- AlterEnum
ALTER TYPE "BillingProvider" ADD VALUE 'CRYPTO';

-- CreateTable
CREATE TABLE "CryptoPayment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chain" "Chain" NOT NULL,
    "amountUnits" BIGINT NOT NULL,
    "receiver" TEXT NOT NULL,
    "reference" TEXT,
    "fromBlock" BIGINT,
    "periodDays" INTEGER NOT NULL,
    "status" "CryptoPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "txHash" TEXT,
    "payer" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CryptoPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CryptoScanCursor" (
    "chain" "Chain" NOT NULL,
    "lastBlock" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CryptoScanCursor_pkey" PRIMARY KEY ("chain")
);

-- CreateIndex
CREATE UNIQUE INDEX "CryptoPayment_reference_key" ON "CryptoPayment"("reference");

-- CreateIndex
CREATE INDEX "CryptoPayment_status_chain_createdAt_idx" ON "CryptoPayment"("status", "chain", "createdAt");

-- CreateIndex
CREATE INDEX "CryptoPayment_userId_createdAt_idx" ON "CryptoPayment"("userId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "CryptoPayment_chain_txHash_key" ON "CryptoPayment"("chain", "txHash");

-- AddForeignKey
ALTER TABLE "CryptoPayment" ADD CONSTRAINT "CryptoPayment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
