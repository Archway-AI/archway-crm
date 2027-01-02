# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

**An Apache-2.0, self-hosted PostgreSQL sales CRM for technical founders who own their customer data and delegate work to human-approved AI agents.** Currently in **Developer Preview** while live third-party provider and native Linux `x86_64` operator gates remain open.

## What works today

| Area | Maturity | Current status and open gates |
|---|---|---|
| Core CRM, PostgreSQL 18 `FORCE RLS` (`111` tables, `42` migrations), Rust/WASM query kernel | **Developer Preview ready** | `68` live PostgreSQL 18.7 journeys and `16` Playwright Chromium flows verified; `0` grandfathered N+1 DB loops; single-host ARM64 and Rosetta AMD64 cold Docker install and logical restore verified at commit `7cf01de` |
| Commercial quotes, canonical subscriptions (`/subscriptions`), cohort NDR/GRR, and Buyer Deal Rooms | **Developer Preview ready** | Effective-dated `crm_subscriptions` and `crm_subscription_revisions` with rollover reconciliation and 50-row cursor pagination, exact multi-currency ARR waterfall and cohort NDR/GRR, single canonical model (`b2b-core` defines `workspace_deployment`), quote-to-subscription write-through, atomic multi-signer acceptance, Latin/WinAnsi PDFs, UTF-8 HTML rooms, and transactional buyer outbox verified; live Resend/SES delivery gate pending |
| Governed MCP (`104` tools), Ask & Act, typed agent proposals, and single-use warrants | **Developer Preview ready** | `104/104` Zod-derived MCP `2025-06-18` tools (`48` read-only, `56` read-write, `11` warrant-annotated), `340/340` TypeScript and Python SDK parity across `337` OpenAPI paths (`412` registered Hono routes), whole-pipeline SQL Ask aggregation, RBAC `visibility_scope` and `arpa_cents` redaction, single-transaction atomic proposals, hourly PG budgets, and blocked agent self-approval verified |
| Migration v2, Migration Studio, per-list custom attributes, and reversible record merges | **Developer Preview ready** | Chunked multi-entity Migration v2 with conflict-aware rollback protecting post-migration quotes and dependent work, `update` / `skip` / `fail` dedupe strategies across plan and commit, explicit zero-inferred row accounting (`balanced` vs `clean`), `chunk_limit` partial resume, Folk list dry-run planning, staged CSV purge, Migration Studio persistence on reconciliation, typed per-list custom attributes, and reversible record merges with 1-click undo preserving `withdrawn` consent |
| PostgreSQL 18.7 scale benchmark (`25k` people, `5k` deals, `500k` activities) | **Benchmarked (single-host PG 18.7)** | `POST /v1/search/hybrid` `8.73 ms` p50 (`206.5x` faster than prior `1,802.49 ms` baseline via migration `0041` GIN `BitmapOr`), `GET /v1/today` `10.34 ms` p50, `POST /v1/objects/person/query` `1.99 ms` p50, `GET /v1/analytics/renewals` `5.52 ms` p50, paginated 5k-deal Kanban `17.76 ms` p50, and 500k-activity Record 360 `3.69 ms` p50 in [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| Live third-party integrations (Gmail, M365, Google/M365 Calendar, Resend, SES, Apollo, Slack) | **Pending live-provider operator gate** | Historical Gmail and Microsoft 365 mailbox backfill preserving exact historical `last_contacted_at` recency, M365 `410` cursor recovery with fail-closed cadence deferral, bounded per-tick backfill budgets, deal relationship intel, reply-routing self-test probes, Gmail `DRAFT` exclusion, Apollo conflict and confidence guards, deterministic Google Calendar IDs, safe self-hosted reply-to and BCC fallback, and local contract suites pass; live operator-account verification tracked in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) |
| Native non-Rosetta Linux `x86_64` host Docker install and restore | **Pending operator gate** | Native `arm64` (`459.79s` cold) and Rosetta 2 `amd64` (`158.81s` cold) verified at commit `7cf01de` through migration `0038`; native non-Rosetta `x86_64` Linux host check through migration `0042` stays open |

## Verified customer-outcome evidence

Each founder-facing operational outcome below maps to concrete, reproducible live PostgreSQL 18.7, headless Chromium, or workflow verification suites rather than unverified claims.

