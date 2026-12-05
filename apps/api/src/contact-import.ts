import { parse as parseCsv } from "csv-parse/sync";
import { readSheet } from "read-excel-file/node";
import { z } from "zod";

export const MAX_CONTACT_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_CONTACT_IMPORT_ROWS = 10_000;
const MAX_COLUMNS = 57;
const MAX_CUSTOM_FIELDS = 50;
const MAX_CUSTOM_FIELD_LENGTH = 500;
const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_ENTRIES = 1_000;
const emailSchema = z.string().trim().email().max(320);
const consentDateSchema = z.string().datetime({ offset: true });
const EXPORT_METADATA_HEADERS = new Set(["_verification_status", "_suppressed"]);

export class ContactImportError extends Error {}

function validateXlsxArchive(buffer: Buffer) {
  const searchStart = Math.max(0, buffer.length - 65_557);
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new ContactImportError("The XLSX file is invalid");

  const diskNumber = buffer.readUInt16LE(endOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(endOffset + 6);
  const diskEntries = buffer.readUInt16LE(endOffset + 8);
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(endOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(endOffset + 16);
  if (
    diskNumber !== 0
    || centralDirectoryDisk !== 0
    || diskEntries !== entryCount
    || entryCount > MAX_XLSX_ENTRIES
    || entryCount === 0xffff
    || centralDirectorySize === 0xffffffff
    || centralDirectoryOffset === 0xffffffff
    || centralDirectoryOffset + centralDirectorySize !== endOffset
  ) {
    throw new ContactImportError("The XLSX file is invalid or too large");
  }

  let offset = centralDirectoryOffset;
  let totalUncompressedBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > endOffset || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new ContactImportError("The XLSX file is invalid");
    }
    const compressedBytes = buffer.readUInt32LE(offset + 20);
    const uncompressedBytes = buffer.readUInt32LE(offset + 24);
    const entryLength = 46
      + buffer.readUInt16LE(offset + 28)
      + buffer.readUInt16LE(offset + 30)
      + buffer.readUInt16LE(offset + 32);
    if (
      compressedBytes === 0xffffffff
      || uncompressedBytes === 0xffffffff
      || offset + entryLength > endOffset
      || uncompressedBytes > MAX_XLSX_ENTRY_BYTES
    ) {
      throw new ContactImportError("The XLSX file is invalid or too large");
    }
    totalUncompressedBytes += uncompressedBytes;
    if (totalUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new ContactImportError("The XLSX file expands beyond the 50 MB limit");
    }
    offset += entryLength;
  }
  if (offset !== endOffset) throw new ContactImportError("The XLSX file is invalid");
}

export interface ParsedContactImportRow {
  rowNumber: number;
  email: string;
  firstName: string | null;
  lastName: string | null;
  marketingConsentAt: Date | null;
  marketingConsentSource: string | null;
  customFields: Record<string, string>;
  errors: string[];
}

function cellToString(value: string | number | boolean | Date | null): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function normalizeHeader(header: string) {
  const normalized = header.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "first_name" || normalized === "firstname") return "firstName";
  if (normalized === "last_name" || normalized === "lastname") return "lastName";
  if (normalized === "consent_at" || normalized === "consentat") return "consentAt";
  if (normalized === "consent_source" || normalized === "consentsource") return "consentSource";
  return normalized;
}

