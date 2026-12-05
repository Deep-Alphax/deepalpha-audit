-- Copy Trade · "Novos no Deep Ranking": quando o KOL entrou na temporada.
-- Aditiva. Tabela pequena (uma linha por KOL por temporada): o ADD COLUMN com
-- default constante não reescreve a tabela no Postgres 11+.
ALTER TABLE "RankingStanding" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Linhas que já existiam entram na data de início da temporada — senão todo o
-- ranking atual apareceria como "novo" por uma semana depois do deploy.
UPDATE "RankingStanding" s SET "createdAt" = rs."startsAt"
  FROM "RankingSeason" rs WHERE rs."id" = s."seasonId";
