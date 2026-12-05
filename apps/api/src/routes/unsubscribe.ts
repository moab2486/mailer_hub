import { createHash } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { CampaignRecipientEventType, SuppressionReason } from "../../generated/client/client.js";
import { writeAuditEvent } from "../audit-log.js";
import { prisma } from "../db.js";
import { skipPendingCampaignRecipients } from "../suppression-utils.js";

export const unsubscribeRouter = Router();

const requestSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();
const oneClickSchema = z.object({
  "List-Unsubscribe": z.literal("One-Click"),
}).strict();

const unsubscribeRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

async function applyUnsubscribe(token: string) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const recipient = await prisma.campaignRecipient.findUnique({
    where: { unsubscribeTokenHash: tokenHash },
    select: {
      id: true,
      email: true,
      campaign: { select: { organizationId: true } },
    },
  });
  if (!recipient) return false;

  const occurredAt = new Date();
  await prisma.$transaction(async (transaction) => {
    const suppression = await transaction.suppression.createMany({
      data: [{
        organizationId: recipient.campaign.organizationId,
        email: recipient.email,
        reason: SuppressionReason.UNSUBSCRIBED,
        detail: "Campaign unsubscribe link",
      }],
      skipDuplicates: true,
    });
    await transaction.campaignRecipientEvent.createMany({
      data: [{
        recipientId: recipient.id,
        eventType: CampaignRecipientEventType.UNSUBSCRIBED,
        occurredAt,
        sourceId: `unsubscribe:${recipient.id}`,
      }],
      skipDuplicates: true,
    });
    await transaction.contactListMember.deleteMany({
      where: {
        contact: {
          organizationId: recipient.campaign.organizationId,
          email: recipient.email,
        },
      },
    });
    const revokedConsent = await transaction.contact.updateMany({
      where: {
        organizationId: recipient.campaign.organizationId,
        email: recipient.email,
        marketingConsentAt: { not: null },
        marketingConsentRevokedAt: null,
      },
      data: { marketingConsentRevokedAt: occurredAt },
    });
    await skipPendingCampaignRecipients(
      transaction,
      recipient.campaign.organizationId,
      recipient.email,
      "UNSUBSCRIBED",
    );
    if (suppression.count > 0 || revokedConsent.count > 0) {
      await writeAuditEvent(transaction, {
        organizationId: recipient.campaign.organizationId,
        action: "recipient.unsubscribed",
        entityType: "campaign_recipient",
        entityId: recipient.id,
        metadata: {
          source: "one_click_or_link",
          marketingConsentRevoked: revokedConsent.count > 0,
          occurredAt: occurredAt.toISOString(),
        },
      });
    }
  });
  return true;
}

unsubscribeRouter.post("/", unsubscribeRateLimit, async (req, res) => {
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid unsubscribe request" });
    return;
  }
  if (!await applyUnsubscribe(parsed.data.token)) {
    res.status(404).json({ error: "Unsubscribe link is invalid or expired" });
    return;
  }
  res.json({ message: "You have been unsubscribed." });
});

unsubscribeRouter.post("/:token", async (req, res) => {
  const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/).safeParse(req.params.token);
  const body = oneClickSchema.safeParse(req.body);
  if (!token.success || !body.success) {
    res.status(400).json({ error: "Invalid one-click unsubscribe request" });
    return;
  }
  if (!await applyUnsubscribe(token.data)) {
    res.status(404).json({ error: "Unsubscribe link is invalid or expired" });
    return;
  }
  res.status(200).json({ message: "You have been unsubscribed." });
});
