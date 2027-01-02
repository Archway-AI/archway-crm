# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

The open-source sales CRM for technical founders. Own your customer data in PostgreSQL. Manage your pipeline, email, quotes, and recurring revenue. Let AI agents do the work while you approve the decisions that matter.

Core founder workflow:

```text
Import -> Research -> Follow up -> Quote -> Approve -> Close -> Track ARR
```

Archway CRM runs on PostgreSQL 18 alone with an Apache-2.0 license and zero `ee/` paywalls. It is in **Developer Preview** while two operator gates remain open (live third-party provider accounts and a native non-Rosetta `x86_64` Linux Docker check through migration `0043`).

## Seven questions technical founders ask first

1. **How do I import contacts, deals, and history?** Use Migration Studio in the app, `archway-crm import`, or `POST /v1/migrations/jobs`. Archway CRM stages SHA-256-verified chunks for companies, contacts, deals, notes, calls, emails, tasks, and curated lists from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSV files. Every row receives an explicit outcome in a downloadable reconciliation CSV before and after commit.
2. **How do I connect Gmail or Microsoft 365?** Register a Google Cloud or Microsoft Entra OAuth app following [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md), choose a privacy tier (`subject_and_metadata` by default, `full_content`, or `metadata_only`), and run the loopback reply-routing self-test on `/governance`. OAuth refresh tokens stay sealed with AES-256-GCM inside PostgreSQL.
3. **Will it preserve my historical email and deal timelines?** Yes. Migration v2 imports historical activities and tasks with full UTC timestamps and descriptions, anchors quarterly forecasts to `crm_deals.won_at`, and keeps `last_contacted_at` aligned to actual message dates during Gmail and Microsoft 365 historical backfills (30 to 730 days). Active outreach sequences from another CRM do not auto-migrate and must be recreated.
4. **How does it prevent duplicate emails on retries or crashes?** Every outbound send reserves an org-scoped PostgreSQL intent (`crm_outbound_mail_intents`) and enforces an atomic daily send cap (`crm_mailbox_daily_sends`). Non-idempotent transports such as AWS SES fail closed with `409 EMAIL_DELIVERY_UNCERTAIN` or `409 QUOTE_DELIVERY_UNCERTAIN` after ambiguous network errors across restarts until an admin inspects provider logs and runs `confirm-sent` or `release-for-retry` on `/governance`.
5. **Can I recover from a bad import?** Yes. Migration v2 supports conflict-aware rollback (`POST /v1/migrations/jobs/:id/rollback`). Rollback removes created rows, restores updated fields and prior `crm_contact_email_identities` (removing mistaken aliases), and blocks deletion with `409 ROLLBACK_CONFLICT` if post-migration quotes, manual edits, or dependent work exist. Opt-out suppressions (`crm_email_suppressions`) and `withdrawn` consent stay intact across every rollback.
6. **What third-party services do I still pay for?** You bring your own accounts and API keys for Gmail or Microsoft 365 OAuth, Resend or AWS SES transactional email, Slack, AI models, and Apollo (`env:CRM_ENRICH_APOLLO_KEY`) for prospect search and enrichment. Archway CRM does not sell a bundled contact database or phone dialer.
7. **Can I export my data and leave cleanly?** Yes. All CRM data lives in standard PostgreSQL 18 tables that you own and can back up with `pg_dump`. You can also export filtered CSVs (`POST /v1/objects/:slug/export.csv`), NDJSON pipeline snapshots (`GET /v1/analytics/snapshots/export.ndjson`), JSONL audit logs (`GET /v1/audit/export.jsonl`), and your full workspace config pack (`GET /v1/config/export`).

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

## What works today and verification status

The table below separates checks verified on current HEAD (`v2.7.0` candidate) from historical container receipts pinned to commit `7cf01de` and open operator gates. Machine-verified source inventory lives in [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json).

