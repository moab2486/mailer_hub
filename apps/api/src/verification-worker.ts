import { Worker, type Job } from "bullmq";
import {
  ContactVerificationStatus,
  SuppressionReason,
  VerificationJobStatus,
  type Prisma,
} from "../generated/client/client.js";
import { prisma } from "./db.js";
import { logger } from "./logger.js";
import { writeAuditEvent } from "./audit-log.js";
import { redis } from "./redis.js";
import { sendOperationalAlert } from "./operations-alerts.js";
import { registerWorkerHealth } from "./worker-health.js";
import { classifyEmailAddress, unknownVerification } from "./verification.js";
import { VERIFICATION_QUEUE_NAME, type VerificationChunk } from "./verification-queue.js";
import { completeCampaignVerificationIfIdle } from "./verification-jobs.js";
import { isSuppressed, skipPendingCampaignRecipients } from "./suppression-utils.js";

const RESULT_CONCURRENCY = 5;

function statusCounter(status: ContactVerificationStatus): Prisma.VerificationJobUpdateManyMutationInput {
  switch (status) {
    case ContactVerificationStatus.PENDING:
      throw new Error("Cannot count a pending verification result");
    case ContactVerificationStatus.VALID:
      return { validCount: { increment: 1 } };
    case ContactVerificationStatus.INVALID:
      return { invalidCount: { increment: 1 } };
    case ContactVerificationStatus.RISKY:
      return { riskyCount: { increment: 1 } };
    case ContactVerificationStatus.DISPOSABLE:
      return { disposableCount: { increment: 1 } };
    case ContactVerificationStatus.CATCH_ALL:
      return { catchAllCount: { increment: 1 } };
    case ContactVerificationStatus.ROLE_BASED:
      return { roleBasedCount: { increment: 1 } };
    case ContactVerificationStatus.UNKNOWN:
      return { unknownCount: { increment: 1 } };
  }
}

async function processResult(jobId: string, organizationId: string, resultId: string) {
  const result = await prisma.verificationResult.findFirst({
    where: { id: resultId, jobId, status: ContactVerificationStatus.PENDING },
  });
  if (!result) return false;

  const suppressed = await isSuppressed(prisma, organizationId, result.email);
  const classification = suppressed
    ? unknownVerification(result.email, "SUPPRESSED_ADDRESS")
    : await classifyEmailAddress(result.email);
  if (classification.status === ContactVerificationStatus.PENDING) {
    throw new Error("Verification produced a non-final status");
  }
  const completedAt = new Date();

  return prisma.$transaction(async (transaction) => {
    const savedResult = await transaction.verificationResult.updateMany({
      where: { id: result.id, status: ContactVerificationStatus.PENDING },
      data: {
        status: classification.status,
        confidence: classification.confidence,
        checks: classification.checks,
        reason: classification.reason,
        mxHosts: classification.mxHosts,
        flags: classification.flags,
        smtpCheckStatus: classification.smtpCheckStatus,
        completedAt,
      },
    });
    if (savedResult.count === 0) return false;

    if (classification.status === ContactVerificationStatus.INVALID) {
      const suppression = await transaction.suppression.createMany({
        data: [{
          organizationId,
          email: result.email,
          reason: SuppressionReason.INVALID,
          detail: classification.reason ?? "Address failed permanent verification checks.",
        }],
        skipDuplicates: true,
      });
      await transaction.contactListMember.deleteMany({
        where: {
          contact: { organizationId, email: result.email },
        },
      });
      await skipPendingCampaignRecipients(
        transaction,
        organizationId,
        result.email,
        SuppressionReason.INVALID,
      );
      if (suppression.count > 0) {
        await writeAuditEvent(transaction, {
          organizationId,
          action: "suppression.created",
          entityType: "suppression",
          metadata: { reason: SuppressionReason.INVALID, source: "email_verification" },
        });
      }
    }

    if (result.contactId) {
      await transaction.contact.updateMany({
        where: {
          id: result.contactId,
          organizationId,
          verificationJobId: jobId,
        },
        data: {
          verificationStatus: classification.status,
          verifiedAt: classification.reason === "SUPPRESSED_ADDRESS" ? null : completedAt,
          verificationJobId: null,
        },
      });
    }

    const updatedJob = await transaction.verificationJob.updateMany({
      where: { id: jobId, status: VerificationJobStatus.RUNNING },
      data: {
        processedCount: { increment: 1 },
        ...statusCounter(classification.status),
      },
    });
    if (updatedJob.count === 0) throw new Error("Verification job is no longer active");

    const currentJob = await transaction.verificationJob.findUnique({
      where: { id: jobId },
      select: { processedCount: true, totalCount: true },
    });
    if (currentJob && currentJob.processedCount >= currentJob.totalCount) {
      await transaction.verificationJob.updateMany({
        where: { id: jobId, status: VerificationJobStatus.RUNNING },
        data: { status: VerificationJobStatus.COMPLETED, completedAt },
      });
    }
    return true;
  });
}

