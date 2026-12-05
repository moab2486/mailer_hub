# Mailer Hub

Mailer Hub is a desktop-first email campaign platform foundation. The repository is an npm-workspaces monorepo with a Vue 3/Vite renderer, a hardened Electron shell, and a modular Express API.

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Dockerized web and API](#dockerized-web-and-api)
- [Workspaces](#workspaces)
- [Contacts, lists, and suppression](#contacts-lists-and-suppression)
- [Consent and sending governance](#consent-and-sending-governance)
- [Email templates](#email-templates)
- [Campaigns](#campaigns)
- [Sending, delivery feedback, and engagement](#sending-delivery-feedback-and-engagement)
- [Compliance and production readiness](#compliance-and-production-readiness)
- [Reporting and analytics](#reporting-and-analytics)
- [Email verification](#email-verification)
- [Security and operations](#security-and-operations)

## Current app state

Mailer Hub is an implemented local-development and Docker-deployable application, not only an API scaffold. The current product includes:

- **Web and desktop UI:** A Vue 3/Vite application in an Electron shell, with light/dark themes, authentication, organization switching, and Overview, Campaigns, Contacts, Templates, Analytics, SMTP accounts, and Workspace settings screens.
- **Accounts and workspaces:** Registration, login, refresh/logout, password reset, HttpOnly refresh sessions, organization membership, owner/admin/member/viewer roles, current-workspace settings, audit logs, and organization-scoped data access.
- **SMTP management:** Organization SMTP accounts, encrypted credentials, connection and test-email checks, sender-domain TXT verification, DNS sender diagnostics, rate limits, quotas, provider feedback monitoring, and operational health alerts.
- **Audience and consent:** CSV/XLSX contact import/export and import history, mailing lists, organization/global suppressions, consent timestamps and sources, duplicate handling, and final pre-send audience checks.
- **Email templates:** Rich HTML and plain-text editing, personalization, desktop/mobile previews, inline and regular attachments, validation, test sending, and campaign snapshots.
- **Campaign workflow:** Draft, verification, readiness, immediate/scheduled submission, pause/resume/cancel, BullMQ execution, redis-backed SMTP pacing, send quotas, retries, recipient event history, one-click unsubscribe, and delivery/open/click tracking.
- **Verification:** Asynchronous MX and DNS-oriented classification jobs for eligible contacts, confidence and diagnostic details, freshness settings, scoped verification, and CSV result exports.
- **Reporting:** Organization overview metrics, campaign and SMTP reports, recipient details, campaign comparison, and CSV/XLSX/PDF exports.

Current limitations are explicit in the implementation and documentation: `CATCH_ALL` is reserved for future verified classification, SMTP recipient probing is disabled, open/click metrics can be affected by privacy tools, and DNS/provider checks do not independently prove mailbox ownership or inbox delivery.

## Requirements

- Node.js 22.18+ and npm 10+
- Docker with the Compose plugin (or local PostgreSQL 17 and Redis 7)

## Quick start

1. Copy `.env.example` to `.env`; set independent, random `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` values (at least 32 characters each) and set `SMTP_CREDENTIALS_ENCRYPTION_KEY` to the output of `openssl rand -base64 32`.
2. Run `make install`.
3. Start PostgreSQL, Redis, and the local SMTP sink with `make infra-up`. Mailpit's web UI is at `http://localhost:8025`.
4. Generate the Prisma client and apply development migrations: `make db-generate` then `make db-migrate`.
5. Start all apps with `make dev`, or run `make dev-api`, `make dev-web`, and `make dev-desktop` individually.

Run `make help` to see all available app, database, build, and infrastructure commands. To name a development migration, use `make db-migrate MIGRATION=add_contacts`.

The API is available at `http://localhost:3000`; `GET /health` reports API, database, and Redis readiness. The Vite app is available at `http://localhost:5173`.

## Dockerized web and API

Run `make docker-up`. If `.env` is missing, the target creates it from `.env.example` with fresh random JWT and SMTP encryption secrets; an existing `.env` is never overwritten. Compose builds the API and static Vue/Nginx images, waits for PostgreSQL and Redis, applies migrations in a one-shot service, and starts the web app. Open `http://localhost:5173`; Nginx serves the frontend and proxies `/api` and `/health` to the API. The API is also exposed at `http://localhost:3000` by default. PostgreSQL and Redis are published on loopback only. Use `make docker-ps`, `make docker-logs`, and `make docker-down` to manage the full stack. To stop the stack and permanently delete its PostgreSQL and Redis volumes, run `make docker-down-volumes`. Set `API_HOST_PORT` and `WEB_HOST_PORT` to change the host ports.

The Compose database, Redis, and Mailpit defaults are for local development. For deployment, use managed services and override the Compose settings with production database/Redis URLs, trusted origins, and secret management; do not use the example credentials or development `.env` values.

## Workspaces

- `apps/web`: Vue 3 interface, Vite, and centralized light/dark theme tokens.
- `apps/desktop`: Electron main/preload process. Renderer Node access is disabled and context isolation is enabled.
- `apps/api`: Express API, Prisma schema/migrations/seed, auth, organization membership/RBAC, SMTP account and contact management, structured logging, and a BullMQ queue connection.

Authentication endpoints: `POST /api/auth/register`, `/login`, `/refresh`, `/logout`, `/password-reset/request`, and `/password-reset/confirm`. Registration creates an organization and owner membership. Protected organization routes require a bearer access token and `x-organization-id`; membership is checked on every request. Refresh tokens rotate, are stored only as hashes, and are sent to the browser in an HttpOnly, SameSite=Lax cookie so a page reload can restore the session without exposing the refresh token to JavaScript. Password reset uses a generic request response and sends a one-time link through configured SMTP.

The login screen provides account recovery; reset links open `/reset-password?token=...`. `GET`/`PATCH /api/organizations/current` expose and update the selected workspace profile; owners/admins can review `/api/organizations/members` and `/api/audit-logs`. Workspace settings surface the organization name, member roles, and recent audit events. Sender identity and per-SMTP daily/monthly send limits and usage are managed with SMTP configurations. Organization registration, tenant membership checks, RBAC, and the audit log are handled by the existing organization/auth routes.

Use `npm run db:deploy` to apply checked-in migrations in a deployed environment. `npm run db:seed` inserts local-only demo data and intentionally refuses to run when `NODE_ENV=production`.

SMTP accounts are organization-scoped and require owner/admin membership. Credentials are encrypted with AES-256-GCM and never returned by the API. For local Mailpit testing only, set `SMTP_ALLOW_PRIVATE_NETWORK=true` and add `1025` to `SMTP_ALLOWED_PORTS` in `.env`, then configure host `127.0.0.1`, port `1025`, and disable implicit TLS; Mailpit accepts any test username/password. Production refuses private SMTP destinations.

SMTP API routes are under `/api/smtp-configurations`: `GET`/`POST /`, `GET`/`PATCH`/`DELETE /:id`, `POST /:id/test-connection`, and `POST /:id/test-email` with `{ "recipient": "you@example.com" }`. Tests have bounded connection/greeting/socket timeouts and are rate-limited; SMTP hosts are resolved, all returned addresses are validated, and each connection uses a pinned IP to prevent private-network access and DNS rebinding. Only ports in `SMTP_ALLOWED_PORTS` are accepted (default: `25,465,587,2525`); API requests and the transport both enforce this policy.

To prove sender-domain control, call `POST /:id/sender-domain-verification` and publish the returned TXT record (`recordName`, `recordType`, and `recordValue`) in DNS. Then call `POST /:id/sender-domain-verification/confirm`; the challenge expires after 24 hours. Campaign scheduling, submission, and execution require successful verification. Changing `fromEmail` invalidates it. This confirms DNS control only, not mailbox ownership or provider-side DKIM signing.

## Contacts, lists, and suppression

Contacts, mailing lists, and organization suppression records are scoped to the selected organization. A separate platform-managed suppression list can block an address across every tenant. Mailing lists provide reusable custom contact groups without a duplicate grouping model. Contact emails are trimmed and lowercased; duplicate addresses return `409` from contact creation and are counted/skipped during import. New contacts start with verification status `PENDING`; verification results are available for segmentation.

- `/api/contacts`: paginated `GET`, `POST`, `GET /:id`, `PATCH /:id`, and `DELETE /:id`. `GET /export.csv` downloads all contacts matching the supported filters, including custom fields and verification/suppression metadata.
- `/api/contacts/import`: multipart upload using form field `file`, accepting CSV and XLSX. Include an `email` header; `first_name` and `last_name` are optional, and other columns become string-valued custom fields. Files are limited to 10 MB, 10,000 contacts, and 53 columns (at most 50 custom fields). The response summarizes imported, duplicate, suppressed, and invalid rows; each parsed attempt is recorded in import history. Newly imported contacts retain the original upload filename, which is shown in mailing-list membership management. Existing contacts keep their recorded source; re-upload a file to associate matching contacts that do not yet have a source. Contacts without a recorded source display as such.
- `GET /api/contacts/import-history` returns paginated, organization-scoped import summaries. Export-only `_verification_status` and `_suppressed` columns are ignored when reimporting an exported file.
- `GET /api/contacts` supports `search`, `verificationStatus`, `listId`, `customFieldKey` plus `customFieldValue`, `page`, and `pageSize` filters.
- `/api/contact-lists`: list CRUD. `GET /:id/contacts` reads memberships; `POST` or `DELETE /:id/contacts` accepts `{ "contactIds": ["..."] }` to add or remove members.
- `/api/suppressions`: paginated organization-scoped `GET`, `POST /` with `email`, `reason` (`INVALID`, `UNSUBSCRIBED`, `BOUNCED`, or `COMPLAINT`), and optional `detail`, and `DELETE /:id`.
- `/api/platform/global-suppressions`: platform-only paginated `GET`, `GET /events` audit history, `POST /` to add a global entry, and `DELETE /:id`. Configure a random `GLOBAL_SUPPRESSION_ADMIN_TOKEN` with at least 32 characters and call these endpoints using `Authorization: Bearer <token>`. This credential is separate from organization user accounts and is never returned by the API.

Adding an organization suppression removes the address from every mailing list in that organization; adding a global suppression removes it from mailing lists and pending campaign queues across all organizations. Hard bounces and spam complaints automatically create organization suppressions; soft bounces remain recorded without suppressing the address. Definitive invalid verification results also create organization suppressions. Unsubscribe actions remain organization-scoped. Suppression creation/removal and automatic suppression events are audited; the global audit is append-only. Multiple reasons can be recorded per address; removing one reason does not make the address eligible while another organization or global reason remains. Removing the final suppression does not automatically re-add the contact to any list. Contact/list operations, verification, campaign audience review, and send-time checks all honor both suppression scopes.

## Consent and sending governance

Marketing contacts can record `consentAt` and `consentSource` when created or updated. CSV/XLSX imports accept `consent_at` (ISO timestamp with timezone) and `consent_source`; both are required together. Contacts without recorded active consent are excluded from campaign verification, audience eligibility, and the final pre-send checks. The consent source and timestamp remain on the contact, grants are audit-logged, and CSV export omits consent data after revocation to avoid accidentally re-granting consent from an old export. Campaign submission and scheduling also require the responsible organization owner/admin to confirm lawful acquisition, documented permission, and honored opt-outs; that assertion is retained in the campaign and audit log. A campaign complaint or one-click unsubscribe revokes active consent and suppresses the recipient.

An authenticated, organization-scoped owner/admin must configure SMTP credentials to create and run campaigns; test-send, import, and verification APIs are rate-limited. Each SMTP account enforces a shared 1–5 messages/second limit and configurable daily/monthly quotas across campaigns. Provider feedback is monitored over a rolling 24-hour window: after at least 100 sends, 2 or more complaints at a rate of at least 0.1%, or 5 or more hard bounces at a rate of at least 5%, automatically pauses active organization campaigns and blocks further sends/tests for 24 hours. The incident and paused campaigns are audit-logged and can trigger the configured operational alert.

SMTP connection tests validate server connectivity/authentication. Sender-domain diagnostics report published SPF, DKIM, and DMARC records; DNS presence alone does not prove provider-side signing, alignment, mailbox ownership, or deliverability. Campaign SMTP response codes and text are retained per attempt; explicit rate-limit messages and transient 4.7.x policy responses are flagged as provider throttling, while SMTP retryability remains governed by the response code. Complaint and hard-bounce trends are monitored as indirect reputation signals. External domain/IP reputation scores are not queried; use provider postmaster tools when available. These controls support compliance operations but do not determine whether a particular contact source or campaign is lawful; organizations remain responsible for applicable privacy and anti-spam laws.

## Email templates

Organization owners and admins can manage reusable email templates from **Templates**. The editor supports rich-text formatting, HTML and plain-text content, `{{first_name}}`, `{{last_name}}`, `{{email}}`, `{{company_name}}`, `{{sender_name}}`, and custom fields such as `{{custom.company}}`. Add a fallback after a pipe (for example `{{first_name|friend}}`). Blank plain-text content is generated from the HTML editor and can be regenerated on demand. Desktop and mobile previews use sample values and are sandboxed. Test emails use an organization SMTP account and are rate-limited.

- `/api/templates`: `GET` lists templates; `POST` creates; `PATCH /:id` updates; `DELETE /:id` removes.
- `POST /api/templates/:id/duplicate` duplicates a saved template and its attachments. `GET /:id/attachments` lists safe metadata; `POST /:id/attachments` uploads; `DELETE /:id/attachments/:attachmentId` removes.
- Images can be embedded inline with a generated `cid:` reference; PDF and UTF-8 text files are regular attachments. Files are stored in PostgreSQL, limited to 5 files per template, 5 MB each, and 10 MB total. Only signature-checked PNG, JPEG, GIF, WebP, PDF, and text files are accepted; SVG, HTML, and active content are not supported. Campaigns snapshot attachments so later template edits or deletion do not alter an existing campaign.
- `POST /api/templates/validate` checks subject/content, supported HTML tags and attributes, links, personalization syntax, uploaded inline images, and the required `{{unsubscribe_url}}` link in HTML and text. If `textContent` is empty, the response includes a generated text alternative.
- `POST /api/templates/:id/test-send` accepts `{ "recipient": "you@example.com", "smtpConfigurationId": "<uuid>" }`; templates must pass validation before sending.

Apply the committed email-template migration with `make db-deploy`.

## Campaigns

Campaigns can be saved as drafts, verified and reviewed, submitted immediately, scheduled, paused, resumed, and cancelled. Each campaign stores its description, validated subject, HTML and text content, sender settings, audience criteria, and copied attachment bytes; later template edits do not affect that campaign. Audiences can use one or more mailing lists or a one-off segment using contact search, verification status, and exact custom-field matching. The SMTP account supplies the sender email address, while the campaign can override sender name and reply-to. The final review shows eligible, invalid, risky, suppressed, disposable, catch-all, unverified, and no-consent counts; campaign email preview and rate-limited test sends are available before submission. At execution, recipient jobs are created in database-backed pages without a campaign audience cap. Overlapping lists are deduplicated; invalid, unverified, non-consenting, and suppressed/unsubscribed contacts are excluded and rechecked immediately before delivery. Exclusion counts are reported separately. A Redis-backed reservation enforces the selected SMTP account's configurable 1–5 messages/second rate limit across its campaigns. Optional SMTP daily and monthly quotas are uncapped by default (`0`); quota exhaustion pauses the campaign and records an audit event. Accepted and ambiguous SMTP outcomes count toward quotas, while definite rejections release the reservation. Recipient state is claimed before SMTP submission so retries do not resend uncertain deliveries; interrupted sends are marked with an unknown outcome.

Campaign execution is queued in BullMQ, not performed in the API request. `CAMPAIGN_WORKER_CONCURRENCY` sets the number of campaigns processed concurrently (1–32, default 4). Immediate and resumed campaigns are prioritized ahead of scheduled campaigns. Queue jobs are idempotent per campaign execution generation, and both queue retries and temporary SMTP delivery retries use exponential backoff. On `SIGTERM`/`SIGINT`, the API stops accepting requests, drains active workers before closing queues and backing services, and logs shutdown failures.

- `/api/campaigns`: paginated `GET`, `POST` to create a draft, `PATCH /:id` to edit draft/pending/ready campaigns, `GET /:id` for live counts/activity, and `DELETE /:id` for drafts. Drafts must choose either `listIds` or a one-off `segment` (one or more of `search`, `verificationStatus`, and the `customFieldKey`/`customFieldValue` pair); these segment filters match the existing contact filters. `GET /:id/audience-preview` returns eligibility totals; `POST /:id/verify` queues stale or pending recipient checks; `POST /:id/test-send` accepts `{ "recipient": "you@example.com" }`.
- `POST /:id/submit` queues a ready campaign immediately. `POST /:id/schedule` accepts an ISO-8601 `scheduledAt`; `/pause`, `/resume`, and `/cancel` manage queued, scheduled, and executing campaigns. Lifecycle states include draft, pending verification, ready, queued, scheduled, sending, paused, completed, failed, and cancelled.
- `POST /api/unsubscribe` accepts `{ "token": "<campaign link token>" }`; browser links require explicit confirmation. Campaign messages also include RFC 8058 one-click unsubscribe headers, handled by `POST /api/unsubscribe/:token` with `List-Unsubscribe=One-Click`. Both routes create an organization suppression, remove mailing-list memberships, and skip pending recipients immediately.

Run `make db-deploy` to apply the campaign workflow migration. Schedule times are accepted in UTC; the web wizard converts local time to UTC before submission.

## Sending, delivery feedback, and engagement

The campaign worker records each SMTP attempt and provider message ID. Explicit temporary SMTP 4xx responses and safe pre-connection failures are retried up to four total attempts with 2, 10, and 30 second delays. Permanent 5xx responses stop immediately. Ambiguous network failures are recorded as `UNKNOWN` and are not resent automatically. An SMTP `250` means the receiving SMTP server accepted the message; it does not prove inbox delivery.

Recipient event history records queueing, each SMTP submission and result, provider delivery feedback, unsubscribe actions, opens, and clicks. Campaign activity exposes paginated event history at `GET /api/campaigns/:id/recipients/:recipientId/events`; campaign reports show the most-clicked destination URLs with total clicks and distinct clickers at `GET /api/reports/campaigns/:id/links`. SMTP acceptance remains distinct from provider-confirmed delivery. Click destination URLs are stored only when campaign click tracking is enabled.

To receive downstream delivery feedback, configure your provider-side adapter to POST normalized JSON to `POST /api/webhooks/delivery`. Sign the exact raw request body with HMAC-SHA256 using `DELIVERY_WEBHOOK_SECRET` and a current Unix timestamp:

- `X-MailerHub-Timestamp`: Unix seconds
- `X-MailerHub-Signature`: `sha256=<hex HMAC of "${timestamp}.${rawBody}">`
- Example payload: `{ "eventId": "provider-event-id", "messageId": "<exact Message-ID header>", "recipient": "person@example.com", "type": "bounced", "bounceType": "hard", "occurredAt": "2026-12-02T12:00:00Z", "detail": "optional provider reason" }`

Supported event types are `delivered`, `deferred`, `rejected`, `bounced` (`bounceType` is `hard` or `soft`), and `complained`. Event IDs are idempotent and signatures older than five minutes are rejected. Hard bounces and complaints create organization suppressions and remove the address from mailing lists; soft bounces are recorded without suppression. The default webhook key is derived from `JWT_ACCESS_SECRET`; set `DELIVERY_WEBHOOK_SECRET` separately if preferred. Provider adapters must preserve the exact outbound `Message-ID` and retry requests on transient non-2xx responses.

Open and click tracking are explicit campaign options and are off by default. Opens use a tracking pixel; clicks use signed redirects for HTTP(S) links. These metrics can be distorted by privacy proxies, image blocking, and security scanners. No IP addresses or user-agent data are stored. Set `API_PUBLIC_ORIGIN` to the externally reachable API origin (HTTPS in production); the tracking signature key defaults to `JWT_REFRESH_SECRET` and can be overridden with `TRACKING_SIGNING_SECRET`. Treat tracking data as personal data and enable it only when appropriate for your users and jurisdiction.

Apply the Phase 7 delivery-feedback and recipient event history migrations with `make db-deploy`.

## Compliance and production readiness

- SMTP settings accept `messagesPerSecond` (1–5, default 5), plus optional `dailySendLimit` and `monthlySendLimit` values. Zero means unlimited; the Redis-backed per-account rate and unlimited campaign audience size are enforced across campaigns. Quota usage is shown in SMTP settings and quota-driven campaign pauses can be resumed after the displayed reset time or an account limit change.
- `POST /api/smtp-configurations/:id/domain-diagnostics` checks SPF and DMARC records and checks DKIM when given `{ "dkimSelector": "provider-selector" }`. A configured DNS record does not verify provider-side signing, SPF alignment, or deliverability. DNS failures and weaker monitor-only policies are reported distinctly.
- `GET /api/audit-logs` is restricted to organization owners and admins and returns paginated, organization-scoped audit events. SMTP credentials and recipient addresses are not included in audit metadata.
- `GET /health` reports database, Redis, worker, and queue status; it returns `503` when a dependency or worker is unhealthy. Optional alerts are sent to an HTTPS webhook when both `ALERT_WEBHOOK_URL` and a 32+ character `ALERT_WEBHOOK_SECRET` are set. The request includes `X-MailerHub-Alert-Timestamp` and `X-MailerHub-Alert-Signature: sha256=<hex HMAC-SHA256 of "${timestamp}.${rawBody}">`; failed webhook deliveries are logged and their cooldown is cleared for retry.
- `TRUSTED_PROXIES` must contain the exact proxy IPs/CIDRs (or `loopback`, `linklocal`, or `uniquelocal`) before Express trusts forwarded client addresses. Leave it empty when the API is reached directly. Production requires HTTPS `WEB_ORIGIN` and `API_PUBLIC_ORIGIN`; keep private SMTP destinations disabled.
- Apply all pending schema migrations, including global suppression management, with `make db-deploy` after confirming the configured database is the intended deployment target. Set `GLOBAL_SUPPRESSION_ADMIN_TOKEN` through the deployment secret manager before using the platform-only global suppression routes. Run `npm run typecheck`, `npm test`, `npm run build`, and `npx prisma validate --schema apps/api/prisma/schema.prisma` before deployment. Live database/Redis concurrency, SMTP-provider delivery, and production load testing require deployment-specific services and are not covered by the local unit suite.

## Reporting and analytics

The **Analytics** screen shows organization-scoped recipient totals, queued work, SMTP acceptance, delivery, failures, hard/soft bounces, estimated opens, clicks, unsubscribes, and complaints for the last 7, 30, or 90 days. Unsubscribe and complaint rates use SMTP-accepted recipients as their denominator, as do the open and click rates. Campaign reports can be inspected per recipient, compare two campaigns side by side, and be exported as CSV or Excel workbooks (including recipient rows) or as a PDF summary. Campaign list filters use campaign creation date; each campaign's report metrics are lifetime totals. SMTP reports show per-account reply-code counts, deferrals, rejections, detected throttling, bounce/complaint rates, engagement, and the most recent connection check.

- `GET /api/reports/overview?period=30d` returns summary metrics and daily activity. Supported periods are `7d`, `30d`, and `90d`; recipient totals and queued counts include campaigns created in that period.
- `GET /api/reports/campaigns?period=30d&page=1&pageSize=25` lists campaign performance; `GET /api/reports/campaigns/:id` returns campaign details and paginated recipient attempts.
- `GET /api/reports/campaigns/:id/export?format=csv|xlsx|pdf` downloads a campaign report; `GET /api/reports/smtp?period=30d` returns SMTP account performance.
- Report access is limited to organization owners and admins. Open/click activity can be affected by automated privacy tools and is only collected when campaign tracking is enabled.

Generate the Prisma client and apply the Phase 8 reporting and recipient event history migrations with `make db-generate` and `make db-deploy`.

## Email verification

The Contacts screen can queue verification for the current page or eligible contacts in a list or organization. Jobs run asynchronously through BullMQ, are organization-scoped, capped at 10,000 contacts, and expose progress and classification counts. Fresh results and contacts already being processed are skipped. The dashboard shows organization totals, the MX-configured rate, active jobs, and CSV exports of completed results. Exports retain each check's outcome, confidence, and diagnostic detail. Owners and admins can configure the result freshness interval; `0` forces re-verification on each queue request. Suppressed addresses are recorded as `UNKNOWN` without DNS queries and are not treated as fresh results.
- `/api/verifications`: `POST` accepts exactly one scope: `{ "all": true }`, `{ "listId": "<uuid>" }`, or `{ "contactIds": ["<uuid>"] }`; it returns `{ "job": ... }` or `{ "job": null, "message": "..." }` when nothing needs verification. `GET` lists paginated jobs; `GET /:id` reads a job; `GET /:id/results.csv` downloads its result rows. `GET /summary` returns organization totals and success rate. `GET /settings` reads `{ "freshnessDays": 30 }`; owners/admins can update this setting with `PATCH /settings`.
- Syntax and normalization are checked first, followed by DNS MX lookup and A/AAAA fallback for implicit-MX domains. Transient DNS errors are retried with bounded timeouts. Results distinguish `VALID`, `INVALID`, `RISKY`, `UNKNOWN`, `DISPOSABLE`, and `ROLE_BASED`; `CATCH_ALL` is reserved for future verified classification.
- `VALID` means only that syntax passed and the domain publishes mail routing; it does not confirm that a mailbox exists. SMTP recipient probing is disabled to avoid mailbox enumeration. Each result records syntax, DNS, MX, and SMTP check outcomes with `HIGH`, `MEDIUM`, `LOW`, or `INCONCLUSIVE` confidence. `HIGH` confidence in syntax or routing does not imply mailbox existence; provider restrictions and mailbox uncertainty remain inconclusive. The CSV includes these check details, and the UI labels the result “MX configured” rather than presenting it as mailbox validation.

Run `make test` for focused campaign-eligibility, SMTP-security, template-validation, verification-classifier, and contact-import checks.

Development seed credentials: `admin@example.com` / `ChangeMe123!` in organization `Demo Workspace`. Do not use these credentials outside local development.

## Security and operations

Use TLS, strong unique secrets, managed PostgreSQL/Redis, and a dedicated SMTP provider in deployed environments. Keep `SMTP_ALLOW_PRIVATE_NETWORK=false` in production and protect/back up the encryption key; losing it makes saved SMTP credentials unrecoverable. Restrict production network egress at the firewall to approved DNS resolvers and the approved SMTP relay IPs/ports; application checks are defense in depth, not a substitute for infrastructure egress controls. Set `SMTP_ALLOWED_PORTS` to the narrowest ports required by the configured providers. Set `WEB_ORIGIN` to the exact trusted frontend origin. The included Docker Compose file is for local infrastructure, not production deployment.
