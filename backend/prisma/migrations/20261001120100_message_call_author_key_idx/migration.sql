-- Calls por autor (Tracker): "o KOL X falou do token Y?" — casa o autor da
-- mensagem com os handles do KOL. MessageCall cresce com o feed inteiro.
--
-- CONCURRENTLY: não trava as capturas (INSERT) durante o build. Precisa ser o
-- ÚNICO comando do arquivo — não roda dentro de transação. Se falhar no meio,
-- sobra um índice INVALID: `DROP INDEX CONCURRENTLY` e reaplicar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "MessageCall_authorKey_calledAt_idx" ON "MessageCall"("authorKey", "calledAt");
