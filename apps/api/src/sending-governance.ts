import type { Prisma } from "../generated/client/client.js";
import { writeAuditEvent } from "./audit-log.js";

export interface DeliveryHealthSnapshot {
  sent: number;
  complaints: number;
  hardBounces: number;
}

export interface ActiveSendingRestriction {
  until: Date;
  reason: string;
}

export async function getActiveSendingRestriction(
  store: Pick<Prisma.TransactionClient, "organization">,
  organizationId: string,
  now = new Date(),
): Promise<ActiveSendingRestriction | null> {
  const organization = await store.organization.findUnique({
    where: { id: organizationId },
    select: { sendingRestrictedUntil: true, sendingRestrictionReason: true },
  });
  if (!organization?.sendingRestrictedUntil || organization.sendingRestrictedUntil <= now) return null;
  return {
    until: organization.sendingRestrictedUntil,
    reason: organization.sendingRestrictionReason
      ?? "Sending is temporarily restricted while delivery health is reviewed.",
  };
}

export function detectSendingAnomaly(snapshot: DeliveryHealthSnapshot) {
  if (snapshot.sent < 100) return null;
  const complaintRate = snapshot.complaints / snapshot.sent;
  if (snapshot.complaints >= 2 && complaintRate >= 0.001) {
    return { reason: "COMPLAINT_RATE", complaintRate };
  }
  const hardBounceRate = snapshot.hardBounces / snapshot.sent;
  if (snapshot.hardBounces >= 5 && hardBounceRate >= 0.05) {
    return { reason: "HARD_BOUNCE_RATE", hardBounceRate };
  }
  return null;
}

export async function pauseCampaignsForFeedbackAnomaly(
  transaction: Prisma.TransactionClient,
  organizationId: string,
  occurredAt: Date,
) {
  const since = new Date(occurredAt.getTime() - 24 * 60 * 60 * 1000);
  const [snapshot] = await transaction.$queryRaw<Array<{
    sent: bigint;
    complaints: bigint;
    hardBounces: bigint;
  }>>`
    SELECT
      COUNT(DISTINCT recipient."id") AS "sent",
      COUNT(DISTINCT recipient."id") FILTER (
        WHERE feedback."eventType" = 'COMPLAINED'
      ) AS "complaints",
      COUNT(DISTINCT recipient."id") FILTER (
        WHERE feedback."eventType" = 'BOUNCED'
          AND feedback."bounceType" = 'HARD'
      ) AS "hardBounces"
    FROM "CampaignRecipient" AS recipient
    JOIN "Campaign" AS campaign ON campaign."id" = recipient."campaignId"
    LEFT JOIN "SmtpDeliveryAttempt" AS attempt ON attempt."recipientId" = recipient."id"
    LEFT JOIN "DeliveryFeedbackEvent" AS feedback
      ON feedback."deliveryAttemptId" = attempt."id"
      AND feedback."receivedAt" >= ${since}
    WHERE campaign."organizationId" = ${organizationId}::uuid
      AND recipient."sentAt" >= ${since}
  `;
  if (!snapshot) throw new Error("Could not calculate organization delivery health");

  const anomaly = detectSendingAnomaly({
    sent: Number(snapshot.sent),
    complaints: Number(snapshot.complaints),
    hardBounces: Number(snapshot.hardBounces),
  });
  if (!anomaly) return false;

  const reason = anomaly.reason === "COMPLAINT_RATE"
    ? "Paused after elevated spam-complaint feedback; review consent records and sender reputation before resuming."
    : "Paused after an elevated hard-bounce rate; review list quality and sender reputation before resuming.";
  const restrictionUntil = new Date(occurredAt.getTime() + 24 * 60 * 60 * 1000);
  const organization = await transaction.organization.findUnique({
    where: { id: organizationId },
    select: { sendingRestrictedUntil: true },
  });
  if (!organization) throw new Error("Cannot apply sending restriction to a missing organization");
  const effectiveRestrictionUntil = organization.sendingRestrictedUntil
    && organization.sendingRestrictedUntil > restrictionUntil
    ? organization.sendingRestrictedUntil
    : restrictionUntil;
  await transaction.organization.update({
    where: { id: organizationId },
    data: {
      sendingRestrictedUntil: effectiveRestrictionUntil,
      sendingRestrictionReason: reason,
    },
  });
  await writeAuditEvent(transaction, {
    organizationId,
    action: "organization.sending_restricted",
    entityType: "organization",
    entityId: organizationId,
    metadata: {
      reason: anomaly.reason,
      until: effectiveRestrictionUntil.toISOString(),
      sent: Number(snapshot.sent),
      complaints: Number(snapshot.complaints),
      hardBounces: Number(snapshot.hardBounces),
    },
  });
  const paused = await transaction.$queryRaw<Array<{ id: string }>>`
    UPDATE "Campaign"
    SET "status" = 'PAUSED',
        "executionGeneration" = "executionGeneration" + 1,
        "failureMessage" = ${reason},
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "organizationId" = ${organizationId}::uuid
      AND "status" IN ('QUEUED', 'SCHEDULED', 'SENDING')
    RETURNING "id"
  `;
  for (const campaign of paused) {
    await writeAuditEvent(transaction, {
      organizationId,
      action: "campaign.auto_paused_delivery_health",
      entityType: "campaign",
      entityId: campaign.id,
      metadata: {
        reason: anomaly.reason,
        sent: Number(snapshot.sent),
        complaints: Number(snapshot.complaints),
        hardBounces: Number(snapshot.hardBounces),
      },
    });
  }
  return {
    reason: anomaly.reason,
    pausedCampaigns: paused.length,
    restrictedUntil: effectiveRestrictionUntil,
  };
}
