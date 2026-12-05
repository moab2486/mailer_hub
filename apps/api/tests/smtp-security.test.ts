import assert from "node:assert/strict";
import test from "node:test";
import { decryptSmtpCredentials, encryptSmtpCredentials } from "../src/smtp-credentials.js";
import { isAllowedSmtpAddress, isAllowedSmtpPort, isValidSmtpHost } from "../src/smtp-network.js";

const key = Buffer.alloc(32, 19).toString("base64");
const credentials = { username: "smtp-user@example.com", password: "p@ssword-with-symbols" };

test("SMTP credentials are encrypted and round-trip with AES-GCM", () => {
  const encrypted = encryptSmtpCredentials(credentials, key);
  assert.notEqual(encrypted, JSON.stringify(credentials));
  assert.ok(!encrypted.includes(credentials.username));
  assert.ok(!encrypted.includes(credentials.password));
  assert.deepEqual(decryptSmtpCredentials(encrypted, key), credentials);
});

test("tampered ciphertext and wrong encryption keys are rejected", () => {
  const encrypted = encryptSmtpCredentials(credentials, key);
  const parts = encrypted.split(".");
  parts[2] = `${parts[2][0] === "a" ? "b" : "a"}${parts[2].slice(1)}`;
  assert.throws(() => decryptSmtpCredentials(parts.join("."), key), /could not be decrypted/);
  assert.throws(
    () => decryptSmtpCredentials(encrypted, Buffer.alloc(32, 20).toString("base64")),
    /could not be decrypted/,
  );
  assert.throws(() => encryptSmtpCredentials(credentials, "not-a-key"), /32-byte key/);
});

test("SMTP host validation accepts DNS names and IP literals only", () => {
  assert.equal(isValidSmtpHost("smtp.example.com"), true);
  assert.equal(isValidSmtpHost("2001:4860:4860::8888"), true);
  assert.equal(isValidSmtpHost("999.999.999.999"), false);
  assert.equal(isValidSmtpHost("smtp.example.com:25"), false);
  assert.equal(isValidSmtpHost("https://smtp.example.com"), false);
});

test("SMTP port egress policy allows only explicitly configured ports", () => {
  const allowedPorts = new Set([25, 465, 587, 2525]);
  assert.equal(isAllowedSmtpPort(587, allowedPorts), true);
  assert.equal(isAllowedSmtpPort(1025, allowedPorts), false);
  assert.equal(isAllowedSmtpPort(0, allowedPorts), false);
});

test("private, reserved and loopback SMTP destinations are blocked by default", () => {
  assert.equal(isAllowedSmtpAddress("8.8.8.8", false), true);
  assert.equal(isAllowedSmtpAddress("2001:4860:4860::8888", false), true);
  assert.equal(isAllowedSmtpAddress("203.0.113.1", false), false);
  assert.equal(isAllowedSmtpAddress("2001:db8::1", false), false);
  assert.equal(isAllowedSmtpAddress("127.0.0.1", false), false);
  assert.equal(isAllowedSmtpAddress("10.0.0.1", false), false);
  assert.equal(isAllowedSmtpAddress("100.64.0.1", false), false);
  assert.equal(isAllowedSmtpAddress("::ffff:127.0.0.1", false), false);
  assert.equal(isAllowedSmtpAddress("127.0.0.1", true), true);
});
