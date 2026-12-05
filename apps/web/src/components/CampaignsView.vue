<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ArrowLeft, ArrowRight, CalendarClock, CircleCheck, Clock3, Mail, Pause, Play, Plus, Send, Trash2, Users, X } from "@lucide/vue";
import { apiRequest } from "../api";
import AlertModal from "./AlertModal.vue";

type CampaignStatus =
  | "DRAFT"
  | "PENDING_VERIFICATION"
  | "READY"
  | "SCHEDULED"
  | "QUEUED"
  | "SENDING"
  | "PAUSED"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED";

interface CampaignSegment {
  search?: string;
  verificationStatus?: string;
  customFieldKey?: string;
  customFieldValue?: string;
}

interface ContactList {
  id: string;
  name: string;
  memberCount: number;
}

interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  htmlContent: string;
  textContent: string;
}

interface SmtpConfiguration {
  id: string;
  name: string;
  fromEmail: string;
  fromName: string | null;
  isEnabled: boolean;
  isDefault: boolean;
  senderDomainVerifiedAt: string | null;
  messagesPerSecond: number;
}

interface Campaign {
  id: string;
  emailTemplateId: string | null;
  name: string;
  description: string | null;
  segmentFilter: CampaignSegment | null;
  status: CampaignStatus;
  subject: string;
  senderName: string | null;
  replyTo: string | null;
  trackOpens: boolean;
  trackClicks: boolean;
  totalCount: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  excludedInvalidCount: number;
  excludedSuppressedCount: number;
  excludedUnverifiedCount: number;
  excludedConsentCount: number;
  failureMessage: string | null;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  audienceLists: Array<{ listId: string; listName: string }>;
}

interface CampaignDetail extends Campaign {
  smtpConfigurationId: string | null;
  htmlContent: string;
  textContent: string;
  recipients: Array<{
    id: string;
    email: string;
    status: string;
    deliveryStatus: string;
    deliveryAttempts: number;
    openCount: number;
    clickCount: number;
    failureMessage: string | null;
    sentAt: string | null;
    smtpAttempts: Array<{
      attemptNumber: number;
      status: string;
      responseCode: number | null;
      errorCategory: string | null;
      responseText: string | null;
      startedAt: string;
    }>;
  }>;
  recipientCounts: Record<string, number>;
  deliveryCounts: Record<string, number>;
}

interface RecipientEvent {
  id: string;
  eventType: string;
  occurredAt: string;
  url: string | null;
}

interface AudiencePreview {
  status: CampaignStatus;
  activeVerificationJobs: number;
  verificationDispatchComplete: boolean;
  total: number;
  eligible: number;
  valid: number;
  invalid: number;
  risky: number;
  disposable: number;
  catchAll: number;
  suppressed: number;
  unverified: number;
  noConsent: number;
}

const props = defineProps<{ organizationId: string }>();
const campaigns = ref<Campaign[]>([]);
const contactLists = ref<ContactList[]>([]);
const templates = ref<EmailTemplate[]>([]);
const smtpConfigurations = ref<SmtpConfiguration[]>([]);
const selectedCampaign = ref<CampaignDetail | null>(null);
const recipientEventHistory = ref<Record<string, RecipientEvent[]>>({});
const recipientEventPages = ref<Record<string, number>>({});
const recipientEventTotals = ref<Record<string, number>>({});
const recipientEventsLoading = ref<Record<string, boolean>>({});
const recipientEventsError = ref<Record<string, string>>({});
const audiencePreview = ref<AudiencePreview | null>(null);
const previewContent = ref<Pick<EmailTemplate, "subject" | "htmlContent" | "textContent"> | null>(null);
const campaignId = ref("");
const editorOpen = ref(false);
const loading = ref(false);
const saving = ref(false);
const verifying = ref(false);
const testing = ref(false);
const previewMode = ref<"desktop" | "mobile">("desktop");
const activityScheduledAt = ref(localDateTimeInOneHour());
const step = ref(0);
const notice = ref<{ kind: "success" | "error"; text: string } | null>(null);
const savedDraftSnapshot = ref("");
const form = reactive({
  name: "",
  description: "",
  audienceType: "lists" as "lists" | "segment",
  listIds: [] as string[],
  segmentSearch: "",
  segmentVerificationStatus: "",
  customFieldKey: "",
  customFieldValue: "",
  emailTemplateId: "",
  smtpConfigurationId: "",
  senderName: "",
  replyTo: "",
  trackOpens: false,
  trackClicks: false,
  scheduledAt: localDateTimeInOneHour(),
  sendMode: "schedule" as "schedule" | "now",
  testRecipient: "",
  confirmLawfulAcquisition: false,
});
let pollTimer: ReturnType<typeof setInterval> | undefined;
let reviewPollTimer: ReturnType<typeof setInterval> | undefined;

const wizardSteps = ["Recipients", "Template", "Delivery", "Review & send"];
const selectedTemplate = computed(() => templates.value.find(({ id }) => id === form.emailTemplateId));
const selectedSmtp = computed(() => smtpConfigurations.value.find(({ id }) => id === form.smtpConfigurationId));
const selectedLists = computed(() => contactLists.value.filter(({ id }) => form.listIds.includes(id)));
const selectedAudienceLabel = computed(() => form.audienceType === "lists"
  ? selectedLists.value.map(({ name }) => name).join(", ") || "No list selected"
  : [
      form.segmentSearch ? `Search: ${form.segmentSearch}` : "",
      form.segmentVerificationStatus ? `Status: ${form.segmentVerificationStatus.toLowerCase()}` : "",
      form.customFieldKey ? `${form.customFieldKey} = ${form.customFieldValue}` : "",
    ].filter(Boolean).join(" · ") || "No segment filters");
const previewSampleValues: Record<string, string> = {
  first_name: "Alex",
  last_name: "Example",
  email: "alex@example.com",
  company_name: "Example Company",
  sender_name: form.senderName || selectedSmtp.value?.fromName || "Mailer Hub",
  unsubscribe_url: "https://example.invalid/unsubscribe",
};
function renderPreviewContent(content: string, escapeHtml = false) {
  return content.replace(
    /{{\s*([a-zA-Z][a-zA-Z0-9_.]*)(?:\|([^{}]*))?\s*}}/g,
    (_match, name: string, fallback: string | undefined) => {
      const value = previewSampleValues[name] ?? (name.startsWith("custom.") ? "Example value" : fallback?.trim() ?? "");
      if (!escapeHtml) return value;
      return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
    },
  );
}
const campaignPreviewHtml = computed(() => {
  const content = previewContent.value?.htmlContent ?? selectedTemplate.value?.htmlContent ?? "";
  return renderPreviewContent(content, true);
});
const campaignPreviewSubject = computed(() => renderPreviewContent(
  previewContent.value?.subject ?? selectedTemplate.value?.subject ?? "",
));
const consideredCount = computed(() => selectedCampaign.value
  ? selectedCampaign.value.totalCount
    + selectedCampaign.value.excludedInvalidCount
    + selectedCampaign.value.excludedSuppressedCount
    + selectedCampaign.value.excludedUnverifiedCount
    + selectedCampaign.value.excludedConsentCount
  : 0);
const completedCount = computed(() => selectedCampaign.value
  ? selectedCampaign.value.sentCount + selectedCampaign.value.failedCount + selectedCampaign.value.skippedCount
  : 0);
const progressPercent = computed(() => {
  if (!selectedCampaign.value) return 0;
  if (selectedCampaign.value.status === "COMPLETED") return 100;
  return consideredCount.value > 0 ? Math.min(100, Math.floor(completedCount.value / consideredCount.value * 100)) : 0;
});

