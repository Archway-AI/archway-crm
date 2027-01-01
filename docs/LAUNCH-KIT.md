# Open-source launch kit (Show HN, GitHub Release, X, and Product Hunt)

This document holds ready-to-publish copy, verified measurements, the 3-minute flagship demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

- **Own your data.** Single PostgreSQL 18 database with `102` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `36` forward-only migrations, zero runtime DDL, Apache-2.0 license, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your sales process.** Contacts, companies, deals with canonical stage-derived forecasting, custom objects, tasks, provider-threaded email conversations with explicit privacy tiers, quotes with downloadable PDFs, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Control your agents.** Default-deny `94`-tool MCP `2025-06-18` server with Zod-derived schemas, keyset cursor pagination on `crm_query_records`, `9` warrant-annotated high-risk tools, server-enforced human approval proposals for agent-originated cadences (`/governance?proposal=<id>`), cross-process PostgreSQL hourly mutation budgets, and single-use local or Action Ledger warrants (`/governance?warrant=<actionId>`).
- **Bring your providers.** Connect your own Gmail, Microsoft 365 (`Mail.ReadWrite` plus `Mail.Send`), IMAP/SMTP, Resend, AWS SES, BYO Apollo prospect discovery and enrichment, Slack, and AI models behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings without bundling a proprietary contact database.

## Show HN title

Primary title (78 characters, under the 80-character limit):

`Show HN: Archway CRM, a self-hosted Postgres CRM with approval-gated AI agents`

Alternative titles:

