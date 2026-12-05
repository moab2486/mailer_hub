ALTER TABLE "Organization"
ADD COLUMN "verificationFreshnessDays" INTEGER NOT NULL DEFAULT 30,
ADD CONSTRAINT "Organization_verificationFreshnessDays_check"
  CHECK ("verificationFreshnessDays" BETWEEN 0 AND 3650);

CREATE INDEX "Contact_organizationId_verifiedAt_idx"
ON "Contact"("organizationId", "verifiedAt");

ALTER TABLE "Campaign"
ADD COLUMN "excludedUnverifiedCount" INTEGER NOT NULL DEFAULT 0;
