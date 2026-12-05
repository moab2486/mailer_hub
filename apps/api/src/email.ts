import nodemailer from "nodemailer";
import { config } from "./config.js";

export async function sendPasswordResetEmail(email: string, token: string) {
  if (!config.SMTP_HOST || !config.SMTP_USER || !config.SMTP_PASSWORD) {
    throw new Error("SMTP is not configured; password reset email cannot be sent");
  }
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
  });
  const resetUrl = new URL("/reset-password", config.WEB_ORIGIN);
  resetUrl.searchParams.set("token", token);
  await transport.sendMail({
    from: config.SMTP_FROM,
    to: email,
    subject: "Reset your Mailer Hub password",
    text: `Use this link to reset your password. It expires in ${config.PASSWORD_RESET_TTL_MINUTES} minutes:\n\n${resetUrl.toString()}`,
  });
}
