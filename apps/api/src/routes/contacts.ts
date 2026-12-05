import { once } from "node:events";
import { Router } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  ContactImportStatus,
  ContactVerificationStatus,
  OrganizationRole,
  Prisma,
} from "../../generated/client/client.js";
import { authenticate, requireOrganization, requireRoles } from "../auth.js";
import { prisma } from "../db.js";
import { writeAuditEvent } from "../audit-log.js";
import { csvCell } from "../report-utils.js";
import {
  ContactImportError,
  MAX_CONTACT_IMPORT_BYTES,
  parseContactImport,
} from "../contact-import.js";
import { findSuppressedEmails, isSuppressed } from "../suppression-utils.js";

export const contactRouter = Router();

const customFieldsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
  z.string().max(500),
).refine((fields) => Object.keys(fields).length <= 50, "A contact may have at most 50 custom fields")
  .refine(
    (fields) => !["email", "first_name", "last_name", "consent_at", "consent_source"].some((key) => key in fields),
    "Custom field names cannot use reserved contact or consent columns",
  );

const consentFieldsSchema = {
  consentAt: z.string().datetime({ offset: true })
    .transform((value) => new Date(value))
    .refine((value) => value.getTime() <= Date.now(), "Consent timestamp cannot be in the future")
    .optional(),
  consentSource: z.string().trim().min(1).max(240).optional(),
};

const createSchema = z.object({
  email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
  firstName: z.string().trim().max(120).nullable().optional(),
  lastName: z.string().trim().max(120).nullable().optional(),
  customFields: customFieldsSchema.optional().default({}),
  ...consentFieldsSchema,
}).strict().refine(
  ({ consentAt, consentSource }) => Boolean(consentAt) === Boolean(consentSource),
  "Provide both consentAt and consentSource to record marketing consent",
);

const updateSchema = z.object({
  email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).optional(),
  firstName: z.string().trim().max(120).nullable().optional(),
  lastName: z.string().trim().max(120).nullable().optional(),
  customFields: customFieldsSchema.optional(),
  ...consentFieldsSchema,
}).strict()
  .refine(
    ({ consentAt, consentSource }) => Boolean(consentAt) === Boolean(consentSource),
    "Provide both consentAt and consentSource to record marketing consent",
  )
  .refine((value) => Object.keys(value).length > 0, "Provide at least one field to update");

const querySchema = z.object({
  search: z.string().trim().max(120).optional(),
  verificationStatus: z.nativeEnum(ContactVerificationStatus).optional(),
  listId: z.string().uuid().optional(),
  customFieldKey: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/).optional(),
  customFieldValue: z.string().max(500).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict().refine(
  ({ customFieldKey, customFieldValue }) => Boolean(customFieldKey) === Boolean(customFieldValue),
  "Provide both customFieldKey and customFieldValue to filter a custom field",
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CONTACT_IMPORT_BYTES, files: 1, fields: 0 },
  fileFilter: (_req, file, callback) => {
    const extension = file.originalname.toLowerCase().split(".").at(-1);
    if (extension !== "csv" && extension !== "xlsx") {
      callback(new Error("Upload a CSV or XLSX file"));
      return;
    }
    callback(null, true);
  },
});

const importRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Contact import limit reached; try again later" },
});

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

async function addSuppressionStatus<T extends { email: string }>(contacts: T[], organizationId: string) {
  if (contacts.length === 0) return [];
  const suppressedEmails = await findSuppressedEmails(
    prisma,
    organizationId,
    contacts.map(({ email }) => email),
  );
  return contacts.map((contact) => ({ ...contact, isSuppressed: suppressedEmails.has(contact.email) }));
}

