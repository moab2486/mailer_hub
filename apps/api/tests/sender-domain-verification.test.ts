import assert from "node:assert/strict";
import test from "node:test";
import {
  createSenderDomainChallenge,
  matchesSenderDomainRecord,
} from "../src/sender-domain-verification.js";

test("sender-domain TXT challenge verifies the exact one-time token", () => {
  const challenge = createSenderDomainChallenge();
  assert.equal(challenge.token.length, 43);
  assert.equal(challenge.recordValue, `mailerhub-verification=${challenge.token}`);
  assert.equal(matchesSenderDomainRecord([challenge.recordValue], challenge.tokenHash), true);
  assert.equal(matchesSenderDomainRecord(["mailerhub-verification=wrong"], challenge.tokenHash), false);
  assert.equal(matchesSenderDomainRecord([challenge.recordValue], "not-a-hash"), false);
});
