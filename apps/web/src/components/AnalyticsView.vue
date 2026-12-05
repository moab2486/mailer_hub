<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { apiRequest, downloadApiFile } from "../api";
import AlertModal from "./AlertModal.vue";

type Period = "7d" | "30d" | "90d";
type ReportTab = "overview" | "campaigns" | "smtp";

interface OverviewReport {
  summary: {
    campaigns: number;
    totalRecipients: number;
    queued: number;
    accepted: number;
    failures: number;
    smtpDeferred: number;
    delivered: number;
    hardBounces: number;
    softBounces: number;
    complaints: number;
    uniqueOpens: number;
    uniqueClickers: number;
    unsubscribes: number;
    deliveryRate: number;
    hardBounceRate: number;
    openRate: number;
    clickRate: number;
    unsubscribeRate: number;
    complaintRate: number;
  };
  daily: Array<{ date: string; accepted: number; delivered: number; failed: number }>;
}

interface CampaignMetric {
  recipients: number;
  queued: number;
  failed: number;
  delivered: number;
  deferred: number;
  rejected: number;
  bounced: number;
  hardBounces: number;
  softBounces: number;
  complaints: number;
  unsubscribes: number;
  unknown: number;
  opens: number;
  uniqueOpens: number;
  clicks: number;
  uniqueClickers: number;
  deliveryRate: number;
  bounceRate: number;
  openRate: number;
  clickRate: number;
  unsubscribeRate: number;
  complaintRate: number;
}

interface CampaignReport {
  id: string;
  name: string;
  subject: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  totalCount: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  smtpConfiguration: { name: string } | null;
  metrics: CampaignMetric;
}

interface SmtpReport {
  id: string;
  name: string;
  host: string;
  port: number;
  fromEmail: string;
  metrics: {
    accepted: number;
    deferred: number;
    rejected: number;
    unknown: number;
    throttled: number;
    delivered: number;
    hardBounces: number;
    hardBounceRate: number;
    softBounces: number;
    softBounceRate: number;
    complaints: number;
    complaintRate: number;
    opens: number;
    clicks: number;
    deliveryRate: number;
  };
  responseCodes: Array<{ code: number; attempts: number }>;
  lastConnectionTest: { status: string; createdAt: string; errorCategory: string | null } | null;
}

interface RecipientReport {
  id: string;
  email: string;
  status: string;
  deliveryStatus: string;
  deliveryAttempts: number;
  sentAt: string | null;
  openCount: number;
  clickCount: number;
  failureMessage: string | null;
  smtpAttempts: Array<{
    attemptNumber: number;
    status: string;
    responseCode: number | null;
    errorCategory: string | null;
  }>;
}

interface CampaignLinkReport {
  url: string;
  clicks: number;
  uniqueClickers: number;
}

interface CampaignDetailReport {
  campaign: Omit<CampaignReport, "metrics"> & {
    trackOpens: boolean;
    trackClicks: boolean;
    audienceLists: Array<{ listName: string }>;
  };
  metrics: CampaignMetric | null;
  recipients: RecipientReport[];
  totalRecipients: number;
  page: number;
  pageSize: number;
}

const props = defineProps<{ organizationId: string }>();
const period = ref<Period>("30d");
const tab = ref<ReportTab>("overview");
const loading = ref(false);
const campaignLoading = ref(false);
const error = ref("");
const overview = ref<OverviewReport | null>(null);
const campaigns = ref<CampaignReport[]>([]);
const smtpAccounts = ref<SmtpReport[]>([]);
const campaignTotal = ref(0);
const campaignPage = ref(1);
const selectedCampaignId = ref("");
const comparisonIds = ref<string[]>([]);
const comparisonCampaignCache = ref<Record<string, CampaignReport>>({});
const campaignDetail = ref<CampaignDetailReport | null>(null);
const campaignLinks = ref<CampaignLinkReport[]>([]);
const recipientPage = ref(1);
const exporting = ref("");
let reportRequest = 0;
let detailRequest = 0;

const campaignPageCount = computed(() => Math.max(1, Math.ceil(campaignTotal.value / 25)));
const comparisonCampaigns = computed(() => comparisonIds.value
  .map((id) => comparisonCampaignCache.value[id] ?? campaigns.value.find((campaign) => campaign.id === id))
  .filter((campaign): campaign is CampaignReport => Boolean(campaign)));
