import assert from "node:assert/strict";
import test from "node:test";
import { ContactVerificationStatus } from "../generated/client/client.js";
import {
  classifyEmailAddress,
  normalizeEmailAddress,
  type VerificationDnsLookup,
} from "../src/verification.js";

const mxDns: VerificationDnsLookup = {
  resolveMx: async () => [{ exchange: "mx.example.net.", priority: 10 }],
  hasAddress: async () => false,
};

test("verification syntax normalizes domains and rejects malformed addresses", () => {
  assert.equal(normalizeEmailAddress("  Person+Tag@BÜCHER.example  "), "person+tag@xn--bcher-kva.example");
  assert.equal(normalizeEmailAddress("user..name@example.com"), null);
  assert.equal(normalizeEmailAddress("user@127.0.0.1"), null);
  assert.equal(normalizeEmailAddress("two@@example.com"), null);
  assert.equal(normalizeEmailAddress("user @example.com"), null);
});

test("valid classification confirms MX routing but does not claim mailbox existence", async () => {
  const result = await classifyEmailAddress("Person@Example.com", mxDns);
  assert.equal(result.status, ContactVerificationStatus.VALID);
  assert.equal(result.reason, "DOMAIN_HAS_MX_MAILBOX_NOT_CHECKED");
  assert.equal(result.confidence, "MEDIUM");
  assert.deepEqual(result.mxHosts, ["mx.example.net"]);
  assert.equal(result.smtpCheckStatus, "DISABLED_BY_POLICY");
  assert.deepEqual(result.checks.map(({ name, outcome }) => [name, outcome]), [
    ["SYNTAX", "PASS"],
    ["DNS", "PASS"],
    ["MX", "PASS"],
    ["SMTP", "NOT_CHECKED"],
  ]);
});

test("role-based and disposable addresses receive explicit classifications", async () => {
  const roleBased = await classifyEmailAddress("Info@example.com", mxDns);
  assert.equal(roleBased.status, ContactVerificationStatus.ROLE_BASED);
  assert.ok(roleBased.flags.includes("ROLE_BASED"));

  const disposable = await classifyEmailAddress("person@mailinator.com", mxDns);
  assert.equal(disposable.status, ContactVerificationStatus.DISPOSABLE);
  assert.ok(disposable.flags.includes("DISPOSABLE"));
});

test("provider mailbox restrictions are surfaced as unknown without recipient probing", async () => {
  const result = await classifyEmailAddress("person@example.com", {
    resolveMx: async () => [{ exchange: "tenant.mail.protection.outlook.com.", priority: 0 }],
    hasAddress: async () => false,
  });
  assert.equal(result.status, ContactVerificationStatus.UNKNOWN);
  assert.equal(result.reason, "PROVIDER_RESTRICTS_MAILBOX_CHECKS");
  assert.equal(result.confidence, "INCONCLUSIVE");
  assert.equal(result.smtpCheckStatus, "PROVIDER_RESTRICTED");
  assert.equal(result.checks.at(-1)?.outcome, "INCONCLUSIVE");
});

test("no-mail domains are invalid while implicit MX fallback is risky", async () => {
  const noMail = await classifyEmailAddress("person@example.com", {
    resolveMx: async () => { throw Object.assign(new Error("No MX"), { code: "ENODATA" }); },
    hasAddress: async () => false,
  });
  assert.equal(noMail.status, ContactVerificationStatus.INVALID);
  assert.equal(noMail.reason, "NO_MAIL_ROUTING");

  const implicitMx = await classifyEmailAddress("person@example.com", {
    resolveMx: async () => { throw Object.assign(new Error("No MX"), { code: "ENODATA" }); },
    hasAddress: async () => true,
  });
  assert.equal(implicitMx.status, ContactVerificationStatus.RISKY);
  assert.equal(implicitMx.confidence, "LOW");
  assert.equal(implicitMx.reason, "IMPLICIT_MX_FALLBACK");
  assert.equal(implicitMx.checks.find(({ name }) => name === "MX")?.outcome, "INCONCLUSIVE");
});

test("temporary DNS failures are unknown rather than incorrectly invalid", async () => {
  const result = await classifyEmailAddress("person@example.com", {
    resolveMx: async () => { throw Object.assign(new Error("Resolver unavailable"), { code: "ESERVFAIL" }); },
    hasAddress: async () => { throw new Error("Address lookup should not run"); },
  });
  assert.equal(result.status, ContactVerificationStatus.UNKNOWN);
  assert.equal(result.reason, "DNS_TEMPORARILY_UNAVAILABLE");
});
