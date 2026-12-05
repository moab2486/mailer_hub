import { createHmac, randomUUID } from "node:crypto";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { redis } from "./redis.js";

const ALERT_TIMEOUT_MS = 3_000;

export async function sendOperationalAlert(type: string, summary: string) {
  if (!config.ALERT_WEBHOOK_URL || !config.ALERT_WEBHOOK_SECRET) return;
  const alertType = /^[a-z0-9._-]{1,120}$/.test(type) ? type : "operations.alert";
  const cooldownKey = `operations-alert:${alertType}`;
  let ownsCooldown = false;
  try {
    const sentRecently = await redis.set(
      cooldownKey,
      "1",
      "EX",
      config.ALERT_WEBHOOK_COOLDOWN_SECONDS,
      "NX",
    );
    if (!sentRecently) return;
    ownsCooldown = true;

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({
      id: randomUUID(),
      type: alertType,
      occurredAt: new Date().toISOString(),
      summary: summary.slice(0, 240),
    });
    const signature = createHmac("sha256", config.ALERT_WEBHOOK_SECRET)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    const response = await fetch(config.ALERT_WEBHOOK_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "x-mailerhub-alert-timestamp": timestamp,
        "x-mailerhub-alert-signature": `sha256=${signature}`,
      },
      body,
    });
    if (!response.ok) throw new Error(`Alert webhook returned HTTP ${response.status}`);
  } catch (error) {
    if (ownsCooldown) {
      try {
        await redis.del(cooldownKey);
      } catch (clearError) {
        logger.error({ err: clearError, alertType }, "Could not clear failed operations-alert cooldown");
      }
    }
    logger.error({ err: error, alertType }, "Could not deliver operations alert");
  }
}
