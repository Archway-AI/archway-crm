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

- **InitPlan optimization (`0018` to `0024_rls_org_helper.sql`):** Wrapping `public.archway_org_id()` (`STABLE`, `SECURITY INVOKER`, `PARALLEL RESTRICTED`, `SET search_path = pg_catalog`) in an uncorrelated scalar `SELECT` subquery allows PostgreSQL 18's planner to hoist the tenant lookup into an `InitPlan` evaluated once per statement execution rather than per scanned row, while failing closed (`NULL`) whenever `app.org_id` is unset, empty, or whitespace-only. `PUBLIC` holds no `EXECUTE` privilege on `public.archway_org_id()`; `crm_app` receives the canonical runtime grant. Upgrade `0024` also grants execution to existing non-superuser logins that meet its CRM table privilege criteria.
- **Strict scope-await, safe nesting & clean pool release (`packages/db/src/pool.ts`):** `createCrmPool()` enables `pg` wire-protocol pipelining. `withOrgTx` (aliased as `withOrgScope`) and `withOrgRead` validate `orgId` against `ORG_ID_RE`, **strictly `await` `BEGIN [READ ONLY]; SELECT set_config('app.org_id', '<orgId>', true)` before invoking the application callback**, reuse active transactions via `SAVEPOINT` only for same-org nesting (refusing accidental cross-org or read-only-to-read-write nesting), and destroy the pooled client (`client.release(true)`) if scope establishment fails, `ROLLBACK` fails, or transaction state remains uncertain. Single-statement `withOrgReadQuery` / `withOrgWriteQuery` preserve 1-RTT pipelining and identical nesting/destroy guarantees. Unscoped sessions fail closed (zero rows on read, SQLSTATE `42501` on write).
- **Hardened helper functions & `TEMP` revocation (`0020_harden_definer_search_path_and_temp.sql`):** The org-discovery definer, cosine similarity helper, and immutable-change trigger pin `search_path` to `pg_catalog, pg_temp`. The `archway_org_id()` invoker pins it to `pg_catalog` alone. All four deny `PUBLIC` execution. Setup revokes database `TEMPORARY` from both `PUBLIC` and `crm_app` to defeat `pg_temp` object shadowing.
- **Append-only audit & config history:** `crm_audit_events` and `crm_config_revisions` are protected by both `BEFORE UPDATE OR DELETE` / `BEFORE TRUNCATE` immutability triggers (`crm_reject_immutable_change()`) and revoked `UPDATE`/`DELETE` grants for `crm_app`.

### 4. Least-Privilege Role Separation & Extension Prerequisites
Two separately repeatable provisioning scripts separate migrations, runtime traffic, and cross-tenant backups:

- **`sql/setup-app-role.sql` (`crm_app`).** Creates and hardens a `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` login role that must not inherit other roles or own CRM tables. Grants `SELECT, INSERT, UPDATE, DELETE` on operational tenant `crm_*` tables, `SELECT, INSERT` only on append-only `crm_audit_events` and `crm_config_revisions`, `SELECT, INSERT, UPDATE` only (no `DELETE`, enforced by `no_delete_tables`) on twelve ledger and operational tables (`crm_outbound_mail_intents`, `crm_mailbox_daily_sends`, `crm_email_suppressions`, `crm_import_manifest_chunks`, `crm_migration_jobs`, `crm_migration_job_chunks`, `crm_migration_job_items`, `crm_mailbox_backfill_jobs`, `crm_mailbox_reply_probes`, `crm_record_merge_snapshots`, `crm_subscriptions`, and `crm_subscription_revisions`), revokes all privileges on `public.crm_schema_migrations`, revokes `TEMP` on the database, and grants minimal function (`archway_org_id()`, `crm_discover_active_orgs(integer)`, `crm_connections_due_orgs(text)`, `crm_buyer_effect_due_orgs(integer)`, `crm_cosine_similarity(real[], real[])`, `crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[])`) and sequence privileges. On `crm_cadence_dispatch_claims` the runtime can read the row, insert the four claim fields and update only the receipt and acknowledgement time. Runtime startup verifies non-privileged role status via `assertNonPrivilegedRuntimeRole()`.
- **`sql/setup-backup-role.sql` (`crm_backup`):** Provisions a dedicated `NOSUPERUSER BYPASSRLS` read-only (`SELECT` only) backup role so `pg_dump` can take consistent cross-tenant snapshots across `FORCE RLS` tables and the migration ledger without exposing superuser credentials.
- **`pg_trgm` extension prerequisites (`sql/0001_init.sql`):** Fuzzy company, deal, contact, activity, quote, and account-memory search indexes (`gin_trgm_ops`) require `CREATE EXTENSION IF NOT EXISTS pg_trgm`. Because `pg_trgm` is a PostgreSQL trusted extension, database owners can install it on stock PostgreSQL 18 and most managed providers (Neon, AWS RDS/Aurora, Google Cloud SQL, Supabase) without superuser access; on locked-down managed PostgreSQL instances where extension installation is restricted to an admin/provider role, pre-enable `pg_trgm` in `public` before running `applyCrmMigrations()`. Always run migrations, session advisory locks, role provisioning, and backups over a **direct** PostgreSQL connection rather than a transaction-pooled endpoint (PgBouncer / Neon `-pooler`).

