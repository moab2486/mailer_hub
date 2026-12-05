<script setup lang="ts">
import { computed, ref } from "vue";
import { ArrowRight, Send } from "@lucide/vue";
import { normalizeSession, type ServerSession } from "../api";
import AlertModal from "./AlertModal.vue";

const props = defineProps<{ restoreError?: string }>();
const emit = defineEmits<{
  authenticated: [session: ReturnType<typeof normalizeSession>];
  passwordReset: [];
}>();
const resetToken = new URLSearchParams(window.location.search).get("token") ?? "";
const mode = ref<"login" | "register" | "forgot" | "reset">(
  window.location.pathname === "/reset-password" ? "reset" : "login",
);
const name = ref("");
const organizationName = ref("");
const email = ref("");
const password = ref("");
const busy = ref(false);
const errorMessage = ref(mode.value === "reset" && !resetToken ? "This password-reset link is invalid or incomplete." : "");
const successMessage = ref("");
const restoreErrorMessage = ref(props.restoreError ?? "");
const apiBase = (import.meta.env.VITE_API_URL || "http://localhost:3000").replace(/\/+$/, "");
const activeAlert = computed(() => {
  if (errorMessage.value) return { kind: "error" as const, message: errorMessage.value };
  if (successMessage.value) return { kind: "success" as const, message: successMessage.value };
  if (restoreErrorMessage.value) return { kind: "error" as const, message: restoreErrorMessage.value };
  return null;
});

function dismissAlert() {
  errorMessage.value = "";
  successMessage.value = "";
  restoreErrorMessage.value = "";
}

function switchMode(nextMode: "login" | "register" | "forgot") {
  mode.value = nextMode;
  errorMessage.value = "";
  successMessage.value = "";
  if (window.location.pathname === "/reset-password") {
    window.history.replaceState(null, "", "/");
  }
}