1. `Show HN: Archway CRM, an Apache-2.0 self-hosted Postgres CRM with MCP warrants` (78 chars)
2. `Show HN: Self-hosted Postgres 18 B2B CRM with approval-gated AI agents` (70 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

The stack is Apache-2.0 with zero `ee/` paywalls and runs on PostgreSQL 18 alone with no Redis, Kafka, or Temporal required. Run `./deploy/single-host/up.sh` for an empty workspace (active 6-stage `sales` pipeline, zero demo records, outbound sequences disabled by default), or pass `--seed` for the `b2b-core` SaaS demo workspace (`Acme Cloud Systems`). Architecture, setup, compatibility, and candid limitations live in `docs/ARCHITECTURE.md`, `deploy/DEPLOY.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md`.

What makes the architecture different:

1. **Single PostgreSQL 18 core with `FORCE ROW LEVEL SECURITY`.** The API and worker connect as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) across `102` `FORCE RLS` tables (`36` forward-only migrations) and refuse to boot under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` in a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. Custom objects store JSONB alongside a typed `crm_field_index` side-index, keeping `pg_catalog` constant size (`O(1)`).
2. **Rust and WebAssembly query compiler (`crates/crm-kernel`).** Record-view filters, natural-language queries, custom-object sorts, and MCP record queries compile inside `crm_kernel.wasm` to parameterized SQL with canonical `NULLS LAST` keyset cursors (`20.66 us` avg on Apple M3). `pnpm run build` compiles the WebAssembly binary automatically via `--if-missing` using local `cargo` or Docker.
3. **Default-deny MCP `2025-06-18` server with single-use warrants and server-enforced cadence governance.** Scoped agent keys (`acrm_ag.<org>.<hex>`) start with zero tools until exact names are listed in `allowed_tools`. All `94` tool schemas generate directly from runtime Zod validators (`packages/mcp/src/schema.ts`), and `crm_query_records` supports keyset cursor pagination. Nine warrant-annotated high-risk tools (such as `crm_issue_quote`, `crm_advance_deal_stage` to `closed_won`, `crm_propose_merge`, batch backfills, and destructive pipeline edits) pause for a single-use, target-bound human warrant (`war_local_v1` or `war_v1`) at `/governance?warrant=<actionId>`. Agent-originated cadence enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side, queuing system-only `cadence_send` proposals to `/governance?proposal=<id>` that block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`) and require a single-use `crm.cadence.send` warrant before dispatch.
4. **Data integrity and operational safety across migration, mail, and retries.**
   - **Migration, canonical stages, and ISO-4217 money:** Generic single-object imports (`POST /v1/bulk/csv/chunked` with resumable manifests in `crm_import_manifests` and untruncated per-row reconciliation in `crm_import_manifest_rows`) and incumbent multi-object migrations (`POST /v1/import/migrate`) share `packages/contracts/src/money.ts` (exact `BigInt` ISO-4217 scaling for 0-, 2-, and 3-decimal currencies, quarantining invalid or conflicting codes), `parseStrictCsvMatrix` (rejecting malformed rows including `"Quoted"junk`), and `resolveCanonicalDealStageTx` (stage-derived forecasting, database trigger `crm_deals_validate_pipeline_stage`, and `ambiguous_rejected` quarantine for ambiguous incumbent stage labels).
   - **Durable suppression and privacy-tiered mail:** Opt-outs and hard bounces persist in `crm_email_suppressions` (`no_delete_tables`) and `crm_contact_email_identities` across primary, secondary, historical, and archived addresses until explicit audited re-consent. Gmail and Microsoft 365 OAuth onboarding lets operators choose `privacy_tier` (`subject_and_metadata` default, `full_content`, or `metadata_only`, never fabricating `Re: <Contact Name>` subjects). Microsoft 365 requests `Mail.ReadWrite` plus `Mail.Send`, selects `internetMessageHeaders` on delta sync, and fails closed with `MAILBOX_INSUFFICIENT_SCOPE` when legacy bindings lack send permission.
   - **Crash-safe idempotency and outbox recovery:** Authenticated REST writes with `Idempotency-Key` reconcile stale claims against committed state on quote issue, `compose-email`, public booking, and chunked CSV import (`apps/api/src/idempotency-reconcile.ts`) when callers preserve the original key, and enter non-reclaimable `receipt_uncertain` (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`) when an outcome cannot be confirmed. Quote acceptances and calendar bookings enqueue into `crm_buyer_effect_outbox` inside the business transaction, and `/governance` **Delivery & Operations Health** gives 1-click recovery actions.
   - **Clear scope boundaries:** Bring your own Gmail, Microsoft 365, Resend/SES, Slack, and Apollo credentials (`env:CRM_ENRICH_APOLLO_KEY`, no bundled contact DB or dialer). Bulk marketing campaigns, DAG workflow engines, B2C CDPs, and ticket SLA helpdesks stay out of scope in separate repositories.
5. **Measured performance and transparent verification scope.** Over real loopback HTTP and PostgreSQL 18.7 (`FORCE RLS`) across 5 isolated trials (`SELECT 1` p50 `3.69 ms` over a LAN SSH tunnel), `POST /v1/objects/company/query` (`LIMIT 50`) ran at `7.21 ms` p50 at 500 companies and `9.05 ms` p50 at 5,000 companies; `GET /v1/pipelines/board` ran at `9.84 ms` p50 (60 deals) and `30.25 ms` p50 (600 deals). Automated CI runs `44` live PostgreSQL 18 journeys (`pnpm run verify:founder`, including incremental `0001..0030` to `0036` upgrade verification and real `pg_dump` plus `psql` restore), `11` production-backed headless Chromium flows via Apache-2.0 `playwright-core` (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`, mandatory in CI and `.github/workflows/release-images.yml`), and `pnpm run verify:release` using deterministic local adapters for external providers. Live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES account checks remain explicit operator pre-deployment gates in `docs/OSS-RELEASE-CHECKLIST.md`.

Try it locally (`./deploy/single-host/up.sh` or `./deploy/single-host/up.sh --seed`) or inspect the live preview at `https://crm.archwayai.com`. Happy to answer questions about the Rust/WASM query compiler, PostgreSQL 18 `FORCE RLS`, crash-safe idempotency reconciliation, or approval-gated MCP agents.

