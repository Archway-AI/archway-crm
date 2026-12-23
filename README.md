# Archway CRM

Archway CRM is an Apache-2.0 B2B CRM for the Archway Estate and standalone self-hosting. It runs on Rust and WebAssembly (`crm-kernel`), TypeScript and Hono, Postgres 18 with `FORCE ROW LEVEL SECURITY` across 46 tables, Next.js 16, Astro 5, Temporal, DuckDB, Cloudflare Email Routing, Archway Console OAuth 2.1, and Archway Action Ledger.

## Production URLs

- Workspace app at `https://crm.archwayai.com`
- Control plane API, A2A Agent Card (`/v1/agent-card.json`), `llms.txt` (`/v1/llms.txt`), interactive OpenAPI explorer (`/v1/docs`), OpenAPI 3.1 JSON (`/v1/openapi.json`), SSE, and 38-tool MCP at `https://api.crm.archwayai.com`
- Public buyer portals at `https://portals.crm.archwayai.com`

## Capabilities in v1.0.0

- **Multi-agent coordination, SDK, and stdio bridge.** Claim exclusive per-record leases (`POST /v1/agents/leases`, `crm_claim_record`) so concurrent bots (Grok Bot, Hermes, OpenClaw, Eve) never collide on the same deal or buyer, log cross-bot handoffs (`POST /v1/agents/runs`, `crm_log_handoff`, `crm://agents/runs`), connect local MCP hosts via `archway-crm mcp-stdio`, or embed `@archwayai/crm-sdk` with automatic `Idempotency-Key` retries and HMAC webhook verification.
- **Universal agent connectivity.** Discover capabilities via `GET /v1/agent-card.json`, `GET /.well-known/agent-card.json`, and `GET /v1/llms.txt`, copy ready-to-paste client configs on `/governance`, track live hourly quota via `X-Agent-Mutations-Remaining`, retry writes safely with `Idempotency-Key`, trim payloads with `compact: true` or `fields` projections, and act on structured error `remediation` hints.
- **Full record CRUD and associations in the UI.** Create Contacts, Companies, Deals, and Custom Objects from the global `+ New` action, Directory, `/pipeline`, or `Cmd+K`; edit any record inline from Record 360 with immutable audit diffs; link and unlink Buying Committee stakeholders, accounts, and deals; and soft-archive records (`DELETE /v1/objects/:slug/records/:id`) under Postgres 18 `FORCE RLS`.
- **Interactive OpenAPI explorer and one-command self-hosting.** Browse, filter, copy `curl`, and test live endpoints at `GET /v1/docs` with zero external CDNs. Run `./deploy/single-host/up.sh --seed` to boot Postgres 18, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`, and `temporal` locally.
- **Outbound signed webhooks and OpenAPI 3.1.** Subscribe to CRM events with HMAC-SHA256 signatures (`whsec_...`), SSRF and redirect blocking, retries, dead-letter storage, and 1-click replay. Machine-readable API docs publish at `GET /v1/openapi.json`.
- **Scoped agent principals and kill switch.** Issue org-scoped agent keys (`acrm_ag.<org>.<hex>`) verified under `FORCE RLS` with tool allowlists, hourly mutation budgets, `shadow_mode` read-only enforcement, graduation readiness counters, and an emergency org-wide kill switch on `/governance`.
- **38-tool MCP server with resources and prompts.** `/v1/mcp` provides 17 read-only tools, 18 audited write, coordination, and proposal-inbox tools, 3 Action-Ledger-gated tools (`crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge`), 6 `crm://*` resources (including `crm://agents/runs`), and 4 workflow prompts.
- **Forecasting, attribution, CPQ, FX, and verified settlement.** Roll up Commit, Best Case, Pipeline, and Closed Won by fiscal quarter (`Forecast` tab on `/pipeline`), track rep quotas and manager commit overrides, compute largest-remainder multi-touch attribution, price quotes from product catalogs and price books with BigInt FX conversion, and settle accepted quotes through an HMAC-verified webhook (`POST /v1/commerce/payments/webhook`).
- **Calendars, inline email, document vault, memory, and enrichment.** Serve DST-aware free-busy booking slots (`GET /v1/public/bookings/:token/slots`), send consent-checked 1:1 email from Record 360, attach deal documents shared to the Buyer Quote Room, search institutional account memories in Hybrid RRF Search, and run waterfall domain and AI enrichment.
- **AI gateway, durable worker, playbooks, evals, and BCC capture.** Route agents across Neon AI Gateway, OpenAI-compatible gateways, Gemini, and Anthropic with deterministic fallback. Run periodic webhook retries, rotting-deal sweeps, mailbox syncs, and cadences in `crm-worker` (`deploy/Dockerfile.worker`). Run idempotent event playbooks, deterministic versus live AI reply evaluations (`POST /v1/agents/eval` with a 100% opt-out safety gate), and signed BCC email capture in `workers/bcc-router`.

