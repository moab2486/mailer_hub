CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED');
CREATE TYPE "CampaignRecipientStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED', 'CANCELLED');

CREATE TABLE "Campaign" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "emailTemplateId" UUID,
    "smtpConfigurationId" UUID,
    "name" VARCHAR(120) NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "subject" VARCHAR(200) NOT NULL,
    "htmlContent" TEXT NOT NULL,
    "textContent" TEXT NOT NULL,
    "senderName" VARCHAR(120),
    "replyTo" VARCHAR(320),
    "audienceCursor" UUID,
    "executionGeneration" INTEGER NOT NULL DEFAULT 0,
    "totalCount" INTEGER NOT NULL DEFAULT 0,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "excludedInvalidCount" INTEGER NOT NULL DEFAULT 0,
    "excludedSuppressedCount" INTEGER NOT NULL DEFAULT 0,
    "failureMessage" VARCHAR(240),
    "scheduledAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CampaignList" (
    "campaignId" UUID NOT NULL,
    "listId" UUID NOT NULL,
    "listName" VARCHAR(120) NOT NULL,
    CONSTRAINT "CampaignList_pkey" PRIMARY KEY ("campaignId", "listId")
);

CREATE TABLE "CampaignRecipient" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "contactId" UUID,
    "email" VARCHAR(320) NOT NULL,
    "firstName" VARCHAR(120),
    "lastName" VARCHAR(120),
    "customFields" JSONB NOT NULL DEFAULT '{}',
    "status" "CampaignRecipientStatus" NOT NULL DEFAULT 'PENDING',
    "claimedAt" TIMESTAMP(3),
    "unsubscribeTokenHash" TEXT,
    "failureMessage" VARCHAR(240),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Campaign_organizationId_status_createdAt_idx" ON "Campaign"("organizationId", "status", "createdAt");
CREATE INDEX "Campaign_status_scheduledAt_idx" ON "Campaign"("status", "scheduledAt");
CREATE INDEX "CampaignList_listId_idx" ON "CampaignList"("listId");
CREATE UNIQUE INDEX "CampaignRecipient_unsubscribeTokenHash_key" ON "CampaignRecipient"("unsubscribeTokenHash");
CREATE UNIQUE INDEX "CampaignRecipient_campaignId_email_key" ON "CampaignRecipient"("campaignId", "email");
CREATE INDEX "CampaignRecipient_campaignId_status_id_idx" ON "CampaignRecipient"("campaignId", "status", "id");
CREATE INDEX "CampaignRecipient_contactId_idx" ON "CampaignRecipient"("contactId");

ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_emailTemplateId_fkey"
FOREIGN KEY ("emailTemplateId") REFERENCES "EmailTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_smtpConfigurationId_fkey"
FOREIGN KEY ("smtpConfigurationId") REFERENCES "SmtpConfiguration"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CampaignList" ADD CONSTRAINT "CampaignList_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_contactId_fkey"
FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
