import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const credentialsSchema = z.object({
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(4096),
}).strict();

function decodeKey(encodedKey: string) {
  const key = Buffer.from(encodedKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== encodedKey) {
    throw new Error("SMTP credential encryption key must be a base64-encoded 32-byte key");
  }
  return key;
}

export function encryptSmtpCredentials(
  credentials: z.infer<typeof credentialsSchema>,
  encodedKey: string,
) {
  const key = decodeKey(encodedKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSmtpCredentials(encoded: string, encodedKey: string) {
  const [version, ivText, tagText, ciphertextText, ...extra] = encoded.split(".");
  if (version !== "v1" || !ivText || !tagText || !ciphertextText || extra.length > 0) {
    throw new Error("Stored SMTP credentials have an unsupported format");
  }
  const key = decodeKey(encodedKey);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextText, "base64url")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = credentialsSchema.safeParse(JSON.parse(plaintext));
    if (!parsed.success) throw new Error("Invalid stored credentials");
    return parsed.data;
  } catch {
    throw new Error("Stored SMTP credentials could not be decrypted; verify the encryption key");
  }
}
