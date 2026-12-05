-- Perfil de dados do KOL (foto datada: leitura on-chain, risco de farm e due
-- diligence) + o resumo que o card mostra, em colunas próprias para a listagem
-- não precisar ler o JSON.
--
-- Só ADD COLUMN, tudo opcional ou com default constante: no Postgres 11+ isso
-- não reescreve a tabela nem trava leitura. Linhas antigas ficam sem perfil e
-- a tela as mostra como hoje.
ALTER TABLE "KolPreset"
  ADD COLUMN "profile" JSONB,
  ADD COLUMN "farmRisk" TEXT,
  ADD COLUMN "pnl30d" DOUBLE PRECISION,
  ADD COLUMN "winRate" DOUBLE PRECISION,
  ADD COLUMN "researched" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "medals" TEXT[] DEFAULT ARRAY[]::TEXT[];
