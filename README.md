# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

**An Apache-2.0, PostgreSQL-only sales CRM for technical founders who own their customer data and delegate work to human-approved AI agents.** Currently in **Developer Preview** while live third-party provider and native Linux `x86_64` operator gates remain open.

## What works today

| Area | Maturity | Current status and open gates |
|---|---|---|
| Core CRM, PostgreSQL 18 `FORCE RLS` (`103` tables, `38` migrations), Rust/WASM query kernel | **Developer Preview ready** | `60` live PostgreSQL 18 journeys and `14` Chromium flows verified; single-host ARM64 + Rosetta AMD64 cold Docker install and logical restore verified at commit `7cf01de` |
| Commercial quotes, SaaS billing intervals, Buyer Deal Rooms & multi-signer acceptance | **Developer Preview ready** | Atomic multi-signer acceptance, quote-to-deal line-item write-through, canonical SaaS ARR separation, Latin/WinAnsi PDFs, UTF-8 HTML rooms, and transactional buyer outbox verified; live Resend/SES delivery gate pending |
| Governed MCP (`94` tools), Ask & Act, typed agent proposals & single-use warrants | **Developer Preview ready** | Whole-pipeline SQL Ask aggregation, multi-currency stage separation, RBAC `visibility_scope`, single-transaction atomic internal proposals, hourly PG budgets, and blocked agent self-approval verified |
| Incumbent CSV migrations & opt-out suppression | **Developer Preview ready (scope limits documented)** | Unified multi-column email identities, consent-first conflict suppression, order-independent duplicate deal quarantine, chunked atomic imports, and dry-run reconciliation verified; historical activity backfill planned |
| Live third-party integrations (Gmail, M365, Google/M365 Calendar, Resend, SES, Apollo, Slack) | **Pending live-provider operator gate** | Adapters, Gmail `DRAFT` exclusion, Apollo conflict/confidence guards, deterministic Google Calendar IDs, safe self-hosted reply-to/BCC fallback, and mocked/contract suites pass; live operator-account verification tracked in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) |
| Native Linux `x86_64` host install & large-dataset benchmark (`25k` contacts / `500k` activities) | **Pending operator gate** | Native `arm64` (`459.79s` cold) and Rosetta 2 `amd64` (`158.81s` cold) verified at commit `7cf01de`; native non-Rosetta `x86_64` Linux host and large-scale benchmark open |

- **Own your customer data.** Run on a single PostgreSQL 18 database with tenant-scoped `FORCE ROW LEVEL SECURITY` (`103` tenant tables across `38` SQL migrations), zero runtime DDL for custom objects, Apache-2.0 licensing, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run a complete small-business sales workflow.** Manage companies, contacts, multi-pipeline deals with `won_at`-anchored UTC forecasting, provider-threaded email conversations, currency-aware quotes with multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML buyer rooms, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Govern AI agents with explicit permissions and approvals.** Connect Claude Desktop, Cursor, or custom MCP `2025-06-18` clients (`94/94` Zod-derived tools with plain JSON object `structuredContent`) with exact-name tool allowlists, cross-process PostgreSQL hourly mutation budgets, server-enforced approval proposals for agent-originated cadences, and single-use human warrants before high-risk actions run.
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

- **Prebuilt images (`< 2 minutes`):** Pull multi-arch GHCR images (`CRM_IMAGE_TAG` in [deploy/docker-compose.prod.yml](deploy/docker-compose.prod.yml)), run PostgreSQL 18 migrations, and start the stack. Published by [`.github/workflows/release-images.yml`](.github/workflows/release-images.yml) on release tags (latest tag `v2.6.1`; `v2.7.0` stays held pending operator gates in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md)).
- **First cold build from source (`~7-8 minutes` on `arm64`, `459.79s` measured):** `./deploy/single-host/up.sh` compiles the Rust/WASM query kernel and builds all workspace images locally (`9.95s` warm rebuild on `arm64`; `158.81s` under Rosetta 2 `amd64` with WASM cache reuse).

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

