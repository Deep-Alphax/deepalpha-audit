-- Mentoria ganha um nível acima do módulo: Categoria → Módulo → Aula.
--
-- Estrutura gerada por `prisma migrate diff` (schema antigo → novo). O diff cru
-- adicionava "categoryId" já NOT NULL, o que FALHA com módulos existentes; aqui a
-- coluna nasce anulável, é preenchida com a categoria "General" e só então vira
-- NOT NULL. Tudo na mesma transação da migration.

-- CreateTable
CREATE TABLE "MentorshipCategory" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "position" INTEGER NOT NULL DEFAULT 0,
    "published" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MentorshipCategory_pkey" PRIMARY KEY ("id")
);

-- Categoria padrão só quando já há módulos para guardar. Banco vazio fica vazio:
-- o seed do boot cria a própria categoria.
INSERT INTO "MentorshipCategory" ("id", "title", "description", "position", "published", "updatedAt")
SELECT 'mentorship-category-general', 'General', '', 0, true, CURRENT_TIMESTAMP
WHERE EXISTS (SELECT 1 FROM "MentorshipModule");

-- AlterTable (anulável → backfill → NOT NULL)
ALTER TABLE "MentorshipModule" ADD COLUMN "categoryId" TEXT;
UPDATE "MentorshipModule" SET "categoryId" = 'mentorship-category-general' WHERE "categoryId" IS NULL;
ALTER TABLE "MentorshipModule" ALTER COLUMN "categoryId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "MentorshipCategory_published_position_idx" ON "MentorshipCategory"("published", "position");

-- CreateIndex
CREATE INDEX "MentorshipModule_categoryId_position_idx" ON "MentorshipModule"("categoryId", "position");

-- AddForeignKey
ALTER TABLE "MentorshipModule" ADD CONSTRAINT "MentorshipModule_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "MentorshipCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
