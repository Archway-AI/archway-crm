# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

**An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.**

- **Own your customer data.** Run on a single PostgreSQL 18 database with tenant-scoped `FORCE ROW LEVEL SECURITY`, zero runtime DDL for custom objects, Apache-2.0 licensing, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your B2B sales workflow.** Manage companies, contacts, multi-pipeline deals with stage-derived forecasting, provider-threaded email conversations, quotes with downloadable PDFs, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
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

Install Docker and OpenSSL, then start an empty production workspace on PostgreSQL 18 (active 6-stage `sales` pipeline, zero demo records, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`, fail-closed auth):

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh
```

To explore a seeded `b2b-core` SaaS demo workspace (`Acme Cloud Systems`, sample deals, quotes, and signed buyer portal links), pass `--seed`:

```sh
./deploy/single-host/up.sh --seed
```

`./deploy/single-host/up.sh` builds the container images locally from source (`docker compose ... up -d --build`), writes random secrets to `deploy/.env` (mode `0600`), applies all migrations as `crm_admin` to provision the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), and starts `crm-api`, `crm-worker`, `crm-app`, and `crm-portals` with no registry pull required.

Optional prebuilt multi-arch GHCR images (`CRM_IMAGE_TAG` in [deploy/docker-compose.prod.yml](deploy/docker-compose.prod.yml)) will be published by [`.github/workflows/release-images.yml`](.github/workflows/release-images.yml) once a release tag is cut (the latest tagged release is `v2.6.1`; `v2.7.0` remains held pending the operator gates in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md)). Until published images are tagged, use the local source build via `./deploy/single-host/up.sh`.

Open the local services after startup:

- Operator workspace at `http://127.0.0.1:3020/today` (first visit opens `/sign-in` to create the local admin account)
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs`
- Public buyer portals at `http://127.0.0.1:4321/`

Stop the local stack with `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down`. Before exposing Archway CRM to real traffic, follow [deploy/DEPLOY.md](deploy/DEPLOY.md) for hosted HTTPS origins, backups, and restore verification.

## Working example: import, approval-gated agent action, and buyer room

This end-to-end sequence runs against a freshly started stack with zero external SaaS credentials.

1. **Import records with dry-run reconciliation.** Open `/directory/company` or run `archway-crm import --source hubspot --dry-run` (see [docs/MIGRATING.md](docs/MIGRATING.md)) to preview creates, updates, conflicts, suppressed opt-outs, and deal totals by ISO-4217 currency before applying.
2. **Delegate work to a scoped MCP agent.** Mint an agent key (`acrm_ag.<org>.<hex>`) on `/governance` with an explicit tool allowlist, then call `/v1/mcp` (or `archway-crm mcp-stdio`):
   ```sh
   TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
   curl -fsS http://127.0.0.1:4201/v1/mcp \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"deal","compact":true,"limit":5}}}'
   ```
3. **Approve the consequential action in `/governance`.** When an agent invokes a warrant-gated tool (such as `crm_issue_quote` or `crm_advance_deal_stage` to `closed_won`) or enrolls a contact in an outreach cadence (`crm_enroll_cadence`), Archway CRM pauses execution and shows the exact target, recipient, and payload at `/governance?warrant=<actionId>` or `/governance?proposal=<id>`. A human operator reviews and approves to mint a single-use, target-bound warrant (`war_local_v1` or `war_v1`).
4. **Deliver the quote and close in the Buyer Deal Room.** Redeeming the approved warrant issues the versioned quote, generates a downloadable multi-page Unicode PDF, and opens the signed Astro 5 Buyer Deal Room (`/q/<token>`). When the buyer accepts, PostgreSQL moves the deal to won atomically and enqueues post-commit delivery effects in `crm_buyer_effect_outbox`.

To see two scripted agents race for a deal claim, hand off review, and catch a missing close date before a stage change, run the [multi-agent deal handoff example](examples/deal-handoff.md).

## Capabilities and boundaries

Archway CRM is built for technical founders running a self-hosted B2B sales workflow. Every capability below notes its exact scope and prerequisites.

