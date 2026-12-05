import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  OrganizationRole,
  SmtpTestStatus,
  SmtpTestType,
  type Prisma,
} from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { encryptSmtpCredentials } from "../smtp-credentials.js";
import { diagnoseSenderDomain, lookupTxtRecords } from "../domain-diagnostics.js";
import { writeAuditEvent } from "../audit-log.js";
import { getSmtpUsagePeriods } from "../smtp-quota.js";
import { isAllowedSmtpPort, isValidSmtpHost } from "../smtp-network.js";
import { createSenderDomainChallenge, matchesSenderDomainRecord } from "../sender-domain-verification.js";
import { getActiveSendingRestriction } from "../sending-governance.js";
import {
  sendSmtpTestEmail,
  testSmtpConnection,
  type SmtpFailureCategory,
  type SmtpConnectionSettings,
} from "../smtp-transport.js";

export const smtpConfigurationRouter = Router();

const smtpHostSchema = z.string()
  .trim()
  .min(1)
  .max(253)
  .transform((host) => host.toLowerCase().replace(/\.$/, ""))
  .refine(isValidSmtpHost, "Enter a hostname or IP address without a protocol or port");
const smtpPortSchema = z.number().int().min(1).max(65535)
  .refine((port) => isAllowedSmtpPort(port, config.SMTP_ALLOWED_PORTS), "SMTP port is blocked by the configured egress policy");

const credentialsSchema = z.object({
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(4096),
}).strict();

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  host: smtpHostSchema,
  port: smtpPortSchema,
  secure: z.boolean(),
  fromEmail: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  fromName: z.string().trim().max(120).nullable().optional(),
  replyTo: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).nullable().optional(),
  connectionTimeoutSeconds: z.number().int().min(1).max(25).default(8),
  isEnabled: z.boolean().default(true),
  isDefault: z.boolean().optional(),
  auth: credentialsSchema.optional(),
  dailySendLimit: z.number().int().min(0).max(1_000_000_000).default(0),
  monthlySendLimit: z.number().int().min(0).max(1_000_000_000).default(0),
  messagesPerSecond: z.number().int().min(1).max(5).default(5),
}).strict()
  .refine((value) => value.isDefault !== true || value.isEnabled, "A disabled SMTP configuration cannot be the default");

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  host: smtpHostSchema.optional(),
  port: smtpPortSchema.optional(),
  secure: z.boolean().optional(),
  fromEmail: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).optional(),
  fromName: z.string().trim().max(120).nullable().optional(),
  replyTo: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).nullable().optional(),
  connectionTimeoutSeconds: z.number().int().min(1).max(25).optional(),
  isEnabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  auth: credentialsSchema.nullable().optional(),
  dailySendLimit: z.number().int().min(0).max(1_000_000_000).optional(),
  monthlySendLimit: z.number().int().min(0).max(1_000_000_000).optional(),
  messagesPerSecond: z.number().int().min(1).max(5).optional(),
}).strict()
  .refine((value) => Object.keys(value).length > 0, "Provide at least one field to update")
  .refine(
    (value) => value.isDefault !== true || value.isEnabled !== false,
    "A disabled SMTP configuration cannot be the default",
  );

const testEmailSchema = z.object({
  recipient: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
}).strict();

const testRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "SMTP test limit reached; try again later" },
});
const diagnosticRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
});
const domainDiagnosticSchema = z.object({
  dkimSelector: z.string().trim().min(1).max(63).regex(/^[a-zA-Z0-9_-]+$/).optional(),
}).strict();

const latestTestSelection = {
  orderBy: { createdAt: "desc" as const },
  take: 1,
  select: {
    id: true,
    type: true,
    status: true,
    recipient: true,
    errorCategory: true,
    durationMs: true,
    createdAt: true,
  },
};

function currentUsageSelection() {
  const windows = getSmtpUsagePeriods(new Date());
  return {
    where: { periodStart: { in: windows.map(({ periodStart }) => periodStart) } },
    select: { periodType: true, sent: true, reserved: true },
  } as const;
}

