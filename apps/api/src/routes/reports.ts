import { Router, type Response } from "express";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import { z } from "zod";
import {
  OrganizationRole,
  Prisma,
} from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { csvCell, rate } from "../report-utils.js";

export const reportRouter = Router();

const periodSchema = z.enum(["7d", "30d", "90d"]).default("30d");
const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

function getDateRange(period: "7d" | "30d" | "90d") {
  const to = new Date();
  const from = new Date(to);
  from.setUTCHours(0, 0, 0, 0);
  from.setUTCDate(from.getUTCDate() - (Number.parseInt(period, 10) - 1));
  return { from, to };
}

function toInt(value: number | bigint | null | undefined) {
  return Number(value ?? 0);
}

async function writeExportChunk(res: Response, chunk: string) {
  if (res.destroyed) return false;
  if (res.write(chunk)) return true;
  return new Promise<boolean>((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
    if (res.destroyed) onClose();
  });
}

type SummaryRow = {
  campaigns: number;
  total_recipients: number;
  queued: number;
  accepted: number;
  failures: number;
  deferred: number;
  delivered: number;
  hard_bounces: number;
  soft_bounces: number;
  complaints: number;
  provider_deferred: number;
  provider_rejected: number;
  opens: number;
  unique_opens: number;
  clicks: number;
  unique_clickers: number;
  unsubscribes: number;
};

async function getSummary(organizationId: string, from: Date, to: Date) {
  const result = await prisma.$queryRaw<SummaryRow[]>`
    WITH attempt_metrics AS (
      SELECT
        COUNT(DISTINCT a."recipientId") FILTER (WHERE a."status" = 'ACCEPTED')::int AS accepted,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE a."status" IN ('REJECTED', 'UNKNOWN'))::int AS failures,
        COUNT(*) FILTER (WHERE a."status" = 'DEFERRED')::int AS deferred
      FROM "SmtpDeliveryAttempt" a
      JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND a."startedAt" >= ${from} AND a."startedAt" <= ${to}
    ),
    recipient_metrics AS (
      SELECT
        COUNT(*)::int AS total_recipients,
        COUNT(*) FILTER (WHERE r."status" = 'PENDING')::int AS queued
      FROM "CampaignRecipient" r
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND c."createdAt" >= ${from} AND c."createdAt" <= ${to}
    ),
    feedback_metrics AS (
      SELECT
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'DELIVERED')::int AS delivered,
        COUNT(DISTINCT a."recipientId") FILTER (
          WHERE e."eventType" = 'BOUNCED'
            AND (e."bounceType" = 'HARD' OR (e."bounceType" IS NULL AND r."deliveryStatus" = 'BOUNCED'))
        )::int AS hard_bounces,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'BOUNCED' AND e."bounceType" = 'SOFT')::int AS soft_bounces,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'COMPLAINED')::int AS complaints,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'DEFERRED')::int AS provider_deferred,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'REJECTED')::int AS provider_rejected
      FROM "DeliveryFeedbackEvent" e
      JOIN "SmtpDeliveryAttempt" a ON a."id" = e."deliveryAttemptId"
      JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND e."occurredAt" >= ${from} AND e."occurredAt" <= ${to}
    ),
    engagement_metrics AS (
      SELECT
        COUNT(*) FILTER (WHERE e."eventType" = 'OPEN')::int AS opens,
        COUNT(DISTINCT e."recipientId") FILTER (WHERE e."eventType" = 'OPEN')::int AS unique_opens,
        COUNT(*) FILTER (WHERE e."eventType" = 'CLICK')::int AS clicks,
        COUNT(DISTINCT e."recipientId") FILTER (WHERE e."eventType" = 'CLICK')::int AS unique_clickers,
        COUNT(DISTINCT e."recipientId") FILTER (WHERE e."eventType" = 'UNSUBSCRIBED')::int AS unsubscribes
      FROM "CampaignEngagementEvent" e
      JOIN "CampaignRecipient" r ON r."id" = e."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND e."occurredAt" >= ${from} AND e."occurredAt" <= ${to}
    ),
    campaign_metrics AS (
      SELECT COUNT(*)::int AS campaigns
      FROM "Campaign"
      WHERE "organizationId" = ${organizationId}::uuid
        AND "createdAt" >= ${from} AND "createdAt" <= ${to}
    )
    SELECT * FROM campaign_metrics, recipient_metrics, attempt_metrics, feedback_metrics, engagement_metrics
  `;
  const summary = result[0];
  if (!summary) throw new Error("Reporting summary query returned no result");
  return {
    campaigns: toInt(summary.campaigns),
    totalRecipients: toInt(summary.total_recipients),
    queued: toInt(summary.queued),
    accepted: toInt(summary.accepted),
    failures: toInt(summary.failures),
    smtpDeferred: toInt(summary.deferred),
    delivered: toInt(summary.delivered),
    hardBounces: toInt(summary.hard_bounces),
    softBounces: toInt(summary.soft_bounces),
    complaints: toInt(summary.complaints),
    providerDeferred: toInt(summary.provider_deferred),
    providerRejected: toInt(summary.provider_rejected),
    opens: toInt(summary.opens),
    uniqueOpens: toInt(summary.unique_opens),
    clicks: toInt(summary.clicks),
    uniqueClickers: toInt(summary.unique_clickers),
    unsubscribes: toInt(summary.unsubscribes),
    deliveryRate: rate(toInt(summary.delivered), toInt(summary.accepted)),
    hardBounceRate: rate(toInt(summary.hard_bounces), toInt(summary.accepted)),
    openRate: rate(toInt(summary.unique_opens), toInt(summary.accepted)),
    clickRate: rate(toInt(summary.unique_clickers), toInt(summary.accepted)),
    unsubscribeRate: rate(toInt(summary.unsubscribes), toInt(summary.accepted)),
    complaintRate: rate(toInt(summary.complaints), toInt(summary.accepted)),
  };
}

