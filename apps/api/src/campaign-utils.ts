import { ContactVerificationStatus } from "../generated/client/client.js";

export type RecipientExclusionReason = "INVALID" | "SUPPRESSED" | "UNVERIFIED" | "NO_CONSENT" | "CONTACT_REMOVED";

export function getDeliveryRetryDelayMs(attemptNumber: number) {
  return 2_000 * (2 ** (attemptNumber - 1));
}

export function getRecipientExclusionReason(
  status: ContactVerificationStatus | null,
  isSuppressed: boolean,
  contactExists = true,
  verifiedAt: Date | null = null,
  hasMarketingConsent = false,
): RecipientExclusionReason | null {
  if (!contactExists) return "CONTACT_REMOVED";
  if (status === ContactVerificationStatus.INVALID) return "INVALID";
  if (isSuppressed) return "SUPPRESSED";
  if (status === ContactVerificationStatus.PENDING || !verifiedAt) return "UNVERIFIED";
  if (!hasMarketingConsent) return "NO_CONSENT";
  return null;
}