- **Canonical ISO-4217 money, atomic chunked imports, and `won_at` forecasting.** Generic browser CSV imports (`CsvImportWizardDialog`, `POST /v1/bulk/csv`, `POST /v1/bulk/csv/chunked`) preserve raw `amount` on currency-omitted updates so existing `JPY`, `KRW`, `KWD`, and `BHD` records keep their currency, execute chunked imports inside atomic `crm_import_manifest_chunks` transactions with zero partial rows on crash and zero duplicate rows under concurrent resume, and surface interrupted create-only imports across reloads via `GET /v1/bulk/csv/manifests`. Incumbent migrations (`POST /v1/import/migrate`) recognize HubSpot and vendor internal headers (`hs_object_id`, `dealname`, `dealstage`, `deal_currency_code`, `CurrencyIsoCode`, `closedate`, `phone`, `mobilephone`), quarantine `CURRENCY_CONFLICT`, `UNRECOGNIZED_CURRENCY_COLUMN`, and order-independent conflicting duplicate deals (`duplicate_deal_conflict`), and never synthesize merged rows across contradictory records. Quarterly forecasts anchor booked won revenue to `crm_deals.won_at` in UTC, route historical close dates to their source quarter, and leave undated historical wins in `unattributed_won_cents` (`won_at IS NULL`) rather than fabricating current-quarter revenue.
- **Multi-column email identities, reliable opt-out detection, and privacy-tier review.** Both the browser CSV wizard and incumbent importers extract all addresses across primary, secondary, billing, backup, numbered, and delimited email columns, persist them in `crm_contact_email_identities` and `crm_email_suppressions` (`no_delete_tables`), preserve address-level withdrawal across conflicting duplicate rows (`consent_conflict`), and block unacknowledged skipped email columns. Inbound unsubscribe messages (`STOP`, `Please stop. Thanks!`, `Please stop sending me emails.`, `Please remove us from your mailing list`, `I do not want to receive any more emails`, curly-apostrophe `Don’t contact me again.`) resolve primary and secondary email addresses, suppress every identity of the matched contact, block cross-cadence re-enrollment (`403 CONSENT_WITHDRAWN`), queue ambiguous opt-out replies for review, exclude Gmail `DRAFT`-labeled messages from inbound reply sync, and suppress unresolved senders at the address level (`crm_consent_address_suppressed_only`), while metadata-only mailboxes (`subject_and_metadata` truncated snippets or previews) queue `opt_out_compliance` review and halt active cadences (`stopped_reply`).
- **Buyer-room deal protection, canonical SaaS ARR, and atomic multi-signer acceptance.** Sharing a buyer room (`POST /v1/abm/rooms`) rejects open deals without quotes (`409 QUOTE_REQUIRED_FOR_BUYER_ROOM`) and closed deals (`409 DEAL_ALREADY_CLOSED`) without rewriting deal value or currency, and converges concurrent room requests with zero deadlocks. `packages/contracts/src/quote-pricing.ts` unifies one-time, monthly, and annual SaaS billing intervals across the pricing estimator, `CpqQuoteBuilder`, `previewQuotePricing`, `createQuote` (`sync_to_deal: false` default), quote emails, Astro buyer rooms (`/q/[token]`), and multi-page Latin/WinAnsi PDFs (`X-Quote-PDF-Charset: winansi`, `X-Quote-PDF-Unsupported-Glyphs`). Quote acceptance writes recurring and one-time line items through to `crm_deal_line_items`, Renewal Radar separates one-time revenue (`$0` ARR) from deduplicated recurring annual contracts and formats zero-decimal currencies such as `JPY` cleanly, and quarterly executive digests stay strictly period-scoped. Draft and pending-approval quotes render read-only previews (`409 QUOTE_NOT_ISSUED`), accepting a quote supersedes open siblings while preserving expired versions, and declining a terminal quote fails closed (`409 QUOTE_ALREADY_TERMINAL`).
- **Whole-pipeline Ask aggregation, atomic typed proposals, delivery safety, and safe self-hosted routing.** `/v1/agent/ask` and `/v1/agent/ask/v2` compute authoritative whole-pipeline SQL aggregates across all visible deals (never truncating past page 1), keep mixed currencies separate per stage in prose and `AskRichArtifacts`, and enforce RBAC `row_scope` and record `visibility_scope`. Queued Ask proposals (`stage_move`, `create_task`, `stale_deal_rescue`, `log_note`, `buying_committee_add`) execute inside single atomic PostgreSQL transactions with exactly-once Ask receipts (`sql/0038_proposal_kinds_lifecycle_and_ask_idempotency.sql`), force Action Ledger warrants on `closed_won` regardless of risk, reject unsupported kinds (`422 UNSUPPORTED_PROPOSAL_ACTION`), and block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`). First-party composers retain a stable client `Idempotency-Key` across retries. For non-idempotent transports such as AWS SES (`supportsProviderIdempotency: false`), both `crm_buyer_effect_outbox` and initial quote proposals persist a pre-send `mail_attempt_started` marker, fail closed on lost responses (`DELIVERY_UNCERTAIN` or `delivery_status = 'delivery_uncertain'` with `409 QUOTE_DELIVERY_UNCERTAIN`), and expose admin-only `confirm-sent` and `release-for-retry` recovery on `/governance`. Calendar adapters use deterministic RFC 2938 base32hex Google Calendar event IDs with `409` duplicate reconciliation and keep `calendarEventUrl` separate from `meetingJoinUrl` on pending conferences. Self-hosted installs without a configured inbound MX domain fall back outbound `replyTo` to monitored `CRM_MAIL_FROM` and omit unconfigured `inbound.crm.archwayai.com` from both `reply_to` and `bcc_address`. Live Gmail, Microsoft 365, Apollo, Slack, Resend, and AWS SES checks remain an open operator gate in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md).
- **MCP `2025-06-18`, SDK pagination, and OpenAPI 3.1 contracts.** All `94/94` MCP tools carry Zod-derived input schemas (`isZodDerivedMcpInputSchema`) and return plain JSON object `structuredContent` envelopes. TypeScript (`iterateRecords`) and Python (`iter_records`) SDKs paginate via keyset `nextCursor`. OpenAPI 3.1 (`/v1/openapi.json`) documents `313` paths, `376` total operations (`370` `/v1` operations), and `456` component schemas (`49,766` bytes hosted and `49,740` bytes local gzipped), with `354/354` (`100%`) strict multi-key `/v1` JSON 2xx response schemas (`0` ok-only operations, `0` `OkEnvelope`, including `POST /v1/mcp` requiring `jsonrpc` and `id` and strict multi-branch `anyOf` contracts) plus raw-document schemas on `/v1/openapi.json`, `/v1/agent-card.json`, `/.well-known/agent-card.json`, and `/v1/extensions/manifest`. Archway CRM exposes its own REST, OpenAPI, MCP, and SDK contracts rather than vendor API shims. Machine-verified source inventory and commit-pinned execution receipts live in [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json).
- **BYO Apollo enrichment and strict estate boundaries.** Bring your own Apollo key (`env:CRM_ENRICH_APOLLO_KEY`) for zero-credit prospect search and credit-confirmed enrichment with explicit identity confidence dispositions (`verified`, `probable`, `low_confidence`, `conflicting`, `unresolved`), rejecting `apollo_id` attribute conflicts and withholding emails with `email_confidence < 0.5`. Archway CRM does not include a proprietary contact database or phone dialer. DAG workflows (`archway-flows`), B2C CDPs (`archway-connections`), bulk campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) live in separate repositories.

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

Run checks, tests, and the 7-gate release check (including `60` live PostgreSQL 18 founder journeys and `14` Playwright Chromium flows):

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Documentation

- [docs/RELEASE-EVIDENCE.json](docs/RELEASE-EVIDENCE.json) stores the machine-generated single source of truth for migration, schema, OpenAPI, MCP, suite, and module counts (`pnpm run evidence:check`).

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps workspace packages, capability ownership, PostgreSQL 18 invariants, and measured counts.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) provides the four-type compatibility summary, competitor fit, per-row evidence levels, and the 94-tool MCP workflow matrix.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) documents operational caps, PDF charset and SES delivery limits, upgrade policy, and standalone operation.
- [docs/MIGRATING.md](docs/MIGRATING.md) explains CSV migrations from HubSpot, Salesforce, Attio, Folk, and Apollo, BYO Apollo setup, and the Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) and [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) cover Gmail and Microsoft 365 OAuth setup and standalone Slack approvals.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) and [docs/database.md](docs/database.md) cover production Compose and cloud deployment, backups, restore verification, and PostgreSQL 18 RLS.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md), and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) cover benchmarks, evidence-tagged release gates, and launch materials.
- [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover security invariants, changelog, and contributor standards.