type DailyRow = {
  date: string;
  accepted: number;
  failed: number;
  delivered: number;
  bounced: number;
  opens: number;
  clicks: number;
};

async function getDailySeries(organizationId: string, from: Date, to: Date) {
  return prisma.$queryRaw<DailyRow[]>`
    WITH calendar AS (
      SELECT generate_series(${from}::date, ${to}::date, interval '1 day')::date AS day
    ),
    attempts AS (
      SELECT date_trunc('day', a."startedAt")::date AS day,
        COUNT(*) FILTER (WHERE a."status" = 'ACCEPTED')::int AS accepted,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE a."status" IN ('REJECTED', 'UNKNOWN'))::int AS failed
      FROM "SmtpDeliveryAttempt" a
      JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND a."startedAt" >= ${from} AND a."startedAt" <= ${to}
      GROUP BY 1
    ),
    feedback AS (
      SELECT date_trunc('day', e."occurredAt")::date AS day,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'DELIVERED')::int AS delivered,
        COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'BOUNCED')::int AS bounced
      FROM "DeliveryFeedbackEvent" e
      JOIN "SmtpDeliveryAttempt" a ON a."id" = e."deliveryAttemptId"
      JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND e."occurredAt" >= ${from} AND e."occurredAt" <= ${to}
      GROUP BY 1
    ),
    engagement AS (
      SELECT date_trunc('day', e."occurredAt")::date AS day,
        COUNT(*) FILTER (WHERE e."eventType" = 'OPEN')::int AS opens,
        COUNT(*) FILTER (WHERE e."eventType" = 'CLICK')::int AS clicks
      FROM "CampaignEngagementEvent" e
      JOIN "CampaignRecipient" r ON r."id" = e."recipientId"
      JOIN "Campaign" c ON c."id" = r."campaignId"
      WHERE c."organizationId" = ${organizationId}::uuid
        AND e."occurredAt" >= ${from} AND e."occurredAt" <= ${to}
      GROUP BY 1
    )
    SELECT to_char(calendar.day, 'YYYY-MM-DD') AS date,
      COALESCE(attempts.accepted, 0)::int AS accepted,
      COALESCE(attempts.failed, 0)::int AS failed,
      COALESCE(feedback.delivered, 0)::int AS delivered,
      COALESCE(feedback.bounced, 0)::int AS bounced,
      COALESCE(engagement.opens, 0)::int AS opens,
      COALESCE(engagement.clicks, 0)::int AS clicks
    FROM calendar
    LEFT JOIN attempts USING (day)
    LEFT JOIN feedback USING (day)
    LEFT JOIN engagement USING (day)
    ORDER BY calendar.day
  `;
}

