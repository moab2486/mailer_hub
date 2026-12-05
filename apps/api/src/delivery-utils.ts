import { createHmac, timingSafeEqual } from "node:crypto";
import {
  CampaignRecipientEventType,
  type CampaignDeliveryStatus,
} from "../generated/client/client.js";

export const STALE_SEND_CLAIM_MS = 180_000;

export type SmtpDeliveryClassification = {
  deliveryStatus: "ACCEPTED" | "DEFERRED" | "REJECTED" | "UNKNOWN";
  retryable: boolean;
};

export function isProviderThrottlingResponse(responseCode: number | null, responseText: string | null) {
  if (responseCode === null || responseCode < 400 || responseCode >= 600) return false;
  const response = responseText ?? "";
  const explicitThrottle = /\b(?:rate[-\s]?limit(?:ed|ing)?|throttl(?:ed|ing)?|too many (?:messages|connections|recipients|requests)|sending rate|message rate|hourly sending limit|daily sending limit)\b/i
    .test(response);
  const transientPolicyCode = responseCode < 500 && /\b4\.7\.\d{1,3}\b/.test(response);
  return explicitThrottle || transientPolicyCode;
}

export function classifySmtpDelivery(input: {
  accepted: boolean;
  responseCode: number | null;
  errorCategory: string | null;
  command: string;
  transportReady: boolean;
}): SmtpDeliveryClassification {
  if (input.accepted) return { deliveryStatus: "ACCEPTED", retryable: false };
  if (input.responseCode !== null) {
    const transient = input.responseCode >= 400 && input.responseCode < 500;
    return { deliveryStatus: transient ? "DEFERRED" : "REJECTED", retryable: transient };
  }
  if (!input.transportReady) return { deliveryStatus: "REJECTED", retryable: false };
  if (input.errorCategory === "dns"
    || input.errorCategory === "connection" && ["CONN", "CONNECT"].includes(input.command)) {
    return { deliveryStatus: "DEFERRED", retryable: true };
  }
  if (["timeout", "connection", "server"].includes(input.errorCategory ?? "")) {
    return { deliveryStatus: "UNKNOWN", retryable: false };
  }
  return { deliveryStatus: "REJECTED", retryable: false };
}

export type DeliveryFeedbackName = "delivered" | "deferred" | "rejected" | "bounced" | "complained";

export function recipientEventForDeliveryFeedback(
  type: DeliveryFeedbackName,
  bounceType?: "hard" | "soft",
) {
  if (type === "bounced") {
    return bounceType === "hard"
      ? CampaignRecipientEventType.HARD_BOUNCE
      : CampaignRecipientEventType.SOFT_BOUNCE;
  }
  if (type === "delivered") return CampaignRecipientEventType.DELIVERED;
  if (type === "deferred") return CampaignRecipientEventType.DELIVERY_DEFERRED;
  if (type === "rejected") return CampaignRecipientEventType.DELIVERY_REJECTED;
  return CampaignRecipientEventType.COMPLAINED;
}

export function feedbackDeliveryStatus(
  type: DeliveryFeedbackName,
  bounceType?: "hard" | "soft",
): CampaignDeliveryStatus {
  if (type === "bounced") return bounceType === "hard" ? "BOUNCED" : "DEFERRED";
  return type.toUpperCase() as CampaignDeliveryStatus;
}

export function shouldApplyDeliveryFeedback(
  current: CampaignDeliveryStatus,
  next: CampaignDeliveryStatus,
  lastEventAt: Date | null,
  occurredAt: Date,
) {
  const terminal = current === "COMPLAINED" || current === "BOUNCED";
  const newer = !lastEventAt || occurredAt.getTime() >= lastEventAt.getTime();
  const terminalFeedback = next === "BOUNCED" || next === "COMPLAINED";
  const cannotRegressDelivered = current === "DELIVERED" && (next === "DEFERRED" || next === "REJECTED");
  return (!terminal && newer && !cannotRegressDelivered)
    || terminalFeedback && current !== "COMPLAINED";
}

export function verifyDeliveryWebhookSignature(
  rawBody: Buffer,
  timestamp: string,
  signature: string,
  secret: string,
  now = Date.now(),
) {
  if (!/^\d{10}$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const timestampSeconds = Number(timestamp);
  if (Math.abs(now / 1000 - timestampSeconds) > 5 * 60) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest();
  const actual = Buffer.from(signature.slice("sha256=".length), "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
