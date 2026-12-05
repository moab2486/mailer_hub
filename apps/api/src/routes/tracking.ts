import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { CampaignRecipientEventType } from "../../generated/client/client.js";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { trackedLinkSignature } from "../tracking-utils.js";

export const trackingRouter = Router();

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pixel = Buffer.from(
  "R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
  "base64",
);

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function isValidSignature(actual: string, expected: string) {
  if (!/^[a-f0-9]{64}$/i.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

trackingRouter.get("/open/:token.gif", async (req, res) => {
  const parsedToken = tokenSchema.safeParse(req.params.token);
  if (!parsedToken.success) {
    res.status(404).end();
    return;
  }
  const tokenHash = hashToken(parsedToken.data);
  const recipient = await prisma.campaignRecipient.findFirst({
    where: { trackingTokenHash: tokenHash, campaign: { trackOpens: true } },
    select: { id: true },
  });
  if (!recipient) {
    res.status(404).end();
    return;
  }
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    await transaction.campaignRecipientEvent.create({
      data: { recipientId: recipient.id, eventType: CampaignRecipientEventType.OPEN, occurredAt: now },
    });
    const first = await transaction.campaignRecipient.updateMany({
      where: { id: recipient.id, firstOpenedAt: null },
      data: { openCount: { increment: 1 }, firstOpenedAt: now, lastOpenedAt: now },
    });
    if (first.count === 0) {
      await transaction.campaignRecipient.update({
        where: { id: recipient.id },
        data: { openCount: { increment: 1 }, lastOpenedAt: now },
      });
    }
  });
  res
    .set({
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "Content-Type": "image/gif",
      "Content-Length": String(pixel.length),
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    })
    .status(200)
    .end(pixel);
});

trackingRouter.get("/click/:token", async (req, res) => {
  const parsedToken = tokenSchema.safeParse(req.params.token);
  const parsedUrl = z.string().url().max(2048).safeParse(req.query.url);
  const parsedSignature = z.string().regex(/^[a-f0-9]{64}$/i).safeParse(req.query.signature);
  if (!parsedToken.success || !parsedUrl.success || !parsedSignature.success) {
    res.status(400).json({ error: "Invalid tracked link" });
    return;
  }
  const target = new URL(parsedUrl.data);
  if (
    !["http:", "https:"].includes(target.protocol)
    || target.username
    || target.password
    || target.href.length > 2048
  ) {
    res.status(400).json({ error: "Invalid tracked link destination" });
    return;
  }
  if (!isValidSignature(
    parsedSignature.data,
    trackedLinkSignature(parsedToken.data, target.href, config.TRACKING_SIGNING_SECRET),
  )) {
    res.status(400).json({ error: "Invalid tracked link signature" });
    return;
  }

  const tokenHash = hashToken(parsedToken.data);
  const recipient = await prisma.campaignRecipient.findFirst({
    where: { trackingTokenHash: tokenHash, campaign: { trackClicks: true } },
    select: { id: true },
  });
  if (!recipient) {
    res.status(404).json({ error: "Tracked link not found" });
    return;
  }
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    await transaction.campaignRecipientEvent.create({
      data: {
        recipientId: recipient.id,
        eventType: CampaignRecipientEventType.CLICK,
        occurredAt: now,
        url: target.href,
      },
    });
    const first = await transaction.campaignRecipient.updateMany({
      where: { id: recipient.id, firstClickedAt: null },
      data: { clickCount: { increment: 1 }, firstClickedAt: now, lastClickedAt: now },
    });
    if (first.count === 0) {
      await transaction.campaignRecipient.update({
        where: { id: recipient.id },
        data: { clickCount: { increment: 1 }, lastClickedAt: now },
      });
    }
  });
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(302, target.href);
});