| Verification scope | Measured commit / release | Schema and tables | What is verified |
| --- | --- | --- | --- |
| Live PostgreSQL 18.7 founder and adversarial suite (`pnpm run verify:founder`) | Current HEAD (`v2.7.0` candidate) | `43` SQL migrations (`0001` through `0043`), `112` `FORCE RLS` tenant tables | `74` end-to-end journeys over loopback HTTP TCP with deterministic local provider adapters, including `pg_dump` and `psql` restore (`CRM_RESTORE_READY`), incremental `0001..0030` to `0043` upgrade, SES uncertain delivery reconciliation, Migration v2 immutability and rollback protection, commercial deal-merge guards, mid-page Gmail backfill budgets, and multi-subscription Customer-Cohort NRR |
| Production headless Chromium E2E (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`) | Current HEAD (`v2.7.0` candidate) | `43` SQL migrations, `112` `FORCE RLS` tenant tables | `16` Playwright Chromium flows across live Next.js 16, Astro 5, `crm-api`, and PostgreSQL 18.7, including Flow 16 Migration Studio browser CSV upload, dry-run, commit, reconciliation, UI staged payload purge, UI rollback, and `/subscriptions` canonical ARR, status filter reset, and 52-row cursor pagination |
| OpenAPI 3.1 contract, runtime conformance, MCP, and SDK parity | Current HEAD (`v2.7.0` candidate) | `339` OpenAPI paths, `406` documented operations | `384/384` typed `/v1` JSON 2xx response operations (`0` all-unconstrained, `200/200` typed request bodies), `85` operations validated against live PostgreSQL 18.7 responses in `openapi-runtime-conformance-live-pg.test.mjs`, `104/104` Zod-derived MCP tools (`2025-06-18`), and `342/342` exact 1:1 TypeScript and Python SDK parity |
| PostgreSQL 18.7 scale benchmark (`scripts/benchmark-scale.mjs`) | Current HEAD baseline (`0041` GIN hybrid search) | `25k` people, `5k` deals, `500k` activities (warm cache, selective query) | `POST /v1/search/hybrid` `8.73 ms` p50 (`69.51x` faster than paired `606.81 ms` on `0001..0038` with fixed app code; `206.5x` faster than the prior `1,802.49 ms` historical baseline), `GET /v1/today` `10.34 ms` p50, `POST /v1/objects/person/query` `1.99 ms` p50, `GET /v1/analytics/renewals` `5.52 ms` p50, paginated 5k-deal Kanban `17.76 ms` p50, and 500k-activity Record 360 `3.69 ms` p50 in [docs/BENCHMARKS.md](docs/BENCHMARKS.md) |
| Single-host Docker Compose cold install, backup, and restore (historical receipt) | Commit `7cf01de` (`2027-01-01`) | `38` SQL migrations (`0001` through `0038`), `103` `FORCE RLS` tables | Native `linux/arm64` (`459.79s` cold, `9.95s` warm) and Rosetta 2 OCI `linux/amd64` (`158.81s` cold) passed empty install (`5/5` healthy), `pg_dump` (`321,516` bytes), `psql` restore (`CRM_RESTORE_READY`), and `crm_app` privilege smoke |
| Native non-Rosetta `x86_64` Linux host Docker check and live third-party provider accounts | Pending operator gate for `v2.7.0` | Target `43` migrations (`0001` through `0043`), `112` `FORCE RLS` tables | Tracked in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) for real Gmail, Microsoft 365, Apollo, Slack, Resend, AWS SES, and native `x86_64` Linux host Docker restore |

## Verified customer-outcome evidence

| Founder outcome | Verified behavior | Reproducible suite |
| --- | --- | --- |
| Safe migration rollback without deleting post-migration quotes or manual edits | Default and `force: true` rollback reject with `409 ROLLBACK_CONFLICT` (`dependent_table: "crm_quotes"` or `"crm_contact_email_identities"`) and zero deletions even when `updated_at` is unchanged. `skip_modified: true` enters `partially_rolled_back`, preserves quoted deals and manual edits, restores `stage_entered_at` and prior email identities, and keeps `crm_email_suppressions` and `withdrawn` consent sticky. | Journeys 65, 70, and 72 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14a-migration-v2-trust-live-pg.test.mjs`, `apps/api/test/wave15a-migration-v2-correctness-live-pg.test.mjs` |
| Migration v2 state immutability, task identity parity, and byte-bounded chunking | Committed chunks stay immutable (`201` idempotent on identical SHA, `409 COMMITTED_CHUNK_IMMUTABLE` on mutation). Partial replan preserves `partial` status. Rolled-back jobs reject `/plan` with `409 MIGRATION_JOB_LOCKED`. Distinct-ID tasks with identical title, contact, and timestamp (`06/16/2026 15:45` to `2026-06-16T15:45:00.000Z`) achieve exact Plan and Commit parity with zero duplicates on re-import, persisted descriptions, and valid `< 4 MiB` byte-bounded chunking across 500 9,000-character notes. | Journeys 66, 70, and 71 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave15a-migration-v2-correctness-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` (browser CSV upload, dry-run, commit, reconciliation, UI purge, and UI rollback) |
| Duplicate-safe outbound email recovery for non-idempotent transports (AWS SES) | Ambiguous SES lost-response errors transition `compose-email` to `delivery_uncertain` (`502`). Same-process and post-restart retries with the same `Idempotency-Key` fail closed with `409 EMAIL_DELIVERY_UNCERTAIN` (`transportCalls === 1`), surface in `/v1/ops/delivery-health`, and dispatch cleanly only after explicit admin `release-for-retry` (or replay without resending after `confirm-sent`). | Journey 69 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave15b-delivery-merges-backfill-nrr-live-pg.test.mjs` |
| Commercial deal-merge safety and custom-record index synchronization | Merging a losing deal that holds a `pending_approval`, `sent`, or `accepted` quote or a linked subscription fails closed with `409 MERGE_COMMERCIAL_DEPENDENCY`. Concurrent two-connection deal merge vs public quote acceptance serializes to one consistent winner with zero archived deal marked won. Custom-record merge and undo keep `crm_field_index` and `crm_field_unique` synchronized. | Journey 73 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave15b-delivery-merges-backfill-nrr-live-pg.test.mjs` |
| Effective-dated subscription ARR, Customer-Cohort NRR, and `/subscriptions` pagination | Future-dated churn and renewals preserve current ARR until `effective_from`, exclude `paused` and `pending` rows from paying ARR, converge on rollover via `reconcileDueSubscriptionsAndCompanyArr`, separate `customer_cohort_nrr_pct` (`150%`) from `subscription_cohort_retention_pct` (`100%`) with `null` NRR on zero-new-customer cohorts and exact non-overlapping org ARR, and paginate 51+ subscriptions with status filter reset on `/subscriptions`. | Journeys 67 and 74 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave14b-subscriptions-mailbox-recency-live-pg.test.mjs`, `apps/api/test/wave15b-delivery-merges-backfill-nrr-live-pg.test.mjs`, Flow 16 in `scripts/verify-ui-production-e2e.mjs` |
| Historical mailbox backfill recency, M365 `410` recovery, and mid-page time budgets | Historical backfills preserve exact `last_contacted_at` dates, ignore failed sends, recover expired M365 `410` cursors with fail-closed cadence deferral, and stop cleanly on a `2,000 ms` mid-page tick budget (`budget_exceeded: true`), persisting `pending_message_ids` without advancing `pageToken` and finishing across ticks with zero duplicates. | Journeys 68 and 74 in `scripts/verify-founder-journey.mjs`, `apps/api/test/wave15b-delivery-merges-backfill-nrr-live-pg.test.mjs` |
| Fail-closed release asset packaging and SHA-256 verification | Release tag workflows create a draft GitHub Release if absent, upload `crm_kernel.wasm`, `archway-crm-extension.zip`, and `SHA256SUMS.txt`, fail on missing or zero-byte assets, and re-download assets to verify `sha256sum -c`. | `.github/workflows/release-images.yml` |

## Quickstart

### Local Docker quickstart

Expected startup time depends on whether you pull prebuilt images or compile from source.

- **Prebuilt images (`< 2 minutes`).** Run `./deploy/single-host/up.sh --prebuilt` to pull multi-arch GHCR images via [docker-compose.prebuilt.yml](docker-compose.prebuilt.yml). By default `--prebuilt` pins the latest published stable release (`2.6.1`). To test the `v2.7.0` release candidate once tagged or another published tag, set `CRM_IMAGE_TAG=2.7.0` (or `ARCHWAY_IMAGE_TAG=2.7.0` or `ARCHWAY_RELEASE_TAG=v2.7.0`).
- **Build from source (`~7 to 8 minutes` cold on `arm64`, `459.79s` measured at commit `7cf01de`).** Run `./deploy/single-host/up.sh` to compile the Rust/WASM query kernel and build all workspace images from your local checkout (`9.95s` warm rebuild on `arm64`; `158.81s` under Rosetta 2 `amd64` with WASM cache reuse at commit `7cf01de`).

Install Docker, OpenSSL, `curl`, and `python3`, then start an empty standalone workspace on PostgreSQL 18 (active 6-stage `sales` pipeline, zero demo records, `CRM_MAIL_PROVIDER=sandbox`, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`, fail-closed auth):

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh
```

Pass `--seed` (`./deploy/single-host/up.sh --seed`) for the pre-seeded `b2b-core` SaaS demo (`Acme Cloud Systems`, sample deals, quotes, and signed buyer portal links). `./deploy/single-host/up.sh` writes random secrets to `deploy/.env` (mode `0600`), migrates PostgreSQL 18 as `crm_admin` to provision least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), and starts `crm-api` (`:4201`), `crm-worker`, `crm-app` (`:3020`), and `crm-portals` (`:4321`).

Run this end-to-end sequence against the local stack with zero external credentials:

1. **Create the local admin account.** Open `http://127.0.0.1:3020/sign-in` to initialize your standalone admin user. The API explorer runs at `http://127.0.0.1:4201/v1/docs` and buyer portals run at `http://127.0.0.1:4321/`.
2. **Create a company and import linked deals with dry-run reconciliation (`POST /v1/bulk/csv`).** Load the standalone workspace token from `deploy/.env`, create `Velocity Cloud`, preview two sample deals keyed by `Record ID` (`unique_field: "external_id"`) with `company_id` linked on the annual deal, and apply them idempotently with `dry_run: false` (for multi-object HubSpot, Salesforce, Attio, Folk, or Apollo CSVs, see [docs/MIGRATING.md](docs/MIGRATING.md)):
   ```sh
   API="http://127.0.0.1:4201"
   TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
   COMPANY_ID=$(curl -fsS "$API/v1/objects/company/records" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"name":"Velocity Cloud","domain_norm":"velocitycloud.io","currency":"USD"}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["record"]["id"])')
   CSV=$(printf '%s\n' \
     'Record ID,Deal Name,Amount,Deal Stage,Close Date,Owner,company_id' \
     "deal_velocity_1,Velocity Cloud Annual Platform,\$68000,proposal,2027-02-15,alice,$COMPANY_ID" \
     'deal_northstar_1,Northstar Website Redesign Sprint,$28000,discovery,2027-01-30,marcus,')
   for DRY in true false; do
     curl -fsS "$API/v1/bulk/csv" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
       -d "$(python3 -c 'import json,sys; print(json.dumps({"object_slug":"deal","unique_field":"external_id","dry_run":sys.argv[1]=="true","csv_text":sys.argv[2]}))' "$DRY" "$CSV")"
   done
   ```
3. **Mint a scoped agent key (`POST /v1/agents/principals`) and draft an annual recurring quote over `/v1/mcp` using `$AGENT_KEY`.** The agent key holds only exact `allowed_tools` and never uses the admin token. Setting `"billing_interval":"annual"` marks the line item as recurring annual revenue (`$68,000` ARR) so buyer acceptance materializes a canonical subscription on `Velocity Cloud`:
   ```sh
   AGENT_KEY=$(curl -fsS "$API/v1/agents/principals" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"slug":"demo_deal_desk","display_name":"Demo Deal Desk","allowed_tools":["crm_query_records","crm_create_quote","crm_issue_quote"]}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["api_key"])')
   DEAL_ID=$(curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"deal","sort":{"field":"amount_cents","dir":"desc"},"compact":true,"limit":5}}}' \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["structuredContent"]["rows"][0]["id"])')
   QUOTE_ID=$(curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_create_quote\",\"arguments\":{\"deal_id\":\"$DEAL_ID\",\"title\":\"Velocity Cloud Annual Order\",\"currency\":\"USD\",\"recipient_email\":\"elena@velocitycloud.io\",\"line_items\":[{\"name\":\"Annual Platform\",\"quantity\":1,\"unit_price_cents\":6800000,\"billing_interval\":\"annual\"}]}}}" \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["structuredContent"]["quote"]["id"])')
   curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_issue_quote\",\"arguments\":{\"quote_id\":\"$QUOTE_ID\",\"recipient_email\":\"elena@velocitycloud.io\"}}}"
   ```
4. **Approve the action in `/governance` and redeem the single-use warrant.** `crm_create_quote` creates a draft (`sync_to_deal` defaults to `false`), and `crm_issue_quote` pauses with `governed: "pending_approval"`, returning `actionId` and `approvalUrl` (`http://127.0.0.1:3020/governance?warrant=<actionId>`). Open `/governance` to approve the action and copy the single-use `war_local_v1` `warrant_token` into `WARRANT_TOKEN`:
   ```sh
   WARRANT_TOKEN="war_local_v1.REPLACE_WITH_TOKEN_FROM_GOVERNANCE"
   curl -fsS "$API/v1/mcp" -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" \
     -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"crm_issue_quote\",\"arguments\":{\"quote_id\":\"$QUOTE_ID\",\"recipient_email\":\"elena@velocitycloud.io\",\"warrant_token\":\"$WARRANT_TOKEN\"}}}"
   ```
   Under default `CRM_MAIL_PROVIDER=sandbox` (or `CRM_MAIL_PROVIDER=shadow_sink`), redeeming the warrant returns `delivery_status: "simulated"` (`simulated: true`) and leaves the quote in `pending_approval` (opening `/q/<token>` in read-only preview mode with `409 QUOTE_NOT_ISSUED` on acceptance). Live quote issuance and buyer acceptance require a real non-simulated sender (`CRM_MAIL_PROVIDER=resend` or `ses` with a verified controlled sender domain and an internal test recipient inbox) so redeeming the warrant transitions the quote to `status: "sent"`.

Stop the local stack with `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down`. For a scripted multi-agent claim and handoff demo, see [examples/deal-handoff.md](examples/deal-handoff.md).

### Production setup

Complete these steps before exposing Archway CRM to customers or importing live revenue data:

- **Hosted HTTPS origins, verified sender, backups, and restore checks.** Follow [deploy/DEPLOY.md](deploy/DEPLOY.md) to set non-loopback `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL`, configure a verified Resend or AWS SES sender (`CRM_MAIL_PROVIDER=resend` or `ses`, keeping `CRM_MAIL_REPLY_TO_DOMAIN` empty until you configure an inbound MX domain), run `deploy/single-host/backup.sh`, and verify restore readiness (`deploy/single-host/verify-restore.sql` returning `CRM_RESTORE_READY`) before setting `CRM_DISABLE_AUTOMATED_OUTBOUND=0`.
- **Mailbox and calendar OAuth.** Follow [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console and Microsoft Entra ID app registration, `privacy_tier` selection, and live sync checks.
- **Slack interactive approvals.** Follow [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) for `$secretRef` credentials, fail-closed `X-Slack-Signature` verification, and `response_url` decision card updates.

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

Run services locally with Node 24, pnpm 10 or newer, and PostgreSQL 18 (`127.0.0.1:5441`). The root `docker-compose.yml` starts PostgreSQL 18 only (`temporal` stays gated behind `--profile temporal`). Run the one-command local bootstrap (`pnpm run setup`), check your setup with `archway-crm doctor`, and start all services:

```sh
pnpm install --frozen-lockfile
pnpm run setup
node packages/cli/dist/index.js doctor
pnpm run dev
```

Set `CRM_WASM_PREBUILT=1` before building if you want `packages/kernel-wasm/scripts/build.mjs` to download a SHA-256-verified release `crm_kernel.wasm` binary instead of compiling locally with `cargo` or Docker. Prebuilt WASM downloads default to the latest published stable release (`v2.6.1`). Override with `CRM_WASM_RELEASE_TAG=v2.7.0` or `ARCHWAY_RELEASE_TAG=v2.7.0` when testing a release candidate. See [examples/README.md](examples/README.md) for four CI-tested TypeScript SDK, Python SDK, MCP warrant, and signed webhook scripts (`node --test examples/examples.test.mjs`).

Run checks, tests, and the 7-gate release check (including `74` live PostgreSQL 18.7 founder journeys and `16` Playwright Chromium flows):

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Capabilities, boundaries, and inventory

Archway CRM owns B2B sales CRM records, pipelines, quoting, buyer deal rooms, rep inbox and calendar sync, and governed sales agent execution. DAG workflows (`archway-flows`), B2C CDPs (`archway-connections`), bulk campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) stay in separate repositories.

Current checked-in inventory (verified by `pnpm run evidence:check` against [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json)):

- **PostgreSQL 18 core.** `43` forward-only SQL migrations (`0001` through `0043`, 43-file SHA-256 digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`), `112` `FORCE ROW LEVEL SECURITY` tenant tables (`113` `public` tables), zero runtime DDL, and a Rust/WASM query compiler (`crates/crm-kernel`).
- **API, SDKs, and MCP.** `339` OpenAPI 3.1 paths (`406` documented operations, `400` `/v1` operations, `414` registered Hono routes, `702` component schemas, `62,449` bytes hosted gzipped), `384/384` typed `/v1` JSON 2xx response operations (`0` all-unconstrained, `200/200` typed request bodies, `85` live PostgreSQL 18.7 runtime-conformance-verified operations), `342/342` exact 1:1 TypeScript (`@archwayai/crm-sdk`) and Python (`archway-crm`) SDK methods, and `104/104` Zod-derived MCP tools (`2025-06-18`, `48` read-only, `56` read-write, `11` warrant-annotated).

## Documentation

- [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) stores the machine-generated source inventory and commit-pinned execution receipts (`pnpm run evidence:check`).
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps workspace packages, capability ownership, PostgreSQL 18 invariants, and measured counts.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) provides the four-type compatibility summary, feature and migration maturity matrix, competitor fit, and the 104-tool MCP workflow matrix.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) documents operational caps, PDF charset and SES delivery limits, upgrade policy, and standalone operation.
- [docs/MIGRATING.md](docs/MIGRATING.md) explains Migration v2, CSV migrations from HubSpot, Salesforce, Attio, Folk, and Apollo, BYO Apollo setup, and the Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) and [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) cover Gmail and Microsoft 365 OAuth setup and standalone Slack approvals.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) and [docs/database.md](docs/database.md) cover production Compose and cloud deployment, backups, restore verification, and PostgreSQL 18 RLS.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md), and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) cover 500k-activity benchmarks, evidence-tagged release gates, and launch materials.
- [examples/README.md](examples/README.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover runnable SDK and MCP examples, security invariants, changelog, and contributor standards.