### 5. Durable SHA-256 Migration Ledger, Forward-Only Migrations & Verified `sql/schema.sql`
Migrations live under `sql/NNNN_<name>.sql` with strictly ascending, unique 4-digit prefixes enforced by `resolveOrderedMigrationFiles()` (`packages/db/src/pool.ts`), `scripts/check-invariants.mjs`, and `packages/db/test/definer-search-path.test.mjs`:

- **Durable advisory-locked SHA-256 ledger (`public.crm_schema_migrations`):** `applyCrmMigrations()` acquires a PostgreSQL session advisory lock (`pg_advisory_lock`) on a dedicated migrator connection and records each applied migration's `filename`, 64-character lowercase `sha256` digest, and `applied_at` timestamp atomically with its DDL.
  - **Immutable history.** Already-applied SQL files (`0001` through `0028` pinned in `sql/frozen-migrations.json`, plus forward-only migrations `0029` through `0043`) are frozen. `applyCrmMigrations()` refuses to proceed if any recorded migration's SHA-256 checksum drifts on disk, if any previously recorded historical file is missing, or if a new unrecorded file is inserted out of order ahead of an already-applied migration. See [docs/KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md#upgrade-and-schema-compatibility-policy) for the full upgrade and schema compatibility policy.
  - **Clean pre-ledger adoption.** On existing databases upgraded from pre-ledger releases (where `crm_object_definitions` already exists without `crm_schema_migrations`), `applyCrmMigrations()` probes `pg_catalog` to adopt the contiguous prefix of already-applied migrations (`0001` through `0023`), applies only missing or new migrations, and records their SHA-256 checksums so subsequent deploys never replay `0001_init.sql` or overwrite `public.archway_org_id()` policies.
  - **Separately repeatable role provisioning.** `sql/setup-app-role.sql` and `sql/setup-backup-role.sql` stay outside the numbered ledger and can be re-run safely whenever credentials rotate or roles are re-converged.
