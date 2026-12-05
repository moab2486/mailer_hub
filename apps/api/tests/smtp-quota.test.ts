import assert from "node:assert/strict";
import test from "node:test";
import { getSmtpUsagePeriods, hasQuotaCapacity } from "../src/smtp-quota.js";

test("SMTP quota windows use UTC day and month boundaries", () => {
  const [daily, monthly] = getSmtpUsagePeriods(new Date("2026-12-01T00:15:00.000Z"));
  assert.equal(daily.periodType, "DAILY");
  assert.equal(daily.periodStart.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(monthly.periodType, "MONTHLY");
  assert.equal(monthly.periodStart.toISOString(), "2026-12-01T00:00:00.000Z");
});

test("quota capacity treats zero as unlimited and includes outstanding reservations", () => {
  assert.equal(hasQuotaCapacity(0, 0, 0), true);
  assert.equal(hasQuotaCapacity(3, 1, 5), true);
  assert.equal(hasQuotaCapacity(4, 1, 5), false);
});
