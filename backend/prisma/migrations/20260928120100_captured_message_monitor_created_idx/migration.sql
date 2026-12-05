-- Feed do plano FREE ("WHERE monitorId IN (...) ORDER BY createdAt DESC LIMIT n").
-- Mesmas regras do índice de canal: CONCURRENTLY, único comando do arquivo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CapturedMessage_monitorId_createdAt_idx" ON "CapturedMessage"("monitorId", "createdAt");
