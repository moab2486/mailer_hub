import dotenv from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ipaddr from "ipaddr.js";
import { z } from "zod";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env") });

const publicOriginSchema = z.string().url()
  .refine((value) => {
    const url = new URL(value);
    return url.pathname === "/" && !url.search && !url.hash;
  }, "API_PUBLIC_ORIGIN must be an origin without a path, query, or fragment")
  .transform((value) => value.replace(/\/+$/, ""));

const alertWebhookUrlSchema = z.union([
  z.literal(""),
  z.string().url().refine((value) => new URL(value).protocol === "https:", "ALERT_WEBHOOK_URL must use HTTPS"),
]).transform((value) => value || undefined);
const trustedProxiesSchema = z.string().default("")
  .transform((value) => value.split(",").map((item) => item.trim()).filter(Boolean))
  .refine((values) => values.every((value) => {
    if (["loopback", "linklocal", "uniquelocal"].includes(value)) return true;
    try {
      if (value.includes("/")) ipaddr.parseCIDR(value);
      else ipaddr.parse(value);
      return true;
    } catch {
      return false;
    }
  }), "TRUSTED_PROXIES must contain valid explicit IP addresses, CIDRs, or named private ranges");
const smtpAllowedPortsSchema = z.string().default("25,465,587,2525")
  .transform((value) => value.split(",").map((port) => port.trim()))
  .refine((ports) => ports.length > 0
    && ports.every((port) => /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535),
  "SMTP_ALLOWED_PORTS must be a comma-separated list of valid TCP ports")
  .refine((ports) => new Set(ports).size === ports.length, "SMTP_ALLOWED_PORTS cannot contain duplicate ports")
  .transform((ports) => new Set(ports.map(Number)));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  API_PUBLIC_ORIGIN: publicOriginSchema.default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  CAMPAIGN_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  SMTP_ALLOWED_PORTS: smtpAllowedPortsSchema,
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL: z.string().default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.stringbool().default(false),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASSWORD: z.string().optional().default(""),
  SMTP_FROM: z.string().default("Mailer Hub <no-reply@example.com>"),
  SMTP_CREDENTIALS_ENCRYPTION_KEY: z.string().refine((value) => {
    const decoded = Buffer.from(value, "base64");
    return decoded.length === 32 && decoded.toString("base64") === value;
  }, "SMTP_CREDENTIALS_ENCRYPTION_KEY must be a base64-encoded 32-byte key"),
  SMTP_ALLOW_PRIVATE_NETWORK: z.stringbool().default(false),
  TRUSTED_PROXIES: trustedProxiesSchema,
  ALERT_WEBHOOK_URL: alertWebhookUrlSchema.default(""),
  ALERT_WEBHOOK_SECRET: z.string().optional(),
  ALERT_WEBHOOK_COOLDOWN_SECONDS: z.coerce.number().int().min(1).max(86_400).default(300),
  DELIVERY_WEBHOOK_SECRET: z.string().min(32).default(process.env.JWT_ACCESS_SECRET ?? ""),
  TRACKING_SIGNING_SECRET: z.string().min(32).default(process.env.JWT_REFRESH_SECRET ?? ""),
  GLOBAL_SUPPRESSION_ADMIN_TOKEN: z.string().max(512).default(""),
}).superRefine((values, ctx) => {
  if (Boolean(values.ALERT_WEBHOOK_URL) !== Boolean(values.ALERT_WEBHOOK_SECRET)) {
    ctx.addIssue({
      code: "custom",
      path: [values.ALERT_WEBHOOK_URL ? "ALERT_WEBHOOK_SECRET" : "ALERT_WEBHOOK_URL"],
      message: "Configure both ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET, or leave both unset",
    });
  }
  if (values.ALERT_WEBHOOK_SECRET && values.ALERT_WEBHOOK_SECRET.length < 32) {
    ctx.addIssue({
      code: "custom",
      path: ["ALERT_WEBHOOK_SECRET"],
      message: "ALERT_WEBHOOK_SECRET must contain at least 32 characters",
    });
  }
  if (values.GLOBAL_SUPPRESSION_ADMIN_TOKEN && values.GLOBAL_SUPPRESSION_ADMIN_TOKEN.length < 32) {
    ctx.addIssue({
      code: "custom",
      path: ["GLOBAL_SUPPRESSION_ADMIN_TOKEN"],
      message: "GLOBAL_SUPPRESSION_ADMIN_TOKEN must contain at least 32 characters",
    });
  }
  if (/\s/.test(values.GLOBAL_SUPPRESSION_ADMIN_TOKEN)) {
    ctx.addIssue({
      code: "custom",
      path: ["GLOBAL_SUPPRESSION_ADMIN_TOKEN"],
      message: "GLOBAL_SUPPRESSION_ADMIN_TOKEN cannot contain whitespace",
    });
  }
  if (values.NODE_ENV === "production" && values.SMTP_ALLOW_PRIVATE_NETWORK) {
    ctx.addIssue({
      code: "custom",
      path: ["SMTP_ALLOW_PRIVATE_NETWORK"],
      message: "Private SMTP destinations must remain disabled in production",
    });
  }
  if (values.NODE_ENV === "production" && new URL(values.API_PUBLIC_ORIGIN).protocol !== "https:") {
    ctx.addIssue({
      code: "custom",
      path: ["API_PUBLIC_ORIGIN"],
      message: "API_PUBLIC_ORIGIN must use HTTPS in production",
    });
  }
  if (values.NODE_ENV === "production" && new URL(values.WEB_ORIGIN).protocol !== "https:") {
    ctx.addIssue({
      code: "custom",
      path: ["WEB_ORIGIN"],
      message: "WEB_ORIGIN must use HTTPS in production",
    });
  }
});

export const config = schema.parse(process.env);
