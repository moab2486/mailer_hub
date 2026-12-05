<script setup lang="ts">
import { onMounted, reactive, ref, watch } from "vue";
import {
  LockKeyhole,
  Mail,
  Pencil,
  Plus,
  Send,
  Server,
  Trash2,
  X,
} from "@lucide/vue";
import { apiRequest } from "../api";
import AlertModal from "./AlertModal.vue";

interface SmtpTest {
  id: string;
  type: "CONNECTION" | "EMAIL";
  status: "SUCCEEDED" | "FAILED";
  recipient: string | null;
  errorCategory: string | null;
  durationMs: number;
  createdAt: string;
}

interface SmtpConfiguration {
  id: string;
  name: string;
  host: string;
  port: number;
  secure: boolean;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
  connectionTimeoutSeconds: number;
  isEnabled: boolean;
  isDefault: boolean;
  senderDomainVerifiedAt: string | null;
  authConfigured: boolean;
  dailySendLimit: number;
  monthlySendLimit: number;
  messagesPerSecond: number;
  usage: {
    dailySent: number;
    dailyReserved: number;
    monthlySent: number;
    monthlyReserved: number;
  };
  createdAt: string;
  updatedAt: string;
  latestTest: SmtpTest | null;
}

interface SmtpForm {
  name: string;
  host: string;
  port: number;
  secure: boolean;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  connectionTimeoutSeconds: number;
  isEnabled: boolean;
  isDefault: boolean;
  dailySendLimit: number;
  monthlySendLimit: number;
  messagesPerSecond: number;
}

interface DomainCheck {
  status: string;
  recordName: string;
  records: string[];
  message: string;
}

interface DomainReport {
  domain: string;
  checkedAt: string;
  spf: DomainCheck;
  dkim: DomainCheck;
  dmarc: DomainCheck;
}

interface SenderDomainChallenge {
  domain: string;
  recordName: string;
  recordType: "TXT";
  recordValue: string;
  expiresAt: string;
}

const props = defineProps<{ organizationId: string }>();
const configurations = ref<SmtpConfiguration[]>([]);
const loading = ref(false);
const saving = ref(false);
const createFormOpen = ref(false);
const testingId = ref("");
const updatingId = ref("");
const emailTestId = ref("");
const testRecipient = ref("");
const editingId = ref("");
const existingCredentials = ref(false);
const authMethod = ref<"NONE" | "PASSWORD">("NONE");
const authUsername = ref("");
const authPassword = ref("");
const notice = ref<{ kind: "success" | "error"; text: string } | null>(null);
const domainCheckingId = ref("");
const domainDiagnosticId = ref("");
const dkimSelectors = reactive<Record<string, string>>({});
const domainReports = reactive<Record<string, DomainReport>>({});
const senderChallenges = reactive<Record<string, SenderDomainChallenge>>({});
const senderVerificationId = ref("");

const form = reactive<SmtpForm>({
  name: "",
  host: "",
  port: 587,
  secure: false,
  fromEmail: "",
  fromName: "",
  replyTo: "",
  connectionTimeoutSeconds: 8,
  isEnabled: true,
  isDefault: false,
  dailySendLimit: 0,
  monthlySendLimit: 0,
  messagesPerSecond: 5,
});

function resetForm() {
  Object.assign(form, {
    name: "",
    host: "",
    port: 587,
    secure: false,
    fromEmail: "",
    fromName: "",
    replyTo: "",
    connectionTimeoutSeconds: 8,
    isEnabled: true,
    isDefault: false,
    dailySendLimit: 0,
    monthlySendLimit: 0,
    messagesPerSecond: 5,
  });
  editingId.value = "";
  createFormOpen.value = false;
  existingCredentials.value = false;
  authMethod.value = "NONE";
}

function onEnabledChange() {
  if (!form.isEnabled) form.isDefault = false;
}

function onAuthMethodChange() {
  if (authMethod.value === "NONE") {
    authUsername.value = "";
    authPassword.value = "";
  }
}

function showNotice(kind: "success" | "error", text: string) {
  notice.value = { kind, text };
}

async function loadConfigurations() {
  loading.value = true;
  try {
    configurations.value = await apiRequest<SmtpConfiguration[]>("/api/smtp-configurations", {
      organizationId: props.organizationId,
    });
    if (configurations.value.length === 0 && !editingId.value) {
      form.isDefault = true;
      createFormOpen.value = true;
    }
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not load SMTP accounts");
  } finally {
    loading.value = false;
  }
}

