import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { OrganizationRole } from "../generated/client/client.js";
import { config } from "./config.js";
import { prisma } from "./db.js";

export type AccessClaims = jwt.JwtPayload & { sub: string };
declare global {
  namespace Express {
    interface Request {
      auth?: { userId: string; organizationId?: string; role?: OrganizationRole };
    }
  }
}

export const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export const createOpaqueToken = () => randomBytes(32).toString("base64url");

export async function issueSession(userId: string) {
  const accessToken = jwt.sign({ sub: userId }, config.JWT_ACCESS_SECRET, {
    expiresIn: config.ACCESS_TOKEN_TTL as jwt.SignOptions["expiresIn"],
  });
  const refreshToken = createOpaqueToken();
  const expiresAt = new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  await prisma.refreshToken.create({
    data: { userId, tokenHash: hashToken(refreshToken), expiresAt },
  });
  return { accessToken, refreshToken, expiresAt };
}

export function authenticate(req: Request, res: Response, next: NextFunction) {
  const value = req.header("authorization");
  if (!value?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  try {
    const claims = jwt.verify(value.slice(7), config.JWT_ACCESS_SECRET) as AccessClaims;
    if (!claims.sub) throw new Error("Missing subject");
    req.auth = { userId: claims.sub };
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired access token" });
  }
}

export function requireRoles(...roles: OrganizationRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth?.role || !roles.includes(req.auth.role)) {
      res.status(403).json({ error: "Insufficient organization permissions" });
      return;
    }
    next();
  };
}

export async function requireOrganization(req: Request, res: Response, next: NextFunction) {
  const organizationId = req.header("x-organization-id");
  if (!req.auth || !organizationId) {
    res.status(400).json({ error: "x-organization-id header is required" });
    return;
  }
  if (!z.string().uuid().safeParse(organizationId).success) {
    res.status(400).json({ error: "x-organization-id must be a UUID" });
    return;
  }
  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: req.auth.userId, organizationId } },
    select: { role: true },
  });
  if (!membership) {
    res.status(403).json({ error: "Organization access denied" });
    return;
  }
  req.auth.organizationId = organizationId;
  req.auth.role = membership.role;
  next();
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}
