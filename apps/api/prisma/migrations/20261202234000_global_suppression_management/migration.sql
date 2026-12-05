ALTER TYPE "SuppressionReason" ADD VALUE IF NOT EXISTS 'INVALID';

CREATE TYPE "GlobalSuppressionAction" AS ENUM ('CREATED', 'DELETED');

CREATE TABLE "GlobalSuppression" (
    "id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "detail" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GlobalSuppression_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GlobalSuppressionAuditEvent" (
    "id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "action" "GlobalSuppressionAction" NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "detail" VARCHAR(500),
    "source" VARCHAR(40) NOT NULL DEFAULT 'platform_api',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GlobalSuppressionAuditEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GlobalSuppression_email_reason_key"
ON "GlobalSuppression"("email", "reason");
CREATE INDEX "GlobalSuppression_email_idx"
ON "GlobalSuppression"("email");
CREATE INDEX "GlobalSuppression_reason_createdAt_idx"
ON "GlobalSuppression"("reason", "createdAt");
CREATE INDEX "GlobalSuppressionAuditEvent_email_createdAt_idx"
ON "GlobalSuppressionAuditEvent"("email", "createdAt");
