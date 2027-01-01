# Open-source launch kit (Show HN, GitHub Release, X, and Product Hunt)

This document holds ready-to-publish copy, verified measurements, the 3-minute flagship demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

- **Own your data.** Single PostgreSQL 18 database with `103` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `38` forward-only migrations, zero runtime DDL, Apache-2.0 license, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your sales process.** Contacts, companies, deals with canonical stage-derived forecasting and ISO-4217 minor-unit money, custom objects, tasks, provider-threaded email conversations with explicit privacy tiers, quotes with multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML buyer rooms, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Control your agents.** Default-deny `94`-tool MCP `2025-06-18` server with Zod-derived schemas, keyset cursor pagination on `crm_query_records`, `9` warrant-annotated high-risk tools, server-enforced human approval proposals for agent-originated cadences (`/governance?proposal=<id>`), cross-process PostgreSQL hourly mutation budgets, and single-use local or Action Ledger warrants (`/governance?warrant=<actionId>`).
- **Bring your providers.** Connect your own Gmail, Microsoft 365 (`Mail.ReadWrite` plus `Mail.Send`), IMAP/SMTP, Resend, AWS SES, BYO Apollo prospect discovery and enrichment, Slack, and AI models behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings without bundling a proprietary contact database. Archway exposes its own REST, OpenAPI 3.1, MCP, and SDK contracts rather than drop-in vendor API shims.

## Show HN title

Primary title (78 characters, under the 80-character limit):

`Show HN: Archway CRM, a self-hosted Postgres CRM with approval-gated AI agents`

Alternative titles:

