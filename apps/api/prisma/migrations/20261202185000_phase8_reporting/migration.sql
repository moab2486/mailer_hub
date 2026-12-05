CREATE TYPE "DeliveryBounceType" AS ENUM ('HARD', 'SOFT');
CREATE TYPE "CampaignEngagementType" AS ENUM ('OPEN', 'CLICK');

ALTER TABLE "DeliveryFeedbackEvent"
ADD COLUMN "bounceType" "DeliveryBounceType";

CREATE TABLE "CampaignEngagementEvent" (
    "id" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "eventType" "CampaignEngagementType" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CampaignEngagementEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CampaignEngagementEvent_recipientId_eventType_occurredAt_idx"
ON "CampaignEngagementEvent"("recipientId", "eventType", "occurredAt");
CREATE INDEX "CampaignEngagementEvent_eventType_occurredAt_idx"
ON "CampaignEngagementEvent"("eventType", "occurredAt");

ALTER TABLE "CampaignEngagementEvent"
ADD CONSTRAINT "CampaignEngagementEvent_recipientId_fkey"
FOREIGN KEY ("recipientId") REFERENCES "CampaignRecipient"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
