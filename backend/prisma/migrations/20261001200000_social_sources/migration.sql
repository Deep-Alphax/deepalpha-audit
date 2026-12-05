-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "FeedPlatform" ADD VALUE 'PUMPFUN';
ALTER TYPE "FeedPlatform" ADD VALUE 'FOMO';

-- AlterTable
ALTER TABLE "KolPreset" ADD COLUMN     "fomoHandle" TEXT NOT NULL DEFAULT '';

-- CreateIndex
CREATE INDEX "KolPreset_fomoHandle_idx" ON "KolPreset"("fomoHandle");