function editConfiguration(configuration: SmtpConfiguration) {
  createFormOpen.value = false;
  editingId.value = configuration.id;
  Object.assign(form, {
    name: configuration.name,
    host: configuration.host,
    port: configuration.port,
    secure: configuration.secure,
    fromEmail: configuration.fromEmail,
    fromName: configuration.fromName ?? "",
    replyTo: configuration.replyTo ?? "",
    connectionTimeoutSeconds: configuration.connectionTimeoutSeconds,
    isEnabled: configuration.isEnabled,
    isDefault: configuration.isDefault,
    dailySendLimit: configuration.dailySendLimit,
    monthlySendLimit: configuration.monthlySendLimit,
    messagesPerSecond: configuration.messagesPerSecond,
  });
  existingCredentials.value = configuration.authConfigured;
  authMethod.value = configuration.authConfigured ? "PASSWORD" : "NONE";
  authUsername.value = "";
  authPassword.value = "";
  notice.value = null;
}

async function saveConfiguration() {
  saving.value = true;
  notice.value = null;
  try {
    let auth: { username: string; password: string } | null | undefined;
    if (authMethod.value === "NONE") {
      if (editingId.value && existingCredentials.value) auth = null;
    } else {
      if (authUsername.value || authPassword.value) {
        if (!authUsername.value || !authPassword.value) {
          throw new Error("Enter both a username and password to configure SMTP authentication.");
        }
        auth = { username: authUsername.value, password: authPassword.value };
      } else if (!existingCredentials.value) {
        throw new Error("Enter a username and password to configure SMTP authentication.");
      }
    }

    const body = {
      ...form,
      fromName: form.fromName || null,
      ...(auth === undefined ? {} : { auth }),
    };
    await apiRequest<SmtpConfiguration>(
      editingId.value
        ? `/api/smtp-configurations/${editingId.value}`
        : "/api/smtp-configurations",
      {
        method: editingId.value ? "PATCH" : "POST",
        body,
        organizationId: props.organizationId,
      },
    );
    showNotice("success", editingId.value ? "SMTP account updated." : "SMTP account added.");
    resetForm();
    await loadConfigurations();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not save SMTP account");
  } finally {
    saving.value = false;
  }
}

async function updateConfigurationState(configuration: SmtpConfiguration, update: { isEnabled?: boolean; isDefault?: boolean }) {
  updatingId.value = configuration.id;
  notice.value = null;
  try {
    await apiRequest<SmtpConfiguration>(`/api/smtp-configurations/${configuration.id}`, {
      method: "PATCH",
      body: update,
      organizationId: props.organizationId,
    });
    showNotice("success", update.isDefault ? "Default SMTP account updated." : `SMTP account ${update.isEnabled ? "enabled" : "disabled"}.`);
    await loadConfigurations();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not update SMTP account");
  } finally {
    updatingId.value = "";
  }
}

async function deleteConfiguration(configuration: SmtpConfiguration) {
  if (!window.confirm(`Delete "${configuration.name}" and its stored credentials?`)) return;
  try {
    await apiRequest<void>(`/api/smtp-configurations/${configuration.id}`, {
      method: "DELETE",
      organizationId: props.organizationId,
    });
    showNotice("success", "SMTP account deleted.");
    if (editingId.value === configuration.id) resetForm();
    await loadConfigurations();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not delete SMTP account");
  }
}

async function testConnection(configuration: SmtpConfiguration) {
  testingId.value = configuration.id;
  notice.value = null;
  try {
    const result = await apiRequest<{ status: string; message: string }>(
      `/api/smtp-configurations/${configuration.id}/test-connection`,
      { method: "POST", organizationId: props.organizationId },
    );
    showNotice(result.status === "SUCCEEDED" ? "success" : "error", result.message);
    await loadConfigurations();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "SMTP connection test failed");
  } finally {
    testingId.value = "";
  }
}

async function sendTestEmail(configuration: SmtpConfiguration) {
  testingId.value = configuration.id;
  notice.value = null;
  try {
    const result = await apiRequest<{ status: string; message: string }>(
      `/api/smtp-configurations/${configuration.id}/test-email`,
      {
        method: "POST",
        body: { recipient: testRecipient.value },
        organizationId: props.organizationId,
      },
    );
    showNotice(result.status === "SUCCEEDED" ? "success" : "error", result.message);
    if (result.status === "SUCCEEDED") {
      emailTestId.value = "";
      testRecipient.value = "";
    }
    await loadConfigurations();
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not send test email");
  } finally {
    testingId.value = "";
  }
}

