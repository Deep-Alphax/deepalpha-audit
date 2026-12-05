-- Leaderboard: foto diária do radar mandada pelo coletor (uma por dia UTC).
-- Aditiva: só a tabela nova; nada existente é alterado.
CREATE TABLE "LeaderboardSnapshot" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL,
    "traders" INTEGER NOT NULL,
    "wallets" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaderboardSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LeaderboardSnapshot_day_key" ON "LeaderboardSnapshot"("day");
