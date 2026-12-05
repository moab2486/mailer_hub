<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { Activity, CircleAlert, Download, ListPlus, Plus, Search, Trash2, Upload, Users, X } from "@lucide/vue";
import { apiRequest, authSession, downloadApiFile } from "../api";
import AlertModal from "./AlertModal.vue";

type VerificationStatus = "PENDING" | "VALID" | "INVALID" | "RISKY" | "UNKNOWN" | "DISPOSABLE" | "CATCH_ALL" | "ROLE_BASED";
type SuppressionReason = "INVALID" | "UNSUBSCRIBED" | "BOUNCED" | "COMPLAINT";
type VerificationJob = {
  id: string;
  status: "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED";
  totalCount: number;
  processedCount: number;
  progressPercent: number;
  validCount: number;
  invalidCount: number;
  riskyCount: number;
  unknownCount: number;
  disposableCount: number;
  catchAllCount: number;
  roleBasedCount: number;
  failureMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};
type VerificationSummary = {
  totalVerified: number;
  valid: number;
  invalid: number;
  risky: number;
  unknown: number;
  disposable: number;
  catchAll: number;
  roleBased: number;
  successRate: number;
};
type Contact = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  marketingConsentAt: string | null;
  marketingConsentSource: string | null;
  marketingConsentRevokedAt: string | null;
  customFields: Record<string, string>;
  verificationStatus: VerificationStatus;
  isSuppressed: boolean;
  sourceImport?: { filename: string; createdAt: string } | null;
};
type ContactList = {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
};
type Suppression = {
  id: string;
  email: string;
  reason: SuppressionReason;
  detail: string | null;
  createdAt: string;
};
type ImportSummary = {
  imported: number;
  duplicates: number;
  invalid: number;
  suppressed: number;
  errors: Array<{ row: number; email: string; errors: string[] }>;
  errorsTruncated: number;
};
type ContactImportHistory = {
  id: string;
  filename: string;
  status: "COMPLETED" | "FAILED";
  imported: number;
  duplicates: number;
  invalid: number;
  suppressed: number;
  errorMessage: string | null;
  createdAt: string;
};

const props = defineProps<{ organizationId: string }>();
const activeTab = ref<"contacts" | "lists" | "import" | "suppressions" | "verification">("contacts");
const canEdit = computed(() => authSession.value?.organizations
  .find(({ id }) => id === props.organizationId)?.role !== "VIEWER");
const notice = ref<{ kind: "success" | "error"; text: string } | null>(null);
const loading = ref(false);
const saving = ref(false);

const contacts = ref<Contact[]>([]);
const contactTotal = ref(0);
const contactPage = ref(1);
const contactPageSize = 25;
const contactSearch = ref("");
const contactStatus = ref("");
const contactListFilter = ref("");
const customFieldKey = ref("");
const customFieldValue = ref("");

const contactFormOpen = ref(false);
const editingContactId = ref("");
const contactDialog = ref<HTMLDialogElement | null>(null);
const contactForm = reactive({
  email: "",
  firstName: "",
  lastName: "",
  grantMarketingConsent: false,
  consentAt: "",
  consentSource: "",
});
const customFieldsText = ref("{}");

const lists = ref<ContactList[]>([]);
const selectedListId = ref("");
const membershipDialogOpen = ref(false);
const membershipDialog = ref<HTMLDialogElement | null>(null);
const listFormOpen = ref(false);
const listDialog = ref<HTMLDialogElement | null>(null);
const listForm = reactive({ name: "", description: "" });
const listSearch = ref("");
const listCandidates = ref<Contact[]>([]);
const listMembers = ref<Contact[]>([]);
const selectedContactIds = ref<string[]>([]);

const suppressions = ref<Suppression[]>([]);
const suppressionForm = reactive<{ email: string; reason: SuppressionReason; detail: string }>({
  email: "",
  reason: "UNSUBSCRIBED",
  detail: "",
});
const importFile = ref<File | null>(null);
const importSummary = ref<ImportSummary | null>(null);
const importHistory = ref<ContactImportHistory[]>([]);
const importHistoryLoading = ref(false);
const importHistoryPage = ref(1);
const importHistoryTotal = ref(0);
const exporting = ref(false);
const verificationJobs = ref<VerificationJob[]>([]);
const verificationLoading = ref(false);
const verificationSummary = ref<VerificationSummary>({
  totalVerified: 0,
  valid: 0,
  invalid: 0,
  risky: 0,
  unknown: 0,
  disposable: 0,
  catchAll: 0,
  roleBased: 0,
  successRate: 0,
});
const verificationFreshnessDays = ref(30);
const verificationSettingsSaving = ref(false);
const pageCount = computed(() => Math.max(1, Math.ceil(contactTotal.value / contactPageSize)));
const editingContact = computed(() => contacts.value.find(({ id }) => id === editingContactId.value));
const importHistoryPageCount = computed(() => Math.max(1, Math.ceil(importHistoryTotal.value / 25)));
const canManageVerificationSettings = computed(() => ["OWNER", "ADMIN"].includes(
  authSession.value?.organizations.find(({ id }) => id === props.organizationId)?.role ?? "",
));
let verificationPollTimer: ReturnType<typeof setInterval> | undefined;

function showNotice(kind: "success" | "error", text: string) {
  notice.value = { kind, text };
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function verificationLabel(status: VerificationStatus) {
  if (status === "VALID") return "MX configured";
  if (status === "INVALID") return "Syntax/routing failed";
  if (status === "UNKNOWN") return "Inconclusive";
  return status.toLowerCase().replaceAll("_", " ");
}

function contactQuery(search = contactSearch.value, page = contactPage.value) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(contactPageSize) });
  if (search.trim()) query.set("search", search.trim());
  if (contactStatus.value) query.set("verificationStatus", contactStatus.value);
  if (contactListFilter.value) query.set("listId", contactListFilter.value);
  if (customFieldKey.value.trim() && customFieldValue.value.trim()) {
    query.set("customFieldKey", customFieldKey.value.trim().toLowerCase());
    query.set("customFieldValue", customFieldValue.value.trim());
  }
  return query.toString();
}

async function loadContacts() {
  if (!props.organizationId) return;
  loading.value = true;
  try {
    const result = await apiRequest<{ items: Contact[]; total: number }>("/api/contacts?" + contactQuery(), {
      organizationId: props.organizationId,
    });
    contacts.value = result.items;
    contactTotal.value = result.total;
  } catch (error) {
    showNotice("error", errorText(error, "Could not load contacts."));
  } finally {
    loading.value = false;
  }
}

async function loadLists() {
  if (!props.organizationId) return;
  try {
    lists.value = await apiRequest<ContactList[]>("/api/contact-lists", { organizationId: props.organizationId });
    if (!lists.value.some(({ id }) => id === selectedListId.value)) {
      selectedListId.value = lists.value[0]?.id ?? "";
    }
  } catch (error) {
    showNotice("error", errorText(error, "Could not load mailing lists."));
  }
}

async function loadListMembers() {
  if (!selectedListId.value) {
    listMembers.value = [];
    return;
  }
  try {
    listMembers.value = await apiRequest<Contact[]>(`/api/contact-lists/${selectedListId.value}/contacts`, {
      organizationId: props.organizationId,
    });
  } catch (error) {
    showNotice("error", errorText(error, "Could not load mailing list members."));
  }
}

