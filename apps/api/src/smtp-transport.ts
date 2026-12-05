import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import net from "node:net";
import type { Socket } from "node:net";
import nodemailer from "nodemailer";
import { config } from "./config.js";
import { decryptSmtpCredentials } from "./smtp-credentials.js";
import { classifySmtpDelivery } from "./delivery-utils.js";
import { isAllowedSmtpAddress, isAllowedSmtpPort } from "./smtp-network.js";

const DNS_TIMEOUT_MS = 5_000;
const GREETING_TIMEOUT_MS = 8_000;
const SOCKET_TIMEOUT_MS = 10_000;
const OPERATION_TIMEOUT_MS = 25_000;

export type SmtpFailureCategory =
  | "authentication"
  | "dns"
  | "timeout"
  | "tls"
  | "unsafe_destination"
  | "connection"
  | "server";

export type SmtpProbeOutcome =
  | { status: "SUCCEEDED"; errorCategory: null; durationMs: number }
  | { status: "FAILED"; errorCategory: SmtpFailureCategory; durationMs: number };

export interface SmtpConnectionSettings {
  host: string;
  port: number;
  secure: boolean;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
  connectionTimeoutSeconds: number;
  encryptedCredentials: string | null;
}

class SmtpProbeError extends Error {
  constructor(readonly category: SmtpFailureCategory, message: string) {
    super(message);
    this.name = "SmtpProbeError";
  }
}

async function resolveSmtpAddresses(host: string) {
  if (net.isIP(host)) {
    if (!isAllowedSmtpAddress(host, config.SMTP_ALLOW_PRIVATE_NETWORK)) {
      throw new SmtpProbeError("unsafe_destination", "SMTP host resolves to a private or reserved address");
    }
    return [host];
  }

  let deadline: NodeJS.Timeout | undefined;
  const records = await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => {
      deadline = setTimeout(
        () => reject(new SmtpProbeError("timeout", "SMTP DNS lookup timed out")),
        DNS_TIMEOUT_MS,
      );
      deadline.unref();
    }),
  ]).finally(() => clearTimeout(deadline));

  if (!records.length || records.length > 16) {
    throw new SmtpProbeError("dns", "SMTP host did not resolve to a usable address");
  }
  if (records.some(({ address }) => !isAllowedSmtpAddress(address, config.SMTP_ALLOW_PRIVATE_NETWORK))) {
    throw new SmtpProbeError("unsafe_destination", "SMTP host resolves to a private or reserved address");
  }
  return records.map(({ address }) => address);
}

function connectToAddress(address: string, port: number, timeoutMs: number) {
  return new Promise<Socket>((resolve, reject) => {
    const socket = net.createConnection({ host: address, port });
    const timer = setTimeout(
      () => socket.destroy(new SmtpProbeError("timeout", "SMTP connection timed out")),
      timeoutMs,
    );
    timer.unref();
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function connectToSmtp(settings: SmtpConnectionSettings) {
  if (!isAllowedSmtpPort(settings.port, config.SMTP_ALLOWED_PORTS)) {
    throw new SmtpProbeError("unsafe_destination", "SMTP port is blocked by the configured egress policy");
  }
  const addresses = await resolveSmtpAddresses(settings.host);
  const connectionTimeoutMs = settings.connectionTimeoutSeconds * 1_000;
  const deadline = Date.now() + connectionTimeoutMs;
  let lastError: unknown;
  for (const address of addresses) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await connectToAddress(address, settings.port, remaining);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof SmtpProbeError) throw lastError;
  throw new SmtpProbeError("connection", "Could not connect to the SMTP server");
}

function classifyFailure(error: unknown): SmtpFailureCategory {
  if (error instanceof SmtpProbeError) return error.category;
  if (error instanceof Error && "cause" in error && error.cause) {
    return classifyFailure(error.cause);
  }
  const detail = error && typeof error === "object" ? error as {
    code?: unknown;
    responseCode?: unknown;
    message?: unknown;
  } : {};
  const code = typeof detail.code === "string" ? detail.code.toUpperCase() : "";
  const message = typeof detail.message === "string" ? detail.message.toLowerCase() : "";
  if (code === "EAUTH" || (typeof detail.responseCode === "number" && detail.responseCode >= 530 && detail.responseCode < 540)) {
    return "authentication";
  }
  if (code === "EDNS" || code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
  if (code === "ETIMEDOUT" || code === "ESOCKET" && message.includes("timeout")) return "timeout";
  if (code === "ETLS" || /tls|ssl|certificate/.test(message)) return "tls";
  if (code === "ECONNECTION" || code === "ECONNREFUSED" || code === "EHOSTUNREACH") return "connection";
  return "server";
}

function withTimeout<T>(operation: Promise<T>) {
  let deadline: NodeJS.Timeout | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      deadline = setTimeout(
        () => reject(new SmtpProbeError("timeout", "SMTP operation timed out")),
        OPERATION_TIMEOUT_MS,
      );
      deadline.unref();
    }),
  ]).finally(() => clearTimeout(deadline));
}

function createTransport(settings: SmtpConnectionSettings) {
  const credentials = settings.encryptedCredentials
    ? decryptSmtpCredentials(settings.encryptedCredentials, config.SMTP_CREDENTIALS_ENCRYPTION_KEY)
    : undefined;
  return nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    requireTLS: !settings.secure && !(config.NODE_ENV !== "production" && config.SMTP_ALLOW_PRIVATE_NETWORK),
    servername: net.isIP(settings.host) ? undefined : settings.host,
    auth: credentials ? { user: credentials.username, pass: credentials.password } : undefined,
    forceAuth: Boolean(credentials),
    connectionTimeout: settings.connectionTimeoutSeconds * 1_000,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    dnsTimeout: DNS_TIMEOUT_MS,
    logger: false,
    debug: false,
    transactionLog: false,
    getSocket: (_options, callback) => {
      void connectToSmtp(settings)
        .then((connection) => callback(null, { connection }))
        .catch((error: unknown) => callback(
          error instanceof Error ? error : new SmtpProbeError("connection", "Could not connect to the SMTP server"),
        ));
    },
  });
}

