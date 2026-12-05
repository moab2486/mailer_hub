<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ArrowLeft, Bold, Check, Copy, Italic, Link, List, ListOrdered, Mail, Monitor, Plus, Send, Smartphone, Trash2, Underline } from "@lucide/vue";
import { apiBlobRequest, apiRequest } from "../api";
import AlertModal from "./AlertModal.vue";

interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  htmlContent: string;
  textContent: string;
  updatedAt: string;
}

interface SmtpConfiguration {
  id: string;
  name: string;
  isEnabled: boolean;
  isDefault: boolean;
}

interface TemplateIssue {
  field: string;
  code: string;
  message: string;
}

interface TemplateAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  contentId: string | null;
  createdAt: string;
}

const props = defineProps<{ organizationId: string }>();
const templates = ref<EmailTemplate[]>([]);
const attachments = ref<TemplateAttachment[]>([]);
const imagePreviewUrls = ref<Record<string, string>>({});
const smtpConfigurations = ref<SmtpConfiguration[]>([]);
const selectedId = ref("");
const editorOpen = ref(false);
const loading = ref(false);
const saving = ref(false);
const sendingTest = ref(false);
const uploadingAttachments = ref(false);
const editor = ref<HTMLElement | null>(null);
const previewMode = ref<"desktop" | "mobile">("desktop");
const testRecipient = ref("");
const smtpConfigurationId = ref("");
const issues = ref<TemplateIssue[]>([]);
const validationAlert = ref(false);
const validationChecked = ref(false);
const notice = ref<{ kind: "success" | "error"; text: string } | null>(null);
const form = reactive({
  name: "",
  subject: "",
  htmlContent: "",
  textContent: "",
});

const selectedTemplate = computed(() => templates.value.find(({ id }) => id === selectedId.value));
const validationAlertText = computed(() => issues.value.length
  ? `${issues.value.length} validation ${issues.value.length === 1 ? "issue" : "issues"}:\n${issues.value.map(({ message }) => message).join("\n")}`
  : "");
const activeAlert = computed(() => {
  if (notice.value) {
    return {
      ...notice.value,
      text: notice.value.kind === "error" && validationAlert.value && validationAlertText.value
        ? `${notice.value.text}\n\n${validationAlertText.value}`
        : notice.value.text,
    };
  }
  return validationAlert.value && validationAlertText.value
    ? { kind: "error" as const, text: validationAlertText.value }
    : null;
});
const safeHtml = computed(() => sanitizeEditorHtml(form.htmlContent));
const previewHtml = computed(() => {
  let html = safeHtml.value;
  for (const [contentId, url] of Object.entries(imagePreviewUrls.value)) {
    html = html.replaceAll(`cid:${contentId}`, url);
  }
  return personalize(html, {
    first_name: "Alex",
    last_name: "Morgan",
    email: "alex@example.com",
    company_name: "Northstar",
    sender_name: "Mailer Hub",
    unsubscribe_url: "#unsubscribe",
    "custom.company": "Northstar",
  }, true);
});
const previewDocument = computed(() =>
  `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    *{box-sizing:border-box}body{margin:0;padding:24px;color:#242431;font:15px/1.6 Arial,sans-serif;overflow-wrap:anywhere}
    img{max-width:100%;height:auto}a{color:#654acb}
  </style></head><body>${previewHtml.value}</body></html>`,
);

