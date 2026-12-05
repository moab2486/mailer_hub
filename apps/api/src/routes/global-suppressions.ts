import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { GlobalSuppressionAction, SuppressionReason } from "../../generated/client/client.js";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { matchesGlobalSuppressionToken } from "../global-suppression-auth.js";
import { skipPendingCampaignRecipients } from "../suppression-utils.js";

export const globalSuppressionRouter = Router();

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).optional(),
  reason: z.nativeEnum(SuppressionReason).optional(),
}).strict();

const createSchema = z.object({
  email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  reason: z.nativeEnum(SuppressionReason),
  detail: z.string().trim().max(500).nullable().optional(),
}).strict();

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

globalSuppressionRouter.use(rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
}));

globalSuppressionRouter.use((req, res, next) => {
  if (!config.GLOBAL_SUPPRESSION_ADMIN_TOKEN) {
    res.status(503).json({ error: "Global suppression administration is not configured" });
    return;
  }
  if (!matchesGlobalSuppressionToken(req.header("authorization"), config.GLOBAL_SUPPRESSION_ADMIN_TOKEN)) {
    res.status(401).json({ error: "Invalid platform authorization" });
    return;
  }
  next();
});

globalSuppressionRouter.get("/", async (req, res) => {
  const parsed = pageSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid global suppression filters", details: parsed.error.flatten() });
    return;
  }
  const where = {
    ...(parsed.data.email ? { email: parsed.data.email } : {}),
    ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.globalSuppression.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.globalSuppression.count({ where }),
  ]);
  res.json({ items, total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

globalSuppressionRouter.get("/events", async (req, res) => {
  const parsed = pageSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid global suppression audit filters", details: parsed.error.flatten() });
    return;
  }
  const where = {
    ...(parsed.data.email ? { email: parsed.data.email } : {}),
    ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.globalSuppressionAuditEvent.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.globalSuppressionAuditEvent.count({ where }),
  ]);
  res.json({ items, total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

globalSuppressionRouter.post("/", async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid global suppression", details: parsed.error.flatten() });
    return;
  }
  try {
    const suppression = await prisma.$transaction(async (transaction) => {
      const created = await transaction.globalSuppression.create({
        data: { ...parsed.data, detail: parsed.data.detail ?? null },
      });
      await transaction.globalSuppressionAuditEvent.create({
        data: {
          email: created.email,
          action: GlobalSuppressionAction.CREATED,
          reason: created.reason,
          detail: created.detail,
        },
      });
      await transaction.contactListMember.deleteMany({
        where: { contact: { email: created.email } },
      });
      await skipPendingCampaignRecipients(
        transaction,
        null,
        created.email,
        created.reason,
      );
      return created;
    }, { isolationLevel: "Serializable" });
    res.status(201).json(suppression);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "This email address is already globally suppressed for this reason" });
      return;
    }
    throw error;
  }
});

globalSuppressionRouter.delete("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid global suppression id" });
    return;
  }
  const deleted = await prisma.$transaction(async (transaction) => {
    const suppression = await transaction.globalSuppression.findUnique({
      where: { id: id.data },
    });
    if (!suppression) return false;
    await transaction.globalSuppression.delete({ where: { id: suppression.id } });
    await transaction.globalSuppressionAuditEvent.create({
      data: {
        email: suppression.email,
        action: GlobalSuppressionAction.DELETED,
        reason: suppression.reason,
        detail: suppression.detail,
      },
    });
    return true;
  });
  if (!deleted) {
    res.status(404).json({ error: "Global suppression not found" });
    return;
  }
  res.status(204).end();
});
