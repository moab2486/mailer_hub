import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { config } from "./config.js";

export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

export const CAMPAIGN_QUEUE_NAME = "campaigns";
export const campaignQueue = new Queue(CAMPAIGN_QUEUE_NAME, { connection: redis });
