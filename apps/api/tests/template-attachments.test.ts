import assert from "node:assert/strict";
import test from "node:test";
import { inspectTemplateAttachment, MAX_TEMPLATE_ATTACHMENT_BYTES } from "../src/template-attachments.js";

test("template attachment inspection recognizes safe image and document types", () => {
  const image = inspectTemplateAttachment({
    originalname: "../../campaign logo.PNG",
    mimetype: "image/png",
    buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  });
  assert.equal(image.filename, "campaign_logo.png");
  assert.equal(image.contentType, "image/png");
  assert.ok(image.contentId);

  const document = inspectTemplateAttachment({
    originalname: "brief.pdf",
    mimetype: "application/pdf",
    buffer: Buffer.from("%PDF-1.7\n"),
  });
  assert.equal(document.contentType, "application/pdf");
  assert.equal(document.contentId, null);
});

test("template attachment inspection rejects spoofed types and oversized files", () => {
  assert.throws(() => inspectTemplateAttachment({
    originalname: "image.png",
    mimetype: "image/png",
    buffer: Buffer.from("<svg onload=alert(1)>"),
  }), /valid PNG/);
  assert.throws(() => inspectTemplateAttachment({
    originalname: "file.pdf",
    mimetype: "application/pdf",
    buffer: Buffer.alloc(MAX_TEMPLATE_ATTACHMENT_BYTES + 1),
  }), /5 MB/);
});