async function loadListCandidates() {
  try {
    const query = new URLSearchParams({ page: "1", pageSize: "100" });
    if (listSearch.value.trim()) query.set("search", listSearch.value.trim());
    const result = await apiRequest<{ items: Contact[] }>(`/api/contacts?${query}`, {
      organizationId: props.organizationId,
    });
    listCandidates.value = result.items;
    selectedContactIds.value = [];
  } catch (error) {
    showNotice("error", errorText(error, "Could not search contacts."));
  }
}

async function loadSuppressions() {
  try {
    const result = await apiRequest<{ items: Suppression[] }>("/api/suppressions?pageSize=100", {
      organizationId: props.organizationId,
    });
    suppressions.value = result.items;
  } catch (error) {
    showNotice("error", errorText(error, "Could not load suppression records."));
  }
}

async function loadImportHistory(page = importHistoryPage.value) {
  if (!props.organizationId || importHistoryLoading.value) return;
  importHistoryLoading.value = true;
  try {
    const result = await apiRequest<{ items: ContactImportHistory[]; total: number }>("/api/contacts/import-history?" + new URLSearchParams({
      page: String(page),
      pageSize: "25",
    }), {
      organizationId: props.organizationId,
    });
    importHistory.value = result.items;
    importHistoryTotal.value = result.total;
    importHistoryPage.value = page;
  } catch (error) {
    showNotice("error", errorText(error, "Could not load import history."));
  } finally {
    importHistoryLoading.value = false;
  }
}

function updateVerificationPolling() {
  const active = activeTab.value === "verification"
    && verificationJobs.value.some(({ status }) => status === "QUEUED" || status === "RUNNING");
  if (active && !verificationPollTimer) {
    verificationPollTimer = setInterval(() => void loadVerificationJobs(), 2_500);
  } else if (!active && verificationPollTimer) {
    clearInterval(verificationPollTimer);
    verificationPollTimer = undefined;
  }
}

async function loadVerificationJobs() {
  if (!props.organizationId || verificationLoading.value) return;
  verificationLoading.value = true;
  try {
    const result = await apiRequest<{ items: VerificationJob[] }>("/api/verifications?pageSize=50", {
      organizationId: props.organizationId,
    });
    verificationJobs.value = result.items;
    if (!result.items.some(({ status }) => status === "QUEUED" || status === "RUNNING")) {
      await loadVerificationSummary();
    }
  } catch (error) {
    showNotice("error", errorText(error, "Could not load verification jobs."));
  } finally {
    verificationLoading.value = false;
    updateVerificationPolling();
  }
}

async function loadVerificationSummary() {
  try {
    verificationSummary.value = await apiRequest<VerificationSummary>("/api/verifications/summary", {
      organizationId: props.organizationId,
    });
  } catch (error) {
    showNotice("error", errorText(error, "Could not load verification summary."));
  }
}

async function loadVerificationSettings() {
  try {
    const settings = await apiRequest<{ freshnessDays: number }>("/api/verifications/settings", {
      organizationId: props.organizationId,
    });
    verificationFreshnessDays.value = settings.freshnessDays;
  } catch (error) {
    showNotice("error", errorText(error, "Could not load verification settings."));
  }
}

async function saveVerificationSettings() {
  verificationSettingsSaving.value = true;
  try {
    const settings = await apiRequest<{ freshnessDays: number }>("/api/verifications/settings", {
      method: "PATCH",
      body: { freshnessDays: verificationFreshnessDays.value },
      organizationId: props.organizationId,
    });
    verificationFreshnessDays.value = settings.freshnessDays;
    showNotice("success", "Verification freshness interval saved.");
  } catch (error) {
    showNotice("error", errorText(error, "Could not save verification settings."));
  } finally {
    verificationSettingsSaving.value = false;
  }
}

async function queueVerification(scope: { all: true } | { contactIds: string[] }) {
  saving.value = true;
  try {
    const result = await apiRequest<{ job: VerificationJob | null; message?: string }>("/api/verifications", {
      method: "POST",
      body: scope,
      organizationId: props.organizationId,
    });
    activeTab.value = "verification";
    if (!result.job) {
      showNotice("success", result.message ?? "No contacts need verification.");
      await loadVerificationJobs();
      return;
    }
    showNotice("success", `Verification job queued for ${result.job.totalCount.toLocaleString()} contacts.`);
    await loadVerificationJobs();
  } catch (error) {
    showNotice("error", errorText(error, "Could not queue contact verification."));
  } finally {
    saving.value = false;
  }
}

async function verifyCurrentPage() {
  if (contacts.value.length === 0) return;
  if (!window.confirm(`Queue verification for these ${contacts.value.length} contacts?`)) return;
  await queueVerification({ contactIds: contacts.value.map(({ id }) => id) });
}

async function verifyAllContacts() {
  if (!window.confirm("Queue verification for contacts with missing or stale results? Each job is limited to 10,000 eligible contacts.")) return;
  await queueVerification({ all: true });
}

async function downloadVerificationResults(job: VerificationJob) {
  try {
    await downloadApiFile(`/api/verifications/${job.id}/results.csv`, props.organizationId);
  } catch (error) {
    showNotice("error", errorText(error, "Could not download verification results."));
  }
}

async function exportContacts() {
  exporting.value = true;
  try {
    await downloadApiFile(`/api/contacts/export.csv?${contactQuery(contactSearch.value, 1)}`, props.organizationId);
  } catch (error) {
    showNotice("error", errorText(error, "Could not export contacts."));
  } finally {
    exporting.value = false;
  }
}

function startCreateContact() {
  editingContactId.value = "";
  Object.assign(contactForm, {
    email: "",
    firstName: "",
    lastName: "",
    grantMarketingConsent: false,
    consentAt: "",
    consentSource: "",
  });
  customFieldsText.value = "{}";
  contactFormOpen.value = true;
  notice.value = null;
  void nextTick(() => contactDialog.value?.showModal());
}

function closeContactDialog() {
  contactDialog.value?.close();
  contactFormOpen.value = false;
}

function closeContactDialogOnBackdrop(event: MouseEvent) {
  if (event.target === contactDialog.value) closeContactDialog();
}

function startEditContact(contact: Contact) {
  editingContactId.value = contact.id;
  Object.assign(contactForm, {
    email: contact.email,
    firstName: contact.firstName ?? "",
    lastName: contact.lastName ?? "",
    grantMarketingConsent: false,
    consentAt: "",
    consentSource: "",
  });
  customFieldsText.value = JSON.stringify(contact.customFields, null, 2);
  contactFormOpen.value = true;
  notice.value = null;
  void nextTick(() => contactDialog.value?.showModal());
}

async function saveContact() {
  saving.value = true;
  notice.value = null;
  const isEditing = Boolean(editingContactId.value);
  try {
    let fields: unknown;
    try {
      fields = JSON.parse(customFieldsText.value);
    } catch {
      throw new Error("Custom fields must be valid JSON.");
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      throw new Error("Custom fields must be a JSON object.");
    }
    if (contactForm.grantMarketingConsent && (!contactForm.consentAt || !contactForm.consentSource.trim())) {
      throw new Error("Enter the consent date and source to record marketing consent.");
    }
    const body = {
      email: contactForm.email,
      firstName: contactForm.firstName || null,
      lastName: contactForm.lastName || null,
      customFields: fields,
      ...(contactForm.grantMarketingConsent
        ? {
            consentAt: new Date(`${contactForm.consentAt}T00:00:00.000Z`).toISOString(),
            consentSource: contactForm.consentSource.trim(),
          }
        : {}),
    };
    await apiRequest<Contact>(
      editingContactId.value ? `/api/contacts/${editingContactId.value}` : "/api/contacts",
      {
        method: editingContactId.value ? "PATCH" : "POST",
        body,
        organizationId: props.organizationId,
      },
    );
    closeContactDialog();
    showNotice("success", isEditing ? "Contact updated." : "Contact added.");
    await loadContacts();
  } catch (error) {
    showNotice("error", errorText(error, "Could not save contact."));
  } finally {
    saving.value = false;
  }
}

