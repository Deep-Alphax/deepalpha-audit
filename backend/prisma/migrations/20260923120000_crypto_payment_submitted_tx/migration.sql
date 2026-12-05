-- AlterTable
ALTER TABLE "CryptoPayment" ADD COLUMN     "payerSignature" TEXT,
ADD COLUMN     "submittedAt" TIMESTAMP(3),
ADD COLUMN     "submittedBlock" BIGINT,
ADD COLUMN     "submittedFrom" TEXT,
ADD COLUMN     "submittedNonce" INTEGER,
ADD COLUMN     "submittedTxHash" TEXT;

-- CreateIndex
CREATE INDEX "CryptoPayment_status_submittedTxHash_idx" ON "CryptoPayment"("status", "submittedTxHash");