## 3-minute flagship launch demo script

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. This walkthrough shows one connected founder story: import real CRM data with reconciliation, create a deal, let an agent propose a quote, approve the action as a human, deliver the quote to a buyer who accepts it, and inspect the updated record and audit trail.

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the positioning: open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. |
| `0:25 to 1:00` | Cursor or Claude Desktop (MCP) + `/pipeline` | Ask the scoped agent to inspect an active deal in `Negotiation` and issue a quote. The agent calls `crm_issue_quote` over `/v1/mcp`. Show the response pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and deep link `/governance?warrant=act_local_...`. |
| `1:00 to 1:35` | `/governance?warrant=act_local_...` | Open the deep link in the operator browser. Inspect the pending warrant card showing the target quote, recipient email, amount, and requesting agent slug. Select **Approve** to mint the single-use `war_local_v1` warrant token. |
| `1:35 to 2:15` | Outgoing quote email + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant to issue the quote and open the signed Buyer Deal Room (`/q/pt1....`) on Astro 5. Select **Download PDF** to verify the quote PDF renders cleanly on desktop and mobile with zero internal delivery metadata exposed. |
| `2:15 to 2:45` | Buyer Deal Room, `/pipeline`, and `/governance` | Enter buyer details and select **Accept Quote**. Refresh `/pipeline` to show the deal moved atomically to the won stage with `accepted` status, then open `/governance` **Delivery & Operations Health** to show buyer-effect outbox completion and the consumed warrant (replay fails closed with `403 INVALID_WARRANT`). |
| `2:45 to 3:00` | GitHub README | Show `./deploy/single-host/up.sh` (empty workspace) and `./deploy/single-host/up.sh --seed` (demo) and point to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`. |

## GitHub Release notes draft (`v2.7.0`)

```markdown
# Archway CRM v2.7.0

An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

## Highlights

- **Single PostgreSQL 18 core (`102` `FORCE ROW LEVEL SECURITY` tables, `36` migrations `0001` through `0036`).** Least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), Rust/WASM `crates/crm-kernel` Filter AST compiler (`pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing`), and logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`) matching 36-file digest `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166`.
- **Canonical deal stages, ISO-4217 BigInt money, resumable manifests, and durable suppressions (PR `#96`).** Shared `resolveCanonicalDealStageTx` (`packages/db/src/deal-stage.ts`) with exact `$49,200` bundled forecast, database trigger `crm_deals_validate_pipeline_stage`, safe incumbent stage quarantine (`ambiguous_rejected`), shared ISO-4217 money parsing (`packages/contracts/src/money.ts`) and strict RFC-4180 CSV parsing (`parseStrictCsvMatrix` rejecting `"Quoted"junk`), resumable chunked manifests (`crm_import_manifests`, `crm_import_manifest_rows`, `409 IMPORT_MANIFEST_MISMATCH`), and durable org-scoped email suppressions (`crm_email_suppressions` in `no_delete_tables` + `crm_contact_email_identities` + audited `reconsentEmailSuppression`).
- **Server-enforced agent cadence governance and crash-safe REST idempotency (PR `#97`).** Agent-originated cadences persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side, queuing system-only `cadence_send` proposals deduplicated by `crm_agent_proposals_pending_cadence_step_uidx` into `/governance?proposal=<id>`, blocking agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`), and minting single-use `crm.cadence.send` warrants. Crash-safe REST idempotency reconciles stale claims via `apps/api/src/idempotency-reconcile.ts` and `rest_idempotency_key` columns on `crm_quotes`, `crm_bookings`, and `crm_import_manifests`.
- **MCP `2025-06-18` cursor pagination, Zod-derived tool schemas, and OpenAPI 3.1 contract parity (PR `#94`).** Added keyset cursor pagination to `crm_query_records`, generated JSON Schemas for all `94` MCP tools (`9` warrant-annotated) directly from runtime Zod schemas (`packages/mcp/src/schema.ts`), and verified OpenAPI 3.1 (`309` paths, `372` total ops, `366` `/v1` ops, `242` component schemas, `39,755` bytes hosted / `39,729` bytes local gzipped) across three tiers: (1) route coverage and path-parameter name parity across all `366` registered `/v1` operations (`309` paths) against live Hono `app.routes`, plus typed JSON request bodies (`apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`), (2) bidirectional runtime query and path parameter spying across `32` probed operations (`31` paths, including pipeline and stage deletion) and `11` Zod component schemas (`apps/api/test/openapi-parameter-parity.test.mjs`), plus live PostgreSQL 18 contract checks on pipeline and stage CRUD and delete and `18` routes (`apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs`), and (3) runtime response schema validation across core founder and contract-tested endpoints (not every secondary route).
- **Microsoft 365 scopes, mailbox privacy tiers, Apollo identity validation, and Slack card updates (PR `#95`).** Upgraded M365 OAuth to `Mail.ReadWrite` + `Mail.Send` with `MAILBOX_INSUFFICIENT_SCOPE` pre-flight and Graph delta `$select=...internetMessageHeaders`, added OAuth `privacy_tier` choice (`subject_and_metadata` default, `full_content`, `metadata_only`) with real reply subjects, unified Apollo single and bulk identity validation (`validateApolloPersonIdentity`, `claimedApolloIds`), and added SSRF-safe Slack `response_url` decision card updates (`https://hooks.slack.com/`).
- **Portable Playwright Chromium E2E, 44-journey PostgreSQL 18 suite, and contributor architecture map (PR `#100` and Wave 6E docs).** Expanded `verify:founder` to `44` journeys (including incremental `0001..0030` to `0036` upgrade verification), migrated `verify:ui:prod` to a portable Apache-2.0 `playwright-core` driver running `11` Chromium flows natively in CI and `.github/workflows/release-images.yml`, created `docs/ARCHITECTURE.md`, and slimmed `README.md`.

