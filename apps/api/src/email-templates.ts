export interface EmailTemplateContent {
  subject: string;
  htmlContent: string;
  textContent: string;
}

export interface TemplateIssue {
  field: keyof EmailTemplateContent;
  code: string;
  message: string;
}

const placeholderPattern = /{{\s*([a-zA-Z][a-zA-Z0-9_.]*)(?:\|([^{}]*))?\s*}}/g;
const allowedHtmlTags = new Set([
  "a", "b", "blockquote", "br", "div", "em", "h1", "h2", "h3", "i", "img", "li", "ol", "p", "span", "strong", "u", "ul",
]);
const allowedPlaceholders = new Set([
  "first_name",
  "last_name",
  "email",
  "company_name",
  "sender_name",
  "unsubscribe_url",
]);
const allowedLinkPattern = /^(https?:\/\/|mailto:|{{\s*unsubscribe_url\s*}})/i;
const allowedImageSourcePattern = /^(https:\/\/|cid:[a-zA-Z0-9._-]{1,128}$)/i;

function decodeNumericEntity(value: string, radix: number) {
  const codePoint = Number.parseInt(value, radix);
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : "\uFFFD";
}

export function generatePlainText(html: string) {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b([^>]*)>/gi, (_match, attributes: string) => {
      const alt = attributes.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      return alt ? `\n${alt[1] ?? alt[2] ?? alt[3]}\n` : "\n";
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attributes: string, label: string) => {
      const href = attributes.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const destination = href?.[1] ?? href?.[2] ?? href?.[3];
      return destination ? `${label.trim()} (${destination.trim()})` : label;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(?:p|div|h[1-6]|blockquote|li|ul|ol|tr)>/gi, "\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, value: string) => decodeNumericEntity(value, 10))
    .replace(/&#x([0-9a-f]+);/gi, (_match, value: string) => decodeNumericEntity(value, 16))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text.includes("{{unsubscribe_url}}")) {
    text = `${text}${text ? "\n\n" : ""}Unsubscribe: {{unsubscribe_url}}`;
  }
  return text;
}

export function validateInlineImageAttachments(
  html: string,
  attachments: Array<{ contentId: string | null }>,
): TemplateIssue[] {
  const available = new Set(attachments.flatMap(({ contentId }) => contentId ? [contentId] : []));
  const referenced = [...html.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"cid:([^"]+)"|'cid:([^']+)'|cid:([^\s>]+))/gi)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((contentId) => !available.has(contentId));
  return [...new Set(referenced)].map((contentId) => ({
    field: "htmlContent",
    code: "missing_inline_image",
    message: `Upload the inline image with content ID ${contentId} before sending.`,
  }));
}

