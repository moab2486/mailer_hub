import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  CampaignDeliveryStatus,
  CampaignStatus,
  CampaignRecipientStatus,
  OrganizationRole,
  Prisma,
  VerificationJobStatus,
} from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import { finalizeInterruptedSmtpReservations } from "../smtp-quota.js";
import {
  resolveEmailTemplateContent,
  validateEmailTemplate,
  validateInlineImageAttachments,
} from "../email-templates.js";
import { STALE_SEND_CLAIM_MS } from "../delivery-utils.js";
import { campaignQueuePriority, enqueueCampaign } from "../campaign-queue.js";
import { snapshotTemplateAttachment, toSmtpAttachment } from "../template-attachments.js";
import {
  buildCampaignAudienceWhere,
  campaignAudienceSqlWhere,
  campaignSegmentSchema,
  parseCampaignSegment,
} from "../campaign-audience.js";
import {
  completeCampaignVerificationIfIdle,
  createAndQueueVerificationJob,
  VerificationContactsChangedError,
  VerificationQueueUnavailableError,
} from "../verification-jobs.js";
import { sendTestEmail } from "../test-email.js";
import { type SmtpConnectionSettings } from "../smtp-transport.js";
import { getActiveSendingRestriction } from "../sending-governance.js";

export const campaignRouter = Router();

const draftSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  emailTemplateId: z.string().uuid(),
  smtpConfigurationId: z.string().uuid(),
  listIds: z.array(z.string().uuid()).min(1).max(100).optional()
    .refine((ids) => new Set(ids ?? []).size === (ids ?? []).length, "Mailing lists must be unique"),
  segment: campaignSegmentSchema.optional(),
  senderName: z.string()
    .trim()
    .max(120)
    .refine((value) => !/[\r\n]/.test(value), "Sender name cannot contain line breaks")
    .nullable()
    .optional(),
  replyTo: z.string().trim().email().max(320).nullable().optional(),
  trackOpens: z.boolean().default(false),
  trackClicks: z.boolean().default(false),
}).strict()
  .refine(
    ({ listIds, segment }) => Boolean(listIds?.length) !== Boolean(segment),
    "Choose mailing lists or one contact segment",
  );

const scheduleSchema = z.object({
  scheduledAt: z.string().datetime({ offset: true }),
  confirmLawfulAcquisition: z.literal(true),
}).strict();
const submitSchema = z.object({
  confirmLawfulAcquisition: z.literal(true),
}).strict();

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
const testSendSchema = z.object({
  recipient: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
}).strict();

const campaignTestRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Campaign test-send limit reached; try again later" },
});
const campaignVerificationRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Campaign verification limit reached; try again later" },
});

const MAX_CONTACTS_PER_VERIFICATION_JOB = 10_000;
const DEFAULT_VERIFICATION_FRESHNESS_DAYS = 30;

const campaignSelection = {
  id: true,
  emailTemplateId: true,
  name: true,
  description: true,
  status: true,
  subject: true,
  senderName: true,
  replyTo: true,
  trackOpens: true,
  trackClicks: true,
  segmentFilter: true,
  totalCount: true,
  sentCount: true,
  failedCount: true,
  skippedCount: true,
  excludedInvalidCount: true,
  excludedSuppressedCount: true,
  excludedUnverifiedCount: true,
  excludedConsentCount: true,
  failureMessage: true,
  scheduledAt: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
  audienceLists: { select: { listId: true, listName: true } },
} as const;

async function blockRestrictedSending(
  organizationId: string,
  res: import("express").Response,
) {
  const restriction = await getActiveSendingRestriction(prisma, organizationId);
  if (!restriction) return false;
  res.status(423).json({
    error: restriction.reason,
    sendingRestrictedUntil: restriction.until.toISOString(),
  });
  return true;
}

async function blockUnverifiedSenderDomain(
  smtpConfigurationId: string | null,
  organizationId: string,
  res: import("express").Response,
) {
  const configuration = smtpConfigurationId
    ? await prisma.smtpConfiguration.findFirst({
        where: { id: smtpConfigurationId, organizationId },
        select: { senderDomainVerifiedAt: true },
      })
    : null;
  if (configuration?.senderDomainVerifiedAt) return false;
  res.status(409).json({ error: "Verify control of the SMTP sender domain before scheduling or submitting this campaign" });
  return true;
}

campaignRouter.use(
  authenticate,
  requireOrganization,
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
);

