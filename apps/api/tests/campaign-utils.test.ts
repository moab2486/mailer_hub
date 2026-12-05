import assert from "node:assert/strict";
import test from "node:test";
import { ContactVerificationStatus } from "../generated/client/client.js";
import { getDeliveryRetryDelayMs, getRecipientExclusionReason } from "../src/campaign-utils.js";

test("campaign recipient exclusions reject invalid and suppressed contacts", () => {
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.INVALID, false), "INVALID");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.VALID, true), "SUPPRESSED");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.INVALID, true), "INVALID");
});

test("campaign eligibility skips deleted and unverified contacts", () => {
  assert.equal(getRecipientExclusionReason(null, false, false), "CONTACT_REMOVED");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.PENDING, false, true, new Date()), "UNVERIFIED");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.UNKNOWN, false), "UNVERIFIED");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.VALID, false, true, new Date()), "NO_CONSENT");
  assert.equal(getRecipientExclusionReason(ContactVerificationStatus.VALID, false, true, new Date(), true), null);
});

test("temporary delivery retry delays grow exponentially", () => {
  const firstRetry = getDeliveryRetryDelayMs(1);
  assert.ok(firstRetry > 0);
  assert.equal(getDeliveryRetryDelayMs(2), firstRetry * 2);
  assert.equal(getDeliveryRetryDelayMs(3), firstRetry * 4);
});
