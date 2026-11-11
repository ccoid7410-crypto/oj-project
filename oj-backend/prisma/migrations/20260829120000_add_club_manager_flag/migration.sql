-- 일정 승인·시험범위 편집 권한을 username('hift') 비교에서 행 단위 플래그로 옮긴다.
-- 기존 hift 계정의 권한은 그대로 유지한다.
ALTER TABLE "users" ADD COLUMN "isClubManager" BOOLEAN NOT NULL DEFAULT false;
UPDATE "users" SET "isClubManager" = true WHERE "username" = 'hift';
