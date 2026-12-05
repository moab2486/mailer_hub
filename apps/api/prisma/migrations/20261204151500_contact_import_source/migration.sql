ALTER TABLE "Contact"
ADD COLUMN "sourceImportId" UUID;

CREATE INDEX "Contact_sourceImportId_idx"
ON "Contact"("sourceImportId");

ALTER TABLE "Contact"
ADD CONSTRAINT "Contact_sourceImportId_fkey"
FOREIGN KEY ("sourceImportId") REFERENCES "ContactImport"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
