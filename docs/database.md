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

### 3. Fail-Closed `FORCE ROW LEVEL SECURITY` & InitPlan Tuning
Every `public.crm_*` table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with a single `tenant_isolation` policy:

```sql
USING (org_id = (SELECT NULLIF(btrim(current_setting('app.org_id', true)), '')))
WITH CHECK (org_id = (SELECT NULLIF(btrim(current_setting('app.org_id', true)), '')))
```

- **InitPlan optimization (`0018_v231_perf_indexes_and_rls_initplan.sql`):** Wrapping `current_setting('app.org_id', true)` in a scalar `SELECT` subquery lets PostgreSQL's planner hoist the lookup into a once-per-statement InitPlan instead of re-evaluating per scanned row.
- **Single-RTT pipelined scoping (`packages/db/src/pool.ts`):** `createCrmPool()` enables `pg` wire-protocol pipelining, and `withOrgTx` / `withOrgReadQuery` / `withOrgWriteQuery` send `BEGIN [READ ONLY]; SELECT set_config('app.org_id', '<orgId>', true)` transaction-locally with strict `ORG_ID_RE` validation. Unscoped sessions fail closed (zero rows on read, SQLSTATE `42501` on write).
- **Hardened helper functions & `TEMP` revocation (`0020_harden_definer_search_path_and_temp.sql`):** Every CRM function (including the `SECURITY DEFINER` org-discovery helper `crm_discover_active_orgs(integer)`) pins `SET search_path = pg_catalog, pg_temp`, revokes `EXECUTE` from `PUBLIC`, and revokes `TEMPORARY` on the database from both `PUBLIC` and `crm_app` to defeat `pg_temp` object shadowing.
- **Append-only audit & config history:** `crm_audit_events` and `crm_config_revisions` are protected by both `BEFORE UPDATE OR DELETE` / `BEFORE TRUNCATE` immutability triggers (`crm_reject_immutable_change()`) and revoked `UPDATE`/`DELETE` grants for `crm_app`.

### 4. Least-Privilege Role Separation
Two idempotent provisioning scripts separate migrations, runtime traffic, and cross-tenant backups:

- **`sql/setup-app-role.sql` (`crm_app`):** Creates/hardens a `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` login role that must not inherit other roles or own CRM tables. Grants `SELECT, INSERT, UPDATE, DELETE` on operational `crm_*` tables, `SELECT, INSERT` only on append-only `crm_audit_events` and `crm_config_revisions`, revokes `TEMP` on the database, and grants minimal function/sequence privileges. Runtime startup verifies non-privileged role status via `assertNonPrivilegedRuntimeRole()`.
- **`sql/setup-backup-role.sql` (`crm_backup`):** Provisions a dedicated `NOSUPERUSER BYPASSRLS` read-only (`SELECT` only) backup role so `pg_dump` can take consistent cross-tenant snapshots across `FORCE RLS` tables without exposing superuser credentials.

### 5. Forward-Only Migrations & Verified `sql/schema.sql`
Migrations live under `sql/NNNN_<name>.sql` with strictly ascending, unique 4-digit prefixes enforced by both `resolveOrderedMigrationFiles()` (`packages/db/src/pool.ts`), `scripts/check-invariants.mjs`, and `packages/db/test/definer-search-path.test.mjs`:

- Migrations are strictly forward-only and idempotent (`IF NOT EXISTS`, guarded `DO $$` blocks) so `applyCrmMigrations()` can be replayed safely.
- Every `public.crm_*` table carries a catalog `COMMENT ON TABLE` description (`sql/0023_table_comments.sql`).
- **`sql/schema.sql`** is the canonical, deterministic PostgreSQL 18 schema snapshot produced by `pg_dump --schema-only --no-owner --no-privileges` (stripped of volatile version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines).

Regenerate or check `sql/schema.sql` locally (after building `@archwayai/crm-db`):

```sh
# Regenerate sql/schema.sql from a fresh migrated PostgreSQL 18 scratch DB
pnpm db:schema:dump

# Fail if sql/schema.sql has drifted from sql/NNNN_*.sql migrations
pnpm db:schema:check
```

`packages/db/test/schema-snapshot.test.mjs` runs automatically on PostgreSQL 18 in CI (`workspace` job with `CRM_REQUIRE_PG=1`) to enforce **zero schema drift** and **100% `COMMENT ON TABLE` coverage**.
