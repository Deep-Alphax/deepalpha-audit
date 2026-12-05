-- Acesso por KOL no índice: PRO (padrão, card com cadeado para o FREE) ou FREE
-- (liberado por inteiro). Aditiva. ADD COLUMN com DEFAULT constante não
-- reescreve a tabela no Postgres 11+: os KOLs existentes passam a ser PRO.
CREATE TYPE "KolAccess" AS ENUM ('FREE', 'PRO');

ALTER TABLE "KolPreset" ADD COLUMN "access" "KolAccess" NOT NULL DEFAULT 'PRO';
