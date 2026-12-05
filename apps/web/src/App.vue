<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Activity, ArrowUpRight, Building2, CircleCheck, History, Mail, Moon, Plus, Send, Sun, Users } from "@lucide/vue";
import AuthView from "./components/AuthView.vue";
import CampaignsView from "./components/CampaignsView.vue";
import ContactsView from "./components/ContactsView.vue";
import EmailTemplates from "./components/EmailTemplates.vue";
import AnalyticsView from "./components/AnalyticsView.vue";
import SmtpSettings from "./components/SmtpSettings.vue";
import UnsubscribeView from "./components/UnsubscribeView.vue";
import WorkspaceSettings from "./components/WorkspaceSettings.vue";
import RecentActivity from "./components/RecentActivity.vue";
import AlertModal from "./components/AlertModal.vue";
import { apiRequest, authSession, restoreAuthSession, type AuthSession } from "./api";

const dark = ref(false);
const authReady = ref(false);
const authRestoreError = ref("");
const passwordResetPage = ref(window.location.pathname === "/reset-password");
const activePage = ref<"overview" | "smtp" | "contacts" | "templates" | "campaigns" | "analytics" | "workspace" | "activity">("overview");
const activeOrganizationId = ref("");
const unsubscribeToken = ref(readUnsubscribeToken());
const configuredApiBase = import.meta.env.VITE_API_URL;
const apiBase = (configuredApiBase === undefined ? "http://localhost:3000" : configuredApiBase).replace(/\/+$/, "");
const overviewLoading = ref(false);
const overviewError = ref("");
const overview = ref<{
  summary: {
    accepted: number;
    uniqueOpens: number;
    openRate: number;
    delivered: number;
    deliveryRate: number;
  };
} | null>(null);
const contactTotal = ref<number | null>(null);
const recentCampaigns = ref<Array<{
  id: string;
  name: string;
  status: string;
  totalCount: number;
  sentCount: number;
  audienceLists: Array<{ listId: string; listName: string }>;
}>>([]);
const totalCampaigns = ref(0);
const systemHealth = ref<"checking" | "ok" | "degraded">("checking");
const currentOrganization = computed(() =>
  authSession.value?.organizations.find(({ id }) => id === activeOrganizationId.value),
);
const canViewAuditLog = computed(() => ["OWNER", "ADMIN"].includes(currentOrganization.value?.role ?? ""));
const profileInitials = computed(() =>
  authSession.value?.user.name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "JD",
);
const stats = computed(() => [
  {
    label: "Emails sent",
    value: overviewLoading.value ? "Loading…" : formatCount(overview.value?.summary.accepted),
    caption: "SMTP accepted · last 30 days",
    icon: Send,
    tone: "violet",
  },
  {
    label: "Contacts",
    value: overviewLoading.value ? "Loading…" : formatCount(contactTotal.value ?? undefined),
    caption: "In this organization",
    icon: Users,
    tone: "blue",
  },
  {
    label: "Open rate",
    value: overviewLoading.value ? "Loading…" : formatPercent(overview.value?.summary.openRate),
    caption: "Unique opens · last 30 days",
    icon: Mail,
    tone: "orange",
  },
  {
    label: "Delivery rate",
    value: overviewLoading.value ? "Loading…" : formatPercent(overview.value?.summary.deliveryRate),
    caption: "Provider confirmed · last 30 days",
    icon: CircleCheck,
    tone: "green",
  },
]);

function formatCount(value: number | undefined) {
  return value === undefined ? "—" : value.toLocaleString();
}

function formatPercent(value: number | undefined) {
  return value === undefined ? "—" : `${value.toFixed(1)}%`;
}

function campaignStatusLabel(status: string) {
  return status.charAt(0) + status.slice(1).toLowerCase();
}

