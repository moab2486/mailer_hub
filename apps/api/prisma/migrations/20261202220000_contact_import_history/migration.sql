CREATE TYPE "ContactImportStatus" AS ENUM ('COMPLETED', 'FAILED');

CREATE TABLE "ContactImport" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "actorUserId" UUID,
    "filename" VARCHAR(255) NOT NULL,
    "status" "ContactImportStatus" NOT NULL,
    "imported" INTEGER NOT NULL DEFAULT 0,
    "duplicates" INTEGER NOT NULL DEFAULT 0,
    "invalid" INTEGER NOT NULL DEFAULT 0,
    "suppressed" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactImport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ContactImport_organizationId_createdAt_idx"
ON "ContactImport"("organizationId", "createdAt");

ALTER TABLE "ContactImport"
ADD CONSTRAINT "ContactImport_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ContactImport"
ADD CONSTRAINT "ContactImport_actorUserId_fkey"
FOREIGN KEY ("actorUserId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
