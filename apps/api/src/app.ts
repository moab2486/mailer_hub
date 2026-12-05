import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import pino from "pino";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { prisma } from "./db.js";
import { campaignQueue, redis } from "./redis.js";
import { verificationQueue } from "./verification-queue.js";
import { getWorkerHealth } from "./worker-health.js";
import { sendOperationalAlert } from "./operations-alerts.js";
import { authRouter } from "./routes/auth.js";
import { organizationRouter } from "./routes/organizations.js";
import { smtpConfigurationRouter } from "./routes/smtp-configurations.js";
import { contactRouter } from "./routes/contacts.js";
import { contactListRouter } from "./routes/contact-lists.js";
import { suppressionRouter } from "./routes/suppressions.js";
import { verificationRouter } from "./routes/verifications.js";
import { emailTemplateRouter } from "./routes/email-templates.js";
import { campaignRouter } from "./routes/campaigns.js";
import { unsubscribeRouter } from "./routes/unsubscribe.js";
import { deliveryWebhookRouter } from "./routes/delivery-webhook.js";
import { trackingRouter } from "./routes/tracking.js";
import { reportRouter } from "./routes/reports.js";
import { auditLogRouter } from "./routes/audit-logs.js";
import { globalSuppressionRouter } from "./routes/global-suppressions.js";

export const app = express();
app.disable("x-powered-by");
app.set("trust proxy", config.TRUSTED_PROXIES.length ? config.TRUSTED_PROXIES : false);
app.use(helmet());
const allowedOrigins = new Set([
  config.WEB_ORIGIN,
  "mailerhub://app",
  ...(config.NODE_ENV === "production"
    ? []
    : [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
      ]),
]);
app.use(cors({
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
  credentials: true,
}));
app.use("/api/unsubscribe", express.urlencoded({ extended: false, limit: "1kb" }));
app.use("/api/templates", express.json({ limit: "800kb" }));
app.use("/api/webhooks", express.raw({ type: "application/json", limit: "32kb" }));
app.use(express.json({ limit: "32kb" }));
app.use(pinoHttp({
  logger,
  serializers: {
    req: (request) => {
      const serialized = pino.stdSerializers.req(request);
    if (request.url?.startsWith("/api/tracking/")) {
      return { ...serialized, url: "/api/tracking/[redacted]" };
    }
    if (request.url?.startsWith("/api/unsubscribe/")) {
      return { ...serialized, url: "/api/unsubscribe/[redacted]" };
    }
    return serialized;
    },
  },
}));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));

async function checkWithin<T>(operation: Promise<T>, timeoutMs = 2_500) {
  let timer: NodeJS.Timeout | undefined;
  try {
  return await Promise.race([
    operation,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Health check timed out")), timeoutMs);
      timer.unref();
    }),
  ]);
  } finally {
  if (timer) clearTimeout(timer);
  }
}

app.get("/health", async (_req, res) => {
  const [databaseCheck, redisCheck, campaignQueueCheck, verificationQueueCheck] = await Promise.allSettled([
  checkWithin(prisma.$queryRaw`SELECT 1`),
  checkWithin(redis.ping()),
  checkWithin(campaignQueue.getJobCounts("waiting", "active", "delayed", "failed")),
  checkWithin(verificationQueue.getJobCounts("waiting", "active", "delayed", "failed")),
  ]);
  const workers = getWorkerHealth();
  const campaignCounts = campaignQueueCheck.status === "fulfilled" ? campaignQueueCheck.value : null;
  const verificationCounts = verificationQueueCheck.status === "fulfilled" ? verificationQueueCheck.value : null;
  const services = {
  database: databaseCheck.status === "fulfilled" ? "ok" : "unavailable",
  redis: redisCheck.status === "fulfilled" ? "ok" : "unavailable",
  campaignWorker: workers.campaign?.status ?? "starting",
  verificationWorker: workers.verification?.status ?? "starting",
  campaignQueue: campaignQueueCheck.status === "fulfilled" ? "ok" : "unavailable",
  verificationQueue: verificationQueueCheck.status === "fulfilled" ? "ok" : "unavailable",
  };
  const healthy = services.database === "ok"
    && services.redis === "ok"
    && services.campaignQueue === "ok"
    && services.verificationQueue === "ok"
    && services.campaignWorker === "ready"
    && services.verificationWorker === "ready";
  if (Object.values(services).some((status) => status === "unavailable" || status === "degraded" || status === "stopped")) {
  void sendOperationalAlert("service.health.degraded", "One or more Mailer Hub services or workers are unhealthy.");
  }
  res.status(healthy ? 200 : 503).json({
  status: healthy ? "ok" : "degraded",
  services,
  workers,
  queues: {
    campaigns: campaignCounts,
    verifications: verificationCounts,
  },
  });
});
app.use("/api/auth", authRouter);
app.use("/api/organizations", organizationRouter);
app.use("/api/smtp-configurations", smtpConfigurationRouter);
app.use("/api/contacts", contactRouter);
app.use("/api/contact-lists", contactListRouter);
app.use("/api/suppressions", suppressionRouter);
app.use("/api/verifications", verificationRouter);
app.use("/api/templates", emailTemplateRouter);
app.use("/api/unsubscribe", unsubscribeRouter);
app.use("/api/campaigns", campaignRouter);
app.use("/api/tracking", trackingRouter);
app.use("/api/webhooks/delivery", deliveryWebhookRouter);
app.use("/api/reports", reportRouter);
app.use("/api/audit-logs", auditLogRouter);
app.use("/api/platform/global-suppressions", globalSuppressionRouter);
app.use((_req, res) => res.status(404).json({ error: "Not found" }));
app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  req.log.error({ err: error }, "Unhandled request error");
  res.status(500).json({ error: "Internal server error" });
});