const campaignMetricsSql = (campaignIds: string[]) => Prisma.sql`
  WITH recipient_metrics AS (
    SELECT r."campaignId",
      COUNT(*)::int AS recipients,
      COUNT(*) FILTER (WHERE r."status" = 'PENDING')::int AS queued,
      COUNT(*) FILTER (WHERE r."status" = 'FAILED')::int AS failed,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'DELIVERED')::int AS delivered,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'DEFERRED')::int AS deferred,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'REJECTED')::int AS rejected,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'BOUNCED')::int AS bounced,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'COMPLAINED')::int AS complaints,
      COUNT(*) FILTER (WHERE r."deliveryStatus" = 'UNKNOWN')::int AS unknown,
      COALESCE(SUM(r."openCount"), 0)::int AS opens,
      COUNT(*) FILTER (WHERE r."firstOpenedAt" IS NOT NULL)::int AS unique_opens,
      COALESCE(SUM(r."clickCount"), 0)::int AS clicks,
      COUNT(*) FILTER (WHERE r."firstClickedAt" IS NOT NULL)::int AS unique_clickers
    FROM "CampaignRecipient" r
    WHERE r."campaignId" IN (${Prisma.join(campaignIds.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY r."campaignId"
  ),
  feedback_metrics AS (
    SELECT c."id" AS "campaignId",
      COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'DELIVERED')::int AS feedback_delivered,
      COUNT(DISTINCT a."recipientId") FILTER (
        WHERE e."eventType" = 'BOUNCED'
          AND (e."bounceType" = 'HARD' OR (e."bounceType" IS NULL AND r."deliveryStatus" = 'BOUNCED'))
      )::int AS hard_bounces,
      COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'BOUNCED' AND e."bounceType" = 'SOFT')::int AS soft_bounces,
      COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'COMPLAINED')::int AS feedback_complaints
    FROM "Campaign" c
    JOIN "CampaignRecipient" r ON r."campaignId" = c."id"
    JOIN "SmtpDeliveryAttempt" a ON a."recipientId" = r."id"
    JOIN "DeliveryFeedbackEvent" e ON e."deliveryAttemptId" = a."id"
    WHERE c."id" IN (${Prisma.join(campaignIds.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY c."id"
  ),
  recipient_event_metrics AS (
    SELECT r."campaignId",
      COUNT(DISTINCT e."recipientId") FILTER (WHERE e."eventType" = 'UNSUBSCRIBED')::int AS unsubscribes
    FROM "CampaignEngagementEvent" e
    JOIN "CampaignRecipient" r ON r."id" = e."recipientId"
    WHERE r."campaignId" IN (${Prisma.join(campaignIds.map((id) => Prisma.sql`${id}::uuid`))})
    GROUP BY r."campaignId"
  )
  SELECT c."id" AS "campaignId",
    COALESCE(r.recipients, 0)::int AS recipients,
    COALESCE(r.queued, 0)::int AS queued,
    COALESCE(r.failed, 0)::int AS failed,
    COALESCE(r.delivered, 0)::int AS delivered,
    COALESCE(f.feedback_delivered, 0)::int AS feedback_delivered,
    COALESCE(r.deferred, 0)::int AS deferred,
    COALESCE(r.rejected, 0)::int AS rejected,
    COALESCE(r.bounced, 0)::int AS bounced,
    COALESCE(f.hard_bounces, 0)::int AS hard_bounces,
    COALESCE(f.soft_bounces, 0)::int AS soft_bounces,
    GREATEST(COALESCE(r.complaints, 0), COALESCE(f.feedback_complaints, 0))::int AS complaints,
    COALESCE(e.unsubscribes, 0)::int AS unsubscribes,
    COALESCE(r.unknown, 0)::int AS unknown,
    COALESCE(r.opens, 0)::int AS opens,
    COALESCE(r.unique_opens, 0)::int AS unique_opens,
    COALESCE(r.clicks, 0)::int AS clicks,
    COALESCE(r.unique_clickers, 0)::int AS unique_clickers
  FROM "Campaign" c
  LEFT JOIN recipient_metrics r ON r."campaignId" = c."id"
  LEFT JOIN feedback_metrics f ON f."campaignId" = c."id"
  LEFT JOIN recipient_event_metrics e ON e."campaignId" = c."id"
  WHERE c."id" IN (${Prisma.join(campaignIds.map((id) => Prisma.sql`${id}::uuid`))})
`;

type CampaignMetricRow = {
  campaignId: string;
  recipients: number;
  queued: number;
  failed: number;
  delivered: number;
  feedback_delivered: number;
  deferred: number;
  rejected: number;
  bounced: number;
  hard_bounces: number;
  soft_bounces: number;
  complaints: number;
  unsubscribes: number;
  unknown: number;
  opens: number;
  unique_opens: number;
  clicks: number;
  unique_clickers: number;
};

function mapCampaignMetrics(row: CampaignMetricRow, accepted: number) {
  const hardBounces = Math.max(toInt(row.hard_bounces), toInt(row.bounced));
  return {
    recipients: toInt(row.recipients),
    queued: toInt(row.queued),
    failed: toInt(row.failed),
    delivered: Math.max(toInt(row.delivered), toInt(row.feedback_delivered)),
    deferred: toInt(row.deferred),
    rejected: toInt(row.rejected),
    bounced: toInt(row.bounced),
    hardBounces,
    softBounces: toInt(row.soft_bounces),
    complaints: toInt(row.complaints),
    unsubscribes: toInt(row.unsubscribes),
    unknown: toInt(row.unknown),
    opens: toInt(row.opens),
    uniqueOpens: toInt(row.unique_opens),
    clicks: toInt(row.clicks),
    uniqueClickers: toInt(row.unique_clickers),
    deliveryRate: rate(Math.max(toInt(row.delivered), toInt(row.feedback_delivered)), accepted),
    bounceRate: rate(hardBounces, accepted),
    openRate: rate(toInt(row.unique_opens), accepted),
    clickRate: rate(toInt(row.unique_clickers), accepted),
    unsubscribeRate: rate(toInt(row.unsubscribes), accepted),
    complaintRate: rate(toInt(row.complaints), accepted),
  };
}