- **Data migration and CSV reconciliation.** Generic single-object imports (`POST /v1/bulk/csv/chunked`, with resumable manifests and untruncated per-row reconciliation) and incumbent multi-object migrations (`POST /v1/import/migrate` for `hubspot`, `salesforce`, `attio`, `folk`, and `apollo`) are separate workflows that share three core modules: `packages/contracts/src/money.ts` for ISO-4217 currency parsing, `parseStrictCsvMatrix` for RFC-4180 parsing (including rejecting malformed trailing characters such as `"Quoted"junk`), and `resolveCanonicalDealStageTx` for canonical deal stages and stage-derived probabilities. Monetary parsing uses exact `BigInt` scaling by ISO-4217 exponent (`0` decimals for `JPY`, `KRW`, `VND`, `CLP`, and peers; `3` decimals for `KWD`, `BHD`, `OMR`, `JOD`, `TND`, and peers; `2` decimals for standard currencies) and quarantines invalid or conflicting currency codes instead of coercing to `USD`.
- **Durable suppression and consent.** Opt-outs and hard bounces persist in `crm_email_suppressions` (`no_delete_tables`) alongside `crm_contact_email_identities` across primary, secondary, historical, and archived addresses, enforced across sends, cadences, proposals, imports, enrichment, webhooks, and public forms until cleared through audited re-consent.
- **Mailbox sync, privacy tiers, and calendar safety.** Gmail and Microsoft 365 OAuth onboarding lets operators choose `privacy_tier`: `subject_and_metadata` (recommended default preserving real `Subject` and RFC `Message-ID` headers without storing bodies), `full_content` (subjects, headers, and bodies), or `metadata_only` (redacts subjects and bodies; `/inbox` asks for a new subject instead of fabricating one from a contact name). Microsoft 365 requests `Mail.ReadWrite` and `Mail.Send`, fails closed on missing scopes (`MAILBOX_INSUFFICIENT_SCOPE`), and selects `internetMessageHeaders` on delta sync. CI tests run against PostgreSQL 18 and deterministic local adapters; live external Gmail, Microsoft 365, Apollo, Slack, Resend, and AWS SES account verification remains an operator pre-deployment gate in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md).
- **Crash-safe idempotency and outbound retries.** Authenticated REST mutations that pass `Idempotency-Key` persist durable receipts in PostgreSQL and reconcile committed state on quote issue, `compose-email`, public booking, and chunked CSV import before reclaiming stale claims (`apps/api/src/idempotency-reconcile.ts`). Callers must preserve the original `Idempotency-Key` across retries so Archway CRM can return the committed receipt or fail closed with `409 IDEMPOTENCY_RECEIPT_UNCERTAIN` instead of duplicating an external send.
- **Server-enforced agent governance.** Agent-originated cadence enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side. Pending steps queue system-only `cadence_send` proposals to `/governance?proposal=<id>`, block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`), recheck live recipient, mailbox, consent, and step targets, and require a verified single-use `war_local_v1` or `war_v1` warrant before dispatch. For the complete workflow breakdown of all 94 MCP tools, read the [MCP supported-workflow matrix](docs/COMPATIBILITY.md#mcp-supported-workflow-matrix).
- **API contract and coverage scope.** OpenAPI 3.1 (`/v1/openapi.json`) documents `309` paths, `372` total operations (`366` `/v1` operations), and `242` component schemas across three verification tiers. First, route coverage and path-parameter name parity check all `366` registered `/v1` operations (`309` paths) against live Hono `app.routes`, plus typed JSON request bodies (`apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`). Second, bidirectional runtime query and path parameter spying checks `32` probed operations (`31` paths, including pipeline and stage deletion) and `11` Zod component schemas (`apps/api/test/openapi-parameter-parity.test.mjs`), paired with live PostgreSQL 18 contract checks on pipeline and stage CRUD and delete plus `18` routes (`apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs`). Third, runtime response schema validation covers core founder and contract-tested endpoints rather than every secondary route.
- **BYO prospecting and clear estate boundaries.** Bring your own Apollo API key (`env:CRM_ENRICH_APOLLO_KEY`) for zero-credit prospect search and credit-confirmed enrichment (`ApolloProspectModal`) without a bundled contact database or phone dialer. DAG workflow engines (`archway-flows`), B2C CDPs (`archway-connections`), bulk marketing campaigns (`archway-campaigns`), and ticket SLA desks (`archway-helpdesk`) stay out of scope in separate repositories.

## Connect Claude Desktop or Cursor over MCP

Build the CLI with `pnpm --filter @archwayai/crm-cli... build`, mint a scoped key (`acrm_ag.<org>.<hex>`) on `/governance`, and add this entry to `claude_desktop_config.json` or `.cursor/mcp.json`:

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

Clients speaking MCP `2025-06-18` Streamable HTTP JSON-RPC 2.0 can connect directly to `http://127.0.0.1:4201/v1/mcp` with `Authorization: Bearer <token>`.

## Local development

Run services locally with Node 24, pnpm 10 or newer, and PostgreSQL 18 (`127.0.0.1:5441`). `pnpm run build` compiles `packages/kernel-wasm/dist/crm_kernel.wasm` automatically via `--if-missing` using local `cargo` or Docker.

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

Run tests and the full 7-gate release check:

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): contributor package map, business capability ownership, database invariants, and exact measured engineering inventory.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): upcoming `v2.7.0` competitor fit, migration compatibility matrix, MCP supported-workflow matrix, and test references.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md): operational caps, candid gaps, forward-only schema upgrade policy, and standalone PostgreSQL 18 operation.
- [docs/MIGRATING.md](docs/MIGRATING.md): migrating CSV exports from HubSpot, Salesforce, Attio, Folk, and Apollo, configuring BYO Apollo, and loading the Chromium Clipper.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md): Google Cloud Console and Microsoft Entra ID OAuth setup, exact scopes, privacy tiers, and sync troubleshooting.
- [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md): standalone Slack App setup, fail-closed signature verification, and interactive approval card updates.
- [deploy/DEPLOY.md](deploy/DEPLOY.md): single-host Docker Compose deployment, hosted HTTPS preflight, backups, logical restore verification, and cloud deployment.
- [docs/database.md](docs/database.md): PostgreSQL 18 `FORCE ROW LEVEL SECURITY`, migration ledger, privilege manifest, and bootstrap timing.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): measured loopback HTTP, PostgreSQL 18.7, and Rust/WASM benchmarks with topology caveats.
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) and [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md): release gates, live-provider checks, and launch materials.
- [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): security invariants, release history, and contributor standards.
