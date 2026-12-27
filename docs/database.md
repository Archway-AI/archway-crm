# Database Architecture (PostgreSQL 18)

Archway CRM stores its entire multi-tenant control plane and operational CRM data in **PostgreSQL 18** with zero runtime DDL and fail-closed row-level isolation.

## Core Design Principles

### 1. PostgreSQL 18 Native `uuidv7()` Primary Keys
- Standard and operational tables use PostgreSQL 18's native `DEFAULT uuidv7()` for time-ordered UUID primary keys (improving B-tree locality and cursor pagination determinism without cross-node sequence bottlenecks).
- Every tenant-scoped table carries `org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')`, composite `(org_id, id)` uniqueness for cross-table tenant-safe foreign keys, and `timestamptz` timestamps in UTC.
- Third-party provider credentials are never persisted in plaintext: only `$secretRef` pointers (`connect:`, `env:`, `vault:`, `custody:`, `secret:`), SHA-256 hashes, or AES-256-GCM AAD-bound ciphertext (`crm_oauth_sealed_bindings`). This invariant is statically enforced by `scripts/check-invariants.mjs`.

### 2. `O(1)` `pg_catalog` Footprint (Zero Runtime DDL)
Custom objects and custom fields never execute `CREATE TABLE` or `ALTER TABLE` at runtime. Regardless of how many tenants or custom schemas exist, PostgreSQL's `pg_catalog` stays constant size (`O(1)`):

- **Metadata tables:** `crm_object_definitions`, `crm_field_definitions`, and `crm_relation_definitions` define standard and custom schemas declaratively.
- **Record storage:** `crm_custom_records` stores custom object records in `values_json` (`jsonb`) with a `jsonb_path_ops` GIN index.
- **Typed side-index (`crm_field_index`):** Indexed custom fields are projected into typed columns (`val_text`, `val_num`, `val_ts`, `val_bool`, `val_uuid`) backed by partial B-tree indexes, a covering point-lookup index (`INCLUDE`), and multivariate extended statistics (`crm_fi_org_obj_field_stats`) so multi-field queries compile to Index-Only Scans via `crates/crm-kernel`.
- **Uniqueness & graph links:** `crm_field_unique` enforces per-field normalized uniqueness, `crm_record_links` stores typed N:M graph edges, and `crm_record_redirects` preserves post-merge redirect tombstones.

### 3. Fail-Closed `FORCE ROW LEVEL SECURITY` & `public.archway_org_id()` InitPlan Helper
Every tenant-scoped `public.crm_*` table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with a single `tenant_isolation` policy backed by the canonical `public.archway_org_id()` helper (`sql/0024_rls_org_helper.sql`):

```sql
CREATE OR REPLACE FUNCTION public.archway_org_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(pg_catalog.btrim(pg_catalog.current_setting('app.org_id', true)), '');
$$;

USING (org_id = (SELECT public.archway_org_id()))
WITH CHECK (org_id = (SELECT public.archway_org_id()))
```

