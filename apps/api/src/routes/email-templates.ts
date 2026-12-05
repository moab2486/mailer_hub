import { Router } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { OrganizationRole } from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import {
  resolveEmailTemplateContent,
  validateInlineImageAttachments,
  validateEmailTemplate,
} from "../email-templates.js";
import { type SmtpConnectionSettings } from "../smtp-transport.js";
import { sendTestEmail } from "../test-email.js";
import { getActiveSendingRestriction } from "../sending-governance.js";
import {
  MAX_TEMPLATE_ATTACHMENT_BYTES,
  MAX_TEMPLATE_ATTACHMENT_COUNT,
  MAX_TEMPLATE_ATTACHMENT_TOTAL_BYTES,
  inspectTemplateAttachment,
  snapshotTemplateAttachment,
  toSmtpAttachment,
  TemplateAttachmentError,
  TemplateAttachmentLimitError,
} from "../template-attachments.js";

export const emailTemplateRouter = Router();

const contentSchema = z.object({
  subject: z.string().max(200),
  htmlContent: z.string().max(500_000),
  textContent: z.string().max(200_000).optional(),
}).strict();
const validationSchema = contentSchema.extend({ templateId: z.string().uuid().optional() }).strict();

const createSchema = contentSchema.extend({
  name: z.string().trim().min(1).max(120),
}).strict();

const updateSchema = createSchema.partial().strict()
  .refine((value) => Object.keys(value).length > 0, "Provide at least one field to update");

const testSendSchema = z.object({
  recipient: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  smtpConfigurationId: z.string().uuid(),
}).strict();
const duplicateSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();

const testSendRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Template test-send limit reached; try again later" },
});
const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_TEMPLATE_ATTACHMENT_BYTES, files: 1, fields: 0 },
});
const attachmentRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Template attachment upload limit reached; try again later" },
});

function prismaErrorCode(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

emailTemplateRouter.use(
  authenticate,
  requireOrganization,
  requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN),
);

emailTemplateRouter.get("/", async (req, res) => {
  const templates = await prisma.emailTemplate.findMany({
    where: { organizationId: req.auth!.organizationId },
    orderBy: { updatedAt: "desc" },
  });
  res.json(templates);
});

emailTemplateRouter.get("/:id/attachments", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  const template = await prisma.emailTemplate.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: {
      attachments: {
        select: { id: true, filename: true, contentType: true, size: true, contentId: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!template) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  res.json(template.attachments);
});

emailTemplateRouter.get("/:id/attachments/:attachmentId", async (req, res) => {
  const templateId = z.string().uuid().safeParse(req.params.id);
  const attachmentId = z.string().uuid().safeParse(req.params.attachmentId);
  if (!templateId.success || !attachmentId.success) {
    res.status(400).json({ error: "Invalid template or attachment id" });
    return;
  }
  const attachment = await prisma.emailTemplateAttachment.findFirst({
    where: {
      id: attachmentId.data,
      templateId: templateId.data,
      template: { organizationId: req.auth!.organizationId },
    },
    select: { contentType: true, content: true, contentId: true },
  });
  if (!attachment || !attachment.contentId || !attachment.contentType.startsWith("image/")) {
    res.status(404).json({ error: "Inline image not found" });
    return;
  }
  res.setHeader("Content-Type", attachment.contentType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.send(Buffer.from(attachment.content));
});

emailTemplateRouter.post("/:id/attachments", attachmentRateLimit, (req, res, next) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  attachmentUpload.single("file")(req, res, (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError instanceof multer.MulterError && uploadError.code === "LIMIT_FILE_SIZE";
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? "Template attachments must be 5 MB or smaller" : "Upload one supported attachment",
      });
      return;
    }
    void addTemplateAttachment(req, res, id.data).catch(next);
  });
});

