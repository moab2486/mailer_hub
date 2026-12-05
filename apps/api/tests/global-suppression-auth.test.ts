import assert from "node:assert/strict";
import test from "node:test";
import { matchesGlobalSuppressionToken } from "../src/global-suppression-auth.js";

test("global suppression admin requires the configured bearer secret", () => {
  const secret = "platform-suppression-admin-secret-0123456789";
  assert.equal(matchesGlobalSuppressionToken(`Bearer ${secret}`, secret), true);
  assert.equal(matchesGlobalSuppressionToken(`Bearer ${"x".repeat(secret.length)}`, secret), false);
  assert.equal(matchesGlobalSuppressionToken(secret, secret), false);
  assert.equal(matchesGlobalSuppressionToken(undefined, secret), false);
  assert.equal(matchesGlobalSuppressionToken(`Bearer ${secret}`, ""), false);
});
