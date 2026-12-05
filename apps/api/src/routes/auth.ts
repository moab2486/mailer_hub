import { Router } from "express";
import { OrganizationRole } from "../../generated/client/client.js";
import { z } from "zod";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { sendPasswordResetEmail } from "../email.js";
import { writeAuditEvent } from "../audit-log.js";
import {
  createOpaqueToken,
  hashPassword,
  hashToken,
  issueSession,
  verifyPassword,
} from "../auth.js";

export const authRouter = Router();
const passwordSchema = z.string().min(12).max(128);
const emailSchema = z.string().email().max(320).transform((email) => email.toLowerCase());
const refreshCookieName = "mailerhub_refresh";
const registerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: emailSchema,
  password: passwordSchema,
  organizationName: z.string().trim().min(1).max(120),
});

function getRefreshCookie(req: import("express").Request) {
  const prefix = `${refreshCookieName}=`;
  return req.header("cookie")
    ?.split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length) || null;
}

function setRefreshCookie(res: import("express").Response, token: string, expiresAt: Date) {
  res.cookie(refreshCookieName, token, {
    httpOnly: true,
    secure: config.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth",
    expires: expiresAt,
  });
}

function clearRefreshCookie(res: import("express").Response) {
  res.clearCookie(refreshCookieName, {
    httpOnly: true,
    secure: config.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth",
  });
}

authRouter.post("/register", async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid registration details", details: parsed.error.flatten() });
    return;
  }
  const { name, email, password, organizationName } = parsed.data;
  const slugBase = organizationName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "workspace";
  try {
    const passwordHash = await hashPassword(password);
    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { name, email, passwordHash },
      });
      const organization = await tx.organization.create({
        data: { name: organizationName, slug: `${slugBase}-${user.id.slice(0, 8)}` },
      });
      await tx.membership.create({
        data: { userId: user.id, organizationId: organization.id, role: OrganizationRole.OWNER },
      });
      await writeAuditEvent(tx, {
        organizationId: organization.id,
        actorUserId: user.id,
        action: "organization.created",
        entityType: "organization",
        entityId: organization.id,
      });
      return { user, organization };
    });
    const session = await issueSession(created.user.id);
    setRefreshCookie(res, session.refreshToken, session.expiresAt);
    res.status(201).json({
      user: { id: created.user.id, email: created.user.email, name: created.user.name },
      organization: { id: created.organization.id, name: created.organization.name, slug: created.organization.slug },
      accessToken: session.accessToken,
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2002") {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    throw error;
  }
});

authRouter.post("/login", async (req, res) => {
  const parsed = z.object({ email: emailSchema, password: z.string().min(1).max(128) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid login details" });
    return;
  }
  const user = await prisma.user.findUnique({
    where: { email: parsed.data.email },
    include: { memberships: { include: { organization: true } } },
  });
  if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }
  const session = await issueSession(user.id);
  setRefreshCookie(res, session.refreshToken, session.expiresAt);
  res.json({
    user: { id: user.id, email: user.email, name: user.name },
    organizations: user.memberships.map(({ organization, role }) => ({
      id: organization.id, name: organization.name, slug: organization.slug, role,
    })),
    accessToken: session.accessToken,
  });
});

authRouter.post("/refresh", async (req, res) => {
  const refreshToken = getRefreshCookie(req);
  if (!refreshToken) {
    clearRefreshCookie(res);
    res.status(401).json({ error: "Refresh token is required" });
    return;
  }
  const tokenHash = hashToken(refreshToken);
  const userId = await prisma.$transaction(async (tx) => {
    const existing = await tx.refreshToken.findUnique({ where: { tokenHash } });
    if (!existing || existing.expiresAt <= new Date()) {
      if (existing) await tx.refreshToken.deleteMany({ where: { id: existing.id } });
      return null;
    }
    const consumed = await tx.refreshToken.deleteMany({
      where: { id: existing.id, expiresAt: { gt: new Date() } },
    });
    return consumed.count === 1 ? existing.userId : null;
  });
  if (!userId) {
    clearRefreshCookie(res);
    res.status(401).json({ error: "Invalid or expired refresh token" });
    return;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { memberships: { include: { organization: true } } },
  });
  if (!user || user.memberships.length === 0) {
    clearRefreshCookie(res);
    res.status(401).json({ error: "Account or organization membership is unavailable" });
    return;
  }
  const session = await issueSession(userId);
  setRefreshCookie(res, session.refreshToken, session.expiresAt);
  res.json({
    user: { id: user.id, email: user.email, name: user.name },
    organizations: user.memberships.map(({ organization, role }) => ({
      id: organization.id, name: organization.name, slug: organization.slug, role,
    })),
    accessToken: session.accessToken,
  });
});

authRouter.post("/logout", async (req, res) => {
  const refreshToken = getRefreshCookie(req);
  if (refreshToken) {
    await prisma.refreshToken.deleteMany({ where: { tokenHash: hashToken(refreshToken) } });
  }
  clearRefreshCookie(res);
  res.status(204).end();
});

authRouter.post("/password-reset/request", async (req, res) => {
  const parsed = z.object({ email: emailSchema }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email is required" });
    return;
  }
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (user) {
    const token = createOpaqueToken();
    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + config.PASSWORD_RESET_TTL_MINUTES * 60_000),
      },
    });
    try {
      await sendPasswordResetEmail(user.email, token);
    } catch (error) {
      await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
      logger.error({ err: error }, "Password reset email delivery failed");
    }
  }
  res.json({ message: "If the account exists, password reset instructions have been sent" });
});

authRouter.post("/password-reset/confirm", async (req, res) => {
  const parsed = z.object({ token: z.string().min(1), password: passwordSchema }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A valid token and password of at least 12 characters are required" });
    return;
  }
  const tokenHash = hashToken(parsed.data.token);
  const resetToken = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
  if (!resetToken || resetToken.expiresAt <= new Date()) {
    res.status(400).json({ error: "Invalid or expired password reset token" });
    return;
  }
  const passwordHash = await hashPassword(parsed.data.password);
  const consumed = await prisma.$transaction(async (tx) => {
    const result = await tx.passwordResetToken.deleteMany({
      where: { id: resetToken.id, expiresAt: { gt: new Date() } },
    });
    if (result.count !== 1) return false;
    await tx.user.update({ where: { id: resetToken.userId }, data: { passwordHash } });
    await tx.refreshToken.deleteMany({ where: { userId: resetToken.userId } });
    return true;
  });
  if (!consumed) {
    res.status(400).json({ error: "Invalid or expired password reset token" });
    return;
  }
  res.status(204).end();
});