function publicConfiguration(configuration: {
  id: string;
  organizationId: string;
  name: string;
  host: string;
  port: number;
  secure: boolean;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
  connectionTimeoutSeconds: number;
  isEnabled: boolean;
  isDefault: boolean;
  senderDomainVerifiedAt: Date | null;
  senderDomainVerificationTokenHash: string | null;
  senderDomainVerificationExpiresAt: Date | null;
  encryptedCredentials: string | null;
  dailySendLimit: number;
  monthlySendLimit: number;
  messagesPerSecond: number;
  sendUsage: Array<{ periodType: "DAILY" | "MONTHLY"; sent: number; reserved: number }>;
  createdAt: Date;
  updatedAt: Date;
  testResults: Array<{
    id: string;
    type: SmtpTestType;
    status: SmtpTestStatus;
    recipient: string | null;
    errorCategory: string | null;
    durationMs: number;
    createdAt: Date;
  }>;
}) {
  const {
    id,
    organizationId,
    name,
    host,
    port,
    secure,
    fromEmail,
    fromName,
    replyTo,
    connectionTimeoutSeconds,
    isEnabled,
    isDefault,
    senderDomainVerifiedAt,
    encryptedCredentials,
    dailySendLimit,
    monthlySendLimit,
    messagesPerSecond,
    sendUsage,
    createdAt,
    updatedAt,
    testResults,
  } = configuration;
  const dailyUsage = sendUsage.find(({ periodType }) => periodType === "DAILY");
  const monthlyUsage = sendUsage.find(({ periodType }) => periodType === "MONTHLY");
  return {
    id,
    organizationId,
    name,
    host,
    port,
    secure,
    fromEmail,
    fromName,
    replyTo,
    connectionTimeoutSeconds,
    isEnabled,
    isDefault,
    senderDomainVerifiedAt,
    dailySendLimit,
    monthlySendLimit,
    messagesPerSecond,
    createdAt,
    updatedAt,
    authConfigured: encryptedCredentials !== null,
    latestTest: configuration.testResults[0] ?? null,
    usage: {
      dailySent: dailyUsage?.sent ?? 0,
      dailyReserved: dailyUsage?.reserved ?? 0,
      monthlySent: monthlyUsage?.sent ?? 0,
      monthlyReserved: monthlyUsage?.reserved ?? 0,
    },
  };
}