async function probe(operation: () => Promise<unknown>): Promise<SmtpProbeOutcome> {
  const startedAt = Date.now();
  try {
    await withTimeout(operation());
    return { status: "SUCCEEDED", errorCategory: null, durationMs: Date.now() - startedAt };
  } catch (error) {
    return {
      status: "FAILED",
      errorCategory: classifyFailure(error),
      durationMs: Date.now() - startedAt,
    };
  }
}

export async function testSmtpConnection(settings: SmtpConnectionSettings) {
  const transport = createTransport(settings);
  try {
    return await probe(() => transport.verify());
  } finally {
    transport.close();
  }
}

export async function sendSmtpTestEmail(settings: SmtpConnectionSettings, recipient: string) {
  const transport = createTransport(settings);
  try {
    return await probe(async () => {
      const result = await transport.sendMail({
        from: settings.fromName
          ? { name: settings.fromName, address: settings.fromEmail }
          : settings.fromEmail,
        ...(settings.replyTo ? { replyTo: settings.replyTo } : {}),
        to: recipient,
        subject: "Mailer Hub SMTP test",
        text: "This test message confirms that the configured SMTP account can send email.",
      });
      if (!result.accepted?.some((address) => address.toLowerCase() === recipient.toLowerCase())) {
        throw new SmtpProbeError("server", "SMTP server did not accept the test recipient");
      }
    });
  } finally {
    transport.close();
  }
}

export async function sendSmtpMessage(
  settings: SmtpConnectionSettings,
  message: {
    to: string;
    subject: string;
    html: string;
    text: string;
    fromName?: string | null;
    replyTo?: string | null;
    messageId?: string;
    headers?: Record<string, string>;
    attachments?: Array<{
      filename: string;
      contentType: string;
      content: Buffer;
      contentId?: string;
    }>;
  },
) {
  const startedAt = Date.now();
  let transport: ReturnType<typeof createTransport> | undefined;
  const messageId = message.messageId ?? `<${randomUUID()}@${settings.fromEmail.split("@").at(-1) ?? "mailerhub.invalid"}>`;
  try {
    transport = createTransport(settings);
    const result = await withTimeout(transport.sendMail({
      from: (message.fromName ?? settings.fromName)
        ? { name: message.fromName ?? settings.fromName!, address: settings.fromEmail }
        : settings.fromEmail,
      ...((message.replyTo ?? settings.replyTo) ? { replyTo: message.replyTo ?? settings.replyTo! } : {}),
      ...(message.headers ? { headers: message.headers } : {}),
      ...(message.attachments
        ? {
            attachments: message.attachments.map(({ contentId, ...attachment }) => ({
              ...attachment,
              ...(contentId ? { cid: contentId } : {}),
            })),
          }
        : {}),
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
      messageId,
    }));
    const accepted = result.accepted?.some((address) =>
      address.toLowerCase() === message.to.toLowerCase(),
    ) ?? false;
    const rejectedError = (result as typeof result & { rejectedErrors?: unknown[] }).rejectedErrors?.[0];
    const responseCode = getResponseCode(rejectedError) ?? getResponseCode(result.response);
    const responseText = cleanSmtpResponse(rejectedError) ?? cleanSmtpResponse(result.response);
    const errorCategory = accepted ? null : rejectedError ? classifyFailure(rejectedError) : "server";
    const classification = classifySmtpDelivery({
      accepted,
      responseCode,
      errorCategory,
      command: getSmtpCommand(rejectedError),
      transportReady: true,
    });
    return {
      status: accepted ? "SUCCEEDED" as const : "FAILED" as const,
      ...classification,
      errorCategory,
      responseCode,
      responseText,
      messageId: result.messageId || messageId,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    const errorCategory = classifyFailure(error);
    const responseCode = getResponseCode(error);
    const responseText = cleanSmtpResponse(error);
    const classification = classifySmtpDelivery({
      accepted: false,
      responseCode,
      errorCategory,
      command: getSmtpCommand(error),
      transportReady: transport !== undefined,
    });
    return {
      status: "FAILED" as const,
      ...classification,
      errorCategory,
      responseCode,
      responseText,
      messageId,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    transport?.close();
  }
}

function getSmtpCommand(value: unknown) {
  if (!value || typeof value !== "object") return "";
  const command = (value as { command?: unknown }).command;
  return typeof command === "string" ? command.toUpperCase() : "";
}

function getResponseCode(value: unknown): number | null {
  let current = value;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const details = current as { responseCode?: unknown; response?: unknown; cause?: unknown };
    if (typeof details.responseCode === "number") return details.responseCode;
    if (typeof details.response === "string") {
      const match = details.response.match(/^\s*(\d{3})\b/);
      if (match) return Number(match[1]);
    }
    current = details.cause;
  }
  if (typeof value === "string") {
    const match = value.match(/^\s*(\d{3})\b/);
    if (match) return Number(match[1]);
  }
  return null;
}

function cleanSmtpResponse(value: unknown): string | null {
  const details = value && typeof value === "object"
    ? value as { response?: unknown; message?: unknown; code?: unknown }
    : {};
  const response = typeof details.response === "string"
    ? details.response
    : typeof details.message === "string"
      ? details.message
      : typeof value === "string"
        ? value
        : null;
  return response?.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500) || null;
}
