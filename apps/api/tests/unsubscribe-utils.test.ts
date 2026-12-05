import assert from "node:assert/strict";
import test from "node:test";
import { oneClickUnsubscribeHeaders } from "../src/unsubscribe-utils.js";

test("campaign mail carries RFC 8058 one-click unsubscribe headers", () => {
  assert.deepEqual(oneClickUnsubscribeHeaders(
    "https://api.example.com/",
    "A".repeat(43),
  ), {
    "List-Unsubscribe": `<https://api.example.com/api/unsubscribe/${"A".repeat(43)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
});