1. `Show HN: Archway CRM, an Apache-2.0 self-hosted Postgres CRM with MCP warrants` (78 chars)
2. `Show HN: Self-hosted Postgres 18 B2B CRM with approval-gated AI agents` (70 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

The stack is Apache-2.0 with zero `ee/` paywalls and runs on PostgreSQL 18 alone with no Redis, Kafka, or Temporal required. Run `./deploy/single-host/up.sh` for an empty workspace (active 6-stage `sales` pipeline, zero demo records, sandbox mail, outbound sequences disabled by default), or pass `--seed` for the `b2b-core` SaaS demo workspace (`Acme Cloud Systems`). Architecture, setup, four-type compatibility matrix, and candid limitations live in `docs/ARCHITECTURE.md`, `deploy/DEPLOY.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md`.

What makes the architecture different:

1. **Single PostgreSQL 18 core with `FORCE ROW LEVEL SECURITY`.** The API and worker connect as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) across `103` `FORCE RLS` tables (`38` forward-only migrations) and refuse to boot under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` in a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. Custom objects store JSONB alongside a typed `crm_field_index` side-index, keeping `pg_catalog` constant size (`O(1)`).
2. **Rust and WebAssembly query compiler (`crates/crm-kernel`).** Record-view filters, natural-language queries, custom-object sorts, and MCP record queries compile inside `crm_kernel.wasm` to parameterized SQL with canonical `NULLS LAST` keyset cursors (`20.66 us` avg on Apple M3). `pnpm run build` compiles the WebAssembly binary automatically via `--if-missing` using local `cargo` or Docker.
3. **Default-deny MCP `2025-06-18` server with single-use warrants and server-enforced cadence governance.** Scoped agent keys (`acrm_ag.<org>.<hex>`, minted via `POST /v1/agents/principals` or `/governance`) start with zero tools until exact names are listed in `allowed_tools`. All `94` tool schemas generate directly from runtime Zod validators (`packages/mcp/src/schema.ts`), and `crm_query_records` supports keyset cursor pagination. Nine warrant-annotated high-risk tools (such as `crm_issue_quote`, `crm_advance_deal_stage` to `closed_won`, `crm_propose_merge`, batch backfills, and destructive pipeline edits) pause for a single-use, target-bound human warrant (`war_local_v1` or `war_v1`) at `/governance?warrant=<actionId>`. Agent-originated cadence enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side, queuing system-only `cadence_send` proposals to `/governance?proposal=<id>` that block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`) and require a single-use `crm.cadence.send` warrant before dispatch.
4. **Data integrity and operational safety across money, quotes, mail, and retries.**
   - **Canonical ISO-4217 money, stages, and CSV migration:** Generic single-object imports (`POST /v1/bulk/csv`, `POST /v1/bulk/csv/chunked` with resumable manifests) and incumbent migrations (`POST /v1/import/migrate`) share `packages/contracts/src/money.ts` (`0`-, `2`-, and `3`-decimal `BigInt` minor units across import, currency-omitted partial re-import, UI dialogs/filters, exponent-aware FX conversion, quote emails, PDFs, and display exports, rejecting currency-only edits on non-zero amounts with `CURRENCY_CHANGE_REQUIRES_AMOUNT`), `parseStrictCsvMatrix`, and `resolveCanonicalDealStageTx` + `deriveCanonicalForecastCategory` (resetting `forecast_category` on reopened or transferred deals, refreshing `stage_entered_at` on stage changes, and counting quarterly won revenue strictly from `status === 'won'`).
   - **Multi-column email identities, privacy-tiered mail, and calendar join URLs:** Importers extract all addresses across `Email`, `Additional email addresses`, `Work Email`, `Personal Email`, `Secondary Email`, `Other Email`, `Emails`, and numbered columns (`Email 1..3`), persisting opt-outs in `crm_email_suppressions` (`no_delete_tables`) and `crm_contact_email_identities` while SQL suppression checks also scan legacy `custom_fields` email keys until explicit audited re-consent. Gmail and Microsoft 365 OAuth onboarding lets operators choose `privacy_tier` (`subject_and_metadata` default, `full_content`, or `metadata_only`). Calendar adapters keep `calendarEventUrl` (`htmlLink`/`webLink`) separate from `meetingJoinUrl` (`hangoutLink`/`onlineMeeting.joinUrl`) when Google Meet or Microsoft Teams provisioning is pending.
   - **Explicit quote lifecycle, atomic multi-signer acceptance, and provider-aware delivery safety:** Draft and pending-approval quotes render read-only previews in `/q/<token>` (`409 QUOTE_NOT_ISSUED` on signing) and default `sync_to_deal` to `false`; signing requires an issued `sent` quote, and final multi-signer signature, acceptance, deal transition, and outbox enqueue commit in one transaction (with `reconcileFullySignedQuote` repair). Downloads render multi-page Latin/WinAnsi PDFs (always emitting `X-Quote-PDF-Charset` and `X-Quote-PDF-Unsupported-Glyphs` headers) alongside full UTF-8 HTML buyer rooms. First-party composers retain a stable client `Idempotency-Key` across retries, and `crm_buyer_effect_outbox` checks `supportsProviderIdempotency`: Resend auto-retries while AWS SES (and any non-idempotent transport where `supportsProviderIdempotency` is `false`) persists a pre-send `mail_attempt_started` marker, fails closed with `DELIVERY_UNCERTAIN`, and exposes admin `confirm-sent` on `/governance`.
   - **Clear scope boundaries:** Bring your own Gmail, Microsoft 365, Resend/SES, Slack, and Apollo credentials (`env:CRM_ENRICH_APOLLO_KEY`, no bundled contact DB or dialer). Archway exposes its own REST, OpenAPI 3.1 (`313` paths, `376` ops, `370` `/v1` ops, `408` schemas, `254` strict multi-key top-level `/v1` response schemas), MCP, and SDK contracts rather than HubSpot/Attio/Folk/Apollo API shims. Bulk campaigns, DAG workflow engines, B2C CDPs, and ticket SLA helpdesks stay in separate repositories.
