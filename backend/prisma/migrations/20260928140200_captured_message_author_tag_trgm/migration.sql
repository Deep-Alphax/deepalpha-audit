-- Busca do feed por autor (o OR da busca precisa dos dois lados indexados,
-- senão o Postgres volta à varredura). Mesmas regras: CONCURRENTLY, sozinho.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CapturedMessage_authorTag_trgm_idx" ON "CapturedMessage" USING GIN ("authorTag" gin_trgm_ops);
