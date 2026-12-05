-- CreateEnum
CREATE TYPE "MentorshipMaterialKind" AS ENUM ('PDF', 'XLS', 'DOC', 'JSON', 'ZIP', 'LINK');

-- CreateTable
CREATE TABLE "MentorshipMaterial" (
    "id" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "kind" "MentorshipMaterialKind" NOT NULL DEFAULT 'PDF',
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MentorshipMaterial_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MentorshipMaterial_lessonId_position_idx" ON "MentorshipMaterial"("lessonId", "position");

-- AddForeignKey
ALTER TABLE "MentorshipMaterial" ADD CONSTRAINT "MentorshipMaterial_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "MentorshipLesson"("id") ON DELETE CASCADE ON UPDATE CASCADE;