## Verification and known scope boundaries

- Verified against real PostgreSQL 18, real loopback HTTP, and real headless Chromium (`playwright-core`) via `pnpm run verify:founder` (`44` journeys including real `pg_dump` + `psql` restore and incremental upgrade), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`11` Next.js + Astro flows against live `crm-api` and PostgreSQL 18), and `pnpm run verify:release` (`7` fail-closed gates), using deterministic local adapters for external providers.
- Tagged multi-arch container releases pass through the `verify-candidate` gate (including `verify:founder` and `verify:ui:prod`) in `.github/workflows/release-images.yml`.
- Live third-party account checks (real Gmail, Microsoft 365, Apollo, Slack, and Resend/SES accounts) remain operator pre-deployment gates documented in `docs/OSS-RELEASE-CHECKLIST.md`.
- See `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md` for package ownership, the MCP workflow matrix, operational limits, and benchmark scale boundaries.

## Container images

Multi-arch (`linux/amd64`, `linux/arm64`) images publish to `ghcr.io/archway-ai/crm-{api,worker,app,portals}:2.7.0` after `verify-candidate` succeeds.
```

## X launch thread draft

1. Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Apache-2.0, zero `ee/` paywalls, PostgreSQL 18 only, no Redis or Kafka. https://github.com/Archway-AI/archway-crm
2. Data integrity lives in PostgreSQL 18: `102` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `36` migrations, least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), database-enforced deal stages, durable non-deletable email suppressions, and a Rust/WASM query compiler (`crates/crm-kernel`).
3. AI agents connect over a default-deny `94`-tool MCP `2025-06-18` server with Zod-derived schemas, keyset cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated tools plus server-enforced agent cadences pause at `/governance` for a single-use human approval warrant.
4. Built for operational safety: ISO-4217 BigInt money parsing, strict RFC-4180 CSV with resumable manifests, privacy-tiered Gmail and Microsoft 365 sync (`Mail.ReadWrite` + `Mail.Send`), crash-safe REST idempotency reconciliation, transactional `crm_buyer_effect_outbox`, and 1-click `/governance` recovery.
5. Honest scope and clear docs: bring your own Gmail, Microsoft 365, IMAP, Resend/SES, BYO Apollo (`ApolloProspectModal`, no bundled contact DB), and Slack App. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md`. Start an empty workspace with `./deploy/single-host/up.sh` (or `--seed` for demo data).

