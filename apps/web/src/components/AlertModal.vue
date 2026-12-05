<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { CircleAlert, CircleCheck, X } from "@lucide/vue";

const props = withDefaults(defineProps<{
  message: string;
  kind?: "success" | "error";
  actionLabel?: string;
}>(), {
  kind: "error",
});
const emit = defineEmits<{
  dismiss: [];
  action: [];
}>();
const dialog = ref<HTMLDialogElement | null>(null);

watch(() => props.message, async (message) => {
  if (!message) {
    if (dialog.value?.open) dialog.value.close();
    return;
  }
  await nextTick();
  if (dialog.value && !dialog.value.open) dialog.value.showModal();
}, { immediate: true });

function closeOnBackdrop(event: MouseEvent) {
  if (event.target === dialog.value) dialog.value?.close();
}

function runAction() {
  emit("action");
  dialog.value?.close();
}
</script>

<template>
  <Teleport to="body">
    <dialog
      v-if="message"
      ref="dialog"
      class="alert-modal"
      aria-labelledby="alert-modal-title"
      @close="emit('dismiss')"
      @click="closeOnBackdrop"
    >
      <header class="alert-modal-heading">
        <span class="alert-modal-icon" :class="kind">
          <CircleCheck v-if="kind === 'success'" :size="19" />
          <CircleAlert v-else :size="19" />
        </span>
        <h2 id="alert-modal-title">{{ kind === "success" ? "Success" : "Something went wrong" }}</h2>
        <button class="alert-modal-close" type="button" aria-label="Close alert" @click="dialog?.close()">
          <X :size="17" />
        </button>
      </header>
      <p class="alert-modal-message" :role="kind === 'error' ? 'alert' : 'status'">{{ message }}</p>
      <footer v-if="actionLabel" class="alert-modal-actions">
        <button class="alert-modal-action" type="button" @click="runAction">{{ actionLabel }}</button>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
.alert-modal { width: min(420px,calc(100vw - 32px)); padding: 20px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--ink); box-shadow: 0 20px 70px #17172738; }
.alert-modal::backdrop { background: #17172780; backdrop-filter: blur(2px); }
.alert-modal-heading { display: flex; align-items: center; gap: 10px; }
.alert-modal-heading h2 { flex: 1; margin: 0; font: 700 15px Manrope,sans-serif; }
.alert-modal-icon { display: grid; width: 34px; height: 34px; place-items: center; border-radius: 9px; }
.alert-modal-icon.error { background: #fff0ef; color: #b34a48; }
.alert-modal-icon.success { background: #eaf7f0; color: #348962; }
.alert-modal-close { display: grid; width: 30px; height: 30px; place-items: center; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
.alert-modal-close:hover { background: var(--soft); color: var(--ink); }
.alert-modal-message { margin: 14px 0 0; color: var(--muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-line; }
.alert-modal-actions { display: flex; justify-content: flex-end; margin-top: 18px; }
.alert-modal-action { padding: 8px 13px; border: 0; border-radius: 6px; background: var(--purple); color: #fff; font: 600 11px "DM Sans",sans-serif; cursor: pointer; }
</style>