function failureMessage(category: SmtpFailureCategory | null) {
  if (!category) return "SMTP test succeeded";
  const messages: Record<SmtpFailureCategory, string> = {
    authentication: "SMTP authentication failed.",
    dns: "The SMTP host could not be resolved.",
    timeout: "The SMTP server timed out.",
    tls: "TLS negotiation failed.",
    unsafe_destination: "The SMTP host resolves to a private or reserved address.",
    connection: "Could not connect to the SMTP server.",
    server: "The SMTP server rejected the test operation.",
  };
  return messages[category];
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

async function findOwnedConfiguration(id: string, organizationId: string) {
  return prisma.smtpConfiguration.findFirst({
    where: { id, organizationId },
    include: {
      testResults: latestTestSelection,
      sendUsage: currentUsageSelection(),
    },
  });
}

function connectionSettings(configuration: NonNullable<Awaited<ReturnType<typeof findOwnedConfiguration>>>): SmtpConnectionSettings {
  return {
    host: configuration.host,
    port: configuration.port,
    secure: configuration.secure,
    fromEmail: configuration.fromEmail,
    fromName: configuration.fromName,
    replyTo: configuration.replyTo,
    connectionTimeoutSeconds: configuration.connectionTimeoutSeconds,
    encryptedCredentials: configuration.encryptedCredentials,
  };
}

async function lockOrganizationDefaults(transaction: Prisma.TransactionClient, organizationId: string) {
  await transaction.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
}

async function clearOtherDefaults(
  transaction: Prisma.TransactionClient,
  organizationId: string,
  configurationId: string,
) {
  await transaction.smtpConfiguration.updateMany({
    where: { organizationId, id: { not: configurationId }, isDefault: true },
    data: { isDefault: false },
  });
}

async function saveTestResult(input: {
  configurationId: string;
  organizationId: string;
  type: SmtpTestType;
  recipient?: string;
  result: Awaited<ReturnType<typeof testSmtpConnection>>;
  actorUserId: string;
}) {
  const { result } = input;
  return prisma.$transaction(async (transaction) => {
    const saved = await transaction.smtpTestResult.create({
      data: {
        organizationId: input.organizationId,
        smtpConfigurationId: input.configurationId,
        type: input.type,
        status: result.status,
        recipient: input.recipient,
        errorCategory: result.errorCategory,
        durationMs: result.durationMs,
      },
      select: {
        id: true,
        type: true,
        status: true,
        recipient: true,
        errorCategory: true,
        durationMs: true,
        createdAt: true,
      },
    });
    await writeAuditEvent(transaction, {
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      action: input.type === SmtpTestType.CONNECTION ? "smtp.connection_tested" : "smtp.test_email_sent",
      entityType: "smtp_configuration",
      entityId: input.configurationId,
      metadata: { status: result.status, errorCategory: result.errorCategory },
    });
    return saved;
  });
}

smtpConfigurationRouter.use(
  authenticate,
  requireOrganization,
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
);

smtpConfigurationRouter.get("/", async (req, res) => {
  const configurations = await prisma.smtpConfiguration.findMany({
    where: { organizationId: req.auth!.organizationId },
    include: {
      testResults: latestTestSelection,
      sendUsage: currentUsageSelection(),
    },
    orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
  });
  res.json(configurations.map(publicConfiguration));
});

smtpConfigurationRouter.post("/", async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid SMTP configuration", details: parsed.error.flatten() });
    return;
  }
  const { auth, isDefault: requestedDefault, ...fields } = parsed.data;
  try {
    const configuration = await prisma.$transaction(async (transaction) => {
      const organizationId = req.auth!.organizationId!;
      await lockOrganizationDefaults(transaction, organizationId);
      const currentDefault = await transaction.smtpConfiguration.findFirst({
        where: { organizationId, isDefault: true },
        select: { id: true },
      });
      const isDefault = requestedDefault ?? (fields.isEnabled && !currentDefault);
      if (isDefault) {
        await transaction.smtpConfiguration.updateMany({
          where: { organizationId, isDefault: true },
          data: { isDefault: false },
        });
      }
      const created = await transaction.smtpConfiguration.create({
        data: {
          ...fields,
          organizationId,
          fromName: fields.fromName ?? null,
          replyTo: fields.replyTo ?? null,
          isDefault,
          encryptedCredentials: auth
            ? encryptSmtpCredentials(auth, config.SMTP_CREDENTIALS_ENCRYPTION_KEY)
            : null,
        },
      });
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "smtp.configuration_created",
        entityType: "smtp_configuration",
        entityId: created.id,
      });
      return transaction.smtpConfiguration.findUniqueOrThrow({
        where: { id: created.id },
        include: { testResults: latestTestSelection, sendUsage: currentUsageSelection() },
      });
    });
    res.status(201).json(publicConfiguration(configuration));
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "An SMTP configuration with this name already exists" });
      return;
    }
    throw error;
  }
});

smtpConfigurationRouter.get("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  const configuration = await findOwnedConfiguration(id.data, req.auth!.organizationId!);
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  res.json(publicConfiguration(configuration));
});

