-- CreateEnum
CREATE TYPE "SmtpTestType" AS ENUM ('CONNECTION', 'EMAIL');

-- CreateEnum
CREATE TYPE "SmtpTestStatus" AS ENUM ('SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "SmtpConfiguration" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "host" VARCHAR(253) NOT NULL,
    "port" INTEGER NOT NULL,
    "secure" BOOLEAN NOT NULL DEFAULT false,
    "fromEmail" VARCHAR(320) NOT NULL,
    "fromName" VARCHAR(120),
    "encryptedCredentials" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SmtpConfiguration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmtpTestResult" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "smtpConfigurationId" UUID,
    "type" "SmtpTestType" NOT NULL,
    "status" "SmtpTestStatus" NOT NULL,
    "recipient" VARCHAR(320),
    "errorCategory" VARCHAR(40),
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmtpTestResult_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SmtpConfiguration_organizationId_updatedAt_idx" ON "SmtpConfiguration"("organizationId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SmtpConfiguration_organizationId_name_key" ON "SmtpConfiguration"("organizationId", "name");

-- CreateIndex
CREATE INDEX "SmtpTestResult_organizationId_createdAt_idx" ON "SmtpTestResult"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SmtpTestResult_smtpConfigurationId_createdAt_idx" ON "SmtpTestResult"("smtpConfigurationId", "createdAt");

-- AddForeignKey
ALTER TABLE "SmtpConfiguration" ADD CONSTRAINT "SmtpConfiguration_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmtpTestResult" ADD CONSTRAINT "SmtpTestResult_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmtpTestResult" ADD CONSTRAINT "SmtpTestResult_smtpConfigurationId_fkey" FOREIGN KEY ("smtpConfigurationId") REFERENCES "SmtpConfiguration"("id") ON DELETE SET NULL ON UPDATE CASCADE;
