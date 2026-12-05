import { Router } from "express";
import { z } from "zod";
import { OrganizationRole } from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";

export const auditLogRouter = Router();

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  action: z.string().regex(/^[a-z0-9._-]{1,120}$/).optional(),
}).strict();

auditLogRouter.use(
  authenticate,
  requireOrganization,
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
);

auditLogRouter.get("/", async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid audit-log filters", details: parsed.error.flatten() });
    return;
  }
  const where = {
    organizationId: req.auth!.organizationId!,
    ...(parsed.data.action ? { action: parsed.data.action } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: {
        id: true,
        actorUserId: true,
        actor: { select: { name: true, email: true } },
        action: true,
        entityType: true,
        entityId: true,
        metadata: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.auditLog.count({ where }),
  ]);
  res.json({
    items,
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
  });
});
