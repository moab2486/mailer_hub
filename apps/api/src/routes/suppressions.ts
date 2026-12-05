import { Router } from "express";
import { z } from "zod";
import { OrganizationRole, SuppressionReason } from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import { skipPendingCampaignRecipients } from "../suppression-utils.js";

export const suppressionRouter = Router();

const createSchema = z.object({
  email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  reason: z.nativeEnum(SuppressionReason),
  detail: z.string().trim().max(500).nullable().optional(),
}).strict();

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

suppressionRouter.use(authenticate, requireOrganization);

suppressionRouter.get("/", async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid suppression filters", details: parsed.error.flatten() });
    return;
  }
  const where = { organizationId: req.auth!.organizationId };
  const [items, total] = await Promise.all([
    prisma.suppression.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.suppression.count({ where }),
  ]);
  res.json({ items, total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

suppressionRouter.post("/", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid suppression", details: parsed.error.flatten() });
    return;
  }
  try {
    const suppression = await prisma.$transaction(async (transaction) => {
      const created = await transaction.suppression.create({
        data: {
          ...parsed.data,
          detail: parsed.data.detail ?? null,
          organizationId: req.auth!.organizationId!,
        },
      });
      const contact = await transaction.contact.findUnique({
        where: {
          organizationId_email: {
            organizationId: req.auth!.organizationId!,
            email: parsed.data.email,
          },
        },
        select: { id: true },
      });
      if (contact) {
        await transaction.contactListMember.deleteMany({ where: { contactId: contact.id } });
      }
      await skipPendingCampaignRecipients(
        transaction,
        req.auth!.organizationId!,
        parsed.data.email,
        parsed.data.reason,
      );
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "suppression.created",
        entityType: "suppression",
        entityId: created.id,
        metadata: { reason: created.reason },
      });
      return created;
    }, { isolationLevel: "Serializable" });
    res.status(201).json(suppression);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "This email address is already suppressed in this organization" });
      return;
    }
    throw error;
  }
});

suppressionRouter.delete("/:id", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid suppression id" });
    return;
  }
  const deleted = await prisma.$transaction(async (transaction) => {
    const result = await transaction.suppression.deleteMany({
      where: { id: id.data, organizationId: req.auth!.organizationId },
    });
    if (result.count > 0) {
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "suppression.deleted",
        entityType: "suppression",
        entityId: id.data,
      });
    }
    return result;
  });
  if (deleted.count === 0) {
    res.status(404).json({ error: "Suppression not found" });
    return;
  }
  res.status(204).end();
});
