import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Worker, type Job } from "bullmq";
import {
  CampaignDeliveryStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ContactVerificationStatus,
  Prisma,
  SmtpAttemptStatus,
} from "../generated/client/client.js";
import { config } from "./config.js";
import { getDeliveryRetryDelayMs, getRecipientExclusionReason } from "./campaign-utils.js";
import { buildCampaignAudienceWhere, parseCampaignSegment } from "./campaign-audience.js";
import { prisma } from "./db.js";
import { logger } from "./logger.js";
import { renderEmailTemplate } from "./email-templates.js";
import { redis } from "./redis.js";
import {
  CAMPAIGN_QUEUE_NAME,
  campaignQueuePriority,
  enqueueCampaign,
  type CampaignJobData,
} from "./campaign-queue.js";
import { sendOperationalAlert } from "./operations-alerts.js";
import { writeAuditEvent } from "./audit-log.js";
import { registerWorkerHealth } from "./worker-health.js";
import {
  finalizeInterruptedSmtpReservations,
  finalizeSmtpSendQuota,
  getSmtpQuotaResetAt,
  reserveSmtpSendQuota,
  SmtpSendQuotaExceededError,
  type SmtpQuotaPeriod,
} from "./smtp-quota.js";
import { sendSmtpMessage, type SmtpConnectionSettings } from "./smtp-transport.js";
import { trackHtmlLinks, trackPlainTextLinks } from "./tracking-utils.js";
import { oneClickUnsubscribeHeaders } from "./unsubscribe-utils.js";
import { toSmtpAttachment } from "./template-attachments.js";
import { findSuppressedEmails, isSuppressed } from "./suppression-utils.js";
import { getActiveSendingRestriction } from "./sending-governance.js";
import { isProviderThrottlingResponse } from "./delivery-utils.js";

const CONTACT_PAGE_SIZE = 250;
const MAX_DELIVERY_ATTEMPTS = 4;

interface CampaignContact {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  customFields: Prisma.JsonValue;
  verificationStatus: ContactVerificationStatus;
  verifiedAt: Date | null;
  marketingConsentAt: Date | null;
  marketingConsentRevokedAt: Date | null;
}

const rateReservationScript = `
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local nextAt = tonumber(redis.call('GET', KEYS[1]) or now)
local sendAt = math.max(now, nextAt)
local nextSlot = sendAt + interval
redis.call('SET', KEYS[1], nextSlot, 'PX', nextSlot - now + interval)
return sendAt - now
`;

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function reserveSendSlot(smtpConfigurationId: string, messagesPerSecond: number) {
  const intervalMs = Math.ceil(1_000 / messagesPerSecond);
  const waitMs = Number(await redis.eval(
    rateReservationScript,
    1,
    `campaign-send-rate:${smtpConfigurationId}`,
    Date.now(),
    intervalMs,
  ));
  if (waitMs > 0) await sleep(waitMs);
}

function customFieldValues(value: Prisma.JsonValue) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([key, fieldValue]) => [`custom.${key}`, fieldValue]),
  );
}

async function markInterruptedSendsFailed(campaignId: string, generation: number) {
  await prisma.$transaction(async (transaction) => {
    const active = await transaction.campaign.findFirst({
      where: {
        id: campaignId,
        status: CampaignStatus.SENDING,
        executionGeneration: generation,
      },
      select: { id: true },
    });
    if (!active) return;
    const interrupted = await transaction.campaignRecipient.updateMany({
      where: { campaignId, status: CampaignRecipientStatus.SENDING },
      data: {
        status: CampaignRecipientStatus.FAILED,
        claimedAt: null,
        deliveryStatus: CampaignDeliveryStatus.UNKNOWN,
        failureMessage: "Delivery outcome unknown after worker interruption; not retried to prevent duplicates.",
      },
    });
    if (interrupted.count > 0) {
      await finalizeInterruptedSmtpReservations(transaction, campaignId);
      await transaction.campaign.update({
        where: { id: campaignId },
        data: { failedCount: { increment: interrupted.count } },
      });
    }
  }, { isolationLevel: "Serializable" });
}

