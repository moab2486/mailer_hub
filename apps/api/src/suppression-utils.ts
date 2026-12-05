import type { Prisma } from "../generated/client/client.js";

type SuppressionReader = Pick<Prisma.TransactionClient, "suppression" | "globalSuppression">;

export async function findSuppressedEmails(
  store: SuppressionReader,
  organizationId: string,
  emails: string[],
) {
  if (emails.length === 0) return new Set<string>();
  const [organizationSuppressions, globalSuppressions] = await Promise.all([
    store.suppression.findMany({
      where: { organizationId, email: { in: emails } },
      select: { email: true },
    }),
    store.globalSuppression.findMany({
      where: { email: { in: emails } },
      select: { email: true },
    }),
  ]);
  return new Set([
    ...organizationSuppressions.map(({ email }) => email),
    ...globalSuppressions.map(({ email }) => email),
  ]);
}

export async function isSuppressed(
  store: SuppressionReader,
  organizationId: string,
  email: string,
) {
  return (await findSuppressedEmails(store, organizationId, [email])).has(email);
}

export async function skipPendingCampaignRecipients(
  transaction: Prisma.TransactionClient,
  organizationId: string | null,
  email: string,
  reason: string,
) {
  const updated = await transaction.$queryRaw<Array<{ campaignId: string }>>`
    UPDATE "CampaignRecipient" AS recipient
    SET "status" = 'SKIPPED',
        "failureMessage" = ${reason},
        "claimedAt" = NULL,
        "unsubscribeTokenHash" = NULL,
        "trackingTokenHash" = NULL
    WHERE recipient."email" = ${email}
      AND recipient."status" IN ('PENDING', 'SENDING')
      AND EXISTS (
        SELECT 1
        FROM "Campaign" campaign
        WHERE campaign."id" = recipient."campaignId"
          AND (${organizationId}::uuid IS NULL OR campaign."organizationId" = ${organizationId}::uuid)
      )
      AND NOT EXISTS (
        SELECT 1
        FROM "SmtpDeliveryAttempt" attempt
        WHERE attempt."recipientId" = recipient."id"
      )
    RETURNING recipient."campaignId" AS "campaignId"
  `;
  const counts = new Map<string, number>();
  for (const { campaignId } of updated) {
    counts.set(campaignId, (counts.get(campaignId) ?? 0) + 1);
  }
  for (const [campaignId, count] of counts) {
    await transaction.campaign.updateMany({
      where: { id: campaignId, ...(organizationId ? { organizationId } : {}) },
      data: { skippedCount: { increment: count } },
    });
  }
  return updated.length;
}
