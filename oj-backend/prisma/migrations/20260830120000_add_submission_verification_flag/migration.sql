-- 문제 제안 시 작성자가 내는 검증용 정답 제출을 일반 제출과 구분한다.
ALTER TABLE "submissions" ADD COLUMN "isVerification" BOOLEAN NOT NULL DEFAULT false;

-- 기존 데이터 보정: 작성자가 승인(reviewedAt) 전에 낸 제출, 또는 아직 공개되지 않은 문제에
-- 작성자가 낸 제출은 검증/테스트 제출로 본다. 대회 제출은 건드리지 않는다.
-- 관리자가 직접 공개한 문제(reviewedAt 없음, PUBLISHED)는 판단할 근거가 없어 그대로 둔다.
UPDATE "submissions" s
SET "isVerification" = true
FROM "problems" p
WHERE s."problemId" = p."id"
  AND s."userId" = p."authorId"
  AND s."contestId" IS NULL
  AND (
    (p."reviewedAt" IS NOT NULL AND s."createdAt" <= p."reviewedAt")
    OR (p."reviewedAt" IS NULL AND p."status" <> 'PUBLISHED')
  );
