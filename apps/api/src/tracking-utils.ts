import { createHmac } from "node:crypto";

export function trackedLinkSignature(token: string, url: string, secret: string) {
  return createHmac("sha256", secret).update(`${token}.${url}`).digest("hex");
}

export function trackedClickUrl(token: string, value: string, apiOrigin: string, secret: string) {
  let destination: URL;
  try {
    destination = new URL(value);
  } catch {
    return value;
  }
  if (!["http:", "https:"].includes(destination.protocol) || destination.hash.startsWith("#unsubscribe/")) {
    return value;
  }
  const url = destination.href;
  const signature = trackedLinkSignature(token, url, secret);
  return `${apiOrigin}/api/tracking/click/${token}?url=${encodeURIComponent(url)}&signature=${signature}`;
}

function decodeHtmlAttribute(value: string) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

export function trackHtmlLinks(html: string, token: string, apiOrigin: string, secret: string) {
  return html.replace(
    /(<a\b[^>]*?\bhref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, unquoted: string | undefined) => {
      const rawUrl = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
      const destination = decodeHtmlAttribute(rawUrl);
      if (!/^https?:\/\//i.test(destination) || destination.includes("#unsubscribe/")) return match;
      return `${prefix}${quote}${trackedClickUrl(token, destination, apiOrigin, secret).replaceAll("&", "&amp;")}${quote}`;
    },
  );
}

export function trackPlainTextLinks(text: string, token: string, apiOrigin: string, secret: string) {
  return text.replace(/https?:\/\/[^\s<>"']+/gi, (value) => {
    const trailing = value.match(/[.,!?)\]}]+$/)?.[0] ?? "";
    const destination = trailing ? value.slice(0, -trailing.length) : value;
    if (destination.includes("#unsubscribe/")) return value;
    return `${trackedClickUrl(token, destination, apiOrigin, secret)}${trailing}`;
  });
}
