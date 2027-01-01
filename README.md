# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

**An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.**

- **Own your customer data.** Run on a single PostgreSQL 18 database with tenant-scoped `FORCE ROW LEVEL SECURITY`, zero runtime DDL for custom objects, Apache-2.0 licensing, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your B2B sales workflow.** Manage companies, contacts, multi-pipeline deals with stage-derived forecasting, provider-threaded email conversations, quotes with multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML buyer rooms, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Govern AI agents safely.** Connect Claude Desktop, Cursor, or custom MCP `2025-06-18` clients with exact-name tool allowlists, cross-process PostgreSQL hourly mutation budgets, server-enforced approval proposals for agent-originated cadences, and single-use human warrants before high-risk actions run.
- **Bring your own providers.** Connect Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, BYO Apollo prospect discovery and enrichment, Slack, and AI models behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings.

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

### Five-minute local demo

Install Docker, OpenSSL, `curl`, and `python3`, then start an empty standalone workspace on PostgreSQL 18 (active 6-stage `sales` pipeline, zero demo records, `CRM_MAIL_PROVIDER=sandbox`, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`, fail-closed auth):

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh
```

Pass `--seed` (`./deploy/single-host/up.sh --seed`) if you want the pre-seeded `b2b-core` SaaS demo (`Acme Cloud Systems`, sample deals, quotes, and signed buyer portal links). `./deploy/single-host/up.sh` builds container images locally from source, writes random secrets to `deploy/.env` (mode `0600`), migrates PostgreSQL 18 as `crm_admin` to provision least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), and starts `crm-api` (`:4201`), `crm-worker`, `crm-app` (`:3020`), and `crm-portals` (`:4321`). Prebuilt multi-arch GHCR images (`CRM_IMAGE_TAG` in [deploy/docker-compose.prod.yml](deploy/docker-compose.prod.yml)) will publish via [`.github/workflows/release-images.yml`](.github/workflows/release-images.yml) once a release tag is cut (latest tag `v2.6.1`; `v2.7.0` stays held pending operator gates in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md)).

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

