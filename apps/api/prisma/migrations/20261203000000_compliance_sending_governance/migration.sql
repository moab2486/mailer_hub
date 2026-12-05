ALTER TABLE "Contact"
ADD COLUMN "marketingConsentAt" TIMESTAMP(3),
ADD COLUMN "marketingConsentSource" VARCHAR(240),
ADD COLUMN "marketingConsentRevokedAt" TIMESTAMP(3);

ALTER TABLE "Contact"
ADD CONSTRAINT "Contact_marketingConsent_metadata_check"
CHECK (("marketingConsentAt" IS NULL) = ("marketingConsentSource" IS NULL)),
ADD CONSTRAINT "Contact_marketingConsent_revocation_check"
CHECK ("marketingConsentRevokedAt" IS NULL OR "marketingConsentAt" IS NOT NULL);

ALTER TABLE "Organization"
ADD COLUMN "sendingRestrictedUntil" TIMESTAMP(3),
ADD COLUMN "sendingRestrictionReason" VARCHAR(240),
ADD CONSTRAINT "Organization_sendingRestriction_metadata_check"
CHECK (("sendingRestrictedUntil" IS NULL) = ("sendingRestrictionReason" IS NULL));

ALTER TABLE "Campaign"
ADD COLUMN "excludedConsentCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lawfulAcquisitionConfirmedAt" TIMESTAMP(3);

ALTER TABLE "SmtpConfiguration"
ADD COLUMN "senderDomainVerifiedAt" TIMESTAMP(3),
ADD COLUMN "senderDomainVerificationTokenHash" VARCHAR(64),
ADD COLUMN "senderDomainVerificationExpiresAt" TIMESTAMP(3),
ADD CONSTRAINT "SmtpConfiguration_senderDomainChallenge_metadata_check"
CHECK (("senderDomainVerificationTokenHash" IS NULL) = ("senderDomainVerificationExpiresAt" IS NULL)),
ADD CONSTRAINT "SmtpConfiguration_senderDomainChallenge_verified_check"
CHECK ("senderDomainVerifiedAt" IS NULL OR "senderDomainVerificationTokenHash" IS NULL);