campaignRouter.get("/", async (req, res) => {
  const parsed = pageSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid campaign filters", details: parsed.error.flatten() });
    return;
  }
  const where = { organizationId: req.auth!.organizationId };
  const [items, total] = await Promise.all([
    prisma.campaign.findMany({
      where,
      select: campaignSelection,
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.campaign.count({ where }),
  ]);
  res.json({ items, total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

campaignRouter.post("/", async (req, res) => {
  const parsed = draftSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid campaign draft", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const listIds = parsed.data.listIds ?? [];
  const [template, smtp, lists] = await Promise.all([
    prisma.emailTemplate.findFirst({
      where: { id: parsed.data.emailTemplateId, organizationId },
      include: { attachments: true },
    }),
    prisma.smtpConfiguration.findFirst({
      where: { id: parsed.data.smtpConfigurationId, organizationId, isEnabled: true },
      select: { id: true },
    }),
    prisma.contactList.findMany({
      where: { id: { in: listIds }, organizationId },
      select: { id: true, name: true },
    }),
  ]);
  if (!template) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  if (!smtp) {
    res.status(404).json({ error: "SMTP account not found" });
    return;
  }
  if (lists.length !== listIds.length) {
    res.status(404).json({ error: "One or more mailing lists were not found" });
    return;
  }
  const content = resolveEmailTemplateContent(template);
  const issues = [
    ...validateEmailTemplate(content),
    ...validateInlineImageAttachments(content.htmlContent, template.attachments),
  ];
  if (issues.length > 0) {
    res.status(400).json({ error: "Fix template validation issues before creating a campaign", issues });
    return;
  }

  const campaign = await prisma.$transaction(async (transaction) => {
    const created = await transaction.campaign.create({
      data: {
        organizationId,
        emailTemplateId: template.id,
        smtpConfigurationId: smtp.id,
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        segmentFilter: parsed.data.segment
          ? parsed.data.segment as Prisma.InputJsonValue
          : Prisma.DbNull,
        subject: content.subject,
        htmlContent: content.htmlContent,
        textContent: content.textContent,
        attachments: {
          create: template.attachments.map(snapshotTemplateAttachment),
        },
        senderName: parsed.data.senderName ?? null,
        replyTo: parsed.data.replyTo?.toLowerCase() ?? null,
        trackOpens: parsed.data.trackOpens,
        trackClicks: parsed.data.trackClicks,
        audienceLists: {
          create: lists.map(({ id: listId, name: listName }) => ({ listId, listName })),
        },
      },
      select: campaignSelection,
    });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "campaign.created",
      entityType: "campaign",
      entityId: created.id,
    });
    return created;
  });
  res.status(201).json(campaign);
});

campaignRouter.get("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const [campaign, recentRecipients, deliveryGroups] = await Promise.all([
    prisma.campaign.findFirst({
      where: { id: id.data, organizationId },
      select: {
        ...campaignSelection,
        smtpConfigurationId: true,
        htmlContent: true,
        textContent: true,
        recipients: {
          select: {
            id: true,
            email: true,
            status: true,
            deliveryStatus: true,
            deliveryAttempts: true,
            openCount: true,
            clickCount: true,
            failureMessage: true,
            sentAt: true,
            smtpAttempts: {
              select: {
                attemptNumber: true,
                status: true,
                responseCode: true,
                errorCategory: true,
                responseText: true,
                startedAt: true,
              },
              orderBy: { attemptNumber: "desc" },
            },
          },
          orderBy: [{ sentAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
          take: 20,
        },
      },
    }),
    prisma.campaignRecipient.groupBy({
      by: ["status"],
      where: { campaignId: id.data, campaign: { organizationId } },
      _count: { _all: true },
    }),
    prisma.campaignRecipient.groupBy({
      by: ["deliveryStatus"],
      where: { campaignId: id.data, campaign: { organizationId } },
      _count: { _all: true },
    }),
  ]);
  if (!campaign) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }
  res.json({
    ...campaign,
    recipientCounts: Object.fromEntries(recentRecipients.map(({ status, _count }) => [status, _count._all])),
    deliveryCounts: Object.fromEntries(deliveryGroups.map(({ deliveryStatus, _count }) => [deliveryStatus, _count._all])),
  });
});

campaignRouter.get("/:id/recipients/:recipientId/events", async (req, res) => {
  const campaignId = z.string().uuid().safeParse(req.params.id);
  const recipientId = z.string().uuid().safeParse(req.params.recipientId);
  const page = pageSchema.safeParse({ page: req.query.page, pageSize: req.query.pageSize });
  if (!campaignId.success || !recipientId.success || !page.success) {
    res.status(400).json({ error: "Invalid recipient event history filters" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const recipient = await prisma.campaignRecipient.findFirst({
    where: {
      id: recipientId.data,
      campaignId: campaignId.data,
      campaign: { organizationId },
    },
    select: { id: true },
  });
  if (!recipient) {
    res.status(404).json({ error: "Campaign recipient not found" });
    return;
  }
  const where = { recipientId: recipient.id };
  const [total, events] = await Promise.all([
    prisma.campaignRecipientEvent.count({ where }),
    prisma.campaignRecipientEvent.findMany({
      where,
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      skip: (page.data.page - 1) * page.data.pageSize,
      take: page.data.pageSize,
      select: { id: true, eventType: true, occurredAt: true, url: true },
    }),
  ]);
  res.json({ items: events, total, page: page.data.page, pageSize: page.data.pageSize });
});

campaignRouter.patch("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = draftSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid campaign draft", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const listIds = parsed.data.listIds ?? [];
  const [existing, template, smtp, lists] = await Promise.all([
    prisma.campaign.findFirst({
      where: { id: id.data, organizationId },
      select: { id: true, status: true, executionGeneration: true, verificationGeneration: true },
    }),
    prisma.emailTemplate.findFirst({
      where: { id: parsed.data.emailTemplateId, organizationId },
      include: { attachments: true },
    }),
    prisma.smtpConfiguration.findFirst({
      where: { id: parsed.data.smtpConfigurationId, organizationId, isEnabled: true },
      select: { id: true },
    }),
    prisma.contactList.findMany({
      where: { id: { in: listIds }, organizationId },
      select: { id: true, name: true },
    }),
  ]);
  if (!existing) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }
  if (
    existing.status !== CampaignStatus.DRAFT
    && existing.status !== CampaignStatus.READY
    && existing.status !== CampaignStatus.PENDING_VERIFICATION
  ) {
    res.status(409).json({ error: "Only draft, pending-verification, or ready campaigns can be edited" });
    return;
  }
  if (!template || !smtp || lists.length !== listIds.length) {
    res.status(404).json({ error: "Template, SMTP account, or mailing list not found" });
    return;
  }
  const content = resolveEmailTemplateContent(template);
  const issues = [
    ...validateEmailTemplate(content),
    ...validateInlineImageAttachments(content.htmlContent, template.attachments),
  ];
  if (issues.length > 0) {
    res.status(400).json({ error: "Fix template validation issues before saving the campaign", issues });
    return;
  }

  const campaign = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.campaign.updateMany({
      where: {
        id: existing.id,
        status: existing.status,
        executionGeneration: existing.executionGeneration,
        verificationGeneration: existing.verificationGeneration,
      },
      data: {
        status: CampaignStatus.DRAFT,
        verificationDispatchComplete: false,
        verificationGeneration: { increment: 1 },
        scheduledAt: null,
        failureMessage: null,
        executionGeneration: { increment: 1 },
        emailTemplateId: template.id,
        smtpConfigurationId: smtp.id,
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        segmentFilter: parsed.data.segment
          ? parsed.data.segment as Prisma.InputJsonValue
          : Prisma.DbNull,
        subject: content.subject,
        htmlContent: content.htmlContent,
        textContent: content.textContent,
        senderName: parsed.data.senderName ?? null,
        replyTo: parsed.data.replyTo?.toLowerCase() ?? null,
        trackOpens: parsed.data.trackOpens,
        trackClicks: parsed.data.trackClicks,
      },
    });
    if (updated.count === 0) return null;
    await transaction.campaignList.deleteMany({ where: { campaignId: existing.id } });
    if (lists.length > 0) {
      await transaction.campaignList.createMany({
        data: lists.map(({ id: listId, name: listName }) => ({
          campaignId: existing.id,
          listId,
          listName,
        })),
      });
    }
    await transaction.campaignAttachment.deleteMany({ where: { campaignId: existing.id } });
    if (template.attachments.length > 0) {
      await transaction.campaignAttachment.createMany({
        data: template.attachments.map((attachment) => ({
          campaignId: existing.id,
          ...snapshotTemplateAttachment(attachment),
        })),
      });
    }
    const campaign = await transaction.campaign.findUniqueOrThrow({
      where: { id: existing.id },
      select: campaignSelection,
    });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "campaign.updated",
      entityType: "campaign",
      entityId: existing.id,
    });
    return campaign;
  });
  if (!campaign) {
    res.status(409).json({ error: "Campaign state changed; refresh and try again" });
    return;
  }
  res.json(campaign);
});