function sanitizeEditorHtml(html: string) {
  if (typeof document === "undefined") return "";
  const template = document.createElement("template");
  template.innerHTML = html;
  const allowedTags = new Set([
    "A", "B", "BLOCKQUOTE", "BR", "DIV", "EM", "H1", "H2", "H3", "I", "IMG", "LI", "OL", "P", "SPAN", "STRONG", "U", "UL",
  ]);
  const dangerousTags = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH"]);
  for (const element of [...template.content.querySelectorAll("*")]) {
    if (dangerousTags.has(element.tagName)) {
      element.remove();
      continue;
    }
    if (!allowedTags.has(element.tagName)) {
      element.replaceWith(...element.childNodes);
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const value = attribute.value.trim();
      const validAnchor = element.tagName === "A" && attribute.name === "href"
        && /^(https?:\/\/|mailto:|{{\s*unsubscribe_url\s*}})/i.test(value);
      const validImageSource = element.tagName === "IMG" && attribute.name === "src"
        && (/^https:\/\//i.test(value) || /^cid:[a-zA-Z0-9._-]{1,128}$/i.test(value));
      const validImageAlt = element.tagName === "IMG" && attribute.name === "alt";
      if (!validAnchor && !validImageSource && !validImageAlt) element.removeAttribute(attribute.name);
    }
  }
  return template.innerHTML;
}

function personalize(text: string, values: Record<string, string>, escapeHtml = false) {
  return text.replace(/{{\s*([a-zA-Z][a-zA-Z0-9_.]*)(?:\|([^{}]*))?\s*}}/g, (_match, name: string, fallback: string | undefined) => {
    const value = values[name] || fallback?.trim() || "";
    return escapeHtml
      ? value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")
      : value;
  });
}

function showNotice(kind: "success" | "error", text: string) {
  notice.value = { kind, text };
}

function dismissAlert() {
  const hasNotice = notice.value !== null;
  const validationWasIncluded = notice.value?.kind === "error" && validationAlert.value;
  notice.value = null;
  if (!hasNotice || validationWasIncluded) validationAlert.value = false;
}

async function loadData() {
  if (!props.organizationId) return;
  loading.value = true;
  try {
    const [loadedTemplates, loadedSmtp] = await Promise.all([
      apiRequest<EmailTemplate[]>("/api/templates", { organizationId: props.organizationId }),
      apiRequest<SmtpConfiguration[]>("/api/smtp-configurations", { organizationId: props.organizationId }),
    ]);
    templates.value = loadedTemplates;
    const enabledSmtp = loadedSmtp.filter(({ isEnabled }) => isEnabled);
    smtpConfigurations.value = enabledSmtp;
    if (!enabledSmtp.some(({ id }) => id === smtpConfigurationId.value)) {
      smtpConfigurationId.value = enabledSmtp.find(({ isDefault }) => isDefault)?.id
        ?? enabledSmtp[0]?.id
        ?? "";
    }
    if (selectedId.value && !loadedTemplates.some(({ id }) => id === selectedId.value)) selectedId.value = "";
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load templates");
  } finally {
    loading.value = false;
  }
}

function clearImagePreviewUrls() {
  for (const url of Object.values(imagePreviewUrls.value)) URL.revokeObjectURL(url);
  imagePreviewUrls.value = {};
}

async function loadTemplateAttachments() {
  clearImagePreviewUrls();
  const templateId = selectedId.value;
  if (!templateId) {
    attachments.value = [];
    return;
  }
  try {
    const loaded = await apiRequest<TemplateAttachment[]>(`/api/templates/${templateId}/attachments`, {
      organizationId: props.organizationId,
    });
    attachments.value = loaded;
    const previews: Record<string, string> = {};
    try {
      for (const attachment of loaded) {
        if (!attachment.contentId) continue;
        const blob = await apiBlobRequest(
          `/api/templates/${templateId}/attachments/${attachment.id}`,
          props.organizationId,
        );
        previews[attachment.contentId] = URL.createObjectURL(blob);
      }
      if (selectedId.value !== templateId) {
        for (const url of Object.values(previews)) URL.revokeObjectURL(url);
        return;
      }
      imagePreviewUrls.value = previews;
    } catch (error) {
      for (const url of Object.values(previews)) URL.revokeObjectURL(url);
      throw error;
    }
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load template attachments");
  }
}

function setEditorContent(html: string) {
  void nextTick(() => {
    if (editor.value) editor.value.innerHTML = sanitizeEditorHtml(html);
  });
}

function startNew() {
  clearImagePreviewUrls();
  attachments.value = [];
  selectedId.value = "";
  editorOpen.value = true;
  issues.value = [];
  validationAlert.value = false;
  validationChecked.value = false;
  notice.value = null;
  Object.assign(form, {
    name: "",
    subject: "",
    htmlContent: '<p>Hello {{first_name|friend}},</p><p>Write your email here.</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
    textContent: "Hello {{first_name|friend}},\n\nWrite your email here.\n\nUnsubscribe: {{unsubscribe_url}}",
  });
  setEditorContent(form.htmlContent);
}

function editTemplate(template: EmailTemplate) {
  clearImagePreviewUrls();
  selectedId.value = template.id;
  editorOpen.value = true;
  issues.value = [];
  validationAlert.value = false;
  validationChecked.value = false;
  notice.value = null;
  Object.assign(form, {
    name: template.name,
    subject: template.subject,
    htmlContent: template.htmlContent,
    textContent: template.textContent,
  });
  setEditorContent(form.htmlContent);
  void loadTemplateAttachments();
}

function closeEditor() {
  clearImagePreviewUrls();
  attachments.value = [];
  editorOpen.value = false;
  selectedId.value = "";
  issues.value = [];
  validationAlert.value = false;
  validationChecked.value = false;
}

function onEditorInput() {
  form.htmlContent = sanitizeEditorHtml(editor.value?.innerHTML ?? "");
}

function onEditorPaste(event: ClipboardEvent) {
  event.preventDefault();
  const pastedHtml = event.clipboardData?.getData("text/html");
  const pastedText = event.clipboardData?.getData("text/plain") ?? "";
  const safeContent = pastedHtml
    ? sanitizeEditorHtml(pastedHtml)
    : pastedText.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>");
  document.execCommand("insertHTML", false, safeContent);
  onEditorInput();
}

function format(command: string, value?: string) {
  editor.value?.focus();
  document.execCommand(command, false, value);
  onEditorInput();
}

function addLink() {
  const url = window.prompt("Enter an HTTPS, HTTP, or mailto link");
  if (url && /^(https?:\/\/|mailto:)/i.test(url)) format("createLink", url);
}

function insertHtmlPlaceholder(name: string) {
  editor.value?.focus();
  if (name === "unsubscribe_url") {
    document.execCommand("insertHTML", false, '<a href="{{unsubscribe_url}}">Unsubscribe</a>');
  } else {
    document.execCommand("insertText", false, `{{${name}}}`);
  }
  onEditorInput();
}

function insertTextPlaceholder(name: string) {
  const token = `{{${name}}}`;
  const position = form.textContent.length;
  form.textContent += token;
  void nextTick(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>(".template-textarea");
    textarea?.focus();
    textarea?.setSelectionRange(position + token.length, position + token.length);
  });
}