async function buildContactWhere(
  filters: z.infer<typeof querySchema>,
  organizationId: string,
): Promise<Prisma.ContactWhereInput | null> {
  if (filters.listId) {
    const list = await prisma.contactList.findFirst({
      where: { id: filters.listId, organizationId },
      select: { id: true },
    });
    if (!list) return null;
  }
  return {
    organizationId,
    ...(filters.search
      ? {
          OR: [
            { email: { contains: filters.search, mode: "insensitive" } },
            { firstName: { contains: filters.search, mode: "insensitive" } },
            { lastName: { contains: filters.search, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(filters.verificationStatus ? { verificationStatus: filters.verificationStatus } : {}),
    ...(filters.listId ? { listMemberships: { some: { listId: filters.listId } } } : {}),
    ...(filters.customFieldKey
      ? {
          customFields: {
            path: [filters.customFieldKey],
            equals: filters.customFieldValue,
          },
        }
      : {}),
  };
}

function customFieldObject(value: Prisma.JsonValue): Prisma.JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Prisma.JsonObject
    : {};
}

async function writeCsvChunk(response: import("express").Response, chunk: string) {
  if (response.destroyed) return false;
  if (response.write(chunk)) return true;
  await Promise.race([once(response, "drain"), once(response, "close")]);
  return !response.destroyed;
}

function safeImportFilename(filename: string) {
  return filename.replace(/[\u0000-\u001f\u007f]/g, "").split(/[\\/]/).at(-1)?.slice(0, 255) || "contacts";
}

contactRouter.use(authenticate, requireOrganization);

contactRouter.get("/", async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact filters", details: parsed.error.flatten() });
    return;
  }
  const filters = parsed.data;
  const organizationId = req.auth!.organizationId!;
  const where = await buildContactWhere(filters, organizationId);
  if (!where) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }
  const [contacts, total] = await Promise.all([
    prisma.contact.findMany({
      where,
      include: { sourceImport: { select: { filename: true, createdAt: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
    }),
    prisma.contact.count({ where }),
  ]);
  res.json({
    items: await addSuppressionStatus(contacts, organizationId),
    total,
    page: filters.page,
    pageSize: filters.pageSize,
  });
});

contactRouter.get("/export.csv", async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact filters", details: parsed.error.flatten() });
    return;
  }
  const organizationId = req.auth!.organizationId!;
  const where = await buildContactWhere(parsed.data, organizationId);
  if (!where) {
    res.status(404).json({ error: "Mailing list not found" });
    return;
  }

  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", 'attachment; filename="contacts.csv"');
  res.setHeader("cache-control", "no-store");
  try {
    const customFieldNames = new Set<string>();
    let cursor = "";
    while (true) {
      const batch = await prisma.contact.findMany({
        where: cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
        select: { id: true, customFields: true },
        orderBy: { id: "asc" },
        take: 1000,
      });
      for (const contact of batch) {
        Object.keys(customFieldObject(contact.customFields)).forEach((key) => customFieldNames.add(key));
      }
      if (batch.length < 1000) break;
      cursor = batch.at(-1)!.id;
    }

    const customFields = [...customFieldNames].sort();
    const columns = [
      "email",
      "first_name",
      "last_name",
      "consent_at",
      "consent_source",
      "_verification_status",
      "_suppressed",
      ...customFields,
    ];
    if (!await writeCsvChunk(res, `${columns.map(csvCell).join(",")}\r\n`)) return;

    cursor = "";
    while (true) {
      const batch = await prisma.contact.findMany({
        where: cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          marketingConsentAt: true,
          marketingConsentSource: true,
          marketingConsentRevokedAt: true,
          verificationStatus: true,
          customFields: true,
        },
        orderBy: { id: "asc" },
        take: 1000,
      });
      if (batch.length === 0) break;

      const suppressedEmails = await findSuppressedEmails(
        prisma,
        organizationId,
        batch.map(({ email }) => email),
      );
      const rows = batch.map((contact) => {
        const values = customFieldObject(contact.customFields);
        return [
          contact.email,
          contact.firstName,
          contact.lastName,
          contact.marketingConsentRevokedAt ? null : contact.marketingConsentAt?.toISOString() ?? null,
          contact.marketingConsentRevokedAt ? null : contact.marketingConsentSource,
          contact.verificationStatus,
          suppressedEmails.has(contact.email) ? "true" : "false",
          ...customFields.map((key) => {
            const value = values[key];
            return typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
          }),
        ].map(csvCell).join(",");
      }).join("\r\n");
      if (!await writeCsvChunk(res, `${rows}\r\n`)) return;
      if (batch.length < 1000) break;
      cursor = batch.at(-1)!.id;
    }
    res.end();
  } catch (error) {
    if (res.headersSent) {
      req.log.error({ err: error }, "Contact CSV export failed after response started");
      res.destroy(error instanceof Error ? error : undefined);
      return;
    }
    throw error;
  }
});

contactRouter.get("/import-history", async (req, res) => {
  const parsed = z.object({
    page: z.coerce.number().int().min(1).max(1_000_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  }).strict().safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact import history filters", details: parsed.error.flatten() });
    return;
  }
  const where = { organizationId: req.auth!.organizationId };
  const [items, total] = await Promise.all([
    prisma.contactImport.findMany({
      where,
      select: {
        id: true,
        filename: true,
        status: true,
        imported: true,
        duplicates: true,
        invalid: true,
        suppressed: true,
        errorMessage: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (parsed.data.page - 1) * parsed.data.pageSize,
      take: parsed.data.pageSize,
    }),
    prisma.contactImport.count({ where }),
  ]);
  res.json({ items, total, page: parsed.data.page, pageSize: parsed.data.pageSize });
});

contactRouter.post("/import", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), importRateLimit, (req, res, next) => {
  upload.single("file")(req, res, (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError instanceof multer.MulterError && uploadError.code === "LIMIT_FILE_SIZE";
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? "Import files must be 10 MB or smaller" : "Upload a CSV or XLSX file",
      });
      return;
    }
    void importContacts(req, res).catch(next);
  });
});

