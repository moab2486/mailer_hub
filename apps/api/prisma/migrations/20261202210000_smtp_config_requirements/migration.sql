ALTER TABLE "SmtpConfiguration"
ADD COLUMN "replyTo" VARCHAR(320),
ADD COLUMN "connectionTimeoutSeconds" INTEGER NOT NULL DEFAULT 8,
ADD COLUMN "isEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT false,
ADD CONSTRAINT "SmtpConfiguration_connectionTimeoutSeconds_check"
  CHECK ("connectionTimeoutSeconds" BETWEEN 1 AND 25),
ADD CONSTRAINT "SmtpConfiguration_default_requires_enabled_check"
  CHECK (NOT "isDefault" OR "isEnabled");

CREATE INDEX "SmtpConfiguration_organizationId_isEnabled_isDefault_idx"
ON "SmtpConfiguration"("organizationId", "isEnabled", "isDefault");

CREATE UNIQUE INDEX "SmtpConfiguration_one_default_per_organization"
ON "SmtpConfiguration"("organizationId")
WHERE "isDefault" = true;