async function generateTextAlternative() {
  try {
    const result = await apiRequest<{ valid: boolean; issues: TemplateIssue[]; textContent: string }>("/api/templates/validate", {
      method: "POST",
      body: {
        ...(selectedId.value ? { templateId: selectedId.value } : {}),
        subject: form.subject,
        htmlContent: form.htmlContent,
        textContent: "",
      },
      organizationId: props.organizationId,
    });
    form.textContent = result.textContent;
    issues.value = result.issues;
    validationAlert.value = result.issues.length > 0;
    validationChecked.value = true;
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not generate the text alternative");
  }
}

async function uploadAttachments(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (!files.length) return;
  uploadingAttachments.value = true;
  try {
    if (!selectedId.value && !await saveTemplate()) return;
    for (const file of files) {
      const body = new FormData();
      body.append("file", file, file.name);
      await apiRequest<TemplateAttachment>(`/api/templates/${selectedId.value}/attachments`, {
        method: "POST",
        body,
        organizationId: props.organizationId,
      });
    }
    await loadTemplateAttachments();
    showNotice("success", "Attachment uploaded.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not upload attachment");
    await loadTemplateAttachments();
  } finally {
    uploadingAttachments.value = false;
    input.value = "";
  }
}

function insertInlineImage(attachment: TemplateAttachment) {
  if (!attachment.contentId) return;
  const alt = attachment.filename.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  editor.value?.focus();
  document.execCommand("insertHTML", false, `<img src="cid:${attachment.contentId}" alt="${alt}">`);
  onEditorInput();
}

