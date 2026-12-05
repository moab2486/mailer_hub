import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(root, ".env");
const templatePath = resolve(root, ".env.example");

function validateComposeSecrets() {
  const resolved = spawnSync("docker", ["compose", "config", "--format", "json"], {
    cwd: root,
    encoding: "utf8",
  });
  if (resolved.status !== 0) {
    throw new Error("Could not resolve Docker Compose configuration; check the Compose file and Docker CLI.");
  }

  const environment = JSON.parse(resolved.stdout).services?.api?.environment;
  const invalid = [];
  if (typeof environment?.JWT_ACCESS_SECRET !== "string" || environment.JWT_ACCESS_SECRET.length < 32) {
    invalid.push("JWT_ACCESS_SECRET");
  }
  if (typeof environment?.JWT_REFRESH_SECRET !== "string" || environment.JWT_REFRESH_SECRET.length < 32) {
    invalid.push("JWT_REFRESH_SECRET");
  }
  const encryptionKey = environment?.SMTP_CREDENTIALS_ENCRYPTION_KEY;
  const decodedKey = typeof encryptionKey === "string" ? Buffer.from(encryptionKey, "base64") : Buffer.alloc(0);
  if (decodedKey.length !== 32 || decodedKey.toString("base64") !== encryptionKey) {
    invalid.push("SMTP_CREDENTIALS_ENCRYPTION_KEY");
  }
  if (invalid.length) {
    throw new Error(
      `Missing or invalid Docker secrets: ${invalid.join(", ")}. Set them in .env, or move the existing .env aside to generate fresh local secrets.`,
    );
  }
}

try {
  readFileSync(envPath);
  validateComposeSecrets();
  console.log("Using existing .env; secrets are valid and were not modified.");
} catch (error) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;

  let contents = readFileSync(templatePath, "utf8");
  const secrets = {
    JWT_ACCESS_SECRET: randomBytes(32).toString("base64url"),
    JWT_REFRESH_SECRET: randomBytes(32).toString("base64url"),
    SMTP_CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  };
  for (const [name, value] of Object.entries(secrets)) {
    const assignment = new RegExp(`^${name}=.*$`, "m");
    if (!assignment.test(contents)) throw new Error(`Missing ${name} in .env.example`);
    contents = contents.replace(assignment, `${name}=${value}`);
  }
  writeFileSync(envPath, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
  validateComposeSecrets();
  console.log("Created .env with fresh random JWT and SMTP encryption secrets (mode 600).");
}