reportRouter.use(
  authenticate,
  requireOrganization,
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
);

reportRouter.get("/overview", async (req, res) => {
  const parsed = periodSchema.safeParse(req.query.period ?? "30d");
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid reporting period" });
    return;
  }
  const range = getDateRange(parsed.data);
  const [summary, daily] = await Promise.all([
    getSummary(req.auth!.organizationId!, range.from, range.to),
    getDailySeries(req.auth!.organizationId!, range.from, range.to),
  ]);
  res.json({ period: parsed.data, from: range.from, to: range.to, summary, daily });
});

reportRouter.get("/campaigns", async (req, res) => {
  const period = periodSchema.safeParse(req.query.period ?? "30d");
  const page = pageSchema.safeParse({ page: req.query.page, pageSize: req.query.pageSize });
  if (!period.success || !page.success) {
    res.status(400).json({ error: "Invalid campaign report filters" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const range = getDateRange(period.data);
  const where = { organizationId, createdAt: { gte: range.from, lte: range.to } };
  const [campaigns, total] = await Promise.all([
    prisma.campaign.findMany({
      where,
      select: {
        id: true,
        name: true,
        subject: true,
        status: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        totalCount: true,
        sentCount: true,
        failedCount: true,
        skippedCount: true,
        excludedInvalidCount: true,
        excludedSuppressedCount: true,
        excludedUnverifiedCount: true,
        excludedConsentCount: true,
        smtpConfiguration: { select: { name: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (page.data.page - 1) * page.data.pageSize,
      take: page.data.pageSize,
    }),
    prisma.campaign.count({ where }),
  ]);
  const ids = campaigns.map(({ id }) => id);
  const metrics = ids.length > 0
    ? await prisma.$queryRaw<CampaignMetricRow[]>(campaignMetricsSql(ids))
    : [];
  const metricsById = new Map(metrics.map((row) => [row.campaignId, row]));
  res.json({
    items: campaigns.map((campaign) => {
      const metric = metricsById.get(campaign.id);
      return {
        ...campaign,
        metrics: metric
          ? mapCampaignMetrics(metric, campaign.sentCount)
          : mapCampaignMetrics({
              campaignId: campaign.id,
              recipients: 0,
              queued: 0,
              failed: 0,
              delivered: 0,
              feedback_delivered: 0,
              deferred: 0,
              rejected: 0,
              bounced: 0,
              hard_bounces: 0,
              soft_bounces: 0,
              complaints: 0,
              unsubscribes: 0,
              unknown: 0,
              opens: 0,
              unique_opens: 0,
              clicks: 0,
              unique_clickers: 0,
            }, campaign.sentCount),
      };
    }),
    total,
    page: page.data.page,
    pageSize: page.data.pageSize,
    period: period.data,
  });
});

reportRouter.get("/campaigns/:id/export", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const format = z.enum(["csv", "xlsx", "pdf"]).safeParse(req.query.format);
  if (!id.success || !format.success) {
    res.status(400).json({ error: "Provide a campaign id and export format (csv, xlsx, or pdf)" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId },
    select: {
      id: true,
      name: true,
      subject: true,
      status: true,
      totalCount: true,
      sentCount: true,
      failedCount: true,
      skippedCount: true,
      smtpConfiguration: { select: { name: true, fromEmail: true } },
    },
  });
  if (!campaign) {
    res.status(404).json({ error: "Campaign report not found" });
    return;
  }
  const metrics = (await prisma.$queryRaw<CampaignMetricRow[]>(campaignMetricsSql([campaign.id])))[0];
  const reportMetrics = metrics
    ? mapCampaignMetrics(metrics, campaign.sentCount)
    : null;
  const filename = `campaign-${campaign.id}`;
  if (format.data === "pdf") {
    res.attachment(`${filename}.pdf`);
    res.type("application/pdf");
    const pdf = new PDFDocument({ size: "A4", margin: 48 });
    pdf.on("error", (error) => {
      req.log.error({ err: error, campaignId: campaign.id }, "Campaign PDF export failed");
      if (!res.headersSent) res.status(500).end();
      else res.destroy(error);
    });
    pdf.pipe(res);
    pdf.fontSize(20).text("Campaign performance report");
    pdf.moveDown();
    pdf.fontSize(12).text(campaign.name);
    pdf.fontSize(10).text(`Subject: ${campaign.subject}`);
    pdf.text(`Status: ${campaign.status}`);
    pdf.text(`SMTP account: ${campaign.smtpConfiguration?.name ?? "Removed"}`);
    pdf.text(`Sender: ${campaign.smtpConfiguration?.fromEmail ?? "—"}`);
    pdf.moveDown();
    pdf.fontSize(13).text("Delivery");
    pdf.fontSize(10);
    pdf.text(`Total recipients: ${reportMetrics?.recipients ?? campaign.totalCount}`);
    pdf.text(`Queued: ${reportMetrics?.queued ?? 0}`);
    pdf.text(`SMTP accepted: ${campaign.sentCount}`);
    pdf.text(`Failed: ${reportMetrics?.failed ?? campaign.failedCount}`);
    pdf.text(`Skipped: ${campaign.skippedCount}`);
    pdf.text(`Delivered: ${reportMetrics?.delivered ?? 0}`);
    pdf.text(`Hard bounces: ${reportMetrics?.hardBounces ?? 0}`);
    pdf.text(`Soft bounces: ${reportMetrics?.softBounces ?? 0}`);
    pdf.text(`Unsubscribes: ${reportMetrics?.unsubscribes ?? 0} (${reportMetrics?.unsubscribeRate ?? 0}%)`);
    pdf.text(`Complaints: ${reportMetrics?.complaints ?? 0} (${reportMetrics?.complaintRate ?? 0}%)`);
    pdf.moveDown();
    pdf.fontSize(13).text("Engagement");
    pdf.fontSize(10);
    pdf.text(`Unique opens: ${reportMetrics?.uniqueOpens ?? 0} (${reportMetrics?.openRate ?? 0}%)`);
    pdf.text(`Total opens: ${reportMetrics?.opens ?? 0}`);
    pdf.text(`Unique clickers: ${reportMetrics?.uniqueClickers ?? 0} (${reportMetrics?.clickRate ?? 0}%)`);
    pdf.text(`Total clicks: ${reportMetrics?.clicks ?? 0}`);
    pdf.moveDown();
    pdf.fontSize(8).fillColor("#666666").text("Open and click metrics may include automated privacy-proxy or security-scanner activity.");
    pdf.end();
    return;
  }

  const recipientCount = await prisma.campaignRecipient.count({ where: { campaignId: campaign.id } });
  if (format.data === "xlsx" && recipientCount > 1_048_575) {
    res.status(413).json({ error: "Excel supports at most 1,048,575 recipient rows per worksheet; use CSV for this campaign." });
    return;
  }
  const where = { campaignId: campaign.id };
  const columns = [
    "email",
    "recipient_status",
    "delivery_status",
    "smtp_attempts",
    "smtp_accepted_at",
    "opens",
    "clicks",
    "hard_bounce",
    "soft_bounce",
    "complained",
    "unsubscribed",
    "failure",
  ];
  const batchSize = 1_000;
  let cursor: string | undefined;

  if (format.data === "csv") {
    res.attachment(`${filename}.csv`);
    res.type("text/csv; charset=utf-8");
    if (!await writeExportChunk(res, `${columns.map(csvCell).join(",")}\r\n`)) return;
    while (true) {
      const recipients = await prisma.campaignRecipient.findMany({
        where,
        orderBy: { id: "asc" },
        take: batchSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          email: true,
          status: true,
          deliveryStatus: true,
          deliveryAttempts: true,
          sentAt: true,
          openCount: true,
          clickCount: true,
          failureMessage: true,
          recipientEvents: {
            where: { eventType: { in: ["HARD_BOUNCE", "SOFT_BOUNCE", "COMPLAINED", "UNSUBSCRIBED"] } },
            select: { eventType: true },
          },
        },
      });
      if (recipients.length === 0) break;
      let chunk = "";
      for (const recipient of recipients) {
        const values = [
          recipient.email,
          recipient.status,
          recipient.deliveryStatus,
          recipient.deliveryAttempts,
          recipient.sentAt?.toISOString() ?? "",
          recipient.openCount,
          recipient.clickCount,
          recipient.recipientEvents.some(({ eventType }) => eventType === "HARD_BOUNCE"),
          recipient.recipientEvents.some(({ eventType }) => eventType === "SOFT_BOUNCE"),
          recipient.recipientEvents.some(({ eventType }) => eventType === "COMPLAINED"),
          recipient.recipientEvents.some(({ eventType }) => eventType === "UNSUBSCRIBED"),
          recipient.failureMessage ?? "",
        ];
        chunk += `${values.map(csvCell).join(",")}\r\n`;
      }
      if (!await writeExportChunk(res, chunk)) return;
      cursor = recipients.at(-1)!.id;
      if (recipients.length < batchSize) break;
    }
    res.end();
    return;
  }

  res.attachment(`${filename}.xlsx`);
  res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
  const summarySheet = workbook.addWorksheet("Summary");
  summarySheet.addRows([
    ["Campaign", campaign.name],
    ["Subject", campaign.subject],
    ["Status", campaign.status],
    ["SMTP accepted", campaign.sentCount],
    ["Total recipients", reportMetrics?.recipients ?? campaign.totalCount],
    ["Queued", reportMetrics?.queued ?? 0],
    ["Failed", reportMetrics?.failed ?? campaign.failedCount],
    ["Delivered", reportMetrics?.delivered ?? 0],
    ["Hard bounces", reportMetrics?.hardBounces ?? 0],
    ["Soft bounces", reportMetrics?.softBounces ?? 0],
    ["Unsubscribes", reportMetrics?.unsubscribes ?? 0],
    ["Unsubscribe rate (%)", reportMetrics?.unsubscribeRate ?? 0],
    ["Complaints", reportMetrics?.complaints ?? 0],
    ["Complaint rate (%)", reportMetrics?.complaintRate ?? 0],
    ["Unique opens", reportMetrics?.uniqueOpens ?? 0],
    ["Open rate (%)", reportMetrics?.openRate ?? 0],
    ["Unique clickers", reportMetrics?.uniqueClickers ?? 0],
    ["Click rate (%)", reportMetrics?.clickRate ?? 0],
  ]);
  summarySheet.commit();
  const recipientSheet = workbook.addWorksheet("Recipients");
  recipientSheet.addRow(columns).commit();
  while (true) {
    const recipients = await prisma.campaignRecipient.findMany({
      where,
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        email: true,
        status: true,
        deliveryStatus: true,
        deliveryAttempts: true,
        sentAt: true,
        openCount: true,
        clickCount: true,
        failureMessage: true,
        recipientEvents: {
          where: { eventType: { in: ["HARD_BOUNCE", "SOFT_BOUNCE", "COMPLAINED", "UNSUBSCRIBED"] } },
          select: { eventType: true },
        },
      },
    });
    if (recipients.length === 0) break;
    for (const recipient of recipients) {
      recipientSheet.addRow([
        recipient.email,
        recipient.status,
        recipient.deliveryStatus,
        recipient.deliveryAttempts,
        recipient.sentAt?.toISOString() ?? "",
        recipient.openCount,
        recipient.clickCount,
        recipient.recipientEvents.some(({ eventType }) => eventType === "HARD_BOUNCE"),
        recipient.recipientEvents.some(({ eventType }) => eventType === "SOFT_BOUNCE"),
        recipient.recipientEvents.some(({ eventType }) => eventType === "COMPLAINED"),
        recipient.recipientEvents.some(({ eventType }) => eventType === "UNSUBSCRIBED"),
        recipient.failureMessage ?? "",
      ]).commit();
    }
    cursor = recipients.at(-1)!.id;
    if (recipients.length < batchSize) break;
  }
  recipientSheet.commit();
  await workbook.commit();
});

reportRouter.get("/campaigns/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const page = pageSchema.safeParse({ page: req.query.page, pageSize: req.query.pageSize });
  if (!id.success || !page.success) {
    res.status(400).json({ error: "Invalid campaign report filters" });
    return;
  }
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: {
      id: true,
      name: true,
      subject: true,
      status: true,
      createdAt: true,
      startedAt: true,
      completedAt: true,
      totalCount: true,
      sentCount: true,
      failedCount: true,
      skippedCount: true,
      excludedInvalidCount: true,
      excludedSuppressedCount: true,
      excludedUnverifiedCount: true,
      excludedConsentCount: true,
      trackOpens: true,
      trackClicks: true,
      smtpConfiguration: { select: { name: true, fromEmail: true } },
      audienceLists: { select: { listName: true } },
    },
  });
  if (!campaign) {
    res.status(404).json({ error: "Campaign report not found" });
    return;
  }
  const where = { campaignId: campaign.id };
  const [recipientCount, recipients, metricRows] = await Promise.all([
    prisma.campaignRecipient.count({ where }),
    prisma.campaignRecipient.findMany({
      where,
      orderBy: { id: "asc" },
      skip: (page.data.page - 1) * page.data.pageSize,
      take: page.data.pageSize,
      select: {
        id: true,
        email: true,
        status: true,
        deliveryStatus: true,
        deliveryAttempts: true,
        sentAt: true,
        openCount: true,
        clickCount: true,
        failureMessage: true,
        smtpAttempts: {
          select: { attemptNumber: true, status: true, responseCode: true, errorCategory: true, startedAt: true },
          orderBy: { attemptNumber: "desc" },
        },
      },
    }),
    prisma.$queryRaw<CampaignMetricRow[]>(campaignMetricsSql([campaign.id])),
  ]);
  const row = metricRows[0];
  const metrics = row ? mapCampaignMetrics(row, campaign.sentCount) : null;
  res.json({
    campaign,
    metrics,
    recipients,
    totalRecipients: recipientCount,
    page: page.data.page,
    pageSize: page.data.pageSize,
  });
});