campaignRouter.delete("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true, status: true },
  });
  if (!campaign) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }
  if (campaign.status !== CampaignStatus.DRAFT) {
    res.status(409).json({ error: "Only draft campaigns can be deleted" });
    return;
  }
  const deleted = await prisma.$transaction(async (transaction) => {
    const result = await transaction.campaign.deleteMany({
      where: { id: campaign.id, organizationId: req.auth!.organizationId, status: CampaignStatus.DRAFT },
    });
    if (result.count > 0) {
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "campaign.deleted",
        entityType: "campaign",
        entityId: campaign.id,
      });
    }
    return result;
  });
  if (deleted.count === 0) {
    res.status(409).json({ error: "Only draft campaigns can be deleted" });
    return;
  }
  res.status(204).end();
});

campaignRouter.get("/:id/audience-preview", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId },
    select: {
      id: true,
      status: true,
      verificationDispatchComplete: true,
      segmentFilter: true,
      audienceLists: { select: { listId: true } },
    },
  });
  if (!campaign) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }
  const segment = parseCampaignSegment(campaign.segmentFilter);
  const listIds = campaign.audienceLists.map(({ listId }) => listId);
  const [counts, activeVerificationJobs] = await Promise.all([
    prisma.$queryRaw<Array<{
      total: bigint;
      eligible: bigint;
      valid: bigint;
      invalid: bigint;
      risky: bigint;
      disposable: bigint;
      catchAll: bigint;
      suppressed: bigint;
      unverified: bigint;
      noConsent: bigint;
    }>>(Prisma.sql`
      WITH audience AS (
        SELECT
          c.*,
          (
            EXISTS (
              SELECT 1
              FROM "Suppression" AS s
              WHERE s."organizationId" = c."organizationId"
                AND s."email" = c."email"
            ) OR EXISTS (
              SELECT 1
              FROM "GlobalSuppression" AS gs
              WHERE gs."email" = c."email"
            )
          ) AS "isSuppressed"
        FROM "Contact" AS c
        WHERE ${campaignAudienceSqlWhere(organizationId, listIds, segment)}
      )
      SELECT
        COUNT(*) AS "total",
        COUNT(*) FILTER (
          WHERE NOT "isSuppressed"
            AND "verificationStatus" <> 'INVALID'
            AND "verificationStatus" <> 'PENDING'
            AND "verifiedAt" IS NOT NULL
            AND "verificationJobId" IS NULL
            AND "marketingConsentAt" IS NOT NULL
            AND "marketingConsentRevokedAt" IS NULL
        ) AS "eligible",
        COUNT(*) FILTER (WHERE "verificationStatus" = 'VALID') AS "valid",
        COUNT(*) FILTER (WHERE "verificationStatus" = 'INVALID') AS "invalid",
        COUNT(*) FILTER (WHERE "verificationStatus" = 'RISKY') AS "risky",
        COUNT(*) FILTER (WHERE "verificationStatus" = 'DISPOSABLE') AS "disposable",
        COUNT(*) FILTER (WHERE "verificationStatus" = 'CATCH_ALL') AS "catchAll",
        COUNT(*) FILTER (WHERE "isSuppressed") AS "suppressed",
        COUNT(*) FILTER (
          WHERE "marketingConsentAt" IS NOT NULL
            AND "marketingConsentRevokedAt" IS NULL
            AND (
              "verificationStatus" = 'PENDING'
              OR "verifiedAt" IS NULL
              OR "verificationJobId" IS NOT NULL
            )
        ) AS "unverified",
        COUNT(*) FILTER (
          WHERE NOT "isSuppressed"
            AND "verificationStatus" <> 'INVALID'
            AND "verificationStatus" <> 'PENDING'
            AND "verifiedAt" IS NOT NULL
            AND "verificationJobId" IS NULL
            AND (
              "marketingConsentAt" IS NULL
              OR "marketingConsentRevokedAt" IS NOT NULL
            )
        ) AS "noConsent"
      FROM audience
    `),
    prisma.verificationJob.count({
      where: {
        campaignId: campaign.id,
        status: { in: [VerificationJobStatus.QUEUED, VerificationJobStatus.RUNNING] },
      },
    }),
  ]);
  const audience = counts[0];
  if (!audience) throw new Error("Campaign audience review could not be calculated");
  res.json({
    status: campaign.status,
    verificationDispatchComplete: campaign.verificationDispatchComplete,
    activeVerificationJobs,
    total: Number(audience.total),
    eligible: Number(audience.eligible),
    valid: Number(audience.valid),
    invalid: Number(audience.invalid),
    risky: Number(audience.risky),
    disposable: Number(audience.disposable),
    catchAll: Number(audience.catchAll),
    suppressed: Number(audience.suppressed),
    unverified: Number(audience.unverified),
    noConsent: Number(audience.noConsent),
  });
});

