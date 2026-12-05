-- Drawer do token (Figma 1411:34396): pico de liquidez + rug, e série curta
-- de mercado para o gráfico "Market cap · 1h". Puramente aditiva.

-- AlterTable
ALTER TABLE "TrackerToken" ADD COLUMN "peakLiquidityUsd" DECIMAL(38,2),
ADD COLUMN "rugAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TrackerTokenTick" (
    "chain" "Chain" NOT NULL,
    "mint" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "mcUsd" DECIMAL(38,2) NOT NULL,
    "liquidityUsd" DECIMAL(38,2),

    CONSTRAINT "TrackerTokenTick_pkey" PRIMARY KEY ("chain","mint","at")
);

-- CreateIndex
CREATE INDEX "TrackerTokenTick_at_idx" ON "TrackerTokenTick"("at");
