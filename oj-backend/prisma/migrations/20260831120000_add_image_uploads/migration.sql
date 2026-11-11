-- 이미지 업로드 기록(사용자별 용량 제한용).
CREATE TABLE "image_uploads" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "bytes" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "image_uploads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "image_uploads_filename_key" ON "image_uploads"("filename");
CREATE INDEX "image_uploads_userId_createdAt_idx" ON "image_uploads"("userId", "createdAt");
ALTER TABLE "image_uploads" ADD CONSTRAINT "image_uploads_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
