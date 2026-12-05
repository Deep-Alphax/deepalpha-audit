-- Coletor do Leaderboard dentro da API: estado da histerese dos níveis e da
-- última execução. Aditiva: só a tabela nova; nada existente é alterado.
CREATE TABLE "LeaderboardCollectorState" (
    "id" TEXT NOT NULL,
    "tierHistory" JSONB NOT NULL DEFAULT '{}',
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastMessage" TEXT,
    "lastDurationMs" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaderboardCollectorState_pkey" PRIMARY KEY ("id")
);
