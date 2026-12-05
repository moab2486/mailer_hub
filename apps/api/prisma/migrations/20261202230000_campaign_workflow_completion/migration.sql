ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'PENDING_VERIFICATION';
ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'READY';
ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'QUEUED';

ALTER TABLE "Campaign"
ADD COLUMN "description" VARCHAR(500),
ADD COLUMN "segmentFilter" JSONB,
ADD COLUMN "verificationGeneration" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "verificationDispatchComplete" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "SmtpConfiguration"
ADD COLUMN "messagesPerSecond" INTEGER NOT NULL DEFAULT 5;

ALTER TABLE "SmtpConfiguration"
ADD CONSTRAINT "SmtpConfiguration_messagesPerSecond_check"
CHECK ("messagesPerSecond" BETWEEN 1 AND 5);

ALTER TABLE "VerificationJob"
ADD COLUMN "campaignId" UUID;

ALTER TABLE "VerificationJob"
ADD CONSTRAINT "VerificationJob_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "VerificationJob_campaignId_status_idx"
ON "VerificationJob"("campaignId", "status");
