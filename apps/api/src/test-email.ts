import { renderEmailTemplate, type EmailTemplateContent } from "./email-templates.js";
import { sendSmtpMessage, type SmtpConnectionSettings } from "./smtp-transport.js";

export async function sendTestEmail(input: {
  settings: SmtpConnectionSettings;
  recipient: string;
  content: EmailTemplateContent;
  values: Record<string, string>;
  attachments: Array<{
    filename: string;
    contentType: string;
    content: Buffer;
    contentId?: string;
  }>;
}) {
  const values = {
    first_name: "Friend",
    last_name: "",
    email: input.recipient,
    company_name: "Example Company",
    sender_name: "",
    unsubscribe_url: "https://example.invalid/unsubscribe",
    ...input.values,
  };
  return sendSmtpMessage(input.settings, {
    to: input.recipient,
    subject: renderEmailTemplate(input.content.subject, values),
    html: renderEmailTemplate(input.content.htmlContent, values, true),
    text: renderEmailTemplate(input.content.textContent, values),
    attachments: input.attachments,
  });
}