const comparisonRateMetrics = computed(() => {
  if (comparisonCampaigns.value.length !== 2) return [];
  const first = comparisonCampaigns.value[0]!;
  const second = comparisonCampaigns.value[1]!;
  return [
    { label: "Delivery", first: first.metrics.deliveryRate, second: second.metrics.deliveryRate },
    { label: "Hard bounce", first: first.metrics.bounceRate, second: second.metrics.bounceRate },
    { label: "Open", first: first.metrics.openRate, second: second.metrics.openRate },
    { label: "Click", first: first.metrics.clickRate, second: second.metrics.clickRate },
    { label: "Unsubscribe", first: first.metrics.unsubscribeRate, second: second.metrics.unsubscribeRate },
    { label: "Complaint", first: first.metrics.complaintRate, second: second.metrics.complaintRate },
  ];
});
const recipientPageCount = computed(() => Math.max(
  1,
  Math.ceil((campaignDetail.value?.totalRecipients ?? 0) / (campaignDetail.value?.pageSize ?? 25)),
));
const recentDays = computed(() => overview.value?.daily.slice(-14) ?? []);
const chartMax = computed(() => Math.max(
  1,
  ...recentDays.value.flatMap(({ accepted, delivered, failed }) => [accepted, delivered, failed]),
));
const exportFormats = ["csv", "xlsx", "pdf"] as const;

function count(value: number | undefined) {
  return (value ?? 0).toLocaleString();
}

function percent(value: number | undefined) {
  return `${(value ?? 0).toFixed(1)}%`;
}

function responseCodeSummary(codes: SmtpReport["responseCodes"]) {
  return codes.length
    ? codes.map(({ code, attempts }) => `${code} × ${count(attempts)}`).join(", ")
    : "No responses";
}

function date(value: string | null | undefined) {
  return value ? new Date(value).toLocaleDateString() : "—";
}

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : "Could not load reports";
}

async function loadReports() {
  if (!props.organizationId) {
    overview.value = null;
    campaigns.value = [];
    smtpAccounts.value = [];
    campaignTotal.value = 0;
    loading.value = false;
    return;
  }
  const request = ++reportRequest;
  loading.value = true;
  error.value = "";
  try {
    const [overviewResult, campaignResult, smtpResult] = await Promise.all([
      apiRequest<OverviewReport>(`/api/reports/overview?period=${period.value}`, {
        organizationId: props.organizationId,
      }),
      apiRequest<{ items: CampaignReport[]; total: number }>(
        `/api/reports/campaigns?period=${period.value}&page=${campaignPage.value}&pageSize=25`,
        { organizationId: props.organizationId },
      ),
      apiRequest<{ items: SmtpReport[] }>(`/api/reports/smtp?period=${period.value}`, {
        organizationId: props.organizationId,
      }),
    ]);
    if (request !== reportRequest) return;
    overview.value = overviewResult;
    campaigns.value = campaignResult.items;
    campaignTotal.value = campaignResult.total;
    smtpAccounts.value = smtpResult.items;
  } catch (cause) {
    if (request === reportRequest) error.value = errorText(cause);
  } finally {
    if (request === reportRequest) loading.value = false;
  }
}

async function loadCampaignDetail() {
  const request = ++detailRequest;
  if (!selectedCampaignId.value || !props.organizationId) {
    campaignDetail.value = null;
    campaignLinks.value = [];
    campaignLoading.value = false;
    return;
  }
  campaignLoading.value = true;
  try {
    const [result, links] = await Promise.all([
      apiRequest<CampaignDetailReport>(
        `/api/reports/campaigns/${selectedCampaignId.value}?page=${recipientPage.value}&pageSize=25`,
        { organizationId: props.organizationId },
      ),
      apiRequest<{ items: CampaignLinkReport[] }>(
        `/api/reports/campaigns/${selectedCampaignId.value}/links`,
        { organizationId: props.organizationId },
      ),
    ]);
    if (request === detailRequest) {
      campaignDetail.value = result;
      campaignLinks.value = links.items;
    }
  } catch (cause) {
    if (request === detailRequest) error.value = errorText(cause);
  } finally {
    if (request === detailRequest) campaignLoading.value = false;
  }
}

function selectCampaign(campaignId: string) {
  selectedCampaignId.value = campaignId;
  campaignLinks.value = [];
  recipientPage.value = 1;
}

function toggleCampaignComparison(campaignId: string) {
  if (comparisonIds.value.includes(campaignId)) {
    comparisonIds.value = comparisonIds.value.filter((id) => id !== campaignId);
    const cache = { ...comparisonCampaignCache.value };
    delete cache[campaignId];
    comparisonCampaignCache.value = cache;
  } else if (comparisonIds.value.length < 2) {
    const campaign = campaigns.value.find(({ id }) => id === campaignId);
    if (!campaign) return;
    comparisonCampaignCache.value = { ...comparisonCampaignCache.value, [campaignId]: campaign };
    comparisonIds.value = [...comparisonIds.value, campaignId];
  }
}