## Documentation

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) covers architecture, spike results, custom objects, and email lanes.
- [DESIGN.md](DESIGN.md) defines the Archway New v3 design tokens and component rules.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) explains Docker Compose self-hosting and cloud deployment on Vercel, Neon, and DigitalOcean.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), and [CONTRIBUTING.md](CONTRIBUTING.md) cover releases, security boundaries, and contributor rules.

## Workspace packages

- `crates/crm-kernel` compiles Filter ASTs to parameterized Postgres SQL, evaluates Stage-Gate Blueprints and formulas, scores dedupe and relationship warmth, computes RFC 8785 digests, and scans for raw secrets.
- `packages/kernel-wasm` loads the WebAssembly build of `crm-kernel` in Node and browsers.
- `packages/contracts` holds Zod request schemas, natural-language filter parsing, CSV and incumbent CRM importers, signed portal tokens, quote PDF rendering, and Console JWT verification.
- `packages/db` and `sql/` contain migrations `0001` through `0007` (46 `FORCE RLS` tables), least-privilege role setup, hybrid RRF search, zero-write simulation, multi-agent leases and handoff traces, webhooks, agent principals, forecasting, CPQ, calendars, documents, and memory repositories.
- `packages/config` plans and applies `archway.crm.config.v1` starter packs with `$secretRef` validation.
- `packages/mail` implements 4 Lane 1 rep email adapters (Gmail, Microsoft 365, IMAP/SMTP, Cloudflare BCC) and 2 Lane 2 transactional transports (Resend, Amazon SES) with cold-outbound blocking.
- `packages/semantic-layer` exports the `crm_revenue` metrics group and integer-cents Pipeline Waterfall analytics.
- `packages/flow-extension` ships the Archway Flows extension manifest and 3 starter templates.
- `packages/mcp` runs the 38-tool JSON-RPC 2.0 MCP server and Action Ledger v2 client.
- `packages/sdk` exports `@archwayai/crm-sdk` (typed client with automatic `Idempotency-Key` retries, agent budget tracking, and HMAC-SHA256 webhook signature verification).
- `packages/cli` provides `archway-crm` commands (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `eval`, `mcp-stdio`).
- `packages/workers` runs the durable worker loop, Temporal workflow specs, playbooks, waterfall enrichment, reply-intent classification, transcript extraction, meeting briefs, and AI shadow evaluations.
- `workers/bcc-router` forwards signed BCC mail from Cloudflare Email Routing to `/v1/mail/inbound/bcc`.
- `agent-pack/` bundles the verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`.
- `apps/api` serves the Hono control plane API.
- `apps/app` serves the Next.js 16 operator app (`/today`, `/pipeline`, `/records/[slug]/[id]`, `/directory/[slug]`, `/governance`).
- `apps/portals` serves the Astro 5 buyer portals (`/q/[token]`, `/apply/[token]`, `/book/[token]`).

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm run verify
pnpm run test
```