| Founder outcome | Verified behavior | Reproducible suite |
| --- | --- | --- |
| Safe migration rollback without deleting post-migration quotes or dependent work | Default and `force: true` rollback fail closed with `409 ROLLBACK_CONFLICT` (`dependent_table: "crm_quotes"`) and zero deletions even when `crm_deals.updated_at` is unchanged; `skip_modified: true` enters `partially_rolled_back`, keeps quoted deals, line items, and parent companies, restores `stage_entered_at`, and preserves `crm_email_suppressions` | Journey 65 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14a-migration-v2-trust-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` |
| Predictable duplicate handling across dry-run plan and commit (`dedupe_strategy`) | `fail` marks `has_blocking_conflicts: true` in `/plan` and aborts `/commit` with `409 DEDUPE_CONFLICT` and zero writes; `skip` leaves existing records untouched while still enforcing sticky `withdrawn` consent; `update` records identical rows as `unchanged` and changed rows as `updated` | Journey 65 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14a-migration-v2-trust-live-pg.test.mjs` |
| Exact zero-inferred row accounting and formula-neutralized reconciliation CSV | Email-less contacts emit explicit `skipped` (`missing_identity_key`) item rows so `balanced: true`, `clean: false`, `unaccounted: 0`, and `?format=csv` exports every accounted source row with formula neutralization | Journey 66 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14a-migration-v2-trust-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` |
| Chunk integrity, incremental `chunk_limit` resume, Folk list dry-run, and staged CSV purge | Sequence gaps fail with `422 CHUNK_SEQUENCE_GAP`; `chunk_limit: 1` commits `partial` and resumes cleanly to `completed`; Folk dry-run predicts lists without writing `crm_lists`; standalone list chunks resolve existing workspace records; admin `DELETE /v1/migrations/jobs/:id/staged-payloads` clears `payload_csv` idempotently and blocks replan with `409 STAGED_PAYLOAD_PURGED` | Journey 66 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14a-migration-v2-trust-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` |
| Effective-dated subscription ARR, rollover convergence, and dedicated `/subscriptions` pagination | Future-dated churn and renewals preserve current ARR until `effective_from`, exclude `paused` and `pending` rows from active paying ARR, converge `crm_subscriptions` and `crm_companies.arr_cents` on rollover via `reconcileDueSubscriptionsAndCompanyArr`, keep one canonical model (`workspace_deployment` sample object), and paginate 51+ subscriptions with working status filter reset on `/subscriptions` | Journey 67 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14b-subscriptions-mailbox-recency-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` |
| Historical mailbox backfill without corrupting `last_contacted_at` recency | Two-year-old historical messages set `last_contacted_at` to actual `occurred_at` on untouched contacts, preserve newer recency on recently contacted people, ignore failed delivery attempts, and converge cleanly across out-of-order replay | Journey 68 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14b-subscriptions-mailbox-recency-live-pg.test.mjs` |
| M365 `410` cursor recovery and time-budgeted backfill isolation | Expired `syncStateNotFound` (`410`) cursors clear safely, mark the mailbox reconciling, defer outbound cadences fail-closed (`deferred_mailbox_unhealthy`), and recover cleanly on the next tick while bounded backfill yields back to `queued` on tick budget expiry | Journey 68 in `scripts/verify-founder-journey.mjs`, `packages/workers/test/wave14b-m365-recovery-and-backfill-budget.test.mjs` |
| Fail-closed release asset packaging and SHA-256 verification | Tag builds create a draft GitHub Release if absent, upload `crm_kernel.wasm`, `archway-crm-extension.zip`, and `SHA256SUMS.txt`, fail if any asset is missing or zero-byte, and re-download to run `sha256sum -c` | `.github/workflows/release-images.yml` |