export function validateEmailTemplate(template: EmailTemplateContent): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  if (!template.subject.trim()) {
    issues.push({ field: "subject", code: "required", message: "Add a subject line." });
  }
  if (/[\r\n]/.test(template.subject)) {
    issues.push({ field: "subject", code: "invalid_subject", message: "The subject line cannot contain line breaks." });
  }
  if (!template.htmlContent.trim()) {
    issues.push({ field: "htmlContent", code: "required", message: "Add HTML email content." });
  }
  if (!template.textContent.trim()) {
    issues.push({ field: "textContent", code: "required", message: "Add plain-text email content." });
  }

  const fields: Array<keyof EmailTemplateContent> = ["subject", "htmlContent", "textContent"];
  for (const field of fields) {
    const content = template[field];
    const matches = [...content.matchAll(placeholderPattern)];
    for (const match of matches) {
      const name = match[1]!;
      if (!allowedPlaceholders.has(name) && !/^custom\.[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) {
        issues.push({
          field,
          code: "unknown_placeholder",
          message: `Unknown placeholder {{${name}}}.`,
        });
      }
    }
    const withoutValidPlaceholders = content.replace(placeholderPattern, "");
    if (withoutValidPlaceholders.includes("{{") || withoutValidPlaceholders.includes("}}")) {
      issues.push({
        field,
        code: "invalid_placeholder",
        message: "A personalization placeholder has invalid syntax.",
      });
    }
  }

  const links = [...template.htmlContent.matchAll(/<a\b([^>]*)>/gi)];
  const html = template.htmlContent.replace(/<!--[\s\S]*?-->/g, "");
  const tagPattern = /<\/?([a-z][a-z0-9:-]*)\b[^>]*>/gi;
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const openTags: string[] = [];
  let malformedHtml = /<(?!\/?[a-z][a-z0-9:-]*\b|!--)[^>]*>/i.test(html);
  let unsupportedHtmlTag = false;
  for (const match of html.matchAll(tagPattern)) {
    const tag = match[1]!.toLowerCase();
    if (!allowedHtmlTags.has(tag)) unsupportedHtmlTag = true;
    const closing = match[0].startsWith("</");
    const selfClosing = match[0].endsWith("/>") || voidTags.has(tag);
    if (closing) {
      if (openTags.at(-1) !== tag) {
        malformedHtml = true;
      } else {
        openTags.pop();
      }
    } else if (!selfClosing) {
      openTags.push(tag);
    }
  }
  if (openTags.length > 0) malformedHtml = true;
  if (malformedHtml) {
    issues.push({
      field: "htmlContent",
      code: "invalid_html",
      message: "Check that HTML tags are well-formed and properly closed.",
    });
  }
  if (unsupportedHtmlTag) {
    issues.push({
      field: "htmlContent",
      code: "unsupported_html_tag",
      message: "Remove HTML elements that are not supported by the email editor.",
    });
  }
  if (/<\s*(script|iframe|object|embed|svg|math)\b|\son[a-z]+\s*=/i.test(template.htmlContent)) {
    issues.push({
      field: "htmlContent",
      code: "unsafe_html",
      message: "Remove scripts, embedded content, and inline event handlers from the HTML.",
    });
  }
  for (const link of links) {
    const href = link[1]!.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const value = (href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
    if (!value) {
      issues.push({ field: "htmlContent", code: "link_missing_href", message: "Every link needs a destination." });
    } else if (!allowedLinkPattern.test(value)) {
      issues.push({
        field: "htmlContent",
        code: "unsafe_link",
        message: "Links must use HTTPS, HTTP, mailto, or the unsubscribe placeholder.",
      });
    }
  }
  for (const source of template.htmlContent.matchAll(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const value = (source[1] ?? source[2] ?? source[3] ?? "").trim();
    if (!allowedImageSourcePattern.test(value)) {
      issues.push({
        field: "htmlContent",
        code: "unsafe_source",
        message: "Embedded resources must use HTTPS or an uploaded inline image.",
      });
    }
  }
  for (const tag of template.htmlContent.matchAll(/<([a-z][a-z0-9:-]*)\b([^>]*)>/gi)) {
    const tagName = tag[1]!.toLowerCase();
    const allowedAttributes = tagName === "a"
      ? new Set(["href"])
      : tagName === "img"
        ? new Set(["src", "alt"])
        : new Set<string>();
    for (const attribute of tag[2]!.matchAll(/\s([a-zA-Z_:][a-zA-Z0-9:._-]*)\s*(?:=|(?=\s|$))/g)) {
      if (!allowedAttributes.has(attribute[1]!.toLowerCase())) {
        issues.push({
          field: "htmlContent",
          code: "unsafe_html_attribute",
          message: "Remove unsupported HTML attributes.",
        });
        break;
      }
    }
  }

  const hasUnsubscribeLink = links.some((link) => {
    const href = link[1]!.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return (href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim() === "{{unsubscribe_url}}";
  });
  if (!hasUnsubscribeLink) {
    issues.push({
      field: "htmlContent",
      code: "unsubscribe_link_required",
      message: "Add an unsubscribe link using href=\"{{unsubscribe_url}}\".",
    });
  }
  if (!template.textContent.includes("{{unsubscribe_url}}")) {
    issues.push({
      field: "textContent",
      code: "unsubscribe_text_required",
      message: "Include {{unsubscribe_url}} in the plain-text email.",
    });
  }

  return issues.filter((issue, index) =>
    issues.findIndex((candidate) => candidate.field === issue.field && candidate.code === issue.code && candidate.message === issue.message) === index,
  );
}

export function resolveEmailTemplateContent(template: {
  subject: string;
  htmlContent: string;
  textContent?: string;
}) {
  return {
    subject: template.subject,
    htmlContent: template.htmlContent,
    textContent: template.textContent?.trim() || generatePlainText(template.htmlContent),
  };
}

export function renderEmailTemplate(
  content: string,
  values: Record<string, string>,
  escapeHtml = false,
) {
  return content.replace(placeholderPattern, (_match, rawName: string, rawFallback: string | undefined) => {
    const name = rawName.trim();
    const providedValue = values[name];
    const value = providedValue === undefined || providedValue === ""
      ? rawFallback?.trim() ?? ""
      : providedValue;
    if (!escapeHtml) return value;
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  });
}
