import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const recordPrefix = "mailerhub-verification=";

export function createSenderDomainChallenge() {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    recordValue: `${recordPrefix}${token}`,
  };
}

export function matchesSenderDomainRecord(records: string[], expectedTokenHash: string) {
  if (!/^[a-f0-9]{64}$/i.test(expectedTokenHash)) return false;
  const expected = Buffer.from(expectedTokenHash, "hex");
  return records.some((record) => {
    if (!record.startsWith(recordPrefix)) return false;
    const token = record.slice(recordPrefix.length);
    const actual = createHash("sha256").update(token).digest();
    return timingSafeEqual(actual, expected);
  });
}
