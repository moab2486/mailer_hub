import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  classifySmtpDelivery,
  feedbackDeliveryStatus,
  isProviderThrottlingResponse,
  recipientEventForDeliveryFeedback,
  shouldApplyDeliveryFeedback,
  verifyDeliveryWebhookSignature,
} from "../src/delivery-utils.js";
import { trackHtmlLinks, trackPlainTextLinks } from "../src/tracking-utils.js";

test("SMTP retries explicit temporary responses but not permanent or uncertain outcomes", () => {
  assert.deepEqual(classifySmtpDelivery({
    accepted: false,
    responseCode: 421,
    errorCategory: "server",
    command: "DATA",
    transportReady: true,
  }), { deliveryStatus: "DEFERRED", retryable: true });
  assert.deepEqual(classifySmtpDelivery({
    accepted: false,
    responseCode: 550,
    errorCategory: "server",
    command: "RCPT TO",
    transportReady: true,
  }), { deliveryStatus: "REJECTED", retryable: false });
  assert.deepEqual(classifySmtpDelivery({
    accepted: false,
    responseCode: null,
    errorCategory: "timeout",
    command: "DATA",
    transportReady: true,
  }), { deliveryStatus: "UNKNOWN", retryable: false });
  assert.deepEqual(classifySmtpDelivery({
    accepted: false,
    responseCode: null,
    errorCategory: "dns",
    command: "",
    transportReady: true,
  }), { deliveryStatus: "DEFERRED", retryable: true });
});

test("provider throttling is detected from explicit SMTP policy signals", () => {
  assert.equal(isProviderThrottlingResponse(421, "421 4.7.0 Rate limit exceeded"), true);
  assert.equal(isProviderThrottlingResponse(451, "Too many messages sent this hour"), true);
  assert.equal(isProviderThrottlingResponse(550, "Mailbox does not exist"), false);
  assert.equal(isProviderThrottlingResponse(250, "Message accepted"), false);
});

test("bounce feedback differentiates hard and soft bounces and preserves terminal state", () => {
  assert.equal(feedbackDeliveryStatus("bounced", "hard"), "BOUNCED");
  assert.equal(feedbackDeliveryStatus("bounced", "soft"), "DEFERRED");
  assert.equal(shouldApplyDeliveryFeedback("DELIVERED", "DEFERRED", null, new Date()), false);
  assert.equal(shouldApplyDeliveryFeedback("DELIVERED", "BOUNCED", null, new Date()), true);
  assert.equal(shouldApplyDeliveryFeedback("COMPLAINED", "DELIVERED", null, new Date()), false);
});

test("provider feedback maps to distinct recipient timeline events", () => {
  assert.equal(recipientEventForDeliveryFeedback("delivered"), "DELIVERED");
  assert.equal(recipientEventForDeliveryFeedback("deferred"), "DELIVERY_DEFERRED");
  assert.equal(recipientEventForDeliveryFeedback("rejected"), "DELIVERY_REJECTED");
  assert.equal(recipientEventForDeliveryFeedback("bounced", "hard"), "HARD_BOUNCE");
  assert.equal(recipientEventForDeliveryFeedback("bounced", "soft"), "SOFT_BOUNCE");
  assert.equal(recipientEventForDeliveryFeedback("complained"), "COMPLAINED");
});

test("delivery webhooks require a fresh HMAC signature over timestamp and raw body", () => {
  const secret = "delivery-webhook-test-secret-0123456789";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from('{"eventId":"evt-1"}');
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body.toString("utf8")}`).digest("hex");
  assert.equal(
    verifyDeliveryWebhookSignature(body, timestamp, `sha256=${digest}`, secret),
    true,
  );
  assert.equal(
    verifyDeliveryWebhookSignature(Buffer.from("{}"), timestamp, `sha256=${digest}`, secret),
    false,
  );
  assert.equal(
    verifyDeliveryWebhookSignature(body, String(Number(timestamp) - 301), `sha256=${digest}`, secret),
    false,
  );
});

test("click tracking signs safe links and leaves unsubscribe links unchanged", () => {
  const token = "a".repeat(43);
  const secret = "tracking-signing-test-secret-0123456789";
  const html = '<a href="https://example.com/?a=1&amp;b=2">Read</a><a href="{{unsubscribe_url}}">Unsubscribe</a>';
  const tracked = trackHtmlLinks(html, token, "https://api.example.test", secret);
  assert.match(tracked, /\/api\/tracking\/click\//);
  assert.match(tracked, /href="{{unsubscribe_url}}"/);
  const href = tracked.match(/href="([^"]+)"/)?.[1];
  assert.ok(href);
  const trackedUrl = new URL(href.replaceAll("&amp;", "&"));
  const destination = trackedUrl.searchParams.get("url");
  assert.equal(destination, "https://example.com/?a=1&b=2");
  assert.match(trackedUrl.searchParams.get("signature") ?? "", /^[a-f0-9]{64}$/);

  const text = trackPlainTextLinks(
    "https://example.com/page. https://app.test/#unsubscribe/token",
    token,
    "https://api.example.test",
    secret,
  );
  assert.match(text, /\/api\/tracking\/click\//);
  assert.match(text, /https:\/\/app\.test\/#unsubscribe\/token/);
});