async function addTemplateAttachment(
  req: import("express").Request,
  res: import("express").Response,
  templateId: string,
) {
  if (!req.file) {
    res.status(400).json({ error: "Choose an attachment to upload" });
    return;
  }
  let attachment: ReturnType<typeof inspectTemplateAttachment>;
  try {
    attachment = inspectTemplateAttachment(req.file);
  } catch (error) {
    if (error instanceof TemplateAttachmentError) {
      res.status(400).json({ error: error.message });
      return;
    }
    throw error;
  }

  const organizationId = req.auth!.organizationId!;
  try {
    const saved = await prisma.$transaction(async (transaction) => {
      const template = await transaction.emailTemplate.findFirst({
        where: { id: templateId, organizationId },
        select: { id: true },
      });
      if (!template) return null;
      const current = await transaction.emailTemplateAttachment.aggregate({
        where: { templateId },
        _count: { _all: true },
        _sum: { size: true },
      });
      if (current._count._all >= MAX_TEMPLATE_ATTACHMENT_COUNT) {
        throw new TemplateAttachmentLimitError(`A template may have at most ${MAX_TEMPLATE_ATTACHMENT_COUNT} attachments.`);
      }
      if ((current._sum.size ?? 0) + attachment.size > MAX_TEMPLATE_ATTACHMENT_TOTAL_BYTES) {
        throw new TemplateAttachmentLimitError("Template attachments may total at most 10 MB.");
      }
      const created = await transaction.emailTemplateAttachment.create({
        data: { ...attachment, content: new Uint8Array(attachment.content), templateId },
        select: { id: true, filename: true, contentType: true, size: true, contentId: true, createdAt: true },
      });
      await writeAuditEvent(transaction, {
        organizationId,
        actorUserId: req.auth!.userId,
        action: "template.attachment_added",
        entityType: "email_template",
        entityId: templateId,
        metadata: { filename: created.filename, contentType: created.contentType, size: created.size },
      });
      return created;
    }, { isolationLevel: "Serializable" });
    if (!saved) {
      res.status(404).json({ error: "Email template not found" });
      return;
    }
    res.status(201).json(saved);
  } catch (error) {
    if (error instanceof TemplateAttachmentLimitError) {
      res.status(413).json({ error: error.message });
      return;
    }
    if (prismaErrorCode(error) === "P2034") {
      res.status(409).json({ error: "Attachment limits changed during upload; retry the request." });
      return;
    }
    throw error;
  }
}

emailTemplateRouter.delete("/:id/attachments/:attachmentId", async (req, res) => {
  const templateId = z.string().uuid().safeParse(req.params.id);
  const attachmentId = z.string().uuid().safeParse(req.params.attachmentId);
  if (!templateId.success || !attachmentId.success) {
    res.status(400).json({ error: "Invalid template or attachment id" });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const template = await prisma.emailTemplate.findFirst({
    where: { id: templateId.data, organizationId },
    select: { id: true },
  });
  if (!template) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  const removed = await prisma.$transaction(async (transaction) => {
    const attachment = await transaction.emailTemplateAttachment.findFirst({
      where: { id: attachmentId.data, templateId: template.id },
      select: { id: true, filename: true },
    });
    if (!attachment) return false;
    await transaction.emailTemplateAttachment.delete({ where: { id: attachment.id } });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "template.attachment_removed",
      entityType: "email_template",
      entityId: template.id,
      metadata: { filename: attachment.filename },
    });
    return true;
  });
  if (!removed) {
    res.status(404).json({ error: "Template attachment not found" });
    return;
  }
  res.status(204).end();
});

emailTemplateRouter.post("/validate", async (req, res) => {
  const parsed = validationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid email template content", details: parsed.error.flatten() });
    return;
  }
  let attachments: Array<{ contentId: string | null }> = [];
  if (parsed.data.templateId) {
    const template = await prisma.emailTemplate.findFirst({
      where: { id: parsed.data.templateId, organizationId: req.auth!.organizationId },
      select: { attachments: { select: { contentId: true } } },
    });
    if (!template) {
      res.status(404).json({ error: "Email template not found" });
      return;
    }
    attachments = template.attachments;
  }
  const content = resolveEmailTemplateContent(parsed.data);
  const issues = [
    ...validateEmailTemplate(content),
    ...validateInlineImageAttachments(content.htmlContent, attachments),
  ];
  res.json({ valid: issues.length === 0, issues, textContent: content.textContent });
});

emailTemplateRouter.post("/", async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid email template", details: parsed.error.flatten() });
    return;
  }
  const content = resolveEmailTemplateContent(parsed.data);
  try {
    const template = await prisma.$transaction(async (transaction) => {
      const created = await transaction.emailTemplate.create({
        data: { ...content, name: parsed.data.name, organizationId: req.auth!.organizationId! },
      });
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "template.created",
        entityType: "email_template",
        entityId: created.id,
      });
      return created;
    });
    res.status(201).json(template);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2002") {
      res.status(409).json({ error: "A template with this name already exists" });
      return;
    }
    throw error;
  }
});

emailTemplateRouter.post("/:id/duplicate", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = duplicateSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid duplicate name", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const source = await prisma.emailTemplate.findFirst({
    where: { id: id.data, organizationId },
    include: { attachments: true },
  });
  if (!source) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  try {
    const copy = await prisma.$transaction(async (transaction) => {
      const created = await transaction.emailTemplate.create({
        data: {
          organizationId,
          name: parsed.data.name,
          subject: source.subject,
          htmlContent: source.htmlContent,
          textContent: source.textContent,
          attachments: { create: source.attachments.map(snapshotTemplateAttachment) },
        },
      });
      await writeAuditEvent(transaction, {
        organizationId,
        actorUserId: req.auth!.userId,
        action: "template.duplicated",
        entityType: "email_template",
        entityId: created.id,
        metadata: { sourceTemplateId: source.id },
      });
      return created;
    });
    res.status(201).json(copy);
  } catch (error) {
    if (prismaErrorCode(error) === "P2002") {
      res.status(409).json({ error: "A template with this name already exists" });
      return;
    }
    throw error;
  }
});

