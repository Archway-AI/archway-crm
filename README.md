# Archway CRM

Archway CRM is an Apache-2.0, **agent-driven, zero-data-entry B2B CRM** designed for the Archway Estate and standalone open-source self-hosting. It runs on **Rust + WebAssembly (`crm-kernel`)**, **TypeScript + Hono**, **Postgres 18 (`FORCE ROW LEVEL SECURITY`)**, **Temporal (MIT)**, **DuckDB**, **Archway Flows**, **Archway Connections**, **Archway Connect (MCP)**, and **Archway Action Ledger**.

## Architecture & Plan

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) — Architecture RFC, empirical Spike S1/S2 validation evidence, Postgres 18 hybrid custom-object engine, enterprise/SMB API primitives (External-ID Upsert, duplicate-safe Batch Upsert, Atomic Composite `@refId`, Stage-Gate Blueprints & Validation Rules, Merge Redirects, Auto Property History, Team/Territory Visibility, Versioned Quotes, Async Bulk Jobs), 3-lane/4-adapter email architecture, and Calm 4-Screen Agent-First Daily Driver UI plan.
- [SECURITY.md](SECURITY.md) & [CONTRIBUTING.md](CONTRIBUTING.md) — Security invariants, licensing policy (Apache-2.0, zero AGPL/GPL/EE), and contributor workflow.

## Workspace Layout (Phases 0, 1 & 2)

- `crates/crm-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Filter AST -> parameterized Postgres SQL compiler with team/visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & relationship scorer, RFC 8785 canonical JSON digest, and raw-secret scanner.
- `packages/kernel-wasm` — Raw linear memory WebAssembly loader for Node and browser (`@archwayai/crm-kernel-wasm`).
- `packages/contracts` — Browser-safe Zod contracts (`archway.crm.config.v1`, queries, composite batches, quotes, routing, CDP cohort sync, mailboxes, portals, Estate mesh), deterministic NL-to-Filter-AST compiler, and RFC-4180 CSV parser, plus `@archwayai/crm-contracts/server` (HMAC-signed portal tokens & Console OIDC `RS256`/`ES256` JWKS verifier).
- `packages/db` & `sql/` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`0001_init.sql`, `0002_phase2_mail_portals.sql`, `setup-app-role.sql`, `setup-backup-role.sql` — 30 tenant-isolated tables) and typed repositories (`CrmRepository` + `CrmPhase2Repository`).
- `packages/config` — `archway.crm.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner) and starter packs (`packs/`).
- `packages/mail` — Lane 1 4-adapter rep email sync & outreach (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter` with `metadata_only` privacy default and daily send caps) + Lane 2 transactional email (`Resend` + `Amazon SES` with cold-blast hard block).
- `packages/semantic-layer` — Archway Semantic Layer v3 `crm_revenue` extension group (`basis: 'business'`, explicit `additiveOver`) and DuckDB/Postgres analytical SQL rollups.
- `packages/flow-extension` — `crm.manifest.json` (`archway.flow-extension.v1`) and 3 verified starter Flow templates (`templates/*.flow.json`).
- `packages/mcp` — Agent-safe CRM MCP server (`/v1/mcp` + stdio) with Action Ledger v2 warrant gating.
- `packages/cli` — `archway-crm` CLI (`migrate`, `seed`, `validate`, `plan`, `apply`, `export`, `query`).
- `packages/workers` — Durable Temporal workflow & activity definitions (`mailboxSyncWorkflow`, `rottingDealSweepWorkflow`, `repCadenceWorkflow` with stop-on-reply/consent/deal-closed guards, `bulkCsvIngestWorkflow` with RFC-4180 error CSVs).
- `deploy/` — Production non-root Dockerfiles (`api`, `app`, `portals`), hardened `docker-compose.prod.yml`, `single-host/backup.sh`, and [deploy/DEPLOY.md](deploy/DEPLOY.md).
- `apps/api` — Hono HTTP control plane with Console OAuth 2.1 JWKS auth + standalone token mode, Stage-Gate enforcement, Lane 1 mailbox sync/send/BCC capture, HMAC-signed public portal endpoints, Estate Mesh webhooks (Commerce B2B, Subscriptions, Helpdesk), live Semantic Layer revenue rollups, Connections `archway.event.v1` emission, Action Ledger warrant verification, and `/v1/mcp`.
- `apps/app` — Calm 4-Screen Agent-First Daily Driver UI (Next.js 16 + React 19 + `@archwayai/ui@0.12.0` + Console OIDC PKCE & `archway.console-frame.v1`): `/today`, `/pipeline`, `/records/[slug]/[id]`, `/directory/[slug]`, and `Cmd+K`. See [DESIGN.md](DESIGN.md).
- `apps/portals` — Cloudflare Workers-ready Astro 5 public buyer surfaces: Buyer Quote Room (`/q/[token]`), B2B Wholesale Application (`/apply/[token]`), and Public Meeting Scheduler (`/book/[token]`).

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm -r build
pnpm -r typecheck
pnpm run check
pnpm run test
```
