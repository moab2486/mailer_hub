import { Router } from "express";
import { z } from "zod";
import {
  DeliveryBounceType,
  DeliveryFeedbackType,
  SuppressionReason,
} from "../../generated/client/client.js";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import { sendOperationalAlert } from "../operations-alerts.js";
import { finalizeSmtpSendQuota } from "../smtp-quota.js";
import { skipPendingCampaignRecipients } from "../suppression-utils.js";
import { pauseCampaignsForFeedbackAnomaly } from "../sending-governance.js";
import {
  feedbackDeliveryStatus,
  recipientEventForDeliveryFeedback,
  shouldApplyDeliveryFeedback,
  verifyDeliveryWebhookSignature,
} from "../delivery-utils.js";

export const deliveryWebhookRouter = Router();

const baseEvent = {
  eventId: z.string().trim().min(1).max(255),
  messageId: z.string().trim().min(1).max(320).refine((value) => !/[\r\n]/.test(value)),
  recipient: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  occurredAt: z.string().datetime({ offset: true }),
  detail: z.string().trim().max(500).optional(),
};

const eventSchema = z.discriminatedUnion("type", [
  z.object({ ...baseEvent, type: z.literal("delivered") }).strict(),
  z.object({ ...baseEvent, type: z.literal("deferred") }).strict(),
  z.object({ ...baseEvent, type: z.literal("rejected") }).strict(),
  z.object({
    ...baseEvent,
    type: z.literal("bounced"),
    bounceType: z.enum(["hard", "soft"]),
  }).strict(),
  z.object({ ...baseEvent, type: z.literal("complained") }).strict(),
]);

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

