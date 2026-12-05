import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseSenderDomain, lookupTxtRecords, type TxtLookup } from "../src/domain-diagnostics.js";

function dnsRecords(records: Record<string, string[][]>): TxtLookup {
  return {
    async resolveTxt(name) {
      const result = records[name];
      if (!result) throw Object.assign(new Error("No records"), { code: "ENODATA" });
      return result;
    },
  };
}

test("sender-domain diagnostics identify SPF, DKIM, and DMARC configuration", async () => {
  const report = await diagnoseSenderDomain("news@example.com", "mailer", dnsRecords({
    "example.com": [["v=spf1 include:send.example.net -all"]],
    "_dmarc.example.com": [["v=DMARC1; p=reject; rua=mailto:dmarc@example.com"]],
    "mailer._domainkey.example.com": [["v=DKIM1; k=rsa; p=publickey"]],
  }));
  assert.equal(report.domain, "example.com");
  assert.equal(report.spf.status, "configured");
  assert.equal(report.dkim.status, "configured");
  assert.equal(report.dmarc.status, "configured");
});

test("sender-domain diagnostics flag multiple SPF records and missing DKIM selectors", async () => {
  const report = await diagnoseSenderDomain("news@example.com", undefined, dnsRecords({
    "example.com": [["v=spf1 -all"], ["v=spf1 include:send.example.net ~all"]],
    "_dmarc.example.com": [["v=DMARC1; p=none"]],
  }));
  assert.equal(report.spf.status, "multiple");
  assert.equal(report.dkim.status, "selector_required");
  assert.equal(report.dmarc.status, "warning");
});

test("sender-domain diagnostics distinguish valid monitor-only policies from invalid records", async () => {
  const report = await diagnoseSenderDomain("news@example.com", undefined, dnsRecords({
    "example.com": [["v=spf1 include:send.example.net"]],
    "_dmarc.example.com": [["v=DMARC1; p=none"]],
  }));
  assert.equal(report.spf.status, "warning");
  assert.equal(report.dmarc.status, "warning");
});

test("sender-domain diagnostics distinguish revoked DKIM keys and unavailable DNS", async () => {
  const revoked = await diagnoseSenderDomain("news@example.com", "mailer", dnsRecords({
    "mailer._domainkey.example.com": [["v=DKIM1; p="]],
  }));
  assert.equal(revoked.dkim.status, "revoked");

  const unavailable = await diagnoseSenderDomain("news@example.com", undefined, {
    async resolveTxt() {
      throw Object.assign(new Error("Resolver unavailable"), { code: "ETIMEOUT" });
    },
  });
  assert.equal(unavailable.spf.status, "unavailable");
  assert.equal(unavailable.dmarc.status, "unavailable");
});

test("bounded TXT lookup distinguishes missing records from unavailable DNS", async () => {
  const missing = await lookupTxtRecords("missing.example.com", dnsRecords({}));
  assert.equal(missing.status, "missing");
  assert.deepEqual(missing.records, []);

  const unavailable = await lookupTxtRecords("unavailable.example.com", {
    async resolveTxt() {
      throw Object.assign(new Error("Resolver unavailable"), { code: "ETIMEOUT" });
    },
  });
  assert.equal(unavailable.status, "unavailable");
});