campaignRouter.post("/:id/verify", campaignVerificationRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const campaign = await prisma.campaign.findFirst({
    where: {
      id: id.data,
      organizationId,
      status: {
        in: [
          CampaignStatus.DRAFT,
          CampaignStatus.PENDING_VERIFICATION,
          CampaignStatus.READY,
        ],
      },
    },
    select: {
      id: true,
      status: true,
      verificationGeneration: true,
      segmentFilter: true,
      audienceLists: { select: { listId: true } },
    },
  });
  if (!campaign) {
    res.status(409).json({ error: "Only draft, pending-verification, or ready campaigns can run recipient checks" });
    return;
  }
  const updated = await prisma.campaign.updateMany({
    where: {
      id: campaign.id,
      organizationId,
      status: campaign.status,
      verificationGeneration: campaign.verificationGeneration,
    },
    data: {
      status: CampaignStatus.PENDING_VERIFICATION,
      verificationDispatchComplete: false,
      verificationGeneration: { increment: 1 },
    },
  });
  if (updated.count === 0) {
    res.status(409).json({ error: "Campaign state changed; refresh and try again" });
    return;
  }
  const verificationGeneration = campaign.verificationGeneration + 1;

  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { verificationFreshnessDays: true },
  });
  if (!organization) {
    res.status(404).json({ error: "Organization not found" });
    return;
  }
  const segment = parseCampaignSegment(campaign.segmentFilter);
  const listIds = campaign.audienceLists.map(({ listId }) => listId);
  const freshnessDays = organization.verificationFreshnessDays ?? DEFAULT_VERIFICATION_FRESHNESS_DAYS;
  const freshnessFilter: Prisma.ContactWhereInput = freshnessDays === 0
    ? {}
    : {
        OR: [
          { verifiedAt: null },
          { verifiedAt: { lt: new Date(Date.now() - freshnessDays * 86_400_000) } },
        ],
      };
  const needsVerification: Prisma.ContactWhereInput = {
    AND: [
      buildCampaignAudienceWhere(organizationId, listIds, segment),
      { marketingConsentAt: { not: null }, marketingConsentRevokedAt: null },
      { verificationJobId: null },
      freshnessFilter,
    ],
  };
  let cursor: string | undefined;
  let queuedJobs = 0;
  try {
    while (true) {
      const contacts = await prisma.contact.findMany({
        where: {
          ...needsVerification,
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: MAX_CONTACTS_PER_VERIFICATION_JOB,
        select: { id: true, email: true },
      });
      if (contacts.length === 0) break;
      await createAndQueueVerificationJob({
        organizationId,
        campaignId: campaign.id,
        contacts,
        needsVerification,
      });
      queuedJobs += 1;
      cursor = contacts.at(-1)!.id;
      if (contacts.length < MAX_CONTACTS_PER_VERIFICATION_JOB) break;
    }
  } catch (error) {
    if (error instanceof VerificationContactsChangedError) {
      const dispatchCompleted = await prisma.campaign.updateMany({
        where: {
          id: campaign.id,
          organizationId,
          status: CampaignStatus.PENDING_VERIFICATION,
          verificationGeneration,
        },
        data: { verificationDispatchComplete: true },
      });
      if (dispatchCompleted.count === 0) {
        res.status(409).json({ error: "A newer recipient verification request is active; refresh the audience review." });
        return;
      }
      await completeCampaignVerificationIfIdle(campaign.id);
      res.status(409).json({ error: "Some contacts changed during verification queueing; refresh the recipient review." });
      return;
    }
    if (error instanceof VerificationQueueUnavailableError) {
      const dispatchCompleted = await prisma.campaign.updateMany({
        where: {
          id: campaign.id,
          organizationId,
          status: CampaignStatus.PENDING_VERIFICATION,
          verificationGeneration,
        },
        data: { verificationDispatchComplete: true },
      });
      if (dispatchCompleted.count === 0) {
        res.status(409).json({ error: "A newer recipient verification request is active; refresh the audience review." });
        return;
      }
      await completeCampaignVerificationIfIdle(campaign.id);
      req.log.error({ err: error, campaignId: campaign.id }, "Could not queue campaign verification");
      res.status(503).json({ error: "Could not queue recipient verification; try again later" });
      return;
    }
    throw error;
  }

  await completeCampaignVerificationIfIdle(campaign.id);
  const updatedCampaign = await prisma.campaign.findFirstOrThrow({
    where: { id: campaign.id, organizationId },
    select: { status: true },
  });
  await writeAuditEvent(prisma, {
    organizationId,
    actorUserId: req.auth!.userId,
    action: "campaign.recipients_verified",
    entityType: "campaign",
    entityId: campaign.id,
    metadata: { queuedJobs },
  });
  res.status(202).json({ status: updatedCampaign.status, queuedJobs });
});

