-- Feed filtrado por canal ("WHERE channelId = ? ORDER BY createdAt DESC LIMIT n")
-- e o LATERAL da árvore de grupos (nome/ícone mais recente por canal). Só com
-- `channelId` o Postgres lia TODAS as linhas do canal e ordenava a cada página.
--
-- CONCURRENTLY: não trava as capturas (INSERT) durante o build. Precisa ser o
-- ÚNICO comando do arquivo — não roda dentro de transação. Se falhar no meio,
-- sobra um índice INVALID: `DROP INDEX CONCURRENTLY` e reaplicar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CapturedMessage_channelId_createdAt_idx" ON "CapturedMessage"("channelId", "createdAt");
