import { createHash, timingSafeEqual } from "node:crypto";

export function matchesGlobalSuppressionToken(authorization: string | undefined, expectedToken: string) {
  if (!expectedToken) return false;
  const token = authorization?.match(/^Bearer ([^\s]{32,512})$/)?.[1];
  if (!token) return false;
  const actual = createHash("sha256").update(token).digest();
  const expected = createHash("sha256").update(expectedToken).digest();
  return timingSafeEqual(actual, expected);
}
