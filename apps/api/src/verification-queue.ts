import { Queue } from "bullmq";
import { redis } from "./redis.js";

export const VERIFICATION_QUEUE_NAME = "email-verifications";
export const VERIFICATION_CHUNK_SIZE = 50;

export interface VerificationChunk {
  jobId: string;
  organizationId: string;
  resultIds: string[];
}

export const verificationQueue = new Queue<VerificationChunk>(VERIFICATION_QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 1_000 },
    removeOnComplete: 1_000,
    removeOnFail: 5_000,
  },
});

export function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}
