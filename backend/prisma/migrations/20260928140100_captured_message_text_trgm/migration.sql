-- Busca do feed por texto (`ILIKE '%termo%'`). pg_trgm já existe (migration
-- 20260828180941_kol_preset_name_trgm). CONCURRENTLY: único comando do
-- arquivo, não trava as capturas. Se falhar no meio, sobra índice INVALID:
-- `DROP INDEX CONCURRENTLY "CapturedMessage_text_trgm_idx"` e reaplicar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CapturedMessage_text_trgm_idx" ON "CapturedMessage" USING GIN ("text" gin_trgm_ops);
