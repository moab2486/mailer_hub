DROP INDEX "Suppression_organizationId_email_key";

CREATE INDEX "Suppression_organizationId_email_idx"
  ON "Suppression"("organizationId", "email");

CREATE UNIQUE INDEX "Suppression_organizationId_email_reason_key"
  ON "Suppression"("organizationId", "email", "reason");