smtpConfigurationRouter.post("/:id/domain-diagnostics", diagnosticRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = domainDiagnosticSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid DKIM selector", details: parsed.error.flatten() });
    return;
  }
  const configuration = await findOwnedConfiguration(id.data, req.auth!.organizationId!);
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  const report = await diagnoseSenderDomain(configuration.fromEmail, parsed.data.dkimSelector);
  await writeAuditEvent(prisma, {
    organizationId: req.auth!.organizationId!,
    actorUserId: req.auth!.userId,
    action: "smtp.domain_diagnostics",
    entityType: "smtp_configuration",
    entityId: configuration.id,
    metadata: {
      domain: report.domain,
      dkimSelector: parsed.data.dkimSelector ?? null,
      spfStatus: report.spf.status,
      dkimStatus: report.dkim.status,
      dmarcStatus: report.dmarc.status,
    },
  });
  res.setHeader("cache-control", "no-store");
  res.json(report);
});

smtpConfigurationRouter.post("/:id/sender-domain-verification", diagnosticRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  const configuration = await findOwnedConfiguration(id.data, req.auth!.organizationId!);
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  if (configuration.senderDomainVerifiedAt) {
    res.status(409).json({ error: "This sender domain is already verified; change the sender address to verify a new identity" });
    return;
  }
  const domain = configuration.fromEmail.split("@").at(-1);
  if (!domain) throw new Error("SMTP sender address has no domain");
  const challenge = createSenderDomainChallenge();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await prisma.$transaction(async (transaction) => {
    await transaction.smtpConfiguration.update({
      where: { id: configuration.id },
      data: {
        senderDomainVerifiedAt: null,
        senderDomainVerificationTokenHash: challenge.tokenHash,
        senderDomainVerificationExpiresAt: expiresAt,
      },
    });
    await writeAuditEvent(transaction, {
      organizationId: req.auth!.organizationId!,
      actorUserId: req.auth!.userId,
      action: "smtp.sender_domain_verification_started",
      entityType: "smtp_configuration",
      entityId: configuration.id,
      metadata: { domain, expiresAt: expiresAt.toISOString() },
    });
  });
  res.setHeader("cache-control", "no-store");
  res.json({
    domain,
    recordName: `_mailerhub-verify.${domain}`,
    recordType: "TXT",
    recordValue: challenge.recordValue,
    expiresAt: expiresAt.toISOString(),
  });
});

smtpConfigurationRouter.post("/:id/sender-domain-verification/confirm", diagnosticRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  const configuration = await prisma.smtpConfiguration.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: {
      id: true,
      fromEmail: true,
      senderDomainVerificationTokenHash: true,
      senderDomainVerificationExpiresAt: true,
    },
  });
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  const tokenHash = configuration.senderDomainVerificationTokenHash;
  const expiresAt = configuration.senderDomainVerificationExpiresAt;
  if (!tokenHash || !expiresAt) {
    res.status(409).json({ error: "Start sender-domain verification before confirming DNS" });
    return;
  }
  if (expiresAt <= new Date()) {
    await prisma.smtpConfiguration.updateMany({
      where: { id: configuration.id, senderDomainVerificationTokenHash: tokenHash },
      data: {
        senderDomainVerificationTokenHash: null,
        senderDomainVerificationExpiresAt: null,
      },
    });
    res.status(410).json({ error: "Sender-domain verification expired; generate a new DNS record" });
    return;
  }
  const domain = configuration.fromEmail.split("@").at(-1);
  if (!domain) throw new Error("SMTP sender address has no domain");
  const recordName = `_mailerhub-verify.${domain}`;
  const dnsResult = await lookupTxtRecords(recordName);
  if (dnsResult.status === "unavailable") {
    res.status(503).json({ error: "DNS is temporarily unavailable; retry sender-domain verification" });
    return;
  }
  if (!matchesSenderDomainRecord(dnsResult.records, tokenHash)) {
    res.status(409).json({ error: "The sender-domain verification TXT record was not found or does not match" });
    return;
  }
  const verifiedAt = new Date();
  const verified = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.smtpConfiguration.updateMany({
      where: {
        id: configuration.id,
        organizationId: req.auth!.organizationId,
        senderDomainVerificationTokenHash: tokenHash,
        senderDomainVerificationExpiresAt: { gt: verifiedAt },
      },
      data: {
        senderDomainVerifiedAt: verifiedAt,
        senderDomainVerificationTokenHash: null,
        senderDomainVerificationExpiresAt: null,
      },
    });
    if (updated.count === 0) return false;
    await writeAuditEvent(transaction, {
      organizationId: req.auth!.organizationId!,
      actorUserId: req.auth!.userId,
      action: "smtp.sender_domain_verified",
      entityType: "smtp_configuration",
      entityId: configuration.id,
      metadata: { domain, verifiedAt: verifiedAt.toISOString() },
    });
    return true;
  });
  if (!verified) {
    res.status(409).json({ error: "Sender-domain verification changed; refresh and try again" });
    return;
  }
  res.json({ verified: true, domain, verifiedAt: verifiedAt.toISOString() });
});

