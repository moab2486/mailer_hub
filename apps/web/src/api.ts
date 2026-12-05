import { ref } from "vue";

export interface OrganizationSession {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface AuthSession {
  accessToken: string;
  user: { id: string; email: string; name: string };
  organizations: OrganizationSession[];
}

export interface ServerSession {
  accessToken: string;
  user: AuthSession["user"];
  organizations?: OrganizationSession[];
  organization?: Omit<OrganizationSession, "role">;
}

export const authSession = ref<AuthSession | null>(null);

export function normalizeSession(response: ServerSession): AuthSession {
  const organizations = response.organizations
    ?? (response.organization ? [{ ...response.organization, role: "OWNER" }] : []);
  if (organizations.length === 0) throw new Error("This account is not a member of an organization.");
  return {
    accessToken: response.accessToken,
    user: response.user,
    organizations,
  };
}

const configuredApiBase = import.meta.env.VITE_API_URL;
const apiBase = (configuredApiBase === undefined ? "http://localhost:3000" : configuredApiBase).replace(/\/+$/, "");
let refreshInFlight: Promise<AuthSession | null> | null = null;

async function parseError(response: Response) {
  const result = await response.json().catch(() => null) as { error?: string } | null;
  return result?.error || `Request failed (${response.status})`;
}

async function requestSessionRefresh(): Promise<AuthSession | null> {
  const response = await fetch(`${apiBase}/api/auth/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    credentials: "include",
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(await parseError(response));
  return normalizeSession(await response.json() as ServerSession);
}

function refreshSession() {
  if (!refreshInFlight) {
    refreshInFlight = requestSessionRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

export async function restoreAuthSession() {
  return refreshSession();
}

async function authorizedFetch(
  path: string,
  options: { method?: string; body?: unknown; organizationId: string },
): Promise<Response> {
  const current = authSession.value;
  if (!current) throw new Error("Sign in to continue.");

  const isFormData = options.body instanceof FormData;
  const requestBody: BodyInit | undefined = options.body === undefined
    ? undefined
    : options.body instanceof FormData
      ? options.body
      : JSON.stringify(options.body);
  const send = (accessToken: string) => fetch(`${apiBase}${path}`, {
    method: options.method ?? "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "x-organization-id": options.organizationId,
      ...(options.body === undefined || isFormData ? {} : { "content-type": "application/json" }),
    },
    ...(requestBody === undefined ? {} : { body: requestBody }),
  });

  let response = await send(current.accessToken);
  if (response.status === 401) {
    const refreshed = await refreshSession();
    if (!refreshed) {
      authSession.value = null;
      throw new Error("Your session expired. Sign in again.");
    }
    authSession.value = refreshed;
    response = await send(refreshed.accessToken);
  }
  if (!response.ok) throw new Error(await parseError(response));
  return response;
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; organizationId: string },
): Promise<T> {
  const response = await authorizedFetch(path, options);
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export async function apiBlobRequest(path: string, organizationId: string) {
  const response = await authorizedFetch(path, { organizationId });
  return response.blob();
}

export async function downloadApiFile(path: string, organizationId: string) {
  const response = await authorizedFetch(path, { organizationId });
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = disposition.match(/filename="([a-zA-Z0-9._-]+)"/)?.[1] ?? "download.csv";
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(objectUrl);
}