campaignRouter.post("/:id/test-send", campaignTestRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = testSendSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid test recipient email address" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  if (await blockRestrictedSending(organizationId, res)) return;
  const campaign = await prisma.campaign.findFirst({
    where: {
      id: id.data,
      organizationId,
      status: {
        in: [
          CampaignStatus.DRAFT,
          CampaignStatus.PENDING_VERIFICATION,
          CampaignStatus.READY,
        ],
      },
    },
    include: { smtpConfiguration: true, attachments: true },
  });
  if (!campaign) {
    res.status(404).json({ error: "Draft, pending-verification, or ready campaign not found" });
    return;
  }
  if (!campaign.smtpConfiguration || !campaign.smtpConfiguration.isEnabled) {
    res.status(409).json({ error: "Enable the selected SMTP account before sending a test email" });
    return;
  }
  const content = {
    subject: campaign.subject,
    htmlContent: campaign.htmlContent,
    textContent: campaign.textContent,
  };
  const issues = [
    ...validateEmailTemplate(content),
    ...validateInlineImageAttachments(content.htmlContent, campaign.attachments),
  ];
  if (issues.length > 0) {
    res.status(400).json({ error: "Fix campaign template validation issues before testing", issues });
    return;
  }
  const smtp = campaign.smtpConfiguration;
  const settings: SmtpConnectionSettings = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    fromEmail: smtp.fromEmail,
    fromName: campaign.senderName ?? smtp.fromName,
    replyTo: campaign.replyTo ?? smtp.replyTo,
    connectionTimeoutSeconds: smtp.connectionTimeoutSeconds,
    encryptedCredentials: smtp.encryptedCredentials,
  };
  const result = await sendTestEmail({
    settings,
    recipient: parsed.data.recipient,
    content,
    values: {
      sender_name: campaign.senderName ?? smtp.fromName ?? "",
    },
    attachments: campaign.attachments.map(toSmtpAttachment),
  });
  await prisma.$transaction(async (transaction) => {
    await transaction.smtpTestResult.create({
      data: {
        organizationId,
        smtpConfigurationId: smtp.id,
        type: "EMAIL",
        status: result.status,
        recipient: parsed.data.recipient,
        errorCategory: result.errorCategory,
        durationMs: result.durationMs,
      },
    });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "campaign.test_sent",
      entityType: "campaign",
      entityId: campaign.id,
      metadata: { status: result.status, errorCategory: result.errorCategory },
    });
  });
  res.json({
    ...result,
    message: result.status === "SUCCEEDED"
      ? "Test email accepted by the SMTP server."
      : `Test email failed (${result.errorCategory}).`,
  });
});