## Product Hunt listing draft

> **Launch gate note:** Hold the Product Hunt launch until an operator completes a full live-provider first-10-minutes walkthrough (real sign-up, CSV import, real Gmail or M365 connect, pipeline, BYO Apollo prospect, send email, issue quote, buyer acceptance) with zero terminal intervention after install.

### Tagline

`Self-hosted Postgres CRM with approval-gated AI agents.`

### Short description (239 characters, max 260)

`An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Runs on PostgreSQL 18 alone with MCP warrants, Buyer Deal Rooms, and BYO mail and enrichment providers.`

### Maker first comment

Hey Product Hunt. We built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

Run `./deploy/single-host/up.sh` for an empty workspace (or pass `--seed` for a `b2b-core` SaaS demo). One single-host Compose stack starts PostgreSQL 18 (`102` `FORCE RLS` tables across `36` migrations), the Hono API with Rust/WASM query compilation, the background worker, the Next.js 16 operator app, and Astro 5 Buyer Deal Rooms, with no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, or custom MCP `2025-06-18` clients to `94` tools with exact-name allowlists, Zod-derived input schemas, cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated tools plus server-enforced agent cadence proposals pause until you approve a single-use `war_local_v1` warrant on `/governance`.
- **Sales pipeline, quotes, downloadable PDFs, Buyer Deal Rooms, and verified calendar bookings.** Issue signed buyer rooms and PDFs, verify real Google Calendar or Microsoft 365 availability before confirming bookings, gate buyer confirmation emails on external calendar creation, protect accepted quotes and bookings with a transactional outbox, and prevent double-bookings with PostgreSQL `btree_gist` exclusion constraints.
- **Practical founder operations without raw SQL.** Import from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSVs with server-backed dry-run previews, ISO-4217 BigInt money scaling, strict malformed-row quarantine, resumable manifests, and durable email suppressions across primary and secondary addresses, search and enrich with your own Apollo key in `ApolloProspectModal`, connect Gmail or Microsoft 365 with explicit privacy tiers, and resolve interrupted sends or outbox retries in 1 click on `/governance`.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md` for honest scope details, and tell us which agent-assisted sales workflow you want to govern next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards delivered over SSE.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, CSV import presets, and **Find prospects (Apollo)**.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable PDF quotes, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` and PR CI are green across all checks (`.github/workflows/ci.yml` 5 top-level jobs: `rust-and-wasm`, `next-app`, `workspace` including the 44-journey PostgreSQL 18 and 11-flow Chromium E2E steps, `typescript-and-postgres18`, and `standalone`, plus Vercel checks), and confirm `pnpm run verify:founder` (`44` journeys including real `pg_dump` + `psql` restore and incremental `0001..0030` to `0036` upgrade check), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`11` `playwright-core` Chromium flows across Next.js and Astro), and `pnpm run verify:release` pass.
2. Complete the operator pre-announcement gates in `docs/OSS-RELEASE-CHECKLIST.md` (single-host restore check on `0001` through `0036` with 36-file digest `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166`, plus authorized live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES checks).
3. Confirm `CHANGELOG.md` has an accurate dated release section aligned with all merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` (`verify-candidate` gate including `verify:founder` and `verify:ui:prod`, followed by multi-arch builds) to publish `linux/amd64` and `linux/arm64` images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and the X thread (and Product Hunt once live-provider first-10-minutes walkthrough passes) with the 3-minute demo recording, the five gallery screenshots, and links to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`.
