import assert from "node:assert/strict";
import test from "node:test";
import { csvCell, rate } from "../src/report-utils.js";

test("report rates are rounded to percentage precision and safe for empty groups", () => {
  assert.equal(rate(1, 3), 33.33);
  assert.equal(rate(0, 0), 0);
});

test("CSV cells quote content and neutralize spreadsheet formulas", () => {
  assert.equal(csvCell('=HYPERLINK("https://bad.test")'), `"'=HYPERLINK(""https://bad.test"")"`);
  assert.equal(csvCell("person@example.test"), '"person@example.test"');
});
