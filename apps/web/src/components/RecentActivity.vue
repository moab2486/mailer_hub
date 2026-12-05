<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { History } from "@lucide/vue";
import { apiRequest } from "../api";
import AlertModal from "./AlertModal.vue";

type AuditEntry = {
  id: string;
  actor: { name: string; email: string } | null;
  action: string;
  entityType: string;
  entityId: string | null;
  createdAt: string;
};

const pageSize = 20;
const props = defineProps<{ organizationId: string }>();
const activity = ref<AuditEntry[]>([]);
const page = ref(1);
const total = ref(0);
const loading = ref(false);
const errorMessage = ref("");
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));
let requestId = 0;

async function loadActivity() {
  const request = ++requestId;
  if (!props.organizationId) {
    activity.value = [];
    total.value = 0;
    loading.value = false;
    return;
  }
  loading.value = true;
  errorMessage.value = "";
  activity.value = [];
  total.value = 0;
  try {
    const result = await apiRequest<{
      items: AuditEntry[];
      total: number;
      page: number;
      pageSize: number;
    }>(`/api/audit-logs?page=${page.value}&pageSize=${pageSize}`, {
      organizationId: props.organizationId,
    });
    if (request !== requestId) return;
    activity.value = result.items;
    total.value = result.total;
  } catch (error) {
    if (request === requestId) {
      errorMessage.value = error instanceof Error ? error.message : "Could not load recent activity.";
    }
  } finally {
    if (request === requestId) loading.value = false;
  }
}

function formatAction(action: string) {
  return action.replaceAll(".", " · ").replaceAll("_", " ");
}

watch(() => props.organizationId, () => {
  if (page.value !== 1) page.value = 1;
  else void loadActivity();
}, { immediate: true });
watch(page, () => void loadActivity());
</script>

<template>
  <section class="activity-page">
    <header class="activity-heading">
      <div>
        <p class="activity-eyebrow">ORGANIZATION MANAGEMENT</p>
        <h1>Recent activity</h1>
        <p>Review audit events recorded for this workspace.</p>
      </div>
    </header>

    <AlertModal v-if="errorMessage" :message="errorMessage" @dismiss="errorMessage = ''" />

    <section class="activity-card">
      <div class="activity-card-heading">
        <span class="activity-icon"><History :size="18" /></span>
        <div><h2>Workspace activity</h2><p>{{ total.toLocaleString() }} recorded event{{ total === 1 ? "" : "s" }}</p></div>
      </div>

      <div v-if="loading && !activity.length" class="activity-empty" role="status">Loading activity…</div>
      <div v-else-if="!activity.length" class="activity-empty">No activity recorded yet.</div>
      <div v-else class="activity-list">
        <article v-for="entry in activity" :key="entry.id" class="activity-item">
          <div>
            <strong>{{ formatAction(entry.action) }}</strong>
            <small>{{ entry.actor?.name || "System" }} · {{ entry.actor?.email || entry.entityType }}<span v-if="entry.entityId"> · {{ entry.entityId }}</span></small>
          </div>
          <time :datetime="entry.createdAt">{{ new Date(entry.createdAt).toLocaleString() }}</time>
        </article>
      </div>

      <footer class="activity-pagination">
        <span>Page {{ page }} of {{ pageCount }}</span>
        <div>
          <button type="button" :disabled="loading || page <= 1" @click="page -= 1">Previous</button>
          <button type="button" :disabled="loading || page >= pageCount" @click="page += 1">Next</button>
        </div>
      </footer>
    </section>
  </section>
</template>

<style scoped>
.activity-page { display: grid; gap: 15px; }
.activity-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
.activity-heading h1 { margin: 0 0 6px; font: 700 25px Manrope,sans-serif; letter-spacing: -.8px; }
.activity-heading p:not(.activity-eyebrow) { margin: 0; color: var(--muted); font-size: 11px; }
.activity-eyebrow { margin: 0 0 7px; color: var(--muted); font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.activity-card { display: grid; gap: 13px; padding: 17px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.activity-card-heading { display: flex; align-items: center; gap: 10px; }
.activity-card-heading > div { min-width: 0; flex: 1; }
.activity-card-heading h2 { margin: 0; font: 700 14px Manrope,sans-serif; }
.activity-card-heading p { margin: 4px 0 0; color: var(--muted); font-size: 10px; }
.activity-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 8px; background: var(--purple-pale); color: var(--purple); }
.activity-list { display: grid; }
.activity-item { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 11px 0; border-top: 1px solid var(--line); }
.activity-item > div { display: grid; gap: 4px; min-width: 0; }
.activity-item strong { color: var(--ink); font-size: 10px; font-weight: 600; text-transform: capitalize; }
.activity-item small,.activity-item time { color: var(--muted); font-size: 9px; }
.activity-item small { overflow-wrap: anywhere; }
.activity-item time { flex: 0 0 auto; text-align: right; }
.activity-empty { display: grid; min-height: 100px; place-items: center; color: var(--muted); font-size: 10px; }
.activity-pagination { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 10px; border-top: 1px solid var(--line); color: var(--muted); font-size: 9px; }
.activity-pagination > div { display: flex; gap: 6px; }
.activity-pagination button { padding: 5px 8px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); color: var(--ink); font: inherit; cursor: pointer; }
.activity-pagination button:disabled { opacity: .5; cursor: default; }
@media (max-width: 700px) {
  .activity-item { align-items: flex-start; flex-direction: column; gap: 7px; }
  .activity-item time { text-align: left; }
}
</style>
