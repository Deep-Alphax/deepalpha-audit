-- Deep Ranking: temporadas (admin) e classificação materializada (cron).
-- Aditiva: só tabelas novas.
CREATE TABLE "RankingSeason" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "prizes" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RankingSeason_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RankingStanding" (
    "seasonId" TEXT NOT NULL,
    "kolId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "points" INTEGER NOT NULL,
    "calls" INTEGER NOT NULL,
    "hits" INTEGER NOT NULL,
    "refPosition" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RankingStanding_pkey" PRIMARY KEY ("seasonId","kolId")
);

CREATE INDEX "RankingSeason_startsAt_idx" ON "RankingSeason"("startsAt");
CREATE INDEX "RankingSeason_endsAt_idx" ON "RankingSeason"("endsAt");
CREATE INDEX "RankingStanding_seasonId_position_idx" ON "RankingStanding"("seasonId", "position");

ALTER TABLE "RankingStanding" ADD CONSTRAINT "RankingStanding_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "RankingSeason"("id") ON DELETE CASCADE ON UPDATE CASCADE;