- **Own your customer data.** Run on a single PostgreSQL 18 database with tenant-scoped `FORCE ROW LEVEL SECURITY` (`111` tenant tables across `42` SQL migrations, 42-file SHA-256 digest `dc7d0e0d4c3bc4f7d836ae8f964ffc6602edb473fbc0025c863715c35dce40ed`), zero runtime DDL for custom objects, Apache-2.0 licensing, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run a complete B2B sales workflow.** Manage companies, contacts, multi-pipeline deals with per-stage keyset pagination and `won_at`-anchored UTC forecasting, curated lists with typed per-list custom attributes, reversible record merges with 1-click undo, canonical effective-dated subscriptions on `/subscriptions` with multi-currency cohort NDR/GRR, provider-threaded email with historical backfill and reply-routing self-tests, currency-aware quotes, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Govern AI agents with explicit permissions and approvals.** Connect Claude Desktop, Cursor, Codex, or custom MCP `2025-06-18` clients (`104/104` Zod-derived tools with plain JSON object `structuredContent`) using `archway-crm mcp-config`, exact-name tool allowlists, cross-process PostgreSQL hourly mutation budgets, server-enforced approval proposals for agent-originated cadences, and single-use human warrants before high-risk actions run.
- **Connect your own mailbox and prospecting providers.** Bring your own Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, Apollo enrichment and prospecting key (`env:CRM_ENRICH_APOLLO_KEY`, no bundled contact database), Slack, and AI model keys behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings.

<table>
  <tr>
    <td><img src="docs/assets/crm-today-workspace.png" alt="Archway CRM Today workspace with pending quote approval and rotting deal SLA alerts" width="100%" /><br /><sub><strong>Today workspace (<code>/today</code>).</strong> Pending approvals, rotting deal SLAs, and daily tasks.</sub></td>
    <td><img src="docs/assets/crm-pipeline-board.png" alt="Archway CRM B2B Sales pipeline board with stage probabilities and rotting indicators" width="100%" /><br /><sub><strong>Pipeline board (<code>/pipeline</code>).</strong> Weighted forecast, stage probabilities, and SLA flags.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/crm-directory-companies.png" alt="Archway CRM Companies directory with saved views, filters, import, and export" width="100%" /><br /><sub><strong>Companies directory (<code>/directory/company</code>).</strong> Spreadsheet grid, saved views, and CSV import.</sub></td>
    <td><img src="docs/assets/crm-ask-workspace.png" alt="Archway CRM Ask workspace with inline deal table, SVG pipeline chart, and human approval gate" width="100%" /><br /><sub><strong>Ask and Act (<code>/ask</code>).</strong> Grounded answers, inline SVG charts, and approval-gated actions.</sub></td>
  </tr>
</table>

[![Archway CRM interactive buyer deal room and quote portal](docs/assets/crm-deal-room-portal.png)](https://portals.crm.archwayai.com/q/demo)

## Quickstart

### Local Docker quickstart

Expected startup time depends on whether you pull prebuilt images or compile from source:

- **Prebuilt images (`< 2 minutes`).** Pull multi-arch GHCR images (`CRM_IMAGE_TAG` in [deploy/docker-compose.prod.yml](deploy/docker-compose.prod.yml)), run PostgreSQL 18 migrations, and start the stack. Published by [`.github/workflows/release-images.yml`](.github/workflows/release-images.yml) on release tags (latest tag `v2.6.1`; `v2.7.0` stays held pending operator gates in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md)). Release tags also attach SHA-256-verified `crm_kernel.wasm`, `archway-crm-extension.zip`, and `SHA256SUMS.txt`.
- **First cold build from source (`~7 to 8 minutes` on `arm64`, `459.79s` measured).** `./deploy/single-host/up.sh` compiles the Rust/WASM query kernel and builds all workspace images locally (`9.95s` warm rebuild on `arm64`; `158.81s` under Rosetta 2 `amd64` with WASM cache reuse at commit `7cf01de`).

Install Docker, OpenSSL, `curl`, and `python3`, then start an empty standalone workspace on PostgreSQL 18 (active 6-stage `sales` pipeline, zero demo records, `CRM_MAIL_PROVIDER=sandbox`, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`, fail-closed auth):

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh
```

Pass `--seed` (`./deploy/single-host/up.sh --seed`) if you want the pre-seeded `b2b-core` SaaS demo (`Acme Cloud Systems`, sample deals, quotes, and signed buyer portal links). `./deploy/single-host/up.sh` writes random secrets to `deploy/.env` (mode `0600`), migrates PostgreSQL 18 as `crm_admin` to provision least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), and starts `crm-api` (`:4201`), `crm-worker`, `crm-app` (`:3020`), and `crm-portals` (`:4321`).