let overviewRequest = 0;
async function loadOverview() {
  const organizationId = activeOrganizationId.value;
  const request = ++overviewRequest;
  if (!organizationId) {
    overview.value = null;
    contactTotal.value = null;
    recentCampaigns.value = [];
    totalCampaigns.value = 0;
    overviewLoading.value = false;
    return;
  }

  overviewLoading.value = true;
  overviewError.value = "";
  overview.value = null;
  contactTotal.value = null;
  recentCampaigns.value = [];
  totalCampaigns.value = 0;
  try {
    const [report, contacts, campaigns] = await Promise.all([
      apiRequest<{ summary: NonNullable<typeof overview.value>["summary"] }>(
        "/api/reports/overview?period=30d",
        { organizationId },
      ),
      apiRequest<{ total: number }>("/api/contacts?page=1&pageSize=1", { organizationId }),
      apiRequest<{
        items: NonNullable<typeof recentCampaigns.value>;
        total: number;
      }>("/api/campaigns?page=1&pageSize=3", { organizationId }),
    ]);
    if (request !== overviewRequest) return;
    overview.value = report;
    contactTotal.value = contacts.total;
    recentCampaigns.value = campaigns.items;
    totalCampaigns.value = campaigns.total;
  } catch (error) {
    if (request === overviewRequest) {
      overviewError.value = error instanceof Error ? error.message : "Could not load overview data.";
    }
  } finally {
    if (request === overviewRequest) overviewLoading.value = false;
  }
}

async function loadSystemHealth() {
  try {
    const response = await fetch(`${apiBase}/health`);
    const result = await response.json() as { status?: string };
    systemHealth.value = response.ok && result.status === "ok" ? "ok" : "degraded";
  } catch {
    systemHealth.value = "degraded";
  }
}