- Every `public` table, all `112` tenant `crm_*` tables plus `public.crm_schema_migrations` (`113` total `public` tables with `113` `COMMENT ON TABLE` descriptions), carries a catalog `COMMENT ON TABLE` description across migrations `0001` through `0043` (43-file manifest SHA-256 digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`).
- Migration 0027 adds a nullable `superseded_at` to daily pipeline snapshots. Reports and exports use rows where it is null. Concurrent saves serialize by organization and date under PostgreSQL's default `READ COMMITTED` isolation. See [upgrade and recovery](../deploy/DEPLOY.md#pipeline-snapshot-upgrades-and-recovery).
- Migration 0028 adds nullable `crm_activities.helpdesk_ticket_json`. Helpdesk writes the exact ticket ID, priority and status on both person and company activities. The latest event per ticket controls the 30-day outreach hold. A critical open event wins a timestamp tie.
- Migration 0029 adds `crm_local_users` (standalone email and password accounts with scrypt password hashes) and `crm_local_warrants` (single-use, target-bound local approval warrants for standalone self-hosting without an external Action Ledger). Both tables enforce `FORCE ROW LEVEL SECURITY` using `(SELECT public.archway_org_id())` and carry `COMMENT ON TABLE` descriptions.
- Migrations `0030` through `0038` add the `crm_bookings_no_overlapping_confirmed_slots` GiST exclusion constraint and separated quote delivery tracking (`0030`), durable PostgreSQL REST idempotency receipts (`crm_rest_idempotency_keys`, `0031`), the transactional buyer-effect outbox (`crm_buyer_effect_outbox`) with cross-org due discovery (`crm_buyer_effect_due_orgs`, `0032`), cross-process hourly agent mutation budgets (`crm_agent_mutation_budgets`) plus the non-reclaimable `receipt_uncertain` state on `crm_rest_idempotency_keys` (`0033`), durable mailbox conversation threading columns on `crm_mailbox_sync_events`, the `crm_outbound_mail_intents` state machine, and atomic per-mailbox daily send cap counters (`crm_mailbox_daily_sends`, `0034`), database-enforced deal pipeline and stage validation (`crm_deals_validate_pipeline_stage`), durable org-scoped email suppressions (`crm_email_suppressions`), normalized contact email identities (`crm_contact_email_identities`), resumable chunked CSV import manifests (`crm_import_manifests`, `crm_import_manifest_rows`, `0035`), server-enforced cadence governance plus `rest_idempotency_key` linkage (`0036`), atomic per-chunk CSV import receipts (`crm_import_manifest_chunks`), UTC `crm_deals.won_at`, and `crm_quotes` `delivery_uncertain` + `pricing_metadata_json` (`0037`), and typed Ask proposal kinds, execution statuses, and `crm_agent_proposals_ask_action_uidx` (`0038`).
- Migrations `0039` through `0043` add covering and partial scale indexes for 500k-activity queries (`sql/0039_scale_covering_indexes.sql`), eight new `FORCE ROW LEVEL SECURITY` tables (`crm_migration_jobs`, `crm_migration_job_chunks`, `crm_migration_job_items`, `crm_mailbox_backfill_jobs`, `crm_mailbox_reply_probes`, `crm_record_merge_snapshots`, `crm_subscriptions`, and `crm_subscription_revisions`) plus per-list custom attributes and relationship intel columns (`sql/0040_migration_v2_backfill_lists_merges_subscriptions.sql`), the hardened `SECURITY DEFINER` candidate-ID resolver `public.crm_hybrid_search_candidate_ids` unlocking PostgreSQL 18 GIN full-text and trigram `BitmapOr` scans under `FORCE ROW LEVEL SECURITY` (`sql/0041_hybrid_search_gin_rls.sql`), Migration v2 row-level accounting, `partially_rolled_back` status, and staged payload purge tracking (`sql/0042_migration_v2_accounting_and_rollback.sql`), and the durable source-identity ledger (`crm_migration_source_identities`, 112th `FORCE ROW LEVEL SECURITY` table) plus historical task `description` and `occurred_at` columns (`sql/0043_migration_v2_source_identity_and_task_fields.sql`).
- Older activities have no metadata. A recognized header and exactly one `: ` separator allow a later update for the same ticket to clear the hold. Multiple separators make the boundary between ID and subject ambiguous. Ambiguous or malformed escalations keep separate holds until they age out after 30 days. Do not infer IDs for a backfill. Resolving a hold does not resume a paused cadence.
- **`sql/schema.sql`** is the canonical, deterministic PostgreSQL 18 schema snapshot produced by `pg_dump --schema-only --no-owner --no-privileges` (stripped of volatile version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines).

Regenerate or check `sql/schema.sql` locally (after building `@archwayai/crm-db`):

```sh
# Regenerate sql/schema.sql from a fresh migrated PostgreSQL 18 scratch DB
pnpm db:schema:dump

# Fail if sql/schema.sql has drifted from sql/NNNN_*.sql migrations
pnpm db:schema:check
```

#### Saved sequence identifiers and historical enrollment

The database permits hyphens in `crm_sequence_templates.slug`. The API uses the stricter `crm_cadence_runs.cadence_slug` rule for saved sequences, `^[a-z][a-z0-9_]{1,62}$`. Start with a lowercase letter and use 2 to 63 lowercase letters, digits or underscores. A legacy template such as `intro-test` returns `422 INVALID_CADENCE_SLUG` on preview or enrollment until renamed.

Runs store the slug, without a template ID. For a saved template, an active or paused run for the same organization and person can match either its literal slug or its historical alias. For stored slugs, the SQL equivalent of the old client normalization is `left(rtrim(regexp_replace(slug, '-+', '_', 'g'), '_'), 62)`. Only a different, execution-compatible result contributes an alias. A unique alias such as `intro` for `intro_` prevents a second enrollment. A shared alias cannot identify a template. Archived and paused templates still count as owners.

For a matching open run, single enrollment returns HTTP 409 and batch preview and enrollment skip that person. The code is `ALREADY_ENROLLED` for a literal or unique alias match and `CADENCE_LEGACY_ALIAS_AMBIGUOUS` for a shared historical alias. Without an open alias run, distinct saved slugs remain separate. No lookup rewrites a stored run.

All insertion paths take a transaction advisory lock per organization, person and literal cadence slug. Saved enrollments also lock valid historical aliases. Batches acquire these locks in order before planning. A separate read at the default `READ COMMITTED` isolation level sees earlier commits. Detached requests return HTTP 409 on replay, MCP returns a tool error and playbook rules skip the duplicate. Completed and stopped runs do not block re-enrollment.

Use the [audit and guarded rename SQL](../deploy/DEPLOY.md#reconcile-saved-sequences-before-cutover) before cutover. Repeat this procedure per organization with writers and senders paused.

1. Find hyphenated slugs and conflicts between literal slugs and historical aliases. Establish ownership of each affected open run from enrollment records. Leave uncertain cases paused.
2. Choose a new slug that normalizes to itself. Reject any match to another template, another alias or an existing run. A blanket replacement of `-` with `_` can assign `intro-test` to an unrelated `intro_test`.
3. In one serializable transaction, update the template by organization, ID and old slug. Refresh `updated_at`. Move only confirmed active or paused runs by run ID and person. Preserve each run's ID, step, status and claims. Roll back on a row count mismatch or a duplicate.
4. Rerun the audit, update references and request new template previews.

### 6. Live PostgreSQL 18 Contract Verification Gate
The `workspace` job sets `CRM_REQUIRE_PG=1`. It checks privileges before other test files create cluster-wide logins.

#### Check database privileges

Build the DB workspace first. Set `CRM_TEST_DATABASE_URL` to the **existing target database** as its installer. If unset, the command uses `DATABASE_URL`. The installer must own the database and application objects and bypass forced RLS. The runtime login must be `crm_app`.

```sh
pnpm db:privileges:check
```

The check reads the supplied database on one connection in a PostgreSQL 18 read-only repeatable-read transaction. It compares catalog policy and exact bytes with `sql/privileges.json` and reports up to five differences.

For CI or local fixture tests, set `CRM_TEST_DATABASE_URL` to a trusted superuser URL on a clean disposable PostgreSQL 18 cluster without `crm_app`. Provisioning creates a database, runs migrations and login setup, probes future grants inside a rolled-back transaction and runs the check on that database. It then drops the database and login. The writer uses the same disposable setup. Run the package tests last. The first phase owns the canonical login exclusively. Later tests can leave it in place.

```sh
pnpm db:privileges:provision
CRM_REQUIRE_PG=1 pnpm --filter @archwayai/crm-db test
```

The manifest records the installer as `@creator`, the runtime login, memberships, object owners, grants, effective rights, RLS policies, triggers, routine settings and creator defaults. Each grant lists grantor, grantee, privilege and grant option in that order. The live tests compare fresh, replayed and adopted databases and exercise tenant isolation as `crm_app`.

After an intentional access change, review the policy in `scripts/db-privileges.mjs`, run `pnpm db:privileges:write`, inspect the JSON diff and rerun both checks. Only the write command updates the file.

#### Database bootstrap timing

On 2026-12-28, five fresh database installs on an already running PostgreSQL 18.7 server took **0.848012035 seconds** at the median. The runs took 1.078601954, 0.776829820, 0.848012035, 0.844358419 and 0.893134252 seconds in order. All five passed the catalog comparison.

The host ran Debian 13 on x86-64 with eight available CPUs and Node 26.14.0. The source was `3d59bfdd` plus this gate (24 migrations at that revision). The local cluster on port 55437 had an existing disposable login. Dependencies were built and caches were warm. Each run used a new database with no seed or network pulls. To repeat the procedure with the current installer, export the admin URL on a clean cluster without `crm_app`. Run this from the repository root. The timer starts before connecting and stops after database creation, all `43` migrations (`0001` through `0043`, `112` forced-RLS tables) and role setup. Catalog checks and cleanup follow each measurement.

```sh
node --input-type=module <<'JS'
import { withInstallation, snapshot, compare, baseline } from './scripts/db-privileges.mjs';
for (let i = 0; i < 5; i++) {
  const start = process.hrtime.bigint();
  await withInstallation(process.env.CRM_TEST_DATABASE_URL, async fixture => {
    const elapsed = process.hrtime.bigint() - start;
    compare(baseline(), await snapshot(fixture));
    console.log(Number(elapsed) / 1e9);
  });
}
JS
```

Full-stack Docker Compose cold and warm timings remain open on a Docker host. Time `./deploy/single-host/up.sh` without seed through API and worker readiness and the tenant smoke test.

On an isolated deployment, run these checks from the repository root after startup. Each command reads the service's own `DATABASE_URL` and verifies both login identities, committed writes, cross-tenant isolation, denied inserts and discovery. `runtime-smoke.mjs` checks active RLS for the current login with `row_security_active`. The privilege manifest checks that `FORCE ROW LEVEL SECURITY` applies to table owners. Each run commits two companies and two config revisions under fresh tenant IDs. Discovery returns at most 1,000 tenants. Use a stack below that limit.

```sh
set -e
compose() {
  docker compose --env-file "${CRM_ENV_FILE:-deploy/.env}" -f deploy/docker-compose.prod.yml "$@"
}
compose up -d --wait --wait-timeout 90 crm-api crm-worker
compose exec -T crm-api node packages/db/runtime-smoke.mjs crm_app
compose exec -T crm-worker node packages/db/runtime-smoke.mjs crm_app
```

Allow 45 seconds per proof. Confirm a successful worker tick in `compose logs crm-worker` and API health before recording a run.

Start cold with uncached images, build layers and empty project volumes. For the warm run, restart the stopped stack with the same images and initialized volumes. Use new tenant IDs each time.

#### Other live checks

- **`packages/db/test/schema-snapshot.test.mjs`:** Verifies **zero `sql/schema.sql` drift** and **100% `COMMENT ON TABLE` coverage**.
- **`packages/db/test/pg-contract-gate.test.mjs`:** Executes against a real PostgreSQL 18 instance using the actual `NOSUPERUSER NOBYPASSRLS` runtime role to verify:
  - **Catalog invariants:** 100% of tenant tables have `relrowsecurity = true` and `relforcerowsecurity = true`; 100% of active tenant policies call `(SELECT public.archway_org_id())` with zero raw `current_setting` regressions and zero duplicate policies; `public.archway_org_id()` is `STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog` with `PUBLIC` revoked; runtime role has zero privileges on `crm_schema_migrations`; zero naive `timestamp without time zone` columns; zero float money columns; 100% valid/ready indexes (`indisvalid AND indisready`); 100% `COMMENT ON TABLE` coverage; and PG18 `EXPLAIN` `InitPlan` hoisting.
  - **Behavioral isolation & pooling:** Multi-org isolation (`org-a` vs `org-b`), fail-closed missing/whitespace scope (`0` rows on `SELECT`, `42501` on `INSERT`), single-backend (`max: 1`) connection pool reuse (`org-a` to `org-b` to unscoped to rollback cleanup), safe same-org savepoint nesting, cross-org and read-only-to-read-write nesting refusals, strict scope-await before callback execution, client destruction on rollback failure, and non-destructive re-runs of `applyCrmMigrations()` + `sql/setup-app-role.sql`.
  - **Ledger integrity.** Pre-ledger adoption (`0001` through `0043`, `112` forced-RLS tables), checksum mismatch refusal, missing historical file refusal, out-of-order migration refusal, and concurrent advisory-locked migration runs.