Run this end-to-end sequence against the freshly started stack with zero external credentials:

1. **Create the local admin account.** Open `http://127.0.0.1:3020/sign-in` to initialize your standalone admin user. The API explorer runs at `http://127.0.0.1:4201/v1/docs` and buyer portals run at `http://127.0.0.1:4321/`.
2. **Import sample deals with dry-run reconciliation (`POST /v1/bulk/csv`).** Load the standalone workspace token from `deploy/.env`, preview two sample deals keyed by `Record ID` (`unique_field: "external_id"`) with `dry_run: true`, then apply them idempotently with `dry_run: false` (for multi-object HubSpot, Salesforce, Attio, Folk, or Apollo CSVs, run the containerized `archway-crm import` CLI or `POST /v1/import/migrate` in [docs/MIGRATING.md](docs/MIGRATING.md)):
   ```sh
   API="http://127.0.0.1:4201"
   TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
   CSV=$(printf '%s\n' \
     'Record ID,Deal Name,Amount,Deal Stage,Close Date,Owner' \
     'deal_velocity_1,Velocity Cloud Annual Platform,$68000,proposal,2027-02-15,alice' \
     'deal_northstar_1,Northstar Website Redesign Sprint,$28000,discovery,2027-01-30,marcus')
   for DRY in true false; do
     curl -fsS "$API/v1/bulk/csv" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
       -d "$(python3 -c 'import json,sys; print(json.dumps({"object_slug":"deal","unique_field":"external_id","dry_run":sys.argv[1]=="true","csv_text":sys.argv[2]}))' "$DRY" "$CSV")"
   done
   ```
3. **Mint a scoped agent key (`POST /v1/agents/principals`) and draft a quote over `/v1/mcp` using `$AGENT_KEY`.** The agent key holds only exact `allowed_tools` and never uses the admin token:
   ```sh
   AGENT_KEY=$(curl -fsS "$API/v1/agents/principals" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"slug":"demo_deal_desk","display_name":"Demo Deal Desk","allowed_tools":["crm_query_records","crm_create_quote","crm_issue_quote"]}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["api_key"])')
   DEAL_ID=$(curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"deal","sort":{"field":"amount_cents","dir":"desc"},"compact":true,"limit":5}}}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["structuredContent"]["rows"][0]["id"])')
   QUOTE_ID=$(curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_create_quote\",\"arguments\":{\"deal_id\":\"$DEAL_ID\",\"title\":\"Velocity Cloud Annual Order\",\"currency\":\"USD\",\"recipient_email\":\"elena@velocitycloud.io\",\"line_items\":[{\"name\":\"Annual Platform\",\"quantity\":1,\"unit_price_cents\":6800000}]}}}" \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["structuredContent"]["quote"]["id"])')
   curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_issue_quote\",\"arguments\":{\"quote_id\":\"$QUOTE_ID\",\"recipient_email\":\"elena@velocitycloud.io\"}}}"
   ```
4. **Approve the action in `/governance` and redeem the single-use warrant.** `crm_create_quote` creates a draft (`sync_to_deal` defaults to `false`, leaving the deal forecast unchanged), and `crm_issue_quote` pauses with `governed: "pending_approval"`, returning `actionId` and `approvalUrl` (`http://127.0.0.1:3020/governance?warrant=<actionId>`). Open `/governance` to inspect the target and approve the action. Approval displays the single-use `war_local_v1` `warrant_token` to copy into `WARRANT_TOKEN` and redeem by re-calling `crm_issue_quote`:
   ```sh
   WARRANT_TOKEN="war_local_v1.REPLACE_WITH_TOKEN_FROM_GOVERNANCE"
   curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_issue_quote\",\"arguments\":{\"quote_id\":\"$QUOTE_ID\",\"recipient_email\":\"elena@velocitycloud.io\",\"warrant_token\":\"$WARRANT_TOKEN\"}}}"
   ```
   Under default `CRM_MAIL_PROVIDER=sandbox`, redeeming the warrant returns `delivery_status: "simulated"` (`simulated: true`) and leaves the quote in `pending_approval` (opening `/q/<token>` in read-only preview mode with `409 QUOTE_NOT_ISSUED` on acceptance) until you configure Resend or AWS SES for live delivery (`status: "sent"`).

