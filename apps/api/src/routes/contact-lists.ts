import { Router } from "express";
import { z } from "zod";
import { OrganizationRole } from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { findSuppressedEmails } from "../suppression-utils.js";

export const contactListRouter = Router();

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
}).strict();

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "Provide at least one field to update");

const contactIdsSchema = z.object({
  contactIds: z.array(z.string().uuid()).min(1).max(500),
}).strict().refine(({ contactIds }) => new Set(contactIds).size === contactIds.length, "Contact ids must be unique");

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

contactListRouter.use(authenticate, requireOrganization);

contactListRouter.get("/", async (req, res) => {
  const lists = await prisma.contactList.findMany({
    where: { organizationId: req.auth!.organizationId },
    include: { _count: { select: { members: true } } },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  res.json(lists.map(({ _count, ...list }) => ({ ...list, memberCount: _count.members })));
});

contactListRouter.post("/", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid mailing list", details: parsed.error.flatten() });
    return;
  }
  try {
    const list = await prisma.contactList.create({
      data: { ...parsed.data, description: parsed.data.description ?? null, organizationId: req.auth!.organizationId! },
    });
    res.status(201).json({ ...list, memberCount: 0 });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "A mailing list with this name already exists in this organization" });
      return;
    }
    throw error;
  }
});

contactListRouter.get("/:id/contacts", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  const list = await prisma.contactList.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true },
  });
  if (!list) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  const members = await prisma.contactListMember.findMany({
    where: { listId: list.id, contact: { organizationId: req.auth!.organizationId } },
    select: {
      createdAt: true,
      contact: {
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          verificationStatus: true,
          customFields: true,
          sourceImport: { select: { filename: true, createdAt: true } },
        },
      },
    },
    orderBy: { contact: { email: "asc" } },
  });
  res.json(members.map(({ contact, createdAt }) => ({ ...contact, addedAt: createdAt })));
});

contactListRouter.post("/:id/contacts", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = contactIdsSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact selection", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const result = await prisma.$transaction(async (transaction) => {
    const list = await transaction.contactList.findFirst({
      where: { id: id.data, organizationId },
      select: { id: true },
    });
    if (!list) return null;

    const contacts = await transaction.contact.findMany({
      where: { id: { in: parsed.data.contactIds }, organizationId },
      select: { id: true, email: true },
    });
    const contactById = new Map(contacts.map((contact) => [contact.id, contact]));
    const suppressedEmails = await findSuppressedEmails(
      transaction,
      organizationId,
      contacts.map(({ email }) => email),
    );
    const eligible = contacts.filter(({ email }) => !suppressedEmails.has(email));
    const inserted = await transaction.contactListMember.createMany({
      data: eligible.map(({ id: contactId }) => ({ listId: list.id, contactId })),
      skipDuplicates: true,
    });
    return {
      added: inserted.count,
      alreadyMember: eligible.length - inserted.count,
      missingContactIds: parsed.data.contactIds.filter((contactId) => !contactById.has(contactId)),
      suppressedContactIds: contacts
        .filter(({ email }) => suppressedEmails.has(email))
        .map(({ id: contactId }) => contactId),
    };
  }, { isolationLevel: "Serializable" });

  if (!result) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  res.json(result);
});

contactListRouter.delete("/:id/contacts", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = contactIdsSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact selection", details: parsed.error.flatten() });
    return;
  }
  const list = await prisma.contactList.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true },
  });
  if (!list) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  const removed = await prisma.contactListMember.deleteMany({
    where: { listId: list.id, contactId: { in: parsed.data.contactIds } },
  });
  res.json({ removed: removed.count });
});

contactListRouter.get("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  const list = await prisma.contactList.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    include: { _count: { select: { members: true } } },
  });
  if (!list) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  const { _count, ...fields } = list;
  res.json({ ...fields, memberCount: _count.members });
});

contactListRouter.patch("/:id", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = updateSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid mailing list update", details: parsed.error.flatten() });
    return;
  }
  const existing = await prisma.contactList.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: { id: true },
  });
  if (!existing) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  try {
    const list = await prisma.contactList.update({
      where: { id: existing.id },
      data: parsed.data,
      include: { _count: { select: { members: true } } },
    });
    const { _count, ...fields } = list;
    res.json({ ...fields, memberCount: _count.members });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "A mailing list with this name already exists in this organization" });
      return;
    }
    throw error;
  }
});

contactListRouter.delete("/:id", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid mailing list id" });
    return;
  }
  const deleted = await prisma.contactList.deleteMany({
    where: { id: id.data, organizationId: req.auth!.organizationId },
  });
  if (deleted.count === 0) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  res.status(204).end();
});
