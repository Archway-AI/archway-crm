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

Archway CRM runs on PostgreSQL 18 alone under an Apache-2.0 license with zero `ee/` paywalls. The `v2.7.0` candidate on `HEAD` is a **Release Candidate / Developer Preview** until two external operator gates finish (real operator-held third-party provider accounts and a native non-Rosetta `x86_64` Linux Docker Compose check through migration `0043`).

**Release channel note.** Prebuilt Compose images (`./deploy/single-host/up.sh --prebuilt`) default to the published stable `v2.6.1` release. Running `HEAD` (`v2.7.0` candidate) requires building from source (`./deploy/single-host/up.sh`) or setting an explicit release tag override (`CRM_IMAGE_TAG=2.7.0`, `ARCHWAY_IMAGE_TAG=2.7.0`, or `ARCHWAY_RELEASE_TAG=v2.7.0`) once `v2.7.0` is tagged.

## Feature maturity

This summary separates domains verified in live PostgreSQL 18.7 (`78` journeys across `43` migrations and `112` `FORCE RLS` tenant tables) and headless Chromium (`16` flows) from integrations waiting on operator-held accounts. Full engineering counts and commit-pinned receipts live in [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) and [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md).

| Domain | Status at v2.7.0 | Verification scope and honest boundary |
| --- | --- | --- |
| Core CRM, lists, and reversible merges | Release Candidate / Developer Preview | Verified in PostgreSQL 18.7 and Chromium. Enforces `112` `FORCE RLS` tables, commercial deal-merge guards, immediate ARR sync on company merge and undo, and active cadence repoint or duplicate-pause on person merge and undo. |
| Migration v2 (HubSpot, Salesforce, Attio, Folk, Apollo, generic CSV) | Release Candidate / Developer Preview | Verified in PostgreSQL 18.7, Chromium, and the tracked anonymized [fixtures/](fixtures/README.md) corpus. Preserves bodies up to `1,048,576` chars (`1 MiB`) and `4,000`-char subjects, enforces 5-tier activity and task classification, quarantines invalid timestamps, deduplicates unkeyed activities, exports `plan_sha256`-bound pre-commit and post-commit reconciliation CSV/JSON, imports native Attio lists with entry attribute updates, and supports conflict-aware rollback. |
| Quotes, buyer rooms, canonical subscriptions, and Customer-Cohort NRR | Release Candidate / Developer Preview | Verified in PostgreSQL 18.7 and Chromium. Unifies `one_time`, `monthly`, and `annual` billing intervals, tracks effective-dated subscriptions with non-overlapping org ARR, and separates Customer-Cohort NRR from Subscription Retention. Quote PDFs stay WinAnsi-limited while Astro HTML buyer rooms render full UTF-8. |
| Governed AI agents, MCP, OpenAPI 3.1, and SDKs | Release Candidate / Developer Preview | Verified in PostgreSQL 18.7 and unit tests. Ships `104` Zod-derived MCP tools (`2025-06-18`), typed response envelopes across `384` `/v1` JSON success operations (`705` schemas) with an `85`-operation live PostgreSQL 18.7 runtime conformance suite tracked in the conformance manifest and executed in CI/release runs, and `342` TypeScript and Python client methods with tested route parity and `61` documented excluded public, webhook, auth, and SSE routes. |
| Outbound mail delivery safety (`compose-email`, forms, quotes, buyer outbox) | Verified with fault injection | Pending real Resend and AWS SES operator accounts. Enforces per-path duplicate guards, provider-switch blocking, 24-hour Resend idempotency TTL windows, and `/governance` reconciliation. |
| Gmail and Microsoft 365 sync, backfill, calendars, BYO Apollo, and Slack | Verified with local adapters | Pending real Google, Microsoft 365, Apollo, and Slack operator accounts. Covers Gmail `attachmentId` body fetch and failed-fetch opt-out holds, mid-page backfill budgets, M365 `410` recovery, Apollo identity confidence, and Slack signature checks. |
| Single-host Docker Compose install and logical restore | Historical receipt + pending `x86_64` gate | Native `linux/arm64` and Rosetta 2 OCI `linux/amd64` passed at commit `7cf01de` through migration `0038`. Native non-Rosetta `x86_64` Linux host verification through migration `0043` remains an open operator gate. |

## Seven questions technical founders ask first