async function removeAttachment(attachment: TemplateAttachment) {
  const inlineImage = attachment.contentId
    ? [...(editor.value?.querySelectorAll("img") ?? [])].find((image) => image.getAttribute("src") === `cid:${attachment.contentId}`)
    : undefined;
  if (inlineImage) {
    for (const image of [...(editor.value?.querySelectorAll("img") ?? [])]) {
      if (image.getAttribute("src") === `cid:${attachment.contentId}`) image.remove();
    }
    onEditorInput();
    if (!await saveTemplate()) return;
  }
  try {
    await apiRequest<void>(`/api/templates/${selectedId.value}/attachments/${attachment.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    await loadTemplateAttachments();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not remove attachment");
  }
}

function formatFileSize(size: number) {
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(size / 1024)} KB`;
}

async function validateTemplate() {
  const result = await apiRequest<{ valid: boolean; issues: TemplateIssue[]; textContent: string }>("/api/templates/validate", {
    method: "POST",
    body: {
      ...(selectedId.value ? { templateId: selectedId.value } : {}),
      subject: form.subject,
      htmlContent: form.htmlContent,
      textContent: form.textContent,
    },
    organizationId: props.organizationId,
  });
  if (!form.textContent.trim()) form.textContent = result.textContent;
  issues.value = result.issues;
  validationAlert.value = result.issues.length > 0;
  validationChecked.value = true;
  return result.valid;
}

async function saveTemplate(): Promise<boolean> {
  if (!form.name.trim()) {
    showNotice("error", "Give this template a name before saving.");
    return false;
  }
  saving.value = true;
  notice.value = null;
  try {
    await validateTemplate();
    const body = {
      name: form.name,
      subject: form.subject,
      htmlContent: form.htmlContent,
      textContent: form.textContent,
    };
    const saved = await apiRequest<EmailTemplate>(
      selectedId.value ? `/api/templates/${selectedId.value}` : "/api/templates",
      {
        method: selectedId.value ? "PATCH" : "POST",
        body,
        organizationId: props.organizationId,
      },
    );
    selectedId.value = saved.id;
    await loadData();
    await loadTemplateAttachments();
    showNotice("success", "Template saved.");
    return true;
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not save template");
    return false;
  } finally {
    saving.value = false;
  }
}

async function duplicateTemplate(template: EmailTemplate) {
  const baseName = `${template.name} copy`;
  let name = baseName;
  let suffix = 2;
  const existingNames = new Set(templates.value.map(({ name: value }) => value.toLocaleLowerCase()));
  while (existingNames.has(name.toLocaleLowerCase())) {
    name = `${baseName} ${suffix}`;
    suffix += 1;
  }
  try {
    const copy = await apiRequest<EmailTemplate>(`/api/templates/${template.id}/duplicate`, {
      method: "POST",
      body: { name },
      organizationId: props.organizationId,
    });
    await loadData();
    editTemplate(copy);
    showNotice("success", "Template duplicated.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not duplicate template");
  }
}

async function deleteTemplate(template: EmailTemplate) {
  if (!window.confirm(`Delete "${template.name}"? This cannot be undone.`)) return;
  try {
    await apiRequest<void>(`/api/templates/${template.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    if (selectedId.value === template.id) closeEditor();
    await loadData();
    showNotice("success", "Template deleted.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not delete template");
  }
}

async function sendTest() {
  if (!selectedId.value) {
    showNotice("error", "Save the template before sending a test.");
    return;
  }
  sendingTest.value = true;
  notice.value = null;
  try {
    if (!await saveTemplate()) return;
    if (issues.value.length > 0) {
      showNotice("error", "Fix the validation issues before sending a test.");
      return;
    }
    const result = await apiRequest<{ status: "SUCCEEDED" | "FAILED"; message: string }>(
      `/api/templates/${selectedId.value}/test-send`,
      {
        method: "POST",
        body: { recipient: testRecipient.value, smtpConfigurationId: smtpConfigurationId.value },
        organizationId: props.organizationId,
      },
    );
    showNotice(result.status === "SUCCEEDED" ? "success" : "error", result.message);
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not send test email");
  } finally {
    sendingTest.value = false;
  }
}

onMounted(loadData);
onBeforeUnmount(clearImagePreviewUrls);
watch(() => props.organizationId, () => {
  templates.value = [];
  smtpConfigurations.value = [];
  closeEditor();
  void loadData();
});
</script>

<template>
  <section class="templates-page">
    <header class="templates-heading">
      <div>
        <p class="smtp-eyebrow">CONTENT STUDIO</p>
        <h1>Email templates</h1>
        <p class="templates-subtitle">Create reusable, personalized emails and preview them before sending.</p>
      </div>
      <button class="smtp-primary" type="button" @click="startNew"><Plus :size="16" /> New template</button>
    </header>

    <AlertModal v-if="activeAlert" :message="activeAlert.text" :kind="activeAlert.kind" @dismiss="dismissAlert" />

    <div v-if="loading" class="templates-empty">Loading templates…</div>
    <div v-else-if="!editorOpen" class="template-library">
      <div v-if="templates.length === 0" class="templates-empty">
        <Mail :size="25" />
        <strong>No templates yet</strong>
        <span>Start with a blank email, then save it for your next campaign.</span>
        <button class="smtp-primary" type="button" @click="startNew"><Plus :size="15" /> Create a template</button>
      </div>
      <article v-for="template in templates" :key="template.id" class="template-card">
        <button class="template-card-main" type="button" @click="editTemplate(template)">
          <span class="template-card-icon"><Mail :size="17" /></span>
          <span class="template-card-copy">
            <strong>{{ template.name }}</strong>
            <small>{{ template.subject || "No subject" }}</small>
            <small>Updated {{ new Date(template.updatedAt).toLocaleDateString() }}</small>
          </span>
        </button>
        <div class="template-card-actions">
          <button type="button" aria-label="Duplicate template" title="Duplicate" @click="duplicateTemplate(template)"><Copy :size="15" /></button>
          <button type="button" aria-label="Delete template" title="Delete" @click="deleteTemplate(template)"><Trash2 :size="15" /></button>
        </div>
      </article>
    </div>

    <div v-else class="templates-workspace">
      <div class="template-editor-column">
        <div class="template-editor-top">
          <button class="template-back" type="button" @click="closeEditor"><ArrowLeft :size="15" /> Templates</button>
          <span v-if="selectedTemplate" class="template-saved-label"><Check :size="13" /> Saved template</span>
        </div>
        <label class="template-field">Template name
          <input v-model="form.name" maxlength="120" placeholder="Welcome email" />
        </label>
        <label class="template-field">Subject line
          <input v-model="form.subject" maxlength="200" placeholder="A warm welcome, {{first_name|friend}}" />
        </label>

        <div class="template-field">
          <div class="template-editor-label"><span>HTML email</span><span>Rich text</span></div>
          <div class="rich-toolbar" role="toolbar" aria-label="Email formatting">
            <button type="button" title="Bold" aria-label="Bold" @click="format('bold')"><Bold :size="15" /></button>
            <button type="button" title="Italic" aria-label="Italic" @click="format('italic')"><Italic :size="15" /></button>
            <button type="button" title="Underline" aria-label="Underline" @click="format('underline')"><Underline :size="15" /></button>
            <span class="toolbar-separator"></span>
            <button type="button" title="Bulleted list" aria-label="Bulleted list" @click="format('insertUnorderedList')"><List :size="15" /></button>
            <button type="button" title="Numbered list" aria-label="Numbered list" @click="format('insertOrderedList')"><ListOrdered :size="15" /></button>
            <button type="button" title="Add link" aria-label="Add link" @click="addLink"><Link :size="15" /></button>
            <span class="toolbar-separator"></span>
            <select aria-label="Insert personalization" @change="insertHtmlPlaceholder(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
              <option value="">Insert field</option>
              <option value="first_name|friend">First name</option>
              <option value="last_name">Last name</option>
              <option value="email">Email</option>
              <option value="company_name|your company">Company name</option>
              <option value="sender_name">Sender name</option>
              <option value="custom.company|your company">Company (custom)</option>
              <option value="unsubscribe_url">Unsubscribe link</option>
            </select>
          </div>
          <div
            ref="editor"
            class="rich-editor"
            contenteditable="true"
            role="textbox"
            aria-label="HTML email content"
            aria-multiline="true"
            @input="onEditorInput"
            @paste="onEditorPaste"
          ></div>
        </div>

        <section class="template-attachments">
          <div class="attachment-heading">
            <div><strong>Images and attachments</strong><small>Up to 5 files, 5 MB each and 10 MB total. PNG, JPEG, GIF, WebP, PDF, or TXT.</small></div>
            <label class="attachment-upload">
              {{ uploadingAttachments ? "Uploading…" : "Upload files" }}
              <input
                type="file"
                accept=".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt"
                multiple
                :disabled="uploadingAttachments"
                @change="uploadAttachments"
              />
            </label>
          </div>
          <ul v-if="attachments.length" class="attachment-list">
            <li v-for="attachment in attachments" :key="attachment.id">
              <span><strong>{{ attachment.filename }}</strong><small>{{ attachment.contentType }} · {{ formatFileSize(attachment.size) }}</small></span>
              <div>
                <button v-if="attachment.contentId" type="button" @click="insertInlineImage(attachment)">Insert image</button>
                <button type="button" aria-label="Remove attachment" @click="removeAttachment(attachment)"><Trash2 :size="13" /></button>
              </div>
            </li>
          </ul>
          <p v-else class="attachment-empty">Uploaded images can be inserted inline; other files are sent as attachments.</p>
        </section>

        <div class="template-field">
          <span class="plain-text-heading"><span>Plain-text email</span><button type="button" @click="generateTextAlternative">Generate from HTML</button></span>
          <textarea v-model="form.textContent" class="template-textarea" rows="7" placeholder="A plain-text version of your email"></textarea>
          <select class="placeholder-select" aria-label="Insert plain-text personalization" @change="insertTextPlaceholder(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
            <option value="">Append personalization field</option>
            <option value="first_name|friend">First name</option>
            <option value="last_name">Last name</option>
            <option value="email">Email</option>
            <option value="company_name|your company">Company name</option>
            <option value="sender_name">Sender name</option>
            <option value="custom.company|your company">Company (custom)</option>
            <option value="unsubscribe_url">Unsubscribe URL</option>
          </select>
        </div>

        <div v-if="validationChecked && issues.length === 0" class="template-valid"><Check :size="14" /> No validation issues</div>

        <div class="template-save-row">
          <button class="template-save-button" type="button" :disabled="saving" @click="saveTemplate">
            {{ saving ? "Saving…" : "Save template" }}
          </button>
          <button v-if="selectedId" class="template-duplicate-button" type="button" @click="selectedTemplate && duplicateTemplate(selectedTemplate)"><Copy :size="14" /> Duplicate</button>
        </div>

        <section class="template-test-panel">
          <h2><Send :size="15" /> Send a test email</h2>
          <div class="test-send-fields">
            <label>SMTP account
              <select v-model="smtpConfigurationId" :disabled="smtpConfigurations.length === 0">
                <option value="" disabled>Select an SMTP account</option>
                <option v-for="smtp in smtpConfigurations" :key="smtp.id" :value="smtp.id">
                  {{ smtp.name }}{{ smtp.isDefault ? " · Default" : "" }}
                </option>
              </select>
            </label>
            <label>Recipient
              <input v-model="testRecipient" type="email" placeholder="you@example.com" />
            </label>
          </div>
          <button class="template-send-button" type="button" :disabled="sendingTest || !selectedId || !smtpConfigurationId || !testRecipient" @click="sendTest">
            {{ sendingTest ? "Sending…" : "Send test" }}
          </button>
          <p v-if="smtpConfigurations.length === 0" class="template-help">Add an SMTP account before sending a test.</p>
        </section>
      </div>

      <aside class="template-preview-column">
        <div class="preview-heading">
          <div><strong>Preview</strong><small>Personalized sample</small></div>
          <div class="preview-toggle" aria-label="Preview device">
            <button type="button" :class="{ active: previewMode === 'desktop' }" aria-label="Desktop preview" @click="previewMode = 'desktop'"><Monitor :size="15" /></button>
            <button type="button" :class="{ active: previewMode === 'mobile' }" aria-label="Mobile preview" @click="previewMode = 'mobile'"><Smartphone :size="15" /></button>
          </div>
        </div>
        <div class="preview-email-meta"><span>Subject</span><strong>{{ personalize(form.subject, { first_name: "Alex", last_name: "Morgan", email: "alex@example.com", company_name: "Northstar", sender_name: "Mailer Hub" }) || "Your subject line" }}</strong></div>
        <div class="preview-device" :class="previewMode">
          <iframe
            :srcdoc="previewDocument"
            :class="{ 'mobile-frame': previewMode === 'mobile' }"
            title="Email preview"
            sandbox=""
            referrerpolicy="no-referrer"
          ></iframe>
        </div>
        <p class="preview-note">The preview uses sample contact values. Links are disabled for safety.</p>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.templates-page { padding-bottom: 35px; }
.templates-heading { display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-bottom: 24px; }
.templates-heading h1 { margin-bottom: 6px; }
.templates-subtitle { margin: 0; color: var(--muted); font-size: 11px; }
.template-library { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.template-card { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; padding: 16px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.template-card-main { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 0; border: 0; background: transparent; text-align: left; cursor: pointer; }
.template-card-icon { display: grid; place-items: center; flex: 0 0 36px; width: 36px; height: 36px; border-radius: 9px; background: var(--purple-pale); color: var(--purple); }
.template-card-copy { display: grid; gap: 4px; min-width: 0; }
.template-card-copy strong { overflow: hidden; color: var(--ink); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.template-card-copy small { overflow: hidden; color: var(--muted); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.template-card-actions { display: flex; gap: 4px; }
.template-card-actions button,.rich-toolbar button,.preview-toggle button { display: grid; place-items: center; width: 29px; height: 29px; padding: 0; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
.template-card-actions button:hover,.rich-toolbar button:hover,.preview-toggle button:hover { border-color: var(--line); color: var(--purple); }
.templates-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; min-height: 210px; padding: 25px; border: 1px dashed var(--line); border-radius: 10px; color: var(--muted); text-align: center; font-size: 11px; }
.templates-empty strong { color: var(--ink); font-size: 13px; }
.templates-empty .smtp-primary { margin-top: 6px; }
.templates-workspace { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(280px, .85fr); align-items: start; gap: 16px; }
.template-editor-column,.template-preview-column { min-width: 0; padding: 17px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.template-editor-top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
.template-back { display: inline-flex; align-items: center; gap: 6px; padding: 4px 0; border: 0; background: transparent; color: var(--purple); font-size: 10px; font-weight: 600; cursor: pointer; }
.template-saved-label,.template-valid { display: inline-flex; align-items: center; gap: 5px; color: #35986e; font-size: 10px; }
.template-field { display: grid; gap: 6px; margin-bottom: 14px; color: var(--ink); font-size: 10px; font-weight: 600; }
.template-field input,.template-field textarea,.test-send-fields input,.test-send-fields select { width: 100%; padding: 9px 10px; border: 1px solid var(--line); border-radius: 6px; outline: none; background: var(--surface); color: var(--ink); font: 11px "DM Sans", sans-serif; }
.template-field input:focus,.template-field textarea:focus,.test-send-fields input:focus,.test-send-fields select:focus { border-color: var(--purple); box-shadow: 0 0 0 2px color-mix(in srgb, var(--purple) 15%, transparent); }
.template-editor-label { display: flex; justify-content: space-between; color: var(--ink); font-size: 10px; font-weight: 600; }
.template-editor-label span:last-child { color: var(--muted); font-size: 9px; font-weight: 400; }
.rich-toolbar { display: flex; align-items: center; gap: 2px; padding: 4px; border: 1px solid var(--line); border-bottom: 0; border-radius: 6px 6px 0 0; background: var(--soft); }
.rich-toolbar button { width: 27px; height: 27px; }
.rich-toolbar select,.placeholder-select { max-width: 160px; padding: 5px 7px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--muted); font: 10px "DM Sans", sans-serif; }
.toolbar-separator { height: 17px; margin: 0 3px; border-left: 1px solid var(--line); }
.rich-editor { min-height: 195px; max-height: 420px; overflow: auto; padding: 11px; border: 1px solid var(--line); border-radius: 0 0 6px 6px; outline: none; color: var(--ink); font-size: 11px; font-weight: 400; line-height: 1.6; }
.rich-editor:focus { border-color: var(--purple); }
.rich-editor :deep(p) { margin: 0 0 10px; }
.template-field textarea { resize: vertical; font: 11px/1.5 "DM Sans", sans-serif; }
.placeholder-select { max-width: none; width: max-content; }
.template-attachments { display: grid; gap: 9px; margin: 0 0 14px; padding: 11px; border: 1px solid var(--line); border-radius: 7px; }
.attachment-heading,.plain-text-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.attachment-heading > div { display: grid; gap: 4px; }
.attachment-heading strong,.attachment-list strong { color: var(--ink); font-size: 10px; }
.attachment-heading small,.attachment-list small,.attachment-empty { color: var(--muted); font-size: 9px; line-height: 1.5; }
.attachment-upload { position: relative; display: inline-flex; align-items: center; min-height: 29px; padding: 0 9px; overflow: hidden; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--purple); font-size: 9px; font-weight: 600; cursor: pointer; }
.attachment-upload input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.attachment-upload:has(input:disabled) { opacity: .6; cursor: wait; }
.attachment-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.attachment-list li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px; border-radius: 5px; background: var(--soft); }
.attachment-list li > span { display: grid; min-width: 0; gap: 3px; }
.attachment-list li > span strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.attachment-list li > div { display: flex; flex: 0 0 auto; gap: 5px; }
.attachment-list button,.plain-text-heading button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 25px; padding: 0 7px; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); color: var(--purple); font: inherit; font-size: 9px; cursor: pointer; }
.attachment-empty { margin: 0; }
.plain-text-heading { margin-bottom: 0; color: var(--ink); font-size: 10px; }
.template-save-row { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; }
.template-save-button,.template-send-button { display: inline-flex; align-items: center; justify-content: center; min-height: 34px; padding: 0 13px; border: 0; border-radius: 6px; background: var(--purple); color: #fff; font-size: 10px; font-weight: 600; cursor: pointer; }
.template-save-button:disabled,.template-send-button:disabled { opacity: .55; cursor: not-allowed; }
.template-duplicate-button { display: inline-flex; align-items: center; gap: 5px; min-height: 34px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font-size: 10px; cursor: pointer; }
.template-test-panel { padding-top: 14px; border-top: 1px solid var(--line); }
.template-test-panel h2 { display: flex; align-items: center; gap: 7px; margin-bottom: 10px; color: var(--ink); font-size: 11px; }
.test-send-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.test-send-fields label { display: grid; gap: 5px; color: var(--muted); font-size: 9px; }
.template-send-button { margin-top: 10px; }
.template-help { margin: 8px 0 0; color: var(--muted); font-size: 9px; }
.preview-heading { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
.preview-heading > div:first-child { display: grid; gap: 3px; }
.preview-heading strong { color: var(--ink); font-size: 12px; }
.preview-heading small,.preview-note { color: var(--muted); font-size: 9px; }
.preview-toggle { display: flex; gap: 3px; padding: 3px; border: 1px solid var(--line); border-radius: 7px; }
.preview-toggle button { width: 27px; height: 25px; }
.preview-toggle button.active { background: var(--purple-pale); color: var(--purple); }
.preview-email-meta { display: grid; gap: 5px; margin-bottom: 12px; padding: 10px; border: 1px solid var(--line); border-radius: 6px; }
.preview-email-meta span { color: var(--muted); font-size: 8px; text-transform: uppercase; }
.preview-email-meta strong { overflow-wrap: anywhere; color: var(--ink); font-size: 10px; font-weight: 500; }
.preview-device { display: flex; justify-content: center; min-height: 380px; padding: 12px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; background: #f0f0f3; }
.preview-device iframe { display: block; width: 100%; min-height: 355px; border: 0; border-radius: 3px; background: white; }
.preview-device iframe.mobile-frame { width: 320px; max-width: 100%; min-height: 500px; border: 5px solid #2d2d36; border-radius: 18px; }
.preview-note { margin: 9px 0 0; line-height: 1.5; }
@media (max-width: 1050px) {
  .templates-workspace { grid-template-columns: minmax(0, 1fr); }
  .template-preview-column { order: -1; }
  .preview-device { min-height: 280px; }
}
@media (max-width: 700px) {
  .templates-heading { align-items: flex-start; }
  .template-library { grid-template-columns: 1fr; }
  .test-send-fields { grid-template-columns: 1fr; }
}
</style>
