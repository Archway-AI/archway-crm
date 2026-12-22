# Phase 2 Verification Evidence — Lane 1 Communications, Astro Public Portals & Estate Mesh

Date: 2026-12-22
Repository: `/Users/archwayai/Projects/archwayai/archway-crm`

## Scope Delivered

### 1. Lane 1 4-Adapter Rep Email Sync & Outreach (`packages/mail`, `sql/0002_phase2_mail_portals.sql`, `packages/db/src/phase2.ts`, `apps/api`)
- Implemented all 4 Lane 1 rep email adapters behind `RepMailboxAdapter` (`packages/mail/src/lane1.ts`):
  1. `GmailWorkspaceAdapter` (Google Workspace OAuth via `connect:` binding ref, `historyId` incremental sync & MIME send).
  2. `Microsoft365GraphAdapter` (Microsoft Graph `deltaLink` sync & `/me/sendMail`).
  3. `ImapSmtpAdapter` (Universal BYO work email via UID cursor & pluggable SMTP transport).
  4. `CloudflareBccAdapter` (Zero-OAuth signed BCC capture `bcc+<orgId>.<mailboxId>.<hmac16>@<domain>` verified with `timingSafeEqual` before DB access).
- Enforced fail-closed **Privacy Tiers** (`applyPrivacyTier`: `metadata_only` default redacts subjects & strips bodies while still computing `crm-kernel` Warmest Intro scores; `subject_and_metadata`; `full_content` with raw-secret redaction).
- Enforced **Per-Mailbox Daily Send Caps** and **Consent Withdrawal Blocks** (`enforceRepSendPolicy` returns `403 CONSENT_WITHDRAWN` or `403 DAILY_SEND_CAP_REACHED`).
- Added 3 new Postgres 18 `FORCE ROW LEVEL SECURITY` tables (`crm_mailbox_sync_events`, `crm_portal_tokens`, `crm_bookings`) storing only `*_ref` and `token_sha256` hashes (zero raw tokens or credentials).

### 2. Astro 5 Public Buyer & Lead Portals (`apps/portals`)
- Lightweight, zero-bloat Astro 5 SSR (`@astrojs/node` + Cloudflare Workers `wrangler.jsonc`) with strict security headers (`nosniff`, `DENY`, `Permissions-Policy`) via `src/middleware.ts`:
  - **Buyer Quote Room (`/q/[token]`)** — Displays versioned B2B line items in exact integer cents and lets buyers e-sign & accept (`POST /v1/public/quotes/:token/accept` -> transitions quote to `accepted`, marks deal `closed_won`, emits `crm_deal_won`, sends Lane 2 confirmation).
  - **B2B Wholesale & Partnership Application (`/apply/[token]`)** — Routes directly into Wave 1.3 deterministic inbound lead routing (`owner stickiness -> territory -> round-robin`) + sends Lane 2 `form_auto_reply`.
  - **Public Meeting Scheduler (`/book/[token]`)** — Books discovery calls into `crm_bookings`, logs `meeting` timeline activity, and sends Lane 2 `booking_confirmation`.
- Public API routes verify HMAC-signed `pt1.<orgId>.<nonce>.<hmac16>` tokens (`@archwayai/crm-contracts/server`) before opening org-scoped `FORCE RLS` transactions.

### 3. Deep Archway Estate Mesh, Semantic Layer v3 & Console OIDC PKCE Auth
- **Estate Mesh Endpoints (`apps/api` + `packages/db/src/phase2.ts`)**:
  - `POST /v1/estate/commerce/order` — Syncs B2B Commerce companies/orders, updates `arr_cents`, logs `commerce_order` timeline activity.
  - `POST /v1/estate/subscriptions/renewal` — Creates/updates renewal deals (`subscription_contract_id`) and opens urgent `/today` tasks on `billing_attempt_failed`/`cancelled`.
  - `POST /v1/estate/helpdesk/ticket` — Links `helpdesk_contact_id` and logs VIP `helpdesk_ticket` activities across Person & Company timelines.
- **Semantic Layer v3 (`packages/semantic-layer`)**: Exports `CRM_REVENUE_GROUP` (`schema: 'archway.semantic-layer.group.v3'`, `name: 'crm_revenue'`, `basis: 'business'`, explicit `additiveOver` rules, cross-group edges into `commerce_core` & `commerce_subscriptions`), `CRM_DUCKDB_REVENUE_SQL`, and live `GET /v1/analytics/revenue` rollup endpoint.
- **Console OIDC PKCE & JWKS Auth**: Implemented `verifyConsoleJwt` (`RS256`/`ES256` `at+jwt` JWKS verification + Console-to-CRM role mapping) in `@archwayai/crm-contracts/server`, wired into `apps/api`, plus AES-256-GCM sealed-cookie PKCE routes (`/api/auth/{sign-in,callback,sign-out}`) and `archway.console-frame.v1` loader in `apps/app` (defaults cleanly to standalone `console="none"` when unconfigured).

## Verification Evidence

1. **Build, Typecheck & Invariants:** All 12 buildable workspace projects (including Next.js 16 `apps/app` and Astro 5 `apps/portals`) compiled and typechecked with 0 errors; `node scripts/check-invariants.mjs` passed across all 30 Postgres `FORCE RLS` tables, 0 enterprise directories, and 422 npm packages (with cryptographic SHA-256 verification of `zod-to-ts@1.2.0`'s MIT `LICENSE`).
2. **Astro Portals Smoke (`scripts/smoke-portals.mjs`):** 4 GET pages (`/`, `/q/demo`, `/apply/demo`, `/book/demo`), 3 POST buyer flows (Quote accept, Wholesale apply, Discovery booking), `/api/health`, and security headers passed.
3. **Next.js SSR Smoke (`scripts/smoke-ssr.mjs`):** 13 routes, `/api/health`, security headers, and 3 BFF proxy checks passed.
4. **Live Postgres 18 `FORCE RLS` E2E (`postgres:18-alpine`, least-privilege `crm_app`):** All 10 backend packages passed (`0` failures, `0` warnings):
   - Phase 0 Proving Flow: PASS (`146.4 ms`)
   - Phase 1 Live Postgres 18 E2E: PASS (`214.5 ms`)
   - Phase 2 Live Postgres 18 E2E: PASS (`274.0 ms`) — verified Lane 1 privacy tiers, daily send caps, consent withdrawal block, Cloudflare signed BCC, signed Quote Room/Lead Form/Booking portals, Commerce/Subscriptions/Helpdesk Estate mesh, live Semantic Layer revenue rollup, Console `RS256` JWKS auth, and cross-tenant `FORCE RLS` isolation.