emailTemplateRouter.post("/:id/test-send", testSendRateLimit, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = testSendSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "A valid test recipient and SMTP account are required" });
    return;
  }

  const organizationId = req.auth!.organizationId!;
  const restriction = await getActiveSendingRestriction(prisma, organizationId);
  if (restriction) {
    res.status(423).json({
      error: restriction.reason,
      sendingRestrictedUntil: restriction.until.toISOString(),
    });
    return;
  }
  const [template, smtp] = await Promise.all([
    prisma.emailTemplate.findFirst({
      where: { id: id.data, organizationId },
      include: { attachments: true },
    }),
    prisma.smtpConfiguration.findFirst({
      where: { id: parsed.data.smtpConfigurationId, organizationId },
      select: {
        id: true,
        name: true,
        host: true,
        port: true,
        secure: true,
        fromEmail: true,
        fromName: true,
        replyTo: true,
        connectionTimeoutSeconds: true,
        encryptedCredentials: true,
        isEnabled: true,
      },
    }),
  ]);
  if (!template) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  if (!smtp) {
    res.status(404).json({ error: "SMTP account not found" });
    return;
  }
  if (!smtp.isEnabled) {
    res.status(409).json({ error: "Enable this SMTP account before sending a test email" });
    return;
  }

  const content = resolveEmailTemplateContent(template);
  const issues = [
    ...validateEmailTemplate(content),
    ...validateInlineImageAttachments(template.htmlContent, template.attachments),
  ];
  if (issues.length > 0) {
    res.status(400).json({ error: "Fix template validation issues before sending a test", issues });
    return;
  }

  const settings: SmtpConnectionSettings = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    fromEmail: smtp.fromEmail,
    fromName: smtp.fromName,
    replyTo: smtp.replyTo,
    connectionTimeoutSeconds: smtp.connectionTimeoutSeconds,
    encryptedCredentials: smtp.encryptedCredentials,
  };
  const result = await sendTestEmail({
    settings,
    recipient: parsed.data.recipient,
    content,
    values: { sender_name: smtp.fromName ?? "" },
    attachments: template.attachments.map(toSmtpAttachment),
  });
  await prisma.$transaction(async (transaction) => {
    await transaction.smtpTestResult.create({
      data: {
        organizationId,
        smtpConfigurationId: smtp.id,
        type: "EMAIL",
        status: result.status,
        recipient: parsed.data.recipient,
        errorCategory: result.errorCategory,
        durationMs: result.durationMs,
      },
    });
    await writeAuditEvent(transaction, {
      organizationId,
      actorUserId: req.auth!.userId,
      action: "template.test_sent",
      entityType: "email_template",
      entityId: template.id,
      metadata: { status: result.status, errorCategory: result.errorCategory },
    });
  });
  const message = result.status === "SUCCEEDED"
    ? "Test email accepted by the SMTP server."
    : `Test email failed (${result.errorCategory}).`;
  res.json({ ...result, message });
});

emailTemplateRouter.patch("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = updateSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid email template update", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const existing = await prisma.emailTemplate.findFirst({
    where: { id: id.data, organizationId },
    select: { id: true, subject: true, htmlContent: true, textContent: true },
  });
  if (!existing) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  const mergedContent = resolveEmailTemplateContent({
    subject: parsed.data.subject ?? existing.subject,
    htmlContent: parsed.data.htmlContent ?? existing.htmlContent,
    textContent: parsed.data.textContent ?? existing.textContent,
  });
  const updateData = {
    ...parsed.data,
    textContent: mergedContent.textContent,
  };
  try {
    const template = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.emailTemplate.update({
        where: { id: existing.id },
        data: updateData,
      });
      await writeAuditEvent(transaction, {
        organizationId,
        actorUserId: req.auth!.userId,
        action: "template.updated",
        entityType: "email_template",
        entityId: updated.id,
        metadata: { changedFields: Object.keys(updateData).join(",") },
      });
      return updated;
    });
    res.json(template);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2002") {
      res.status(409).json({ error: "A template with this name already exists" });
      return;
    }
    throw error;
  }
});

emailTemplateRouter.delete("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid template id" });
    return;
  }
  const deleted = await prisma.$transaction(async (transaction) => {
    const result = await transaction.emailTemplate.deleteMany({
      where: { id: id.data, organizationId: req.auth!.organizationId },
    });
    if (result.count > 0) {
      await writeAuditEvent(transaction, {
        organizationId: req.auth!.organizationId!,
        actorUserId: req.auth!.userId,
        action: "template.deleted",
        entityType: "email_template",
        entityId: id.data,
      });
    }
    return result;
  });
  if (deleted.count === 0) {
    res.status(404).json({ error: "Email template not found" });
    return;
  }
  res.status(204).end();
});