function startCreateList() {
  Object.assign(listForm, { name: "", description: "" });
  notice.value = null;
  listFormOpen.value = true;
  void nextTick(() => listDialog.value?.showModal());
}

function openMembershipDialog(listId: string) {
  selectedListId.value = listId;
  membershipDialogOpen.value = true;
  notice.value = null;
  void nextTick(() => membershipDialog.value?.showModal());
}

function closeMembershipDialog() {
  membershipDialog.value?.close();
  membershipDialogOpen.value = false;
}

function closeMembershipDialogOnBackdrop(event: MouseEvent) {
  if (event.target === membershipDialog.value) closeMembershipDialog();
}

function closeListDialog() {
  listDialog.value?.close();
  listFormOpen.value = false;
}

function closeListDialogOnBackdrop(event: MouseEvent) {
  if (event.target === listDialog.value) closeListDialog();
}

async function deleteContact(contact: Contact) {
  if (!window.confirm(`Delete ${contact.email}? This also removes the contact from all lists.`)) return;
  try {
    await apiRequest<void>(`/api/contacts/${contact.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    showNotice("success", "Contact deleted.");
    await Promise.all([loadContacts(), loadLists(), loadListMembers()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not delete contact."));
  }
}

async function createList() {
  saving.value = true;
  try {
    const list = await apiRequest<ContactList>("/api/contact-lists", {
      method: "POST",
      body: { ...listForm, description: listForm.description || null },
      organizationId: props.organizationId,
    });
    Object.assign(listForm, { name: "", description: "" });
    closeListDialog();
    selectedListId.value = list.id;
    showNotice("success", "Mailing list created.");
    await Promise.all([loadLists(), loadListMembers()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not create mailing list."));
  } finally {
    saving.value = false;
  }
}

async function deleteList(list: ContactList) {
  if (!window.confirm(`Delete "${list.name}" and its memberships? Contacts will remain in your address book.`)) return;
  try {
    await apiRequest<void>(`/api/contact-lists/${list.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    selectedListId.value = "";
    showNotice("success", "Mailing list deleted.");
    await Promise.all([loadLists(), loadListMembers()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not delete mailing list."));
  }
}

async function addSelectedContacts() {
  if (!selectedListId.value || selectedContactIds.value.length === 0) return;
  try {
    const result = await apiRequest<{
      added: number;
      alreadyMember: number;
      missingContactIds: string[];
      suppressedContactIds: string[];
    }>(`/api/contact-lists/${selectedListId.value}/contacts`, {
      method: "POST",
      body: { contactIds: selectedContactIds.value },
      organizationId: props.organizationId,
    });
    const rejected = result.missingContactIds.length + result.suppressedContactIds.length;
    showNotice(
      rejected ? "error" : "success",
      `${result.added} added; ${result.alreadyMember} already members; ${result.suppressedContactIds.length} suppressed and ${result.missingContactIds.length} unavailable.`,
    );
    await Promise.all([loadLists(), loadListMembers(), loadListCandidates()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not add contacts to the list."));
  }
}

async function removeMember(contact: Contact) {
  try {
    await apiRequest<{ removed: number }>(`/api/contact-lists/${selectedListId.value}/contacts`, {
      method: "DELETE",
      body: { contactIds: [contact.id] },
      organizationId: props.organizationId,
    });
    showNotice("success", "Contact removed from the list.");
    await Promise.all([loadLists(), loadListMembers()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not remove list member."));
  }
}

function onImportFileChanged(event: Event) {
  const input = event.target as HTMLInputElement;
  importFile.value = input.files?.[0] ?? null;
  importSummary.value = null;
}

async function importContacts() {
  if (!importFile.value) return;
  const body = new FormData();
  body.append("file", importFile.value);
  saving.value = true;
  importSummary.value = null;
  try {
    importSummary.value = await apiRequest<ImportSummary>("/api/contacts/import", {
      method: "POST",
      body,
      organizationId: props.organizationId,
    });
    showNotice("success", `Imported ${importSummary.value.imported} contacts; ${importSummary.value.duplicates} duplicates and ${importSummary.value.invalid} invalid rows.`);
    await Promise.all([loadContacts(), loadLists(), loadImportHistory(1)]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not import contacts."));
  } finally {
    saving.value = false;
  }
}

async function createSuppression() {
  saving.value = true;
  try {
    await apiRequest<Suppression>("/api/suppressions", {
      method: "POST",
      body: { ...suppressionForm, detail: suppressionForm.detail || null },
      organizationId: props.organizationId,
    });
    Object.assign(suppressionForm, { email: "", reason: "UNSUBSCRIBED", detail: "" });
    showNotice("success", "Address suppressed and removed from all mailing lists.");
    await Promise.all([loadSuppressions(), loadContacts(), loadLists(), loadListMembers()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not suppress this address."));
  } finally {
    saving.value = false;
  }
}

async function removeSuppression(suppression: Suppression) {
  if (!window.confirm(`Remove the suppression for ${suppression.email}? It will not be automatically re-added to any mailing list.`)) return;
  try {
    await apiRequest<void>(`/api/suppressions/${suppression.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    showNotice("success", "Suppression removed. Re-subscribe the contact to a list explicitly if appropriate.");
    await Promise.all([loadSuppressions(), loadContacts()]);
  } catch (error) {
    showNotice("error", errorText(error, "Could not remove suppression."));
  }
}

function selectAllCandidates(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  selectedContactIds.value = checked
    ? listCandidates.value.filter(({ isSuppressed }) => !isSuppressed).map(({ id }) => id)
    : [];
}

async function changeContactPage(page: number) {
  contactPage.value = Math.max(1, Math.min(pageCount.value, page));
  await loadContacts();
}

async function applyContactFilters() {
  if (Boolean(customFieldKey.value.trim()) !== Boolean(customFieldValue.value.trim())) {
    showNotice("error", "Enter both a custom field key and value to filter.");
    return;
  }
  contactPage.value = 1;
  await loadContacts();
}

onMounted(async () => {
  await Promise.all([loadContacts(), loadLists(), loadSuppressions()]);
});
watch(() => props.organizationId, async () => {
  closeMembershipDialog();
  contactPage.value = 1;
  importHistoryPage.value = 1;
  importHistoryTotal.value = 0;
  importHistory.value = [];
  selectedListId.value = "";
  activeTab.value = "contacts";
  notice.value = null;
  verificationJobs.value = [];
  verificationFreshnessDays.value = 30;
  verificationSummary.value = {
    totalVerified: 0,
    valid: 0,
    invalid: 0,
    risky: 0,
    unknown: 0,
    disposable: 0,
    catchAll: 0,
    roleBased: 0,
    successRate: 0,
  };
  updateVerificationPolling();
  await Promise.all([loadContacts(), loadLists(), loadSuppressions()]);
});
watch(selectedListId, async () => {
  await Promise.all([loadListMembers(), loadListCandidates()]);
});
watch(activeTab, async (tab) => {
  if (tab === "contacts") await loadContacts();
  if (tab === "lists") await Promise.all([loadLists(), loadListMembers(), loadListCandidates()]);
  if (tab === "import") await loadImportHistory();
  if (tab === "suppressions") await loadSuppressions();
  if (tab === "verification") {
    await Promise.all([loadVerificationJobs(), loadVerificationSettings(), loadVerificationSummary()]);
  }
  else updateVerificationPolling();
});
onUnmounted(() => {
  if (verificationPollTimer) clearInterval(verificationPollTimer);
});
</script>

<template>
  <section class="contacts-page">
    <header class="contacts-heading">
      <div>
        <p class="contacts-eyebrow">AUDIENCE MANAGEMENT</p>
        <h1>Contacts</h1>
        <p>Organize your audience, build lists, and keep suppressed addresses out of future sends.</p>
      </div>
      <div v-if="activeTab === 'contacts' && canEdit" class="contacts-heading-actions">
        <button class="contacts-secondary" type="button" :disabled="exporting || !contactTotal" @click="exportContacts">
          <Download :size="14" /> {{ exporting ? "Exporting…" : "Export contacts" }}
        </button>
        <button class="contacts-secondary" type="button" :disabled="saving || !contacts.length" @click="verifyCurrentPage">Verify this page</button>
        <button class="contacts-secondary" type="button" :disabled="saving" @click="verifyAllContacts">Verify all</button>
        <button class="contacts-primary" type="button" @click="startCreateContact">
          <Plus :size="15" /> Add contact
        </button>
      </div>
    </header>

    <AlertModal v-if="notice" :message="notice.text" :kind="notice.kind" @dismiss="notice = null" />

    <nav class="contacts-tabs" aria-label="Contact management">
      <button :class="{ active: activeTab === 'contacts' }" type="button" @click="activeTab = 'contacts'"><Users :size="15" /> Contacts</button>
      <button :class="{ active: activeTab === 'lists' }" type="button" @click="activeTab = 'lists'"><ListPlus :size="15" /> Mailing lists</button>
      <button :class="{ active: activeTab === 'import' }" type="button" @click="activeTab = 'import'"><Upload :size="15" /> Import</button>
      <button :class="{ active: activeTab === 'suppressions' }" type="button" @click="activeTab = 'suppressions'"><CircleAlert :size="15" /> Suppressions</button>
      <button :class="{ active: activeTab === 'verification' }" type="button" @click="activeTab = 'verification'"><Activity :size="15" /> Verification</button>
    </nav>

    <template v-if="activeTab === 'contacts'">
      <section class="contacts-card segment-panel">
        <div class="segment-heading">
          <div><h2>Search and segment</h2><p>Filter by name, email, verification status, list, or an exact custom-field value.</p></div>
          <Search :size="17" />
        </div>
        <form class="segment-filters" @submit.prevent="applyContactFilters">
          <label>Search<input v-model="contactSearch" placeholder="Name or email" /></label>
          <label>Verification
            <select v-model="contactStatus">
              <option value="">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="VALID">MX configured</option>
              <option value="INVALID">Syntax/routing failed</option>
              <option value="RISKY">Risky</option>
              <option value="UNKNOWN">Unknown</option>
              <option value="DISPOSABLE">Disposable</option>
              <option value="CATCH_ALL">Catch-all</option>
              <option value="ROLE_BASED">Role-based</option>
            </select>
          </label>
          <label>Mailing list
            <select v-model="contactListFilter">
              <option value="">All lists</option>
              <option v-for="list in lists" :key="list.id" :value="list.id">{{ list.name }}</option>
            </select>
          </label>
          <label>Custom field key<input v-model="customFieldKey" placeholder="company" /></label>
          <label>Exact value<input v-model="customFieldValue" placeholder="Example Co" /></label>
          <button class="contacts-secondary" type="submit">Apply filters</button>
        </form>
      </section>

      <section class="contacts-card contacts-table-panel">
        <div class="contacts-panel-heading"><div><h2>Audience</h2><p>{{ contactTotal }} contact{{ contactTotal === 1 ? "" : "s" }}</p></div><span class="contact-total">{{ contactTotal.toLocaleString() }}</span></div>
        <div v-if="loading && !contacts.length" class="contacts-empty">Loading contacts…</div>
        <div v-else-if="!contacts.length" class="contacts-empty">No contacts match your filters.</div>
        <div v-else class="contacts-table-wrap">
          <table>
            <thead><tr><th>EMAIL</th><th>NAME</th><th>VERIFICATION</th><th>MARKETING CONSENT</th><th>SUPPRESSION</th><th v-if="canEdit"></th></tr></thead>
            <tbody>
              <tr v-for="contact in contacts" :key="contact.id">
                <td><strong>{{ contact.email }}</strong></td>
                <td>{{ [contact.firstName, contact.lastName].filter(Boolean).join(" ") || "—" }}</td>
                <td><span class="verification-badge" :class="contact.verificationStatus.toLowerCase()">{{ verificationLabel(contact.verificationStatus) }}</span></td>
                <td>{{ contact.marketingConsentRevokedAt ? "Revoked" : contact.marketingConsentAt ? "Recorded" : "Not recorded" }}</td>
                <td><span class="suppression-badge" :class="{ suppressed: contact.isSuppressed }">{{ contact.isSuppressed ? "Suppressed" : "Not suppressed" }}</span></td>
                <td v-if="canEdit" class="contact-actions">
                  <button type="button" @click="startEditContact(contact)">Edit</button>
                  <button type="button" class="danger-action" @click="deleteContact(contact)">Delete</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer class="contacts-pagination">
          <span>Page {{ contactPage }} of {{ pageCount }}</span>
          <div><button type="button" :disabled="contactPage <= 1" @click="changeContactPage(contactPage - 1)">Previous</button><button type="button" :disabled="contactPage >= pageCount" @click="changeContactPage(contactPage + 1)">Next</button></div>
        </footer>
      </section>
    </template>

    <template v-else-if="activeTab === 'lists'">
      <section class="contacts-card">
        <div class="contacts-panel-heading">
          <div><h2>Mailing lists</h2><p>Select a list to manage its membership.</p></div>
          <div class="contacts-list-heading-actions">
            <span class="contact-total">{{ lists.length }}</span>
            <button v-if="canEdit" class="contacts-primary" type="button" @click="startCreateList"><Plus :size="14" /> Create list</button>
          </div>
        </div>
        <div v-if="!lists.length" class="contacts-empty">No mailing lists yet.</div>
        <div v-else class="list-select-grid">
          <button v-for="list in lists" :key="list.id" class="list-select-card" :class="{ selected: selectedListId === list.id }" type="button" :aria-label="`Manage membership for ${list.name}`" @click="openMembershipDialog(list.id)">
            <span class="list-select-icon"><ListPlus :size="17" /></span>
            <span class="list-select-copy"><strong>{{ list.name }}</strong><small>{{ list.description || "No description" }} · {{ list.memberCount }} members</small></span>
            <span v-if="canEdit" class="list-delete" role="button" tabindex="0" :aria-label="`Delete ${list.name}`" @click.stop="deleteList(list)" @keydown.enter.stop="deleteList(list)"><Trash2 :size="15" /></span>
          </button>
        </div>
      </section>

    </template>

    <template v-else-if="activeTab === 'import'">
      <section class="contacts-card import-panel">
        <div class="import-icon"><Upload :size="20" /></div>
        <h2>Import contacts from CSV or Excel</h2>
        <p>Upload a CSV or XLSX file with an <code>email</code> column. Optional <code>first_name</code>, <code>last_name</code>, <code>consent_at</code>, and <code>consent_source</code> columns are supported; other columns become custom fields.</p>
        <label class="file-picker">
          <input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" :disabled="!canEdit" @change="onImportFileChanged" />
          <span>{{ importFile?.name || "Choose a CSV or XLSX file (up to 10 MB)" }}</span>
        </label>
        <button v-if="canEdit" class="contacts-primary" type="button" :disabled="saving || !importFile" @click="importContacts">
          <Upload :size="14" /> {{ saving ? "Importing…" : "Import contacts" }}
        </button>
        <p class="contacts-help">Imports are limited to 10,000 rows, 57 columns, and 50 custom fields. Contacts without recorded active consent are never sent campaigns.</p>
        <div v-if="importSummary" class="import-summary">
          <strong>{{ importSummary.imported }} imported</strong>
          <span>{{ importSummary.duplicates }} duplicates · {{ importSummary.invalid }} invalid · {{ importSummary.suppressed }} suppressed</span>
          <ul v-if="importSummary.errors.length"><li v-for="error in importSummary.errors" :key="error.row">Row {{ error.row }} ({{ error.email || "no email" }}): {{ error.errors.join(", ") }}</li></ul>
          <small v-if="importSummary.errorsTruncated">{{ importSummary.errorsTruncated }} additional row errors were omitted.</small>
        </div>
      </section>
      <section class="contacts-card">
        <div class="contacts-panel-heading"><div><h2>Import history</h2><p>Recent imports for this organization, with summaries and parse failures.</p></div></div>
        <div v-if="importHistoryLoading && !importHistory.length" class="contacts-empty">Loading import history…</div>
        <div v-else-if="!importHistory.length" class="contacts-empty">No contact imports yet.</div>
        <div v-else class="contacts-table-wrap">
          <table>
            <thead><tr><th>FILE</th><th>STATUS</th><th>IMPORTED</th><th>DUPLICATES</th><th>INVALID</th><th>SUPPRESSED</th><th>DATE</th></tr></thead>
            <tbody>
              <tr v-for="item in importHistory" :key="item.id">
                <td><strong>{{ item.filename }}</strong><small v-if="item.errorMessage" class="import-history-error">{{ item.errorMessage }}</small></td>
                <td><span class="import-history-status" :class="item.status.toLowerCase()">{{ item.status.toLowerCase() }}</span></td>
                <td>{{ item.imported.toLocaleString() }}</td>
                <td>{{ item.duplicates.toLocaleString() }}</td>
                <td>{{ item.invalid.toLocaleString() }}</td>
                <td>{{ item.suppressed.toLocaleString() }}</td>
                <td>{{ new Date(item.createdAt).toLocaleString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer v-if="importHistoryTotal > 25" class="contacts-pagination">
          <span>Page {{ importHistoryPage }} of {{ importHistoryPageCount }}</span>
          <div>
            <button type="button" :disabled="importHistoryPage <= 1 || importHistoryLoading" @click="loadImportHistory(importHistoryPage - 1)">Previous</button>
            <button type="button" :disabled="importHistoryPage >= importHistoryPageCount || importHistoryLoading" @click="loadImportHistory(importHistoryPage + 1)">Next</button>
          </div>
        </footer>
      </section>
    </template>

    <template v-else-if="activeTab === 'suppressions'">
      <form v-if="canEdit" class="contacts-card suppression-form" @submit.prevent="createSuppression">
        <div><h2>Suppress an address</h2><p>Suppression automatically removes matching contacts from all mailing lists.</p></div>
        <div class="contacts-form-grid">
          <label>Email address<input v-model="suppressionForm.email" type="email" required maxlength="320" placeholder="person@example.com" /></label>
          <label>Reason<select v-model="suppressionForm.reason"><option value="INVALID">Permanently invalid</option><option value="UNSUBSCRIBED">Unsubscribed</option><option value="BOUNCED">Hard bounce</option><option value="COMPLAINT">Spam complaint</option></select></label>
          <label class="wide-field">Note (optional)<input v-model="suppressionForm.detail" maxlength="500" placeholder="Reason or source" /></label>
        </div>
        <button class="contacts-primary" type="submit" :disabled="saving">Add suppression</button>
      </form>
      <section class="contacts-card">
        <div class="contacts-panel-heading"><div><h2>Suppression list</h2><p>These addresses are excluded from mailing lists. Removing a suppression does not re-add a contact.</p></div><span class="contact-total">{{ suppressions.length }}</span></div>
        <div v-if="!suppressions.length" class="contacts-empty">No suppressed addresses.</div>
        <div v-else class="contacts-table-wrap">
          <table><thead><tr><th>EMAIL</th><th>REASON</th><th>NOTE</th><th>ADDED</th><th v-if="canEdit"></th></tr></thead>
            <tbody><tr v-for="suppression in suppressions" :key="suppression.id">
              <td><strong>{{ suppression.email }}</strong></td><td>{{ suppression.reason.toLowerCase().replaceAll("_", " ") }}</td><td>{{ suppression.detail || "—" }}</td><td>{{ new Date(suppression.createdAt).toLocaleDateString() }}</td>
              <td v-if="canEdit"><button class="danger-action" type="button" @click="removeSuppression(suppression)">Remove</button></td>
            </tr></tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-else>
      <section class="contacts-card verification-policy">
        <div class="import-icon"><Activity :size="19" /></div>
        <div>
          <h2>Verification scope</h2>
          <p>Checks validate syntax and domain mail routing with bounded DNS retries, not mailbox existence. “MX configured” means the domain publishes mail exchangers; SMTP recipient probing is disabled. Results retain per-check confidence and uncertainty in the downloadable CSV.</p>
        </div>
      </section>

      <section class="contacts-card">
        <div class="contacts-panel-heading"><div><h2>Verification overview</h2><p>“MX configured” does not confirm that an individual mailbox exists.</p></div></div>
        <div class="verification-summary-grid">
          <article><span>Total verified</span><strong>{{ verificationSummary.totalVerified.toLocaleString() }}</strong></article>
          <article><span>MX configured</span><strong>{{ verificationSummary.valid.toLocaleString() }}</strong></article>
          <article><span>Syntax/routing failed</span><strong>{{ verificationSummary.invalid.toLocaleString() }}</strong></article>
          <article><span>Risky</span><strong>{{ verificationSummary.risky.toLocaleString() }}</strong></article>
          <article><span>Unknown</span><strong>{{ verificationSummary.unknown.toLocaleString() }}</strong></article>
          <article><span>Disposable</span><strong>{{ verificationSummary.disposable.toLocaleString() }}</strong></article>
          <article><span>Catch-all</span><strong>{{ verificationSummary.catchAll.toLocaleString() }}</strong></article>
          <article><span>Role-based</span><strong>{{ verificationSummary.roleBased.toLocaleString() }}</strong></article>
          <article><span>MX configured rate</span><strong>{{ verificationSummary.successRate }}%</strong></article>
        </div>
      </section>

      <form v-if="canManageVerificationSettings" class="contacts-card verification-settings" @submit.prevent="saveVerificationSettings">
        <div><h2>Re-verification interval</h2><p>Results remain fresh for this many days. Fresh and currently queued contacts are skipped; set to 0 to always reverify.</p></div>
        <label>Freshness in days<input v-model.number="verificationFreshnessDays" type="number" min="0" max="3650" required /></label>
        <button class="contacts-primary" type="submit" :disabled="verificationSettingsSaving">
          {{ verificationSettingsSaving ? "Saving…" : "Save interval" }}
        </button>
      </form>

      <section class="contacts-card">
        <div class="contacts-panel-heading">
          <div><h2>Verification jobs</h2><p>Bulk jobs refresh automatically while running.</p></div>
          <button class="contacts-secondary" type="button" :disabled="verificationLoading" @click="loadVerificationJobs">
            {{ verificationLoading ? "Refreshing…" : "Refresh" }}
          </button>
        </div>
        <div v-if="!verificationJobs.length && !verificationLoading" class="contacts-empty">No verification jobs yet. Queue a page or all contacts to begin.</div>
        <div v-else class="verification-job-list">
          <article v-for="job in verificationJobs" :key="job.id" class="verification-job">
            <header>
              <div><strong>Job {{ job.id.slice(0, 8) }}</strong><small>Created {{ new Date(job.createdAt).toLocaleString() }}</small></div>
              <span class="job-status" :class="job.status.toLowerCase()">{{ job.status.toLowerCase() }}</span>
            </header>
            <div class="verification-progress-copy">
              <span>{{ job.processedCount.toLocaleString() }} of {{ job.totalCount.toLocaleString() }} processed</span>
              <strong>{{ job.progressPercent }}%</strong>
            </div>
            <progress class="verification-progress" :value="job.processedCount" :max="job.totalCount"></progress>
            <div class="verification-stats">
              <span><i class="valid-dot"></i>MX configured <b>{{ job.validCount }}</b></span>
              <span><i class="invalid-dot"></i>Syntax/routing failed <b>{{ job.invalidCount }}</b></span>
              <span><i class="risky-dot"></i>Risky <b>{{ job.riskyCount }}</b></span>
              <span><i class="unknown-dot"></i>Unknown <b>{{ job.unknownCount }}</b></span>
              <span>Disposable <b>{{ job.disposableCount }}</b></span>
              <span>Catch-all <b>{{ job.catchAllCount }}</b></span>
              <span>Role-based <b>{{ job.roleBasedCount }}</b></span>
            </div>
            <p v-if="job.failureMessage" class="verification-error">{{ job.failureMessage }}</p>
            <footer>
              <span v-if="job.completedAt">Finished {{ new Date(job.completedAt).toLocaleString() }}</span>
              <span v-else>{{ job.status === "QUEUED" ? "Waiting for a worker…" : "Verification is running…" }}</span>
              <button
                class="contacts-secondary"
                type="button"
                :disabled="job.status === 'QUEUED' || job.status === 'RUNNING' || job.processedCount === 0"
                @click="downloadVerificationResults(job)"
              ><Download :size="13" /> Download CSV</button>
            </footer>
          </article>
        </div>
      </section>
    </template>

    <dialog
      v-if="contactFormOpen"
      ref="contactDialog"
      class="contacts-modal"
      aria-labelledby="contact-modal-title"
      @cancel.prevent="closeContactDialog"
      @click="closeContactDialogOnBackdrop"
    >
      <form class="contacts-modal-form" @submit.prevent="saveContact">
        <header class="contacts-modal-heading">
          <div>
            <h2 id="contact-modal-title">{{ editingContactId ? "Edit contact" : "Add contact" }}</h2>
            <p>Only contacts with documented active marketing consent are eligible for campaigns.</p>
          </div>
          <button class="contacts-modal-close" type="button" aria-label="Close dialog" @click="closeContactDialog"><X :size="17" /></button>
        </header>
        <div class="contacts-form-grid">
          <label>Email<input v-model="contactForm.email" type="email" required maxlength="320" placeholder="person@example.com" autofocus /></label>
          <label>First name<input v-model="contactForm.firstName" maxlength="120" /></label>
          <label>Last name<input v-model="contactForm.lastName" maxlength="120" /></label>
          <p v-if="editingContact?.marketingConsentAt" class="contacts-help wide-field">
            Consent {{ editingContact.marketingConsentRevokedAt ? "revoked" : "recorded" }} on {{ new Date(editingContact.marketingConsentAt).toLocaleString() }} from {{ editingContact.marketingConsentSource }}. Use unsubscribe/suppression management to record an opt-out.
          </p>
          <label class="wide-field consent-grant">
            <span><input v-model="contactForm.grantMarketingConsent" type="checkbox" /> Record documented marketing consent</span>
          </label>
          <template v-if="contactForm.grantMarketingConsent">
            <label>Consent date<input v-model="contactForm.consentAt" type="date" required /></label>
            <label>Consent source<input v-model="contactForm.consentSource" maxlength="240" required placeholder="Signup form, event registration…" /></label>
          </template>
          <label class="wide-field">Custom fields (JSON object)
            <textarea v-model="customFieldsText" rows="3" spellcheck="false" placeholder='{"company":"Example Co"}'></textarea>
          </label>
        </div>
        <p class="contacts-help">Email addresses are trimmed and lowercased. New contacts start as pending verification.</p>
        <footer class="contacts-modal-actions">
          <button class="contacts-secondary" type="button" @click="closeContactDialog">Cancel</button>
          <button class="contacts-primary" type="submit" :disabled="saving">{{ saving ? "Saving…" : editingContactId ? "Save changes" : "Save contact" }}</button>
        </footer>
      </form>
    </dialog>

    <dialog
      v-if="listFormOpen"
      ref="listDialog"
      class="contacts-modal"
      aria-labelledby="list-modal-title"
      @cancel.prevent="closeListDialog"
      @click="closeListDialogOnBackdrop"
    >
      <form class="contacts-modal-form" @submit.prevent="createList">
        <header class="contacts-modal-heading">
          <div>
            <h2 id="list-modal-title">Create a mailing list</h2>
            <p>Lists are scoped to this organization. Suppressed addresses cannot be added.</p>
          </div>
          <button class="contacts-modal-close" type="button" aria-label="Close dialog" @click="closeListDialog"><X :size="17" /></button>
        </header>
        <div class="contacts-form-grid">
          <label>List name<input v-model="listForm.name" required maxlength="120" placeholder="Product updates" autofocus /></label>
          <label>Description<input v-model="listForm.description" maxlength="500" placeholder="Optional notes about this audience" /></label>
        </div>
        <footer class="contacts-modal-actions">
          <button class="contacts-secondary" type="button" @click="closeListDialog">Cancel</button>
          <button class="contacts-primary" type="submit" :disabled="saving">{{ saving ? "Creating…" : "Create list" }}</button>
        </footer>
      </form>
    </dialog>

    <dialog
      v-if="membershipDialogOpen"
      ref="membershipDialog"
      class="contacts-modal membership-modal"
      aria-labelledby="membership-modal-title"
      @cancel.prevent="closeMembershipDialog"
      @click="closeMembershipDialogOnBackdrop"
    >
      <div class="contacts-modal-form">
        <header class="contacts-modal-heading">
          <div>
            <h2 id="membership-modal-title">Manage membership</h2>
            <p>{{ lists.find(({ id }) => id === selectedListId)?.name }}</p>
          </div>
          <span class="contact-total">{{ listMembers.length }} members</span>
          <button class="contacts-modal-close" type="button" aria-label="Close dialog" @click="closeMembershipDialog"><X :size="17" /></button>
        </header>
        <div v-if="canEdit" class="membership-add">
          <div class="membership-search">
            <label>Find contacts to add<input v-model="listSearch" placeholder="Search by name or email" @input="loadListCandidates" /></label>
            <button class="contacts-secondary" type="button" :disabled="!selectedContactIds.length" @click="addSelectedContacts">Add selected ({{ selectedContactIds.length }})</button>
          </div>
          <div v-if="listCandidates.length" class="candidate-table-wrap">
            <table>
              <thead><tr><th><input type="checkbox" aria-label="Select eligible contacts" @change="selectAllCandidates" /></th><th>CONTACT</th><th>UPLOAD FILE</th><th>STATUS</th></tr></thead>
              <tbody>
                <tr v-for="contact in listCandidates" :key="contact.id">
                  <td><input v-model="selectedContactIds" type="checkbox" :value="contact.id" :disabled="contact.isSuppressed" :aria-label="`Select ${contact.email}`" /></td>
                  <td>{{ contact.email }}</td><td>{{ contact.sourceImport?.filename || "Not recorded" }}</td><td>{{ contact.isSuppressed ? "Suppressed" : "Eligible" }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <div v-if="listMembers.length" class="members-table-wrap">
          <table><thead><tr><th>MEMBER</th><th>UPLOAD FILE</th><th>VERIFICATION</th><th v-if="canEdit"></th></tr></thead>
            <tbody><tr v-for="contact in listMembers" :key="contact.id"><td>{{ contact.email }}</td><td>{{ contact.sourceImport?.filename || "Not recorded" }}</td><td>{{ verificationLabel(contact.verificationStatus) }}</td><td v-if="canEdit"><button class="danger-action" type="button" @click="removeMember(contact)">Remove</button></td></tr></tbody>
          </table>
        </div>
        <div v-else class="contacts-empty">This list has no members yet.</div>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
.contacts-page { display: grid; gap: 15px; }
.contacts-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; margin-bottom: 2px; }
.contacts-heading h1 { margin-bottom: 6px; font: 700 25px Manrope,sans-serif; letter-spacing: -.8px; }
.contacts-heading p:not(.contacts-eyebrow) { margin: 0; color: var(--muted); font-size: 11px; }
.contacts-heading-actions { display: flex; flex-wrap: wrap; gap: 7px; }
.contacts-eyebrow { margin-bottom: 7px; color: #a1a0aa; font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.contacts-primary,.contacts-secondary { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 34px; padding: 0 12px; border: 1px solid transparent; border-radius: 7px; font: inherit; font-size: 10px; font-weight: 600; cursor: pointer; }
.contacts-primary { background: var(--purple); color: white; }
.contacts-secondary { border-color: var(--line); background: var(--surface); color: var(--ink); }
.contacts-primary:disabled,.contacts-secondary:disabled { opacity: .55; cursor: not-allowed; }
.contacts-tabs { display: flex; gap: 5px; padding: 4px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.contacts-tabs button { display: flex; align-items: center; gap: 7px; min-height: 32px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font: inherit; font-size: 10px; cursor: pointer; }
.contacts-tabs button.active { background: var(--purple-pale); color: var(--purple); font-weight: 600; }
.contacts-card { display: grid; gap: 13px; padding: 17px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.contacts-card h2 { margin: 0; font: 700 13px Manrope,sans-serif; }
.contacts-card p { margin: 4px 0 0; color: var(--muted); font-size: 10px; line-height: 1.6; }
.contacts-form-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px 14px; }
.contacts-form-grid label,.segment-filters label,.membership-search label { display: grid; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 600; }
.contacts-form-grid .consent-grant span { display: flex; align-items: center; gap: 8px; }
.contacts-form-grid .consent-grant input { width: auto; height: auto; accent-color: var(--purple); }
.contacts-form-grid input,.contacts-form-grid select,.contacts-form-grid textarea,.segment-filters input,.segment-filters select,.membership-search input,.suppression-form select { width: 100%; min-width: 0; height: 35px; padding: 0 9px; border: 1px solid var(--line); border-radius: 6px; outline: none; background: var(--surface); color: var(--ink); font: inherit; font-size: 10px; }
.contacts-form-grid textarea { height: auto; padding: 8px; resize: vertical; font-family: monospace; }
.contacts-form-grid input:focus,.contacts-form-grid select:focus,.contacts-form-grid textarea:focus,.segment-filters input:focus,.segment-filters select:focus,.membership-search input:focus { border-color: var(--purple); }
.wide-field { grid-column: 1 / -1; }
.contacts-help { color: var(--muted); font-size: 9px !important; }
.segment-heading,.contacts-panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.segment-heading > svg { color: var(--purple); }
.segment-filters { display: grid; grid-template-columns: 1.3fr 1fr 1fr 1fr 1fr auto; align-items: end; gap: 9px; }
.segment-filters button { min-width: 90px; }
.contact-total { display: grid; place-items: center; min-width: 27px; height: 27px; padding: 0 7px; border-radius: 14px; background: var(--purple-pale); color: var(--purple); font-size: 10px; font-weight: 700; }
.contacts-table-panel { padding: 0; overflow: hidden; gap: 0; }
.contacts-panel-heading { padding: 14px 16px; }
.contacts-panel-heading p { margin-top: 3px; }
.contacts-table-wrap,.candidate-table-wrap,.members-table-wrap { overflow-x: auto; }
.contacts-table-wrap table,.candidate-table-wrap table,.members-table-wrap table { width: 100%; border-collapse: collapse; text-align: left; white-space: nowrap; }
.contacts-table-wrap thead,.candidate-table-wrap thead,.members-table-wrap thead { background: var(--soft); }
.contacts-table-wrap th,.candidate-table-wrap th,.members-table-wrap th { padding: 9px 13px; color: #a09fab; font-size: 8px; font-weight: 700; letter-spacing: .7px; }
.contacts-table-wrap td,.candidate-table-wrap td,.members-table-wrap td { padding: 10px 13px; border-top: 1px solid var(--line); color: var(--muted); font-size: 10px; }
.contacts-table-wrap td strong { color: var(--ink); font-weight: 600; }
.contact-actions { display: flex; gap: 9px; }
.contact-actions button,.danger-action { padding: 0; border: 0; background: transparent; color: var(--purple); font: inherit; font-size: 9px; cursor: pointer; }
.contact-actions .danger-action,.danger-action { color: #b34a48; }
.verification-badge,.suppression-badge { display: inline-flex; padding: 4px 7px; border-radius: 10px; background: var(--soft); color: var(--muted); font-size: 9px; text-transform: capitalize; }
.verification-badge.valid,.suppression-badge { background: #eaf7f0; color: #348962; }
.verification-badge.invalid,.suppression-badge.suppressed { background: #fff0ef; color: #b34a48; }
.verification-badge.risky,.verification-badge.disposable,.verification-badge.role_based,.verification-badge.catch_all { background: #fff4e5; color: #a66a1e; }
.verification-badge.unknown { background: var(--soft); color: var(--muted); }
.contacts-empty { display: grid; place-items: center; min-height: 72px; padding: 12px; color: var(--muted); font-size: 10px; text-align: center; }
.contacts-pagination { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 9px; }
.contacts-pagination > div { display: flex; gap: 6px; }
.contacts-pagination button { padding: 5px 8px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); font: inherit; cursor: pointer; }
.contacts-pagination button:disabled { opacity: .5; cursor: default; }
.contacts-list-heading-actions { display: flex; align-items: center; gap: 10px; }
.contacts-modal { width: min(560px,calc(100vw - 32px)); max-height: min(90vh,760px); overflow-y: auto; padding: 20px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--ink); box-shadow: 0 20px 70px #17172738; }
.membership-modal { width: min(760px,calc(100vw - 32px)); }
.contacts-modal::backdrop { background: #17172780; backdrop-filter: blur(2px); }
.contacts-modal-form { display: grid; gap: 15px; }
.contacts-modal-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 15px; }
.contacts-modal-heading h2 { margin: 0; font: 700 17px Manrope,sans-serif; }
.contacts-modal-heading p { margin: 5px 0 0; color: var(--muted); font-size: 11px; }
.contacts-modal-close { display: grid; place-items: center; flex: 0 0 30px; width: 30px; height: 30px; margin: -4px -4px 0 0; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
.contacts-modal-close:hover { background: var(--soft); color: var(--ink); }
.contacts-modal-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px; }
.list-select-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 9px; }
.list-select-card { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 11px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); text-align: left; cursor: pointer; }
.list-select-card.selected { border-color: var(--purple); background: var(--purple-pale); }
.list-select-icon { display: grid; place-items: center; flex: 0 0 30px; width: 30px; height: 30px; border-radius: 7px; background: var(--soft); color: var(--purple); }
.list-select-copy { display: grid; gap: 4px; min-width: 0; flex: 1; }
.list-select-copy strong { color: var(--ink); font-size: 10px; }
.list-select-copy small { overflow: hidden; color: var(--muted); font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
.list-delete { display: grid; place-items: center; padding: 5px; color: #b34a48; }
.membership-add { display: grid; gap: 9px; }
.membership-search { display: flex; align-items: end; gap: 9px; }
.membership-search label { flex: 1; }
.candidate-table-wrap { max-height: 250px; border: 1px solid var(--line); border-radius: 6px; }
.candidate-table-wrap input[type="checkbox"] { accent-color: var(--purple); }
.import-panel { width: 100%; justify-items: start; max-width: none; padding: 23px; }
.import-icon { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 9px; background: var(--purple-pale); color: var(--purple); }
.import-panel > p { max-width: 610px; margin: -7px 0 0; }
.import-panel code { padding: 1px 4px; border-radius: 4px; background: var(--soft); color: var(--purple); }
.file-picker { display: flex; align-items: center; width: min(100%,500px); min-height: 55px; padding: 8px 11px; border: 1px dashed var(--line); border-radius: 7px; color: var(--muted); font-size: 10px; cursor: pointer; }
.file-picker input { max-width: 100%; font: inherit; }
.import-summary { display: grid; gap: 6px; width: 100%; padding: 11px; border-radius: 7px; background: var(--soft); color: var(--muted); font-size: 10px; }
.import-summary strong { color: var(--ink); }
.import-summary ul { display: grid; gap: 4px; max-height: 160px; overflow: auto; margin: 4px 0; padding-left: 19px; }
.import-history-error { display: block; max-width: 360px; margin-top: 4px; color: #b34a48; white-space: normal; }
.import-history-status { padding: 4px 7px; border-radius: 10px; background: #eaf7f0; color: #348962; font-size: 9px; text-transform: capitalize; }
.import-history-status.failed { background: #fff0ef; color: #b34a48; }
.suppression-form > div:first-child { margin-bottom: 1px; }
.verification-policy { grid-template-columns: auto minmax(0,1fr); align-items: start; }
.verification-policy .import-icon { width: 34px; height: 34px; }
.verification-summary-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(125px,1fr)); gap: 9px; }
.verification-summary-grid article { display: grid; gap: 5px; padding: 11px; border-radius: 7px; background: var(--soft); }
.verification-summary-grid span { color: var(--muted); font-size: 9px; }
.verification-summary-grid strong { color: var(--ink); font: 700 17px Manrope,sans-serif; }
.verification-settings { grid-template-columns: minmax(0,1fr) minmax(150px,220px) auto; align-items: end; }
.verification-settings label { display: grid; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 600; }
.verification-settings input { width: 100%; height: 35px; padding: 0 9px; border: 1px solid var(--line); border-radius: 6px; outline: none; background: var(--surface); color: var(--ink); font: inherit; font-size: 10px; }
.verification-settings input:focus { border-color: var(--purple); }
.verification-job-list { display: grid; gap: 10px; }
.verification-job { display: grid; gap: 11px; padding: 13px; border: 1px solid var(--line); border-radius: 8px; }
.verification-job > header,.verification-job > footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.verification-job > header > div { display: grid; gap: 4px; }
.verification-job > header strong { color: var(--ink); font-size: 10px; }
.verification-job small,.verification-job > footer > span { color: var(--muted); font-size: 9px; }
.job-status { padding: 4px 7px; border-radius: 10px; background: var(--soft); color: var(--muted); font-size: 8px; font-weight: 700; text-transform: uppercase; }
.job-status.running { background: var(--purple-pale); color: var(--purple); }
.job-status.completed { background: #eaf7f0; color: #348962; }
.job-status.failed { background: #fff0ef; color: #b34a48; }
.verification-progress-copy { display: flex; justify-content: space-between; color: var(--muted); font-size: 9px; }
.verification-progress-copy strong { color: var(--ink); }
.verification-progress { width: 100%; height: 6px; overflow: hidden; border: 0; border-radius: 4px; accent-color: var(--purple); }
.verification-progress::-webkit-progress-bar { border-radius: 4px; background: var(--soft); }
.verification-progress::-webkit-progress-value { border-radius: 4px; background: var(--purple); }
.verification-progress::-moz-progress-bar { border-radius: 4px; background: var(--purple); }
.verification-stats { display: flex; flex-wrap: wrap; gap: 8px 14px; color: var(--muted); font-size: 9px; }
.verification-stats span { display: inline-flex; align-items: center; gap: 4px; }
.verification-stats b { color: var(--ink); font-weight: 700; }
.verification-stats i { width: 6px; height: 6px; border-radius: 50%; background: #92919c; }
.verification-stats .valid-dot { background: #348962; }
.verification-stats .invalid-dot { background: #b34a48; }
.verification-stats .risky-dot { background: #c1883d; }
.verification-stats .unknown-dot { background: #92919c; }
.verification-error { padding: 8px; border-radius: 6px; background: #fff0ef; color: #b34a48 !important; }
.verification-job > footer { padding-top: 9px; border-top: 1px solid var(--line); }
.verification-job > footer button { min-height: 29px; }
@media (max-width: 1050px) {
  .segment-filters { grid-template-columns: repeat(3,minmax(0,1fr)); }
}
@media (max-width: 700px) {
  .contacts-heading { align-items: flex-start; flex-direction: column; }
  .contacts-heading-actions { width: 100%; }
  .contacts-tabs { overflow-x: auto; }
  .contacts-tabs button { flex: 0 0 auto; }
  .contacts-form-grid,.list-select-grid { grid-template-columns: 1fr; }
  .verification-settings { grid-template-columns: 1fr; align-items: stretch; }
  .segment-filters { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .contacts-list-heading-actions { gap: 6px; }
  .membership-search { align-items: stretch; flex-direction: column; }
}
</style>
