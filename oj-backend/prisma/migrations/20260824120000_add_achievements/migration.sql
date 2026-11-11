CREATE TYPE "AchievementType" AS ENUM ('PARTICIPATION', 'FINALIST', 'AWARD');

CREATE TABLE "achievements" (
  "id" TEXT NOT NULL,
  "type" "AchievementType" NOT NULL,
  "year" INTEGER NOT NULL,
  "contestName" TEXT NOT NULL,
  "award" TEXT NOT NULL DEFAULT '',
  "detail" TEXT NOT NULL DEFAULT '',
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "achievements_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "achievements_year_type_idx" ON "achievements"("year", "type");
ALTER TABLE "achievements" ADD CONSTRAINT "achievements_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;