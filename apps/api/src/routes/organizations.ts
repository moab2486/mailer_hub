import { Router } from "express";
import { z } from "zod";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { OrganizationRole } from "../../generated/client/client.js";
import { writeAuditEvent } from "../audit-log.js";

export const organizationRouter = Router();
organizationRouter.use(authenticate, requireOrganization);

const organizationUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120),
}).strict();

organizationRouter.get("/current", async (req, res) => {
  const organization = await prisma.organization.findUnique({
    where: { id: req.auth!.organizationId },
    select: { id: true, name: true, slug: true, createdAt: true },
  });
  if (!organization) {
    res.status(404).json({ error: "Organization not found" });
    return;
  }
  res.json({ ...organization, role: req.auth!.role });
});

organizationRouter.patch(
  "/current",
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
  async (req, res) => {
    const parsed = organizationUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid organization profile", details: parsed.error.flatten() });
      return;
    }
    const organization = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.organization.update({
        where: { id: req.auth!.organizationId! },
        data: { name: parsed.data.name },
        select: { id: true, name: true, slug: true, createdAt: true },
      });
      await writeAuditEvent(transaction, {
        organizationId: updated.id,
        actorUserId: req.auth!.userId,
        action: "organization.updated",
        entityType: "organization",
        entityId: updated.id,
        metadata: { name: updated.name },
      });
      return updated;
    });
    res.json({ ...organization, role: req.auth!.role });
  },
);

organizationRouter.get("/members", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN), async (req, res) => {
  const memberships = await prisma.membership.findMany({
    where: { organizationId: req.auth!.organizationId },
    select: { role: true, createdAt: true, user: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json(memberships);
});
