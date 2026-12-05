import { app } from "./app.js";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { prisma } from "./db.js";
import { redis, campaignQueue } from "./redis.js";
import { verificationQueue } from "./verification-queue.js";
import { verificationWorker } from "./verification-worker.js";
import { campaignWorker, recoverScheduledCampaigns } from "./campaign-worker.js";

const server = app.listen(config.API_PORT, () => {
  logger.info({ port: config.API_PORT }, "Mailer Hub API listening");
});
void recoverScheduledCampaigns().catch((error: unknown) => {
  logger.error({ err: error }, "Could not recover scheduled campaigns at startup");
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down");
  server.close(async (error) => {
    if (error) logger.error({ err: error }, "HTTP server shutdown failed");
    let failed = Boolean(error);
    async function closeGroup(operations: Array<{ name: string; close: () => Promise<unknown> }>) {
      const results = await Promise.allSettled(operations.map(({ close }) => close()));
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          failed = true;
          logger.error({ err: result.reason }, `Could not close ${operations[index]!.name}`);
        }
      });
    }

    await closeGroup([
      { name: "verification worker", close: () => verificationWorker.close() },
      { name: "campaign worker", close: () => campaignWorker.close() },
    ]);
    await closeGroup([
      { name: "verification queue", close: () => verificationQueue.close() },
      { name: "campaign queue", close: () => campaignQueue.close() },
    ]);
    await closeGroup([
      { name: "Redis", close: () => redis.quit() },
      { name: "database", close: () => prisma.$disconnect() },
    ]);
    process.exit(failed ? 1 : 0);
  });
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
