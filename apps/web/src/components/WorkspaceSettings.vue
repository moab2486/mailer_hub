<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Building2, Users } from "@lucide/vue";
import { apiRequest, authSession } from "../api";
import AlertModal from "./AlertModal.vue";

type Workspace = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";
};
type Member = {
  role: Workspace["role"];
  createdAt: string;
  user: { id: string; name: string; email: string };
};
const props = defineProps<{ organizationId: string }>();
const workspace = ref<Workspace | null>(null);
const members = ref<Member[]>([]);
const name = ref("");
const loading = ref(false);
const saving = ref(false);
const errorMessage = ref("");
const successMessage = ref("");
const canManage = computed(() => workspace.value?.role === "OWNER" || workspace.value?.role === "ADMIN");
let requestId = 0;

async function loadWorkspace() {
  const request = ++requestId;
  if (!props.organizationId) {
    workspace.value = null;
    members.value = [];
    return;
  }
  loading.value = true;
  workspace.value = null;
  members.value = [];
  errorMessage.value = "";
  successMessage.value = "";
  try {
    const result = await apiRequest<Workspace>("/api/organizations/current", {
      organizationId: props.organizationId,
    });
    if (request !== requestId) return;
    workspace.value = result;
    name.value = result.name;
    if (result.role === "OWNER" || result.role === "ADMIN") {
      const memberResult = await apiRequest<Member[]>("/api/organizations/members", {
        organizationId: props.organizationId,
      });
      if (request !== requestId) return;
      members.value = memberResult;
    } else {
      members.value = [];
    }
  } catch (error) {
    if (request === requestId) {
      errorMessage.value = error instanceof Error ? error.message : "Could not load workspace settings.";
    }
  } finally {
    if (request === requestId) loading.value = false;
  }
}

async function saveWorkspace() {
  if (!props.organizationId) return;
  saving.value = true;
  errorMessage.value = "";
  successMessage.value = "";
  try {
    const result = await apiRequest<Workspace>("/api/organizations/current", {
      method: "PATCH",
      body: { name: name.value },
      organizationId: props.organizationId,
    });
    workspace.value = result;
    const sessionOrganization = authSession.value?.organizations.find(({ id }) => id === result.id);
    if (sessionOrganization) sessionOrganization.name = result.name;
    successMessage.value = "Workspace profile updated.";
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "Could not update workspace profile.";
  } finally {
    saving.value = false;
  }
}

watch(() => props.organizationId, () => void loadWorkspace(), { immediate: true });
</script>

<template>
  <section class="workspace-settings">
    <header class="settings-heading">
      <div>
        <p class="settings-eyebrow">ORGANIZATION MANAGEMENT</p>
        <h1>Workspace settings</h1>
        <p>Manage your organization profile and review workspace members.</p>
      </div>
      <span v-if="workspace" class="role-badge">{{ workspace.role.toLowerCase() }}</span>
    </header>

    <AlertModal
      v-if="errorMessage || successMessage"
      :message="errorMessage || successMessage"
      :kind="errorMessage ? 'error' : 'success'"
      @dismiss="errorMessage = ''; successMessage = ''"
    />
    <div v-if="loading && !workspace" class="settings-empty" role="status">Loading workspace settings…</div>

    <template v-else-if="workspace">
      <form class="settings-card" @submit.prevent="saveWorkspace">
        <div class="settings-card-heading">
          <span class="settings-icon"><Building2 :size="18" /></span>
          <div><h2>Organization profile</h2><p>Update the name shown to workspace members.</p></div>
        </div>
        <label class="settings-field">Workspace name
          <input v-model="name" required maxlength="120" :disabled="!canManage || saving" />
        </label>
        <label class="settings-field">Workspace slug
          <input :value="workspace.slug" readonly />
        </label>
        <button v-if="canManage" class="settings-primary" type="submit" :disabled="saving || !name.trim() || name.trim() === workspace.name">
          {{ saving ? "Saving…" : "Save profile" }}
        </button>
        <p v-else class="settings-help">Only workspace owners and admins can update the profile.</p>
      </form>

      <section v-if="canManage" class="settings-card">
        <div class="settings-card-heading">
          <span class="settings-icon"><Users :size="18" /></span>
          <div><h2>Members</h2><p>Current members and their workspace roles.</p></div>
          <span class="settings-count">{{ members.length }}</span>
        </div>
        <div v-if="members.length" class="settings-table-wrap">
          <table>
            <thead><tr><th>MEMBER</th><th>ROLE</th><th>JOINED</th></tr></thead>
            <tbody>
              <tr v-for="member in members" :key="member.user.id">
                <td><strong>{{ member.user.name }}</strong><small>{{ member.user.email }}</small></td>
                <td><span class="role-badge">{{ member.role.toLowerCase() }}</span></td>
                <td>{{ new Date(member.createdAt).toLocaleDateString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="settings-help">No members found.</p>
      </section>

    </template>
  </section>
</template>

<style scoped>
.workspace-settings { display: grid; gap: 15px; }
.settings-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
.settings-heading h1 { margin: 0 0 6px; font: 700 25px Manrope,sans-serif; letter-spacing: -.8px; }
.settings-heading p:not(.settings-eyebrow) { margin: 0; color: var(--muted); font-size: 11px; }
.settings-eyebrow { margin: 0 0 7px; color: var(--muted); font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.settings-card { display: grid; gap: 13px; padding: 17px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.settings-card-heading { display: flex; align-items: center; gap: 10px; }
.settings-card-heading > div { min-width: 0; flex: 1; }
.settings-card-heading h2 { margin: 0; font: 700 14px Manrope,sans-serif; }
.settings-card-heading p { margin: 4px 0 0; color: var(--muted); font-size: 10px; }
.settings-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 8px; background: var(--purple-pale); color: var(--purple); }
.settings-field { display: grid; gap: 6px; color: var(--ink); font-size: 10px; font-weight: 600; }
.settings-field input { width: min(100%,520px); height: 36px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font: inherit; }
.settings-field input:disabled { opacity: .7; }
.settings-primary { justify-self: start; min-height: 34px; padding: 0 12px; border: 0; border-radius: 7px; background: var(--purple); color: white; font: inherit; font-weight: 600; cursor: pointer; }
.settings-primary:disabled { opacity: .55; cursor: not-allowed; }
.settings-help,.settings-empty { margin: 0; color: var(--muted); font-size: 10px; }
.settings-empty { display: grid; min-height: 100px; place-items: center; }
.settings-count { display: grid; place-items: center; min-width: 27px; height: 27px; padding: 0 7px; border-radius: 14px; background: var(--purple-pale); color: var(--purple); font-size: 10px; font-weight: 700; }
.role-badge { display: inline-flex; padding: 4px 8px; border-radius: 12px; background: var(--purple-pale); color: var(--purple); font-size: 9px; font-weight: 700; text-transform: capitalize; }
.settings-table-wrap { overflow-x: auto; }
.settings-table-wrap table { width: 100%; border-collapse: collapse; text-align: left; }
.settings-table-wrap th { padding: 9px 10px; color: var(--muted); font-size: 8px; letter-spacing: .7px; }
.settings-table-wrap td { padding: 10px; border-top: 1px solid var(--line); color: var(--muted); font-size: 10px; }
.settings-table-wrap td:first-child { display: grid; gap: 3px; }
.settings-table-wrap td strong { color: var(--ink); font-weight: 600; }
.settings-table-wrap td small { color: var(--muted); font-size: 9px; }
@media (max-width: 700px) {
  .settings-heading { align-items: flex-start; flex-direction: column; }
}
</style>