5. **Measured performance and transparent verification scope.** Over real loopback HTTP and PostgreSQL 18.7 (`FORCE RLS`, measured on migrations `0001` through `0030`) across 5 isolated trials (`SELECT 1` p50 `3.69 ms` over a LAN SSH tunnel), `POST /v1/objects/company/query` (`LIMIT 50`) ran at `7.21 ms` p50 at 500 companies and `9.05 ms` p50 at 5,000 companies; `GET /v1/pipelines/board` ran at `9.84 ms` p50 (60 deals) and `30.25 ms` p50 (600 deals). Automated CI runs the `56`-journey live PostgreSQL 18 founder suite (`pnpm run verify:founder`, including incremental `0001..0030` to `0038` upgrade verification and real `pg_dump` plus `psql` restore), `13` production-backed headless Chromium flows via Apache-2.0 `playwright-core` (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`, mandatory in CI and `.github/workflows/release-images.yml`, including the Flow 12 golden lineage and Flow 13 buyer-room protection, mixed SaaS portal, and Ask approval), `pnpm run evidence:check` against `docs/RELEASE-EVIDENCE.json`, and `pnpm run verify:release` using deterministic local adapters for external providers. Live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES account checks remain explicit operator pre-deployment gates in `docs/OSS-RELEASE-CHECKLIST.md`.

Try it locally (`./deploy/single-host/up.sh` or `./deploy/single-host/up.sh --seed`) or inspect the live preview at `https://crm.archwayai.com`. Happy to answer questions about the Rust/WASM query compiler, PostgreSQL 18 `FORCE RLS`, provider-aware delivery safety, or approval-gated MCP agents.

## 3-minute flagship launch demo script

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. This walkthrough shows one connected founder story: import real CRM data with reconciliation, create a deal, let an agent propose a quote, approve the action as a human, deliver the quote to a buyer who accepts it, and inspect the updated record and audit trail.

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the positioning: open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. |
| `0:25 to 1:00` | Cursor or Claude Desktop (MCP) + `/pipeline` | Ask the scoped agent (using an `acrm_ag.<org>.<hex>` key minted via `POST /v1/agents/principals`) to inspect an active deal in `Negotiation` and issue a quote. The agent calls `crm_issue_quote` over `/v1/mcp`. Show the response pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and deep link `/governance?warrant=act_local_...`. |
| `1:00 to 1:35` | `/governance?warrant=act_local_...` | Open the deep link in the operator browser. Inspect the pending warrant card showing the target quote, recipient email, amount, and requesting agent slug. Select **Approve** to mint the single-use `war_local_v1` warrant token. |
| `1:35 to 2:15` | Outgoing quote email + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant (with a configured Resend/SES sender so the quote transitions to `sent`, or explain sandbox simulated preview mode) and open the signed Buyer Deal Room (`/q/pt1....`) on Astro 5. Select **Download PDF** to verify the Latin/WinAnsi PDF and UTF-8 HTML buyer room render cleanly on desktop and mobile with zero internal delivery metadata exposed. |
| `2:15 to 2:45` | Buyer Deal Room, `/pipeline`, and `/governance` | Enter buyer details and select **Accept Quote**. Refresh `/pipeline` to show the deal moved atomically to the won stage with `accepted` status, then open `/governance` **Delivery & Operations Health** to show buyer-effect outbox completion and the consumed warrant (replay fails closed with `403 INVALID_WARRANT`). |
| `2:45 to 3:00` | GitHub README | Show `./deploy/single-host/up.sh` (empty workspace) and `./deploy/single-host/up.sh --seed` (demo) and point to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`. |

## GitHub Release notes draft (`v2.7.0`)

```markdown
# Archway CRM v2.7.0

An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

## Highlights

- **Single PostgreSQL 18 core (`103` `FORCE ROW LEVEL SECURITY` tables, `38` migrations `0001` through `0038`).** Least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), Rust/WASM `crates/crm-kernel` Filter AST compiler (`pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing`), and logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`) matching 38-file digest `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b`.
- **Canonical ISO-4217 money, multi-column email suppression, forecast resets, and honest Latin/WinAnsi PDF headers (PRs `#96`, `#102`).** Unified `0`-, `2`-, and `3`-decimal `BigInt` minor units across import, currency-omitted partial re-import, repeated vendor-ID merge, UI dialogs/directories/filters, exponent-aware FX conversion, quote emails, PDFs, and display exports (`CURRENCY_CHANGE_REQUIRES_AMOUNT` guard). Added multi-column email extraction (`Email`, `Additional email addresses`, `Work Email`, `Personal Email`, `Secondary Email`, `Other Email`, `Emails`, `Email 1..3`) plus SQL suppression scanning over legacy `custom_fields` email keys. Added `deriveCanonicalForecastCategory` resets on reopened and transferred deals, `stage_entered_at` refresh on incumbent stage changes, strict `status === 'won'` quarterly forecast counting, and `X-Quote-PDF-Charset` / `X-Quote-PDF-Unsupported-Glyphs` headers on Latin/WinAnsi PDF downloads alongside full UTF-8 HTML buyer rooms.
- **Explicit quote lifecycle, atomic multi-signer acceptance, provider-aware SES delivery safety, calendar join URL separation, and strict OpenAPI response schemas (PR `#103`).** Enforced read-only buyer previews and `409 QUOTE_NOT_ISSUED` on `draft` and `pending_approval` quotes (`sync_to_deal: false` draft default, issued `sent` required to sign), atomic single-transaction final multi-signer signature and acceptance with `reconcileFullySignedQuote`, stable client `Idempotency-Key` retention in `Record360View` and `InboxWorkspace`, provider-aware buyer-effect outbox (`supportsProviderIdempotency`: Resend auto-retry vs AWS SES (and any non-idempotent transport where `supportsProviderIdempotency` is `false`) writing `mail_attempt_started`, failing closed with `DELIVERY_UNCERTAIN`, and requiring admin `POST /v1/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent`), and semantic separation of `calendarEventUrl` (`htmlLink`/`webLink`) from `meetingJoinUrl` (`hangoutLink`/`onlineMeeting.joinUrl`) on pending Meet/Teams conferences.
- **Server-enforced agent cadence governance and crash-safe REST idempotency (PR `#97`).** Agent-originated cadences persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side, queuing system-only `cadence_send` proposals deduplicated by `crm_agent_proposals_pending_cadence_step_uidx` into `/governance?proposal=<id>`, blocking agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`), and minting single-use `crm.cadence.send` warrants. Crash-safe REST idempotency reconciles stale claims via `apps/api/src/idempotency-reconcile.ts` and `rest_idempotency_key` columns on `crm_quotes`, `crm_bookings`, and `crm_import_manifests`.
- **MCP `2025-06-18` cursor pagination, Zod-derived tool schemas, and OpenAPI 3.1 contract parity (PRs `#94`, `#103`, `#108`, `#112`).** Added keyset cursor pagination to `crm_query_records`, generated JSON Schemas for all `94` MCP tools (`9` warrant-annotated) directly from runtime Zod schemas (`packages/mcp/src/schema.ts`), and verified OpenAPI 3.1 (`313` paths, `376` total ops, `370` `/v1` ops, `408` component schemas, `45,797` bytes hosted / `45,775` bytes local gzipped, reporting `103` forced-RLS tables across `38` migrations, `MigrationResult.stage_distribution`, `MigrationResult.won_revenue_by_quarter`, `confirm-sent`, and `GET /v1/bulk/csv/manifests`) across three tiers: (1) route coverage and path-parameter parity across all `370` registered `/v1` operations (`313` paths) plus typed request bodies, (2) bidirectional runtime query and path parameter spying plus live PostgreSQL 18 checks, and (3) `254` strict multi-key top-level `/v1` response schemas (out of `354` `/v1` JSON success schemas; `1` `McpRpcResponse`, `99` secondary `/v1` JSON operations still require only `ok`, including `3` using `OkEnvelope`) alongside accurate raw-document schemas on `/v1/openapi.json`, `/v1/agent-card.json`, `/.well-known/agent-card.json`, and `/v1/extensions/manifest`.
- **Microsoft 365 scopes, mailbox privacy tiers, Apollo identity validation, and Slack card updates (PRs `#95`, `#110`).** Upgraded M365 OAuth to `Mail.ReadWrite` + `Mail.Send` with `MAILBOX_INSUFFICIENT_SCOPE` pre-flight and Graph delta `$select=...internetMessageHeaders`, added OAuth `privacy_tier` choice (`subject_and_metadata` default, `full_content`, `metadata_only`) with real reply subjects and metadata-only truncated preview review (`opt_out_compliance` + `stopped_reply`), unified Apollo single and bulk identity validation (`validateApolloPersonIdentity`, `claimedApolloIds`), and added SSRF-safe Slack `response_url` decision card updates (`https://hooks.slack.com/`).
- **Buyer-room protection, unified SaaS billing intervals, typed Ask execution, `56`-journey PG18 suite, `13`-flow Chromium E2E, and single-source release evidence (PRs `#100`, `#104`, `#105`, `#109`, `#110`, `#111`, `#112`, Wave 9D).** Protected zero-quote and closed deals in `POST /v1/abm/rooms`, unified one-time/monthly/annual SaaS billing intervals across estimator, quotes, emails, Astro portals, and WinAnsi PDFs, added typed Ask proposal execution with migration `0038` exactly-once receipts, expanded `verify:founder` to `56` journeys (including incremental `0001..0030` to `0038` upgrade verification and real `pg_dump` + `psql` restore), expanded `verify:ui:prod` to `13` Chromium flows via Apache-2.0 `playwright-core` (Flows 12 and 13), and added `scripts/generate-release-evidence.mjs` + `docs/RELEASE-EVIDENCE.json` to prevent documentation count drift.

