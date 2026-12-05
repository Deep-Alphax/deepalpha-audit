-- Contadores da árvore de grupos do Radar (ver `FeedChannelStat` no schema).
CREATE TABLE "FeedChannelStat" (
    "monitorId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "guildName" TEXT,
    "channelName" TEXT,
    "guildIconUrl" TEXT,
    "count" INTEGER NOT NULL DEFAULT 0,
    "lastAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeedChannelStat_pkey" PRIMARY KEY ("monitorId","channelId")
);

-- Backfill: MESMO SQL do cron `reconcile` (feed-channel-stats.service.ts).
-- Contagem por GROUP BY (sem ordenar) e nome/ícone mais recentes NÃO-NULOS por
-- LATERAL sobre o índice (channelId, createdAt) — uma leitura por canal. Roda
-- uma vez; lê a tabela de capturas sem bloquear as gravações.
INSERT INTO "FeedChannelStat"
  ("monitorId", "channelId", "guildName", "channelName", "guildIconUrl", "count", "lastAt")
SELECT g."monitorId", g."channelId", gn."guildName", cn."channelName",
       icon."guildIconUrl", g."count", g."lastAt"
FROM (
  SELECT COALESCE("monitorId", '') AS "monitorId", "channelId",
         COUNT(*)::int AS "count", MAX("createdAt") AS "lastAt"
  FROM "CapturedMessage"
  GROUP BY 1, 2
) g
LEFT JOIN LATERAL (
  SELECT cm."guildName" FROM "CapturedMessage" cm
  WHERE cm."channelId" = g."channelId" AND cm."guildName" IS NOT NULL
  ORDER BY cm."createdAt" DESC
  LIMIT 1
) gn ON TRUE
LEFT JOIN LATERAL (
  SELECT cm."channelName" FROM "CapturedMessage" cm
  WHERE cm."channelId" = g."channelId" AND cm."channelName" IS NOT NULL
  ORDER BY cm."createdAt" DESC
  LIMIT 1
) cn ON TRUE
LEFT JOIN LATERAL (
  SELECT cm."guildIconUrl" FROM "CapturedMessage" cm
  WHERE cm."channelId" = g."channelId" AND cm."guildIconUrl" IS NOT NULL
  ORDER BY cm."createdAt" DESC
  LIMIT 1
) icon ON TRUE;