async function submit() {
  busy.value = true;
  errorMessage.value = "";
  successMessage.value = "";
  try {
    const endpoint = mode.value === "forgot"
      ? "password-reset/request"
      : mode.value === "reset"
        ? "password-reset/confirm"
        : mode.value;
    const body = mode.value === "login"
      ? { email: email.value, password: password.value }
      : mode.value === "register"
        ? {
            name: name.value,
            email: email.value,
            password: password.value,
            organizationName: organizationName.value,
          }
        : mode.value === "forgot"
          ? { email: email.value }
          : { token: resetToken, password: password.value };
    const response = await fetch(`${apiBase}/api/auth/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
    const result = response.status === 204
      ? null
      : await response.json() as ServerSession & { error?: string; message?: string };
    if (!response.ok) throw new Error(result?.error || "Unable to complete the request");
    if (mode.value === "forgot") {
      successMessage.value = "If the account exists, password reset instructions have been sent.";
      return;
    }
    if (mode.value === "reset") {
      mode.value = "login";
      password.value = "";
      window.history.replaceState(null, "", "/");
      successMessage.value = "Password updated. Sign in with your new password.";
      emit("passwordReset");
      return;
    }
    emit("authenticated", normalizeSession(result as ServerSession));
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "Unable to connect to Mailer Hub";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="auth-page">
    <AlertModal
      v-if="activeAlert"
      :message="activeAlert.message"
      :kind="activeAlert.kind"
      @dismiss="dismissAlert"
    />
    <section class="auth-card">
      <a class="auth-brand" href="#" aria-label="Mailer Hub">
        <span class="auth-brand-mark"><Send :size="17" /></span>
        <span>mailer<span>hub</span></span>
      </a>
      <p class="auth-eyebrow">YOUR EMAIL WORKSPACE</p>
      <h1>{{ mode === "login" ? "Welcome back" : mode === "register" ? "Create your workspace" : mode === "forgot" ? "Reset your password" : "Choose a new password" }}</h1>
      <p class="auth-description">
        {{ mode === "login" ? "Sign in to manage your SMTP accounts and campaigns." : mode === "register" ? "Start with a secure, private organization workspace." : mode === "forgot" ? "Enter your email and we’ll send password reset instructions if an account exists." : "Choose a new password for your account." }}
      </p>

      <form class="auth-form" @submit.prevent="submit">
        <label v-if="mode === 'register'">
          Your name
          <input v-model="name" autocomplete="name" required maxlength="120" />
        </label>
        <label v-if="mode === 'register'">
          Workspace name
          <input v-model="organizationName" autocomplete="organization" required maxlength="120" />
        </label>
        <label v-if="mode !== 'reset'">
          Email address
          <input v-model="email" type="email" autocomplete="email" required maxlength="320" />
        </label>
        <label v-if="mode === 'login' || mode === 'register' || mode === 'reset'">
          Password
          <input v-model="password" type="password" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" required :minlength="mode === 'login' ? undefined : 12" maxlength="128" />
          <small v-if="mode === 'register' || mode === 'reset'">Use at least 12 characters.</small>
        </label>
        <button class="auth-submit" type="submit" :disabled="busy || (mode === 'reset' && !resetToken)">
          {{ busy ? "Please wait…" : mode === "login" ? "Sign in" : mode === "register" ? "Create account" : mode === "forgot" ? "Send reset link" : "Update password" }}
          <ArrowRight :size="16" />
        </button>
      </form>

      <button v-if="mode === 'login'" class="auth-forgot" type="button" @click="switchMode('forgot')">Forgot password?</button>
      <p class="auth-switch">
        {{ mode === "login" ? "New to Mailer Hub?" : mode === "register" ? "Already have an account?" : "Remember your password?" }}
        <button type="button" @click="switchMode(mode === 'login' ? 'register' : 'login')">
          {{ mode === "login" ? "Create an account" : "Sign in" }}
        </button>
      </p>
      <p class="auth-security">Credentials are encrypted in transit. SMTP passwords are encrypted at rest.</p>
    </section>
  </main>
</template>

<style scoped>
.auth-page { min-height: 100vh; display: grid; place-items: center; padding: 28px; background: var(--page); }
.auth-card { width: min(100%, 410px); padding: 34px; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); box-shadow: 0 16px 50px #2424310c; }
.auth-brand { display: inline-flex; align-items: center; gap: 9px; margin-bottom: 36px; font: 800 19px Manrope,sans-serif; letter-spacing: -1px; }
.auth-brand > span:last-child > span { color: var(--muted); font-weight: 500; }
.auth-brand-mark { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 8px; background: var(--purple); color: white; }
.auth-eyebrow { margin-bottom: 7px; color: var(--purple); font-size: 9px; font-weight: 700; letter-spacing: 1px; }
.auth-card h1 { margin-bottom: 7px; font: 700 24px Manrope,sans-serif; letter-spacing: -.6px; }
.auth-description { margin-bottom: 24px; color: var(--muted); font-size: 12px; line-height: 1.6; }
.auth-form { display: grid; gap: 14px; }
.auth-form label { display: grid; gap: 6px; color: var(--ink); font-size: 11px; font-weight: 600; }
.auth-form input { width: 100%; height: 39px; padding: 0 11px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); color: var(--ink); font: inherit; font-size: 12px; outline: none; }
.auth-form input:focus { border-color: var(--purple); box-shadow: 0 0 0 3px color-mix(in srgb,var(--purple) 14%,transparent); }
.auth-form small { color: var(--muted); font-size: 10px; font-weight: 400; }
.auth-submit { height: 40px; display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 3px; border: 0; border-radius: 7px; background: var(--purple); color: white; font-size: 12px; font-weight: 600; cursor: pointer; }
.auth-submit:disabled { opacity: .65; cursor: wait; }
.auth-switch { margin: 20px 0 0; text-align: center; color: var(--muted); font-size: 11px; }
.auth-switch button { margin-left: 4px; padding: 0; border: 0; background: none; color: var(--purple); font: inherit; font-weight: 600; cursor: pointer; }
.auth-forgot { display: block; margin: 14px 0 0 auto; padding: 0; border: 0; background: none; color: var(--purple); font: inherit; font-size: 10px; font-weight: 600; cursor: pointer; }
.auth-security { margin: 25px 0 0; padding-top: 15px; border-top: 1px solid var(--line); text-align: center; color: var(--muted); font-size: 9px; }
</style>