campaignRouter.post("/:id/schedule", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = scheduleSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({
      error: "Provide a valid scheduled time and confirm lawful contact acquisition with documented consent",
      details: parsed.error.flatten(),
    });
    return;
  }
  const scheduledAt = new Date(parsed.data.scheduledAt);
  if (scheduledAt.getTime() <= Date.now()) {
    res.status(400).json({ error: "The scheduled time must be in the future" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  if (await blockRestrictedSending(organizationId, res)) return;
  const draft = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId, status: CampaignStatus.READY },
    select: { executionGeneration: true, smtpConfigurationId: true },
  });
  if (!draft) {
    res.status(409).json({ error: "Run recipient verification and review the audience before scheduling" });
    return;
  }
  if (await blockUnverifiedSenderDomain(draft.smtpConfigurationId, organizationId, res)) return;
  const generation = draft.executionGeneration + 1;
  const confirmedAt = new Date();
  const updated = await prisma.campaign.updateMany({
    where: {
      id: id.data,
      organizationId,
      status: CampaignStatus.READY,
      executionGeneration: draft.executionGeneration,
    },
    data: {
      status: CampaignStatus.SCHEDULED,
      scheduledAt,
      executionGeneration: generation,
      lawfulAcquisitionConfirmedAt: confirmedAt,
    },
  });
  if (updated.count === 0) {
    res.status(409).json({ error: "Campaign state changed; refresh and try again" });
    return;
  }
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId, status: CampaignStatus.SCHEDULED, executionGeneration: generation },
    select: { ...campaignSelection, executionGeneration: true },
  });
  if (!campaign) {
    res.status(409).json({ error: "Campaign state changed while scheduling; refresh and try again" });
    return;
  }
  try {
    await enqueueCampaign(campaign.id, campaign.executionGeneration, {
      delayMs: scheduledAt.getTime() - Date.now(),
      priority: campaignQueuePriority.scheduled,
    });
  } catch (error) {
    req.log.error({ err: error, campaignId: campaign.id }, "Could not queue campaign");
    await prisma.campaign.updateMany({
      where: { id: campaign.id, status: CampaignStatus.SCHEDULED, executionGeneration: campaign.executionGeneration },
      data: { status: CampaignStatus.READY, scheduledAt: null, executionGeneration: { increment: 1 } },
    });
    res.status(503).json({ error: "Campaign could not be queued; try again" });
    return;
  }
  await writeAuditEvent(prisma, {
    organizationId,
    actorUserId: req.auth!.userId,
    action: "campaign.scheduled",
    entityType: "campaign",
    entityId: campaign.id,
    metadata: {
      scheduledAt: scheduledAt.toISOString(),
      lawfulAcquisitionConfirmedAt: confirmedAt.toISOString(),
    },
  });
  res.status(202).json(campaign);
});