- **InitPlan optimization (`0018` -> `0024_rls_org_helper.sql`):** Wrapping `public.archway_org_id()` (`STABLE`, `SECURITY INVOKER`, `PARALLEL RESTRICTED`, `SET search_path = pg_catalog`) in an uncorrelated scalar `SELECT` subquery allows PostgreSQL 18's planner to hoist the tenant lookup into an `InitPlan` evaluated once per statement execution rather than per scanned row, while failing closed (`NULL`) whenever `app.org_id` is unset, empty, or whitespace-only. `PUBLIC` holds no `EXECUTE` privilege on `public.archway_org_id()`; `EXECUTE` is granted strictly to the least-privilege runtime role (`crm_app`).
- **Strict scope-await, safe nesting & clean pool release (`packages/db/src/pool.ts`):** `createCrmPool()` enables `pg` wire-protocol pipelining. `withOrgTx` (aliased as `withOrgScope`) and `withOrgRead` validate `orgId` against `ORG_ID_RE`, **strictly `await` `BEGIN [READ ONLY]; SELECT set_config('app.org_id', '<orgId>', true)` before invoking the application callback**, reuse active transactions via `SAVEPOINT` only for same-org nesting (refusing accidental cross-org or read-only-to-read-write nesting), and destroy the pooled client (`client.release(true)`) if scope establishment fails, `ROLLBACK` fails, or transaction state remains uncertain. Single-statement `withOrgReadQuery` / `withOrgWriteQuery` preserve 1-RTT pipelining and identical nesting/destroy guarantees. Unscoped sessions fail closed (zero rows on read, SQLSTATE `42501` on write).
- **Hardened helper functions & `TEMP` revocation (`0020_harden_definer_search_path_and_temp.sql`):** Every CRM function (including the `SECURITY DEFINER` org-discovery helper `crm_discover_active_orgs(integer)`) pins `SET search_path = pg_catalog, pg_temp`, revokes `EXECUTE` from `PUBLIC`, and revokes `TEMPORARY` on the database from both `PUBLIC` and `crm_app` to defeat `pg_temp` object shadowing.
- **Append-only audit & config history:** `crm_audit_events` and `crm_config_revisions` are protected by both `BEFORE UPDATE OR DELETE` / `BEFORE TRUNCATE` immutability triggers (`crm_reject_immutable_change()`) and revoked `UPDATE`/`DELETE` grants for `crm_app`.

### 4. Least-Privilege Role Separation & Extension Prerequisites
Two separately repeatable provisioning scripts separate migrations, runtime traffic, and cross-tenant backups:

- **`sql/setup-app-role.sql` (`crm_app`):** Creates/hardens a `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` login role that must not inherit other roles or own CRM tables. Grants `SELECT, INSERT, UPDATE, DELETE` on operational tenant `crm_*` tables, `SELECT, INSERT` only on append-only `crm_audit_events` and `crm_config_revisions`, explicitly revokes all privileges on `public.crm_schema_migrations`, revokes `TEMP` on the database, and grants minimal function (`archway_org_id()`, `crm_discover_active_orgs(integer)`, `crm_cosine_similarity(real[], real[])`) and sequence privileges. Runtime startup verifies non-privileged role status via `assertNonPrivilegedRuntimeRole()`.
- **`sql/setup-backup-role.sql` (`crm_backup`):** Provisions a dedicated `NOSUPERUSER BYPASSRLS` read-only (`SELECT` only) backup role so `pg_dump` can take consistent cross-tenant snapshots across `FORCE RLS` tables and the migration ledger without exposing superuser credentials.
- **`pg_trgm` extension prerequisites (`sql/0001_init.sql`):** Fuzzy company, deal, contact, activity, quote, and account-memory search indexes (`gin_trgm_ops`) require `CREATE EXTENSION IF NOT EXISTS pg_trgm`. Because `pg_trgm` is a PostgreSQL trusted extension, database owners can install it on stock PostgreSQL 18 and most managed providers (Neon, AWS RDS/Aurora, Google Cloud SQL, Supabase) without superuser access; on locked-down managed PostgreSQL instances where extension installation is restricted to an admin/provider role, pre-enable `pg_trgm` in `public` before running `applyCrmMigrations()`. Always run migrations, session advisory locks, role provisioning, and backups over a **direct** PostgreSQL connection rather than a transaction-pooled endpoint (PgBouncer / Neon `-pooler`).

### 5. Durable SHA-256 Migration Ledger, Forward-Only Migrations & Verified `sql/schema.sql`
Migrations live under `sql/NNNN_<name>.sql` with strictly ascending, unique 4-digit prefixes enforced by `resolveOrderedMigrationFiles()` (`packages/db/src/pool.ts`), `scripts/check-invariants.mjs`, and `packages/db/test/definer-search-path.test.mjs`:

- **Durable advisory-locked SHA-256 ledger (`public.crm_schema_migrations`):** `applyCrmMigrations()` acquires a PostgreSQL session advisory lock (`pg_advisory_lock`) on a dedicated migrator connection and records each applied migration's `filename`, 64-character lowercase `sha256` digest, and `applied_at` timestamp atomically with its DDL.
  - **Immutable history:** Already-applied SQL files (`0001..0024`) are frozen. `applyCrmMigrations()` refuses to proceed if any recorded migration's SHA-256 checksum drifts on disk, if any previously recorded historical file is missing, or if a new unrecorded file is inserted out of order ahead of an already-applied migration.
  - **Clean pre-ledger adoption:** On existing databases upgraded from pre-ledger releases (where `crm_object_definitions` already exists without `crm_schema_migrations`), `applyCrmMigrations()` probes `pg_catalog` to adopt the contiguous prefix of already-applied migrations (`0001..0023`), applies only missing/new migrations, and records their SHA-256 checksums so subsequent deploys never replay `0001_init.sql` or overwrite `public.archway_org_id()` policies.
  - **Separately repeatable role provisioning:** `sql/setup-app-role.sql` and `sql/setup-backup-role.sql` stay outside the numbered ledger and can be re-run safely whenever credentials rotate or roles are re-converged.
- Every `public` table — all 89 tenant `crm_*` tables plus `public.crm_schema_migrations` — carries a catalog `COMMENT ON TABLE` description (`sql/0023_table_comments.sql`, `sql/0024_rls_org_helper.sql`).
- **`sql/schema.sql`** is the canonical, deterministic PostgreSQL 18 schema snapshot produced by `pg_dump --schema-only --no-owner --no-privileges` (stripped of volatile version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines).

Regenerate or check `sql/schema.sql` locally (after building `@archwayai/crm-db`):

```sh
# Regenerate sql/schema.sql from a fresh migrated PostgreSQL 18 scratch DB
pnpm db:schema:dump

# Fail if sql/schema.sql has drifted from sql/NNNN_*.sql migrations
pnpm db:schema:check
```

### 6. Live PostgreSQL 18 Contract Verification Gate
CI (`workspace` job with `CRM_REQUIRE_PG=1`) enforces two live PostgreSQL 18 verification gates on every push and pull request:

- **`packages/db/test/schema-snapshot.test.mjs`:** Verifies **zero `sql/schema.sql` drift** and **100% `COMMENT ON TABLE` coverage**.
- **`packages/db/test/pg-contract-gate.test.mjs`:** Executes against a real PostgreSQL 18 instance using the actual `NOSUPERUSER NOBYPASSRLS` runtime role to verify:
  - **Catalog invariants:** 100% of tenant tables have `relrowsecurity = true` and `relforcerowsecurity = true`; 100% of active tenant policies call `(SELECT public.archway_org_id())` with zero raw `current_setting` regressions and zero duplicate policies; `public.archway_org_id()` is `STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog` with `PUBLIC` revoked; runtime role has zero privileges on `crm_schema_migrations`; zero naive `timestamp without time zone` columns; zero float money columns; 100% valid/ready indexes (`indisvalid AND indisready`); 100% `COMMENT ON TABLE` coverage; and PG18 `EXPLAIN` `InitPlan` hoisting.
  - **Behavioral isolation & pooling:** Multi-org isolation (`org-a` vs `org-b`), fail-closed missing/whitespace scope (`0` rows on `SELECT`, `42501` on `INSERT`), single-backend (`max: 1`) connection pool reuse (`org-a` -> `org-b` -> unscoped -> rollback cleanup), safe same-org savepoint nesting, cross-org and read-only-to-read-write nesting refusals, strict scope-await before callback execution, client destruction on rollback failure, and non-destructive re-runs of `applyCrmMigrations()` + `sql/setup-app-role.sql`.
  - **Ledger integrity:** Pre-ledger adoption (`0001..0023` -> `0024`), checksum mismatch refusal, missing historical file refusal, out-of-order migration refusal, and concurrent advisory-locked migration runs.