async function importContacts(req: import("express").Request, res: import("express").Response) {
  if (!req.file) {
    res.status(400).json({ error: "Choose a CSV or XLSX file to import" });
    return;
  }

  const filename = safeImportFilename(req.file.originalname);
  const organizationId = req.auth!.organizationId!;
  const actorUserId = req.auth!.userId;
  let rows;
  try {
    rows = await parseContactImport(req.file.buffer, req.file.originalname);
  } catch (error) {
    const message = error instanceof ContactImportError
      ? error.message
      : "The import file could not be parsed; check its format and try again";
    await prisma.contactImport.create({
      data: {
        organizationId,
        actorUserId,
        filename,
        status: ContactImportStatus.FAILED,
        errorMessage: message,
      },
    });
    res.status(400).json({ error: message });
    return;
  }

  const invalidRows = rows.filter(({ errors }) => errors.length > 0);
  const seenEmails = new Set<string>();
  const duplicateRows = new Set<number>();
  const uniqueRows = rows.filter(({ email, errors, rowNumber }) => {
    if (errors.length > 0) return false;
    if (seenEmails.has(email)) {
      duplicateRows.add(rowNumber);
      return false;
    }
    seenEmails.add(email);
    return true;
  });
  const summary = await prisma.$transaction(async (transaction) => {
    const existing = await transaction.contact.findMany({
      where: { organizationId, email: { in: uniqueRows.map(({ email }) => email) } },
      select: { id: true, email: true, sourceImportId: true },
    });
    const existingEmails = new Set(existing.map(({ email }) => email));
    const candidates = uniqueRows.filter(({ email }) => !existingEmails.has(email));
    const suppressedEmails = await findSuppressedEmails(
      transaction,
      organizationId,
      candidates.map(({ email }) => email),
    );
    const contactImport = await transaction.contactImport.create({
      data: {
        organizationId,
        actorUserId,
        filename,
        status: ContactImportStatus.COMPLETED,
      },
      select: { id: true },
    });
    const untrackedExistingContactIds = existing
      .filter(({ sourceImportId }) => sourceImportId === null)
      .map(({ id }) => id);
    if (untrackedExistingContactIds.length > 0) {
      await transaction.contact.updateMany({
        where: {
          organizationId,
          id: { in: untrackedExistingContactIds },
          sourceImportId: null,
        },
        data: { sourceImportId: contactImport.id },
      });
    }
    const result = await transaction.contact.createMany({
      data: candidates.map(({
        email,
        firstName,
        lastName,
        marketingConsentAt,
        marketingConsentSource,
        customFields,
      }) => ({
        organizationId,
        sourceImportId: contactImport.id,
        email,
        firstName,
        lastName,
        marketingConsentAt,
        marketingConsentSource,
        customFields,
      })),
      skipDuplicates: true,
    });
    const importSummary = {
      imported: result.count,
      duplicates: duplicateRows.size + existingEmails.size + candidates.length - result.count,
      invalid: invalidRows.length,
      suppressed: candidates.filter(({ email }) => suppressedEmails.has(email)).length,
    };
    await transaction.contactImport.update({
      where: { id: contactImport.id },
      data: importSummary,
    });
    return importSummary;
  });
  res.status(200).json({
    ...summary,
    errors: invalidRows.slice(0, 100).map(({ rowNumber, email, errors }) => ({
      row: rowNumber,
      email,
      errors,
    })),
    errorsTruncated: Math.max(0, invalidRows.length - 100),
  });
}