async function markJobFailed(jobId: string, organizationId: string) {
  await prisma.$transaction(async (transaction) => {
    const job = await transaction.verificationJob.findFirst({
      where: { id: jobId, organizationId, status: { in: [VerificationJobStatus.QUEUED, VerificationJobStatus.RUNNING] } },
      select: { id: true },
    });
    if (!job) return;

    const pendingResults = await transaction.verificationResult.findMany({
      where: { jobId, status: ContactVerificationStatus.PENDING },
      select: { id: true, contactId: true, email: true },
    });
    let updatedCount = 0;
    for (const result of pendingResults) {
      const classification = unknownVerification(result.email, "PROCESSING_FAILED");
      const update = await transaction.verificationResult.updateMany({
        where: { id: result.id, status: ContactVerificationStatus.PENDING },
        data: {
          status: ContactVerificationStatus.UNKNOWN,
          confidence: classification.confidence,
          checks: classification.checks,
          reason: "PROCESSING_FAILED",
          smtpCheckStatus: "NOT_ATTEMPTED",
          completedAt: new Date(),
        },
      });
      if (update.count === 0) continue;
      updatedCount += 1;
      if (result.contactId) {
        await transaction.contact.updateMany({
          where: { id: result.contactId, organizationId, verificationJobId: jobId },
          data: {
            verificationStatus: ContactVerificationStatus.UNKNOWN,
            verifiedAt: null,
            verificationJobId: null,
          },
        });
      }
    }
    await transaction.verificationJob.updateMany({
      where: { id: jobId, status: { in: [VerificationJobStatus.QUEUED, VerificationJobStatus.RUNNING] } },
      data: {
        status: VerificationJobStatus.FAILED,
        failureMessage: "Verification processing failed after retries.",
        processedCount: { increment: updatedCount },
        unknownCount: { increment: updatedCount },
        completedAt: new Date(),
      },
    });
  });
  const failedJob = await prisma.verificationJob.findFirst({
    where: { id: jobId, organizationId },
    select: { campaignId: true },
  });
  await completeCampaignVerificationIfIdle(failedJob?.campaignId ?? null);
}

export const verificationWorker = new Worker<VerificationChunk>(
  VERIFICATION_QUEUE_NAME,
  async (queueJob: Job<VerificationChunk>) => {
    const { jobId, organizationId, resultIds } = queueJob.data;
    const job = await prisma.verificationJob.findFirst({
      where: { id: jobId, organizationId },
      select: { status: true },
    });
    if (!job || job.status === VerificationJobStatus.COMPLETED || job.status === VerificationJobStatus.FAILED) return;

    await prisma.verificationJob.updateMany({
      where: { id: jobId, status: VerificationJobStatus.QUEUED },
      data: { status: VerificationJobStatus.RUNNING, startedAt: new Date() },
    });
    let processed = 0;
    for (let offset = 0; offset < resultIds.length; offset += RESULT_CONCURRENCY) {
      const batch = resultIds.slice(offset, offset + RESULT_CONCURRENCY);
      const completed = await Promise.all(batch.map((resultId) => processResult(jobId, organizationId, resultId)));
      processed += completed.filter(Boolean).length;
      await queueJob.updateProgress(processed);
    }
    const completedJob = await prisma.verificationJob.findFirst({
      where: { id: jobId, organizationId, status: VerificationJobStatus.COMPLETED },
      select: { campaignId: true },
    });
    await completeCampaignVerificationIfIdle(completedJob?.campaignId ?? null);
    return { processed };
  },
  { connection: redis, concurrency: 2 },
);
registerWorkerHealth("verification", verificationWorker);

verificationWorker.on("failed", (job, error) => {
  if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
  const { jobId, organizationId } = job.data;
  void markJobFailed(jobId, organizationId).catch((failure) => {
    logger.error({ err: failure, verificationJobId: jobId }, "Could not mark verification job as failed");
  });
  logger.error({ err: error, verificationJobId: jobId }, "Verification chunk failed after retries");
  void sendOperationalAlert("verification.job.failed", "An email-verification job failed after exhausting retries.");
});

verificationWorker.on("error", (error) => {
  logger.error({ err: error }, "Verification worker error");
});