## Verification and known scope boundaries

- Verified against real PostgreSQL 18, real loopback HTTP, and real headless Chromium (`playwright-core`) via `pnpm run verify:founder` (`56`-journey suite on `main`, including real `pg_dump` + `psql` restore and incremental `0001..0030` to `0038` upgrade), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`13` Next.js + Astro flows against live `crm-api` and PostgreSQL 18), `pnpm run evidence:check`, and `pnpm run verify:release` (`7` fail-closed gates), using deterministic local adapters for external providers.
- Tagged multi-arch container releases pass through the `verify-candidate` gate (including `verify:founder` and `verify:ui:prod`) in `.github/workflows/release-images.yml`.
- Live third-party account checks (real Gmail, Microsoft 365, Apollo, Slack, and Resend/SES accounts) remain operator pre-deployment gates documented in `docs/OSS-RELEASE-CHECKLIST.md`.
- See `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md` for package ownership, the four-type compatibility summary, the MCP workflow matrix, Latin/WinAnsi PDF and SES delivery limits, and benchmark scale boundaries.

## Container images

Multi-arch (`linux/amd64`, `linux/arm64`) images publish to `ghcr.io/archway-ai/crm-{api,worker,app,portals}:2.7.0` after `verify-candidate` succeeds.
```

## X launch thread draft

1. Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Apache-2.0, zero `ee/` paywalls, PostgreSQL 18 only, no Redis or Kafka. https://github.com/Archway-AI/archway-crm
2. Data integrity lives in PostgreSQL 18: `103` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `38` migrations, least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), canonical ISO-4217 minor-unit money, multi-column non-deletable email suppressions, and a Rust/WASM query compiler (`crates/crm-kernel`).
3. AI agents connect over a default-deny `94`-tool MCP `2025-06-18` server with Zod-derived schemas, keyset cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated tools plus server-enforced agent cadences pause at `/governance` for a single-use human approval warrant.
4. Built for operational safety: single quote lifecycle with atomic multi-signer acceptance, Latin/WinAnsi PDFs alongside full UTF-8 HTML buyer rooms, stable composer `Idempotency-Key`, provider-aware SES/Resend outbox (`DELIVERY_UNCERTAIN` + admin `confirm-sent`), separated calendar event vs Meet/Teams join URLs, and 1-click `/governance` recovery.
5. Honest scope and clear docs: bring your own Gmail, Microsoft 365, IMAP, Resend/SES, BYO Apollo (`ApolloProspectModal`, no bundled contact DB), and Slack App. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md` (four-type compatibility summary), and `docs/KNOWN-LIMITATIONS.md`. Start an empty workspace with `./deploy/single-host/up.sh` (or `--seed` for demo data).

