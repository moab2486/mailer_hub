import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";

export const MAX_TEMPLATE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_TEMPLATE_ATTACHMENT_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_TEMPLATE_ATTACHMENT_COUNT = 5;

const allowedTypes = new Map([
  [".png", { contentType: "image/png", inline: true }],
  [".jpg", { contentType: "image/jpeg", inline: true }],
  [".jpeg", { contentType: "image/jpeg", inline: true }],
  [".gif", { contentType: "image/gif", inline: true }],
  [".webp", { contentType: "image/webp", inline: true }],
  [".pdf", { contentType: "application/pdf", inline: false }],
  [".txt", { contentType: "text/plain", inline: false }],
]);

export class TemplateAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateAttachmentError";
  }
}

export class TemplateAttachmentLimitError extends TemplateAttachmentError {
  constructor(message: string) {
    super(message);
    this.name = "TemplateAttachmentLimitError";
  }
}

export interface AttachmentBytes {
  filename: string;
  contentType: string;
  size: number;
  content: Uint8Array;
  contentId: string | null;
}

export function snapshotTemplateAttachment(attachment: AttachmentBytes) {
  return {
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.size,
    content: new Uint8Array(attachment.content),
    contentId: attachment.contentId,
  };
}

export function toSmtpAttachment(
  attachment: Pick<AttachmentBytes, "filename" | "contentType" | "content" | "contentId">,
) {
  return {
    filename: attachment.filename,
    contentType: attachment.contentType,
    content: Buffer.from(attachment.content),
    ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
  };
}

function safeFilename(filename: string, extension: string) {
  const basename = filename.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const stem = basename.slice(0, Math.max(0, basename.length - extension.length))
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 170);
  return `${stem || "attachment"}${extension}`;
}

function contentMatches(extension: string, content: Buffer) {
  if (extension === ".png") return content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === ".jpg" || extension === ".jpeg") return content.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (extension === ".gif") return ["GIF87a", "GIF89a"].includes(content.toString("ascii", 0, 6));
  if (extension === ".webp") {
    return content.toString("ascii", 0, 4) === "RIFF" && content.toString("ascii", 8, 12) === "WEBP";
  }
  if (extension === ".pdf") return content.subarray(0, 5).toString("ascii") === "%PDF-";
  if (extension === ".txt") {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
    } catch {
      return false;
    }
  }
  return false;
}

export function inspectTemplateAttachment(file: {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}) {
  if (file.buffer.length === 0 || file.buffer.length > MAX_TEMPLATE_ATTACHMENT_BYTES) {
    throw new TemplateAttachmentError("Attachments must be between 1 byte and 5 MB.");
  }
  const extension = `.${file.originalname.toLowerCase().split(".").at(-1) ?? ""}`;
  const allowed = allowedTypes.get(extension);
  if (!allowed || file.mimetype.toLowerCase() !== allowed.contentType || !contentMatches(extension, file.buffer)) {
    throw new TemplateAttachmentError("Use a valid PNG, JPEG, GIF, WebP, PDF, or UTF-8 text file.");
  }
  return {
    filename: safeFilename(file.originalname, extension),
    contentType: allowed.contentType,
    size: file.buffer.length,
    content: file.buffer,
    contentId: allowed.inline ? randomUUID() : null,
  };
}