campaignRouter.post("/:id/submit", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = submitSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({
      error: "Confirm that this campaign uses lawfully acquired contacts with documented marketing consent",
      details: parsed.error.flatten(),
    });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  if (await blockRestrictedSending(organizationId, res)) return;
  const ready = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId, status: CampaignStatus.READY },
    select: { executionGeneration: true, smtpConfigurationId: true },
  });
  if (!ready) {
    res.status(409).json({ error: "Run recipient verification and review the audience before submitting" });
    return;
  }
  if (await blockUnverifiedSenderDomain(ready.smtpConfigurationId, organizationId, res)) return;
  const generation = ready.executionGeneration + 1;
  const confirmedAt = new Date();
  const updated = await prisma.campaign.updateMany({
    where: {
      id: id.data,
      organizationId,
      status: CampaignStatus.READY,
      executionGeneration: ready.executionGeneration,
    },
    data: {
      status: CampaignStatus.QUEUED,
      scheduledAt: new Date(),
      executionGeneration: generation,
      lawfulAcquisitionConfirmedAt: confirmedAt,
    },
  });
  if (updated.count === 0) {
    res.status(409).json({ error: "Campaign state changed; refresh and try again" });
    return;
  }
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId, status: CampaignStatus.QUEUED, executionGeneration: generation },
    select: { ...campaignSelection, executionGeneration: true },
  });
  if (!campaign) {
    res.status(409).json({ error: "Campaign state changed while submitting; refresh and try again" });
    return;
  }
  try {
    await enqueueCampaign(campaign.id, campaign.executionGeneration, {
      priority: campaignQueuePriority.immediate,
    });
  } catch (error) {
    req.log.error({ err: error, campaignId: campaign.id }, "Could not queue campaign");
    await prisma.campaign.updateMany({
      where: { id: campaign.id, status: CampaignStatus.QUEUED, executionGeneration: campaign.executionGeneration },
      data: { status: CampaignStatus.READY, scheduledAt: null, executionGeneration: { increment: 1 } },
    });
    res.status(503).json({ error: "Campaign could not be queued; try again" });
    return;
  }
  await writeAuditEvent(prisma, {
    organizationId,
    actorUserId: req.auth!.userId,
    action: "campaign.queued",
    entityType: "campaign",
    entityId: campaign.id,
    metadata: { lawfulAcquisitionConfirmedAt: confirmedAt.toISOString() },
  });
  res.status(202).json(campaign);
});

campaignRouter.post("/:id/pause", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const updated = await prisma.campaign.updateMany({
    where: {
      id: id.data,
      organizationId: req.auth!.organizationId,
      status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
    },
    data: { status: CampaignStatus.PAUSED, executionGeneration: { increment: 1 } },
  });
  if (updated.count === 0) {
    res.status(409).json({ error: "Only queued, scheduled, or sending campaigns can be paused" });
    return;
  }
  await writeAuditEvent(prisma, {
    organizationId: req.auth!.organizationId!,
    actorUserId: req.auth!.userId,
    action: "campaign.paused",
    entityType: "campaign",
    entityId: id.data,
  });
  res.json({ status: CampaignStatus.PAUSED });
});