contactRouter.post("/", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact", details: parsed.error.flatten() });
    return;
  }
  try {
    const contact = await prisma.$transaction(async (transaction) => {
      const { consentAt, consentSource, ...fields } = parsed.data;
      const created = await transaction.contact.create({
        data: {
          ...fields,
          organizationId: req.auth!.organizationId!,
          marketingConsentAt: consentAt ?? null,
          marketingConsentSource: consentSource ?? null,
        },
      });
      if (consentAt && consentSource) {
        await writeAuditEvent(transaction, {
          organizationId: req.auth!.organizationId!,
          actorUserId: req.auth!.userId,
          action: "contact.marketing_consent_granted",
          entityType: "contact",
          entityId: created.id,
          metadata: { consentAt: consentAt.toISOString(), source: consentSource },
        });
      }
      return created;
    });
    res.status(201).json((await addSuppressionStatus([contact], req.auth!.organizationId!))[0]);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "A contact with this email already exists in this organization" });
      return;
    }
    throw error;
  }
});

contactRouter.get("/:id", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid contact id" });
    return;
  }
  const contact = await prisma.contact.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
  });
  if (!contact) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }
  res.json((await addSuppressionStatus([contact], req.auth!.organizationId!))[0]);
});

contactRouter.patch("/:id", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = updateSchema.safeParse(req.body);
  if (!id.success) {
    res.status(400).json({ error: "Invalid contact id" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid contact update", details: parsed.error.flatten() });
    return;
  }
  const existing = await prisma.contact.findFirst({
    where: { id: id.data, organizationId: req.auth!.organizationId },
    select: {
      id: true,
      marketingConsentAt: true,
      marketingConsentSource: true,
      marketingConsentRevokedAt: true,
    },
  });
  if (!existing) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }
  try {
    const updated = await prisma.$transaction(async (transaction) => {
      const { consentAt, consentSource, ...fields } = parsed.data;
      const grantConsent = Boolean(consentAt && consentSource);
      const contact = await transaction.contact.update({
        where: { id: existing.id },
        data: {
          ...fields,
          ...(grantConsent
            ? {
                marketingConsentAt: consentAt,
                marketingConsentSource: consentSource,
                marketingConsentRevokedAt: null,
              }
            : {}),
        },
      });
      if (grantConsent && (
        existing.marketingConsentRevokedAt !== null
        || existing.marketingConsentAt?.getTime() !== consentAt!.getTime()
        || existing.marketingConsentSource !== consentSource
      )) {
        await writeAuditEvent(transaction, {
          organizationId: req.auth!.organizationId!,
          actorUserId: req.auth!.userId,
          action: "contact.marketing_consent_granted",
          entityType: "contact",
          entityId: contact.id,
          metadata: { consentAt: consentAt!.toISOString(), source: consentSource! },
        });
      }
      const suppression = await isSuppressed(transaction, req.auth!.organizationId!, contact.email);
      if (suppression) {
        await transaction.contactListMember.deleteMany({ where: { contactId: contact.id } });
      }
      return contact;
    }, { isolationLevel: "Serializable" });
    res.json((await addSuppressionStatus([updated], req.auth!.organizationId!))[0]);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      res.status(409).json({ error: "A contact with this email already exists in this organization" });
      return;
    }
    throw error;
  }
});

contactRouter.delete("/:id", requireRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: "Invalid contact id" });
    return;
  }
  const deleted = await prisma.contact.deleteMany({
    where: { id: id.data, organizationId: req.auth!.organizationId },
  });
  if (deleted.count === 0) {
    res.status(404).json({ error: "Contact not found" });
    return;
  }
  res.status(204).end();
});
