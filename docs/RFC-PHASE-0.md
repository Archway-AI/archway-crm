# Archway CRM (`Archway-AI/archway-crm`) — Architecture RFC and Phased Implementation Plan

> **Status:** Proposed RFC & Build Plan · **Date:** 2026-12-21 · **License Target:** Apache-2.0 (strictly permissive OSS dependency tree: MIT, Apache-2.0, BSD, ISC, PostgreSQL — zero AGPL/GPL/EE)  
> **Target Repository:** `Archway-AI/archway-crm` — standalone Apache-2.0 repository mountable inside `Archway-AI/archway-console` as `archway.console-app.v1`.  
> **Prior Exploration:** [crm-spike.md](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/crm-spike.md)

---

## 1. Executive Summary and Locked Design Decisions

Archway CRM is Archway's Apache-2.0, **agent-driven, zero-data-entry B2B CRM** built to compete with Salesforce, HubSpot, and Folk CRM while fitting natively into the Archway Estate. Rather than chasing heavy spreadsheet/click-ops UI clones, it combines clean-room data-model and relationship-intelligence inspiration from Twenty CRM (`twentyhq/twenty`, AGPL-3.0 — zero code copied) and Folk CRM with a **Calm 4-Screen Agent-First Daily Driver UI** backed by deterministic routing and Archway's proven estate primitives: [archway-flows](file:///Users/archwayai/Projects/archwayai/archway-flows/docs/RFC-PHASE-0.md), [archway-connections](file:///Users/archwayai/Projects/archwayai/archway-connections/README.md), [archway-console](file:///Users/archwayai/Projects/archwayai/archway-console/README.md), [mcp-server](file:///Users/archwayai/Projects/archwayai/mcp-server/README.md) (Archway Connect), [archway-action-ledger](file:///Users/archwayai/Projects/archwayai/archway-action-ledger/README.md), and [semantic-layer](file:///Users/archwayai/Projects/archwayai/monorepo/packages/semantic-layer/README.md).

> [!IMPORTANT]
> **Hard Estate Boundaries.** `archway-connections` (`@archwayai/connections-cdp`) owns high-volume behavioral event ingestion, anonymous-to-known shopper identity stitching, and `AudienceIR` segmentation. `archway-campaigns` (`JourneyEngine`) owns bulk marketing broadcasts, newsletters, quiet hours, and lifecycle drips. `archway-helpdesk` owns reactive support queues and SLAs. `archway-flows` owns durable automation graphs. **`archway-crm` owns none of those** — it owns the human-led B2B relationship and revenue system of record (Companies/Account Hierarchies, People, Buying Committees, Pipelines/Deals/Line Items, Folk-style Lists, Custom Objects, 1:1 Rep Mailbox/Calendar Sync, Relationship Intelligence, and Customer-Facing Deal Rooms/Quotes).

### Locked Baseline Choices

| Decision | Locked Choice | Rationale |
|---|---|---|
| **Beachhead Wedge** | General-purpose B2B / relationship CRM with first-party Estate packs (`b2b-core`, `b2b-wholesale-commerce`, `agency-partnerships`) | Usable standalone by any B2B/agency team (competing directly with HubSpot/Folk/Salesforce) while unlocking native Commerce, Subscriptions, and Helpdesk superpowers inside the Estate. |
| **Storage Engine & Multi-Tenancy** | Hybrid Typed-Core (`crm_companies`, `crm_people`, `crm_deals`) + `crm_custom_records` + Typed Side-Index (`crm_field_index`) + `crm_record_links` on **Postgres 18 / Neon** with fail-closed **`FORCE ROW LEVEL SECURITY`** (`app.org_id`) and native `uuidv7()` | Zero runtime DDL, O(1) `pg_catalog` footprint, Neon/PgBouncer transaction-pooler safe, uniform Estate `NOSUPERUSER NOBYPASSRLS` security model. Validated empirically in **Spike S1** (Section 2). |
| **Deterministic Kernel** | `crates/crm-kernel` in **Rust** (`rlib` + `wasm32 cdylib`, 342 KiB release binary) bridged via raw linear WebAssembly memory (`packages/kernel-wasm`) | Identical ABI and engineering pattern to `archway-flows/crates/flows-kernel`. Browser grid, Hono API, CLI, and Rust workers execute byte-identical Filter AST -> parameterized SQL compilation, formula evaluation, fuzzy dedupe, relationship scoring, and RFC 8785 digests. Validated empirically in **Spike S2** (Section 2). |
| **API Query & Write Primitives** | Metadata-driven **Typed REST + `crm-kernel` Filter AST** (`POST /v1/objects/:slug/query` with keyset pagination), **External-ID Upsert & Duplicate-Safe Batch Upsert**, **Atomic Composite Multi-Object Writes** (`POST /v1/composite` with `@refId` + rollback), **Stage-Gate Blueprints & Validation Rules**, **Merge Redirects**, **Auto Property History**, **Async Bulk Jobs**, and native MCP (`/v1/mcp`) | Captures every battle-tested primitive from Salesforce, HubSpot v3/v4, and Zoho v8 while avoiding dynamic GraphQL recompilation, HubSpot `DUPLICATE_ID` batch crashes, and Salesforce's mandatory Pricebook2 / 20-field history limits. |
| **Frontend & UX Paradigm** | **Calm 4-Screen Agent-First Daily Driver** (`apps/app`: Next.js 16 + React 19 + `@archwayai/ui`, Console-mountable on Vercel + Neon) **+** **Lean Astro Portals** (`apps/portals` on Cloudflare Workers: lead capture forms, Shared Deal Rooms, interactive quotes, docs). Heavy data entry, schema admin, and routing live in **Agents (MCP/Slack/Hermes), deterministic Flows, Action Ledger Decision Cards, and GitOps** — not an Airtable/Excel inline-edit clone. | Slashes ~220 hrs of UI build/maintenance bloat while sharpening product differentiation. Preserves Console mounting parity and uses Astro where sub-50ms edge TTFB wins. |
| **Packaging Model** | **Standalone Apache-2.0 core** (`docker compose up` in `< 5 min`) with optional first-class Estate adapters (Console, Connections, Flows, Connect, Action Ledger, Commerce, Subscriptions, Helpdesk) | Maximizes OSS adoption and local testing while integrating seamlessly in Archway Cloud. |
| **Durable Background Execution** | **Temporal (MIT)** + Rust `crates/crm-sync-worker` (`temporalio-sdk`, `rmcp`, `async-imap`, `lettre`) running on **DigitalOcean** (or self-host Linux systemd) | Survives worker restarts, provider 429s, OAuth token rotations, and multi-week reply-aware sales cadences on dedicated task queues (`crm-sync`, `crm-enrichment`, `crm-cadence`, `crm-import`, `crm-snapshots`). |
| **Email Architecture (3 Lanes, 4 Adapters)** | **Lane 1 (1:1 rep outreach & sync):** Google Workspace (Gmail/Calendar), Microsoft 365 (Graph), IMAP/SMTP, Cloudflare Email Routing BCC dropbox.<br>**Lane 2 (Transactional, Portals, Quotes & Team Aliases):** Pluggable **Resend** (default) & **Amazon SES** (BYO-AWS/scale).<br>**Lane 3 (Bulk marketing):** Delegated to `archway-campaigns`. | Preserves rep deliverability and reply-triggered cadence stops on personal mail, gives clean DKIM/SPF transactional delivery for portals/quotes/alerts, and enforces Resend/SES anti-cold-blast guardrails. |
| **Historical Analytics & Bulk Imports** | **DuckDB** over tenant-partitioned **Parquet snapshots on Cloudflare R2** + additive `createCrmCatalog()` on **`@archway-ai/semantic-layer/v3`** | Delivers sub-second point-in-time pipeline waterfalls ("Q4 pipeline on Oct 1 vs Nov 15"), cohort velocity, and 100k-row CSV migration imports without overloading Postgres OLTP. |
| **AI Governance** | **Archway Action Ledger** (`war_v1` single-use warrants, Cockpit & Slack Model D Decision Cards, PII-free hash-chained receipts) | Agents read freely and propose drafts/notes; external sends, quotes/discounts above threshold, `closed_won` transitions, and bulk merges/deletes fail closed without a verified human warrant. |

---

## 2. Pre-Build Empirical Validation Evidence (Spikes S1 & S2)

Before locking this RFC, **Spike S1** (Postgres 18.7 `FORCE RLS` + hybrid custom-object scale benchmark) and **Spike S2** (Rust `crm-kernel` + `wasm32` parity, fuzz, and live Postgres execution) were built and executed end-to-end on real Postgres 18.7 and Rust 1.100.1 / Node 24 runtimes.

### 2.1 Spike S1: Postgres 18.7 `FORCE RLS` + 100k Custom Records / 1M Field-Index Rows

- **Environment:** PostgreSQL `18.7 (Debian 18.7-1.pgdg13+5)` (`shared_buffers=256MB`, `work_mem=16MB`, `effective_cache_size=512MB`), connected strictly as least-privilege role `crm_app` (`NOSUPERUSER NOBYPASSRLS`) with per-transaction `SELECT set_config('app.org_id', $1, true)`.
- **Dataset Seeded:** **100 tenants** (`org_000` whale with **25,000** custom records; `org_001`–`org_099` with **75,000** custom records = **100,000** `crm_custom_records`), **25 custom fields** per object (10 indexed mixed-type -> **1,000,000 rows in `crm_field_index`**, 15 unindexed in `values_json`, **100,000 rows in `crm_field_unique`**), **10,000** `crm_companies`, **25,000** `crm_people`, **15,000** `crm_deals`, and **30,000** `crm_record_links` (total DB size: `543 MB`; `crm_custom_records`: `139 MB`; `crm_field_index`: `338 MB`).
- **System Catalog Footprint:** **10 tables, 114 columns TOTAL** (strict `O(1)` constant regardless of tenant count or custom object count — compared to ~2,500+ tables and ~50,000+ `pg_attribute` rows for 100 tenants under schema-per-workspace DDL).
- **Runnable Artifacts:** [0001_init.sql](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s1-postgres/0001_init.sql), [setup-app-role.sql](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s1-postgres/setup-app-role.sql), [seed.sql](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s1-postgres/seed.sql), [benchmark.mjs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s1-postgres/benchmark.mjs).

#### Measured Latencies (60 timed iterations per read query after 10 warmups; 40 timed write transactions)

| Benchmark Workload | Tenant Size | Rows | Run 1 p50 / p95 (ms) | Run 2 Warm p50 / p95 (ms) | Go/No-Go Target | Result |
|---|---|---:|---:|---:|---:|---|
| **Q1:** Indexed numeric range (`acv >= 150k`) + sort DESC + `LIMIT 50` | Whale (25k) | 50 | 0.88 / **1.64** | 0.68 / **1.00** | `< 40 ms` | **PASS** |
| **Q2:** 3-way multi-field indexed filter (`text` + `ts` + `bool`) + different numeric sort | Whale (25k) | 50 | 25.39 / **38.92** | 20.40 / **23.09** | `< 40 ms` | **PASS** |
| **Q3:** Same 3-way multi-field indexed filter + different numeric sort | Normal (758) | 50 | 15.60 / **18.04** | 13.30 / **13.98** | `< 40 ms` | **PASS** |
| **Q4:** Hybrid indexed filter + unindexed JSONB GIN `@>` filter | Whale (25k) | 0* | 7.26 / **8.28** | 7.39 / **8.65** | `< 40 ms` | **PASS*** |
| **Q5:** Deals Kanban + Company + Buying Committee Champion (`crm_record_links`) | Whale (3.7k deals) | 50 | 0.84 / **1.13** | 0.86 / **1.35** | `< 40 ms` | **PASS** |
| **Q7:** Deep keyset cursor pagination at Page 100 (past row 5,000) | Whale (25k) | 50 | 0.81 / **0.97** | 0.82 / **0.96** | `< 40 ms` | **PASS** |
| **Q6 (Write):** Full TX insert: custom record + 10 indexed fields (`UNNEST`) + unique + audit | Whale (25k) | 1+12 | 1.79 / **4.35** | 0.86 / **1.12** | `< 15 ms` | **PASS** |

*\*Q4 in the standalone S1 script used a disjoint seed combination (`region='NA'` with `tier='enterprise'`); the live hybrid indexed + JSONB GIN match returning 25 real rows on the same whale dataset was verified end-to-end in Spike S2 (`35.71 ms` single cold-plan run with 4 predicates + sort).*

#### Security & Isolation Checks (5/5 PASS)

| Check | Result | Observed Evidence |
|---|---|---|
| Unset `app.org_id` fails closed | **PASS** | `0` rows returned across `crm_custom_records`, `crm_field_index`, `crm_deals` |
| Cross-tenant SELECT / UPDATE / DELETE blocked | **PASS** | `org_001` targeting `org_000` record ID: `selected=0, updated=0, deleted=0` |
| Cross-tenant INSERT spoof blocked (`WITH CHECK`) | **PASS** | Rejected with Postgres error `42501` (insufficient_privilege / RLS policy violation) |
| Immutable `crm_audit_events` blocks tamper | **PASS** | Both `UPDATE` and `DELETE` refused by least-privilege grants + `BEFORE UPDATE OR DELETE` trigger |
| Per-org custom field uniqueness (`crm_field_unique`) | **PASS** | Duplicate `wc-000001` inside `org_000` rejected (`23505`); identical code in `org_001` succeeded |

> [!TIP]
> **Actionable Planner Finding from Spike S1 `EXPLAIN (ANALYZE, BUFFERS)`:** On Q2 (3 correlated `EXISTS` probes on `crm_field_index`), Postgres estimated `rows=1` and touched `34,369` shared buffer hits because the primary key `(org_id, object_id, field_id, record_id)` required heap lookups to read `val_*` columns. In production `sql/0001_init.sql` (Section 4.1), we bake in two targeted fixes from day 1:
> 1. **Covering point-lookup index:** `CREATE INDEX crm_fi_point_cover_idx ON public.crm_field_index (org_id, object_id, field_id, record_id) INCLUDE (val_text, val_num, val_ts, val_bool, val_uuid)` so every `EXISTS` probe becomes a zero-heap **Index-Only Scan**.
> 2. **Multivariate extended statistics:** `CREATE STATISTICS crm_fi_org_obj_field_stats (dependencies, ndistinct) ON org_id, object_id, field_id FROM public.crm_field_index` (run separately from `VACUUM` outside transactions!) to eliminate planner cardinality underestimates on multi-field custom views.

### 2.2 Spike S2: Rust `crm-kernel` + `wasm32` Parity, Fuzz & Live Postgres Execution

- **Build Artifacts:** `crates/crm-kernel` compiled with `rustc 1.100.1` (`opt-level = "z"`, `lto = true`, `strip = true`) to **`341.7 KiB` (`349,913` bytes)** `crm_kernel.wasm` using zero `wasm-bindgen` glue (raw linear memory ABI identical to `flows-kernel`).
- **Runnable Artifacts:** [src/lib.rs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/src/lib.rs), [src/query.rs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/src/query.rs), [src/formula.rs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/src/formula.rs), [src/dedupe.rs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/src/dedupe.rs), [src/canonical.rs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/src/canonical.rs), [verify-parity.mjs](file:///Users/archwayai/.gemini/antigravity-cli/brain/8ec79212-0772-4ea7-b65b-0848a53209a9/scratch/crm-spikes/s2-crm-kernel/verify-parity.mjs).
- **Verified Results:**
  - **Native Rust Tests:** `5 passed; 0 failed` in `0.07s`.
  - **Node 24 WASM Parity:** Byte-identical results across Rust native and Node WASM on formula evaluation (`round(4800000 * 7500 / 10000) == 3600000`), Gmail dot/plus canonical dedupe (`Jane.Doe+conf@gmail.com` == `janedoe@googlemail.com` -> `10000 bps exact`), free-webmail non-merge guard, relationship scoring (`69 / warm`), and RFC 8785 SHA-256 config digest (`sha256:6d5142384e07398331fb8a43cb2a6c47ab05c62a6403af698b8b8e5325ea3f8e`).
  - **Adversarial Fuzz Suite (10/10 Blocked Fail-Closed):** SQLi in field identifier, `__proto__`, `constructor`, SQLi in table name, `gte` on `boolean`, sort on unindexed JSONB field, `limit: 100000` DoS, SQLi cursor UUID, AST depth `12 > 10` DoS, AST node count `70 > 64` DoS.
  - **Live End-to-End Execution (WASM → Postgres 18 `crm_app`):** Compiled a 4-predicate hybrid query (3 indexed custom fields + 1 JSONB `@>` predicate + numeric sort DESC + `LIMIT 25`) in `crm_kernel.wasm` and executed it live against the 100k-record whale dataset → returned **25 verified descending rows** (`249978` down to `248774`); executing a literal SQLi value (`enterprise' OR '1'='1`) safely bound as `$4::text` and returned **0 rows**.

---

## 3. System Architecture and Repository Layout

### 3.1 Component & Dataflow Architecture

```mermaid
flowchart LR
  subgraph Surfaces["User and External Surfaces"]
    APP["Calm 4-Screen CRM App (/today, /pipeline, /records, /directory on Vercel)"]
    PORTAL["Astro Portals (Lead Forms, Deal Rooms, Quotes on CF Workers)"]
    AGENTS["Agents and Chat (Hermes, Claude, Codex, Slack Model D via MCP)"]
    CLI["archway-crm CLI / GitOps (archway.crm.config.v1)"]
  end

  subgraph ControlPlane["CRM Control Plane (Node 24 + Hono + Postgres 18 / Neon)"]
    API["CRM API (Objects, Metadata, Views, Search, /v1/config, /v1/mcp)"]
    WASM["crm-kernel WASM (Validator, Filter AST -> SQL, Formulas, Dedupe)"]
    PG[("Postgres 18 / Neon (FORCE RLS, uuidv7, pgvector, pg_trgm)")]
  end

  subgraph Execution["Durable Workers and Analytics (DigitalOcean + Temporal MIT)"]
    TEMP["Temporal Server (crm-sync, crm-cadence, crm-enrichment, crm-snapshots)"]
    SYNC["crm-sync-worker (Rust: Gmail, M365, IMAP/SMTP, CalDAV, Graph, Parquet)"]
    DUCK["crm-analytics (Rust/DuckDB over R2 Parquet + Semantic Layer v3)"]
  end

  subgraph EdgeAndMail["Edge Ingress, Storage and Transactional Mail"]
    CFM["Cloudflare Email Routing (BCC Dropbox + Reply-To Inbound)"]
    R2[("Cloudflare R2 (Attachments, Quotes PDF, Parquet Snapshots)")]
    TXMAIL["Transactional Mail (Resend default / Amazon SES BYO-AWS)"]
  end

  subgraph Estate["Archway Estate Services (Optional Plug-Ins)"]
    CONSOLE["Archway Console (OAuth 2.1 JWKS + Multi-Store Switcher)"]
    CONN["Archway Connections + CDP (archway.event.v1 + Cohort Sync)"]
    FLOWS["Archway Flows (crm.manifest.json Automations + Agent Nodes)"]
    MCP["Archway Connect (OAuth Token Vault + MCP Federation)"]
    LEDGER["Archway Action Ledger (Warrants, Cockpit/Slack Approvals, Receipts)"]
    SIBLINGS["Commerce, Subscriptions, Helpdesk, Campaigns, Semantic Layer"]
  end

  APP --> API
  APP -.-> WASM
  PORTAL --> API
  AGENTS --> MCP
  CLI --> API
  CFM --> API
  API --> WASM
  API --> PG
  API --> TXMAIL
  API --> R2
  API -->|"Start / Signal"| TEMP
  API -->|"Historical Pipeline Queries"| DUCK
  TEMP --> SYNC
  SYNC --> PG
  SYNC --> R2
  SYNC -->|"Vaulted OAuth / Tools"| MCP
  DUCK --> R2
  CONSOLE -.->|"archway.console-app.v1"| API
  API <-->|"archway.event.v1 + Consent"| CONN
  CONN <-->|"Triggers / Actions"| FLOWS
  FLOWS <-->|"crm.manifest.json / MCP"| API
  API -->|"High-Risk Agent / Quote / Send Gates"| LEDGER
  SYNC -->|"Governed Cadence Sends"| LEDGER
  API <-->|"Live 360 Context + Semantic v3"| SIBLINGS
```

### 3.2 Target Repository Layout (`Archway-AI/archway-crm`)

```text
archway-crm/
├── crates/
│   ├── crm-kernel/            # Zero-I/O Rust core (rlib + wasm32 cdylib):
│   │                          # metadata validator, Filter AST -> parameterized SQL compiler,
│   │                          # formula evaluator, dedupe & relationship scorer, RFC 8785 digest
│   ├── crm-sync-worker/       # Tokio + temporalio-sdk + rmcp: Gmail/M365/IMAP/SMTP/CalDAV sync,
│   │                          # reply-aware cadences, enrichment pipelines, R2 Parquet exporter
│   └── crm-analytics/         # DuckDB analytical query service over R2 Parquet + bulk CSV loader
├── packages/
│   ├── kernel-wasm/           # Raw linear memory WASM loader for Node and browser
│   ├── contracts/             # Zod 4 + JSON Schema 2020-12 (crm-config.v1, query AST, events)
│   ├── db/                    # Postgres 18 SQL runner + typed pg repositories (FORCE RLS)
│   ├── config/                # archway.crm.config.v1 diff/plan/apply + $secretRef + secret scanner
│   ├── mail/                  # Pluggable transactional transport (Resend + Amazon SES + webhook verify)
│   ├── flow-extension/        # crm.manifest.json (archway.flow-extension.v1) + starter Flow templates
│   ├── mcp/                   # Agent-safe CRM MCP server (/v1/mcp & stdio) + Action Ledger wrapper
│   ├── semantic-crm/          # createCrmCatalog() extension for @archway-ai/semantic-layer/v3
│   └── cli/                   # archway-crm CLI (init, validate, diff, plan, apply, import, sync, mcp)
├── apps/
│   ├── api/                   # Hono HTTP control plane (Records, Metadata, Views, Portals API, /v1/mcp)
│   ├── app/                   # Next.js 16 + React 19 + @archwayai/ui Calm 4-Screen UI (standalone & Console)
│   └── portals/               # Astro SSR on Cloudflare Workers (Forms, Deal Rooms, Quotes, Docs)
├── schemas/                   # Published JSON Schemas (crm-config.v1.json, crm-query.v1.json)
├── packs/                     # Starter config packs (b2b-core, b2b-wholesale-commerce, agency-partnerships)
├── sql/                       # 0001_init.sql..000N, setup-app-role.sql, setup-backup-role.sql
├── agent-pack/                # Verifiable archway.agent_pack.v1 + permissions.json
├── deploy/single-host/        # Turnkey Linux systemd + Postgres 18 + Temporal + DuckDB deploy kit
├── console-app.manifest.json  # archway.console-app.v1
├── compose.quickstart.yml     # < 5 min turnkey OSS Docker Compose quickstart
└── deny.toml                  # cargo-deny license/advisory gate (permissive OSS only)
```

---

## 4. Core Contracts and Data Model

### 4.1 Postgres 18 Control & Data Plane Schema (`FORCE ROW LEVEL SECURITY`)

Every tenant table enforces:
- `org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')`
- Primary keys via Postgres 18 native **`uuid PRIMARY KEY DEFAULT uuidv7()`** (time-ordered B-tree locality)
- Composite tenant-scoped foreign keys (`FOREIGN KEY (org_id, ...)`) preventing cross-tenant reference injection
- Fail-closed **`ENABLE ROW LEVEL SECURITY`** + **`FORCE ROW LEVEL SECURITY`** with exact policy:
  `USING (org_id = NULLIF(btrim(current_setting('app.org_id', true)), '')) WITH CHECK (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''))`
- Runtime access strictly via `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE` role `crm_app` provisioned by `sql/setup-app-role.sql` (mirroring [archway-flows/sql/setup-app-role.sql](file:///Users/archwayai/Projects/archwayai/archway-flows/sql/setup-app-role.sql)).

| Table | Purpose & Key Columns | Mutability / Special Constraints |
|---|---|---|
| `crm_object_definitions` | Standard (`company`, `person`, `deal`) and user custom object catalog (`slug`, `kind`, `storage_table`, `version`) | Mutable metadata; version-bumped on config apply |
| `crm_field_definitions` | Typed field catalog (`slug`, `field_type`, `is_required`, `is_unique`, `is_indexed`, `pii_class`, `formula_expr`, `magic_config_json`) | Max 50 indexed custom fields per object; unlimited unindexed JSONB |
| `crm_relation_definitions` | Typed N:M / 1:N / N:1 relation blueprints (`slug`, `source_object_id`, `target_object_id`, `cardinality`, `role_enum_json`) | Drives `crm_record_links` validation |
| `crm_pipelines` & `crm_pipeline_stages` | Multi-pipeline stages (`position`, `probability_bps`, `stage_category = open\|won\|lost`, `rotting_days`, `stage_gate_json`) | Enforces Zoho-style Blueprint transition gates (`required_fields`, `crm-kernel` formula predicates, optional Action Ledger approval); referenced by Flows pickers |
| `crm_views` | Saved Table / Kanban / Calendar views (`object_id`, `list_id`, `view_type`, `filter_ast_json`, `sort_json`, `group_by_field`, `visibility`) | `filter_ast_json` validated by `crm-kernel` before save |
| `crm_teams` & `crm_team_members` | Sub-org sales teams & rule-based territories (`slug`, `name`, `territory_filter_ast_json`, `member_user_ids`) | Powers lightweight team/owner record visibility (`visibility_scope = org\|team\|owner_only`) enforced in `crm-kernel` SQL compiler without Salesforce sharing-table recalc overhead |
| `crm_companies` | First-class B2B accounts (`name`, `domain_norm`, `parent_company_id`, `arr_cents`, `currency`, `owner_id`, `team_id`, `visibility_scope`, `commerce_company_id`, `cdp_account_id`, `custom_fields`) | Partial unique index `(org_id, domain_norm)` where active |
| `crm_people` | First-class B2B contacts (`first_name`, `last_name`, `primary_email_norm`, `emails_json`, `phones_json`, `linkedin_url_norm`, `company_id`, `owner_id`, `team_id`, `visibility_scope`, `relationship_score`, `cdp_profile_id`, `consent_state`, `custom_fields`) | Partial unique index `(org_id, primary_email_norm)` where active |
| `crm_deals` & `crm_deal_line_items` | Revenue opportunities (`pipeline_id`, `stage_id`, `status`, `amount_cents`, `currency`, `probability_bps`, `close_date`, `stage_entered_at`, `owner_id`, `team_id`, `visibility_scope`, `store_id`) + SKU/Subscription forecast line items | Integer minor units (`amount_cents`) + ISO-4217 currency; zero floats |
| `crm_quotes` & `crm_quote_line_items` | Versioned customer-facing proposals separate from `crm_deals` (`deal_id`, `version_num`, `status = draft\|pending_approval\|sent\|accepted\|expired\|superseded`, `price_list_ref`, `total_cents`, `currency`, `expires_at`, `signed_at`, `pdf_r2_key`, `synced_to_deal`) | Supports multiple quotes per Deal (Salesforce `Quote` model) with optional Archway Commerce Price Lists or fast HubSpot-style ad-hoc line items |
| `crm_lists` & `crm_list_entries` | Folk-style curated collections with list-scoped attributes (`entry_values_json`) separate from global record fields | Syncable to `connections-cdp` static lists & `campaigns` |
| `crm_custom_records` | Generic storage for all custom object instances (`object_id`, `display_name`, `owner_id`, `team_id`, `visibility_scope`, `values_json`, `search_tsv`) | GIN index (`jsonb_path_ops`) on `values_json` |
| `crm_field_index` | Synchronous typed side-index (`val_text`, `val_num`, `val_ts`, `val_bool`, `val_uuid`) maintained via single-statement `UNNEST` upsert | Partial typed B-trees + covering `(org_id, object_id, field_id, record_id) INCLUDE (val_*)` + extended `CREATE STATISTICS` |
| `crm_field_unique` | Companion per-org uniqueness table for custom fields with `is_unique = true` (`PRIMARY KEY (org_id, object_id, field_id, norm_value)`) | Zero DDL uniqueness enforcement; powers External-ID Upserts & duplicate-safe Batch Upserts |
| `crm_record_links` | Polymorphic typed N:M graph edges (`relation_slug`, `source_object_slug`, `source_record_id`, `target_object_slug`, `target_record_id`, `role`) | HubSpot v4-grade labeled associations; powers Buying Committees, multi-company history, multi-target notes |
| `crm_record_redirects` | Merge tombstones (`org_id`, `object_slug`, `merged_from_id PRIMARY KEY`, `merged_into_id`, `merged_at`, `merged_by`) | Eliminates post-merge `404`s for external IDs held by Commerce, Helpdesk, Flows, and integrators |
| `crm_activities` & `crm_tasks` | Unified timeline (`kind`, `occurred_at`, `visibility_level`, `body_ref`, `embedding vector(1536)`, `ledger_receipt_id`) + rep tasks (`due_at`, `cadence_run_id`) | Full-text + `pgvector` semantic recall; respects `visibility_level` |
| `crm_mailboxes` & `crm_email_threads` | Connected mailboxes (`provider = gmail\|m365\|imap_smtp\|bcc`, `connect_binding_ref`, `privacy_tier`, `cursor_json`, `daily_send_cap`, `status`) + synced thread headers | Never stores plaintext OAuth secrets (`$secretRef` only); `metadata_only` stores zero body bytes |
| `crm_bulk_jobs` | Async Bulk Ingest & Bulk Export job registry (`kind = ingest\|export`, `object_slug`, `status`, `input_r2_key`, `result_r2_key`, `error_csv_r2_key`, `processed_rows`, `failed_rows`, `temporal_workflow_id`) | Salesforce Bulk 2.0 / HubSpot Imports equivalent powered by Temporal + DuckDB + R2 |
| `crm_audit_events` & `crm_config_revisions` | Append-only per-property history & diff log (`field_changes_json`, `source_kind = ui\|api\|agent\|flow\|sync\|bulk`, `source_ref`, `ledger_receipt_id` — streamed nightly to R2 Parquet) + config-as-code revision history | **Immutable:** `BEFORE UPDATE OR DELETE OR TRUNCATE` triggers + `SELECT, INSERT` grants only; provides HubSpot-grade auto property history on every field (no Salesforce 20-field cap) |

### 4.2 Config-as-Code Standard (`archway.crm.config.v1`)

Matches the Archway Estate Config-as-Code standard (`archway.flows.config.v1` / `archway.connections.config.v1`):
- **Top-level envelope:** `{ schema: "archway.crm.config.v1", schema_version: "1", resources: { objects, relations, validation_rules, pipelines, stage_gates, views, lists, teams, territories, magic_fields, mail_transports, roles }, content_sha256 }`.
- **Portable slug addressing:** Zero database UUIDs, zero raw credentials (only `{ "$secretRef": "connect:<profile>/<binding>" }` or `"env:..."`; raw-secret regex scanner fails closed).
- **Safe apply:** Computes deterministic `revision` (`cfg_<sha256[0..16]>`) and `plan_hash`, defaults to `dry_run: true` and `prune: false`, and enforces `expected_revision` compare-and-swap (`409 Conflict` on drift).
- **Starter Packs (`packs/`):**
  - `b2b-core.crm.json` — Companies, People, Deals, Buying Committee relations, Sales Pipeline, saved Table/Kanban views.
  - `b2b-wholesale-commerce.crm.json` — Adds `wholesale_account` custom object, Net-Terms / Tax-Exempt / Min-Order-Qty fields, Wholesale Onboarding pipeline, and paired Flows templates for Commerce & Subscriptions.
  - `agency-partnerships.crm.json` — Adds `retainer` and `partner_campaign` custom objects, Creator/Client lists, and Folk-style warm-intro views.

### 4.3 Three-Lane, Four-Adapter Email & Calendar Architecture

```mermaid
flowchart TD
  REQ["Outbound or Inbound Email Need"]
  REQ -->|"1:1 Rep Outreach and Sequences"| L1["Lane 1: Connected Work Mailbox"]
  REQ -->|"Quotes, Deal Rooms, Bookings, Alerts, Team Aliases"| L2["Lane 2: Pluggable Transactional API"]
  REQ -->|"Bulk Marketing, Newsletters, Lifecycle Drips"| L3["Lane 3: Archway Campaigns (JourneyEngine)"]

  L1 --> G["Google Workspace (Gmail API + Calendar + Pub/Sub -> Temporal Signal)"]
  L1 --> M["Microsoft 365 (Graph Delta + Subscriptions -> Temporal Signal)"]
  L1 --> I["IMAP + SMTP (Rust async-imap + lettre: Fastmail, Zoho, Custom)"]
  L1 --> B["Cloudflare Email Routing BCC Dropbox (Zero-OAuth Fallback)"]

  L2 --> RS["Resend Adapter (Default Cloud / Fast DX + Svix Webhooks)"]
  L2 --> SES["Amazon SES Adapter (BYO-AWS / $0.10 per 1k / Custom IPs)"]
  L2 -.->|"Reply-To: reply+signed_id@inbound"| CFM2["Cloudflare Inbound Worker -> CRM Timeline + Forward to Rep"]
```

- **Google Workspace Compliance Path (Zero Delay to Dogfood, Clean Path to Cloud):**
  - **Phase 1–2 Internal Dogfood & Enterprise BYO-OAuth:** Google Cloud OAuth app set to **Internal** inside Archway's Workspace (and customer BYO-Internal-App config for self-hosters) requires **zero CASA audit** and unlocks full sync immediately.
  - **Phase 2 Public Cloud Launch:** One shared production OAuth Client ID submitted for **CASA Tier 2 (AL1)** validation (~$500–$1,000/yr via ADA-authorized lab); scope requests dynamically match user-selected privacy tier (`gmail.metadata` for `metadata_only`, `gmail.readonly` for `full_content`, `gmail.send` opt-in).
- **Microsoft 365:** Multi-tenant Entra ID app with Microsoft Verified Publisher status (no paid CASA lab); Temporal auto-renews Graph subscriptions every 48 hours.
- **Resend + Amazon SES Guardrails:** Both implement `TransactionalMailTransport` (`send`, `verifyWebhook`, `verifyDomain`). Enforce policy blocks preventing cold-prospecting sequence blasts over Resend (ToS compliance) or unverified SES domains, plus automatic bounce/complaint suppression hooked into `archway-connections` consent state.
- **Privacy & Spam Hygiene Defaults:** Mailboxes default to **matched-domain sync** (only ingest threads involving known CRM People/Company domains) + configurable org domain blocklist + `metadata_only` privacy option (zero body persistence).

### 4.4 Estate Integration Contracts (`console-app.manifest.json`, `crm.manifest.json`, `agent-pack/`)

1. **`console-app.manifest.json` (`archway.console-app.v1`):** `appSlug: "crm"`, `category: "revenue"`, `tier: 1`, `launcherOrder: 55`, `storeScope: "optional"`, `auth.mode: "oidc_jwt_v1"`, `pairedApps: ["connections", "flows", "commerce", "subscriptions", "helpdesk", "campaigns", "connect"]`.
2. **`crm.manifest.json` (`archway.flow-extension.v1`):** Registered in `archway-flows/packages/extensions`:
   - **Triggers (`archway.event.v1`):** `crm.deal_created`, `crm.deal_stage_changed`, `crm.deal_won`, `crm.deal_lost`, `crm.deal_rotting`, `crm.person_created`, `crm.company_created`, `crm.email_replied`, `crm.meeting_scheduled`, `crm.form_submitted`, `crm.quote_signed`.
   - **Queries (`sideEffects: "none"`):** `crm.get_deal`, `crm.get_company`, `crm.get_person`, `crm.search_records`, `crm.list_company_deals`, `crm.get_relationship_path`.
   - **Actions:** `crm.upsert_person` (`idempotent`, `low`), `crm.upsert_company` (`idempotent`, `low`), `crm.create_deal` (`non_idempotent`, `standard`), `crm.move_deal_stage` (`idempotent`, `standard`), `crm.create_task` (`non_idempotent`, `low`), `crm.log_note` (`non_idempotent`, `low`), `crm.enroll_cadence` (`non_idempotent`, `high`), `crm.send_email` (`non_idempotent`, `high`), `crm.issue_quote` (`non_idempotent`, `high`).
   - **Pickers:** `crm.pipelines`, `crm.stages`, `crm.owners`, `crm.lists`, `crm.object_definitions`.
3. **`agent-pack/permissions.json` (`archway.permissions.v1`):** `default_policy: "deny"`; read tools and internal note/task creation allowed; `crm_send_email`, `crm_issue_quote`, `crm_move_deal_closed_won`, `crm_bulk_mutate`, `crm_merge_records`, and `crm_config_apply` require verified Action Ledger warrants / `plan_hash` confirmation (`forbidden_patterns: ["*", "raw_secrets", "self_approval", "raw_sql"]`).
4. **Semantic Layer v3 (`@archway-ai/semantic-layer/v3`):** Additive `createCrmCatalog()` defining `crm.pipeline.open_value`, `crm.pipeline.weighted_value`, `crm.pipeline.coverage_ratio`, `crm.deals.win_rate`, `crm.deals.avg_cycle_days`, `crm.deals.velocity`, `crm.deals.slippage_rate`, and `crm.accounts.net_revenue_retention` — backed by DuckDB querying R2 Parquet snapshots with strict currency isolation and honest `unavailable` vs confirmed `$0` trust states.

### 4.5 Metadata-Driven REST API Surface (`apps/api`) — Enterprise & SMB Primitives

Designed by synthesizing the strongest patterns from **Salesforce** (External IDs, Composite, Bulk 2.0, Validation Rules, Quotes), **HubSpot v3/v4** (Labeled Associations, Auto Property History, Batch Upsert), and **Zoho CRM v8** (Blueprints, Territories, Transactional Composite) while discarding their legacy friction:

- **Metadata & Config:** `GET/PUT /v1/config` (`diff`, `plan`, `apply`), `GET/POST/PATCH /v1/metadata/objects`, `/fields`, `/relations`, `/validation-rules`, `/pipelines`, `/views`, `/teams`
- **Records, External-ID Upsert & Duplicate-Safe Batch:**
  - `POST /v1/objects/:slug/query` (compiled strictly by `crm-kernel` WASM, enforces `team_id` / `visibility_scope`, keyset cursor pagination)
  - `GET/POST/PATCH/DELETE /v1/objects/:slug/records/:id` (transparently resolves `crm_record_redirects` tombstones with `X-Merged-Into` header)
  - `PUT /v1/objects/:slug/upsert/:uniqueField/:value` (idempotent External-ID upsert using `crm_field_unique` or `domain_norm`/`primary_email_norm` — zero search-then-create race conditions)
  - `POST /v1/objects/:slug/batch/upsert` (up to 100 records/call; deterministically coalesces intra-batch duplicate keys inside one transaction, avoiding HubSpot's `DUPLICATE_ID` 400 crash)
- **Atomic Composite Multi-Object Writes (`POST /v1/composite`):**
  - Accepts up to **25 dependent operations** with `@refId` variable substitution (e.g., create Company `@co` → upsert Person `@p` linked to `@co` → create Deal `@d` → create labeled link `@p -> @d` as `champion`) inside **one Postgres transaction** (`rollback_on_fail: true` default). High-leverage primitive for MCP AI agents and ERP/Commerce syncs.
- **Labeled Associations, Merge & Auto Property History:**
  - `POST/DELETE /v1/records/links` & `POST /v1/records/links/batch` (HubSpot v4-style labeled N:M associations)
  - `POST /v1/objects/:slug/merge` (merges loser into winner, re-points `crm_record_links` & `crm_activities`, writes `crm_record_redirects` tombstone, emits `crm.record_merged`)
  - `GET /v1/objects/:slug/records/:id/history?field=...` (unlimited per-property value history with `source_kind` and `ledger_receipt_id`)
- **Stage-Gate Blueprints & Validation Rules:** Every write (`POST`/`PATCH`/`upsert`/`composite`/MCP) evaluates object `validation_rules[]` and stage transition `stage_gate_json` inside `crm-kernel` (required fields + formula predicates + required link roles), returning structured `422` field-level violations before touching Postgres.
- **Versioned Quotes & Optional Price Lists:** `GET/POST/PATCH /v1/deals/:id/quotes`, `POST /v1/quotes/:id/sync-to-deal`, `POST /v1/quotes/:id/issue` (Action Ledger gated, renders PDF to R2, sends via Resend/SES or publishes to Astro Deal Room). Supports optional `price_list_ref` (Archway Commerce) or ad-hoc SMB pricing.
- **Async Bulk Jobs API (`POST /v1/bulk/jobs`):** 3-step Salesforce Bulk 2.0 pattern for `> 1,000` records — create job → upload CSV/NDJSON via presigned R2 URL → Temporal + DuckDB validates/dedupes/upserts in batches and writes a downloadable per-row `error.csv` to R2.
- **Lists, Timeline & Mail:** `/v1/lists/:slug/entries`, `/v1/activities`, `/v1/tasks`, `/v1/mailboxes`, `POST /v1/emails/send` (Lane 1 or Lane 2 + Action Ledger when agent-initiated)
- **Portals & Ingress:** `POST /v1/portals/forms/:slug/submit` (Turnstile verified), `GET /v1/portals/deal-rooms/:signedToken`, `POST /v1/webhooks/email-inbound` (Cloudflare HMAC), `POST /v1/webhooks/resend` (Svix), `POST /v1/webhooks/ses` (SNS signature), `POST /v1/webhooks/connections-consent` (HMAC `t=,v1=`)
- **Analytics & MCP:** `POST /v1/analytics/pipeline-waterfall` (DuckDB), `POST /v1/mcp` (JSON-RPC 2.0 MCP endpoint), `GET /healthz`, `GET /readyz`

> [!NOTE]
> **Incumbent API Cruft Explicitly Avoided:** No mandatory `Pricebook2`/`PricebookEntry` ceremony for simple SMB quotes (Salesforce); no 20-field history tracking cap or XML Metadata API (Salesforce); no intra-batch `DUPLICATE_ID` 400 failures or fragmented v3/v4 association splits (HubSpot); no layout-shifting required fields or raw string COQL SQL parsing (Zoho).

### 4.6 Calm 4-Screen Daily Driver UI & Agent-Driven Routing

Rather than rebuilding a spreadsheet or click-ops admin console, `apps/app` ships **four calm, fast screens** on `@archwayai/ui` while agents, Flows, and GitOps handle heavy entry, enrichment, and configuration:

1. **`/today` — Action & Briefing Inbox (Default Home):**
   - **Needs Your Decision (Action Ledger-backed, mirrored in Slack Model D):** 1-click *Approve / Edit / Decline* cards for agent-proposed stage moves, drafted follow-up emails, quotes/discounts, and unmatched-contact linking.
   - **Today's Meetings:** Auto-assembled briefs (thread history, relationship warmth, Commerce LTV/MRR, open Helpdesk tickets).
   - **Routing & Risk Alerts:** Deterministic Flows alerts (rotting deals, failed subscription renewals, VIP support escalations).
2. **`/pipeline` — Focused Deal Board:** Clean stage columns (or toggle to compact list) showing raw + weighted totals, next-step snippet, owner, and rotting badge.
3. **`/records/[slug]/[id]` — Universal 360 Drawer / Page:** Single metadata-driven layout serving `Company`, `Person`, `Deal`, `List`, and every `Custom Object`: key properties + quick edit, Buying Committee links, unified chronological timeline (emails, meetings, notes, Commerce orders, Helpdesk tickets, Action Ledger receipts), and quick actions (*Draft follow-up*, *Propose quote*, *Run Flow*).
4. **`/directory` (`/companies`, `/people`, `/lists`) + `Cmd+K`:** Fast paginated table, **Natural Language → `crm-kernel` Filter AST** rendered as removable filter chips (zero visual nested-boolean filter builder), **Warmest Intro Path** badge, and CSV upload trigger.

**Deterministic Routing & Zero-Touch Entry:**
- Inbound leads (Astro forms, BCC emails, Connections PQLs, Commerce wholesale signups) run a deterministic `archway-flows` routing pipeline: normalize domain → `crm-kernel` fuzzy dedupe → match account hierarchy → score ICP → assign owner (**existing account owner → warmest intro → territory round-robin**) → surface in `/today` + Slack.
- Reps update the CRM via voice/chat/Slack/Hermes (`mcp-server`): low-risk notes and tasks land immediately; high-risk updates (stage moves, quotes, external sends) appear as 1-click Decision Cards in `/today` and Slack.
- Custom objects, fields, pipelines, views, and roles are managed via **GitOps (`archway.crm.config.v1`)** or agent-proposed config plans (`diff` → `plan_hash` approval → `apply`) — zero GUI schema-builder sprawl.

---

## 5. Security Invariants and Non-Goals

### Hard Security Invariants (CI-Enforced)
1. **Zero AGPL/GPL/EE Contamination:** `cargo-deny` + `pnpm license:check` enforce strictly permissive licenses (`Apache-2.0`, `MIT`, `BSD`, `ISC`, `PostgreSQL`) and zero private dependencies in the open-source repo.
2. **Fail-Closed Multi-Tenancy:** Every tenant table uses `FORCE ROW LEVEL SECURITY` with `crm_app` (`NOSUPERUSER NOBYPASSRLS`); unset `app.org_id` returns zero rows and rejects all writes.
3. **Zero Raw SQL from Users or LLMs:** Every dynamic view filter, NL search, and MCP query compiles exclusively through `crm-kernel` (allowlisted tables/columns, parameterized `$N` values, depth `<= 10`, nodes `<= 64`, prototype keys blocked).
4. **Zero Plaintext Third-Party Secrets:** OAuth tokens and Resend/SES/enrichment keys live only behind `$secretRef` (Connect vault or AES-256-GCM custody table); raw-secret scanners block config packs and logs.
5. **Governed AI Side Effects:** AI agents can never self-approve; every external prospect email, quote/discount, closed-won mutation, or bulk delete/merge requires a pre-verified single-use Action Ledger `war_v1` warrant with `Idempotency-Key: warrant.actionId`.
6. **Consent Respect:** Connections consent-withdrawal webhooks cancel active Temporal outreach cadences before the next send and support full GDPR erasure/tombstoning.

### Explicit Non-Goals
- No built-in DAG workflow builder (use `archway-flows`).
- No anonymous storefront tracking pixel or high-volume B2C CDP profile store (use `archway-connections`).
- No bulk marketing email/SMS broadcaster (use `archway-campaigns`).
- No support ticket SLA inbox (use `archway-helpdesk`).
- No dynamic per-workspace Postgres DDL or runtime GraphQL schema compiler.
- **No heavy UI click-ops sprawl in v1:** No Airtable/Excel multi-cell inline-edit grid, no GUI schema/pipeline/role builder (use GitOps `archway.crm.config.v1` + agent proposals), no in-CRM email client clone, no custom Calendly clone (embed Cal.com / Google Booking links in Astro Deal Rooms), no MV3 Browser Clipper until proven needed (use Slack/MCP/bookmarklet capture), and no custom BI drag-and-drop chart builder (use Merlin / Semantic Layer v3 tiles). *(A spreadsheet-edit view can be added later over the unchanged `POST /v1/objects/:slug/query` API with zero backend changes.)*

---

## 6. Phase 0 Proving Flow (`crm.b2b_deal_to_provision`)

Phase 0 is only complete when this end-to-end B2B proving flow executes live with crash recovery and offline-verifiable receipts:

1. Operator runs `archway-crm apply packs/b2b-wholesale-commerce.crm.json` (`dry_run: false`, `plan_hash` verified) → provisions `wholesale_contract` custom object, indexed fields, and Wholesale Pipeline in Postgres 18 under `FORCE RLS`.
2. API/MCP creates Company (`Acme Retail`), Person (`VP Buying`), Buying Committee link (`role: champion`), and Deal (`$48,000` with line items) → `crm-kernel` Filter AST query returns the Deal in `< 5 ms`.
3. Deal moves to `proposal` → emits `crm.deal_stage_changed` (`archway.event.v1`) to `archway-connections` → triggers an `archway-flows` workflow.
4. Flow invokes a governed `crm.issue_quote` action (`risk: high`, `amountCents: 4800000`) → Action Ledger creates a Decision Card in Cockpit / Slack Model D → human clicks **Approve** → Flow verifies `war_v1` warrant → CRM sends the branded quote via **Resend** (with signed `Reply-To`) and records an immutable `crm_audit_events` row + verifiable Action Ledger receipt.

---

## 7. Phased Delivery Plan

### Effort Estimation Assumptions
- Focused engineering effort across design, implementation, automated tests, and CI verification (matching [archway-flows/docs/RFC-PHASE-0.md](file:///Users/archwayai/Projects/archwayai/archway-flows/docs/RFC-PHASE-0.md#L254-L258)).
- Two staffing models: **1 engineer with coding agents** (~30–35 eng hrs/wk) or **2 engineers in parallel lanes** (Rust/Temporal + TypeScript/UI, ~60–65 eng hrs/wk).

### Phase 0: Kernel, Schema, GitOps CLI & Estate Spine

| Wave | Deliverables | Stack | Est. Hours | Exit Gate |
|---|---|---|---:|---|
| **0.1 Repo & CI Gates** | Initialize `Archway-AI/archway-crm` (Apache-2.0, Cargo + pnpm workspaces, `cargo-deny`, license/hygiene CI, Postgres 18 + Temporal Docker Compose). | Rust / TS / DevOps | 12–18 (15) | Clean CI with license gate, Rust + Node test runners, and Postgres 18 bootstrap. |
| **0.2 `crm-kernel` (Rust + WASM) & Contracts** | Productionize Spike S2 prototype into `crates/crm-kernel` + `packages/kernel-wasm` + `packages/contracts` (full Filter AST + `team_id`/`visibility_scope` predicate injection, covering-index SQL emitter, formula evaluator + **validation rules & stage-gate Blueprints**, dedupe/relationship scorer, RFC 8785 digest, property + SQLi fuzz suites). | Rust / WASM / TS | 32–44 (38) | Byte-identical parity tests pass in Rust, Node WASM, and browser WASM; stage-gate violations fail closed; 0 fuzz escapes. |
| **0.3 Postgres 18 `FORCE RLS` DB, Config Engine & CLI** | Productionize Spike S1 `sql/0001_init.sql` (including covering `crm_fi_point_cover_idx`, `CREATE STATISTICS`, `crm_quotes`, `crm_record_redirects`, `crm_teams`, `crm_bulk_jobs`, per-field `crm_audit_events`, and `setup-app-role.sql`), `packages/db`, `packages/config` (`archway.crm.config.v1` `diff/plan/apply`, `$secretRef`, starter packs), `packages/cli`. | Postgres 18 / TS | 36–48 (42) | All RLS/immutability/uniqueness/redirect tests pass; `archway-crm apply` round-trips byte-identical `content_sha256`. |
| **0.4 Control Plane API, Composite/Upsert, Mail Spine, Flow Extension & Proving Flow** | `apps/api` (Hono CRUD, `POST /v1/objects/:slug/query`, **External-ID Upsert & duplicate-safe Batch Upsert**, **Atomic `POST /v1/composite` (`@refId`)**, Merge w/ redirects, Auto Property History, Versioned Quotes API, Console OAuth 2.1 JWKS, `/v1/mcp`, Action Ledger gate), `packages/mail` (Resend + SES adapters + Svix/SNS webhooks), `packages/flow-extension` (`crm.manifest.json`), `agent-pack/`, and live `crm.b2b_deal_to_provision` proving flow. | TS / Hono | 50–66 (58) | Proving flow executes via atomic composite write + stage-gate check + Action Ledger quote approval + Resend sandbox with zero duplicate writes and verified receipt chain. |

**Phase 0 Subtotal:** 130–176 hrs (**153 midpoint** — ~25 hrs already de-risked by Spikes S1/S2) — 4–5 weeks solo / 2.5 weeks with 2 engineers.

### Phase 1: Calm 4-Screen Daily Driver UI, Deterministic Routing, Bulk Jobs & Internal Dogfood MVP

| Wave | Deliverables | Stack | Est. Hours | Exit Gate |
|---|---|---|---:|---|
| **1.1 `/today` Action & Briefing Inbox + `Cmd+K`** | `apps/app` (Next.js 16, React 19, `@archwayai/ui`, standalone & `archway-console` mountable), `/today` inbox (Action Ledger Decision Cards mirrored with Slack Model D, stale-deal/risk alerts, meeting cards), `Cmd+K` global search & command launcher, RBAC + Team/Territory visibility (`admin`/`rep`/`read_only`). | TS / React / WASM | 32–44 (38) | Operators review, approve, and execute agent proposals from `/today` or Slack with verified receipts and team visibility enforced. |
| **1.2 `/pipeline`, Universal 360 Record View & `/directory` + NL Filter Chips** | Focused `/pipeline` deal board (raw + weighted totals, stage-gate Blueprint feedback on move, rotting indicator), metadata-driven `/records/[slug]/[id]` 360 drawer/page (properties + property history drawer, Buying Committee links, Versioned Quotes tab, unified timeline, quick actions), and clean `/directory` tables with **Natural Language → `crm-kernel` Filter AST** removable filter chips. | TS / React / WASM | 42–56 (49) | Companies, People, Deals, Quotes, Lists, and Custom Objects browse/filter (`< 40 ms` p95) and enforce stage gates cleanly without spreadsheet bloat. |
| **1.3 Deterministic Routing Flows, Async Bulk Jobs API (DuckDB) & Dogfood** | Starter deterministic routing & territory Flows (`domain -> dedupe -> hierarchy -> ICP -> owner stickiness / territory / round-robin`), `POST /v1/bulk/jobs` (`crates/crm-analytics` DuckDB CSV/NDJSON ingest/export + error CSV on R2), `connections-cdp` cohort destination (`crm_list`), and internal Archway B2B/partner pipeline dogfooding via GitOps pack + Internal Google OAuth / BCC dropbox. | Rust / DuckDB / TS | 34–46 (40) | 25k-row CSV loads via `/v1/bulk/jobs` in `< 5 s` with row-level error CSV; inbound leads route deterministically to `/today` + Slack; Archway team runs live daily pipeline. |

**Phase 1 Subtotal:** 108–146 hrs (**127 midpoint**) — 3.5–4 weeks solo / 2–2.5 weeks with 2 engineers.

### Phase 2: Work-Email Sync, Relationship Graph, Cadences & Lean Astro Portals

| Wave | Deliverables | Stack | Est. Hours | Exit Gate |
|---|---|---|---:|---|
| **2.1 Pre-Phase-2 Validation Spike S3 & Temporal `crm-sync-worker`** | Run **Spike S3** (Gmail delta sync + Signal wakeup + privacy tiers), ship `crates/crm-sync-worker` for **Google Workspace** (Gmail + Calendar + Pub/Sub) and **Microsoft 365** (Graph Delta + Subscriptions) via Connect OAuth vault; start Google CASA Tier 2 (AL1) submission for public Cloud Client ID. | Rust / Temporal | 54–74 (64) | Worker-kill mid-sync produces 0 duplicate threads; `metadata_only` stores 0 body bytes; 429 backoff verified. |
| **2.2 IMAP/SMTP, Cloudflare BCC, Relationship Graph & Reply-Aware Cadences** | Add `async-imap` + `lettre` adapter, Cloudflare Email Routing BCC dropbox + signed `Reply-To` inbound worker, deterministic relationship-strength & "Warmest Intro Path" graph, and reply-aware Temporal 1:1 sales cadences (`crm-cadence`) honoring Connections consent withdrawal. | Rust / CF Workers | 44–60 (52) | Prospect reply cancels active cadence before next timer fires; consent withdrawal halts queued sends. |
| **2.3 Lean Astro External Portals (`apps/portals`)** | Astro SSR on Cloudflare Workers: Turnstile-protected lead capture forms and branded **Shared Deal Rooms** (mutual action plan, embedded Cal.com/Google booking link, interactive quote acceptance -> triggers Flows + Resend/SES confirmation). | Astro / CF Workers | 28–40 (34) | Public form submission routes via Flows into `/today` in `< 2 s`; Deal Room view and quote-sign events log to Deal timeline. |

**Phase 2 Subtotal:** 126–174 hrs (**150 midpoint**) — 4–5 weeks solo / 2.5 weeks with 2 engineers.

### Phase 3: Agent-Driven Intelligence, Estate 360 & DuckDB/Semantic Analytics

| Wave | Deliverables | Stack | Est. Hours | Exit Gate |
|---|---|---|---:|---|
| **3.1 Chat/Voice-to-CRM Agents, Magic Fields & Meeting Briefings** | Bounded `archway-flows` (`flows-agent-ts`) agents for chat/voice/transcript-to-CRM updates, declarative `ai_magic` enrichment fields, and 30-min pre-meeting briefs — all external sends, quotes, and major mutations gated by Action Ledger Decision Cards in `/today` & Slack. | TS / Temporal / Flows | 48–64 (56) | Rep drops call notes/transcript → agent logs note & queues governed stage/quote/follow-up cards → verified warrant + receipt on timeline. |
| **3.2 Native Commerce, Subscriptions & Helpdesk 360** | Live Account/Deal sidebar cards pulling Commerce order/LTV history, Subscriptions MRR/billing alerts, and Helpdesk open tickets; Deal Line Items linked to Commerce SKUs / Selling Plans; Closed-Won provisioning Flow templates. | TS / Estate APIs | 46–62 (54) | Billing failure or VIP ticket surfaces renewal risk in `/today`; Closed-Won deal provisions B2B Commerce/Subscriptions contract under Action Ledger. |
| **3.3 Spike S4, DuckDB Pipeline Waterfalls & Semantic Layer v3** | Run **Spike S4** (R2 Parquet waterfall benchmark), ship nightly Temporal Parquet snapshot exporter, DuckDB analytical API on DigitalOcean, `packages/semantic-crm` (`createCrmCatalog()` on `@archway-ai/semantic-layer/v3`), and fixed executive KPI/waterfall views (shared with Merlin + governed NL Q&A). | Rust / DuckDB / R2 / TS | 56–74 (65) | Point-in-time pipeline waterfall reconciles to exact integer cents vs. Postgres; cold `< 800 ms`, warm `< 120 ms`; preserves `unavailable` states. |

**Phase 3 Subtotal:** 150–200 hrs (**175 midpoint**) — 4.5–5.5 weeks solo / 3 weeks with 2 engineers.

### Phase 4: OSS Release, Multi-Tenant Scale & Migrations

| Wave | Deliverables | Stack | Est. Hours | Exit Gate |
|---|---|---|---:|---|
| **4.1 Multi-Tenant Quotas, Rate Limits & Audit Export** | Per-org record/sync/enrichment/email quotas, per-mailbox daily send caps, immutable audit JSONL export, and autoscaling runbook (Neon + DigitalOcean Temporal/DuckDB fleet + Vercel + Cloudflare). | Rust / TS / DevOps | 36–48 (42) | Multi-tenant burst & quota tests pass with zero cross-tenant degradation. |
| **4.2 Migration Importers & Apache-2.0 Public Launch** | DuckDB-powered one-click migration guides & importers for **Salesforce**, **HubSpot**, and **Folk CRM** (preserving custom fields, pipelines, and relations), turnkey Docker Compose + `deploy/single-host/` systemd kit, Astro docs & template gallery. | Rust / DuckDB / Astro | 44–62 (53) | Fresh `docker compose up` boots full CRM + demo pipeline in `< 5 min`; Salesforce/HubSpot/Folk exports migrate cleanly; CI passes zero-private-dep & permissive-license gates. |

**Phase 4 Subtotal:** 80–110 hrs (**95 midpoint**) — 2.5–3 weeks solo / 1.5–2 weeks with 2 engineers.

### Master Rollup Schedule (Calm Agent-First UI + Enterprise API Primitives)

| Phase | Waves | Focus | Est. Hours (Midpoint) | 1 Eng w/ Agents | 2 Eng (Parallel) | Milestone Gate |
|---|---|---|---:|---|---|---|
| **Phase 0** | 0.1–0.4 | `crm-kernel` Rust/WASM (Filter AST + Blueprints/Validation), Postgres 18 `FORCE RLS` + Quotes/Redirects/Teams, Composite + Upsert API, GitOps CLI, Flows/Ledger proving flow | 130–176 (**153**) | 4–5 wks | 2.5 wks | Live `crm.b2b_deal_to_provision` via atomic composite write + verified receipts |
| **Phase 1** | 1.1–1.3 | Calm 4-Screen UI (`/today`, `/pipeline`, 360 + Quotes/History, `/directory` + NL chips), Team/Territory Routing, Async Bulk Jobs (DuckDB), dogfood | 108–146 (**127**) | 3.5–4 wks | 2–2.5 wks | **Earliest Dogfood Milestone** (Archway runs live pipeline) |
| **Phase 2** | 2.1–2.3 | Gmail/M365/IMAP/BCC sync, relationship graph, reply-aware cadences, lean Astro Forms + Deal Rooms | 126–174 (**150**) | 4–5 wks | 2.5 wks | Full Folk-grade relationship sync + customer Deal Rooms |
| **Phase 3** | 3.1–3.3 | Chat/Voice-to-CRM agents, Magic AI, Commerce/Subs/Helpdesk 360, DuckDB/Semantic v3 waterfalls | 150–200 (**175**) | 4.5–5.5 wks | 3 wks | Full Archway Estate B2B revenue platform |
| **Phase 4** | 4.1–4.2 | Quotas, SFDC/HubSpot/Folk importers, turnkey Apache-2.0 OSS launch | 80–110 (**95**) | 2.5–3 wks | 1.5–2 wks | Public Apache-2.0 release + `< 5 min` self-host quickstart |
| **Total (P0–P1)** | 7 waves | **Dogfoodable Calm Agent-First CRM MVP** | 238–322 (**280**) | **8–9 wks** | **4.5–5 wks** | Live internal B2B pipeline + enterprise API primitives + Flows + Ledger |
| **Total (P0–P4)** | 15 waves | **Full Public OSS & Multi-Tenant Cloud CRM** | 594–806 (**700**) | **20.5–22 wks** | **11.5–12.5 wks** | Zero-data-entry Apache-2.0 B2B CRM competing with HubSpot/Folk/SFDC/Zoho |

---

## 8. Key Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation in Plan |
|---|---|---|---|
| **Google CASA Tier 2 (AL1) audit lead time** (4–8 weeks for public multi-tenant Gmail OAuth) | High | High | Use **Internal Google OAuth** (0 audit) for Phase 1–2 dogfooding and BYO-OAuth for self-hosters; ship **Cloudflare BCC dropbox + IMAP/SMTP** early; start CASA lab submission at the beginning of Wave 2.1. |
| **Planner cardinality underestimates on complex multi-field custom views** | Medium | Medium | Caught directly in Spike S1! Mitigated day 1 via covering index `crm_fi_point_cover_idx`, `CREATE STATISTICS`, cap of 50 indexed fields/object, and `crm-kernel` AST complexity caps (depth `<= 10`, nodes `<= 64`). |
| **Email deliverability / Resend ToS violations from misuse as cold blaster** | Medium | High | Strict 3-lane enforcement: Resend/SES restricted to transactional/portal/team-alias traffic with verified domains; 1:1 outreach routes through rep mailboxes with configurable daily caps; bulk traffic delegates to `archway-campaigns`. |
| **Mailbox sync spam / contact pollution** | High | Medium | Default to matched-domain ingestion + org/personal domain blocklists + automated `List-Unsubscribe` / `noreply@` suppression + opt-in "Unmatched Contacts" triage queue. |
| **Scope creep into Flows, CDP, Campaigns, or Helpdesk** | High | High | Enforce strict Estate ownership table (Section 1) and integrate exclusively via `archway.event.v1`, `archway.flow-extension.v1`, `archway.console-app.v1`, and Connect MCP contracts. |
