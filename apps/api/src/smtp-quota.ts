import { SmtpUsagePeriod, type Prisma } from "../generated/client/client.js";

export type SmtpQuotaPeriod = "DAILY" | "MONTHLY";

export class SmtpSendQuotaExceededError extends Error {
  constructor(readonly period: SmtpQuotaPeriod) {
    super(`${period.toLowerCase()} SMTP send quota reached`);
    this.name = "SmtpSendQuotaExceededError";
  }
}

export function getSmtpUsagePeriods(value: Date) {
  return [
    {
      periodType: SmtpUsagePeriod.DAILY,
      periodStart: new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate())),
    },
    {
      periodType: SmtpUsagePeriod.MONTHLY,
      periodStart: new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), 1)),
    },
  ] as const;
}

export function hasQuotaCapacity(sent: number, reserved: number, limit: number) {
  return limit === 0 || sent + reserved < limit;
}

export function getSmtpQuotaResetAt(period: SmtpQuotaPeriod, value: Date) {
  return period === "DAILY"
    ? new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate() + 1))
    : new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 1));
}

export async function reserveSmtpSendQuota(
  transaction: Prisma.TransactionClient,
  smtpConfigurationId: string,
  limits: { dailySendLimit: number; monthlySendLimit: number },
  startedAt: Date,
) {
  const [daily, monthly] = getSmtpUsagePeriods(startedAt);
  for (const period of [daily, monthly]) {
    await transaction.smtpSendUsage.upsert({
      where: {
        smtpConfigurationId_periodType_periodStart: {
          smtpConfigurationId,
          periodType: period.periodType,
          periodStart: period.periodStart,
        },
      },
      create: {
        smtpConfigurationId,
        periodType: period.periodType,
        periodStart: period.periodStart,
      },
      update: {},
    });
  }

  const dailyLimit = limits.dailySendLimit;
  const dailyReserved = await transaction.$executeRaw`
    UPDATE "SmtpSendUsage"
    SET "reserved" = "reserved" + 1, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "smtpConfigurationId" = ${smtpConfigurationId}::uuid
      AND "periodType" = ${daily.periodType}::"SmtpUsagePeriod"
      AND "periodStart" = ${daily.periodStart}::date
      AND (${dailyLimit} = 0 OR "sent" + "reserved" < ${dailyLimit})
  `;
  if (dailyReserved !== 1) throw new SmtpSendQuotaExceededError("DAILY");

  const monthlyLimit = limits.monthlySendLimit;
  const monthlyReserved = await transaction.$executeRaw`
    UPDATE "SmtpSendUsage"
    SET "reserved" = "reserved" + 1, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "smtpConfigurationId" = ${smtpConfigurationId}::uuid
      AND "periodType" = ${monthly.periodType}::"SmtpUsagePeriod"
      AND "periodStart" = ${monthly.periodStart}::date
      AND (${monthlyLimit} = 0 OR "sent" + "reserved" < ${monthlyLimit})
  `;
  if (monthlyReserved !== 1) throw new SmtpSendQuotaExceededError("MONTHLY");
}

export async function finalizeSmtpSendQuota(
  transaction: Prisma.TransactionClient,
  smtpConfigurationId: string,
  startedAt: Date,
  countAsSent: boolean,
) {
  const periods = getSmtpUsagePeriods(startedAt);
  for (const period of periods) {
    const updated = await transaction.$executeRaw`
      UPDATE "SmtpSendUsage"
      SET "reserved" = "reserved" - 1,
          "sent" = "sent" + ${countAsSent ? 1 : 0},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "smtpConfigurationId" = ${smtpConfigurationId}::uuid
        AND "periodType" = ${period.periodType}::"SmtpUsagePeriod"
        AND "periodStart" = ${period.periodStart}::date
        AND "reserved" > 0
    `;
    if (updated !== 1) throw new Error("SMTP send quota reservation could not be finalized");
  }
}

export async function finalizeInterruptedSmtpReservations(
  transaction: Prisma.TransactionClient,
  campaignId: string,
) {
  const attempts = await transaction.smtpDeliveryAttempt.findMany({
    where: {
      recipient: { campaignId },
      status: "SENDING",
      quotaReservationActive: true,
    },
    select: {
      id: true,
      startedAt: true,
      recipient: { select: { campaign: { select: { smtpConfigurationId: true } } } },
    },
  });
  let finalized = 0;
  for (const attempt of attempts) {
    const updated = await transaction.smtpDeliveryAttempt.updateMany({
      where: { id: attempt.id, status: "SENDING", quotaReservationActive: true },
      data: {
        status: "UNKNOWN",
        completedAt: new Date(),
        quotaReservationActive: false,
      },
    });
    if (updated.count === 0) continue;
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
    finalized += 1;
  }
  return finalized;
}
