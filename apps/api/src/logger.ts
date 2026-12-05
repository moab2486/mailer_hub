import pino from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.NODE_ENV === "production" ? "info" : "debug",
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "req.headers.set-cookie",
    "res.headers.set-cookie",
    "password",
    "passwordHash",
    "auth.password",
    "credentials.password",
    "req.body.auth.password",
    "req.body.smtpPassword",
    "smtpPassword",
    "SMTP_PASSWORD",
    "SMTP_USER",
    "encryptedCredentials",
    "SMTP_CREDENTIALS_ENCRYPTION_KEY",
    "token",
    "tokenHash",
    "accessToken",
    "refreshToken",
    "ALERT_WEBHOOK_SECRET",
    "ALERT_WEBHOOK_URL",
    "GLOBAL_SUPPRESSION_ADMIN_TOKEN",
  ],
});
