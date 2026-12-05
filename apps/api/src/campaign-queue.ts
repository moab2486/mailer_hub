import { CAMPAIGN_QUEUE_NAME, campaignQueue } from "./redis.js";

export { CAMPAIGN_QUEUE_NAME } from "./redis.js";

export interface CampaignJobData {
  campaignId: string;
  generation: number;
}

export const campaignQueuePriority = {
  immediate: 1,
  scheduled: 5,
} as const;

type CampaignQueuePriority = (typeof campaignQueuePriority)[keyof typeof campaignQueuePriority];

export function enqueueCampaign(
  campaignId: string,
  generation: number,
  options: { delayMs?: number; priority?: CampaignQueuePriority } = {},
) {
  return campaignQueue.add(
    "execute-campaign",
    { campaignId, generation },
    {
      jobId: `${campaignId}-${generation}`,
      delay: options.delayMs ?? 0,
      priority: options.priority ?? campaignQueuePriority.immediate,
      attempts: 3,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    },
  );
}