function buildRows(rows: Array<{ rowNumber: number; cells: string[] }>): ParsedContactImportRow[] {
  const headerRow = rows[0];
  if (!headerRow) throw new ContactImportError("The import file is empty");
  const headers = headerRow.cells.map(normalizeHeader);
  if (headers.length > MAX_COLUMNS) {
    throw new ContactImportError(`The import file may contain at most ${MAX_COLUMNS} columns`);
  }
  if (!headers.includes("email")) throw new ContactImportError("The import file must have an email column");
  if (headers.some((header) => !header
    || (!EXPORT_METADATA_HEADERS.has(header) && !/^(?:firstName|lastName|consentAt|consentSource|[a-z][a-z0-9_]{0,79})$/.test(header)))) {
    throw new ContactImportError("The import file contains an invalid column name");
  }
  if (new Set(headers).size !== headers.length) throw new ContactImportError("The import file contains duplicate column names");
  if (headers.filter((header) => ![
    "email",
    "firstName",
    "lastName",
    "consentAt",
    "consentSource",
    ...EXPORT_METADATA_HEADERS,
  ].includes(header)).length > MAX_CUSTOM_FIELDS) {
    throw new ContactImportError(`The import file may contain at most ${MAX_CUSTOM_FIELDS} custom fields`);
  }

  return rows.slice(1).map(({ rowNumber, cells }) => {
    const errors: string[] = [];
    if (cells.length > headers.length && cells.slice(headers.length).some((cell) => cell.trim())) {
      errors.push("contains values outside the header columns");
    }
    const values = new Map(headers.map((header, index) => [header, (cells[index] ?? "").trim()]));
    const parsedEmail = emailSchema.safeParse(values.get("email") ?? "");
    const email = parsedEmail.success ? parsedEmail.data.toLowerCase() : "";
    if (!parsedEmail.success) {
      errors.push("has an invalid email address");
    }
    const firstName = values.get("firstName") || null;
    const lastName = values.get("lastName") || null;
    if (firstName && firstName.length > 120) errors.push("first name exceeds 120 characters");
    if (lastName && lastName.length > 120) errors.push("last name exceeds 120 characters");
    const rawConsentAt = values.get("consentAt") ?? "";
    const consentSource = values.get("consentSource") || null;
    let marketingConsentAt: Date | null = null;
    if (Boolean(rawConsentAt) !== Boolean(consentSource)) {
      errors.push("requires both consent_at and consent_source to record marketing consent");
    } else if (rawConsentAt && consentSource) {
      const parsedConsentAt = consentDateSchema.safeParse(rawConsentAt);
      if (!parsedConsentAt.success) {
        errors.push("has an invalid consent_at timestamp; use an ISO date with timezone");
      } else {
        marketingConsentAt = new Date(parsedConsentAt.data);
        if (marketingConsentAt.getTime() > Date.now()) {
          errors.push("has a consent_at timestamp in the future");
        }
      }
      if (consentSource.length > 240) errors.push("consent_source exceeds 240 characters");
    }

    const customFields: Record<string, string> = {};
    for (const [header, value] of values) {
      if (header === "email" || header === "firstName" || header === "lastName"
        || header === "consentAt" || header === "consentSource"
        || EXPORT_METADATA_HEADERS.has(header) || !value) continue;
      if (value.length > MAX_CUSTOM_FIELD_LENGTH) {
        errors.push(`custom field "${header}" exceeds ${MAX_CUSTOM_FIELD_LENGTH} characters`);
      } else {
        customFields[header] = value;
      }
    }
    return {
      rowNumber,
      email,
      firstName,
      lastName,
      marketingConsentAt,
      marketingConsentSource: consentSource,
      customFields,
      errors,
    };
  });
}

export async function parseContactImport(buffer: Buffer, filename: string): Promise<ParsedContactImportRow[]> {
  const extension = filename.toLowerCase().split(".").at(-1);
  let rows: Array<{ rowNumber: number; cells: string[] }>;

  if (extension === "csv") {
    const records = parseCsv(buffer, {
      bom: true,
      skip_empty_lines: true,
      max_record_size: 16_384,
      relax_column_count: true,
    });
    if (records.length > MAX_CONTACT_IMPORT_ROWS + 1) {
      throw new ContactImportError(`The import file may contain at most ${MAX_CONTACT_IMPORT_ROWS} contacts`);
    }
    rows = records.map((cells, index) => ({ rowNumber: index + 1, cells }));
  } else if (extension === "xlsx") {
    validateXlsxArchive(buffer);
    const data = await readSheet(buffer);
    if (data.length > MAX_CONTACT_IMPORT_ROWS + 1) {
      throw new ContactImportError(`The import file may contain at most ${MAX_CONTACT_IMPORT_ROWS} contacts`);
    }
    rows = data.map((cells, index) => {
      if (cells.length > MAX_COLUMNS) {
        throw new ContactImportError(`The import file may contain at most ${MAX_COLUMNS} columns`);
      }
      return { rowNumber: index + 1, cells: cells.map(cellToString) };
    });
  } else {
    throw new ContactImportError("Upload a CSV or XLSX file");
  }

  return buildRows(rows.filter(({ cells }) => cells.some((cell) => cell.trim())));
}