function domainChecks(report: DomainReport) {
  return [
    { label: "SPF", ...report.spf },
    { label: "DKIM", ...report.dkim },
    { label: "DMARC", ...report.dmarc },
  ];
}

async function checkSenderDomain(configuration: SmtpConfiguration) {
  domainCheckingId.value = configuration.id;
  notice.value = null;
  try {
    domainReports[configuration.id] = await apiRequest<DomainReport>(
      `/api/smtp-configurations/${configuration.id}/domain-diagnostics`,
      {
        method: "POST",
        body: { dkimSelector: dkimSelectors[configuration.id] || undefined },
        organizationId: props.organizationId,
      },
    );
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not check sender-domain DNS");
  } finally {
    domainCheckingId.value = "";
  }
}

async function startSenderDomainVerification(configuration: SmtpConfiguration) {
  senderVerificationId.value = configuration.id;
  notice.value = null;
  try {
    senderChallenges[configuration.id] = await apiRequest<SenderDomainChallenge>(
      `/api/smtp-configurations/${configuration.id}/sender-domain-verification`,
      { method: "POST", body: {}, organizationId: props.organizationId },
    );
    showNotice("success", "Publish the TXT record below, then confirm verification.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Could not start sender-domain verification");
  } finally {
    senderVerificationId.value = "";
  }
}

async function confirmSenderDomainVerification(configuration: SmtpConfiguration) {
  senderVerificationId.value = configuration.id;
  notice.value = null;
  try {
    await apiRequest<{ verified: boolean; verifiedAt: string }>(
      `/api/smtp-configurations/${configuration.id}/sender-domain-verification/confirm`,
      { method: "POST", body: {}, organizationId: props.organizationId },
    );
    delete senderChallenges[configuration.id];
    await loadConfigurations();
    showNotice("success", "Sender domain verified. This confirmation expires if the sender email domain changes.");
  } catch (error) {
    showNotice("error", error instanceof Error ? error.message : "Sender-domain TXT record is not ready yet");
  } finally {
    senderVerificationId.value = "";
  }
}

onMounted(loadConfigurations);
watch(() => props.organizationId, () => {
  resetForm();
  void loadConfigurations();
});
</script>