function localDateTimeInOneHour() {
  const date = new Date(Date.now() + 60 * 60_000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function showNotice(kind: "success" | "error", text: string) {
  notice.value = { kind, text };
}

async function loadCampaigns() {
  if (!props.organizationId) return;
  const result = await apiRequest<{ items: Campaign[] }>("/api/campaigns?pageSize=100", {
    organizationId: props.organizationId,
  });
  campaigns.value = result.items;
}

async function loadData() {
  if (!props.organizationId) return;
  loading.value = true;
  try {
    const [lists, loadedTemplates, smtp] = await Promise.all([
      apiRequest<ContactList[]>("/api/contact-lists", { organizationId: props.organizationId }),
      apiRequest<EmailTemplate[]>("/api/templates", { organizationId: props.organizationId }),
      apiRequest<SmtpConfiguration[]>("/api/smtp-configurations", { organizationId: props.organizationId }),
    ]);
    contactLists.value = lists;
    templates.value = loadedTemplates;
    smtpConfigurations.value = smtp;
    await loadCampaigns();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load campaign setup");
  } finally {
    loading.value = false;
  }
}

function resetForm() {
  campaignId.value = "";
  step.value = 0;
  savedDraftSnapshot.value = "";
  audiencePreview.value = null;
  previewContent.value = null;
  Object.assign(form, {
    name: "",
    description: "",
    audienceType: "lists",
    listIds: [],
    segmentSearch: "",
    segmentVerificationStatus: "",
    customFieldKey: "",
    customFieldValue: "",
    emailTemplateId: "",
    smtpConfigurationId: smtpConfigurations.value.find(({ isEnabled, isDefault }) => isEnabled && isDefault)?.id
      ?? smtpConfigurations.value.find(({ isEnabled }) => isEnabled)?.id
      ?? "",
    senderName: "",
    replyTo: "",
    trackOpens: false,
    trackClicks: false,
    scheduledAt: localDateTimeInOneHour(),
    sendMode: "schedule",
    testRecipient: "",
    confirmLawfulAcquisition: false,
  });
}

function startNew() {
  selectedCampaign.value = null;
  resetForm();
  editorOpen.value = true;
  notice.value = null;
}

function editCampaign(campaign: CampaignDetail) {
  campaignId.value = campaign.id;
  selectedCampaign.value = null;
  step.value = 0;
  editorOpen.value = true;
  Object.assign(form, {
    name: campaign.name,
    description: campaign.description ?? "",
    audienceType: campaign.segmentFilter ? "segment" : "lists",
    listIds: campaign.audienceLists.map(({ listId }) => listId),
    segmentSearch: campaign.segmentFilter?.search ?? "",
    segmentVerificationStatus: campaign.segmentFilter?.verificationStatus ?? "",
    customFieldKey: campaign.segmentFilter?.customFieldKey ?? "",
    customFieldValue: campaign.segmentFilter?.customFieldValue ?? "",
    emailTemplateId: campaign.emailTemplateId ?? "",
    smtpConfigurationId: campaign.smtpConfigurationId ?? "",
    senderName: campaign.senderName ?? "",
    replyTo: campaign.replyTo ?? "",
    trackOpens: campaign.trackOpens,
    trackClicks: campaign.trackClicks,
    scheduledAt: localDateTimeInOneHour(),
    sendMode: "schedule",
    testRecipient: "",
    confirmLawfulAcquisition: false,
  });
  audiencePreview.value = null;
  previewContent.value = null;
  savedDraftSnapshot.value = JSON.stringify(draftBody());
}

function closeEditor() {
  editorOpen.value = false;
  campaignId.value = "";
  if (reviewPollTimer) clearInterval(reviewPollTimer);
}

function leaveActivity() {
  if (pollTimer) clearInterval(pollTimer);
  campaignId.value = "";
  selectedCampaign.value = null;
}

function stepError() {
  if (step.value === 0) {
    if (!form.name.trim()) return "Name this campaign.";
    if (form.audienceType === "lists" && form.listIds.length === 0) return "Choose at least one recipient list.";
    if (form.audienceType === "segment") {
      if (!form.segmentSearch.trim() && !form.segmentVerificationStatus && !form.customFieldKey.trim()) {
        return "Add at least one segment filter.";
      }
      if (Boolean(form.customFieldKey.trim()) !== Boolean(form.customFieldValue.trim())) {
        return "Provide both a custom field name and value.";
      }
    }
  }
  if (step.value === 1 && !form.emailTemplateId) return "Choose a validated email template.";
  if (step.value === 2 && (!selectedSmtp.value || !selectedSmtp.value.isEnabled)) return "Choose an enabled SMTP account.";
  if (step.value === 3 && audiencePreview.value?.status !== "READY") {
    return "Run recipient verification and review the audience before submitting.";
  }
  if (step.value === 3 && !form.confirmLawfulAcquisition) {
    return "Confirm that the contacts were lawfully acquired and have documented marketing consent.";
  }
  if (step.value === 3 && form.sendMode === "schedule" && (!form.scheduledAt || new Date(form.scheduledAt).getTime() <= Date.now())) {
    return "Choose a future date and time.";
  }
  return "";
}

async function nextStep() {
  const error = stepError();
  if (error) {
    showNotice("error", error);
    return;
  }
  if (step.value === 2) {
    if (!await saveDraft()) return;
    if (!await refreshReview()) return;
  }
  notice.value = null;
  step.value = Math.min(wizardSteps.length - 1, step.value + 1);
}

function previousStep() {
  notice.value = null;
  step.value = Math.max(0, step.value - 1);
}

function draftBody() {
  const segment: CampaignSegment = {
    ...(form.segmentSearch.trim() ? { search: form.segmentSearch.trim() } : {}),
    ...(form.segmentVerificationStatus ? { verificationStatus: form.segmentVerificationStatus } : {}),
    ...(form.customFieldKey.trim()
      ? { customFieldKey: form.customFieldKey.trim(), customFieldValue: form.customFieldValue }
      : {}),
  };
  return {
    name: form.name,
    description: form.description.trim() || null,
    ...(form.audienceType === "lists" ? { listIds: form.listIds } : { segment }),
    emailTemplateId: form.emailTemplateId,
    smtpConfigurationId: form.smtpConfigurationId,
    senderName: form.senderName.trim() || null,
    replyTo: form.replyTo.trim() || null,
    trackOpens: form.trackOpens,
    trackClicks: form.trackClicks,
  };
}

async function saveDraft(): Promise<boolean> {
  const originalStep = step.value;
  if (step.value < 2) {
    showNotice("error", "Complete recipients, template, and delivery setup before saving.");
    return false;
  }
  if (step.value === 2 && (!selectedSmtp.value || !selectedSmtp.value.isEnabled)) {
    showNotice("error", "Choose an enabled SMTP account before saving.");
    return false;
  }
  const body = draftBody();
  if (campaignId.value && savedDraftSnapshot.value === JSON.stringify(body)) return true;
  saving.value = true;
  notice.value = null;
  try {
    const saved = await apiRequest<Campaign>(
      campaignId.value ? `/api/campaigns/${campaignId.value}` : "/api/campaigns",
      {
        method: campaignId.value ? "PATCH" : "POST",
        body,
        organizationId: props.organizationId,
      },
    );
    campaignId.value = saved.id;
    savedDraftSnapshot.value = JSON.stringify(body);
    await loadCampaigns();
    showNotice("success", "Campaign draft saved.");
    return true;
  } catch (error) {
    step.value = originalStep;
    showNotice("error", error instanceof Error ? error.message : "Could not save campaign");
    return false;
  } finally {
    saving.value = false;
  }
}

async function refreshReview(): Promise<boolean> {
  if (!campaignId.value) return false;
  try {
    const [review, detail] = await Promise.all([
      apiRequest<AudiencePreview>(`/api/campaigns/${campaignId.value}/audience-preview`, {
        organizationId: props.organizationId,
      }),
      apiRequest<CampaignDetail>(`/api/campaigns/${campaignId.value}`, {
        organizationId: props.organizationId,
      }),
    ]);
    audiencePreview.value = review;
    previewContent.value = detail;
    if (editorOpen.value
      && (
      review.status === "PENDING_VERIFICATION"
        && (review.activeVerificationJobs > 0 || !review.verificationDispatchComplete)
      )
    ) {
      if (!reviewPollTimer) reviewPollTimer = setInterval(() => void refreshReview(), 3_000);
    } else if (reviewPollTimer) {
      clearInterval(reviewPollTimer);
      reviewPollTimer = undefined;
    }
    return true;
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load recipient review");
    return false;
  }
}

async function verifyRecipients() {
  if (!campaignId.value && !await saveDraft()) return;
  if (audiencePreview.value?.status === "READY" && !window.confirm("Run verification again for any results that are no longer fresh?")) return;
  verifying.value = true;
  notice.value = null;
  try {
    const result = await apiRequest<{ status: CampaignStatus; queuedJobs: number }>(
      `/api/campaigns/${campaignId.value}/verify`,
      { method: "POST", body: {}, organizationId: props.organizationId },
    );
    if (!await refreshReview()) return;
    if (!editorOpen.value) await refreshActivity();
    showNotice("success", result.queuedJobs
      ? `Recipient verification queued in ${result.queuedJobs} job${result.queuedJobs === 1 ? "" : "s"}.`
      : "Recipient checks are up to date.");
  } catch (error) {
    await refreshReview();
    if (!editorOpen.value) await refreshActivity();
    showNotice("error", error instanceof Error ? error.message : "Could not run recipient verification");
  } finally {
    verifying.value = false;
  }
}

async function sendCampaignTest() {
  if (!form.testRecipient.trim()) {
    showNotice("error", "Enter an email address for the campaign test.");
    return;
  }
  if (!campaignId.value && !await saveDraft()) return;
  testing.value = true;
  notice.value = null;
  try {
    const result = await apiRequest<{ message: string }>(
      `/api/campaigns/${campaignId.value}/test-send`,
      {
        method: "POST",
        body: { recipient: form.testRecipient.trim() },
        organizationId: props.organizationId,
      },
    );
    showNotice("success", result.message);
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not send campaign test");
  } finally {
    testing.value = false;
  }
}

async function scheduleCampaign() {
  const error = stepError();
  if (error) {
    showNotice("error", error);
    return;
  }
  try {
    if (!campaignId.value) {
      showNotice("error", "Save the campaign draft before submitting it.");
      return;
    }
    saving.value = true;
    const result = await apiRequest<Campaign>(
      `/api/campaigns/${campaignId.value}/${form.sendMode === "now" ? "submit" : "schedule"}`,
      {
        method: "POST",
        body: {
          confirmLawfulAcquisition: true,
          ...(form.sendMode === "schedule" ? { scheduledAt: new Date(form.scheduledAt).toISOString() } : {}),
        },
        organizationId: props.organizationId,
      },
    );
    await loadCampaigns();
    editorOpen.value = false;
    if (await openCampaign(result.id)) {
      showNotice("success", form.sendMode === "now" ? "Campaign queued for execution." : "Campaign scheduled.");
    }
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not submit campaign");
  } finally {
    saving.value = false;
  }
}

async function openCampaign(id: string): Promise<boolean> {
  campaignId.value = id;
  editorOpen.value = false;
  recipientEventHistory.value = {};
  recipientEventPages.value = {};
  recipientEventTotals.value = {};
  recipientEventsLoading.value = {};
  recipientEventsError.value = {};
  activityScheduledAt.value = localDateTimeInOneHour();
  if (reviewPollTimer) clearInterval(reviewPollTimer);
  try {
    selectedCampaign.value = await apiRequest<CampaignDetail>(`/api/campaigns/${id}`, {
      organizationId: props.organizationId,
    });
    if (selectedCampaign.value.status === "PENDING_VERIFICATION" || selectedCampaign.value.status === "READY") {
      audiencePreview.value = await apiRequest<AudiencePreview>(`/api/campaigns/${id}/audience-preview`, {
        organizationId: props.organizationId,
      });
    } else {
      audiencePreview.value = null;
    }
    notice.value = null;
    syncPoll();
    return true;
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load campaign activity");
    return false;
  }
}

async function loadRecipientEvents(event: Event, recipientId: string) {
  if (!(event.currentTarget instanceof HTMLDetailsElement)
    || !event.currentTarget.open
    || recipientEventHistory.value[recipientId]
    || recipientEventsLoading.value[recipientId]) return;
  await fetchRecipientEvents(recipientId, 1);
}

async function loadMoreRecipientEvents(recipientId: string) {
  if (recipientEventsLoading.value[recipientId]
    || (recipientEventHistory.value[recipientId]?.length ?? 0) >= (recipientEventTotals.value[recipientId] ?? 0)) return;
  await fetchRecipientEvents(recipientId, (recipientEventPages.value[recipientId] ?? 1) + 1);
}

async function fetchRecipientEvents(recipientId: string, page: number) {
  const requestedCampaignId = campaignId.value;
  recipientEventsLoading.value[recipientId] = true;
  recipientEventsError.value[recipientId] = "";
  try {
    const result = await apiRequest<{ items: RecipientEvent[]; total: number; page: number }>(
      `/api/campaigns/${requestedCampaignId}/recipients/${recipientId}/events?page=${page}&pageSize=50`,
      { organizationId: props.organizationId },
    );
    if (requestedCampaignId !== campaignId.value) return;
    recipientEventHistory.value[recipientId] = page === 1
      ? result.items
      : [...(recipientEventHistory.value[recipientId] ?? []), ...result.items];
    recipientEventPages.value[recipientId] = result.page;
    recipientEventTotals.value[recipientId] = result.total;
  } catch (error) {
    if (requestedCampaignId === campaignId.value) {
      recipientEventsError.value[recipientId] = error instanceof Error
        ? error.message
        : "Could not load recipient history";
    }
  } finally {
    if (requestedCampaignId === campaignId.value) recipientEventsLoading.value[recipientId] = false;
  }
}

async function dispatchReadyCampaign(mode: "now" | "schedule") {
  if (!selectedCampaign.value || selectedCampaign.value.status !== "READY") return;
  if (!window.confirm("Confirm that this campaign uses lawfully acquired contacts with documented marketing consent.")) return;
  if (mode === "schedule" && (!activityScheduledAt.value || new Date(activityScheduledAt.value).getTime() <= Date.now())) {
    showNotice("error", "Choose a future date and time.");
    return;
  }
  try {
    const result = await apiRequest<Campaign>(
      `/api/campaigns/${selectedCampaign.value.id}/${mode === "now" ? "submit" : "schedule"}`,
      {
        method: "POST",
        ...(mode === "schedule"
          ? { body: { scheduledAt: new Date(activityScheduledAt.value).toISOString(), confirmLawfulAcquisition: true } }
          : { body: { confirmLawfulAcquisition: true } }),
        organizationId: props.organizationId,
      },
    );
    if (!await openCampaign(result.id)) return;
    await loadCampaigns();
    showNotice("success", mode === "now" ? "Campaign queued for execution." : "Campaign scheduled.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not submit campaign");
  }
}

async function campaignAction(action: "pause" | "resume" | "cancel") {
  if (!selectedCampaign.value) return;
  const prompts = {
    pause: "Pause this campaign after the current in-flight message?",
    resume: "",
    cancel: "Cancel this campaign? Messages already sent cannot be recalled.",
  };
  if (prompts[action] && !window.confirm(prompts[action])) return;
  try {
    await apiRequest(`/api/campaigns/${selectedCampaign.value.id}/${action}`, {
      method: "POST",
      organizationId: props.organizationId,
    });
    await refreshActivity();
    syncPoll();
    await loadCampaigns();
    showNotice("success", action === "pause" ? "Campaign paused." : action === "resume" ? "Campaign resumed." : "Campaign cancelled.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : `Could not ${action} campaign`);
  }
}

async function refreshActivity() {
  if (!campaignId.value || editorOpen.value) return;
  try {
    selectedCampaign.value = await apiRequest<CampaignDetail>(`/api/campaigns/${campaignId.value}`, {
      organizationId: props.organizationId,
    });
    if (selectedCampaign.value.status === "PENDING_VERIFICATION" || selectedCampaign.value.status === "READY") {
      audiencePreview.value = await apiRequest<AudiencePreview>(
        `/api/campaigns/${campaignId.value}/audience-preview`,
        { organizationId: props.organizationId },
      );
    } else {
      audiencePreview.value = null;
    }
    syncPoll();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not refresh campaign activity");
  }
}

async function deleteDraft(campaign: Campaign) {
  if (!window.confirm(`Delete draft "${campaign.name}"?`)) return;
  try {
    await apiRequest<void>(`/api/campaigns/${campaign.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    await loadCampaigns();
    if (campaignId.value === campaign.id) {
      campaignId.value = "";
      selectedCampaign.value = null;
    }
    showNotice("success", "Campaign draft deleted.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not delete draft");
  }
}

function syncPoll() {
  if (pollTimer) clearInterval(pollTimer);
  const status = selectedCampaign.value?.status;
  if (
    status === "PENDING_VERIFICATION"
    || status === "SCHEDULED"
    || status === "QUEUED"
    || status === "SENDING"
  ) {
    pollTimer = setInterval(() => {
      void refreshActivity();
      void loadCampaigns();
    }, 3_000);
  }
}

function statusLabel(status: CampaignStatus) {
  return ({
    DRAFT: "Draft",
    PENDING_VERIFICATION: "Pending verification",
    READY: "Ready",
    SCHEDULED: "Scheduled",
    QUEUED: "Queued",
    SENDING: "Sending",
    PAUSED: "Paused",
    COMPLETED: "Completed",
    CANCELLED: "Cancelled",
    FAILED: "Failed",
  })[status];
}

function displayRecipientStatus(status: string) {
  return status.toLowerCase().replaceAll("_", " ");
}

onMounted(loadData);
watch(() => props.organizationId, () => {
  campaigns.value = [];
  contactLists.value = [];
  templates.value = [];
  smtpConfigurations.value = [];
  selectedCampaign.value = null;
  closeEditor();
  if (pollTimer) clearInterval(pollTimer);
  if (reviewPollTimer) clearInterval(reviewPollTimer);
  void loadData();
});
onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
  if (reviewPollTimer) clearInterval(reviewPollTimer);
});
</script>

<template>
  <section class="campaigns-page">
    <header class="campaigns-heading">
      <div>
        <p class="smtp-eyebrow">CAMPAIGN STUDIO</p>
        <h1>Campaigns</h1>
        <p class="campaigns-subtitle">Create, schedule, and monitor email campaigns.</p>
      </div>
      <button class="campaign-primary" type="button" @click="startNew"><Plus :size="16" /> New campaign</button>
    </header>

    <AlertModal v-if="notice" :message="notice.text" :kind="notice.kind" @dismiss="notice = null" />

    <div v-if="loading && campaigns.length === 0" class="campaign-empty">Loading campaigns…</div>

    <template v-else-if="editorOpen">
      <div class="campaign-wizard">
        <header class="wizard-header">
          <div class="wizard-heading"><button class="wizard-back" type="button" @click="closeEditor"><ArrowLeft :size="15" /> Campaigns</button><h2>{{ campaignId ? "Edit campaign draft" : "Create a campaign" }}</h2></div>
          <nav class="wizard-steps" aria-label="Campaign setup steps">
            <button v-for="(label, index) in wizardSteps" :key="label" type="button" :class="{ active: step === index, complete: step > index }" :disabled="index > step" @click="step = index">
              <span>{{ index + 1 }}</span>{{ label }}
            </button>
          </nav>
        </header>

        <div class="wizard-body">
          <section v-if="step === 0" class="wizard-panel">
            <div class="wizard-panel-title"><Users :size="18" /><div><h3>Who should receive this campaign?</h3><p>Choose saved mailing lists or define a one-off segment using the same contact filters available in Contacts.</p></div></div>
            <label class="campaign-field">Campaign name
              <input v-model="form.name" maxlength="120" placeholder="Spring product update" />
            </label>
            <label class="campaign-field">Description <span class="campaign-label">optional · 500 characters</span>
              <textarea v-model="form.description" maxlength="500" rows="2" placeholder="What is this campaign about?" />
            </label>
            <div class="campaign-field">
              <span class="campaign-label">Audience type</span>
              <div class="campaign-audience-tabs">
                <button type="button" :class="{ active: form.audienceType === 'lists' }" @click="form.audienceType = 'lists'">Mailing lists</button>
                <button type="button" :class="{ active: form.audienceType === 'segment' }" @click="form.audienceType = 'segment'">Contact segment</button>
              </div>
            </div>
            <div v-if="form.audienceType === 'lists'" class="campaign-field">
              <span class="campaign-label">Recipient lists</span>
              <div v-if="contactLists.length === 0" class="campaign-empty small">Create and populate a mailing list in Contacts before starting a campaign.</div>
              <label v-for="list in contactLists" :key="list.id" class="list-option">
                <input v-model="form.listIds" type="checkbox" :value="list.id" />
                <span class="list-option-icon"><Users :size="15" /></span>
                <span class="list-option-copy"><strong>{{ list.name }}</strong><small>{{ list.memberCount.toLocaleString() }} contacts</small></span>
                <span class="list-check"><CircleCheck :size="16" /></span>
              </label>
            </div>
            <div v-else class="campaign-field-grid campaign-segment-fields">
              <label class="campaign-field">Search contacts
                <input v-model="form.segmentSearch" maxlength="255" placeholder="Email, first name, or last name" />
              </label>
              <label class="campaign-field">Verification status
                <select v-model="form.segmentVerificationStatus">
                  <option value="">Any status</option>
                  <option v-for="status in ['PENDING', 'VALID', 'INVALID', 'RISKY', 'UNKNOWN', 'DISPOSABLE', 'CATCH_ALL', 'ROLE_BASED']" :key="status" :value="status">{{ status.replaceAll('_', ' ') }}</option>
                </select>
              </label>
              <label class="campaign-field">Custom field name
                <input v-model="form.customFieldKey" maxlength="80" placeholder="company" />
              </label>
              <label class="campaign-field">Custom field exact value
                <input v-model="form.customFieldValue" maxlength="500" placeholder="Acme Inc." />
              </label>
            </div>
            <p class="campaign-policy">Only contacts with recorded marketing consent can be sent. Invalid, suppressed, unsubscribed, unverified, and non-consenting addresses are excluded. Sending uses the selected SMTP account’s configured rate and quotas.</p>
          </section>

          <section v-else-if="step === 1" class="wizard-panel">
            <div class="wizard-panel-title"><Mail :size="18" /><div><h3>Choose your email content</h3><p>Campaigns use a validated template snapshot, so future template edits won’t change this send.</p></div></div>
            <label class="campaign-field">Email template
              <select v-model="form.emailTemplateId">
                <option value="" disabled>Select a template</option>
                <option v-for="template in templates" :key="template.id" :value="template.id">{{ template.name }}</option>
              </select>
            </label>
            <div v-if="selectedTemplate" class="campaign-template-preview">
              <span>SUBJECT LINE</span><strong>{{ selectedTemplate.subject }}</strong>
              <small>Personalization and unsubscribe links are preserved from the selected template.</small>
            </div>
            <div v-if="templates.length === 0" class="campaign-empty small">Create and validate an email template first.</div>
          </section>

          <section v-else-if="step === 2" class="wizard-panel">
            <div class="wizard-panel-title"><Send :size="18" /><div><h3>Configure delivery</h3><p>Choose an SMTP account and sender identity.</p></div></div>
            <label class="campaign-field">SMTP account
              <select v-model="form.smtpConfigurationId">
                <option value="" disabled>Select an SMTP account</option>
                <option v-for="smtp in smtpConfigurations" :key="smtp.id" :value="smtp.id" :disabled="!smtp.isEnabled">
                  {{ smtp.name }} · {{ smtp.fromEmail }}{{ smtp.isDefault ? " · Default" : "" }}{{ !smtp.isEnabled ? " · Disabled" : "" }}
                </option>
              </select>
            </label>
            <div v-if="selectedSmtp" class="campaign-from-card"><span>FROM ADDRESS</span><strong>{{ form.senderName || selectedSmtp.fromName || "Mailer Hub" }} &lt;{{ selectedSmtp.fromEmail }}&gt;</strong></div>
            <p v-if="selectedSmtp && !selectedSmtp.senderDomainVerifiedAt" class="campaign-policy">
              Verify control of this sender domain in SMTP settings before scheduling or submitting.
            </p>
            <div v-if="smtpConfigurations.length === 0 || !smtpConfigurations.some(({ isEnabled }) => isEnabled)" class="campaign-empty small">
              Enable an SMTP account in Settings before configuring campaign delivery.
            </div>
            <div class="campaign-field-grid">
              <label class="campaign-field">Sender name override
                <input v-model="form.senderName" maxlength="120" placeholder="Use SMTP account default" />
              </label>
              <label class="campaign-field">Reply-to address
                <input v-model="form.replyTo" type="email" placeholder="Optional" />
              </label>
            </div>
            <div class="campaign-tracking-options">
              <label>
                <input v-model="form.trackOpens" type="checkbox" />
                <span><strong>Track email opens</strong><small>Add a privacy-sensitive tracking pixel. Opens can be inflated or blocked by email clients.</small></span>
              </label>
              <label>
                <input v-model="form.trackClicks" type="checkbox" />
                <span><strong>Track link clicks</strong><small>Wrap HTTP(S) links in a signed redirect. Do not use for sensitive destinations.</small></span>
              </label>
              <p>Tracking is off by default. No IP addresses or user-agent data are stored.</p>
            </div>
            <div v-if="smtpConfigurations.length === 0" class="campaign-empty small">Add an SMTP account before scheduling.</div>
          </section>

          <section v-else class="wizard-panel campaign-final-review">
            <div class="wizard-panel-title"><CalendarClock :size="18" /><div><h3>Review and submit</h3><p>Verify the audience, inspect the email, and send a test before queueing or scheduling.</p></div></div>
            <div class="campaign-review">
              <h3>Campaign summary</h3>
              <div><span>Name</span><strong>{{ form.name }}</strong></div>
              <div><span>Description</span><strong>{{ form.description || "—" }}</strong></div>
              <div><span>Recipients</span><strong>{{ selectedAudienceLabel }}</strong></div>
              <div><span>Template / subject</span><strong>{{ selectedTemplate?.name || "No template selected" }} · {{ campaignPreviewSubject }}</strong></div>
              <div><span>Sending account</span><strong>{{ selectedSmtp?.name || "No SMTP account selected" }}</strong></div>
              <div><span>Rate limit</span><strong>{{ selectedSmtp?.messagesPerSecond ?? 5 }} emails per second per SMTP account, shared across its campaigns</strong></div>
              <div><span>Engagement tracking</span><strong>{{ [form.trackOpens ? "Opens" : "", form.trackClicks ? "Clicks" : ""].filter(Boolean).join(" and ") || "Off" }}</strong></div>
            </div>

            <div class="audience-review">
              <div class="audience-review-heading">
                <div><h3>Recipient verification and eligibility</h3><p v-if="audiencePreview">Status: {{ statusLabel(audiencePreview.status) }}<template v-if="audiencePreview.activeVerificationJobs"> · {{ audiencePreview.activeVerificationJobs }} verification jobs active</template></p></div>
                <button
                  class="campaign-secondary"
                  type="button"
                  :disabled="verifying || (audiencePreview?.status === 'PENDING_VERIFICATION' && (audiencePreview.activeVerificationJobs > 0 || !audiencePreview.verificationDispatchComplete))"
                  @click="verifyRecipients"
                >
                  {{ verifying || (audiencePreview?.status === "PENDING_VERIFICATION" && (audiencePreview.activeVerificationJobs > 0 || !audiencePreview.verificationDispatchComplete)) ? "Checking…" : audiencePreview?.status === "READY" ? "Refresh checks" : audiencePreview?.status === "PENDING_VERIFICATION" ? "Retry recipient checks" : "Run recipient checks" }}
                </button>
              </div>
              <div v-if="audiencePreview" class="audience-count-grid">
                <div><strong>{{ audiencePreview.total.toLocaleString() }}</strong><span>Contacts matched</span></div>
                <div><strong>{{ audiencePreview.eligible.toLocaleString() }}</strong><span>Eligible to send</span></div>
                <div><strong>{{ audiencePreview.invalid.toLocaleString() }}</strong><span>Invalid · excluded</span></div>
                <div><strong>{{ audiencePreview.suppressed.toLocaleString() }}</strong><span>Suppressed · excluded</span></div>
                <div><strong>{{ audiencePreview.risky.toLocaleString() }}</strong><span>Risky · review</span></div>
                <div><strong>{{ audiencePreview.disposable.toLocaleString() }}</strong><span>Disposable</span></div>
                <div><strong>{{ audiencePreview.catchAll.toLocaleString() }}</strong><span>Catch-all</span></div>
                <div><strong>{{ audiencePreview.unverified.toLocaleString() }}</strong><span>Unverified · excluded</span></div>
                <div><strong>{{ audiencePreview.noConsent.toLocaleString() }}</strong><span>No recorded consent · excluded</span></div>
              </div>
              <p v-else class="campaign-empty small">Save the campaign to review recipient counts.</p>
            </div>

            <div class="campaign-email-preview">
              <div class="audience-review-heading">
                <div><h3>Email preview</h3><p>{{ campaignPreviewSubject || "Choose a template to preview" }}</p></div>
                <div class="preview-size-controls">
                  <button type="button" :class="{ active: previewMode === 'desktop' }" @click="previewMode = 'desktop'">Desktop</button>
                  <button type="button" :class="{ active: previewMode === 'mobile' }" @click="previewMode = 'mobile'">Mobile</button>
                </div>
              </div>
              <iframe
                v-if="campaignPreviewHtml"
                :class="['campaign-preview-frame', previewMode]"
                :srcdoc="campaignPreviewHtml"
                sandbox=""
                title="Campaign email preview"
              />
              <details v-if="previewContent?.textContent" class="campaign-text-preview">
                <summary>View plain-text alternative</summary>
                <pre>{{ previewContent.textContent }}</pre>
              </details>
            </div>

            <div class="campaign-test-send">
              <label class="campaign-field">Test recipient email
                <input v-model="form.testRecipient" type="email" maxlength="320" placeholder="you@example.com" />
              </label>
              <button class="campaign-secondary" type="button" :disabled="testing || !form.testRecipient" @click="sendCampaignTest">
                <Send :size="14" /> {{ testing ? "Sending test…" : "Send test email" }}
              </button>
            </div>

            <div class="campaign-send-mode">
              <label><input v-model="form.sendMode" type="radio" value="now" /> Submit for execution now</label>
              <label><input v-model="form.sendMode" type="radio" value="schedule" /> Schedule for later</label>
            </div>
            <label v-if="form.sendMode === 'schedule'" class="campaign-field">Schedule date and time <span class="campaign-label">your local timezone · stored as UTC</span>
              <input v-model="form.scheduledAt" type="datetime-local" />
            </label>
            <label class="campaign-consent-confirmation">
              <input v-model="form.confirmLawfulAcquisition" type="checkbox" />
              I confirm these contacts were acquired lawfully, have documented permission for this marketing email, and applicable opt-outs have been honored.
            </label>
          </section>

          <footer class="wizard-footer">
            <button v-if="step > 0" class="campaign-secondary" type="button" @click="previousStep"><ArrowLeft :size="14" /> Back</button>
            <span v-else></span>
            <div class="wizard-footer-actions">
              <button v-if="step >= 2 && audiencePreview?.status !== 'READY'" class="campaign-secondary" type="button" :disabled="saving" @click="saveDraft">{{ saving ? "Saving…" : "Save draft" }}</button>
              <button v-if="step < 3" class="campaign-primary" type="button" @click="nextStep">Continue <ArrowRight :size="14" /></button>
              <button v-else class="campaign-primary" type="button" :disabled="saving || audiencePreview?.status !== 'READY'" @click="scheduleCampaign">
                {{ saving ? "Submitting…" : form.sendMode === "now" ? "Submit campaign" : "Schedule campaign" }}
                <CalendarClock :size="14" />
              </button>
            </div>
          </footer>
        </div>
      </div>
    </template>

    <section v-else-if="selectedCampaign" class="campaign-activity">
      <header class="activity-header">
        <div>
          <button class="wizard-back" type="button" @click="leaveActivity"><ArrowLeft :size="15" /> All campaigns</button>
          <div class="activity-title-row"><h2>{{ selectedCampaign.name }}</h2><span class="campaign-status" :class="selectedCampaign.status.toLowerCase()">{{ statusLabel(selectedCampaign.status) }}</span></div>
          <p v-if="selectedCampaign.description">{{ selectedCampaign.description }}</p>
          <p>{{ selectedCampaign.subject }}</p>
        </div>
        <div class="activity-actions">
          <template v-if="selectedCampaign.status === 'READY'">
            <button class="campaign-primary" type="button" @click="dispatchReadyCampaign('now')"><Send :size="14" /> Submit now</button>
            <label class="activity-schedule-field">Schedule
              <input v-model="activityScheduledAt" type="datetime-local" />
            </label>
            <button class="campaign-secondary" type="button" @click="dispatchReadyCampaign('schedule')"><CalendarClock :size="14" /> Schedule</button>
          </template>
          <button v-if="['QUEUED', 'SCHEDULED', 'SENDING'].includes(selectedCampaign.status)" class="campaign-secondary" type="button" @click="campaignAction('pause')"><Pause :size="14" /> Pause</button>
          <button v-if="selectedCampaign.status === 'PAUSED'" class="campaign-primary" type="button" @click="campaignAction('resume')"><Play :size="14" /> Resume</button>
          <button v-if="['DRAFT', 'PENDING_VERIFICATION', 'READY'].includes(selectedCampaign.status)" class="campaign-secondary" type="button" @click="editCampaign(selectedCampaign)"><Mail :size="14" /> Edit campaign</button>
          <button v-if="!['COMPLETED', 'CANCELLED', 'FAILED'].includes(selectedCampaign.status)" class="campaign-danger" type="button" @click="campaignAction('cancel')"><X :size="14" /> Cancel</button>
        </div>
      </header>
      <section v-if="audiencePreview && ['PENDING_VERIFICATION', 'READY'].includes(selectedCampaign.status)" class="activity-audience-review">
        <div class="audience-review-heading">
          <div>
            <h3>Recipient verification and eligibility</h3>
            <p>
              {{ statusLabel(audiencePreview.status) }}
              <template v-if="audiencePreview.activeVerificationJobs"> · {{ audiencePreview.activeVerificationJobs }} verification jobs active</template>
            </p>
          </div>
          <button
            class="campaign-secondary"
            type="button"
            :disabled="verifying || (audiencePreview.status === 'PENDING_VERIFICATION' && (audiencePreview.activeVerificationJobs > 0 || !audiencePreview.verificationDispatchComplete))"
            @click="verifyRecipients"
          >
            {{ verifying || (audiencePreview.status === "PENDING_VERIFICATION" && (audiencePreview.activeVerificationJobs > 0 || !audiencePreview.verificationDispatchComplete)) ? "Checking…" : audiencePreview.status === "READY" ? "Refresh checks" : "Retry recipient checks" }}
          </button>
        </div>
        <div class="audience-count-grid">
          <div><strong>{{ audiencePreview.total.toLocaleString() }}</strong><span>Contacts matched</span></div>
          <div><strong>{{ audiencePreview.eligible.toLocaleString() }}</strong><span>Eligible to send</span></div>
          <div><strong>{{ audiencePreview.invalid.toLocaleString() }}</strong><span>Invalid · excluded</span></div>
          <div><strong>{{ audiencePreview.suppressed.toLocaleString() }}</strong><span>Suppressed · excluded</span></div>
          <div><strong>{{ audiencePreview.risky.toLocaleString() }}</strong><span>Risky · review</span></div>
          <div><strong>{{ audiencePreview.disposable.toLocaleString() }}</strong><span>Disposable</span></div>
          <div><strong>{{ audiencePreview.catchAll.toLocaleString() }}</strong><span>Catch-all</span></div>
          <div><strong>{{ audiencePreview.unverified.toLocaleString() }}</strong><span>Unverified · excluded</span></div>
        </div>
      </section>
      <div class="activity-grid">
        <article class="activity-card activity-progress">
          <div class="activity-card-heading"><div><strong>Delivery progress</strong><small>{{ statusLabel(selectedCampaign.status) }}<template v-if="selectedCampaign.scheduledAt"> · {{ new Date(selectedCampaign.scheduledAt).toLocaleString() }}</template></small></div><Clock3 :size="17" /></div>
          <div class="delivery-meter"><span :style="{ width: `${progressPercent}%` }"></span></div>
          <div class="delivery-stats"><strong>{{ selectedCampaign.sentCount.toLocaleString() }}</strong><span>SMTP accepted</span><b>of</b><strong>{{ consideredCount.toLocaleString() }}</strong><span>contacts evaluated</span></div>
          <p v-if="selectedCampaign.failureMessage" class="campaign-failure">{{ selectedCampaign.failureMessage }}</p>
        </article>
        <article class="activity-card">
          <strong>Recipient outcomes</strong>
          <div class="outcome-row"><span><i class="outcome-dot sent"></i>Sent</span><strong>{{ selectedCampaign.sentCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot failed"></i>Failed</span><strong>{{ selectedCampaign.failedCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot skipped"></i>Skipped</span><strong>{{ selectedCampaign.skippedCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot excluded"></i>Invalid excluded</span><strong>{{ selectedCampaign.excludedInvalidCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot excluded"></i>Suppressed excluded</span><strong>{{ selectedCampaign.excludedSuppressedCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot excluded"></i>Unverified excluded</span><strong>{{ selectedCampaign.excludedUnverifiedCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span><i class="outcome-dot excluded"></i>No consent excluded</span><strong>{{ selectedCampaign.excludedConsentCount.toLocaleString() }}</strong></div>
          <div class="outcome-row"><span>Deferred</span><strong>{{ (selectedCampaign.deliveryCounts.DEFERRED ?? 0).toLocaleString() }}</strong></div>
          <div class="outcome-row"><span>Rejected</span><strong>{{ (selectedCampaign.deliveryCounts.REJECTED ?? 0).toLocaleString() }}</strong></div>
          <div class="outcome-row"><span>Delivered</span><strong>{{ (selectedCampaign.deliveryCounts.DELIVERED ?? 0).toLocaleString() }}</strong></div>
          <div class="outcome-row"><span>Bounced / complained</span><strong>{{ ((selectedCampaign.deliveryCounts.BOUNCED ?? 0) + (selectedCampaign.deliveryCounts.COMPLAINED ?? 0)).toLocaleString() }}</strong></div>
          <div class="outcome-row"><span>Unknown delivery outcome</span><strong>{{ (selectedCampaign.deliveryCounts.UNKNOWN ?? 0).toLocaleString() }}</strong></div>
        </article>
      </div>
      <section class="recipient-activity">
        <header><div><h3>Recent recipient activity</h3><p>Latest campaign delivery outcomes.</p></div><span v-if="selectedCampaign.status === 'SENDING'" class="live-pill"><i></i> Live</span></header>
        <div v-if="selectedCampaign.recipients.length === 0" class="campaign-empty small">Recipient jobs will appear here when the scheduled campaign starts.</div>
        <div v-for="recipient in selectedCampaign.recipients" :key="recipient.id" class="recipient-row">
          <span class="recipient-avatar"><Mail :size="14" /></span>
          <strong>{{ recipient.email }}</strong>
          <small v-if="recipient.failureMessage" class="recipient-error">{{ recipient.failureMessage }}</small>
          <small class="recipient-delivery-detail">
            {{ recipient.deliveryStatus }} · {{ recipient.deliveryAttempts }} attempts · {{ recipient.openCount }} opens · {{ recipient.clickCount }} clicks
          </small>
          <details v-if="recipient.smtpAttempts.length" class="recipient-attempt-history">
            <summary>SMTP attempt history</summary>
            <span v-for="attempt in recipient.smtpAttempts" :key="attempt.attemptNumber">
              #{{ attempt.attemptNumber }} {{ attempt.status }}{{ attempt.responseCode ? ` · ${attempt.responseCode}` : "" }}{{ attempt.responseText ? ` · ${attempt.responseText}` : attempt.errorCategory ? ` · ${attempt.errorCategory}` : "" }}
            </span>
          </details>
          <details class="recipient-event-history" @toggle="loadRecipientEvents($event, recipient.id)">
            <summary>Recipient event history</summary>
            <span v-if="recipientEventsLoading[recipient.id]">Loading history…</span>
            <span v-else-if="recipientEventsError[recipient.id]" class="recipient-error">{{ recipientEventsError[recipient.id] }}</span>
            <span v-else-if="recipientEventHistory[recipient.id]?.length === 0">No events recorded.</span>
            <span v-for="item in recipientEventHistory[recipient.id]" v-else :key="item.id">
              {{ item.eventType.replaceAll("_", " ").toLowerCase() }} · {{ new Date(item.occurredAt).toLocaleString() }}
              <a v-if="item.url" :href="item.url" target="_blank" rel="noopener noreferrer">{{ item.url }}</a>
            </span>
            <button
              v-if="(recipientEventHistory[recipient.id]?.length ?? 0) < (recipientEventTotals[recipient.id] ?? 0)"
              type="button"
              :disabled="recipientEventsLoading[recipient.id]"
              @click.stop="loadMoreRecipientEvents(recipient.id)"
            >
              {{ recipientEventsLoading[recipient.id] ? "Loading…" : "Load older events" }}
            </button>
          </details>
          <time>{{ recipient.sentAt ? new Date(recipient.sentAt).toLocaleTimeString() : displayRecipientStatus(recipient.status) }}</time>
          <span class="recipient-status" :class="recipient.status.toLowerCase()">{{ recipient.status }}</span>
        </div>
      </section>
    </section>

    <section v-else class="campaign-list-panel">
      <header class="campaign-list-heading"><div><h2>Campaign activity</h2><p>Draft, scheduled, and completed campaigns for this workspace.</p></div><span>{{ campaigns.length }} campaigns</span></header>
      <div v-if="campaigns.length === 0" class="campaign-empty">
        <Send :size="24" /><strong>No campaigns yet</strong><span>Choose your recipients, template, and schedule to get started.</span>
        <button class="campaign-primary" type="button" @click="startNew"><Plus :size="15" /> Create a campaign</button>
      </div>
      <div v-else class="campaign-table-wrap">
        <table class="campaign-table">
          <thead><tr><th>CAMPAIGN</th><th>RECIPIENTS</th><th>SMTP ACCEPTED</th><th>STATUS</th><th>SCHEDULE</th><th></th></tr></thead>
          <tbody>
            <tr v-for="campaign in campaigns" :key="campaign.id" @click="openCampaign(campaign.id)">
              <td><div class="campaign-table-name"><span class="campaign-row-icon"><Send :size="15" /></span><span><strong>{{ campaign.name }}</strong><small>{{ campaign.audienceLists.map(({ listName }) => listName).join(", ") || "Contact segment" }}</small></span></div></td>
              <td>{{ campaign.totalCount.toLocaleString() }}</td>
              <td>{{ campaign.sentCount.toLocaleString() }}</td>
              <td><span class="campaign-status" :class="campaign.status.toLowerCase()"><i></i>{{ statusLabel(campaign.status) }}</span></td>
              <td>{{ campaign.scheduledAt ? new Date(campaign.scheduledAt).toLocaleString() : "—" }}</td>
              <td class="campaign-row-actions"><button v-if="campaign.status === 'DRAFT'" type="button" aria-label="Delete draft" @click.stop="deleteDraft(campaign)"><Trash2 :size="14" /></button><ArrowRight :size="15" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="campaign-limit-note">No hard recipient cap. Queue throughput follows each SMTP account’s configured rate; suppressed and invalid addresses are not sent.</p>
    </section>
  </section>
</template>

<style scoped>
.campaigns-page { padding-bottom: 36px; }
.campaigns-heading { display: flex; justify-content: space-between; align-items: center; gap: 18px; margin-bottom: 23px; }
.campaigns-heading h1 { margin-bottom: 6px; }
.campaigns-subtitle,.campaign-list-heading p,.activity-header p,.recipient-activity header p { margin: 0; color: var(--muted); font-size: 11px; }
.campaign-primary,.campaign-secondary,.campaign-danger { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 0 12px; border: 0; border-radius: 6px; font-size: 10px; font-weight: 600; cursor: pointer; }
.campaign-primary { background: var(--purple); color: #fff; }
.campaign-secondary { border: 1px solid var(--line); background: var(--surface); color: var(--ink); }
.campaign-danger { border: 1px solid #f0d7d4; background: #fff7f6; color: #b94a40; }
.campaign-primary:disabled,.campaign-secondary:disabled { opacity: .6; cursor: wait; }
.campaign-list-panel,.campaign-wizard,.campaign-activity { border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.campaign-list-heading { display: flex; align-items: center; justify-content: space-between; padding: 18px 19px; border-bottom: 1px solid var(--line); }
.campaign-list-heading h2,.activity-title-row h2 { margin: 0 0 5px; font: 700 13px Manrope,sans-serif; }
.campaign-list-heading > span { color: var(--muted); font-size: 9px; }
.campaign-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; min-height: 210px; padding: 25px; color: var(--muted); text-align: center; font-size: 10px; }
.campaign-empty strong { color: var(--ink); font-size: 13px; }
.campaign-empty .campaign-primary { margin-top: 5px; }
.campaign-empty.small { min-height: auto; padding: 17px; border: 1px dashed var(--line); border-radius: 7px; line-height: 1.5; }
.campaign-table-wrap { overflow-x: auto; }
.campaign-table { width: 100%; border-collapse: collapse; text-align: left; white-space: nowrap; }
.campaign-table th { padding: 10px 15px; background: var(--soft); color: var(--muted); font-size: 8px; letter-spacing: .7px; }
.campaign-table td { padding: 11px 15px; border-bottom: 1px solid var(--line); color: var(--ink); font-size: 10px; }
.campaign-table tbody tr { cursor: pointer; }
.campaign-table tbody tr:hover { background: var(--soft); }
.campaign-table tbody tr:last-child td { border-bottom: 0; }
.campaign-table-name { display: flex; align-items: center; gap: 9px; }
.campaign-row-icon { display: grid; width: 30px; height: 30px; place-items: center; border-radius: 7px; background: var(--purple-pale); color: var(--purple); }
.campaign-table-name > span:last-child { display: grid; gap: 3px; }
.campaign-table-name strong { color: var(--ink); font-size: 10px; font-weight: 600; }
.campaign-table-name small { max-width: 250px; overflow: hidden; color: var(--muted); text-overflow: ellipsis; }
.campaign-status { display: inline-flex; align-items: center; gap: 5px; padding: 4px 7px; border-radius: 12px; background: var(--soft); color: var(--muted); font-size: 9px; font-weight: 600; }
.campaign-status i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.campaign-status.sending { background: #e9f2ff; color: #4a87d5; }
.campaign-status.scheduled { background: var(--purple-pale); color: var(--purple); }
.campaign-status.queued { background: #e9f2ff; color: #4a87d5; }
.campaign-status.ready { background: #e9f7f0; color: #3b9c71; }
.campaign-status.pending_verification { background: #fff5e8; color: #b7812e; }
.campaign-status.completed { background: #e9f7f0; color: #3b9c71; }
.campaign-status.failed { background: #fff0ed; color: #bf5846; }
.campaign-status.paused { background: #fff5e8; color: #b7812e; }
.campaign-row-actions { display: flex; justify-content: flex-end; align-items: center; gap: 10px; color: var(--muted) !important; }
.campaign-row-actions button { padding: 4px; border: 0; background: transparent; color: var(--muted); cursor: pointer; }
.campaign-limit-note { margin: 12px 0 0; color: var(--muted); font-size: 9px; }
.campaign-wizard { width: 100%; max-width: none; margin: 0; overflow: hidden; }
.wizard-header { padding: 17px 20px 0; border-bottom: 1px solid var(--line); }
.wizard-heading { display: flex; align-items: center; gap: 16px; }
.wizard-back { display: inline-flex; align-items: center; gap: 5px; padding: 3px 0; border: 0; background: transparent; color: var(--purple); font-size: 10px; font-weight: 600; cursor: pointer; }
.wizard-heading h2 { margin: 0; color: var(--ink); font-size: 14px; }
.wizard-steps { display: grid; grid-template-columns: repeat(4, 1fr); margin-top: 19px; }
.wizard-steps button { display: flex; align-items: center; gap: 7px; padding: 0 8px 11px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font-size: 10px; text-align: left; cursor: pointer; }
.wizard-steps button:disabled { cursor: default; }
.wizard-steps button.active { border-bottom-color: var(--purple); color: var(--purple); font-weight: 600; }
.wizard-steps button.complete { color: #3b9c71; }
.wizard-steps button > span { display: grid; width: 19px; height: 19px; place-items: center; border-radius: 50%; background: var(--soft); font-size: 9px; }
.wizard-steps button.active > span { background: var(--purple-pale); }
.wizard-body { padding: 22px 23px 17px; }
.wizard-panel { min-height: 290px; }
.wizard-panel-title { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 20px; color: var(--purple); }
.wizard-panel-title h3 { margin: 0 0 5px; color: var(--ink); font: 700 13px Manrope,sans-serif; }
.wizard-panel-title p { margin: 0; color: var(--muted); font-size: 10px; line-height: 1.5; }
.campaign-field { display: grid; gap: 6px; margin-bottom: 16px; color: var(--ink); font-size: 10px; font-weight: 600; }
.campaign-label { color: var(--ink); font-size: 10px; font-weight: 600; }
.campaign-field input,.campaign-field select,.campaign-field textarea { width: 100%; min-height: 35px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; outline: 0; background: var(--surface); color: var(--ink); font: 11px "DM Sans",sans-serif; }
.campaign-field textarea { resize: vertical; }
.campaign-field input:focus,.campaign-field select:focus,.campaign-field textarea:focus { border-color: var(--purple); }
.campaign-audience-tabs,.preview-size-controls { display: flex; gap: 6px; }
.campaign-audience-tabs button,.preview-size-controls button { min-height: 30px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--muted); font-size: 9px; cursor: pointer; }
.campaign-audience-tabs button.active,.preview-size-controls button.active { border-color: var(--purple); background: var(--purple-pale); color: var(--purple); font-weight: 600; }
.campaign-segment-fields { padding: 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--soft); }
.list-option { display: flex; align-items: center; gap: 9px; margin-top: 7px; padding: 10px; border: 1px solid var(--line); border-radius: 7px; cursor: pointer; }
.list-option:has(input:checked) { border-color: var(--purple); background: var(--purple-pale); }
.list-option input { accent-color: var(--purple); }
.list-option-icon { display: grid; width: 29px; height: 29px; place-items: center; border-radius: 7px; background: var(--surface); color: var(--purple); }
.list-option-copy { display: grid; flex: 1; gap: 3px; }
.list-option-copy strong { color: var(--ink); font-size: 10px; }
.list-option-copy small { color: var(--muted); font-size: 9px; }
.list-check { color: transparent; }
.list-option:has(input:checked) .list-check { color: var(--purple); }
.campaign-policy { margin: 12px 0 0; color: var(--muted); font-size: 9px; line-height: 1.5; }
.campaign-consent-confirmation { display: flex; align-items: flex-start; gap: 8px; margin-top: 14px; color: var(--ink); font-size: 10px; line-height: 1.5; }
.campaign-consent-confirmation input { flex: 0 0 auto; margin: 2px 0 0; accent-color: var(--purple); }
.campaign-template-preview,.campaign-from-card { display: grid; gap: 6px; margin-top: 12px; padding: 13px; border: 1px solid var(--line); border-radius: 7px; background: var(--soft); }
.campaign-template-preview span,.campaign-from-card span { color: var(--muted); font-size: 8px; font-weight: 700; letter-spacing: .7px; }
.campaign-template-preview strong,.campaign-from-card strong { color: var(--ink); font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.campaign-template-preview small { color: var(--muted); font-size: 9px; }
.campaign-field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.campaign-tracking-options { display: grid; gap: 9px; margin: 3px 0 16px; }
.campaign-tracking-options > label { display: flex; align-items: flex-start; gap: 8px; color: var(--ink); font-size: 9px; cursor: pointer; }
.campaign-tracking-options input { margin-top: 2px; accent-color: var(--purple); }
.campaign-tracking-options span { display: grid; gap: 3px; }
.campaign-tracking-options strong { font-size: 9px; }
.campaign-tracking-options small,.campaign-tracking-options p { margin: 0; color: var(--muted); font-size: 8px; line-height: 1.4; }
.campaign-tracking-options p { margin-left: 21px; }
.campaign-review { margin-top: 20px; padding: 14px; border: 1px solid var(--line); border-radius: 8px; }
.campaign-review h3 { margin: 0 0 12px; font-size: 11px; }
.campaign-review > div { display: flex; justify-content: space-between; gap: 15px; padding: 7px 0; border-top: 1px solid var(--line); font-size: 9px; }
.campaign-review span { color: var(--muted); }
.campaign-review strong { max-width: 65%; color: var(--ink); font-weight: 500; text-align: right; overflow-wrap: anywhere; }
.campaign-final-review { min-height: auto; }
.audience-review,.campaign-email-preview { margin-top: 15px; padding: 14px; border: 1px solid var(--line); border-radius: 8px; }
.audience-review-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.audience-review-heading h3 { margin: 0 0 5px; color: var(--ink); font-size: 11px; }
.audience-review-heading p { margin: 0; color: var(--muted); font-size: 9px; line-height: 1.5; }
.audience-count-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 13px; }
.audience-count-grid > div { display: grid; gap: 5px; padding: 10px; border-radius: 6px; background: var(--soft); }
.audience-count-grid strong { color: var(--ink); font-size: 13px; }
.audience-count-grid span { color: var(--muted); font-size: 8px; }
.campaign-email-preview { overflow: hidden; }
.campaign-preview-frame { display: block; width: 100%; height: 360px; margin: 12px auto 0; border: 1px solid var(--line); border-radius: 6px; background: #fff; transition: max-width .2s ease; }
.campaign-preview-frame.mobile { max-width: 390px; }
.campaign-preview-frame.desktop { max-width: 100%; }
.campaign-text-preview { margin-top: 10px; color: var(--muted); font-size: 9px; }
.campaign-text-preview summary { cursor: pointer; }
.campaign-text-preview pre { max-height: 220px; overflow: auto; white-space: pre-wrap; color: var(--ink); font: 10px/1.5 "DM Sans",sans-serif; }
.campaign-test-send { display: flex; align-items: flex-end; gap: 10px; margin-top: 15px; }
.campaign-test-send .campaign-field { flex: 1; margin-bottom: 0; }
.campaign-send-mode { display: flex; flex-wrap: wrap; gap: 15px; margin: 10px 0 15px; color: var(--ink); font-size: 9px; }
.campaign-send-mode label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.campaign-send-mode input { accent-color: var(--purple); }
.wizard-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-top: 15px; border-top: 1px solid var(--line); }
.wizard-footer-actions { display: flex; gap: 8px; }
.activity-header { display: flex; justify-content: space-between; gap: 15px; padding: 18px 20px; border-bottom: 1px solid var(--line); }
.activity-header .wizard-back { margin-bottom: 9px; }
.activity-title-row { display: flex; align-items: center; gap: 9px; margin-bottom: 4px; }
.activity-title-row h2 { margin: 0; font-size: 16px; }
.activity-actions { display: flex; align-items: flex-start; gap: 7px; }
.activity-schedule-field { display: grid; gap: 4px; color: var(--muted); font-size: 8px; }
.activity-schedule-field input { min-height: 34px; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font: 9px "DM Sans",sans-serif; }
.activity-audience-review { margin: 14px 15px 0; padding: 14px; border: 1px solid var(--line); border-radius: 8px; }
.activity-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(230px, .8fr); gap: 13px; padding: 15px; }
.activity-card { padding: 14px; border: 1px solid var(--line); border-radius: 8px; }
.activity-card-heading { display: flex; justify-content: space-between; color: var(--purple); }
.activity-card-heading > div { display: grid; gap: 4px; color: var(--ink); }
.activity-card-heading strong,.activity-card > strong { font-size: 11px; }
.activity-card-heading small { color: var(--muted); font-size: 9px; }
.delivery-meter { height: 7px; margin: 22px 0 12px; overflow: hidden; border-radius: 8px; background: var(--line); }
.delivery-meter span { display: block; height: 100%; border-radius: inherit; background: #60b98c; transition: width .3s ease; }
.delivery-stats { display: flex; align-items: baseline; gap: 5px; color: var(--muted); font-size: 9px; }
.delivery-stats strong { color: var(--ink); font-size: 14px; }
.delivery-stats b { margin: 0 3px; font-weight: 400; }
.campaign-failure { margin: 11px 0 0; color: #b74c40; font-size: 9px; }
.outcome-row { display: flex; justify-content: space-between; align-items: center; padding-top: 11px; color: var(--muted); font-size: 9px; }
.outcome-row:first-of-type { margin-top: 9px; }
.outcome-row > span { display: flex; align-items: center; gap: 7px; }
.outcome-row strong { color: var(--ink); font-size: 10px; }
.outcome-dot { width: 7px; height: 7px; border-radius: 50%; background: #aaa; }
.outcome-dot.sent { background: #047857; }.outcome-dot.failed { background: #d66b5b; }.outcome-dot.skipped { background: #b5a06e; }.outcome-dot.excluded { background: #64748b; }
.recipient-activity { margin: 0 15px 16px; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.recipient-activity header { display: flex; align-items: center; justify-content: space-between; padding: 13px 14px; border-bottom: 1px solid var(--line); }
.recipient-activity header h3 { margin: 0 0 4px; font: 700 11px Manrope,sans-serif; }
.recipient-activity header p { font-size: 9px; }
.live-pill { display: inline-flex; align-items: center; gap: 5px; color: #389b70; font-size: 9px; }
.live-pill i { width: 6px; height: 6px; border-radius: 50%; background: #45b783; box-shadow: 0 0 0 3px #45b78320; }
.recipient-row { display: flex; align-items: center; gap: 9px; min-height: 41px; padding: 7px 13px; border-bottom: 1px solid var(--line); }
.recipient-row:last-child { border-bottom: 0; }
.recipient-avatar { display: grid; width: 25px; height: 25px; flex: 0 0 25px; place-items: center; border-radius: 6px; background: var(--soft); color: var(--muted); }
.recipient-row > strong { flex: 1; min-width: 0; overflow: hidden; color: var(--ink); font-size: 9px; font-weight: 500; text-overflow: ellipsis; }
.recipient-row time { min-width: 60px; color: var(--muted); font-size: 8px; text-align: right; }
.recipient-status { min-width: 61px; padding: 4px 6px; border-radius: 10px; background: var(--soft); color: var(--muted); font-size: 8px; text-align: center; }
.recipient-status.sent { background: #e9f7f0; color: #3b9c71; }.recipient-status.failed { background: #fff0ed; color: #bf5846; }.recipient-status.sending { background: #e9f2ff; color: #4a87d5; }
.recipient-error { max-width: 150px; overflow: hidden; color: #bf5846; font-size: 8px; text-overflow: ellipsis; }
.recipient-delivery-detail { flex-basis: 100%; margin-left: 34px; color: var(--muted); font-size: 8px; }
.recipient-attempt-history { flex-basis: 100%; margin-left: 34px; color: var(--muted); font-size: 8px; }
.recipient-attempt-history summary { width: fit-content; cursor: pointer; }
.recipient-event-history { flex-basis: 100%; margin-left: 34px; color: var(--muted); font-size: 8px; }
.recipient-event-history summary { width: fit-content; cursor: pointer; }
.recipient-event-history > span { display: grid; gap: 3px; margin-top: 6px; overflow-wrap: anywhere; }
.recipient-event-history a { color: var(--purple); overflow-wrap: anywhere; }
.recipient-event-history > button { width: fit-content; margin-top: 7px; padding: 4px 7px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); font-size: 8px; cursor: pointer; }
.recipient-event-history > button:disabled { opacity: .6; cursor: wait; }
.recipient-attempt-history span { display: block; margin-top: 3px; }
@media (max-width: 860px) {
  .activity-header { flex-direction: column; }
  .activity-grid { grid-template-columns: 1fr; }
}
@media (max-width: 640px) {
  .campaigns-heading { align-items: flex-start; }
  .wizard-header,.wizard-body { padding-right: 14px; padding-left: 14px; }
  .wizard-steps button { justify-content: center; font-size: 0; }
  .wizard-steps button > span { font-size: 9px; }
  .campaign-field-grid { grid-template-columns: 1fr; gap: 0; }
  .audience-count-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .campaign-test-send { align-items: stretch; flex-direction: column; }
  .audience-review-heading { flex-direction: column; }
  .activity-actions { flex-wrap: wrap; }
  .recipient-row { flex-wrap: wrap; }
  .recipient-error { max-width: 100%; }
}
</style>
