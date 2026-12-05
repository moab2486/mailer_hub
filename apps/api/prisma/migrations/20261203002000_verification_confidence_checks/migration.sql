ALTER TABLE "VerificationResult"
  ADD COLUMN "confidence" VARCHAR(20) NOT NULL DEFAULT 'INCONCLUSIVE',
  ADD COLUMN "checks" JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE "VerificationResult"
SET "checks" = jsonb_build_array(jsonb_build_object(
  'name', 'HISTORICAL_RESULT',
  'outcome', 'INCONCLUSIVE',
  'confidence', 'INCONCLUSIVE',
  'detail', 'Detailed component checks were not retained for this historical result.'
))
WHERE "checks" = '[]'::jsonb AND "status" <> 'PENDING';