<template>
  <section class="smtp-page">
    <header class="smtp-page-heading">
      <div>
        <p class="smtp-eyebrow">DELIVERY SETTINGS</p>
        <h1>SMTP accounts</h1>
        <p class="smtp-subtitle">Connect and test the mail servers your organization sends from.</p>
      </div>
      <button class="smtp-primary" type="button" @click="editingId ? resetForm() : (createFormOpen = !createFormOpen)">
        <X v-if="editingId" :size="16" />
        <X v-else-if="createFormOpen" :size="16" />
        <Plus v-else :size="16" />
        {{ editingId || createFormOpen ? "Cancel" : "Add SMTP account" }}
      </button>
    </header>

    <AlertModal
      v-if="notice"
      :message="notice.text"
      :kind="notice.kind"
      @dismiss="notice = null"
    />

    <form v-if="createFormOpen || editingId" class="smtp-form" @submit.prevent="saveConfiguration">
      <h2><component :is="editingId ? Pencil : Server" :size="17" /> {{ editingId ? "Edit SMTP account" : configurations.length ? "Add SMTP account" : "Add your first SMTP account" }}</h2>
      <p v-if="!editingId" class="smtp-form-intro">Credentials are encrypted before they are stored and are never shown again.</p>
      <div class="smtp-form-grid">
        <label>Account name<input v-model="form.name" required maxlength="120" placeholder="Marketing mail" /></label>
        <label>SMTP host<input v-model="form.host" required maxlength="253" placeholder="smtp.example.com" autocomplete="off" /></label>
        <label>Port<input v-model.number="form.port" type="number" min="1" max="65535" required /></label>
        <label>Encryption method
          <select v-model="form.secure">
            <option :value="false">STARTTLS (recommended)</option>
            <option :value="true">Implicit TLS (usually port 465)</option>
          </select>
        </label>
        <label>Sender email<input v-model="form.fromEmail" type="email" required maxlength="320" placeholder="hello@example.com" /></label>
        <label>Sender display name<input v-model="form.fromName" maxlength="120" placeholder="Your organization" /></label>
        <label>Reply-to address<input v-model="form.replyTo" type="email" maxlength="320" placeholder="Optional" /></label>
        <label>Connection timeout <span class="optional-label">seconds · 1–25</span><input v-model.number="form.connectionTimeoutSeconds" type="number" min="1" max="25" required /></label>
        <label>Authentication method
          <select v-model="authMethod" @change="onAuthMethodChange">
            <option value="NONE">No authentication</option>
            <option value="PASSWORD">Username and password</option>
          </select>
        </label>
        <label v-if="authMethod === 'PASSWORD'">SMTP username<input v-model="authUsername" autocomplete="off" :placeholder="existingCredentials ? 'Leave blank to keep saved username' : 'Username'" /></label>
        <label v-if="authMethod === 'PASSWORD'">Password / application password<input v-model="authPassword" type="password" autocomplete="new-password" :placeholder="existingCredentials ? 'Leave blank to keep saved password' : 'Password'" /></label>
        <label>Daily campaign-send limit <span class="optional-label">0 = unlimited</span><input v-model.number="form.dailySendLimit" type="number" min="0" max="1000000000" required /></label>
        <label>Monthly campaign-send limit <span class="optional-label">0 = unlimited</span><input v-model.number="form.monthlySendLimit" type="number" min="0" max="1000000000" required /></label>
        <label>Campaign rate limit <span class="optional-label">emails per second · 1–5</span><input v-model.number="form.messagesPerSecond" type="number" min="1" max="5" required /></label>
      </div>
      <div class="smtp-flags">
        <label><input v-model="form.isEnabled" type="checkbox" @change="onEnabledChange" /> Enabled</label>
        <label><input v-model="form.isDefault" type="checkbox" :disabled="!form.isEnabled" /> Default SMTP account</label>
      </div>
      <p class="smtp-security-note"><LockKeyhole :size="14" /> Credentials are encrypted at rest. Saved passwords cannot be viewed; leave both fields blank to keep them.</p>
      <button class="smtp-primary" type="submit" :disabled="saving">{{ saving ? "Saving…" : editingId ? "Save changes" : "Save SMTP account" }}</button>
    </form>

    <div v-if="!configurations.length && !loading && !editingId && !createFormOpen" class="smtp-empty">
      <Mail :size="18" />
      <span>Your SMTP account will appear here after you add it.</span>
    </div>

    <div v-if="loading && !configurations.length" class="smtp-loading">Loading SMTP accounts…</div>
    <div v-else-if="configurations.length" class="smtp-account-list">
      <article v-for="configuration in configurations" :key="configuration.id" class="smtp-account-card">
        <div class="smtp-account-main">
          <div class="smtp-account-icon"><Server :size="17" /></div>
          <div class="smtp-account-info">
            <div class="smtp-account-title">
              <h2>{{ configuration.name }}</h2>
              <span class="smtp-state-badge" :class="{ disabled: !configuration.isEnabled }">{{ configuration.isEnabled ? "Enabled" : "Disabled" }}</span>
              <span v-if="configuration.isDefault" class="smtp-default-badge">Default</span>
              <span class="smtp-sender-badge" :class="{ verified: configuration.senderDomainVerifiedAt }">
                {{ configuration.senderDomainVerifiedAt ? "Sender domain verified" : "Sender domain unverified" }}
              </span>
              <span v-if="configuration.latestTest" class="smtp-test-badge" :class="configuration.latestTest.status.toLowerCase()">
                <i></i>{{ configuration.latestTest.status === "SUCCEEDED" ? "Test passed" : "Test failed" }}
              </span>
            </div>
            <p>{{ configuration.host }}:{{ configuration.port }} <span>·</span> {{ configuration.secure ? "Implicit TLS" : "STARTTLS" }} <span>·</span> {{ configuration.connectionTimeoutSeconds }}s timeout</p>
            <small>Campaign rate: {{ configuration.messagesPerSecond }} emails per second</small>
            <small>From {{ configuration.fromName ? `${configuration.fromName} <${configuration.fromEmail}>` : configuration.fromEmail }}</small>
            <small v-if="configuration.replyTo">Reply-to {{ configuration.replyTo }}</small>
            <small class="smtp-credential-state">
              <LockKeyhole :size="12" />
              {{ configuration.authConfigured ? "Credentials encrypted and saved" : "No authentication configured" }}
            </small>
            <small>
              Campaign sends today: {{ configuration.usage.dailySent + configuration.usage.dailyReserved }}
              / {{ configuration.dailySendLimit || "unlimited" }} · this month:
              {{ configuration.usage.monthlySent + configuration.usage.monthlyReserved }}
              / {{ configuration.monthlySendLimit || "unlimited" }}
            </small>
            <small v-if="configuration.latestTest" class="smtp-last-test">
              Last {{ configuration.latestTest.type === "EMAIL" ? "email" : "connection" }} test
              {{ new Date(configuration.latestTest.createdAt).toLocaleString() }}
              <template v-if="configuration.latestTest.errorCategory"> · {{ configuration.latestTest.errorCategory.replaceAll("_", " ") }}</template>
            </small>
          </div>
        </div>
        <div class="smtp-account-actions">
          <button type="button" class="smtp-secondary" :disabled="updatingId === configuration.id" @click="updateConfigurationState(configuration, { isEnabled: !configuration.isEnabled })">
            {{ updatingId === configuration.id ? "Updating…" : configuration.isEnabled ? "Disable" : "Enable" }}
          </button>
          <button v-if="!configuration.isDefault" type="button" class="smtp-secondary" :disabled="updatingId === configuration.id || !configuration.isEnabled" @click="updateConfigurationState(configuration, { isDefault: true })">
            Set as default
          </button>
          <button type="button" class="smtp-secondary" :disabled="testingId === configuration.id" @click="testConnection(configuration)">
            {{ testingId === configuration.id ? "Testing…" : "Test connection" }}
          </button>
          <button type="button" class="smtp-secondary" :disabled="testingId === configuration.id || !configuration.isEnabled" @click="emailTestId = emailTestId === configuration.id ? '' : configuration.id">
            <Send :size="14" /> Test email
          </button>
          <button type="button" class="smtp-secondary" :disabled="domainCheckingId === configuration.id" @click="domainDiagnosticId = domainDiagnosticId === configuration.id ? '' : configuration.id">
            {{ domainDiagnosticId === configuration.id ? "Close domain check" : "Check sender domain" }}
          </button>
          <button v-if="!configuration.senderDomainVerifiedAt" type="button" class="smtp-secondary" :disabled="senderVerificationId === configuration.id" @click="startSenderDomainVerification(configuration)">
            {{ senderVerificationId === configuration.id ? "Preparing…" : "Verify identity" }}
          </button>
          <button type="button" class="smtp-icon-button" :aria-label="`Edit ${configuration.name}`" @click="editConfiguration(configuration)"><Pencil :size="15" /></button>
          <button type="button" class="smtp-icon-button danger" :aria-label="`Delete ${configuration.name}`" @click="deleteConfiguration(configuration)"><Trash2 :size="15" /></button>
        </div>
        <form v-if="emailTestId === configuration.id" class="smtp-email-test" @submit.prevent="sendTestEmail(configuration)">
          <label>
            Send a test message to
            <input v-model="testRecipient" type="email" required maxlength="320" placeholder="you@example.com" />
          </label>
          <button class="smtp-primary" type="submit" :disabled="testingId === configuration.id || !testRecipient">
            {{ testingId === configuration.id ? "Sending…" : "Send test" }}
          </button>
        </form>
        <form v-if="domainDiagnosticId === configuration.id" class="smtp-domain-form" @submit.prevent="checkSenderDomain(configuration)">
          <label>
            DKIM selector <span class="optional-label">from your email provider</span>
            <input v-model.trim="dkimSelectors[configuration.id]" maxlength="63" pattern="[A-Za-z0-9_-]+" placeholder="e.g. selector1" />
          </label>
          <button class="smtp-primary" type="submit" :disabled="domainCheckingId === configuration.id">
            {{ domainCheckingId === configuration.id ? "Checking DNS…" : "Run DNS checks" }}
          </button>
          <div v-if="domainReports[configuration.id]" class="smtp-domain-results" aria-live="polite">
            <article v-for="check in domainChecks(domainReports[configuration.id]!)" :key="check.label">
              <div><strong>{{ check.label }}</strong><span class="smtp-domain-badge" :class="check.status">{{ check.status.replaceAll("_", " ") }}</span></div>
              <small>{{ check.recordName }}</small>
              <p>{{ check.message }}</p>
              <code v-for="record in check.records" :key="record">{{ record }}</code>
            </article>
          </div>
          <p class="smtp-domain-disclaimer">DNS checks confirm published records only; they cannot verify provider-side signing keys, SPF authorization coverage, or DMARC alignment.</p>
        </form>
        <div v-if="senderChallenges[configuration.id]" class="smtp-domain-form sender-domain-challenge">
          <h3>Verify {{ senderChallenges[configuration.id]!.domain }}</h3>
          <p>Publish this TXT record in the DNS zone for the sender domain. The challenge expires {{ new Date(senderChallenges[configuration.id]!.expiresAt).toLocaleString() }}.</p>
          <code>{{ senderChallenges[configuration.id]!.recordName }} TXT {{ senderChallenges[configuration.id]!.recordValue }}</code>
          <button class="smtp-primary" type="button" :disabled="senderVerificationId === configuration.id" @click="confirmSenderDomainVerification(configuration)">
            {{ senderVerificationId === configuration.id ? "Checking DNS…" : "Confirm sender-domain verification" }}
          </button>
        </div>
      </article>
    </div>
    <p v-if="!loading && configurations.length" class="smtp-page-footnote">
      Connection and email test outcomes are recorded for this workspace. Test actions are rate-limited.
    </p>
  </section>