deliveryWebhookRouter.post("/", async (req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    res.status(415).json({ error: "Expected an application/json request body" });
    return;
  }
  const timestamp = req.header("x-mailerhub-timestamp") ?? "";
  const signature = req.header("x-mailerhub-signature") ?? "";
  if (!verifyDeliveryWebhookSignature(req.body, timestamp, signature, config.DELIVERY_WEBHOOK_SECRET)) {
    res.status(401).json({ error: "Invalid or expired webhook signature" });
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(req.body.toString("utf8"));
  } catch {
    res.status(400).json({ error: "Webhook payload must be valid JSON" });
    return;
  }
  const parsed = eventSchema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid delivery event", details: parsed.error.flatten() });
    return;
  }
  const event = parsed.data;
  const safeDetail = event.detail?.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 500) ?? null;
  const occurredAt = new Date(event.occurredAt);
  const attempt = await prisma.smtpDeliveryAttempt.findUnique({
    where: { providerMessageId: event.messageId },
    select: {
      id: true,
      startedAt: true,
      quotaReservationActive: true,
      recipient: {
        select: {
          id: true,
          campaignId: true,
          email: true,
          contactId: true,
          status: true,
          deliveryStatus: true,
          lastDeliveryEventAt: true,
          campaign: { select: { organizationId: true, smtpConfigurationId: true } },
        },
      },
    },
  });
  if (!attempt || attempt.recipient.email !== event.recipient) {
    res.status(404).json({ error: "No matching accepted message was found" });
    return;
  }

  const deliveryStatus = feedbackDeliveryStatus(event.type, event.type === "bounced" ? event.bounceType : undefined);
  let sendingRestricted = false;
  try {
    await prisma.$transaction(async (transaction) => {
      await transaction.deliveryFeedbackEvent.create({
        data: {
          providerEventId: event.eventId,
          deliveryAttemptId: attempt.id,
          eventType: event.type.toUpperCase() as DeliveryFeedbackType,
          bounceType: event.type === "bounced" ? event.bounceType.toUpperCase() as DeliveryBounceType : null,
          recipientEmail: event.recipient,
          messageId: event.messageId,
          detail: safeDetail,
          occurredAt,
        },
      });
      await transaction.campaignRecipientEvent.create({
        data: {
          recipientId: attempt.recipient.id,
          eventType: recipientEventForDeliveryFeedback(
            event.type,
            event.type === "bounced" ? event.bounceType : undefined,
          ),
          occurredAt,
          sourceId: `provider:${event.eventId}`,
        },
      });
      const acceptedAttempt = await transaction.smtpDeliveryAttempt.updateMany({
        where: { id: attempt.id, status: "SENDING" },
        data: { status: "ACCEPTED", completedAt: new Date(), quotaReservationActive: false },
      });
      if (acceptedAttempt.count > 0 && attempt.quotaReservationActive) {
        const smtpConfigurationId = attempt.recipient.campaign.smtpConfigurationId;
        if (!smtpConfigurationId) {
          throw new Error("Cannot finalize a send quota reservation after its SMTP account was removed");
        }
        await finalizeSmtpSendQuota(
          transaction,
          smtpConfigurationId,
          attempt.startedAt,
          true,
        );
      }

      const currentRecipient = await transaction.campaignRecipient.findUnique({
        where: { id: attempt.recipient.id },
        select: { deliveryStatus: true, lastDeliveryEventAt: true },
      });
      if (!currentRecipient) throw new Error("Campaign recipient was removed while processing delivery feedback");
      const applyFeedback = shouldApplyDeliveryFeedback(
        currentRecipient.deliveryStatus,
        deliveryStatus,
        currentRecipient.lastDeliveryEventAt,
        occurredAt,
      );
      if (applyFeedback) {
        await transaction.campaignRecipient.updateMany({
          where: { id: attempt.recipient.id },
          data: { deliveryStatus, lastDeliveryEventAt: occurredAt },
        });
      }
      const accepted = await transaction.campaignRecipient.updateMany({
        where: { id: attempt.recipient.id, status: "SENDING" },
        data: { status: "SENT", sentAt: occurredAt },
      });
      if (accepted.count > 0) {
        await transaction.campaign.update({
          where: { id: attempt.recipient.campaignId },
          data: { sentCount: { increment: 1 } },
        });
      } else {
        const recovered = await transaction.campaignRecipient.updateMany({
          where: { id: attempt.recipient.id, status: "FAILED" },
          data: { status: "SENT", sentAt: occurredAt },
        });
        if (recovered.count > 0) {
          await transaction.campaign.update({
            where: { id: attempt.recipient.campaignId },
            data: { sentCount: { increment: 1 }, failedCount: { decrement: 1 } },
          });
        }
      }

      const suppressionReason = event.type === "complained"
        ? SuppressionReason.COMPLAINT
        : event.type === "bounced" && event.bounceType === "hard"
          ? SuppressionReason.BOUNCED
          : null;
      if (suppressionReason) {
        const suppression = await transaction.suppression.createMany({
          data: [{
            organizationId: attempt.recipient.campaign.organizationId,
            email: event.recipient,
            reason: suppressionReason,
            detail: safeDetail ?? `Delivery provider reported ${suppressionReason.toLowerCase()}.`,
          }],
          skipDuplicates: true,
        });
        if (suppression.count > 0) {
          await writeAuditEvent(transaction, {
            organizationId: attempt.recipient.campaign.organizationId,
            action: "suppression.created",
            entityType: "suppression",
            metadata: { reason: suppressionReason, source: "delivery_webhook" },
          });
        }
        if (attempt.recipient.contactId) {
          await transaction.contactListMember.deleteMany({
            where: { contactId: attempt.recipient.contactId },
          });
          if (event.type === "complained") {
            const revokedConsent = await transaction.contact.updateMany({
              where: {
                id: attempt.recipient.contactId,
                marketingConsentAt: { not: null },
                marketingConsentRevokedAt: null,
              },
              data: { marketingConsentRevokedAt: occurredAt },
            });
            if (revokedConsent.count > 0) {
              await writeAuditEvent(transaction, {
                organizationId: attempt.recipient.campaign.organizationId,
                action: "contact.marketing_consent_revoked",
                entityType: "contact",
                entityId: attempt.recipient.contactId,
                metadata: { source: "provider_complaint", occurredAt: occurredAt.toISOString() },
              });
            }
          }
        }
        await skipPendingCampaignRecipients(
          transaction,
          attempt.recipient.campaign.organizationId,
          event.recipient,
          suppressionReason,
        );
      }
      if (event.type === "complained" || (event.type === "bounced" && event.bounceType === "hard")) {
        sendingRestricted = Boolean(await pauseCampaignsForFeedbackAnomaly(
          transaction,
          attempt.recipient.campaign.organizationId,
          new Date(),
        ));
      }
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.json({ received: true, duplicate: true });
      return;
    }
    throw error;
  }
  if (sendingRestricted) {
    void sendOperationalAlert(
      "organization.sending_restricted",
      "Campaign sending was automatically paused after unusual hard-bounce or spam-complaint feedback.",
    );
  }
  res.json({ received: true, duplicate: false, sendingRestricted });
});