1. **How do I import contacts, deals, and history?** Use Migration Studio in the app, `archway-crm import`, or `POST /v1/migrations/jobs`. Archway CRM stages SHA-256-verified chunks for companies, contacts, deals, notes, calls, emails, tasks, and native lists from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSV files. It preserves activity bodies up to `1,048,576` chars (`1 MiB`) and `4,000`-char subjects with explicit `content_exceeds_limit` quarantine, quarantines invalid timestamps, deduplicates unkeyed activities, and serves `plan_sha256`-bound row-level reconciliation CSV and JSON before, during, and after commit.
2. **How do I connect Gmail or Microsoft 365?** Register a Google Cloud or Microsoft Entra OAuth app following [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md), choose a privacy tier (`subject_and_metadata` by default, `full_content`, or `metadata_only`), and run the loopback reply-routing self-test on `/governance`. OAuth refresh tokens stay sealed with AES-256-GCM inside PostgreSQL.
3. **Will it preserve my historical email and deal timelines?** Yes. Migration v2 imports historical activities and tasks with full UTC timestamps, 5-tier classification preserving completed tasks, and untruncated descriptions up to `1 MiB`. It anchors quarterly forecasts to `crm_deals.won_at` and aligns `last_contacted_at` to message dates during Gmail and Microsoft 365 historical backfills (30 to 730 days). Active outreach sequences from another CRM do not auto-migrate and must be recreated.
4. **How does it prevent duplicate emails on retries or crashes?** Archway CRM guards each outbound path with explicit PostgreSQL state rather than one shared table. Compose emails and public form auto-replies use durable `crm_outbound_mail_intents` with provider-switch and 24-hour TTL guards. Cadences use dispatch claims (`crm_cadence_dispatch_claims`) and atomic mailbox daily caps (`crm_mailbox_daily_sends`). Quotes use `crm_quotes` attempt receipts with warrant-retry key reuse, provider-switch guards, and 24-hour TTL guards. Buyer confirmations use `crm_buyer_effect_outbox` receipts with provider-switch and 24-hour TTL guards. Ambiguous non-idempotent transport errors (such as AWS SES) fail closed until an admin inspects provider logs and runs `confirm-sent` or `release-for-retry` on `/governance`.
5. **Can I recover from a bad import?** Yes. Migration v2 supports conflict-aware rollback (`POST /v1/migrations/jobs/:id/rollback`). Rollback removes created rows, restores updated fields, list-entry attributes, and prior `crm_contact_email_identities` (removing mistaken aliases), and blocks deletion with `409 ROLLBACK_CONFLICT` if post-migration quotes, manual edits, or dependent work exist. Opt-out suppressions (`crm_email_suppressions`) and `withdrawn` consent stay intact across every rollback.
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

## Quickstart

### Local Docker quickstart

Startup time depends on whether you pull prebuilt images or compile from source.

- **Prebuilt images (`< 2 minutes`, stable `v2.6.1` by default).** Run `./deploy/single-host/up.sh --prebuilt` to pull multi-arch GHCR images via [docker-compose.prebuilt.yml](docker-compose.prebuilt.yml). To pull `v2.7.0` once tagged, set `CRM_IMAGE_TAG=2.7.0` (or `ARCHWAY_IMAGE_TAG=2.7.0` or `ARCHWAY_RELEASE_TAG=v2.7.0`).
- **Build from source (`~7 to 8 minutes` cold on `arm64`, `459.79s` measured at commit `7cf01de`).** Run `./deploy/single-host/up.sh` to compile the Rust/WASM query kernel and build all workspace images from your local `HEAD` checkout (`9.95s` warm rebuild on `arm64`, `158.81s` under Rosetta 2 `amd64` with WASM cache reuse at commit `7cf01de`).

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

Set `CRM_WASM_PREBUILT=1` before building if you want `packages/kernel-wasm/scripts/build.mjs` to download a SHA-256-verified release `crm_kernel.wasm` binary instead of compiling locally with `cargo` or Docker. Prebuilt WASM downloads default to the published stable release (`v2.6.1`). Override with `CRM_WASM_RELEASE_TAG=v2.7.0` or `ARCHWAY_RELEASE_TAG=v2.7.0` when testing a release candidate. See [examples/README.md](examples/README.md) for four CI-tested TypeScript SDK, Python SDK, MCP warrant, and signed webhook scripts (`node --test examples/examples.test.mjs`).

Run checks, tests, and the 7-gate release check (including `78` live PostgreSQL 18.7 founder journeys and `16` Playwright Chromium flows):

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Scope boundaries

Archway CRM owns B2B sales CRM records, pipelines, quoting, buyer deal rooms, rep inbox and calendar sync, and governed sales agent execution. DAG workflows (`archway-flows`), B2C CDPs (`archway-connections`), bulk campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) stay in separate repositories.

Machine-verified inventory counts and execution receipts live in [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) and [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) (`pnpm run evidence:check`).

## Documentation

- [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) stores the machine-generated source inventory and commit-pinned execution receipts (`pnpm run evidence:check`).
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) tracks evidence-tagged release gates, detailed verification receipts, and pending operator gates.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps workspace packages, capability ownership, PostgreSQL 18 invariants, and measured counts.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) provides the four-type compatibility summary, feature and migration maturity matrix, competitor fit, and the 104-tool MCP workflow matrix.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) documents operational caps, PDF charset and mail delivery limits, upgrade policy, and standalone operation.
- [docs/MIGRATING.md](docs/MIGRATING.md) explains Migration v2, CSV migrations from HubSpot, Salesforce, Attio, Folk, and Apollo, the tracked [fixtures/](fixtures/README.md) corpus, BYO Apollo setup, and the Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) and [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) cover Gmail and Microsoft 365 OAuth setup and standalone Slack approvals.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) and [docs/database.md](docs/database.md) cover production Compose and cloud deployment, backups, restore verification, and PostgreSQL 18 RLS.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) cover 500k-activity benchmarks and launch materials.
- [examples/README.md](examples/README.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover runnable SDK and MCP examples, security invariants, changelog, and contributor standards.
