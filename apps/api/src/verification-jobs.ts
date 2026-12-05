import {
  CampaignStatus,
  ContactVerificationStatus,
  VerificationJobStatus,
  type Prisma,
} from "../generated/client/client.js";
import { prisma } from "./db.js";
import { chunks, VERIFICATION_CHUNK_SIZE, verificationQueue } from "./verification-queue.js";
import { unstartedVerification } from "./verification.js";

export interface VerificationContact {
  id: string;
  email: string;
}

export class VerificationContactsChangedError extends Error {}
export class VerificationQueueUnavailableError extends Error {}

export async function completeCampaignVerificationIfIdle(campaignId: string | null) {
  if (!campaignId) return;
  const activeJobs = await prisma.verificationJob.count({
    where: {
      campaignId,
      status: { in: [VerificationJobStatus.QUEUED, VerificationJobStatus.RUNNING] },
    },
  });
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, status: CampaignStatus.PENDING_VERIFICATION },
    select: { verificationDispatchComplete: true },
  });
  if (campaign?.verificationDispatchComplete && activeJobs === 0) {
    await prisma.campaign.updateMany({
      where: { id: campaignId, status: CampaignStatus.PENDING_VERIFICATION },
      data: { status: CampaignStatus.READY },
    });
  }
}

export async function createAndQueueVerificationJob(input: {
  organizationId: string;
  contacts: VerificationContact[];
  needsVerification: Prisma.ContactWhereInput;
  campaignId?: string;
}) {
  const { organizationId, contacts, needsVerification, campaignId } = input;
  if (contacts.length === 0) throw new Error("Cannot create an empty verification job");

  const job = await prisma.$transaction(async (transaction) => {
    const created = await transaction.verificationJob.create({
      data: { organizationId, campaignId, totalCount: contacts.length },
    });
    const claimed = await transaction.contact.updateMany({
      where: {
        organizationId,
        id: { in: contacts.map(({ id }) => id) },
        ...needsVerification,
      },
      data: {
        verificationStatus: ContactVerificationStatus.PENDING,
        verifiedAt: null,
        verificationJobId: created.id,
      },
    });
    if (claimed.count !== contacts.length) throw new VerificationContactsChangedError();
    for (const contactChunk of chunks(contacts, 500)) {
      await transaction.verificationResult.createMany({
        data: contactChunk.map(({ id: contactId, email }) => ({
          jobId: created.id,
          contactId,
          email,
        })),
      });
    }
    return created;
  });

  try {
    const results = await prisma.verificationResult.findMany({
      where: { jobId: job.id },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    await verificationQueue.addBulk(chunks(results, VERIFICATION_CHUNK_SIZE).map((resultChunk, index) => ({
      name: "verify-contact-chunk",
      data: {
        jobId: job.id,
        organizationId,
        resultIds: resultChunk.map(({ id }) => id),
      },
      opts: { jobId: `${job.id}-${index}` },
    })));
  } catch (error) {
    const classification = unstartedVerification("QUEUE_UNAVAILABLE");
    await prisma.$transaction(async (transaction) => {
      await transaction.verificationResult.updateMany({
        where: { jobId: job.id, status: ContactVerificationStatus.PENDING },
        data: {
          status: ContactVerificationStatus.UNKNOWN,
          confidence: classification.confidence,
          checks: classification.checks,
          reason: "QUEUE_UNAVAILABLE",
          smtpCheckStatus: "NOT_ATTEMPTED",
          completedAt: new Date(),
        },
      });
      await transaction.contact.updateMany({
        where: { organizationId, verificationJobId: job.id },
        data: {
          verificationStatus: ContactVerificationStatus.UNKNOWN,
          verifiedAt: null,
          verificationJobId: null,
        },
      });
      await transaction.verificationJob.update({
        where: { id: job.id },
        data: {
          status: VerificationJobStatus.FAILED,
          processedCount: contacts.length,
          unknownCount: contacts.length,
          failureMessage: "Verification queue is unavailable.",
          completedAt: new Date(),
        },
      });
    });
    await completeCampaignVerificationIfIdle(campaignId ?? null);
    throw new VerificationQueueUnavailableError("Could not queue contact verification", { cause: error });
  }
  return job;
}
