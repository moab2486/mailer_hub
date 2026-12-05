CREATE TABLE "EmailTemplateAttachment" (
    "id" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "filename" VARCHAR(180) NOT NULL,
    "contentType" VARCHAR(100) NOT NULL,
    "size" INTEGER NOT NULL,
    "content" BYTEA NOT NULL,
    "contentId" VARCHAR(36),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailTemplateAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailTemplateAttachment_size_check"
      CHECK ("size" BETWEEN 1 AND 5242880 AND octet_length("content") = "size")
);

CREATE UNIQUE INDEX "EmailTemplateAttachment_templateId_contentId_key"
ON "EmailTemplateAttachment"("templateId", "contentId");
CREATE INDEX "EmailTemplateAttachment_templateId_createdAt_idx"
ON "EmailTemplateAttachment"("templateId", "createdAt");

ALTER TABLE "EmailTemplateAttachment" ADD CONSTRAINT "EmailTemplateAttachment_templateId_fkey"
FOREIGN KEY ("templateId") REFERENCES "EmailTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CampaignAttachment" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "filename" VARCHAR(180) NOT NULL,
    "contentType" VARCHAR(100) NOT NULL,
    "size" INTEGER NOT NULL,
    "content" BYTEA NOT NULL,
    "contentId" VARCHAR(36),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CampaignAttachment_size_check"
      CHECK ("size" BETWEEN 1 AND 5242880 AND octet_length("content") = "size")
);

CREATE UNIQUE INDEX "CampaignAttachment_campaignId_contentId_key"
ON "CampaignAttachment"("campaignId", "contentId");
CREATE INDEX "CampaignAttachment_campaignId_createdAt_idx"
ON "CampaignAttachment"("campaignId", "createdAt");

ALTER TABLE "CampaignAttachment" ADD CONSTRAINT "CampaignAttachment_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
