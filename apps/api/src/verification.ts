import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { isIP } from "node:net";
import { ContactVerificationStatus } from "../generated/client/client.js";

const localPartPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const roleAddresses = new Set([
  "abuse", "admin", "billing", "careers", "contact", "hello", "hr", "info", "legal",
  "marketing", "no-reply", "noreply", "office", "postmaster", "privacy", "sales",
  "security", "support", "team", "webmaster",
]);
const disposableDomains = new Set([
  "10minutemail.com",
  "dispostable.com",
  "getnada.com",
  "guerrillamail.com",
  "maildrop.cc",
  "mailinator.com",
  "mintemail.com",
  "sharklasers.com",
  "temp-mail.org",
  "tempmail.com",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
]);
const providerRestrictedMxSuffixes = [
  ".google.com",
  ".googlemail.com",
  ".mail.protection.outlook.com",
  ".yahoodns.net",
  ".icloud.com",
  ".pphosted.com",
  ".mimecast.com",
  ".barracudanetworks.com",
];
const transientDnsErrors = new Set(["ECONNREFUSED", "EAI_AGAIN", "ESERVFAIL", "ETIMEOUT", "EREFUSED"]);

export type SmtpCheckStatus = "NOT_ATTEMPTED" | "PROVIDER_RESTRICTED" | "DISABLED_BY_POLICY";
export type VerificationConfidence = "HIGH" | "MEDIUM" | "LOW" | "INCONCLUSIVE";
export type VerificationCheckName = "SYNTAX" | "DNS" | "MX" | "SMTP";
export type VerificationCheckOutcome = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_CHECKED";

export interface VerificationCheck {
  [key: string]: string;
  name: VerificationCheckName;
  outcome: VerificationCheckOutcome;
  confidence: VerificationConfidence;
  detail: string;
}

export interface VerificationClassification {
  normalizedEmail: string | null;
  status: ContactVerificationStatus;
  confidence: VerificationConfidence;
  checks: VerificationCheck[];
  reason: string;
  mxHosts: string[];
  flags: string[];
  smtpCheckStatus: SmtpCheckStatus;
}

export interface VerificationDnsLookup {
  resolveMx(domain: string): Promise<Array<{ exchange: string; priority: number }>>;
  hasAddress(domain: string): Promise<boolean | null>;
}

type DnsError = Error & { code?: string };

export function normalizeEmailAddress(input: string): string | null {
  const value = input.normalize("NFC").trim();
  const separator = value.indexOf("@");
  if (separator <= 0 || separator !== value.lastIndexOf("@")) return null;

  const localPart = value.slice(0, separator);
  const rawDomain = value.slice(separator + 1).replace(/\.$/, "");
  const domain = domainToASCII(rawDomain).toLowerCase();
  if (
    localPart.length > 64
    || !localPartPattern.test(localPart)
    || localPart.startsWith(".")
    || localPart.endsWith(".")
    || localPart.includes("..")
    || isIP(domain) !== 0
    || domain.length > 253
    || domain.split(".").length < 2
    || domain.split(".").some((label) => (
      label.length < 1
      || label.length > 63
      || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ))
  ) {
    return null;
  }
  const normalized = `${localPart.toLowerCase()}@${domain}`;
  return Buffer.byteLength(normalized, "utf8") <= 254 ? normalized : null;
}

function isDisposableDomain(domain: string) {
  return [...disposableDomains].some((candidate) => (
    domain === candidate || domain.endsWith(`.${candidate}`)
  ));
}

function isRoleAddress(localPart: string) {
  return roleAddresses.has(localPart.split("+", 1)[0]!.toLowerCase());
}

function isProviderRestricted(mxHosts: string[]) {
  return mxHosts.some((host) => {
    const normalized = host.toLowerCase().replace(/\.$/, "");
    return providerRestrictedMxSuffixes.some((suffix) => normalized.endsWith(suffix))
      || normalized === "google.com"
      || normalized === "outlook.com"
      || normalized === "yahoo.com";
  });
}

async function resolveWithTimeout<T>(query: (resolver: Resolver) => Promise<T>): Promise<T> {
  let lastError: DnsError | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const resolver = new Resolver({ timeout: 2_000, tries: 1 });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        query(resolver),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            resolver.cancel();
            reject(Object.assign(new Error("DNS lookup timed out"), { code: "ETIMEOUT" }));
          }, 2_500);
        }),
      ]);
    } catch (error) {
      lastError = error as DnsError;
      if (!lastError.code || !transientDnsErrors.has(lastError.code) || attempt === 1) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError ?? new Error("DNS lookup failed");
}

