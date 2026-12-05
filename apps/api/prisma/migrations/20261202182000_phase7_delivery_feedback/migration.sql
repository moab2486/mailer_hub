CREATE TYPE "CampaignDeliveryStatus" AS ENUM (
    'PENDING',
    'ACCEPTED',
    'DEFERRED',
    'REJECTED',
    'DELIVERED',
    'BOUNCED',
    'COMPLAINED',
    'UNKNOWN'
);
CREATE TYPE "SmtpAttemptStatus" AS ENUM ('SENDING', 'ACCEPTED', 'DEFERRED', 'REJECTED', 'UNKNOWN');
CREATE TYPE "DeliveryFeedbackType" AS ENUM ('DELIVERED', 'DEFERRED', 'REJECTED', 'BOUNCED', 'COMPLAINED');

ALTER TABLE "Campaign"
ADD COLUMN "trackOpens" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "trackClicks" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "CampaignRecipient"
ADD COLUMN "trackingTokenHash" TEXT,
ADD COLUMN "deliveryStatus" "CampaignDeliveryStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "deliveryAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lastDeliveryEventAt" TIMESTAMP(3),
ADD COLUMN "openCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "firstOpenedAt" TIMESTAMP(3),
ADD COLUMN "lastOpenedAt" TIMESTAMP(3),
ADD COLUMN "clickCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "firstClickedAt" TIMESTAMP(3),
ADD COLUMN "lastClickedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "CampaignRecipient_trackingTokenHash_key"
ON "CampaignRecipient"("trackingTokenHash");

CREATE TABLE "SmtpDeliveryAttempt" (
    "id" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "status" "SmtpAttemptStatus" NOT NULL DEFAULT 'SENDING',
    "providerMessageId" VARCHAR(320),
    "responseCode" INTEGER,
    "responseText" VARCHAR(500),
    "errorCategory" VARCHAR(40),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "SmtpDeliveryAttempt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DeliveryFeedbackEvent" (
    "id" UUID NOT NULL,
    "providerEventId" VARCHAR(255) NOT NULL,
    "deliveryAttemptId" UUID,
    "eventType" "DeliveryFeedbackType" NOT NULL,
    "recipientEmail" VARCHAR(320) NOT NULL,
    "messageId" VARCHAR(320) NOT NULL,
    "detail" VARCHAR(500),
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeliveryFeedbackEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SmtpDeliveryAttempt_providerMessageId_key"
ON "SmtpDeliveryAttempt"("providerMessageId");
CREATE UNIQUE INDEX "SmtpDeliveryAttempt_recipientId_attemptNumber_key"
ON "SmtpDeliveryAttempt"("recipientId", "attemptNumber");
CREATE INDEX "SmtpDeliveryAttempt_recipientId_startedAt_idx"
ON "SmtpDeliveryAttempt"("recipientId", "startedAt");
CREATE UNIQUE INDEX "DeliveryFeedbackEvent_providerEventId_key"
ON "DeliveryFeedbackEvent"("providerEventId");
CREATE INDEX "DeliveryFeedbackEvent_recipientEmail_occurredAt_idx"
ON "DeliveryFeedbackEvent"("recipientEmail", "occurredAt");
CREATE INDEX "DeliveryFeedbackEvent_messageId_idx"
ON "DeliveryFeedbackEvent"("messageId");

ALTER TABLE "SmtpDeliveryAttempt"
ADD CONSTRAINT "SmtpDeliveryAttempt_recipientId_fkey"
FOREIGN KEY ("recipientId") REFERENCES "CampaignRecipient"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DeliveryFeedbackEvent"
ADD CONSTRAINT "DeliveryFeedbackEvent_deliveryAttemptId_fkey"
FOREIGN KEY ("deliveryAttemptId") REFERENCES "SmtpDeliveryAttempt"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