Stop the local stack with `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down`. For a scripted multi-agent claim and handoff demo, see [examples/deal-handoff.md](examples/deal-handoff.md).

### Production setup

Complete these steps before exposing Archway CRM to real customers or importing live revenue data:

- **Hosted HTTPS origins, verified sender & reply routing, backups, and restore checks.** Follow [deploy/DEPLOY.md](deploy/DEPLOY.md) to set non-loopback `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL`, configure a verified Resend or AWS SES sender (`CRM_MAIL_PROVIDER=resend` or `ses`, with `CRM_MAIL_REPLY_TO_DOMAIN` left empty until you configure a real inbound MX domain so outbound replies route safely to your monitored `CRM_MAIL_FROM` inbox), run `deploy/single-host/backup.sh`, and verify restore readiness (`deploy/single-host/verify-restore.sql` returning `CRM_RESTORE_READY`) before enabling automated outbound (`CRM_DISABLE_AUTOMATED_OUTBOUND=0`).
- **Mailbox and calendar OAuth.** Follow [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console and Microsoft Entra ID app registration, `privacy_tier` choice, and live sync checks.
- **Slack interactive approvals.** Follow [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) for `$secretRef` credentials, fail-closed `X-Slack-Signature` verification, and `response_url` decision card updates.

## Capabilities and boundaries

Archway CRM focuses on self-hosted B2B sales workflows. Every capability notes its exact scope and evidence level in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

- **Migration v2, historical activities, consent-preserving rollback, and `won_at` forecasting.** Migration v2 (`POST /v1/migrations/jobs`, Migration Studio UI, and `archway-crm import`) imports chunked multi-entity exports (companies, contacts, deals, historical activities, tasks, and curated lists), infers and registers custom fields, exports formula-neutralized CSV reconciliation reports (`?format=csv`), and rolls back jobs cleanly while preserving `crm_email_suppressions` and `withdrawn` consent. Generic browser CSV imports (`CsvImportWizardDialog`, `POST /v1/bulk/csv`, `POST /v1/bulk/csv/chunked`) preserve raw `amount` on currency-omitted updates so existing `JPY`, `KRW`, `KWD`, and `BHD` records keep their currency, execute chunked imports inside atomic `crm_import_manifest_chunks` transactions, and surface interrupted create-only imports across reloads via `GET /v1/bulk/csv/manifests`. Incumbent migrations recognize HubSpot and vendor internal headers (`hs_object_id`, `dealname`, `dealstage`, `deal_currency_code`, `CurrencyIsoCode`, `closedate`, `phone`, `mobilephone`) and quarantine `CURRENCY_CONFLICT`, `UNRECOGNIZED_CURRENCY_COLUMN`, and order-independent conflicting duplicate deals (`duplicate_deal_conflict`). Quarterly forecasts anchor booked won revenue to `crm_deals.won_at` in UTC and leave undated historical wins in `unattributed_won_cents`.
- **Multi-column email identities, reliable opt-out detection, historical backfill, and reply-routing self-tests.** Importers extract all addresses across primary, secondary, billing, backup, numbered, and delimited email columns, persist them in `crm_contact_email_identities` and `crm_email_suppressions` (`no_delete_tables`), preserve withdrawal across conflicting duplicate rows (`consent_conflict`), and block unacknowledged skipped email columns. Inbound unsubscribe messages resolve primary and secondary addresses, suppress every identity of the matched contact, block cross-cadence re-enrollment (`403 CONSENT_WITHDRAWN`), queue ambiguous replies for review, exclude Gmail `DRAFT`-labeled messages, and suppress unresolved senders at the address level. Historical mailbox backfill (`POST /v1/mailboxes/:id/backfill` for Gmail and Microsoft 365) supports pause, resume, cancel, rate-limit backoff, and relationship scoring across companies, contacts, and deals. Reply-routing self-tests (`POST /v1/mailboxes/:id/verify-reply-routing`) verify outbound and inbound loopback delivery with hashed-only probe tokens.
- **Per-list custom attributes, reversible merges, keyboard navigation, and onboarding.** Curated lists support typed per-list custom attributes (`PATCH /v1/lists/:slug/attributes`) with server-validated entry patching, filtering, and sorting (`GET /v1/lists/:slug/entries`). Record merges (`POST /v1/objects/:slug/merge`) persist full snapshots in `crm_record_merge_snapshots` and support 1-click undo (`POST /v1/records/merges/:id/undo`) that restores repointed records, links, and list entries while keeping `withdrawn` consent and email suppressions intact. Empty workspaces display a 3-step `/today` onboarding checklist, and pressing `?` opens the global Radix keyboard shortcuts modal.
- **Canonical subscriptions, cohort NDR/GRR, buyer-room deal protection, and multi-signer acceptance.** Effective-dated `crm_subscriptions` and `crm_subscription_revisions` compute exact telescoping ARR movement waterfalls (`beginning + new + expansion + reactivation - contraction - churn = ending`) and separated multi-currency cohort NDR and GRR (`GET /v1/analytics/saas-metrics`), with automatic quote-acceptance write-through that keeps one-time fees out of recurring ARR and RBAC redaction of `arpa_cents` and ARR totals when `company.arr_cents` is hidden. Sharing a buyer room (`POST /v1/abm/rooms`) rejects open deals without quotes (`409 QUOTE_REQUIRED_FOR_BUYER_ROOM`) and closed deals (`409 DEAL_ALREADY_CLOSED`) without rewriting deal value or currency. `packages/contracts/src/quote-pricing.ts` unifies one-time, monthly, and annual SaaS billing intervals across the estimator, `CpqQuoteBuilder`, `createQuote` (`sync_to_deal: false` default), emails, Astro buyer rooms (`/q/[token]`), and multi-page Latin/WinAnsi PDFs (`X-Quote-PDF-Charset: winansi`, `X-Quote-PDF-Unsupported-Glyphs`).
- **Whole-pipeline Ask aggregation, PG 18.7 GIN hybrid search, atomic typed proposals, and delivery safety.** `/v1/agent/ask` and `/v1/agent/ask/v2` compute authoritative whole-pipeline SQL aggregates across all visible deals, separate mixed currencies per stage in prose and `AskRichArtifacts`, and enforce RBAC `row_scope` and record `visibility_scope`. `POST /v1/search/hybrid` uses migration `0041` (`public.crm_hybrid_search_candidate_ids`) to run GIN full-text and trigram `BitmapOr` scans under `FORCE ROW LEVEL SECURITY` in `8.73 ms` p50 across 500,000 activities while enforcing tenant isolation and non-admin visibility before `LIMIT`. Queued Ask proposals commit proposal status and CRM mutations in one atomic PostgreSQL transaction, force Action Ledger warrants on `closed_won`, and block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`). Non-idempotent transports such as AWS SES (`supportsProviderIdempotency: false`) persist `mail_attempt_started`, fail closed on lost responses (`DELIVERY_UNCERTAIN` or `409 QUOTE_DELIVERY_UNCERTAIN`), and expose admin-only `confirm-sent` and `release-for-retry` recovery on `/governance`. Calendar adapters use deterministic RFC 2938 base32hex Google Calendar event IDs with `409` reconciliation. Self-hosted installs without an inbound MX domain route replies to monitored `CRM_MAIL_FROM` and omit unconfigured `inbound.crm.archwayai.com`.
- **MCP `2025-06-18`, 1:1 SDK parity, and OpenAPI 3.1 contracts.** All `104/104` MCP tools (`48` read-only, `56` read-write, `11` warrant-annotated) carry Zod-derived input schemas (`isZodDerivedMcpInputSchema`) and return plain JSON object `structuredContent` envelopes. TypeScript (`@archwayai/crm-sdk`) and Python (`archway-crm`) SDKs ship `340/340` exact 1:1 methods covering `398/398` `/v1/*` OpenAPI operations (`337` SDK-covered plus `61` documented public, webhook, auth, and SSE routes) with keyset cursor pagination (`iterateRecords` and `iter_records`). OpenAPI 3.1 (`/v1/openapi.json`) documents `337` paths, `404` total operations (`398` `/v1` operations, `412` registered Hono routes), and `490` component schemas (`54,447` bytes hosted and `54,420` bytes local gzipped), with `382/382` (`100%`) strict multi-key `/v1` JSON 2xx response schemas (`0` ok-only operations, `0` `OkEnvelope`). Machine-verified source inventory and commit-pinned execution receipts live in [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json).
- **BYO Apollo enrichment and strict estate boundaries.** Bring your own Apollo key (`env:CRM_ENRICH_APOLLO_KEY`) for zero-credit prospect search and credit-confirmed enrichment with explicit identity confidence dispositions (`verified`, `probable`, `low_confidence`, `conflicting`, `unresolved`), rejecting `apollo_id` conflicts and withholding emails with `email_confidence < 0.5`. Archway CRM does not include a proprietary contact database or phone dialer. DAG workflows (`archway-flows`), B2C CDPs (`archway-connections`), bulk campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) live in separate repositories.

## Connect Claude Desktop, Cursor, or Codex over MCP

Generate ready-to-paste client configuration with `archway-crm mcp-config`:

```sh
node packages/cli/dist/index.js mcp-config --client claude --api-url http://127.0.0.1:4201 --org org_demo
node packages/cli/dist/index.js mcp-config --client cursor --api-url http://127.0.0.1:4201 --org org_demo
node packages/cli/dist/index.js mcp-config --client codex --api-url http://127.0.0.1:4201 --org org_demo
```

Or add the stdio entry manually to `claude_desktop_config.json` or `.cursor/mcp.json` using a scoped agent key (`acrm_ag.<org>.<hex>`) minted on `/governance` or via `POST /v1/agents/principals`:

```json
{
	"mcpServers": {
		"archway-crm": {
			"command": "node",
			"args": [
				"/path/to/archway-crm/packages/cli/dist/index.js",
				"mcp-stdio",
				"--api-url",
				"http://127.0.0.1:4201",
				"--org",
				"org_demo"
			],
			"env": {
				"ARCHWAY_CRM_AGENT_KEY": "acrm_ag.org_demo.REPLACE_WITH_SCOPED_KEY"
			}
		}
	}
}
```

MCP `2025-06-18` Streamable HTTP clients connect directly to `http://127.0.0.1:4201/v1/mcp` with `Authorization: Bearer <token>`.

## Local development

Run services locally with Node 24, pnpm 10 or newer, and PostgreSQL 18 (`127.0.0.1:5441`). The root `docker-compose.yml` starts PostgreSQL 18 only (`temporal` stays gated behind `--profile temporal`). Run the one-command local bootstrap (`pnpm run setup`), verify your environment with `archway-crm doctor`, and start all services:

```sh
pnpm install --frozen-lockfile
pnpm run setup
node packages/cli/dist/index.js doctor
pnpm run dev
```

Set `CRM_WASM_PREBUILT=1` before building if you want `packages/kernel-wasm/scripts/build.mjs` to download a SHA-256-verified release `crm_kernel.wasm` binary instead of compiling locally with `cargo` or Docker. See [examples/README.md](examples/README.md) for four CI-tested TypeScript SDK, Python SDK, MCP warrant, and signed webhook scripts (`node --test examples/examples.test.mjs`).

Run checks, tests, and the 7-gate release check (including `68` live PostgreSQL 18.7 founder journeys and `16` Playwright Chromium flows):

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Documentation

- [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) stores the machine-generated single source of truth for migration, schema, OpenAPI, MCP, suite, and module counts (`pnpm run evidence:check`).
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps workspace packages, capability ownership, PostgreSQL 18 invariants, and measured counts.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) provides the four-type compatibility summary, competitor fit, per-row evidence levels, and the 104-tool MCP workflow matrix.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) documents operational caps, PDF charset and SES delivery limits, upgrade policy, and standalone operation.
- [docs/MIGRATING.md](docs/MIGRATING.md) explains Migration v2, CSV migrations from HubSpot, Salesforce, Attio, Folk, and Apollo, BYO Apollo setup, and the Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) and [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) cover Gmail and Microsoft 365 OAuth setup and standalone Slack approvals.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) and [docs/database.md](docs/database.md) cover production Compose and cloud deployment, backups, restore verification, and PostgreSQL 18 RLS.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md), and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) cover 500k-activity benchmarks, evidence-tagged release gates, and launch materials.
- [examples/README.md](examples/README.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover runnable SDK/MCP examples, security invariants, changelog, and contributor standards.