function clearCampaignComparison() {
  comparisonIds.value = [];
  comparisonCampaignCache.value = {};
}

async function exportReport(format: "csv" | "xlsx" | "pdf") {
  if (!selectedCampaignId.value || !props.organizationId) return;
  exporting.value = format;
  error.value = "";
  try {
    await downloadApiFile(
      `/api/reports/campaigns/${selectedCampaignId.value}/export?format=${format}`,
      props.organizationId,
    );
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    exporting.value = "";
  }
}

watch(
  () => [props.organizationId, period.value, campaignPage.value] as const,
  (current, previous) => {
    if (previous && (current[0] !== previous[0] || current[1] !== previous[1])) {
      clearCampaignComparison();
    }
    if (previous && current[0] !== previous[0]) {
      selectedCampaignId.value = "";
      campaignDetail.value = null;
      recipientPage.value = 1;
      campaignPage.value = 1;
    }
    void loadReports();
  },
  { immediate: true },
);
watch(
  () => [selectedCampaignId.value, recipientPage.value, props.organizationId] as const,
  () => void loadCampaignDetail(),
);
</script>

<template>
  <section class="analytics">
    <div class="analytics-heading">
      <div>
        <p class="eyebrow">PERFORMANCE</p>
        <h1>Analytics & reports</h1>
        <p class="heading-subtitle">Delivery, engagement, and sending-account performance.</p>
      </div>
      <label class="period-control">
        <span>Reporting period</span>
        <select v-model="period" aria-label="Reporting period" @change="campaignPage = 1">
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="90d">Last 90 days</option>
        </select>
      </label>
    </div>

    <AlertModal v-if="error" :message="error" @dismiss="error = ''" />
    <p v-if="loading" class="report-message" role="status">Loading report data…</p>

    <nav class="report-tabs" aria-label="Report sections">
      <button :class="{ selected: tab === 'overview' }" type="button" @click="tab = 'overview'">Overview</button>
      <button :class="{ selected: tab === 'campaigns' }" type="button" @click="tab = 'campaigns'">Campaign reports</button>
      <button :class="{ selected: tab === 'smtp' }" type="button" @click="tab = 'smtp'">SMTP performance</button>
    </nav>

    <template v-if="tab === 'overview'">
      <div class="report-stat-grid">
        <article class="report-stat">
          <span>Total recipients</span><strong>{{ count(overview?.summary.totalRecipients) }}</strong>
          <small>{{ count(overview?.summary.campaigns) }} campaigns in this period</small>
        </article>
        <article class="report-stat">
          <span>Queued</span><strong>{{ count(overview?.summary.queued) }}</strong>
          <small>Awaiting processing</small>
        </article>
        <article class="report-stat">
          <span>SMTP accepted</span><strong>{{ count(overview?.summary.accepted) }}</strong>
          <small>Accepted by the configured SMTP servers</small>
        </article>
        <article class="report-stat">
          <span>Delivered</span><strong>{{ count(overview?.summary.delivered) }}</strong>
          <small>{{ percent(overview?.summary.deliveryRate) }} of SMTP accepted</small>
        </article>
        <article class="report-stat">
          <span>Failed</span><strong>{{ count(overview?.summary.failures) }}</strong>
          <small>{{ count(overview?.summary.smtpDeferred) }} temporary SMTP deferrals</small>
        </article>
        <article class="report-stat">
          <span>Hard bounces</span><strong>{{ count(overview?.summary.hardBounces) }}</strong>
          <small>{{ percent(overview?.summary.hardBounceRate) }} hard-bounce rate</small>
        </article>
        <article class="report-stat">
          <span>Soft bounces</span><strong>{{ count(overview?.summary.softBounces) }}</strong>
          <small>Temporary provider-reported failures</small>
        </article>
        <article class="report-stat">
          <span>Unique opens</span><strong>{{ count(overview?.summary.uniqueOpens) }}</strong>
          <small>{{ percent(overview?.summary.openRate) }} open rate</small>
        </article>
        <article class="report-stat">
          <span>Unique clickers</span><strong>{{ count(overview?.summary.uniqueClickers) }}</strong>
          <small>{{ percent(overview?.summary.clickRate) }} click rate</small>
        </article>
        <article class="report-stat">
          <span>Unsubscribes</span><strong>{{ count(overview?.summary.unsubscribes) }}</strong>
          <small>{{ percent(overview?.summary.unsubscribeRate) }} unsubscribe rate</small>
        </article>
        <article class="report-stat">
          <span>Complaints</span><strong>{{ count(overview?.summary.complaints) }}</strong>
          <small>{{ percent(overview?.summary.complaintRate) }} complaint rate</small>
        </article>
      </div>

      <section class="report-panel">
        <div class="report-panel-heading">
          <div><h2>Recent delivery activity</h2><p>Daily accepted sends and delivery confirmations.</p></div>
          <span class="chart-legend"><i></i>Accepted <i class="delivered-legend"></i>Delivered <i class="failed-legend"></i>Failed</span>
        </div>
        <div v-if="recentDays.length" class="daily-chart" role="img" aria-label="Daily accepted sends, delivery confirmations, and failures for the last 14 days">
          <div v-for="day in recentDays" :key="day.date" class="chart-day" :title="`${day.date}: ${day.accepted} accepted, ${day.delivered} delivered, ${day.failed} failed`">
            <div class="chart-bars">
              <i class="accepted-bar" :style="{ height: `${Math.max(2, day.accepted / chartMax * 100)}%` }"></i>
              <i class="delivered-bar" :style="{ height: `${Math.max(2, day.delivered / chartMax * 100)}%` }"></i>
              <i class="failed-bar" :style="{ height: `${Math.max(2, day.failed / chartMax * 100)}%` }"></i>
            </div>
            <small>{{ day.date.slice(5) }}</small>
          </div>
        </div>
        <p v-else class="empty-report">No sending activity in this period yet.</p>
        <p class="privacy-note">Open and click metrics may include automated privacy-proxy or security-scanner activity.</p>
      </section>
    </template>

    <template v-else-if="tab === 'campaigns'">
      <section class="report-panel">
        <div class="report-panel-heading">
          <div><h2>Campaign performance</h2><p>Campaigns created during this period; per-campaign delivery and engagement totals are lifetime. Select one to inspect or export; compare up to two campaigns side by side.</p></div>
          <span class="report-total">{{ count(campaignTotal) }} total</span>
        </div>
        <div class="report-table-wrap">
          <table class="report-table campaign-performance-table">
            <thead><tr><th>CAMPAIGN</th><th>STATUS</th><th>QUEUED</th><th>FAILED</th><th>SMTP ACCEPTED</th><th>DELIVERED</th><th>HARD BOUNCE</th><th>SOFT BOUNCE</th><th>OPEN</th><th>CLICK</th><th>UNSUBSCRIBE</th><th>COMPLAINT</th><th>COMPARE</th></tr></thead>
            <tbody>
              <tr v-for="campaign in campaigns" :key="campaign.id" :class="{ active: selectedCampaignId === campaign.id }">
                <td><button class="campaign-link" type="button" @click="selectCampaign(campaign.id)"><strong>{{ campaign.name }}</strong><small>{{ campaign.subject }}</small></button></td>
                <td><span class="report-status">{{ campaign.status.toLowerCase() }}</span></td>
                <td>{{ count(campaign.metrics.queued) }}</td>
                <td>{{ count(campaign.metrics.failed) }}</td>
                <td>{{ count(campaign.sentCount) }}</td>
                <td>{{ count(campaign.metrics.delivered) }} <small>{{ percent(campaign.metrics.deliveryRate) }}</small></td>
                <td>{{ count(campaign.metrics.hardBounces) }} <small>{{ percent(campaign.metrics.bounceRate) }}</small></td>
                <td>{{ count(campaign.metrics.softBounces) }}</td>
                <td>{{ percent(campaign.metrics.openRate) }}</td>
                <td>{{ percent(campaign.metrics.clickRate) }}</td>
                <td>{{ count(campaign.metrics.unsubscribes) }} <small>{{ percent(campaign.metrics.unsubscribeRate) }}</small></td>
                <td>{{ count(campaign.metrics.complaints) }} <small>{{ percent(campaign.metrics.complaintRate) }}</small></td>
                <td><button
                  type="button"
                  class="compare-toggle"
                  :class="{ selected: comparisonIds.includes(campaign.id) }"
                  :aria-pressed="comparisonIds.includes(campaign.id)"
                  :disabled="comparisonIds.length >= 2 && !comparisonIds.includes(campaign.id)"
                  @click.stop="toggleCampaignComparison(campaign.id)"
                >{{ comparisonIds.includes(campaign.id) ? "Selected" : "Compare" }}</button></td>
              </tr>
              <tr v-if="campaigns.length === 0"><td colspan="13" class="empty-report">No campaigns created during this period.</td></tr>
            </tbody>
          </table>
        </div>
        <div class="report-pagination">
          <span>Page {{ campaignPage }} of {{ campaignPageCount }}</span>
          <div>
            <button type="button" :disabled="campaignPage <= 1 || loading" @click="campaignPage--">Previous</button>
            <button type="button" :disabled="campaignPage >= campaignPageCount || loading" @click="campaignPage++">Next</button>
          </div>
        </div>
      </section>

      <section v-if="comparisonIds.length" class="report-panel comparison-panel">
        <div class="report-panel-heading">
          <div><h2>Historical campaign comparison</h2><p>Select two campaigns in the table to compare their lifetime recipient and delivery performance.</p></div>
          <button type="button" class="clear-comparison" @click="clearCampaignComparison">Clear comparison</button>
        </div>
        <p v-if="comparisonCampaigns.length < 2" class="empty-report">Choose one more campaign to complete the comparison.</p>
        <div v-else class="report-table-wrap">
          <div class="comparison-chart">
            <div v-for="metric in comparisonRateMetrics" :key="metric.label" class="comparison-chart-row">
              <strong>{{ metric.label }}</strong>
              <div>
                <span>{{ comparisonCampaigns[0]!.name }} · {{ percent(metric.first) }}</span>
                <i class="comparison-first-bar"><b :style="{ width: `${Math.min(100, Math.max(0, metric.first))}%` }"></b></i>
              </div>
              <div>
                <span>{{ comparisonCampaigns[1]!.name }} · {{ percent(metric.second) }}</span>
                <i class="comparison-second-bar"><b :style="{ width: `${Math.min(100, Math.max(0, metric.second))}%` }"></b></i>
              </div>
            </div>
          </div>
          <table class="report-table">
            <thead><tr><th>METRIC</th><th>{{ comparisonCampaigns[0]!.name }}</th><th>{{ comparisonCampaigns[1]!.name }}</th></tr></thead>
            <tbody>
              <tr><td>Total recipients</td><td>{{ count(comparisonCampaigns[0]!.metrics.recipients) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.recipients) }}</td></tr>
              <tr><td>Queued</td><td>{{ count(comparisonCampaigns[0]!.metrics.queued) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.queued) }}</td></tr>
              <tr><td>SMTP accepted</td><td>{{ count(comparisonCampaigns[0]!.sentCount) }}</td><td>{{ count(comparisonCampaigns[1]!.sentCount) }}</td></tr>
              <tr><td>Delivered</td><td>{{ count(comparisonCampaigns[0]!.metrics.delivered) }} · {{ percent(comparisonCampaigns[0]!.metrics.deliveryRate) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.delivered) }} · {{ percent(comparisonCampaigns[1]!.metrics.deliveryRate) }}</td></tr>
              <tr><td>Failed</td><td>{{ count(comparisonCampaigns[0]!.metrics.failed) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.failed) }}</td></tr>
              <tr><td>Hard / soft bounces</td><td>{{ count(comparisonCampaigns[0]!.metrics.hardBounces) }} / {{ count(comparisonCampaigns[0]!.metrics.softBounces) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.hardBounces) }} / {{ count(comparisonCampaigns[1]!.metrics.softBounces) }}</td></tr>
              <tr><td>Open / click rate</td><td>{{ percent(comparisonCampaigns[0]!.metrics.openRate) }} / {{ percent(comparisonCampaigns[0]!.metrics.clickRate) }}</td><td>{{ percent(comparisonCampaigns[1]!.metrics.openRate) }} / {{ percent(comparisonCampaigns[1]!.metrics.clickRate) }}</td></tr>
              <tr><td>Unsubscribes / rate</td><td>{{ count(comparisonCampaigns[0]!.metrics.unsubscribes) }} · {{ percent(comparisonCampaigns[0]!.metrics.unsubscribeRate) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.unsubscribes) }} · {{ percent(comparisonCampaigns[1]!.metrics.unsubscribeRate) }}</td></tr>
              <tr><td>Complaints / rate</td><td>{{ count(comparisonCampaigns[0]!.metrics.complaints) }} · {{ percent(comparisonCampaigns[0]!.metrics.complaintRate) }}</td><td>{{ count(comparisonCampaigns[1]!.metrics.complaints) }} · {{ percent(comparisonCampaigns[1]!.metrics.complaintRate) }}</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="selectedCampaignId" class="report-panel detail-panel">
        <div class="report-panel-heading detail-heading">
          <div><h2>{{ campaignDetail?.campaign.name ?? "Campaign details" }}</h2><p>Recipient delivery history and engagement.</p></div>
          <div class="export-actions">
            <button v-for="format in exportFormats" :key="format" type="button" :disabled="!!exporting" @click="exportReport(format)">
              {{ exporting === format ? "Preparing…" : format.toUpperCase() }}
            </button>
          </div>
        </div>
        <p v-if="campaignLoading" class="report-message">Loading campaign details…</p>
        <template v-else-if="campaignDetail">
          <div class="detail-summary">
            <span>SMTP: <strong>{{ campaignDetail.campaign.smtpConfiguration?.name ?? "Removed" }}</strong></span>
            <span>Recipients: <strong>{{ count(campaignDetail.totalRecipients) }}</strong></span>
            <span>Queued: <strong>{{ count(campaignDetail.metrics?.queued) }}</strong></span>
            <span>SMTP accepted: <strong>{{ count(campaignDetail.campaign.sentCount) }}</strong></span>
            <span>Delivered: <strong>{{ count(campaignDetail.metrics?.delivered) }}</strong></span>
            <span>Failed: <strong>{{ count(campaignDetail.metrics?.failed) }}</strong></span>
            <span>Hard bounces: <strong>{{ count(campaignDetail.metrics?.hardBounces) }}</strong></span>
            <span>Soft bounces: <strong>{{ count(campaignDetail.metrics?.softBounces) }}</strong></span>
            <span>Unsubscribes: <strong>{{ count(campaignDetail.metrics?.unsubscribes) }} · {{ percent(campaignDetail.metrics?.unsubscribeRate) }}</strong></span>
            <span>Complaints: <strong>{{ count(campaignDetail.metrics?.complaints) }} · {{ percent(campaignDetail.metrics?.complaintRate) }}</strong></span>
            <span>Opens: <strong>{{ count(campaignDetail.metrics?.uniqueOpens) }} · {{ percent(campaignDetail.metrics?.openRate) }}</strong></span>
            <span>Clicks: <strong>{{ count(campaignDetail.metrics?.uniqueClickers) }} · {{ percent(campaignDetail.metrics?.clickRate) }}</strong></span>
          </div>
          <section class="campaign-links">
            <div class="report-panel-heading">
              <div><h3>Top clicked links</h3><p>Click totals and distinct recipients per destination.</p></div>
            </div>
            <div class="report-table-wrap">
              <table class="report-table">
                <thead><tr><th>DESTINATION</th><th>CLICKS</th><th>UNIQUE CLICKERS</th></tr></thead>
                <tbody>
                  <tr v-for="link in campaignLinks" :key="link.url">
                    <td class="link-url">{{ link.url }}</td><td>{{ count(link.clicks) }}</td><td>{{ count(link.uniqueClickers) }}</td>
                  </tr>
                  <tr v-if="campaignLinks.length === 0"><td colspan="3" class="empty-report">No tracked link clicks recorded.</td></tr>
                </tbody>
              </table>
            </div>
          </section>
          <div class="report-table-wrap">
            <table class="report-table recipient-table">
              <thead><tr><th>RECIPIENT</th><th>CAMPAIGN STATUS</th><th>DELIVERY</th><th>ATTEMPTS</th><th>OPENS</th><th>CLICKS</th><th>SMTP ACCEPTED</th><th>LATEST RESULT</th></tr></thead>
              <tbody>
                <tr v-for="recipient in campaignDetail.recipients" :key="recipient.id">
                  <td>{{ recipient.email }}</td><td>{{ recipient.status.toLowerCase() }}</td><td>{{ recipient.deliveryStatus.toLowerCase() }}</td>
                  <td>{{ recipient.deliveryAttempts }}</td><td>{{ recipient.openCount }}</td><td>{{ recipient.clickCount }}</td><td>{{ date(recipient.sentAt) }}</td>
                  <td>{{ recipient.failureMessage ?? recipient.smtpAttempts[0]?.errorCategory ?? (recipient.smtpAttempts[0]?.responseCode ? `SMTP ${recipient.smtpAttempts[0].responseCode}` : recipient.smtpAttempts[0]?.status.toLowerCase() ?? "—") }}</td>
                </tr>
                <tr v-if="campaignDetail.recipients.length === 0"><td colspan="8" class="empty-report">This campaign has no recipient records.</td></tr>
              </tbody>
            </table>
          </div>
          <div class="report-pagination">
            <span>Page {{ recipientPage }} of {{ recipientPageCount }}</span>
            <div>
              <button type="button" :disabled="recipientPage <= 1 || campaignLoading" @click="recipientPage--">Previous</button>
              <button type="button" :disabled="recipientPage >= recipientPageCount || campaignLoading" @click="recipientPage++">Next</button>
            </div>
          </div>
        </template>
      </section>
    </template>

    <section v-else class="report-panel">
      <div class="report-panel-heading">
        <div><h2>SMTP account performance</h2><p>Reply codes, provider throttling, and delivery-feedback rates per account.</p></div>
      </div>
      <div class="report-table-wrap">
        <table class="report-table">
          <thead><tr><th>SMTP ACCOUNT</th><th>CONNECTION CHECK</th><th>ACCEPTED</th><th>REPLY CODES</th><th>DEFERRED / REJECTED / UNKNOWN</th><th>DELIVERED</th><th>HARD / SOFT BOUNCES</th><th>COMPLAINTS</th><th>THROTTLED</th><th>OPENS / CLICKS</th></tr></thead>
          <tbody>
            <tr v-for="account in smtpAccounts" :key="account.id">
              <td><strong>{{ account.name }}</strong><small>{{ account.host }}:{{ account.port }} · {{ account.fromEmail }}</small></td>
              <td>{{ account.lastConnectionTest ? `${account.lastConnectionTest.status.toLowerCase()} · ${date(account.lastConnectionTest.createdAt)}` : "Not tested" }}</td>
              <td>{{ count(account.metrics.accepted) }}</td>
              <td>{{ responseCodeSummary(account.responseCodes) }}</td>
              <td>{{ count(account.metrics.deferred) }} / {{ count(account.metrics.rejected) }} / {{ count(account.metrics.unknown) }}</td>
              <td>{{ count(account.metrics.delivered) }} <small>{{ percent(account.metrics.deliveryRate) }}</small></td>
              <td>{{ count(account.metrics.hardBounces) }} <small>{{ percent(account.metrics.hardBounceRate) }} hard · {{ count(account.metrics.softBounces) }} / {{ percent(account.metrics.softBounceRate) }} soft</small></td>
              <td>{{ count(account.metrics.complaints) }} <small>{{ percent(account.metrics.complaintRate) }}</small></td>
              <td>{{ count(account.metrics.throttled) }}</td>
              <td>{{ count(account.metrics.opens) }} / {{ count(account.metrics.clicks) }}</td>
            </tr>
            <tr v-if="smtpAccounts.length === 0"><td colspan="10" class="empty-report">No SMTP accounts are configured for this organization.</td></tr>
          </tbody>
        </table>
      </div>
      <p class="privacy-note">Complaint and bounce rates are observed reputation indicators, not external reputation scores. Connect provider postmaster tools for domain reputation data where available.</p>
    </section>
    <p v-if="tab === 'smtp'" class="privacy-note">Engagement tracking is optional and may be affected by automated privacy tools.</p>
  </section>