## Product Hunt listing draft

> **Launch gate note:** Hold the Product Hunt launch until an operator completes a full live-provider first-10-minutes walkthrough (real sign-up, CSV import, real Gmail or M365 connect, pipeline, BYO Apollo prospect, send email, issue quote, buyer acceptance) with zero terminal intervention after install.

### Tagline

`Self-hosted Postgres CRM with approval-gated AI agents.`

### Short description (239 characters, max 260)

`An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Runs on PostgreSQL 18 alone with MCP warrants, Buyer Deal Rooms, and BYO mail and enrichment providers.`

### Maker first comment

Hey Product Hunt. We built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

Run `./deploy/single-host/up.sh` for an empty workspace (or pass `--seed` for a `b2b-core` SaaS demo). One single-host Compose stack starts PostgreSQL 18 (`103` `FORCE RLS` tables across `38` migrations), the Hono API with Rust/WASM query compilation, the background worker, the Next.js 16 operator app, and Astro 5 Buyer Deal Rooms, with no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, or custom MCP `2025-06-18` clients to `94` tools with exact-name allowlists, Zod-derived input schemas, cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated tools plus server-enforced agent cadence proposals pause until you approve a single-use `war_local_v1` warrant on `/governance`.
- **Sales pipeline, quotes, Buyer Deal Rooms, and verified calendar bookings.** Issue signed UTF-8 HTML buyer rooms alongside downloadable multi-page Latin/WinAnsi PDFs, enforce explicit quote lifecycle and atomic multi-signer acceptance, verify real Google Calendar or Microsoft 365 availability with separated event and video join links, protect accepted quotes and bookings with a provider-aware transactional outbox, and prevent double-bookings with PostgreSQL `btree_gist` exclusion constraints.
- **Practical founder operations without raw SQL.** Import from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSVs with server-backed dry-run previews, canonical ISO-4217 minor-unit money across 0-, 2-, and 3-decimal currencies, strict malformed-row quarantine, resumable manifests, and multi-column durable email suppressions, search and enrich with your own Apollo key in `ApolloProspectModal`, connect Gmail or Microsoft 365 with explicit privacy tiers, and resolve interrupted sends or outbox retries in 1 click on `/governance`.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md` for honest scope details, and tell us which agent-assisted sales workflow you want to govern next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards delivered over SSE.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, CSV import presets, and **Find prospects (Apollo)**.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML rooms, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` and PR CI are green across all checks (`.github/workflows/ci.yml` 5 top-level jobs: `rust-and-wasm`, `next-app`, `workspace` including `pnpm run evidence:check`, the `56`-journey PostgreSQL 18 suite, and the `13`-flow Chromium E2E suite, `typescript-and-postgres18`, and `standalone`, plus Vercel checks), and confirm `pnpm run verify:founder` (`56` journeys on `main`, including real `pg_dump` + `psql` restore and incremental `0001..0030` to `0038` upgrade check), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`13` `playwright-core` Chromium flows across Next.js and Astro), and `pnpm run verify:release` pass.
2. Complete the operator pre-announcement gates in `docs/OSS-RELEASE-CHECKLIST.md` (single-host restore check on `0001` through `0038` with 38-file digest `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b`, plus authorized live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES checks).
3. Confirm `CHANGELOG.md` has an accurate dated release section aligned with all merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` (`verify-candidate` gate including `verify:founder` and `verify:ui:prod`, followed by multi-arch builds) to publish `linux/amd64` and `linux/arm64` images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and the X thread (and Product Hunt once live-provider first-10-minutes walkthrough passes) with the 3-minute demo recording, the five gallery screenshots, and links to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`.
