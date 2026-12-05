import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";

const DNS_TIMEOUT_MS = 4_000;

export type DnsCheckStatus = "configured" | "warning" | "missing" | "multiple" | "invalid" | "revoked" | "unavailable" | "selector_required";

export interface SenderDomainCheck {
  status: DnsCheckStatus;
  recordName: string;
  records: string[];
  message: string;
}

export interface SenderDomainDiagnostics {
  domain: string;
  checkedAt: string;
  spf: SenderDomainCheck;
  dkim: SenderDomainCheck;
  dmarc: SenderDomainCheck;
}

export interface TxtLookup {
  resolveTxt(name: string): Promise<string[][]>;
}

const systemTxtLookup: TxtLookup = {
  resolveTxt(name) {
    const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolver.cancel();
        reject(Object.assign(new Error("DNS lookup timed out"), { code: "ETIMEOUT" }));
      }, DNS_TIMEOUT_MS + 250);
      timer.unref();
      void resolver.resolveTxt(name).then(
        (records) => {
          clearTimeout(timer);
          resolve(records);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  },
};

function isMissing(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && ["ENODATA", "ENOTFOUND", "ENONAME", "ESRCH"].includes(String(error.code)));
}

export async function lookupTxtRecords(name: string, dns: TxtLookup = systemTxtLookup) {
  try {
    const answers = await dns.resolveTxt(name);
    return { status: "resolved" as const, records: answers.map((record) => record.join("")) };
  } catch (error) {
    return { status: isMissing(error) ? "missing" as const : "unavailable" as const, records: [] };
  }
}

function check(
  status: DnsCheckStatus,
  recordName: string,
  records: string[],
  message: string,
): SenderDomainCheck {
  return { status, recordName, records: records.slice(0, 10).map((value) => value.slice(0, 4_000)), message };
}

function inspectSpf(recordName: string, lookup: Awaited<ReturnType<typeof lookupTxtRecords>>) {
  const records = lookup.records.filter((record) => /^v=spf1(?:\s|$)/i.test(record.trim()));
  if (lookup.status === "unavailable") {
    return check("unavailable", recordName, [], "DNS could not be reached; retry the check.");
  }
  if (records.length > 1) {
    return check("multiple", recordName, records, "Multiple SPF records were found; publish one SPF policy.");
  }
  if (records.length === 0) {
    return check("missing", recordName, [], "No SPF policy was found for this sender domain.");
  }
  if (!/\s[~?+-]?all(?:\s|$)/i.test(records[0]!)) {
    return check("warning", recordName, records, "An SPF record was found without an all mechanism; unmatched senders may receive a neutral result.");
  }
  return check("configured", recordName, records, "An SPF policy was found. Confirm it authorizes your sending provider.");
}

function inspectDmarc(recordName: string, lookup: Awaited<ReturnType<typeof lookupTxtRecords>>) {
  const records = lookup.records.filter((record) => /^v=DMARC1(?:\s*;|$)/i.test(record.trim()));
  if (lookup.status === "unavailable") {
    return check("unavailable", recordName, [], "DNS could not be reached; retry the check.");
  }
  if (records.length > 1) {
    return check("multiple", recordName, records, "Multiple DMARC records were found; publish one DMARC policy.");
  }
  if (records.length === 0) {
    return check("missing", recordName, [], "No DMARC policy was found.");
  }
  const policy = records[0]!.match(/(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\s*(?:;|$)/i)?.[1];
  if (!policy) {
    return check("invalid", recordName, records, "The DMARC record is missing a valid p= policy.");
  }
  if (policy.toLowerCase() === "none") {
    return check("warning", recordName, records, "DMARC is in monitor-only mode; consider quarantine or reject after reviewing reports.");
  }
  return check("configured", recordName, records, `DMARC policy found: ${policy.toLowerCase()}.`);
}

function inspectDkim(recordName: string, lookup: Awaited<ReturnType<typeof lookupTxtRecords>>) {
  if (lookup.status === "unavailable") {
    return check("unavailable", recordName, [], "DNS could not be reached; retry the check.");
  }
  const records = lookup.records.filter((record) => /(?:^|;)\s*p\s*=/i.test(record));
  if (records.length === 0) {
    return check("missing", recordName, [], "No DKIM public-key record was found for this selector.");
  }
  const valid = records.filter((record) => {
    const version = record.match(/(?:^|;)\s*v\s*=\s*([^;\s]+)/i)?.[1];
    return (!version || version.toUpperCase() === "DKIM1")
      && /(?:^|;)\s*p\s*=\s*[^;\s]+/i.test(record);
  });
  if (valid.length === 1 && records.length === 1) {
    return check("configured", recordName, valid, "A DKIM public key was found. This check cannot verify the private key held by your provider.");
  }
  const revoked = records.some((record) => /(?:^|;)\s*p\s*=\s*(?:;|$)/i.test(record));
  return check(revoked ? "revoked" : "invalid", recordName, records, revoked
    ? "The DKIM selector is present but its public key is empty (revoked)."
    : "A DKIM TXT record was found, but it does not contain one valid DKIM key.");
}

export async function diagnoseSenderDomain(
  fromEmail: string,
  selector: string | undefined,
  dns: TxtLookup = systemTxtLookup,
): Promise<SenderDomainDiagnostics> {
  const domain = domainToASCII(fromEmail.slice(fromEmail.lastIndexOf("@") + 1).replace(/\.$/, "")).toLowerCase();
  const spfName = domain;
  const dmarcName = `_dmarc.${domain}`;
  const dkimName = selector ? `${selector}._domainkey.${domain}` : "";
  const [spfLookup, dmarcLookup, dkimLookup] = await Promise.all([
    lookupTxtRecords(spfName, dns),
    lookupTxtRecords(dmarcName, dns),
    selector ? lookupTxtRecords(dkimName, dns) : Promise.resolve({ status: "missing" as const, records: [] }),
  ]);
  return {
    domain,
    checkedAt: new Date().toISOString(),
    spf: inspectSpf(spfName, spfLookup),
    dkim: selector
      ? inspectDkim(dkimName, dkimLookup)
      : check("selector_required", "_domainkey." + domain, [], "Enter the DKIM selector supplied by your email provider."),
    dmarc: inspectDmarc(dmarcName, dmarcLookup),
  };
}
