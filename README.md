# Archway CRM

Archway CRM is an Apache-2.0, **agent-driven, zero-data-entry B2B CRM** designed for the Archway Estate and standalone open-source self-hosting. It runs on **Rust + WebAssembly (`crm-kernel`)**, **TypeScript + Hono**, **Postgres 18 (`FORCE ROW LEVEL SECURITY`)**, **Temporal (MIT)**, **DuckDB**, **Archway Flows**, **Archway Connections**, **Archway Connect (MCP)**, and **Archway Action Ledger**.

## Architecture & Plan

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) — Architecture RFC, empirical Spike S1/S2 validation evidence, Postgres 18 hybrid custom-object engine, enterprise/SMB API primitives (External-ID Upsert, duplicate-safe Batch Upsert, Atomic Composite `@refId`, Stage-Gate Blueprints & Validation Rules, Merge Redirects, Auto Property History, Team/Territory Visibility, Versioned Quotes, Async Bulk Jobs), 3-lane/4-adapter email architecture, and Calm 4-Screen Agent-First Daily Driver UI plan.
- [SECURITY.md](SECURITY.md) & [CONTRIBUTING.md](CONTRIBUTING.md) — Security invariants, licensing policy (Apache-2.0, zero AGPL/GPL/EE), and contributor workflow.

## Workspace Layout (Phases 0 & 1)

- `crates/crm-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Filter AST -> parameterized Postgres SQL compiler with team/visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & relationship scorer, RFC 8785 canonical JSON digest, and raw-secret scanner.
- `packages/kernel-wasm` — Raw linear memory WebAssembly loader for Node and browser (`@archwayai/crm-kernel-wasm`).
- `packages/contracts` — Zod contracts (`archway.crm.config.v1`, queries, composite batches, quotes, routing, CDP cohort sync, events), deterministic NL-to-Filter-AST compiler, and RFC-4180 CSV parser.
- `packages/db` & `sql/` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`0001_init.sql`, `setup-app-role.sql`, `setup-backup-role.sql`) and typed repositories (CRUD, External-ID Upsert, Batch Upsert, Atomic Composite, Merge w/ Redirects, Property History, Versioned Quotes, Links, Bulk Jobs, `/today` Briefing, Pipeline Board, Universal 360 Context, Deterministic Lead Routing, CDP Cohort Sync).
- `packages/config` — `archway.crm.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner) and starter packs (`packs/`).
- `packages/mail` — Pluggable Lane 2 transactional email transport (`Resend` + `Amazon SES`), webhook signature verifiers (Svix + SNS), and cold-blast policy guardrails.
- `packages/flow-extension` — `crm.manifest.json` (`archway.flow-extension.v1`) and 3 verified starter Flow templates (`templates/*.flow.json`).
- `packages/mcp` — Agent-safe CRM MCP server (`/v1/mcp` + stdio) with Action Ledger v2 warrant gating.
- `packages/cli` — `archway-crm` CLI (`init`, `validate`, `diff`, `plan`, `apply`, `export`, `query`).
- `apps/api` — Hono HTTP control plane with Console OAuth 2.1 JWKS auth, standalone token mode, Stage-Gate enforcement, Connections `archway.event.v1` emission, Action Ledger warrant verification, deterministic routing, CDP cohort sync, and `/v1/mcp`.
- `apps/app` — Calm 4-Screen Agent-First Daily Driver UI (Next.js 16 + React 19 + `@archwayai/ui@0.12.0`): `/today` Action & Briefing Inbox (`<DecisionCard />`, `<ImpactPreview />`, `<DeclineReasonPicker />`, `<ExecutiveAwarenessList />`), `/pipeline` Focused Deal Board, `/records/[slug]/[id]` Universal 360 View, `/directory/[slug]` NL-to-Filter-AST table + Lists + CSV Dedupe Import, and `Cmd+K` Command Bar. See [DESIGN.md](DESIGN.md).

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm -r build
pnpm -r typecheck
pnpm run check
pnpm run test
```
