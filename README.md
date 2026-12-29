# Archway CRM

Archway CRM is an Apache-2.0, agent-first B2B CRM for the Archway Estate and standalone self-hosting. It runs on Rust and WebAssembly (`crm-kernel`), TypeScript and Hono, Postgres 18 with `FORCE ROW LEVEL SECURITY` across 91 tenant tables, Next.js 16, Astro 5, Temporal, DuckDB, Cloudflare Email Routing, Archway Console OAuth 2.1, and Archway Action Ledger.

## Production Preview URLs (`v2.5.0-rc.1`)

- Workspace app at `https://crm.archwayai.com`
- Control plane API, A2A Agent Card (`/v1/agent-card.json`), `llms.txt` (`/v1/llms.txt`), `llms-full.txt` (`/v1/llms-full.txt`), interactive OpenAPI explorer (`/v1/docs`), OpenAPI 3.1 JSON (`/v1/openapi.json`, 213 paths and 268 operations), SSE, and 94-tool MCP at `https://api.crm.archwayai.com`
- Public buyer portals at `https://portals.crm.archwayai.com` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`)

## Capabilities in v2.5.0-rc.1

- **Middle-Out GTM Capture Router, GitOps Config, and Execution-Time Commercial Safety.** Capture leads from [acquisition feeds](docs/GTM-CAPTURE.md) via `POST /v1/gtm/capture` with immutable origin-bucket locking, deterministic `Idempotency-Key` / `submission_id` deduplication, consumer-domain protection (`gmail.com`, `hey.com`, `pm.me`, and peers never merge unrelated companies), declarative `LOW`/`MID`/`HIGH` motion-lane routing, 4-field closed-deal return strokes, and version-controlled GTM config (`export`/`diff`/`apply`). Enforce fail-closed commercial eligibility at both enrollment and step execution time so existing customers and accounts with unresolved critical Helpdesk escalations are automatically paused, with an operator kill switch (`CRM_DISABLE_AUTOMATED_OUTBOUND=1`) and shadow soak fence (`CRM_SHADOW_MODE=1`).
- **Closed-Lost Revival Radar, Buying Committee Threading Gaps, GTM Knowledge Dreaming, and Morning Command Sweep.** Detect closed-lost deals entering their revival window, flag single-threaded high-value deals missing buying-committee roles, queue warm drafts directly into `/today`, synthesize recurring GTM learnings into `knowledge/workspace/gtm-learnings.md` with diff preview and human approval, generate zero-PII quarterly Evidence Drops, run live 3-step buyer journey simulations, and rotate multi-inbox sequences across connected work mailboxes.
- **Multi-pipeline customization, Stage-Gate Builder, and governed agent authoring.** Create unlimited pipelines (with starter templates for New Business, Renewals & Expansion, Partner Channel, and Wholesale & Enterprise), reorder and edit stages with probability, rotting SLAs, and Stage-Gate Blueprints from `/pipeline`, `/catalog`, `/ask`, CLI, SDKs, or MCP, transfer deals across pipelines, and protect destructive edits or Stage-Gate weakening behind workspace policies and Action Ledger warrants with atomic deal migration.
- **Full-screen streaming Ask & Act (`/ask`) and governed AI backfill.** Run persisted multi-turn Ask threads with SSE token streaming, dynamic CRM tool calls, inline sortable tables, inline SVG charts, chat-proposed schema updates, and Action Ledger-gated batch AI field backfills under full human RBAC enforcement.
- **Dense semantic embeddings and Hybrid RRF search.** Store normalized `real[]` embeddings in `crm_semantic_embeddings` with pure Postgres 18 SQL `crm_cosine_similarity` (zero extension dependency), supporting OpenAI, OpenRouter, and Gemini `/v1/embeddings` plus a deterministic 256-dim fallback.
- **Dual-mode Knowledge & Skills virtual filesystem and per-user memory.** Pair with `Archway-AI/archway-kb` across the Estate or run self-contained standalone (`/v1/filesystem/*`, four built-in sales skills, private cross-chat `crm_user_agent_memories`).
- **Native Slack connector and interactive approvals.** Deliver Block Kit Meeting Prep briefs, Deal Alerts, and interactive Action Ledger Approve and Reject cards verified with per-org derived HMAC-SHA256 signing secrets, `hooks.slack.com` host pinning, `team_id` binding, and replay deduplication.
- **Always-on enrichment waterfall and relationship intelligence.** Chain Apollo, People Data Labs, Clearbit and Breeze, and custom webhook enrichers with SSRF guards and auto-enrich on create. Compute 0 to 100 recency-decayed relationship strength scores, median reply hours, 30-day trends, and warm-intro team paths excluding `private` activities.
- **Spreadsheet-grade Directory, custom Record 360 layouts, and collaborative Inbox 2.0.** Resize columns, pin primary columns, navigate grids with Arrow and Enter keys, customize per-object Record 360 layouts with Living Account GTM Journey briefs, manage shared inbox triage with private `@mention` notes and AI Copilot reply drafts, and run opt-in open/click email tracking with Sequence A/B variants and multi-inbox rotation.
- **Interactive SVG analytics, forecasting, CPQ, and Buyer Deal Rooms.** Build multi-tab dashboards with `line`, `area`, `stacked_bar`, `bar`, `funnel`, and `pivot` SVG charts, time buckets, RBAC-scoped cross-object Company joins, `win_rate`, quarterly forecasts, multi-touch attribution, unified Executive Command Center Digests, CPQ quotes with BigInt FX, and live-updating Buyer Quote Rooms and Pricing Estimators (`apps/portals`).
- **Chromium Browser Clipper extension (`apps/extension/`).** Clip Gmail threads, LinkedIn profiles, and company pages directly into Archway CRM over `/v1/mcp` (`crm_clip_upsert`) from a zero-dependency Apache-2.0 Manifest V3 popup and sidepanel.
- **Default-deny 94-tool MCP server, multi-agent coordination, and TypeScript/Python SDKs.** `/v1/mcp` exposes 94 tools (9 Action Ledger warrant-gated), 6 `crm://*` resources, and 4 workflow prompts. Issue scoped agent keys (`acrm_ag.<org>.<hex>`) with exact-name tool allowlists (default-deny: zero tools unless explicitly named; writes go through `/v1/mcp`), claim per-record leases (`crm_claim_record`), log cross-bot handoffs (`crm_log_handoff`), enforce hourly mutation budgets, and embed `@archwayai/crm-sdk` or `packages/sdk-python`.
- **Enterprise standalone administration.** Configure hierarchical sales teams, round-robin territory auto-assignment rules, custom RBAC policies, three-channel governance matrices, reversible soft-delete restore, SAML and OIDC SSO providers, RFC 7643 and 7644 SCIM 2.0 provisioning with scoped bearer tokens (`crm_scim_*`), and a 6-app Connector Catalog (Stripe, Linear, Slack, Segment, Intercom, Snowflake).

## Documentation

- [Lead event migration](docs/LEAD-EVENTS.md) covers routing, GTM scores, and web form subscriptions.
- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) covers architecture, spike results, custom objects, and email lanes.
- [DESIGN.md](DESIGN.md) defines the Archway New v3 design tokens and component rules.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) explains Docker Compose self-hosting and cloud deployment on Vercel, Neon, and DigitalOcean.
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) tracks the `v2.5.0-rc.1` OSS Prod Preview readiness gates.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), and [CONTRIBUTING.md](CONTRIBUTING.md) cover releases, security boundaries, and contributor rules.

## Workspace packages

- `crates/crm-kernel` compiles Filter ASTs to parameterized Postgres SQL, evaluates Stage-Gate Blueprints and formulas, scores dedupe and relationship warmth, computes RFC 8785 digests, and scans for raw secrets.
- `packages/kernel-wasm` loads the WebAssembly build of `crm-kernel` in Node and browsers.
- `packages/contracts` holds Zod request schemas, natural-language filter parsing, CSV and incumbent CRM importers, signed portal tokens, quote PDF rendering, and Console JWT verification.
- `packages/db` and `sql/` contain migrations `0001` through `0026` (91 `FORCE RLS` tables), least-privilege role setup, 1-RTT CTE repositories, multi-pipeline administration, commercial eligibility lookups, hybrid RRF and semantic search, zero-write simulation, multi-agent leases, webhooks, RBAC, forecasting, CPQ, calendars, documents, and enterprise admin repositories.
- `packages/config` plans and applies `archway.crm.config.v1` starter packs with `$secretRef` validation.
- `packages/mail` implements 4 Lane 1 rep email adapters (Gmail, Microsoft 365, IMAP/SMTP, Cloudflare BCC) and 2 Lane 2 transactional transports (Resend, Amazon SES) with cold-outbound blocking.
- `packages/semantic-layer` exports the `crm_revenue` metrics group and integer-cents Pipeline Waterfall analytics.
- `packages/flow-extension` ships the Archway Flows extension manifest and 3 starter templates.
- `packages/mcp` runs the 94-tool JSON-RPC 2.0 MCP server and Action Ledger v2 client.
- `packages/sdk` exports `@archwayai/crm-sdk` (typed TypeScript client with automatic `Idempotency-Key` retries, agent budget tracking, and HMAC-SHA256 webhook signature verification).
- `packages/sdk-python` exports the zero-dependency Python 3.10+ `archway-crm` SDK covering core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- `packages/cli` provides `archway-crm` commands (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm <export|diff|apply|capture|buckets|revivals|evidence|dream|threading|simulate|sweep>`, `eval`, `mcp-stdio`).
- `packages/workers` runs the durable worker loop, execution-time commercial eligibility and outbound interlock checks, Temporal workflow specs, Ask v2.4, field backfills, dense embeddings, Slack connector, enrichment waterfalls, relationship intelligence, email tracking, enterprise admin, playbooks, reply-intent classification, transcript extraction, meeting prep, and AI shadow evaluations.
- `workers/bcc-router` forwards signed BCC mail from Cloudflare Email Routing to `/v1/mail/inbound/bcc`.
- `agent-pack/` bundles the verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`.
- `apps/api` serves the Hono control plane API.
- `apps/app` serves the Next.js 16 operator app (`/ask`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/reports`, `/catalog`, `/governance`).
- `apps/portals` serves the Astro 5 buyer portals (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`).
- `apps/extension` builds the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper extension.

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm run verify
pnpm run test
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```