async function hasAddressRecord(domain: string): Promise<boolean | null> {
  const outcomes = await Promise.allSettled([
    resolveWithTimeout((resolver) => resolver.resolve4(domain)),
    resolveWithTimeout((resolver) => resolver.resolve6(domain)),
  ]);
  if (outcomes.some((outcome) => outcome.status === "fulfilled" && outcome.value.length > 0)) return true;
  if (outcomes.some((outcome) => outcome.status === "rejected" && transientDnsErrors.has((outcome.reason as DnsError).code ?? ""))) {
    return null;
  }
  return false;
}

const systemDnsLookup: VerificationDnsLookup = {
  resolveMx: (domain) => resolveWithTimeout((resolver) => resolver.resolveMx(domain)),
  hasAddress: hasAddressRecord,
};

function result(
  normalizedEmail: string | null,
  status: ContactVerificationStatus,
  reason: string,
  options: {
    confidence: VerificationConfidence;
    checks: VerificationCheck[];
    mxHosts?: string[];
    flags?: string[];
    smtpCheckStatus?: SmtpCheckStatus;
  },
): VerificationClassification {
  return {
    normalizedEmail,
    status,
    confidence: options.confidence,
    checks: options.checks,
    reason,
    mxHosts: options.mxHosts ?? [],
    flags: options.flags ?? [],
    smtpCheckStatus: options.smtpCheckStatus ?? "NOT_ATTEMPTED",
  };
}

function check(
  name: VerificationCheckName,
  outcome: VerificationCheckOutcome,
  confidence: VerificationConfidence,
  detail: string,
): VerificationCheck {
  return { name, outcome, confidence, detail };
}

function syntaxOnlyChecks(syntaxPassed: boolean): VerificationCheck[] {
  return [
    check("SYNTAX", syntaxPassed ? "PASS" : "FAIL", "HIGH",
      syntaxPassed ? "Address syntax and normalization passed." : "Address syntax is malformed."),
    check("DNS", "NOT_CHECKED", "INCONCLUSIVE", "DNS lookup was not performed."),
    check("MX", "NOT_CHECKED", "INCONCLUSIVE", "Mail-routing lookup was not performed."),
    check("SMTP", "NOT_CHECKED", "INCONCLUSIVE", "Mailbox SMTP probing is disabled."),
  ];
}

function routingChecks(
  dns: VerificationCheck,
  mx: VerificationCheck,
  smtpOutcome: VerificationCheckOutcome = "NOT_CHECKED",
  smtpDetail = "Mailbox SMTP probing is disabled by policy.",
): VerificationCheck[] {
  return [
    check("SYNTAX", "PASS", "HIGH", "Address syntax and normalization passed."),
    dns,
    mx,
    check("SMTP", smtpOutcome, "INCONCLUSIVE", smtpDetail),
  ];
}