</template>

<style scoped>
.smtp-page { display: grid; gap: 18px; }
.smtp-page-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; margin-bottom: 3px; }
.smtp-eyebrow { margin-bottom: 7px; color: #a1a0aa; font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.smtp-page-heading h1 { margin-bottom: 6px; font: 700 25px Manrope,sans-serif; letter-spacing: -.8px; }
.smtp-subtitle { margin: 0; color: var(--muted); font-size: 11px; }
.smtp-primary,.smtp-secondary,.smtp-icon-button { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 34px; padding: 0 12px; border: 1px solid transparent; border-radius: 7px; font: inherit; font-size: 10px; font-weight: 600; cursor: pointer; }
.smtp-primary { background: var(--purple); color: white; }
.smtp-primary:disabled,.smtp-secondary:disabled { opacity: .6; cursor: wait; }
.smtp-secondary { border-color: var(--line); background: var(--surface); color: var(--ink); }
.smtp-secondary:hover,.smtp-icon-button:hover { border-color: var(--purple); color: var(--purple); }
.smtp-icon-button { width: 34px; padding: 0; border-color: var(--line); background: var(--surface); color: var(--muted); }
.smtp-icon-button.danger:hover { border-color: #e48d8d; color: #c44646; }
.smtp-form { display: grid; gap: 15px; padding: 20px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
.smtp-form h2 { display: flex; align-items: center; gap: 8px; margin: 0; font: 700 13px Manrope,sans-serif; }
.smtp-form-intro { margin: -7px 0 0; color: var(--muted); font-size: 10px; }
.smtp-form-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 13px 15px; }
.smtp-form-grid label,.smtp-email-test label { display: grid; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 600; }
.smtp-form-grid input,.smtp-form-grid select,.smtp-email-test input { width: 100%; height: 36px; padding: 0 10px; border: 1px solid var(--line); border-radius: 7px; outline: none; background: var(--surface); color: var(--ink); font: inherit; font-size: 11px; }
.smtp-form-grid input:focus,.smtp-form-grid select:focus,.smtp-email-test input:focus { border-color: var(--purple); }
.smtp-form-grid input::placeholder,.smtp-email-test input::placeholder { color: #aaa9b2; font-weight: 400; }
.optional-label { display: inline; color: var(--muted); font-weight: 400; }
.smtp-security-note { display: flex; align-items: center; gap: 6px; margin: -1px 0 0; color: var(--muted); font-size: 10px; }
.smtp-security-note svg { color: #4aa77e; }
.smtp-flags { display: flex; flex-wrap: wrap; gap: 14px; }
.smtp-flags label { display: inline-flex; align-items: center; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 500; }
.smtp-flags input { accent-color: var(--purple); }
.smtp-empty,.smtp-loading { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 80px; border: 1px dashed var(--line); border-radius: 9px; color: var(--muted); font-size: 10px; }
.smtp-empty svg { color: var(--purple); }
.smtp-account-list { display: grid; gap: 12px; }
.smtp-account-card { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 15px 20px; padding: 17px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.smtp-account-main { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.smtp-account-icon { display: grid; place-items: center; flex: 0 0 33px; width: 33px; height: 33px; border-radius: 8px; background: var(--purple-pale); color: var(--purple); }
.smtp-account-info { display: grid; gap: 5px; min-width: 0; }
.smtp-account-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.smtp-account-title h2 { margin: 0; font: 700 12px Manrope,sans-serif; }
.smtp-state-badge,.smtp-default-badge,.smtp-sender-badge { padding: 4px 7px; border-radius: 12px; background: #eaf7f0; color: #348962; font-size: 8px; font-weight: 700; text-transform: capitalize; }
.smtp-sender-badge:not(.verified) { background: #fff5e8; color: #9a6a22; }
.smtp-state-badge.disabled { background: var(--soft); color: var(--muted); }
.smtp-default-badge { background: var(--purple-pale); color: var(--purple); }
.smtp-account-info p,.smtp-account-info small { margin: 0; color: var(--muted); font-size: 10px; overflow-wrap: anywhere; }
.smtp-account-info p span { padding: 0 3px; color: #b1b0ba; }
.smtp-credential-state { display: flex; align-items: center; gap: 5px; color: #598c72 !important; }
.smtp-last-test { color: var(--muted); }
.smtp-test-badge { display: inline-flex; align-items: center; gap: 5px; padding: 4px 7px; border-radius: 12px; font-size: 9px; font-weight: 600; }
.smtp-test-badge i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.smtp-test-badge.succeeded { background: #eaf7f0; color: #348962; }
.smtp-test-badge.failed { background: #fff0ef; color: #b34a48; }
.smtp-account-actions { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 6px; }
.smtp-email-test { grid-column: 1 / -1; display: flex; align-items: flex-end; gap: 9px; padding: 12px 0 0 45px; border-top: 1px solid var(--line); }
.smtp-domain-form { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(180px,1fr) auto; align-items: end; gap: 10px; padding: 12px 0 0 45px; border-top: 1px solid var(--line); }
.smtp-domain-form label { display: grid; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 600; }
.smtp-domain-form input { width: 100%; height: 34px; padding: 0 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font: inherit; }
.smtp-domain-results { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 8px; }
.sender-domain-challenge { align-items: flex-start; }
.sender-domain-challenge h3,.sender-domain-challenge p { margin: 0; }
.sender-domain-challenge code { width: 100%; padding: 9px; border-radius: 5px; background: var(--soft); color: var(--ink); overflow-wrap: anywhere; }
.smtp-domain-results article { display: grid; align-content: start; gap: 6px; padding: 10px; border: 1px solid var(--line); border-radius: 7px; }
.smtp-domain-results article > div { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 10px; }
.smtp-domain-results small,.smtp-domain-results p { margin: 0; color: var(--muted); font-size: 9px; overflow-wrap: anywhere; }
.smtp-domain-results code { padding: 5px; border-radius: 4px; background: var(--soft); color: var(--ink); font: 8px monospace; overflow-wrap: anywhere; }
.smtp-domain-badge { padding: 3px 6px; border-radius: 10px; background: var(--soft); color: var(--muted); font-size: 8px; text-transform: capitalize; }
.smtp-domain-badge.configured { background: #eaf7f0; color: #348962; }
.smtp-domain-badge.warning { background: #fff6e5; color: #9a6b16; }
.smtp-domain-badge.missing,.smtp-domain-badge.multiple,.smtp-domain-badge.invalid,.smtp-domain-badge.revoked { background: #fff0ef; color: #b34a48; }
.smtp-domain-disclaimer { grid-column: 1 / -1; margin: 0; color: var(--muted); font-size: 9px; }
.smtp-email-test label { flex: 1; }
.smtp-page-footnote { margin: -3px 0 0; color: var(--muted); font-size: 9px; }
@media (max-width: 900px) {
  .smtp-account-card { grid-template-columns: 1fr; }
  .smtp-account-actions { padding-left: 45px; }
}
@media (max-width: 650px) {
  .smtp-page-heading { align-items: flex-start; flex-direction: column; }
  .smtp-form-grid { grid-template-columns: 1fr; }
  .smtp-email-test { align-items: stretch; flex-direction: column; padding-left: 0; }
  .smtp-domain-form { grid-template-columns: 1fr; padding-left: 0; }
  .smtp-domain-results { grid-template-columns: 1fr; }
  .smtp-account-actions { padding-left: 0; }
}
</style>
