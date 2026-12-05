<script setup lang="ts">
import { ref } from "vue";
import { CircleCheck, MailX } from "@lucide/vue";
import AlertModal from "./AlertModal.vue";

const props = defineProps<{ token: string }>();
const apiBase = (import.meta.env.VITE_API_URL || "http://localhost:3000").replace(/\/+$/, "");
const submitting = ref(false);
const complete = ref(false);
const error = ref("");

async function unsubscribe() {
  submitting.value = true;
  error.value = "";
  try {
    const response = await fetch(`${apiBase}/api/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: props.token }),
    });
    const result = await response.json() as { message?: string; error?: string };
    if (!response.ok) throw new Error(result.error || "Could not unsubscribe.");
    complete.value = true;
  } catch (requestError) {
    error.value = requestError instanceof Error ? requestError.message : "Could not unsubscribe.";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <main class="unsubscribe-shell">
    <AlertModal v-if="error" :message="error" @dismiss="error = ''" />
    <section class="unsubscribe-card" aria-live="polite">
      <span class="unsubscribe-icon">
        <CircleCheck v-if="complete" :size="23" />
        <MailX v-else :size="23" />
      </span>
      <template v-if="complete">
        <h1>You’re unsubscribed</h1>
        <p>You will no longer receive marketing emails from this organization.</p>
      </template>
      <template v-else>
        <h1>Unsubscribe from emails?</h1>
        <p>Confirm below to stop receiving marketing emails from this organization.</p>
        <button type="button" :disabled="submitting" @click="unsubscribe">
          {{ submitting ? "Updating…" : "Confirm unsubscribe" }}
        </button>
      </template>
    </section>
  </main>
</template>

<style scoped>
.unsubscribe-shell { display: grid; min-height: 100vh; padding: 24px; place-items: center; background: var(--page); }
.unsubscribe-card { display: grid; justify-items: center; width: min(100%, 410px); padding: 34px 28px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); text-align: center; }
.unsubscribe-icon { display: grid; width: 48px; height: 48px; margin-bottom: 16px; place-items: center; border-radius: 14px; background: var(--purple-pale); color: var(--purple); }
.unsubscribe-card h1 { margin: 0 0 8px; }
.unsubscribe-card p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.6; }
.unsubscribe-card button { margin-top: 21px; padding: 11px 16px; border: 0; border-radius: 7px; background: var(--purple); color: #fff; font: 600 12px "DM Sans", sans-serif; cursor: pointer; }
.unsubscribe-card button:disabled { opacity: .6; cursor: wait; }
</style>
