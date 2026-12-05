-- Cargo ELIXIR_ALPHA + convites (decisão 2026-11-24). Aditiva: um valor novo no
-- enum e uma tabela. Escrita à mão no formato do Prisma — conferir com
-- `prisma migrate diff --from-migrations … --to-schema-datamodel` antes do deploy.
--
-- `ALTER TYPE … ADD VALUE` pode rodar na transação da migration (PG 12+), mas o
-- valor novo não pode ser USADO nela ("unsafe use of new value") — nem num
-- DEFAULT. Por isso `AccessInvite.role` nasce sem default aqui e o default entra
-- na migration seguinte (`20261124120100_access_invite_role_default`).

-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'ELIXIR_ALPHA';

-- CreateTable
CREATE TABLE "AccessInvite" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccessInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccessInvite_code_key" ON "AccessInvite"("code");

-- CreateIndex
CREATE INDEX "AccessInvite_createdAt_idx" ON "AccessInvite"("createdAt" DESC);
