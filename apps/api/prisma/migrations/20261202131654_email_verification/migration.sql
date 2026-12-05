-- CreateEnum
CREATE TYPE "VerificationJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ContactVerificationStatus" ADD VALUE 'RISKY';
ALTER TYPE "ContactVerificationStatus" ADD VALUE 'UNKNOWN';
ALTER TYPE "ContactVerificationStatus" ADD VALUE 'DISPOSABLE';
ALTER TYPE "ContactVerificationStatus" ADD VALUE 'CATCH_ALL';
ALTER TYPE "ContactVerificationStatus" ADD VALUE 'ROLE_BASED';

-- AlterTable
ALTER TABLE "Contact" ADD COLUMN     "verificationJobId" UUID;

-- CreateTable
CREATE TABLE "VerificationJob" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "status" "VerificationJobStatus" NOT NULL DEFAULT 'QUEUED',
    "totalCount" INTEGER NOT NULL,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "validCount" INTEGER NOT NULL DEFAULT 0,
    "invalidCount" INTEGER NOT NULL DEFAULT 0,
    "riskyCount" INTEGER NOT NULL DEFAULT 0,
    "unknownCount" INTEGER NOT NULL DEFAULT 0,
    "disposableCount" INTEGER NOT NULL DEFAULT 0,
    "catchAllCount" INTEGER NOT NULL DEFAULT 0,
    "roleBasedCount" INTEGER NOT NULL DEFAULT 0,
    "failureMessage" VARCHAR(240),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "VerificationJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VerificationResult" (
    "id" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "contactId" UUID,
    "email" VARCHAR(320) NOT NULL,
    "status" "ContactVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "reason" VARCHAR(120),
    "mxHosts" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "smtpCheckStatus" VARCHAR(40) NOT NULL DEFAULT 'NOT_ATTEMPTED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "VerificationResult_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VerificationJob_organizationId_createdAt_idx" ON "VerificationJob"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationJob_status_createdAt_idx" ON "VerificationJob"("status", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationResult_jobId_status_idx" ON "VerificationResult"("jobId", "status");

-- CreateIndex
CREATE INDEX "VerificationResult_contactId_createdAt_idx" ON "VerificationResult"("contactId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationResult_jobId_email_key" ON "VerificationResult"("jobId", "email");

-- AddForeignKey
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_verificationJobId_fkey" FOREIGN KEY ("verificationJobId") REFERENCES "VerificationJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationJob" ADD CONSTRAINT "VerificationJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationResult" ADD CONSTRAINT "VerificationResult_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "VerificationJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationResult" ADD CONSTRAINT "VerificationResult_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