reportRouter.get("/campaigns/:id/links", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const campaign = await prisma.campaign.findFirst({
    where: { id: id.data, organizationId },
    select: { id: true },
  });
  if (!campaign) {
    res.status(404).json({ error: "Campaign report not found" });
    return;
  }
  const items = await prisma.$queryRaw<Array<{
    url: string;
    clicks: number;
    uniqueClickers: number;
  }>>`
    SELECT e."url",
      COUNT(*)::int AS clicks,
      COUNT(DISTINCT e."recipientId")::int AS "uniqueClickers"
    FROM "CampaignEngagementEvent" e
    JOIN "CampaignRecipient" r ON r."id" = e."recipientId"
    WHERE r."campaignId" = ${campaign.id}::uuid
      AND e."eventType" = 'CLICK'
      AND e."url" IS NOT NULL
    GROUP BY e."url"
    ORDER BY COUNT(*) DESC, e."url" ASC
    LIMIT 100
  `;
  res.json({ items });
});

reportRouter.get("/smtp", async (req, res) => {
  const parsed = periodSchema.safeParse(req.query.period ?? "30d");
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid SMTP report period" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const range = getDateRange(parsed.data);
  const [accounts, testResults, metrics, responseCodes] = await Promise.all([
    prisma.smtpConfiguration.findMany({
      where: { organizationId },
      select: { id: true, name: true, host: true, port: true, fromEmail: true, createdAt: true },
      orderBy: { name: "asc" },
    }),
    prisma.smtpTestResult.findMany({
      where: {
        organizationId,
        smtpConfigurationId: { not: null },
        type: "CONNECTION",
      },
      select: { smtpConfigurationId: true, status: true, createdAt: true, errorCategory: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.$queryRaw<Array<{
      smtpConfigurationId: string;
      accepted: number;
      deferred: number;
      rejected: number;
      unknown: number;
      throttled: number;
      delivered: number;
      hardBounces: number;
      softBounces: number;
      complaints: number;
      opens: number;
      clicks: number;
    }>>`
      WITH attempts AS (
        SELECT c."smtpConfigurationId",
          COUNT(*) FILTER (WHERE a."status" = 'ACCEPTED')::int AS accepted,
          COUNT(*) FILTER (WHERE a."status" = 'DEFERRED')::int AS deferred,
          COUNT(*) FILTER (WHERE a."status" = 'REJECTED')::int AS rejected,
          COUNT(*) FILTER (WHERE a."status" = 'UNKNOWN')::int AS unknown,
          COUNT(*) FILTER (WHERE a."errorCategory" = 'provider_throttling')::int AS throttled
        FROM "SmtpDeliveryAttempt" a
        JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
        JOIN "Campaign" c ON c."id" = r."campaignId"
        WHERE c."organizationId" = ${organizationId}::uuid
          AND a."startedAt" >= ${range.from} AND a."startedAt" <= ${range.to}
        GROUP BY c."smtpConfigurationId"
      ),
      feedback AS (
        SELECT c."smtpConfigurationId",
          COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'DELIVERED')::int AS delivered,
          COUNT(DISTINCT a."recipientId") FILTER (
            WHERE e."eventType" = 'BOUNCED'
              AND (e."bounceType" = 'HARD' OR (e."bounceType" IS NULL AND r."deliveryStatus" = 'BOUNCED'))
          )::int AS "hardBounces",
          COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'BOUNCED' AND e."bounceType" = 'SOFT')::int AS "softBounces",
          COUNT(DISTINCT a."recipientId") FILTER (WHERE e."eventType" = 'COMPLAINED')::int AS complaints
        FROM "DeliveryFeedbackEvent" e
        JOIN "SmtpDeliveryAttempt" a ON a."id" = e."deliveryAttemptId"
        JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
        JOIN "Campaign" c ON c."id" = r."campaignId"
        WHERE c."organizationId" = ${organizationId}::uuid
          AND e."occurredAt" >= ${range.from} AND e."occurredAt" <= ${range.to}
        GROUP BY c."smtpConfigurationId"
      ),
      engagement AS (
        SELECT c."smtpConfigurationId",
          COUNT(*) FILTER (WHERE e."eventType" = 'OPEN')::int AS opens,
          COUNT(*) FILTER (WHERE e."eventType" = 'CLICK')::int AS clicks
        FROM "CampaignEngagementEvent" e
        JOIN "CampaignRecipient" r ON r."id" = e."recipientId"
        JOIN "Campaign" c ON c."id" = r."campaignId"
        WHERE c."organizationId" = ${organizationId}::uuid
          AND e."occurredAt" >= ${range.from} AND e."occurredAt" <= ${range.to}
        GROUP BY c."smtpConfigurationId"
      )
      SELECT s."id" AS "smtpConfigurationId",
        COALESCE(a.accepted, 0)::int AS accepted,
        COALESCE(a.deferred, 0)::int AS deferred,
        COALESCE(a.rejected, 0)::int AS rejected,
        COALESCE(a.unknown, 0)::int AS unknown,
        COALESCE(a.throttled, 0)::int AS throttled,
        COALESCE(f.delivered, 0)::int AS delivered,
        COALESCE(f."hardBounces", 0)::int AS "hardBounces",
        COALESCE(f."softBounces", 0)::int AS "softBounces",
        COALESCE(f.complaints, 0)::int AS complaints,
        COALESCE(e.opens, 0)::int AS opens,
        COALESCE(e.clicks, 0)::int AS clicks
      FROM "SmtpConfiguration" s
      LEFT JOIN attempts a ON a."smtpConfigurationId" = s."id"
      LEFT JOIN feedback f ON f."smtpConfigurationId" = s."id"
      LEFT JOIN engagement e ON e."smtpConfigurationId" = s."id"
      WHERE s."organizationId" = ${organizationId}::uuid
      ORDER BY s."name"
    `,
    prisma.$queryRaw<Array<{
      smtpConfigurationId: string;
      responseCode: number;
      attempts: number;
    }>>`
      SELECT codes."smtpConfigurationId", codes."responseCode", codes.attempts
      FROM (
        SELECT c."smtpConfigurationId",
          a."responseCode",
          COUNT(*)::int AS attempts,
          ROW_NUMBER() OVER (
            PARTITION BY c."smtpConfigurationId"
            ORDER BY COUNT(*) DESC, a."responseCode" ASC
          ) AS response_rank
        FROM "SmtpDeliveryAttempt" a
        JOIN "CampaignRecipient" r ON r."id" = a."recipientId"
        JOIN "Campaign" c ON c."id" = r."campaignId"
        WHERE c."organizationId" = ${organizationId}::uuid
          AND a."startedAt" >= ${range.from} AND a."startedAt" <= ${range.to}
          AND c."smtpConfigurationId" IS NOT NULL
          AND a."responseCode" IS NOT NULL
        GROUP BY c."smtpConfigurationId", a."responseCode"
      ) codes
      WHERE codes.response_rank <= 5
      ORDER BY codes."smtpConfigurationId", codes.response_rank
    `,
  ]);
  const responseCodesByAccount = new Map<string, Array<{ code: number; attempts: number }>>();
  for (const row of responseCodes) {
    const items = responseCodesByAccount.get(row.smtpConfigurationId) ?? [];
    items.push({ code: row.responseCode, attempts: row.attempts });
    responseCodesByAccount.set(row.smtpConfigurationId, items);
  }
  const latestTests = new Map<string, typeof testResults[number]>();
  for (const result of testResults) {
    if (result.smtpConfigurationId && !latestTests.has(result.smtpConfigurationId)) {
      latestTests.set(result.smtpConfigurationId, result);
    }
  }
  res.json({
    period: parsed.data,
    from: range.from,
    to: range.to,
    items: accounts.map((account) => {
      const aggregate = metrics.find(({ smtpConfigurationId }) => smtpConfigurationId === account.id);
      const lastTest = latestTests.get(account.id);
      const accepted = aggregate?.accepted ?? 0;
      const delivered = aggregate?.delivered ?? 0;
      const hardBounces = aggregate?.hardBounces ?? 0;
      const softBounces = aggregate?.softBounces ?? 0;
      const complaints = aggregate?.complaints ?? 0;
      return {
        ...account,
        metrics: {
          accepted,
          deferred: aggregate?.deferred ?? 0,
          rejected: aggregate?.rejected ?? 0,
          unknown: aggregate?.unknown ?? 0,
          throttled: aggregate?.throttled ?? 0,
          delivered,
          hardBounces,
          hardBounceRate: rate(hardBounces, accepted),
          softBounces,
          softBounceRate: rate(softBounces, accepted),
          complaints,
          complaintRate: rate(complaints, accepted),
          opens: aggregate?.opens ?? 0,
          clicks: aggregate?.clicks ?? 0,
          deliveryRate: rate(delivered, accepted),
        },
        responseCodes: responseCodesByAccount.get(account.id) ?? [],
        lastConnectionTest: lastTest
          ? { status: lastTest.status, createdAt: lastTest.createdAt, errorCategory: lastTest.errorCategory }
          : null,
      };
    }),
  });
});

