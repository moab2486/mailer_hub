import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  ContactVerificationStatus,
  OrganizationRole,
  Prisma,
  VerificationJobStatus,
} from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import {
  createAndQueueVerificationJob,
  VerificationContactsChangedError,
  VerificationQueueUnavailableError,
} from "../verification-jobs.js";

export const verificationRouter = Router();

const MAX_CONTACTS_PER_JOB = 10_000;
const requestSchema = z.object({
  all: z.boolean().optional(),
  listId: z.string().uuid().optional(),
  contactIds: z.array(z.string().uuid()).min(1).max(MAX_CONTACTS_PER_JOB).optional(),
}).strict()
  .refine((value) => new Set(value.contactIds ?? []).size === (value.contactIds ?? []).length, "Contact ids must be unique")
  .refine(
    ({ all, listId, contactIds }) => [all === true, Boolean(listId), Boolean(contactIds)].filter(Boolean).length === 1,
    "Choose exactly one verification scope: all contacts, a mailing list, or selected contact ids",
  );

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
const settingsSchema = z.object({
  freshnessDays: z.number().int().min(0).max(3650),
}).strict();

const createRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Verification queue limit reached; try again later" },
});

const jobSelection = {
  id: true,
  status: true,
  totalCount: true,
  processedCount: true,
  validCount: true,
  invalidCount: true,
  riskyCount: true,
  unknownCount: true,
  disposableCount: true,
  catchAllCount: true,
  roleBasedCount: true,
  failureMessage: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
} as const;

function publicJob(job: {
  id: string;
  status: VerificationJobStatus;
  totalCount: number;
  processedCount: number;
  validCount: number;
  invalidCount: number;
  riskyCount: number;
  unknownCount: number;
  disposableCount: number;
  catchAllCount: number;
  roleBasedCount: number;
  failureMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
}) {
  return {
    ...job,
    progressPercent: job.totalCount === 0 ? 100 : Math.floor((job.processedCount / job.totalCount) * 100),
  };
}