</template>

<style scoped>
.analytics { display: grid; gap: 18px; }
.analytics-heading { display: flex; align-items: center; justify-content: space-between; gap: 20px; }
.analytics-heading h1 { margin-bottom: 6px; }
.period-control { display: grid; gap: 5px; color: var(--muted); font-size: 10px; }
.period-control select { min-width: 145px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); color: var(--ink); font: inherit; }
.report-tabs { display: flex; gap: 7px; border-bottom: 1px solid var(--line); }
.report-tabs button { padding: 10px 12px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font-size: 11px; cursor: pointer; }
.report-tabs button.selected { border-bottom-color: var(--purple); color: var(--purple); font-weight: 600; }
.report-stat-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.report-stat { display: grid; gap: 7px; min-height: 108px; padding: 15px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.report-stat > span { color: var(--muted); font-size: 10px; }
.report-stat strong { font: 700 22px Manrope, sans-serif; }
.report-stat small { color: var(--muted); font-size: 9px; }
.report-panel { overflow: hidden; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.report-panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 15px; padding: 18px; }
.report-panel-heading h2 { margin-bottom: 4px; }
.report-panel-heading p { margin: 0; color: var(--muted); font-size: 10px; }
.report-total { color: var(--muted); font-size: 10px; white-space: nowrap; }
.chart-legend { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 9px; white-space: nowrap; }
.chart-legend i { width: 7px; height: 7px; border-radius: 50%; background: #047857; }
.chart-legend .delivered-legend { margin-left: 6px; background: #59b88d; }
.chart-legend .failed-legend { margin-left: 6px; background: #d66b5b; }
.daily-chart { display: grid; grid-template-columns: repeat(14, minmax(22px, 1fr)); gap: 7px; height: 150px; padding: 6px 18px 0; overflow-x: auto; }
.chart-day { display: grid; grid-template-rows: 1fr 18px; min-width: 22px; text-align: center; }
.chart-bars { display: flex; align-items: end; justify-content: center; gap: 3px; height: 100%; border-bottom: 1px solid var(--line); }
.chart-bars i { width: 6px; min-height: 2px; border-radius: 3px 3px 0 0; }
.accepted-bar { background: #047857; }
.delivered-bar { background: #34d399; }
.failed-bar { background: #d66b5b; }
.chart-day small { padding-top: 5px; color: var(--muted); font-size: 8px; }
.privacy-note { margin: 0; padding: 0 18px 13px; color: var(--muted); font-size: 9px; }
.report-table-wrap { overflow-x: auto; }
.report-table { min-width: 760px; white-space: normal; }
.report-table th { padding-top: 11px; padding-bottom: 11px; }
.report-table td { min-width: 80px; }
.report-table td:first-child { min-width: 180px; }
.report-table td small,.report-table td strong { display: block; }
.report-table td small { margin-top: 4px; color: var(--muted); font-size: 9px; }
.report-table tr.active { background: var(--purple-pale); }
.campaign-link { display: grid; gap: 4px; padding: 0; border: 0; background: transparent; text-align: left; cursor: pointer; }
.campaign-link strong { color: var(--purple); font-size: 10px; }
.campaign-link small { color: var(--muted); font-size: 9px; }
.report-status { display: inline-block; padding: 4px 7px; border-radius: 12px; background: var(--soft); color: var(--muted); font-size: 9px; text-transform: capitalize; }
.campaign-performance-table { min-width: 1320px; }
.compare-toggle { padding: 5px 7px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); font-size: 8px; cursor: pointer; }
.compare-toggle.selected { border-color: var(--purple); background: var(--purple-pale); color: var(--purple); }
.compare-toggle:disabled { opacity: .5; cursor: not-allowed; }
.comparison-panel .report-table { min-width: 620px; }
.comparison-panel .report-table td:first-child { min-width: 150px; }
.comparison-chart { display: grid; min-width: 620px; gap: 12px; padding: 18px; }
.comparison-chart-row { display: grid; grid-template-columns: 90px minmax(0, 1fr) minmax(0, 1fr); align-items: center; gap: 12px; color: var(--muted); font-size: 9px; }
.comparison-chart-row > strong { color: var(--ink); font-size: 9px; }
.comparison-chart-row > div { display: grid; min-width: 0; gap: 4px; }
.comparison-chart-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.comparison-chart-row i { display: block; height: 6px; overflow: hidden; border-radius: 6px; background: var(--soft); }
.comparison-chart-row b { display: block; height: 100%; border-radius: inherit; background: #047857; }
.comparison-chart-row .comparison-second-bar b { background: #34d399; }
.clear-comparison { padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font-size: 9px; cursor: pointer; }
.report-pagination { display: flex; align-items: center; justify-content: space-between; padding: 11px 17px; border-top: 1px solid var(--line); color: var(--muted); font-size: 9px; }
.report-pagination div,.export-actions { display: flex; gap: 7px; }
.report-pagination button,.export-actions button { padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font-size: 9px; cursor: pointer; }
.report-pagination button:disabled,.export-actions button:disabled { opacity: .5; cursor: not-allowed; }
.detail-panel { margin-top: 1px; }
.detail-heading { align-items: flex-start; }
.detail-summary { display: flex; flex-wrap: wrap; gap: 10px 20px; padding: 0 18px 14px; color: var(--muted); font-size: 9px; }
.detail-summary strong { color: var(--ink); font-weight: 600; }
.campaign-links { border-top: 1px solid var(--line); }
.campaign-links h3 { margin: 0 0 4px; color: var(--ink); font-size: 11px; }
.campaign-links .report-table { min-width: 500px; }
.link-url { overflow-wrap: anywhere; }
.recipient-table { min-width: 980px; }
.empty-report,.report-message { padding: 18px; color: var(--muted); font-size: 10px; }
.report-message { margin: 0; padding: 9px 0; }
@media (max-width: 1050px) {
  .report-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 850px) {
  .analytics-heading { align-items: flex-start; }
  .report-panel-heading { align-items: flex-start; }
  .detail-heading { flex-direction: column; }
  .comparison-chart-row { grid-template-columns: 70px minmax(0, 1fr); }
  .comparison-chart-row > div:last-child { grid-column: 2; }
}
</style>