smtpConfigurationRouter.patch("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = updateSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid SMTP configuration update", details: parsed.error.flatten() });
    return;
  }
  const existing = await prisma.smtpConfiguration.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true, isEnabled: true },
  });
  if (!existing) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  if (parsed.data.isEnabled === false && existing.isEnabled) {
    const activeCampaign = await prisma.campaign.findFirst({
      where: {
        smtpConfigurationId: existing.id,
        organizationId: req.auth!.organizationId,
        status: { in: ["SCHEDULED", "SENDING", "PAUSED"] },
      },
      select: { id: true },
    });
    if (activeCampaign) {
      res.status(409).json({ error: "Cancel scheduled, sending, or paused campaigns before disabling this SMTP account" });
      return;
    }
  }
  const { auth, ...fields } = parsed.data;
  try {
    const outcome = await prisma.$transaction(async (transaction) => {
      if (parsed.data.isDefault !== undefined || parsed.data.isEnabled === false) {
        await lockOrganizationDefaults(transaction, req.auth!.organizationId!);
      }
      const current = await transaction.smtpConfiguration.findFirst({
        where: { id: existing.id, organizationId: req.auth!.organizationId },
        select: { isEnabled: true, isDefault: true, fromEmail: true },
      });
      if (!current) return { kind: "missing" as const };
      if (parsed.data.isDefault === true && !(parsed.data.isEnabled ?? current.isEnabled)) {
        return { kind: "disabled-default" as const };
      }
      const needsDefaultReplacement = parsed.data.isEnabled === false && current.isDefault;
      if (parsed.data.isDefault) {
        await clearOtherDefaults(transaction, req.auth!.organizationId!, existing.id);
      }
      const fallbackDefault = needsDefaultReplacement
        ? await transaction.smtpConfiguration.findFirst({
            where: {
              organizationId: req.auth!.organizationId!,
              id: { not: existing.id },
              isEnabled: true,
            },
            orderBy: { createdAt: "asc" },
            select: { id: true },
          })
        : null;
      const updated = await transaction.smtpConfiguration.update({
        where: { id: existing.id },
        data: {
          ...fields,
          ...(fields.fromEmail && fields.fromEmail !== current.fromEmail
            ? {
                senderDomainVerifiedAt: null,
                senderDomainVerificationTokenHash: null,
                senderDomainVerificationExpiresAt: null,
              }
            : {}),
          ...(needsDefaultReplacement ? { isDefault: false } : {}),
          ...(Object.hasOwn(parsed.data, "auth")
            ? {
                encryptedCredentials: auth
                  ? encryptSmtpCredentials(auth, config.SMTP_CREDENTIALS_ENCRYPTION_KEY)
                  : null,
              }
            : {}),
        },
      });
      if (fallbackDefault) {
        await transaction.smtpConfiguration.update({
          where: { id: fallbackDefault.id },
          data: { isDefault: true },
        });
      }
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "smtp.configuration_updated",
        entityType: "smtp_configuration",
        entityId: updated.id,
        metadata: {
          changedFields: Object.keys(parsed.data).filter((field) => field !== "auth").join(","),
          credentialsChanged: Object.hasOwn(parsed.data, "auth"),
        },
      });
      const configuration = await transaction.smtpConfiguration.findUniqueOrThrow({
        where: { id: updated.id },
        include: { testResults: latestTestSelection, sendUsage: currentUsageSelection() },
      });
      return { kind: "updated" as const, configuration };
    });
    if (outcome.kind === "missing") {
      res.status(404).json({ error: "SMTP configuration not found" });
      return;
    }
    if (outcome.kind === "disabled-default") {
      res.status(409).json({ error: "Enable this SMTP configuration before setting it as the default" });
      return;
    }
    res.json(publicConfiguration(outcome.configuration));
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "An SMTP configuration with this name already exists" });
      return;
    }
    throw error;
  }
});