function csvCell(value: string) {
  const safe = /^[\u0000-\u0020]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

verificationRouter.use(authenticate, requireOrganization);

verificationRouter.get("/", async (req, res) => {
  const parsed = pageSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid verification job filters", details: parsed.error.flatten() });
    return;
  }
  const where = { organizationId: req.auth!.organizationId };
  const [jobs, total] = await Promise.all([
    prisma.verificationJob.findMany({
      where,
      select: jobSelection,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.verificationJob.count({ where }),
  ]);
  res.json({ items: jobs.map(publicJob), total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

verificationRouter.get("/summary", async (req, res) => {
  const grouped = await prisma.contact.groupBy({
    by: ["verificationStatus"],
    where: { organizationId: req.auth!.organizationId, verifiedAt: { not: null } },
    _count: { _all: true },
  });
  const counts = new Map(grouped.map(({ verificationStatus, _count }) => [verificationStatus, _count._all]));
  const totalVerified = grouped.reduce((total, { _count }) => total + _count._all, 0);
  const valid = counts.get(ContactVerificationStatus.VALID) ?? 0;
  res.json({
    totalVerified,
    valid,
    invalid: counts.get(ContactVerificationStatus.INVALID) ?? 0,
    risky: counts.get(ContactVerificationStatus.RISKY) ?? 0,
    unknown: counts.get(ContactVerificationStatus.UNKNOWN) ?? 0,
    disposable: counts.get(ContactVerificationStatus.DISPOSABLE) ?? 0,
    catchAll: counts.get(ContactVerificationStatus.CATCH_ALL) ?? 0,
    roleBased: counts.get(ContactVerificationStatus.ROLE_BASED) ?? 0,
    successRate: totalVerified === 0 ? 0 : Math.round((valid / totalVerified) * 10_000) / 100,
  });
});

verificationRouter.get("/settings", async (req, res) => {
  const organization = await prisma.organization.findUnique({
    where: { id: req.auth!.organizationId },
    select: { verificationFreshnessDays: true },
  });
  if (!organization) {
    res.status(404).json({ error: "Organization not found" });
    return;
  }
  res.json({ freshnessDays: organization.verificationFreshnessDays });
});

verificationRouter.patch(
  "/settings",
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
  async (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid verification settings", details: parsed.error.flatten() });
      return;
    }
    const organization = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.organization.update({
        where: { id: req.auth!.organizationId! },
        data: { verificationFreshnessDays: parsed.data.freshnessDays },
        select: { id: true, verificationFreshnessDays: true },
      });
      await writeAuditEvent(transaction, {
        organizationId: updated.id,
        actorUserId: req.auth!.userId,
        action: "verification.freshness_updated",
        entityType: "organization",
        entityId: updated.id,
        metadata: { freshnessDays: updated.verificationFreshnessDays },
      });
      return updated;
    });
    res.json({ freshnessDays: organization.verificationFreshnessDays });
  },
);

verificationRouter.post(
  "/",
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER),
  createRateLimit,
  async (req, res) => {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid verification request", details: parsed.error.flatten() });
      return;
    }

    const organizationId = req.auth!.organizationId!;
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { verificationFreshnessDays: true },
    });
    if (!organization) {
      res.status(404).json({ error: "Organization not found" });
      return;
    }
    const needsVerification: Prisma.ContactWhereInput = {
      verificationJobId: null,
      ...(organization.verificationFreshnessDays === 0
        ? {}
        : {
            OR: [
              { verifiedAt: null },
              { verifiedAt: { lt: new Date(Date.now() - organization.verificationFreshnessDays * 86_400_000) } },
            ],
          }),
    };
    let contacts: Array<{ id: string; email: string }>;
    if (parsed.data.listId) {
      const list = await prisma.contactList.findFirst({
        where: { id: parsed.data.listId, organizationId },
        select: { id: true },
      });
      if (!list) {
        res.status(404).json({ error: "Mailing list not found" });
        return;
      }
      contacts = await prisma.contact.findMany({
        where: {
          organizationId,
          listMemberships: { some: { listId: list.id } },
          ...needsVerification,
        },
        select: { id: true, email: true },
        take: MAX_CONTACTS_PER_JOB + 1,
        orderBy: { id: "asc" },
      });
      if (contacts.length > MAX_CONTACTS_PER_JOB) {
        res.status(413).json({ error: `A verification job may include at most ${MAX_CONTACTS_PER_JOB} contacts` });
        return;
      }
    } else {
      contacts = await prisma.contact.findMany({
        where: {
          organizationId,
          ...(parsed.data.contactIds ? { id: { in: parsed.data.contactIds } } : {}),
          ...needsVerification,
        },
        select: { id: true, email: true },
        take: MAX_CONTACTS_PER_JOB + 1,
        orderBy: { id: "asc" },
      });
      if (contacts.length > MAX_CONTACTS_PER_JOB) {
        res.status(413).json({ error: `A verification job may include at most ${MAX_CONTACTS_PER_JOB} contacts` });
        return;
      }
    }
    if (contacts.length === 0) {
      res.status(200).json({ job: null, message: "No contacts need verification; selected contacts have fresh results or are already being processed." });
      return;
    }

    let job: { id: string };
    try {
      job = await createAndQueueVerificationJob({
        organizationId,
        contacts,
        needsVerification,
      });
    } catch (error) {
      if (error instanceof VerificationContactsChangedError) {
        res.status(409).json({ error: "Some contacts were queued or verified by another request; refresh and try again." });
        return;
      }
      if (error instanceof VerificationQueueUnavailableError) {
        req.log.error({ err: error }, "Could not queue contact verification");
        res.status(503).json({ error: "Could not queue verification; try again later" });
        return;
      }
      req.log.error({ err: error }, "Could not create contact verification job");
      res.status(503).json({ error: "Could not create verification job; try again later" });
      return;
    }

    const queued = await prisma.verificationJob.findUnique({
      where: { id: job.id },
      select: jobSelection,
    });
    if (!queued) throw new Error("Queued verification job could not be loaded");
    res.status(202).json({ job: publicJob(queued) });
  },
);

verificationRouter.get("/:id/results.csv", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid verification job id" });
    return;
  }
  const job = await prisma.verificationJob.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true },
  });
  if (!job) {
    res.status(404).json({ error: "Verification job not found" });
    return;
  }
  const results = await prisma.verificationResult.findMany({
    where: { jobId: job.id },
    orderBy: [{ email: "asc" }, { id: "asc" }],
    select: {
      email: true,
      status: true,
      confidence: true,
      checks: true,
      reason: true,
      mxHosts: true,
      flags: true,
      smtpCheckStatus: true,
      completedAt: true,
    },
  });
  const rows = [
    ["email", "classification", "confidence", "checks", "reason", "mx_hosts", "flags", "smtp_check_status", "completed_at"],
    ...results.map((result) => [
      result.email,
      result.status,
      result.confidence,
      JSON.stringify(result.checks),
      result.reason ?? "",
      result.mxHosts.join(";"),
      result.flags.join(";"),
      result.smtpCheckStatus,
      result.completedAt?.toISOString() ?? "",
    ]),
  ];
  res
    .type("text/csv")
    .set("Content-Disposition", `attachment; filename="verification-${job.id}.csv"`)
    .send(rows.map((row) => row.map(csvCell).join(",")).join("\r\n"));
});

verificationRouter.get("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid verification job id" });
    return;
  }
  const job = await prisma.verificationJob.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: jobSelection,
  });
  if (!job) {
    res.status(404).json({ error: "Verification job not found" });
    return;
  }
  res.json(publicJob(job));
});