campaignRouter.post("/:id/resume", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  if (await blockRestrictedSending(organizationId, res)) return;
  const staleClaimedAt = new Date(Date.now() - STALE_SEND_CLAIM_MS);
  const outcome = await prisma.$transaction(async (transaction) => {
    const paused = await transaction.campaign.findFirst({
      where: { id: id.data, organizationId, status: CampaignStatus.PAUSED },
      select: { id: true },
    });
    if (!paused) return { kind: "not_paused" as const };

    const staleSends = await transaction.campaignRecipient.updateMany({
      where: {
        campaignId: paused.id,
        status: CampaignRecipientStatus.SENDING,
        claimedAt: { lt: staleClaimedAt },
      },
      data: {
        status: CampaignRecipientStatus.FAILED,
        claimedAt: null,
        deliveryStatus: CampaignDeliveryStatus.UNKNOWN,
        failureMessage: "Delivery outcome unknown after worker interruption; not retried to prevent duplicates.",
      },
    });
    if (staleSends.count > 0) {
      await finalizeInterruptedSmtpReservations(transaction, paused.id);
      await transaction.campaign.update({
        where: { id: paused.id },
        data: { failedCount: { increment: staleSends.count } },
      });
    }

    const inFlight = await transaction.campaignRecipient.count({
      where: { campaignId: paused.id, status: CampaignRecipientStatus.SENDING },
    });
    if (inFlight > 0) return { kind: "in_flight" as const };

    const updated = await transaction.campaign.updateMany({
      where: { id: paused.id, status: CampaignStatus.PAUSED },
      data: {
        status: CampaignStatus.QUEUED,
        scheduledAt: new Date(),
        failureMessage: null,
        executionGeneration: { increment: 1 },
      },
    });
    if (updated.count === 0) return { kind: "not_paused" as const };
    const campaign = await transaction.campaign.findFirstOrThrow({
      where: { id: paused.id, organizationId },
      select: { ...campaignSelection, executionGeneration: true },
    });
    return { kind: "resumed" as const, campaign };
  }, { isolationLevel: "Serializable" });
  if (outcome.kind === "not_paused") {
    res.status(409).json({ error: "Only paused campaigns can be resumed" });
    return;
  }
  if (outcome.kind === "in_flight") {
    res.status(409).json({ error: "Wait for the in-flight delivery to finish before resuming" });
    return;
  }
  const { campaign } = outcome;
  try {
    await enqueueCampaign(campaign.id, campaign.executionGeneration, {
      priority: campaignQueuePriority.immediate,
    });
  } catch (error) {
    req.log.error({ err: error, campaignId: campaign.id }, "Could not resume campaign");
    await prisma.campaign.updateMany({
      where: { id: campaign.id, status: CampaignStatus.QUEUED, executionGeneration: campaign.executionGeneration },
      data: { status: CampaignStatus.PAUSED },
    });
    res.status(503).json({ error: "Campaign could not be resumed; try again" });
    return;
  }
  await writeAuditEvent(prisma, {
    organizationId,
    actorUserId: req.auth!.userId,
    action: "campaign.resumed",
    entityType: "campaign",
    entityId: campaign.id,
  });
  res.status(202).json(campaign);
});

campaignRouter.post("/:id/cancel", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const cancelled = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.campaign.updateMany({
      where: {
        id: id.data,
        organizationId,
        status: {
          in: [
            CampaignStatus.DRAFT,
            CampaignStatus.PENDING_VERIFICATION,
            CampaignStatus.READY,
            CampaignStatus.SCHEDULED,
            CampaignStatus.QUEUED,
            CampaignStatus.SENDING,
            CampaignStatus.PAUSED,
          ],
        },
      },
      data: { status: CampaignStatus.CANCELLED, executionGeneration: { increment: 1 }, completedAt: new Date() },
    });
    if (updated.count === 0) return false;
    await transaction.campaignRecipient.updateMany({
      where: { campaignId: id.data, status: CampaignRecipientStatus.PENDING },
      data: { status: CampaignRecipientStatus.CANCELLED },
    });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "campaign.cancelled",
      entityType: "campaign",
      entityId: id.data,
    });
    return true;
  });
  if (!cancelled) {
    res.status(409).json({ error: "This campaign cannot be cancelled" });
    return;
  }
  res.json({ status: CampaignStatus.CANCELLED });
});