- **Hosted HTTPS origins, backups, and restore checks:** follow [deploy/DEPLOY.md](deploy/DEPLOY.md) to set non-loopback `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL`, configure a verified Resend or AWS SES sender (`CRM_MAIL_PROVIDER=resend` or `ses`), run `deploy/single-host/backup.sh`, and verify restore readiness (`deploy/single-host/verify-restore.sql` returning `CRM_RESTORE_READY`) before enabling automated outbound (`CRM_DISABLE_AUTOMATED_OUTBOUND=0`).
- **Mailbox and calendar OAuth:** follow [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console and Microsoft Entra ID app registration, `privacy_tier` choice, and live sync checks.
- **Slack interactive approvals:** follow [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) for `$secretRef` credentials, fail-closed `X-Slack-Signature` verification, and `response_url` decision card updates.

## Capabilities and boundaries

Archway CRM focuses on self-hosted B2B sales workflows. Every capability notes its exact scope and boundaries.

- **Canonical ISO-4217 money, stages, and CSV migration.** Generic single-object imports (`POST /v1/bulk/csv`, `POST /v1/bulk/csv/chunked` with resumable manifests) and incumbent migrations (`POST /v1/import/migrate` for `hubspot`, `salesforce`, `attio`, `folk`, and `apollo`) share `packages/contracts/src/money.ts` (`0`-, `2`-, and `3`-decimal `BigInt` minor units across import, partial re-import without a currency column, UI dialogs, filters, FX conversion, quote emails, PDFs, and display exports, rejecting currency-only edits on non-zero amounts with `CURRENCY_CHANGE_REQUIRES_AMOUNT`), `parseStrictCsvMatrix`, and `resolveCanonicalDealStageTx` (resetting `forecast_category` on reopened or transferred deals, refreshing `stage_entered_at` on stage changes, and computing quarterly won revenue strictly from `status === 'won'`).
- **Multi-column email identities and durable suppression.** Importers extract all addresses across `Email`, `Additional email addresses`, `Work Email`, `Personal Email`, `Secondary Email`, `Other Email`, `Emails`, and numbered email columns (`Email 1` through `Email 3` and higher), persist them in `crm_contact_email_identities` and `crm_email_suppressions` (`no_delete_tables`), and scan legacy `custom_fields` email keys inside SQL suppression checks across every send, cadence, proposal, import, enrichment, webhook, and form path until explicit audited re-consent.
- **Quote lifecycle, atomic multi-signer acceptance, and PDFs.** Draft and pending-approval quotes render read-only previews in `/q/<token>` and reject acceptance with `409 QUOTE_NOT_ISSUED`; signing requires an issued `sent` quote. Multi-signer final signature, quote acceptance, deal transition, and outbox enqueue commit in one transaction (with `reconcileFullySignedQuote` repair). Quote downloads render multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML buyer rooms, emitting `X-Quote-PDF-Charset: winansi` and `X-Quote-PDF-Unsupported-Glyphs` on every `GET /v1/public/quotes/:token/pdf` response (`0` for WinAnsi Latin text, or `> 0` when unsupported non-Latin glyphs occur).
- **Delivery safety, calendar join links, and mailbox privacy.** First-party composers (`Record360View`, `InboxWorkspace`) retain a stable client `Idempotency-Key` across retries. `crm_buyer_effect_outbox` checks `supportsProviderIdempotency`: Resend auto-retries while AWS SES (and any non-idempotent transport where `supportsProviderIdempotency` is `false`) persists a pre-send `mail_attempt_started` marker, fails closed with `DELIVERY_UNCERTAIN`, and requires admin confirmation (`POST /v1/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent`). Calendar adapters keep `calendarEventUrl` (`htmlLink` or `webLink`) separate from `meetingJoinUrl` (`hangoutLink` or `onlineMeeting.joinUrl`) while Meet or Teams provisioning is pending. Live Gmail, Microsoft 365, Apollo, Slack, Resend, and AWS SES checks remain an operator gate in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md).
- **Server-enforced agent governance and compatibility scope.** Agent-originated cadences force `requires_approval = true` server-side and queue `cadence_send` proposals to `/governance?proposal=<id>`. See the [four-type compatibility summary](docs/COMPATIBILITY.md#four-type-compatibility-summary) and [MCP supported-workflow matrix](docs/COMPATIBILITY.md#mcp-supported-workflow-matrix) for all `94` MCP tools and explicit migration limits. Archway CRM exposes its own REST, OpenAPI 3.1, MCP, and SDK contracts rather than vendor API shims.
- **API contract and coverage scope.** OpenAPI 3.1 (`/v1/openapi.json`) documents `310` paths, `373` total operations (`367` `/v1` operations), and `267` component schemas across three tiers: (1) route coverage and path-parameter name parity across all `367` registered `/v1` operations (`310` paths) against live Hono `app.routes`, plus typed JSON request bodies, (2) bidirectional runtime query and path parameter spying across `32` probed operations (`31` paths) and `11` Zod component schemas plus live PostgreSQL 18 checks on `18` routes and pipeline CRUD/delete, and (3) `58` strict multi-key top-level response schemas (out of `351` `/v1` JSON success schemas) validated against live PostgreSQL 18 on core founder and high-volume developer workflows, while `292` secondary `/v1` JSON operations still require only `ok` at the top level.
- **BYO prospecting and clear estate boundaries.** Bring your own Apollo key (`env:CRM_ENRICH_APOLLO_KEY`) for zero-credit prospect search and credit-confirmed enrichment without a bundled contact database or phone dialer. DAG workflows (`archway-flows`), B2C CDPs (`archway-connections`), bulk campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) live in separate repositories.

## Connect Claude Desktop or Cursor over MCP

Build the CLI with `pnpm --filter @archwayai/crm-cli... build`, mint a scoped key (`acrm_ag.<org>.<hex>`) on `/governance` or via `POST /v1/agents/principals`, and add this entry to `claude_desktop_config.json` or `.cursor/mcp.json`:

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

Run services locally with Node 24, pnpm 10 or newer, and PostgreSQL 18 (`127.0.0.1:5441`). `pnpm run build` compiles `packages/kernel-wasm/dist/crm_kernel.wasm` via `--if-missing` using local `cargo` or Docker.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d postgres
pnpm run build
set -a && source .env && set +a
node packages/cli/dist/index.js migrate --database-url "$POSTGRES_ADMIN_URL" --app-password "$CRM_APP_PASSWORD"
node packages/cli/dist/index.js seed --database-url "$DATABASE_URL" --org "$ARCHWAY_CRM_ORG_ID"
pnpm run dev
```

Run checks, tests, and the 7-gate release check:

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): contributor package map, domain ownership, PostgreSQL 18 invariants, and measured inventory.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): four-type compatibility matrix, competitor fit, Wave 7 capabilities, and 94-tool MCP matrix.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md): operational caps, PDF charset and SES delivery limits, upgrade policy, and standalone operation.
- [docs/MIGRATING.md](docs/MIGRATING.md): migrating CSV exports from HubSpot, Salesforce, Attio, Folk, and Apollo, BYO Apollo, and Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) and [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md): Gmail/M365 OAuth setup and standalone Slack approvals.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) and [docs/database.md](docs/database.md): production Compose/cloud deployment, backups, restore verification, and PostgreSQL 18 RLS.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md), and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md): benchmarks, release gates, and launch materials.
- [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): security invariants, changelog, and contributor standards.