smtpConfigurationRouter.delete("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  const deleted = await prisma.$transaction(async (transaction) => {
    await lockOrganizationDefaults(transaction, req.auth!.organizationId!);
    const existing = await transaction.smtpConfiguration.findFirst({
      where: { id: id.data, organizationId: req.auth!.organizationId },
      select: { id: true, isDefault: true },
    });
    if (!existing) return { count: 0, conflict: false };
    const activeCampaign = await transaction.campaign.findFirst({
      where: {
        smtpConfigurationId: id.data,
        organizationId: req.auth!.organizationId,
        status: { in: ["SCHEDULED", "SENDING", "PAUSED"] },
      },
      select: { id: true },
    });
    if (activeCampaign) return { count: 0, conflict: true };
    const result = await transaction.smtpConfiguration.deleteMany({
      where: { id: id.data, organizationId: req.auth!.organizationId },
    });
    if (result.count > 0) {
      if (existing.isDefault) {
        const fallback = await transaction.smtpConfiguration.findFirst({
          where: { organizationId: req.auth!.organizationId, isEnabled: true },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        if (fallback) {
          await transaction.smtpConfiguration.update({
            where: { id: fallback.id },
            data: { isDefault: true },
          });
        }
      }
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "smtp.configuration_deleted",
        entityType: "smtp_configuration",
        entityId: id.data,
      });
    }
    return { count: result.count, conflict: false };
  }, { isolationLevel: "Serializable" });
  if (deleted.conflict) {
    res.status(409).json({ error: "Cancel scheduled, sending, or paused campaigns before deleting this SMTP account" });
    return;
  }
  if (deleted.count === 0) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  res.status(204).end();
});

smtpConfigurationRouter.post("/:id/test-connection", testRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  const configuration = await findOwnedConfiguration(id.data, req.auth!.organizationId!);
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  const result = await testSmtpConnection(connectionSettings(configuration));
  const testResult = await saveTestResult({
    configurationId: configuration.id,
    organizationId: req.auth!.organizationId!,
    type: SmtpTestType.CONNECTION,
    result,
    actorUserId: req.auth!.userId,
  });
  res.json({ ...testResult, message: failureMessage(result.errorCategory) });
});

smtpConfigurationRouter.post("/:id/test-email", testRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = testEmailSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid SMTP configuration id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "A valid test recipient email is required" });
    return;
  }
  const restriction = await getActiveSendingRestriction(prisma, req.auth!.organizationId!);
  if (restriction) {
    res.status(423).json({
      error: restriction.reason,
      sendingRestrictedUntil: restriction.until.toISOString(),
    });
    return;
  }
  const configuration = await findOwnedConfiguration(id.data, req.auth!.organizationId!);
  if (!configuration) {
    res.status(404).json({ error: "SMTP configuration not found" });
    return;
  }
  if (!configuration.isEnabled) {
    res.status(409).json({ error: "Enable this SMTP account before sending a test email" });
    return;
  }
  const result = await sendSmtpTestEmail(connectionSettings(configuration), parsed.data.recipient);
  const testResult = await saveTestResult({
    configurationId: configuration.id,
    organizationId: req.auth!.organizationId!,
    type: SmtpTestType.EMAIL,
    recipient: parsed.data.recipient,
    result,
    actorUserId: req.auth!.userId,
  });
  res.json({ ...testResult, message: failureMessage(result.errorCategory) });
});
