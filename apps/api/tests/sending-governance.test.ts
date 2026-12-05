import assert from "node:assert/strict";
import test from "node:test";
import { detectSendingAnomaly } from "../src/sending-governance.js";

test("sending anomaly detector applies minimum-volume and feedback-rate thresholds", () => {
  assert.equal(detectSendingAnomaly({ sent: 99, complaints: 10, hardBounces: 10 }), null);
  assert.equal(detectSendingAnomaly({ sent: 1_000, complaints: 1, hardBounces: 4 }), null);
  assert.deepEqual(
    detectSendingAnomaly({ sent: 1_000, complaints: 2, hardBounces: 0 }),
    { reason: "COMPLAINT_RATE", complaintRate: 0.002 },
  );
  assert.deepEqual(
    detectSendingAnomaly({ sent: 100, complaints: 0, hardBounces: 5 }),
    { reason: "HARD_BOUNCE_RATE", hardBounceRate: 0.05 },
  );
});