export async function classifyEmailAddress(
  input: string,
  dns: VerificationDnsLookup = systemDnsLookup,
): Promise<VerificationClassification> {
  const normalizedEmail = normalizeEmailAddress(input);
  if (!normalizedEmail) {
    return result(null, ContactVerificationStatus.INVALID, "INVALID_SYNTAX", {
      confidence: "HIGH",
      checks: syntaxOnlyChecks(false),
    });
  }

  const separator = normalizedEmail.lastIndexOf("@");
  const localPart = normalizedEmail.slice(0, separator);
  const domain = normalizedEmail.slice(separator + 1);
  const flags: string[] = [];
  const roleBased = isRoleAddress(localPart);
  const disposable = isDisposableDomain(domain);
  if (roleBased) flags.push("ROLE_BASED");
  if (disposable) flags.push("DISPOSABLE");

  let mxRecords;
  try {
    mxRecords = await dns.resolveMx(domain);
  } catch (error) {
    const code = (error as DnsError).code;
    if (code && !["ENODATA", "ENOTFOUND", "ENONAME"].includes(code)) {
      return result(normalizedEmail, ContactVerificationStatus.UNKNOWN, "DNS_TEMPORARILY_UNAVAILABLE", {
        confidence: "INCONCLUSIVE",
        checks: routingChecks(
          check("DNS", "INCONCLUSIVE", "INCONCLUSIVE", "DNS lookup failed or timed out."),
          check("MX", "INCONCLUSIVE", "INCONCLUSIVE", "Mail routing could not be established."),
        ),
        flags,
      });
    }
    const hasAddress = await dns.hasAddress(domain);
    if (hasAddress === null) {
      return result(normalizedEmail, ContactVerificationStatus.UNKNOWN, "DNS_TEMPORARILY_UNAVAILABLE", {
        confidence: "INCONCLUSIVE",
        checks: routingChecks(
          check("DNS", "INCONCLUSIVE", "INCONCLUSIVE", "DNS lookup failed or timed out."),
          check("MX", "INCONCLUSIVE", "INCONCLUSIVE", "Mail routing could not be established."),
        ),
        flags,
      });
    }
    if (!hasAddress) {
      return result(normalizedEmail, ContactVerificationStatus.INVALID, "NO_MAIL_ROUTING", {
        confidence: "HIGH",
        checks: routingChecks(
          check("DNS", "FAIL", "HIGH", "No usable domain address records were found."),
          check("MX", "FAIL", "HIGH", "No MX or implicit mail-routing records were found."),
        ),
        flags,
      });
    }
    flags.push("IMPLICIT_MX");
    const checks = routingChecks(
      check("DNS", "PASS", "HIGH", "Domain address records were found."),
      check("MX", "INCONCLUSIVE", "LOW", "No MX record; implicit-MX fallback is only a weak routing signal."),
    );
    if (disposable) {
      return result(normalizedEmail, ContactVerificationStatus.DISPOSABLE, "DISPOSABLE_DOMAIN", {
        confidence: "MEDIUM",
        checks,
        flags,
        smtpCheckStatus: "DISABLED_BY_POLICY",
      });
    }
    if (roleBased) {
      return result(normalizedEmail, ContactVerificationStatus.ROLE_BASED, "ROLE_BASED_ADDRESS", {
        confidence: "HIGH",
        checks,
        flags,
        smtpCheckStatus: "DISABLED_BY_POLICY",
      });
    }
    return result(normalizedEmail, ContactVerificationStatus.RISKY, "IMPLICIT_MX_FALLBACK", {
      confidence: "LOW",
      checks,
      flags,
      smtpCheckStatus: "DISABLED_BY_POLICY",
    });
  }

  const sortedRecords = mxRecords
    .filter(({ exchange }) => exchange !== ".")
    .sort((left, right) => left.priority - right.priority);
  if (sortedRecords.length === 0) {
    return result(normalizedEmail, ContactVerificationStatus.INVALID, "DOMAIN_REJECTS_EMAIL", {
      confidence: "HIGH",
      checks: routingChecks(
        check("DNS", "PASS", "HIGH", "Domain DNS lookup completed."),
        check("MX", "FAIL", "HIGH", "The domain explicitly has no mail exchanger."),
      ),
      flags,
    });
  }

  const mxHosts = [...new Set(sortedRecords.map(({ exchange }) => exchange.toLowerCase().replace(/\.$/, "")))].slice(0, 10);
  const providerRestricted = isProviderRestricted(mxHosts);
  if (providerRestricted) flags.push("PROVIDER_RESTRICTED");
  const smtpCheckStatus: SmtpCheckStatus = providerRestricted
    ? "PROVIDER_RESTRICTED"
    : "DISABLED_BY_POLICY";
  const checks = routingChecks(
    check("DNS", "PASS", "HIGH", "Domain DNS lookup completed."),
    check("MX", "PASS", "HIGH", "The domain publishes one or more mail exchangers."),
    providerRestricted ? "INCONCLUSIVE" : "NOT_CHECKED",
    providerRestricted
      ? "Provider restrictions prevent reliable mailbox validation."
      : "Mailbox SMTP probing is disabled by policy.",
  );

  if (disposable) {
    return result(normalizedEmail, ContactVerificationStatus.DISPOSABLE, "DISPOSABLE_DOMAIN", {
      confidence: "MEDIUM",
      checks,
      mxHosts,
      flags,
      smtpCheckStatus,
    });
  }
  if (roleBased) {
    return result(normalizedEmail, ContactVerificationStatus.ROLE_BASED, "ROLE_BASED_ADDRESS", {
      confidence: "HIGH",
      checks,
      mxHosts,
      flags,
      smtpCheckStatus,
    });
  }
  if (providerRestricted) {
    return result(normalizedEmail, ContactVerificationStatus.UNKNOWN, "PROVIDER_RESTRICTS_MAILBOX_CHECKS", {
      confidence: "INCONCLUSIVE",
      checks,
      mxHosts,
      flags,
      smtpCheckStatus,
    });
  }
  return result(normalizedEmail, ContactVerificationStatus.VALID, "DOMAIN_HAS_MX_MAILBOX_NOT_CHECKED", {
    confidence: "MEDIUM",
    checks,
    mxHosts,
    flags,
    smtpCheckStatus,
  });
}

export function unknownVerification(input: string, reason: string): VerificationClassification {
  const normalizedEmail = normalizeEmailAddress(input);
  return result(normalizedEmail, ContactVerificationStatus.UNKNOWN, reason, {
    confidence: "INCONCLUSIVE",
    checks: syntaxOnlyChecks(normalizedEmail !== null),
    smtpCheckStatus: "NOT_ATTEMPTED",
  });
}

export function unstartedVerification(reason: string): VerificationClassification {
  const checks = (["SYNTAX", "DNS", "MX", "SMTP"] as const).map((name) => (
    check(name, "NOT_CHECKED", "INCONCLUSIVE", "Verification processing did not start.")
  ));
  return result(null, ContactVerificationStatus.UNKNOWN, reason, {
    confidence: "INCONCLUSIVE",
    checks,
    smtpCheckStatus: "NOT_ATTEMPTED",
  });
}