async function saveAudiencePage(
  campaignId: string,
  generation: number,
  previousCursor: string | null,
  contacts: CampaignContact[],
  suppressedEmails: Set<string>,
) {
  const excluded = {
    INVALID: 0,
    SUPPRESSED: 0,
    UNVERIFIED: 0,
    NO_CONSENT: 0,
  };
  const eligible: CampaignContact[] = [];
  for (const contact of contacts) {
    const reason = getRecipientExclusionReason(
      contact.verificationStatus,
      suppressedEmails.has(contact.email),
      true,
      contact.verifiedAt,
      Boolean(contact.marketingConsentAt && !contact.marketingConsentRevokedAt),
    );
    if (reason === null) eligible.push(contact);
    else if (reason === "INVALID") excluded.INVALID += 1;
    else if (reason === "SUPPRESSED") excluded.SUPPRESSED += 1;
    else if (reason === "UNVERIFIED") excluded.UNVERIFIED += 1;
    else if (reason === "NO_CONSENT") excluded.NO_CONSENT += 1;
  }

  return prisma.$transaction(async (transaction) => {
    const recipients = await transaction.campaignRecipient.createManyAndReturn({
      data: eligible.map((contact) => ({
        campaignId,
        contactId: contact.id,
        email: contact.email,
        firstName: contact.firstName,
        lastName: contact.lastName,
        customFields: contact.customFields === null
          ? Prisma.JsonNull
          : contact.customFields as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
      select: { id: true },
    });
    if (recipients.length > 0) {
      await transaction.campaignRecipientEvent.createMany({
        data: recipients.map(({ id }) => ({
          recipientId: id,
          eventType: "QUEUED",
          sourceId: `queued:${id}`,
        })),
      });
    }
    const updated = await transaction.campaign.updateMany({
      where: {
        id: campaignId,
        status: CampaignStatus.SENDING,
        executionGeneration: generation,
        audienceCursor: previousCursor,
      },
      data: {
        audienceCursor: contacts.at(-1)!.id,
        totalCount: { increment: recipients.length },
        excludedInvalidCount: { increment: excluded.INVALID },
        excludedSuppressedCount: { increment: excluded.SUPPRESSED },
        excludedUnverifiedCount: { increment: excluded.UNVERIFIED },
        excludedConsentCount: { increment: excluded.NO_CONSENT },
      },
    });
    if (updated.count !== 1) throw new Error("Campaign audience cursor changed during dispatch");
  });
}

async function skipRecipient(
  campaignId: string,
  recipientId: string,
  reason: "INVALID" | "SUPPRESSED" | "UNVERIFIED" | "NO_CONSENT" | "CONTACT_REMOVED",
) {
  await prisma.$transaction(async (transaction) => {
    const updated = await transaction.campaignRecipient.updateMany({
      where: { id: recipientId, campaignId, status: CampaignRecipientStatus.PENDING },
      data: { status: CampaignRecipientStatus.SKIPPED, failureMessage: reason },
    });
    if (updated.count === 0) return;
    await transaction.campaign.update({
      where: { id: campaignId },
      data: {
        skippedCount: { increment: 1 },
        ...(reason === "INVALID" ? { excludedInvalidCount: { increment: 1 } } : {}),
        ...(reason === "SUPPRESSED" ? { excludedSuppressedCount: { increment: 1 } } : {}),
        ...(reason === "UNVERIFIED" ? { excludedUnverifiedCount: { increment: 1 } } : {}),
        ...(reason === "NO_CONSENT" ? { excludedConsentCount: { increment: 1 } } : {}),
      },
    });
  });
}

async function skipClaimedRecipient(
  campaignId: string,
  recipientId: string,
  tokenHash: string,
  reason: "INVALID" | "SUPPRESSED" | "UNVERIFIED" | "NO_CONSENT" | "CONTACT_REMOVED",
) {
  await prisma.$transaction((transaction) => skipClaimedRecipientInTransaction(
    transaction,
    campaignId,
    recipientId,
    tokenHash,
    reason,
  ));
}

async function skipClaimedRecipientInTransaction(
  transaction: Prisma.TransactionClient,
  campaignId: string,
  recipientId: string,
  tokenHash: string,
  reason: "INVALID" | "SUPPRESSED" | "UNVERIFIED" | "NO_CONSENT" | "CONTACT_REMOVED",
) {
  const updated = await transaction.campaignRecipient.updateMany({
    where: {
      id: recipientId,
      campaignId,
      status: CampaignRecipientStatus.SENDING,
      unsubscribeTokenHash: tokenHash,
    },
    data: {
      status: CampaignRecipientStatus.SKIPPED,
      claimedAt: null,
      unsubscribeTokenHash: null,
      trackingTokenHash: null,
      failureMessage: reason,
    },
  });
  if (updated.count === 0) return;
  await transaction.campaign.update({
    where: { id: campaignId },
    data: {
      skippedCount: { increment: 1 },
      ...(reason === "INVALID" ? { excludedInvalidCount: { increment: 1 } } : {}),
      ...(reason === "SUPPRESSED" ? { excludedSuppressedCount: { increment: 1 } } : {}),
      ...(reason === "UNVERIFIED" ? { excludedUnverifiedCount: { increment: 1 } } : {}),
      ...(reason === "NO_CONSENT" ? { excludedConsentCount: { increment: 1 } } : {}),
    },
  });
}

function trackingPixel(token: string) {
  return `<img src="${config.API_PUBLIC_ORIGIN}/api/tracking/open/${token}.gif" width="1" height="1" alt="" style="display:none;width:1px;height:1px">`;
}

function createProviderMessageId(fromEmail: string) {
  const domain = fromEmail.split("@").at(-1)?.replace(/[^a-zA-Z0-9.-]/g, "") || "mailerhub.invalid";
  return `<${randomUUID()}@${domain}>`;
}

type RecipientReadStore = Pick<Prisma.TransactionClient, "contact" | "suppression" | "globalSuppression">;

async function getCurrentExclusion(
  campaign: { id: string; organizationId: string },
  recipient: { contactId: string | null; email: string },
  store: RecipientReadStore = prisma,
) {
  const [contact, suppression] = await Promise.all([
    recipient.contactId
      ? store.contact.findFirst({
          where: { id: recipient.contactId, organizationId: campaign.organizationId },
            select: {
              email: true,
              verificationStatus: true,
              verifiedAt: true,
              marketingConsentAt: true,
              marketingConsentRevokedAt: true,
            },
        })
      : Promise.resolve(null),
    isSuppressed(store, campaign.organizationId, recipient.email),
  ]);
  return getRecipientExclusionReason(
    contact?.verificationStatus ?? null,
    suppression,
    Boolean(contact && contact.email === recipient.email),
    contact?.verifiedAt ?? null,
    Boolean(contact?.marketingConsentAt && !contact.marketingConsentRevokedAt),
  );
}

async function releaseClaim(
  campaignId: string,
  recipientId: string,
  tokenHash: string,
) {
  const state = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { status: true },
  });
  await prisma.campaignRecipient.updateMany({
    where: {
      id: recipientId,
      status: CampaignRecipientStatus.SENDING,
      unsubscribeTokenHash: tokenHash,
    },
    data: {
      status: state?.status === CampaignStatus.CANCELLED
        ? CampaignRecipientStatus.CANCELLED
        : CampaignRecipientStatus.PENDING,
      claimedAt: null,
      unsubscribeTokenHash: null,
      trackingTokenHash: null,
    },
  });
}

async function processRecipient(
  campaign: {
    id: string;
    organizationId: string;
    executionGeneration: number;
    subject: string;
    htmlContent: string;
    textContent: string;
    senderName: string | null;
    replyTo: string | null;
    trackOpens: boolean;
    trackClicks: boolean;
    attachments: Array<{
      filename: string;
      contentType: string;
      content: Uint8Array;
      contentId: string | null;
    }>;
    smtpConfiguration: SmtpConnectionSettings & {
      id: string;
      dailySendLimit: number;
      monthlySendLimit: number;
      messagesPerSecond: number;
    };
  },
  recipient: {
    id: string;
    contactId: string | null;
    email: string;
    firstName: string | null;
    lastName: string | null;
    customFields: Prisma.JsonValue;
    deliveryAttempts: number;
  },
) {
  const current = await prisma.campaign.findFirst({
    where: {
      id: campaign.id,
      status: CampaignStatus.SENDING,
      executionGeneration: campaign.executionGeneration,
    },
    select: { id: true },
  });
  if (!current) return;

  const exclusion = await getCurrentExclusion(campaign, recipient);
  if (exclusion) {
    await skipRecipient(campaign.id, recipient.id, exclusion);
    return;
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const trackingToken = campaign.trackOpens || campaign.trackClicks
    ? randomBytes(32).toString("base64url")
    : null;
  const trackingTokenHash = trackingToken
    ? createHash("sha256").update(trackingToken).digest("hex")
    : null;
  const claimed = await prisma.campaignRecipient.updateMany({
    where: { id: recipient.id, campaignId: campaign.id, status: CampaignRecipientStatus.PENDING },
    data: {
      status: CampaignRecipientStatus.SENDING,
      claimedAt: new Date(),
      unsubscribeTokenHash: tokenHash,
      trackingTokenHash,
    },
  });
  if (claimed.count === 0) return;

  const stillCurrent = await prisma.campaign.findFirst({
    where: {
      id: campaign.id,
      status: CampaignStatus.SENDING,
      executionGeneration: campaign.executionGeneration,
    },
    select: { id: true },
  });
  if (!stillCurrent) {
    await releaseClaim(campaign.id, recipient.id, tokenHash);
    return;
  }

  const currentExclusion = await getCurrentExclusion(campaign, recipient);
  if (currentExclusion) {
    await skipClaimedRecipient(campaign.id, recipient.id, tokenHash, currentExclusion);
    return;
  }

  const unsubscribeUrl = `${config.WEB_ORIGIN.replace(/\/+$/, "")}/#unsubscribe/${token}`;
  const customValues = customFieldValues(recipient.customFields);
  const values = {
    ...customValues,
    first_name: recipient.firstName ?? "",
    last_name: recipient.lastName ?? "",
    email: recipient.email,
    company_name: customValues["custom.company_name"]
      ?? customValues["custom.company"]
      ?? "",
    sender_name: campaign.senderName ?? campaign.smtpConfiguration.fromName ?? "",
    unsubscribe_url: unsubscribeUrl,
  };
  const subjectValues = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, value.replace(/[\u0000-\u001f\u007f]/g, " ")]),
  );
  let html = renderEmailTemplate(campaign.htmlContent, values, true);
  let text = renderEmailTemplate(campaign.textContent, values);
  if (trackingToken && campaign.trackClicks) {
    html = trackHtmlLinks(html, trackingToken, config.API_PUBLIC_ORIGIN, config.TRACKING_SIGNING_SECRET);
    text = trackPlainTextLinks(text, trackingToken, config.API_PUBLIC_ORIGIN, config.TRACKING_SIGNING_SECRET);
  }
  if (trackingToken && campaign.trackOpens) {
    const pixel = trackingPixel(trackingToken);
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${pixel}</body>`) : `${html}${pixel}`;
  }

  let attemptNumber = recipient.deliveryAttempts;
  while (attemptNumber < MAX_DELIVERY_ATTEMPTS) {
    await reserveSendSlot(campaign.smtpConfiguration.id, campaign.smtpConfiguration.messagesPerSecond);
    const active = await prisma.campaign.findFirst({
      where: {
        id: campaign.id,
        status: CampaignStatus.SENDING,
        executionGeneration: campaign.executionGeneration,
      },
      select: { id: true },
    });
    if (!active) {
      await releaseClaim(campaign.id, recipient.id, tokenHash);
      return;
    }
    const retryExclusion = await getCurrentExclusion(campaign, recipient);
    if (retryExclusion) {
      await skipClaimedRecipient(campaign.id, recipient.id, tokenHash, retryExclusion);
      return;
    }

    const nextAttemptNumber = attemptNumber + 1;
    const providerMessageId = createProviderMessageId(campaign.smtpConfiguration.fromEmail);
    let attempt: { id: string; startedAt: Date } | null;
    try {
      attempt = await prisma.$transaction(async (transaction) => {
        const activeCampaign = await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "Campaign"
          WHERE "id" = ${campaign.id}::uuid
            AND "status" = 'SENDING'
            AND "executionGeneration" = ${campaign.executionGeneration}
          FOR SHARE
        `;
        if (activeCampaign.length === 0) return null;
        if (recipient.contactId) {
          await transaction.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "Contact"
            WHERE "id" = ${recipient.contactId}::uuid
              AND "organizationId" = ${campaign.organizationId}::uuid
            FOR SHARE
          `;
        }
        const finalExclusion = await getCurrentExclusion(campaign, recipient, transaction);
        if (finalExclusion) {
          await skipClaimedRecipientInTransaction(
            transaction,
            campaign.id,
            recipient.id,
            tokenHash,
            finalExclusion,
          );
          return null;
        }
        const claimedRecipient = await transaction.campaignRecipient.updateMany({
          where: {
            id: recipient.id,
            status: CampaignRecipientStatus.SENDING,
            unsubscribeTokenHash: tokenHash,
          },
          data: { deliveryAttempts: nextAttemptNumber },
        });
        if (claimedRecipient.count === 0) return null;
        const startedAt = new Date();
        const quotaSettings = await transaction.$queryRaw<Array<{
          dailySendLimit: number;
          monthlySendLimit: number;
        }>>`
          SELECT "dailySendLimit", "monthlySendLimit"
          FROM "SmtpConfiguration"
          WHERE "id" = ${campaign.smtpConfiguration.id}::uuid
          FOR SHARE
        `;
        const currentLimits = quotaSettings[0];
        if (!currentLimits) throw new Error("SMTP account was removed before sending");
        await reserveSmtpSendQuota(transaction, campaign.smtpConfiguration.id, currentLimits, startedAt);
        const attempt = await transaction.smtpDeliveryAttempt.create({
          data: {
            recipientId: recipient.id,
            attemptNumber: nextAttemptNumber,
            providerMessageId,
            startedAt,
            quotaReservationActive: true,
          },
          select: { id: true, startedAt: true },
        });
        await transaction.campaignRecipientEvent.create({
          data: {
            recipientId: recipient.id,
            eventType: "SMTP_SUBMITTED",
            occurredAt: startedAt,
            sourceId: `smtp-submitted:${attempt.id}`,
          },
        });
        return attempt;
      });
    } catch (error) {
      if (!(error instanceof SmtpSendQuotaExceededError)) throw error;
      await releaseClaim(campaign.id, recipient.id, tokenHash);
      return error.period;
    }
    if (!attempt) {
      await releaseClaim(campaign.id, recipient.id, tokenHash);
      return;
    }

    const result = await sendSmtpMessage(campaign.smtpConfiguration, {
      to: recipient.email,
      subject: renderEmailTemplate(campaign.subject, subjectValues),
      html,
      text,
      fromName: campaign.senderName,
      replyTo: campaign.replyTo,
      messageId: providerMessageId,
      headers: oneClickUnsubscribeHeaders(config.API_PUBLIC_ORIGIN, token),
      attachments: campaign.attachments.map(toSmtpAttachment),
    });
    const accepted = result.status === "SUCCEEDED";
    const shouldRetry = !accepted && result.retryable && nextAttemptNumber < MAX_DELIVERY_ATTEMPTS;
    const completedAt = new Date();
    const attemptStatus = accepted
      ? SmtpAttemptStatus.ACCEPTED
      : result.deliveryStatus === "DEFERRED"
        ? SmtpAttemptStatus.DEFERRED
        : result.deliveryStatus === "UNKNOWN"
          ? SmtpAttemptStatus.UNKNOWN
          : SmtpAttemptStatus.REJECTED;
    await prisma.$transaction(async (transaction) => {
      const finalizedAttempt = await transaction.smtpDeliveryAttempt.updateMany({
        where: { id: attempt.id, quotaReservationActive: true },
        data: {
          status: attemptStatus,
          responseCode: result.responseCode,
          responseText: result.responseText,
          errorCategory: isProviderThrottlingResponse(result.responseCode, result.responseText)
            ? "provider_throttling"
            : result.errorCategory,
          completedAt,
          quotaReservationActive: false,
        },
      });
      if (finalizedAttempt.count > 0) {
        await finalizeSmtpSendQuota(
          transaction,
          campaign.smtpConfiguration.id,
          attempt.startedAt,
          accepted || result.deliveryStatus === "UNKNOWN",
        );
        await transaction.campaignRecipientEvent.create({
          data: {
            recipientId: recipient.id,
            eventType: accepted
              ? "SMTP_ACCEPTED"
              : result.deliveryStatus === "DEFERRED"
                ? "SMTP_DEFERRED"
                : result.deliveryStatus === "UNKNOWN"
                  ? "SMTP_UNKNOWN"
                  : "SMTP_REJECTED",
            occurredAt: completedAt,
            sourceId: `smtp-result:${attempt.id}`,
          },
        });
      }
      const updated = await transaction.campaignRecipient.updateMany({
        where: {
          id: recipient.id,
          status: CampaignRecipientStatus.SENDING,
          unsubscribeTokenHash: tokenHash,
        },
        data: shouldRetry
          ? {
              deliveryStatus: CampaignDeliveryStatus.DEFERRED,
              failureMessage: result.responseText ?? result.errorCategory,
            }
          : {
              status: accepted ? CampaignRecipientStatus.SENT : CampaignRecipientStatus.FAILED,
              deliveryStatus: accepted
                ? CampaignDeliveryStatus.ACCEPTED
                : result.deliveryStatus === "DEFERRED"
                  ? CampaignDeliveryStatus.DEFERRED
                  : result.deliveryStatus === "UNKNOWN"
                    ? CampaignDeliveryStatus.UNKNOWN
                    : CampaignDeliveryStatus.REJECTED,
              claimedAt: null,
              sentAt: accepted ? completedAt : null,
              failureMessage: accepted
                ? null
                : (result.responseText ?? result.errorCategory)?.slice(0, 240) ?? "SMTP delivery failed",
            },
      });
      if (updated.count === 0 || shouldRetry) return;
      await transaction.campaign.update({
        where: { id: campaign.id },
        data: accepted
          ? { sentCount: { increment: 1 } }
          : { failedCount: { increment: 1 } },
      });
    });
    if (!shouldRetry) return;

    attemptNumber = nextAttemptNumber;
    await sleep(getDeliveryRetryDelayMs(attemptNumber));
  }
}

async function executeCampaign(job: Job<CampaignJobData>) {
  const { campaignId, generation } = job.data;
  let campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      audienceLists: { select: { listId: true } },
      smtpConfiguration: true,
      attachments: true,
    },
  });
  if (!campaign || campaign.executionGeneration !== generation) return;
  if (
    campaign.status !== CampaignStatus.SCHEDULED
    && campaign.status !== CampaignStatus.QUEUED
    && campaign.status !== CampaignStatus.SENDING
  ) return;
  const restriction = await getActiveSendingRestriction(prisma, campaign.organizationId);
  if (restriction) {
    await prisma.campaign.updateMany({
      where: {
        id: campaignId,
        executionGeneration: generation,
        status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
      },
      data: {
        status: CampaignStatus.PAUSED,
        failureMessage: restriction.reason,
      },
    });
    return;
  }
  if (!campaign.smtpConfiguration) {
    await prisma.campaign.updateMany({
      where: {
        id: campaignId,
        executionGeneration: generation,
        status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
      },
      data: {
        status: CampaignStatus.FAILED,
        failureMessage: "The selected SMTP account is no longer available.",
        completedAt: new Date(),
      },
    });
    return;
  }
  if (!campaign.smtpConfiguration.isEnabled) {
    await prisma.campaign.updateMany({
      where: { id: campaignId, executionGeneration: generation },
      data: {
        status: CampaignStatus.PAUSED,
        failureMessage: "The selected SMTP account is disabled.",
      },
    });
    return;
  }
  if (!campaign.smtpConfiguration.senderDomainVerifiedAt) {
    const organizationId = campaign.organizationId;
    const activeCampaignId = campaign.id;
    await prisma.$transaction(async (transaction) => {
      const paused = await transaction.campaign.updateMany({
        where: {
          id: campaignId,
          executionGeneration: generation,
          status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
        },
        data: {
          status: CampaignStatus.PAUSED,
          failureMessage: "Verify control of the SMTP sender domain before resuming delivery.",
        },
      });
      if (paused.count > 0) {
        await writeAuditEvent(transaction, {
          organizationId,
          action: "campaign.paused_unverified_sender",
          entityType: "campaign",
          entityId: activeCampaignId,
        });
      }
    });
    return;
  }
  if (job.attemptsMade > 0) await markInterruptedSendsFailed(campaignId, generation);
  await prisma.campaign.updateMany({
    where: {
      id: campaignId,
      status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED] },
      executionGeneration: generation,
    },
    data: { status: CampaignStatus.SENDING, startedAt: new Date() },
  });

  const smtpConfiguration = campaign.smtpConfiguration;
  const activeCampaign = {
    id: campaign.id,
    organizationId: campaign.organizationId,
    executionGeneration: campaign.executionGeneration,
    subject: campaign.subject,
    htmlContent: campaign.htmlContent,
    textContent: campaign.textContent,
    senderName: campaign.senderName,
    replyTo: campaign.replyTo,
    trackOpens: campaign.trackOpens,
    trackClicks: campaign.trackClicks,
    attachments: campaign.attachments,
    smtpConfiguration: {
      id: smtpConfiguration.id,
      dailySendLimit: smtpConfiguration.dailySendLimit,
      monthlySendLimit: smtpConfiguration.monthlySendLimit,
      messagesPerSecond: smtpConfiguration.messagesPerSecond,
      host: smtpConfiguration.host,
      port: smtpConfiguration.port,
      secure: smtpConfiguration.secure,
      fromEmail: smtpConfiguration.fromEmail,
      fromName: smtpConfiguration.fromName,
      replyTo: smtpConfiguration.replyTo,
      connectionTimeoutSeconds: smtpConfiguration.connectionTimeoutSeconds,
      encryptedCredentials: smtpConfiguration.encryptedCredentials,
    },
  };
  const listIds = campaign.audienceLists.map(({ listId }) => listId);
  const segment = parseCampaignSegment(campaign.segmentFilter);

  while (true) {
    campaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { audienceLists: { select: { listId: true } }, smtpConfiguration: true, attachments: true },
    });
    if (
      !campaign
      || campaign.status !== CampaignStatus.SENDING
      || campaign.executionGeneration !== generation
    ) return;

    const pending = await prisma.campaignRecipient.findMany({
      where: { campaignId, status: CampaignRecipientStatus.PENDING },
      orderBy: { id: "asc" },
      take: 20,
      select: {
        id: true,
        contactId: true,
        email: true,
        firstName: true,
        lastName: true,
        customFields: true,
        deliveryAttempts: true,
      },
    });
    if (pending.length > 0) {
      let quotaReached: SmtpQuotaPeriod | undefined;
      for (const recipient of pending) {
        quotaReached = await processRecipient(activeCampaign, recipient);
        if (quotaReached) break;
      }
      if (quotaReached) {
        const now = new Date();
        const resetAt = getSmtpQuotaResetAt(quotaReached, now).toISOString();
        const paused = await prisma.$transaction(async (transaction) => {
          const updated = await transaction.campaign.updateMany({
            where: {
              id: campaignId,
              status: CampaignStatus.SENDING,
              executionGeneration: generation,
            },
            data: {
              status: CampaignStatus.PAUSED,
              failureMessage: `SMTP ${quotaReached.toLowerCase()} send quota reached. Resume after ${resetAt} UTC or increase the account limit.`,
            },
          });
          if (updated.count === 0) return false;
          await writeAuditEvent(transaction, {
            organizationId: activeCampaign.organizationId,
            action: "campaign.paused_quota",
            entityType: "campaign",
            entityId: campaignId,
            metadata: { period: quotaReached, resetAt },
          });
          return true;
        });
        if (paused) {
          void sendOperationalAlert("campaign.smtp_quota_reached", "A campaign was paused after reaching its SMTP account send quota.");
        }
        return;
      }
      await job.updateProgress({
        sent: (await prisma.campaign.findUnique({ where: { id: campaignId }, select: { sentCount: true } }))?.sentCount ?? 0,
      });
      continue;
    }

    const contacts = await prisma.contact.findMany({
      where: buildCampaignAudienceWhere(
        campaign.organizationId,
        listIds,
        segment,
        campaign.audienceCursor,
      ),
      orderBy: { id: "asc" },
      take: CONTACT_PAGE_SIZE,
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        customFields: true,
        verificationStatus: true,
        verifiedAt: true,
        marketingConsentAt: true,
        marketingConsentRevokedAt: true,
      },
    });
    if (contacts.length === 0) {
      await prisma.campaign.updateMany({
        where: {
          id: campaignId,
          status: { in: [CampaignStatus.QUEUED, CampaignStatus.SCHEDULED, CampaignStatus.SENDING] },
          executionGeneration: generation,
        },
        data: { status: CampaignStatus.COMPLETED, completedAt: new Date() },
      });
      return;
    }

    const suppressed = await findSuppressedEmails(
      prisma,
      campaign.organizationId,
      contacts.map(({ email }) => email),
    );
    await saveAudiencePage(
      campaignId,
      generation,
      campaign.audienceCursor,
      contacts,
      suppressed,
    );
  }
}

export const campaignWorker = new Worker<CampaignJobData>(
  CAMPAIGN_QUEUE_NAME,
  executeCampaign,
  { connection: redis, concurrency: config.CAMPAIGN_WORKER_CONCURRENCY },
);
registerWorkerHealth("campaign", campaignWorker);

export async function recoverScheduledCampaigns() {
  const scheduled = await prisma.campaign.findMany({
    where: { status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED] } },
    select: { id: true, executionGeneration: true, scheduledAt: true, status: true },
    orderBy: { id: "asc" },
  });
  for (const campaign of scheduled) {
    try {
      await enqueueCampaign(campaign.id, campaign.executionGeneration, {
        delayMs: campaign.scheduledAt && campaign.status === CampaignStatus.SCHEDULED
          ? Math.max(0, campaign.scheduledAt.getTime() - Date.now())
          : 0,
        priority: campaign.status === CampaignStatus.SCHEDULED
          ? campaignQueuePriority.scheduled
          : campaignQueuePriority.immediate,
      });
    } catch (error) {
      logger.error({ err: error, campaignId: campaign.id }, "Could not recover scheduled campaign");
    }
  }
}

campaignWorker.on("failed", (job, error) => {
  if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
  const { campaignId, generation } = job.data;
  void prisma.$transaction(async (transaction) => {
    const campaign = await transaction.campaign.findFirst({
      where: {
        id: campaignId,
        status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
        executionGeneration: generation,
      },
      select: { id: true },
    });
    if (!campaign) return;
    const pending = await transaction.campaignRecipient.updateMany({
      where: { campaignId, status: CampaignRecipientStatus.PENDING },
      data: {
        status: CampaignRecipientStatus.FAILED,
        claimedAt: null,
        failureMessage: "Campaign execution failed before delivery.",
      },
    });
    const uncertain = await transaction.campaignRecipient.updateMany({
      where: { campaignId, status: CampaignRecipientStatus.SENDING },
      data: {
        status: CampaignRecipientStatus.FAILED,
        claimedAt: null,
        failureMessage: "Delivery outcome unknown after worker failure; not retried to prevent duplicates.",
        deliveryStatus: CampaignDeliveryStatus.UNKNOWN,
      },
    });
    if (uncertain.count > 0) await finalizeInterruptedSmtpReservations(transaction, campaignId);
    await transaction.campaign.updateMany({
      where: {
        id: campaignId,
        status: { in: [CampaignStatus.SCHEDULED, CampaignStatus.QUEUED, CampaignStatus.SENDING] },
        executionGeneration: generation,
      },
      data: {
        status: CampaignStatus.FAILED,
        failureMessage: "Campaign execution failed. Review recipient outcomes before creating a new send.",
        failedCount: { increment: pending.count + uncertain.count },
        completedAt: new Date(),
      },
    });
  }, { isolationLevel: "Serializable" }).catch((failure) => {
    logger.error({ err: failure, campaignId }, "Could not mark campaign as failed");
  });
  logger.error({ err: error, campaignId }, "Campaign execution failed after retries");
  void sendOperationalAlert("campaign.job.failed", "A campaign execution failed after exhausting retries.");
});

campaignWorker.on("error", (error) => {
  logger.error({ err: error }, "Campaign worker error");
});
