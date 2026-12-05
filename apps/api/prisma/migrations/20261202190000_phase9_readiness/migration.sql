CREATE TYPE "SmtpUsagePeriod" AS ENUM ('DAILY', 'MONTHLY');

ALTER TABLE "SmtpConfiguration"
ADD COLUMN "dailySendLimit" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "monthlySendLimit" INTEGER NOT NULL DEFAULT 0,
ADD CONSTRAINT "SmtpConfiguration_dailySendLimit_check" CHECK ("dailySendLimit" >= 0),
ADD CONSTRAINT "SmtpConfiguration_monthlySendLimit_check" CHECK ("monthlySendLimit" >= 0);

ALTER TABLE "SmtpDeliveryAttempt"
ADD COLUMN "quotaReservationActive" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "SmtpSendUsage" (
  "smtpConfigurationId" UUID NOT NULL,
  "periodType" "SmtpUsagePeriod" NOT NULL,
  "periodStart" DATE NOT NULL,
  "sent" INTEGER NOT NULL DEFAULT 0,
  "reserved" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SmtpSendUsage_pkey" PRIMARY KEY ("smtpConfigurationId", "periodType", "periodStart"),
  CONSTRAINT "SmtpSendUsage_counts_check" CHECK ("sent" >= 0 AND "reserved" >= 0)
);

CREATE INDEX "SmtpSendUsage_periodType_periodStart_idx"
ON "SmtpSendUsage"("periodType", "periodStart");

ALTER TABLE "SmtpSendUsage"
ADD CONSTRAINT "SmtpSendUsage_smtpConfigurationId_fkey"
FOREIGN KEY ("smtpConfigurationId") REFERENCES "SmtpConfiguration"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AuditLog" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "actorUserId" UUID,
  "action" VARCHAR(120) NOT NULL,
  "entityType" VARCHAR(80) NOT NULL,
  "entityId" UUID,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuditLog_organizationId_createdAt_idx"
ON "AuditLog"("organizationId", "createdAt");
CREATE INDEX "AuditLog_actorUserId_createdAt_idx"
ON "AuditLog"("actorUserId", "createdAt");
CREATE INDEX "AuditLog_entityType_entityId_createdAt_idx"
ON "AuditLog"("entityType", "entityId", "createdAt");

ALTER TABLE "AuditLog"
ADD CONSTRAINT "AuditLog_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AuditLog"
ADD CONSTRAINT "AuditLog_actorUserId_fkey"
FOREIGN KEY ("actorUserId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
