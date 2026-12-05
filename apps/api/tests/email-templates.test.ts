import assert from "node:assert/strict";
import test from "node:test";
import {
  generatePlainText,
  renderEmailTemplate,
  validateEmailTemplate,
  validateInlineImageAttachments,
} from "../src/email-templates.js";

const validTemplate = {
  subject: "Hello {{first_name|friend}}",
  htmlContent: '<p>Hello {{first_name|friend}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>',
  textContent: "Hello {{first_name|friend}}\nUnsubscribe: {{unsubscribe_url}}",
};

test("template validation accepts supported placeholders and required unsubscribe links", () => {
  assert.deepEqual(validateEmailTemplate(validTemplate), []);
});

test("company and sender placeholders and uploaded inline images validate", () => {
  const template = {
    ...validTemplate,
    subject: "{{company_name|your company}} from {{sender_name}}",
    htmlContent: '<p>Hello {{company_name|your company}}</p><img src="cid:logo-123" alt="Logo"><a href="{{unsubscribe_url}}">Unsubscribe</a>',
  };
  assert.deepEqual(validateEmailTemplate(template), []);
  assert.deepEqual(validateInlineImageAttachments(template.htmlContent, [{ contentId: "logo-123" }]), []);
  assert.equal(validateInlineImageAttachments(template.htmlContent, []).length, 1);
});

test("template validation rejects unsafe image sources without relying on a link tag", () => {
  const issues = validateEmailTemplate({
    ...validTemplate,
    htmlContent: '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  });
  assert(issues.some(({ code }) => code === "unsafe_source"));
});

test("template validation reports unknown placeholders, unsafe links, and missing unsubscribe content", () => {
  const issues = validateEmailTemplate({
    ...validTemplate,
    subject: "Hello {{unknown_field}}",
    htmlContent: '<a href="javascript:alert(1)">Open</a>',
    textContent: "Plain text",
  });
  assert(issues.some(({ code }) => code === "unknown_placeholder"));
  assert(issues.some(({ code }) => code === "unsafe_link"));
  assert(issues.some(({ code }) => code === "unsubscribe_link_required"));
  assert(issues.some(({ code }) => code === "unsubscribe_text_required"));
});

test("template validation rejects malformed or active HTML", () => {
  const issues = validateEmailTemplate({
    ...validTemplate,
    htmlContent: '<p>Not closed<a onclick="run()">Click</a><script>alert(1)</script>',
  });
  assert(issues.some(({ code }) => code === "invalid_html"));
  assert(issues.some(({ code }) => code === "unsafe_html"));
});

test("personalization applies fallback values and HTML-escapes inserted data", () => {
  assert.equal(
    renderEmailTemplate("Hi {{first_name|friend}}", { first_name: "" }),
    "Hi friend",
  );
  assert.equal(
    renderEmailTemplate("Hi {{first_name|friend}}", {}, true),
    "Hi friend",
  );
  assert.equal(
    renderEmailTemplate("{{first_name}}", { first_name: '<img src=x onerror="x">' }, true),
    "&lt;img src=x onerror=&quot;x&quot;&gt;",
  );
});

test("generated plain text preserves content and supplies an unsubscribe alternative", () => {
  const text = generatePlainText(
    '<p>Hello &amp; {{first_name|friend}}</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p><img src="cid:logo" alt="Company logo">',
  );
  assert.match(text, /Hello & {{first_name\|friend}}/);
  assert.match(text, /Unsubscribe \({{unsubscribe_url}}\)/);
  assert.match(text, /Company logo/);
});