let healthTimer: ReturnType<typeof setInterval> | undefined;
onMounted(async () => {
  void loadSystemHealth();
  healthTimer = setInterval(() => void loadSystemHealth(), 30_000);
  try {
    if (!unsubscribeToken.value) authSession.value = await restoreAuthSession();
  } catch (error) {
    authRestoreError.value = error instanceof Error ? error.message : "Unable to restore your session.";
  } finally {
    authReady.value = true;
  }
});
function readUnsubscribeToken() {
  const token = window.location.hash.match(/^#unsubscribe\/([A-Za-z0-9_-]{43})$/)?.[1];
  return token ?? "";
}
function syncUnsubscribeToken() {
  unsubscribeToken.value = readUnsubscribeToken();
}
window.addEventListener("hashchange", syncUnsubscribeToken);
onBeforeUnmount(() => {
  window.removeEventListener("hashchange", syncUnsubscribeToken);
  if (healthTimer) clearInterval(healthTimer);
});
watch(authSession, (session) => {
  activeOrganizationId.value = session?.organizations[0]?.id ?? "";
  activePage.value = "overview";
});
watch([activeOrganizationId, activePage], ([organizationId, page]) => {
  if (page === "overview" && organizationId) void loadOverview();
  else if (!organizationId) void loadOverview();
});

function onAuthenticated(session: AuthSession) {
  authSession.value = session;
}

function onPasswordReset() {
  authSession.value = null;
  passwordResetPage.value = false;
}

function signOut() {
  const session = authSession.value;
  if (session) {
    void fetch(`${apiBase}/api/auth/logout`, {
      method: "POST",
      credentials: "include",
    }).catch(() => undefined);
  }
  authSession.value = null;
}

const toggleTheme = () => {
  dark.value = !dark.value;
  document.documentElement.dataset.theme = dark.value ? "dark" : "light";
  localStorage.setItem("theme", dark.value ? "dark" : "light");
};
const savedTheme = localStorage.getItem("theme");
if (savedTheme === "dark") {
  dark.value = true;
  document.documentElement.dataset.theme = "dark";
}

</script>

<template>
  <UnsubscribeView v-if="unsubscribeToken" :token="unsubscribeToken" />
  <div v-else-if="!authReady" class="session-loading" role="status">Restoring session…</div>
  <AuthView v-else-if="!authSession || passwordResetPage" :restore-error="authRestoreError" @authenticated="onAuthenticated" @password-reset="onPasswordReset" />
  <div v-else class="app-shell">
    <aside class="sidebar">
      <a class="brand" href="#" aria-label="Mailer Hub home">
        <span class="brand-mark"><Send :size="17" /></span>
        <span>mailer<span class="brand-light">hub</span></span>
      </a>
      <div class="workspace-switch">
        <div class="workspace-avatar">{{ currentOrganization?.name.slice(0, 1).toUpperCase() }}</div>
        <select v-model="activeOrganizationId" class="workspace-select" aria-label="Select organization">
          <option v-for="organization in authSession.organizations" :key="organization.id" :value="organization.id">
            {{ organization.name }}
          </option>
        </select>
      </div>
      <p class="nav-label">WORKSPACE</p>
      <nav class="navigation" aria-label="Main navigation">
        <button class="nav-item" :class="{ active: activePage === 'overview' }" type="button" @click="activePage = 'overview'"><Activity :size="17" /> Overview</button>
        <button class="nav-item" :class="{ active: activePage === 'campaigns' }" type="button" @click="activePage = 'campaigns'"><Send :size="17" /> Campaigns</button>
        <button class="nav-item" :class="{ active: activePage === 'contacts' }" type="button" @click="activePage = 'contacts'"><Users :size="17" /> Contacts</button>
      </nav>
      <p class="nav-label second-label">MANAGE</p>
      <nav class="navigation" aria-label="Management navigation">
        <button class="nav-item" :class="{ active: activePage === 'templates' }" type="button" @click="activePage = 'templates'"><Mail :size="17" /> Templates</button>
        <button class="nav-item" :class="{ active: activePage === 'analytics' }" type="button" @click="activePage = 'analytics'"><Activity :size="17" /> Analytics</button>
        <button class="nav-item" :class="{ active: activePage === 'smtp' }" type="button" @click="activePage = 'smtp'"><Send :size="17" /> SMTP accounts</button>
        <button class="nav-item" :class="{ active: activePage === 'workspace' }" type="button" @click="activePage = 'workspace'"><Building2 :size="17" /> Workspace settings</button>
        <button v-if="canViewAuditLog" class="nav-item" :class="{ active: activePage === 'activity' }" type="button" @click="activePage = 'activity'"><History :size="17" /> Recent activity</button>
      </nav>
      <div class="sidebar-bottom">
        <button class="profile-button" type="button" @click="signOut">
          <span class="profile-avatar">{{ profileInitials }}</span>
          <span class="profile-copy"><strong>{{ authSession.user.name }}</strong><small>{{ authSession.user.email }} · Sign out</small></span>
          <span class="chevron">···</span>
        </button>
      </div>
    </aside>

    <main class="main-content">
      <header class="topbar">
        <div class="breadcrumb"><span>Workspace</span><b>/</b><strong>{{ activePage === "smtp" ? "SMTP accounts" : activePage === "contacts" ? "Contacts" : activePage === "templates" ? "Templates" : activePage === "campaigns" ? "Campaigns" : activePage === "analytics" ? "Analytics" : activePage === "workspace" ? "Workspace settings" : activePage === "activity" ? "Recent activity" : "Overview" }}</strong></div>
        <div class="top-actions">
          <span class="status-pill" :class="systemHealth"><span></span>{{ systemHealth === "ok" ? "All systems operational" : systemHealth === "checking" ? "Checking system status" : "System status unavailable" }}</span>
          <button class="theme-button" aria-label="Toggle color theme" @click="toggleTheme">
            <Sun v-if="dark" :size="16" /><Moon v-else :size="16" />
          </button>
          <button class="avatar-button" aria-label="Open account menu">{{ profileInitials }}</button>
        </div>
      </header>

      <section class="page-content">
        <WorkspaceSettings v-if="activePage === 'workspace'" :organization-id="activeOrganizationId" />
        <RecentActivity v-else-if="activePage === 'activity' && canViewAuditLog" :organization-id="activeOrganizationId" />
        <SmtpSettings v-else-if="activePage === 'smtp'" :organization-id="activeOrganizationId" />
        <ContactsView v-else-if="activePage === 'contacts'" :organization-id="activeOrganizationId" />
        <EmailTemplates v-else-if="activePage === 'templates'" :organization-id="activeOrganizationId" />
        <CampaignsView v-else-if="activePage === 'campaigns'" :organization-id="activeOrganizationId" />
        <AnalyticsView v-else-if="activePage === 'analytics'" :organization-id="activeOrganizationId" />
        <template v-else>
        <div class="page-heading">
          <div><p class="eyebrow">YOUR WORKSPACE</p><h1>Good morning, {{ authSession.user.name.split(/\s+/)[0] }} <span>✦</span></h1><p class="heading-subtitle">Here’s what’s happening with your email campaigns.</p></div>
          <button class="primary-button" @click="activePage = 'campaigns'"><Plus :size="17" /> Create campaign</button>
        </div>

        <AlertModal
          v-if="overviewError"
          :message="overviewError"
          action-label="Retry"
          @action="loadOverview"
          @dismiss="overviewError = ''"
        />

        <div class="stats-grid" :aria-busy="overviewLoading">
          <article v-for="stat in stats" :key="stat.label" class="stat-card">
            <div class="stat-top"><span>{{ stat.label }}</span><span class="stat-icon" :class="stat.tone"><component :is="stat.icon" :size="16" /></span></div>
            <div class="stat-value">{{ stat.value }}</div>
            <div class="stat-foot"><span>{{ stat.caption }}</span></div>
          </article>
        </div>

        <section class="campaign-panel">
          <div class="panel-heading">
            <div><h2>Recent campaigns</h2><p>Latest campaign activity in this workspace.</p></div>
            <button class="view-all" @click="activePage = 'campaigns'">View all campaigns <ArrowUpRight :size="15" /></button>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>CAMPAIGN</th><th>RECIPIENTS</th><th>SMTP ACCEPTED</th><th>STATUS</th></tr></thead>
              <tbody>
                <tr v-if="overviewLoading"><td colspan="4" class="overview-message">Loading recent campaigns…</td></tr>
                <tr v-else-if="overviewError"><td colspan="4" class="overview-message">Campaign data is unavailable.</td></tr>
                <tr v-else-if="recentCampaigns.length === 0"><td colspan="4" class="overview-message">No campaigns yet.</td></tr>
                <tr v-for="campaign in recentCampaigns" :key="campaign.id">
                  <td><div class="campaign-name"><span class="campaign-avatar"><Send :size="15" /></span><div><strong>{{ campaign.name }}</strong><small>{{ campaign.audienceLists.map(({ listName }) => listName).join(", ") || "No audience selected" }}</small></div></div></td>
                  <td class="table-number">{{ campaign.totalCount.toLocaleString() }}</td>
                  <td class="table-number">{{ campaign.sentCount.toLocaleString() }}</td>
                  <td><span class="campaign-status" :class="campaign.status.toLowerCase()"><i></i>{{ campaignStatusLabel(campaign.status) }}</span></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="panel-footer">
            <span v-if="overviewLoading">Loading campaign count…</span>
            <span v-else-if="overviewError">Campaign count unavailable.</span>
            <span v-else>Showing <strong>{{ recentCampaigns.length }}</strong> of <strong>{{ totalCampaigns }}</strong> campaigns</span>
            <button type="button" @click="activePage = 'campaigns'">See all campaigns <ArrowUpRight :size="14" /></button>
          </div>
        </section>
        <footer class="footer-note">Made for thoughtful emails <span>✳</span> <a href="#">Help center</a></footer>
        </template>
      </section>
    </main>
  </div>
</template>
