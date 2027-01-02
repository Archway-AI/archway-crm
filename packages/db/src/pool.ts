import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const MIGRATION_FILE_RE = /^(\d{4})_.+\.sql$/;

// Deterministic 64-bit (two int4) PostgreSQL advisory lock key for CRM migrations ('ARCH', 'CRMM').
const CRM_MIGRATION_LOCK_KEY_1 = 0x41524348;
const CRM_MIGRATION_LOCK_KEY_2 = 0x43524d4d;

// Historical migration 0018 iterates all public.crm_* tables to rewrite RLS policies using org_id,
// so public.crm_schema_migrations must be created immediately after 0018 on fresh/pre-0018 databases.
const LEGACY_WILDCARD_RLS_MIGRATION = '0018_v231_perf_indexes_and_rls_initplan.sql';

const LEDGER_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS public.crm_schema_migrations (
    filename text PRIMARY KEY,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT now()
  );
  COMMENT ON TABLE public.crm_schema_migrations IS
    'Durable SHA-256 migration ledger recording applied forward-only PostgreSQL migrations.';
  REVOKE ALL ON TABLE public.crm_schema_migrations FROM PUBLIC;
`;

// Read-only catalog probes for clean pre-ledger adoption of frozen historical migrations 0001..0023.
// Every probe uses to_regclass()/to_regprocedure() so partial schemas never raise relation errors.
const PRE_LEDGER_PROBES: ReadonlyArray<readonly [filename: string, predicateSql: string]> = [
  [
    '0001_init.sql',
    `to_regclass('public.crm_object_definitions') IS NOT NULL AND to_regclass('public.crm_config_revisions') IS NOT NULL`,
  ],
  ['0002_phase2_mail_portals.sql', `to_regclass('public.crm_bookings') IS NOT NULL`],
  ['0003_phase3_cadences.sql', `to_regclass('public.crm_cadence_runs') IS NOT NULL`],
  ['0004_phase4_scale_snapshots.sql', `to_regclass('public.crm_org_quotas') IS NOT NULL`],
  ['0005_agent_proposals_and_search.sql', `to_regclass('public.crm_agent_proposals') IS NOT NULL`],
  ['0006_state_of_the_art_crm.sql', `to_regclass('public.crm_playbook_runs') IS NOT NULL`],
  ['0007_multi_agent_coordination.sql', `to_regclass('public.crm_agent_runs') IS NOT NULL`],
  ['0008_oauth_sealed_vault.sql', `to_regclass('public.crm_oauth_states') IS NOT NULL`],
  ['0009_email_templates.sql', `to_regclass('public.crm_email_templates') IS NOT NULL`],
  ['0010_document_blobs.sql', `to_regclass('public.crm_document_blobs') IS NOT NULL`],
  ['0011_rbac_rules_widgets.sql', `to_regclass('public.crm_report_widgets') IS NOT NULL`],
  ['0012_deal_room_map_and_evals.sql', `to_regclass('public.crm_agent_eval_runs') IS NOT NULL`],
  [
    '0013_imap_caldav_vault_provider.sql',
    `to_regclass('public.crm_oauth_sealed_bindings') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid = to_regclass('public.crm_oauth_sealed_bindings')
        AND conname = 'crm_oauth_sealed_bindings_provider_check'
        AND pg_get_constraintdef(oid) LIKE '%imap_smtp%'
    )`,
  ],
  ['0014_notifications_and_sequences.sql', `to_regclass('public.crm_sequence_templates') IS NOT NULL`],
  [
    '0015_worker_heartbeats_and_org_discovery.sql',
    `to_regclass('public.crm_worker_heartbeats') IS NOT NULL AND to_regprocedure('public.crm_discover_active_orgs(integer)') IS NOT NULL`,
  ],
  ['0016_v22_ask_capture_inbox_collab.sql', `to_regclass('public.crm_inbox_thread_notes') IS NOT NULL`],
  ['0017_v23_kb_policies_exclusions_rules_prep.sql', `to_regclass('public.crm_meeting_preps') IS NOT NULL`],
  [
    '0018_v231_perf_indexes_and_rls_initplan.sql',
    `to_regclass('public.crm_account_memories_summary_trgm_idx') IS NOT NULL`,
  ],
  [
    '0019_v24_agent_platform_parity.sql',
    `to_regclass('public.crm_scim_users') IS NOT NULL AND to_regprocedure('public.crm_cosine_similarity(real[],real[])') IS NOT NULL`,
  ],
  [
    '0020_harden_definer_search_path_and_temp.sql',
    `EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'crm_discover_active_orgs'
        AND COALESCE(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, pg_temp']
    )`,
  ],
  [
    '0021_v25_pipeline_customization.sql',
    `to_regclass('public.crm_pipelines_single_active_default_uidx') IS NOT NULL`,
  ],
  [
    '0022_default_deny_agent_principals.sql',
    `to_regclass('public.crm_agent_principals') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid = to_regclass('public.crm_agent_principals')
        AND conname = 'crm_agent_principals_allowed_tools_check'
    )`,
  ],
  [
    '0023_table_comments.sql',
    `to_regclass('public.crm_config_revisions') IS NOT NULL
      AND to_regclass('public.crm_scim_users') IS NOT NULL
      AND pg_catalog.obj_description(to_regclass('public.crm_config_revisions'), 'pg_class') IS NOT NULL
      AND pg_catalog.obj_description(to_regclass('public.crm_scim_users'), 'pg_class') IS NOT NULL`,
  ],
];

const PRE_LEDGER_PROBE_MAP = new Map<string, string>(PRE_LEDGER_PROBES);

interface TxScopeState {
  nextSavepoint: number;
  poisoned: boolean;
  closed: boolean;
}

interface ActiveOrgScope {
  orgId: string;
  readOnly: boolean;
  client: PoolClient;
  txState: TxScopeState;
}

export interface OrgTxOptions {
  readOnly?: boolean;
  /**
   * Explicitly open a separate pooled connection/transaction instead of reusing
   * an enclosing org scope on the same pool.
   */
  isolated?: boolean;
}

export interface ApplyCrmMigrationsOptions {
  appRole?: string;
  appPassword?: string;
  /**
   * Optional directory containing ordered `NNNN_<name>.sql` migration files.
   * Defaults to the repository's `sql/` directory.
   */
  sqlDir?: string;
}

const orgScopeStore = new AsyncLocalStorage<Map<Pool, ActiveOrgScope>>();

/**
 * Runs a detached/background callback outside any enclosing `withOrgTx` transaction scope
 * so fire-and-forget tasks (such as event hooks or throttled metadata updates) acquire
 * their own pooled connections instead of contending on a caller's committing transaction client.
 */
export function runDetachedFromOrgScope<T>(fn: () => T): T {
  return orgScopeStore.run(new Map(), fn);
}

function getActiveOrgScope(pool: Pool, isolated?: boolean): ActiveOrgScope | undefined {
  if (isolated) return undefined;
  const active = orgScopeStore.getStore()?.get(pool);
  if (!active || active.txState.closed) return undefined;
  return active;
}

function getClientTxStatus(client: PoolClient): string | null {
  const fn = (client as unknown as { getTransactionStatus?: () => string | null }).getTransactionStatus;
  if (typeof fn !== 'function') return null;
  try {
    return fn.call(client);
  } catch {
    return null;
  }
}

function isClientTxUncertain(client: PoolClient): boolean {
  const status = getClientTxStatus(client);
  return status !== null && status !== 'I';
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'EPIPE' ||
      code === 'ETIMEDOUT' ||
      code.startsWith('08') ||
      code === '57P01' ||
      code === '57P02' ||
      code === '57P03'
    ) {
      return true;
    }
  }
  return /connection terminated|terminating connection|server closed the connection|broken pipe|socket hang up/i.test(
    err.message,
  );
}

function releaseClientSafely(client: PoolClient, destroy: boolean | Error): void {
  if (destroy instanceof Error) {
    client.release(destroy);
  } else if (destroy || isClientTxUncertain(client)) {
    client.release(true);
  } else {
    client.release();
  }
}

function assertSafeNestedScope(
  active: ActiveOrgScope,
  orgId: string,
  requireWritable: boolean,
): void {
  if (active.orgId !== orgId) {
    throw new Error(
      `Refusing nested cross-org scope transition from '${active.orgId}' to '${orgId}' on the same pool (pass { isolated: true } to open a separate transaction)`,
    );
  }
  if (requireWritable && active.readOnly) {
    throw new Error(
      `Refusing read-write org scope inside an active read-only transaction for '${orgId}'`,
    );
  }
}

export function resolveOrderedMigrationFiles(sqlDir: string = DEFAULT_SQL_DIR): string[] {
  const entries = readdirSync(sqlDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const migrationFiles: string[] = [];
  const seenPrefixes = new Map<string, string>();
  let prevSeq = 0;

  for (const file of entries) {
    if (!/^\d/.test(file)) continue;
    const match = MIGRATION_FILE_RE.exec(file);
    if (!match) {
      throw new Error(
        `Invalid SQL migration filename '${file}': expected 4-digit prefix NNNN_<name>.sql`,
      );
    }
    const prefix = match[1]!;
    const existing = seenPrefixes.get(prefix);
    if (existing) {
      throw new Error(
        `Duplicate SQL migration prefix '${prefix}': '${existing}' and '${file}'`,
      );
    }
    const seq = Number(prefix);
    if (seq <= prevSeq) {
      throw new Error(
        `SQL migration prefixes must be strictly ascending: '${file}' (${seq}) after ${String(prevSeq).padStart(4, '0')}`,
      );
    }
    seenPrefixes.set(prefix, file);
    prevSeq = seq;
    migrationFiles.push(file);
  }

  return migrationFiles;
}

export function createCrmPool(connectionString: string, extra: Omit<PoolConfig, 'connectionString'> = {}): Pool {
  return new Pool({
    connectionString,
    max: extra.max ?? 20,
    idleTimeoutMillis: extra.idleTimeoutMillis ?? 30_000,
    // Enable PostgreSQL wire-protocol pipelining (pg >= 8.23) so multi-command
    // tenant-scoped BEGIN + set_config + SELECT + COMMIT execute in 1 network RTT.
    pipeline: extra.pipeline ?? true,
    ...extra,
  });
}

export async function assertNonPrivilegedRuntimeRole(pool: Pool): Promise<{ role: string }> {
  const res = await pool.query<{
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(`
    SELECT current_user, r.rolsuper, r.rolbypassrls
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = current_user
  `);
  const row = res.rows[0];
  if (!row) throw new Error('Unable to inspect current PostgreSQL role');
  if (row.rolsuper || row.rolbypassrls) {
    throw new Error(
      `Refusing to start runtime with privileged PostgreSQL role '${row.current_user}' (rolsuper=${row.rolsuper}, rolbypassrls=${row.rolbypassrls}). Connect as least-privilege crm_app.`,
    );
  }
  return { role: row.current_user };
}

/**
 * Executes a tenant-scoped transaction under Postgres 18 FORCE RLS.
 * Validates `orgId` strictly against `ORG_ID_RE` (ASCII alphanumerics, `_`, `-` only),
 * strictly awaits `BEGIN [READ ONLY]` + transaction-local `set_config('app.org_id', ..., true)`
 * BEFORE invoking `fn(client)`, supports safe same-org savepoint nesting while refusing
 * accidental cross-org or read-only->read-write nesting, and destroys the pooled client
 * if `ROLLBACK` fails or transaction state is uncertain.
 */
export async function withOrgTx<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
  opts: OrgTxOptions = {},
): Promise<T> {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid org_id '${orgId}'`);
  }

  const parentScopes = orgScopeStore.getStore();
  const active = getActiveOrgScope(pool, opts.isolated);
  if (active) {
    assertSafeNestedScope(active, orgId, !opts.readOnly);
    const sp = `archway_org_sp_${++active.txState.nextSavepoint}`;
    await active.client.query(`SAVEPOINT ${sp}`);
    const nestedScopes = new Map(parentScopes);
    nestedScopes.set(pool, {
      orgId,
      readOnly: active.readOnly || Boolean(opts.readOnly),
      client: active.client,
      txState: active.txState,
    });
    try {
      const out = await orgScopeStore.run(nestedScopes, () => fn(active.client));
      await active.client.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      try {
        await active.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await active.client.query(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        active.txState.poisoned = true;
      }
      throw err;
    }
  }

  const client = await pool.connect();
  const beginSql = opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN';
  const txState: TxScopeState = { nextSavepoint: 0, poisoned: false, closed: false };
  let beginStarted = false;
  let txOpen = false;
  let destroyClient: boolean | Error = false;

  try {
    beginStarted = true;
    await client.query(`${beginSql}; SELECT set_config('app.org_id', '${orgId}', true)`);
    txOpen = true;

    const childScopes = new Map(parentScopes);
    childScopes.set(pool, {
      orgId,
      readOnly: Boolean(opts.readOnly),
      client,
      txState,
    });

    let out: T;
    try {
      out = await orgScopeStore.run(childScopes, () => fn(client));
    } finally {
      // Detach immediately once the callback exits so any un-awaited promises
      // that inherited this AsyncLocalStorage context cannot reuse `client`
      // while it is committing, rolling back, or released back to the pool.
      txState.closed = true;
    }
    if (txState.poisoned) {
      throw new Error(`Transaction state poisoned during nested savepoint cleanup for '${orgId}'`);
    }
    await client.query('COMMIT');
    txOpen = false;
    return out;
  } catch (err) {
    txState.closed = true;
    if (!txOpen && beginStarted) {
      // Scope establishment failed; attempt best-effort cleanup and never return this client to the pool.
      await client.query('ROLLBACK').catch(() => {});
      destroyClient = err instanceof Error ? err : true;
    } else if (txOpen || txState.poisoned || isClientTxUncertain(client) || isConnectionError(err)) {
      if (isConnectionError(err)) {
        destroyClient = err instanceof Error ? err : true;
      } else if (getClientTxStatus(client) === 'I' && !txState.poisoned) {
        txOpen = false;
      } else {
        try {
          await client.query('ROLLBACK');
          txOpen = false;
        } catch (rollbackErr) {
          destroyClient = rollbackErr instanceof Error ? rollbackErr : true;
        }
      }
      if (!destroyClient && (txState.poisoned || isClientTxUncertain(client))) {
        destroyClient = err instanceof Error ? err : true;
      }
    }
    throw err;
  } finally {
    if (!destroyClient && (txOpen || txState.poisoned)) {
      destroyClient = true;
    }
    releaseClientSafely(client, destroyClient);
  }
}

export const withOrgScope = withOrgTx;

export function withOrgRead<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withOrgTx(pool, orgId, fn, { readOnly: true });
}

/**
 * Single-statement tenant-scoped read executing BEGIN READ ONLY + set_config +
 * parameterized SELECT + COMMIT in ONE single pipelined TCP round-trip while
 * preserving strict Postgres 18 FORCE RLS isolation and parameterized inputs.
 */
export async function withOrgReadQuery<R extends QueryResultRow = Record<string, unknown>>(
  pool: Pool,
  orgId: string,
  sql: string,
  values?: unknown[],
  opts: { statementTimeoutMs?: number } = {},
): Promise<QueryResult<R>> {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid org_id '${orgId}'`);
  }
  const hasTimeout =
    Boolean(opts.statementTimeoutMs) &&
    Number.isInteger(opts.statementTimeoutMs) &&
    (opts.statementTimeoutMs as number) > 0;

  const active = getActiveOrgScope(pool);
  if (active) {
    assertSafeNestedScope(active, orgId, false);
    if (!hasTimeout) {
      return values !== undefined
        ? active.client.query<R>(sql, values)
        : active.client.query<R>(sql);
    }
    const prevRes = await active.client.query<{ prev: string }>(
      `SELECT current_setting('statement_timeout') AS prev`,
    );
    const prevTimeout = prevRes.rows[0]?.prev ?? '0';
    const sp = `archway_org_sp_${++active.txState.nextSavepoint}`;
    await active.client.query(`SAVEPOINT ${sp}`);
    try {
      await active.client.query(`SET LOCAL statement_timeout = ${opts.statementTimeoutMs}`);
      const res =
        values !== undefined
          ? await active.client.query<R>(sql, values)
          : await active.client.query<R>(sql);
      await active.client.query(`SELECT set_config('statement_timeout', $1, true)`, [prevTimeout]);
      await active.client.query(`RELEASE SAVEPOINT ${sp}`);
      return res;
    } catch (err) {
      try {
        await active.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await active.client.query(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        active.txState.poisoned = true;
      }
      throw err;
    }
  }

  const timeoutClause = hasTimeout ? `; SET LOCAL statement_timeout = ${opts.statementTimeoutMs}` : '';
  const client = await pool.connect();
  let destroyClient: boolean | Error = false;
  try {
    const pBegin = client.query(
      `BEGIN READ ONLY; SELECT set_config('app.org_id', '${orgId}', true)${timeoutClause}`,
    );
    const pQuery = values !== undefined ? client.query<R>(sql, values) : client.query<R>(sql);
    const pCommit = client.query('COMMIT');
    const [rBegin, rQuery, rCommit] = await Promise.allSettled([pBegin, pQuery, pCommit]);
    if (rBegin.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      destroyClient = rBegin.reason instanceof Error ? rBegin.reason : true;
      throw rBegin.reason;
    }
    if (rQuery.status === 'rejected') {
      if (isConnectionError(rQuery.reason)) {
        destroyClient = rQuery.reason instanceof Error ? rQuery.reason : true;
      } else if (rCommit.status === 'rejected' || isClientTxUncertain(client)) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          destroyClient = rollbackErr instanceof Error ? rollbackErr : true;
        }
        if (!destroyClient && (rCommit.status === 'rejected' || isClientTxUncertain(client))) {
          destroyClient = rCommit.status === 'rejected' && rCommit.reason instanceof Error ? rCommit.reason : true;
        }
      }
      throw rQuery.reason;
    }
    if (rCommit.status === 'rejected') {
      if (isConnectionError(rCommit.reason)) {
        destroyClient = rCommit.reason instanceof Error ? rCommit.reason : true;
      } else if (getClientTxStatus(client) !== 'I') {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          destroyClient = rollbackErr instanceof Error ? rollbackErr : true;
        }
      }
      if (!destroyClient && isClientTxUncertain(client)) {
        destroyClient = rCommit.reason instanceof Error ? rCommit.reason : true;
      }
      throw rCommit.reason;
    }
    return rQuery.value;
  } finally {
    releaseClientSafely(client, destroyClient);
  }
}

/**
 * Single-statement tenant-scoped read-write query executing BEGIN + set_config +
 * parameterized statement (for example a writable CTE) + COMMIT in ONE single
 * pipelined TCP round-trip while preserving Postgres 18 FORCE RLS isolation.
 */
export async function withOrgWriteQuery<R extends QueryResultRow = Record<string, unknown>>(
  pool: Pool,
  orgId: string,
  sql: string,
  values?: unknown[],
): Promise<QueryResult<R>> {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid org_id '${orgId}'`);
  }

  const active = getActiveOrgScope(pool);
  if (active) {
    assertSafeNestedScope(active, orgId, true);
    return values !== undefined
      ? active.client.query<R>(sql, values)
      : active.client.query<R>(sql);
  }

  const client = await pool.connect();
  let destroyClient: boolean | Error = false;
  try {
    const pBegin = client.query(`BEGIN; SELECT set_config('app.org_id', '${orgId}', true)`);
    const pQuery = values !== undefined ? client.query<R>(sql, values) : client.query<R>(sql);
    const pCommit = client.query('COMMIT');
    const [rBegin, rQuery, rCommit] = await Promise.allSettled([pBegin, pQuery, pCommit]);
    if (rBegin.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      destroyClient = rBegin.reason instanceof Error ? rBegin.reason : true;
      throw rBegin.reason;
    }
    if (rQuery.status === 'rejected') {
      if (isConnectionError(rQuery.reason)) {
        destroyClient = rQuery.reason instanceof Error ? rQuery.reason : true;
      } else if (rCommit.status === 'rejected' || isClientTxUncertain(client)) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          destroyClient = rollbackErr instanceof Error ? rollbackErr : true;
        }
        if (!destroyClient && (rCommit.status === 'rejected' || isClientTxUncertain(client))) {
          destroyClient = rCommit.status === 'rejected' && rCommit.reason instanceof Error ? rCommit.reason : true;
        }
      }
      throw rQuery.reason;
    }
    if (rCommit.status === 'rejected') {
      if (isConnectionError(rCommit.reason)) {
        destroyClient = rCommit.reason instanceof Error ? rCommit.reason : true;
      } else if (getClientTxStatus(client) !== 'I') {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          destroyClient = rollbackErr instanceof Error ? rollbackErr : true;
        }
      }
      if (!destroyClient && isClientTxUncertain(client)) {
        destroyClient = rCommit.reason instanceof Error ? rCommit.reason : true;
      }
      throw rCommit.reason;
    }
    return rQuery.value;
  } finally {
    releaseClientSafely(client, destroyClient);
  }
}

interface DiskMigration {
  filename: string;
  sql: string;
  sha256: string;
}

async function runAtomicMigrationTx(
  client: PoolClient,
  fn: () => Promise<void>,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await fn();
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Caller inspects transaction state and destroys the client if uncertain.
    }
    throw err;
  }
}

async function recordMigrations(
  client: PoolClient,
  migrations: ReadonlyArray<DiskMigration>,
): Promise<void> {
  if (migrations.length === 0) return;
  await client.query(
    `INSERT INTO public.crm_schema_migrations (filename, sha256)
     SELECT u.filename, u.sha256
     FROM unnest($1::text[], $2::text[]) AS u(filename, sha256)`,
    [migrations.map((m) => m.filename), migrations.map((m) => m.sha256)],
  );
}

async function probePreLedgerAdoptedPrefix(
  client: PoolClient,
  diskMigrations: ReadonlyArray<DiskMigration>,
): Promise<number> {
  const existingRes = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('public.crm_object_definitions') IS NOT NULL AS exists`,
  );
  if (!existingRes.rows[0]?.exists) {
    return 0;
  }

  const probes: Array<{ idx: number; predicateSql: string }> = [];
  for (let i = 0; i < diskMigrations.length; i += 1) {
    const predicateSql = PRE_LEDGER_PROBE_MAP.get(diskMigrations[i]!.filename);
    if (!predicateSql) break;
    probes.push({ idx: i, predicateSql });
  }
  if (probes.length === 0) {
    return 0;
  }

  const valuesSql = probes.map((p) => `(${p.idx}, (${p.predicateSql}))`).join(', ');
  const probeRes = await client.query<{ idx: number; applied: boolean }>(
    `SELECT idx, applied FROM (VALUES ${valuesSql}) AS p(idx, applied) ORDER BY idx ASC`,
  );

  let adoptedCount = 0;
  for (const row of probeRes.rows) {
    if (!row.applied) break;
    adoptedCount += 1;
  }
  return adoptedCount;
}

/**
 * Applies ordered `sql/NNNN_*.sql` migrations under a PostgreSQL session advisory lock
 * using the durable `public.crm_schema_migrations` SHA-256 ledger.
 *
 * - Refuses checksum mismatches on already-recorded migrations (immutable history).
 * - Refuses missing historical files that were previously recorded in the ledger.
 * - Refuses out-of-order unrecorded migrations predating an already-applied migration.
 * - Cleanly adopts pre-ledger databases where `crm_object_definitions` already exists,
 *   applying only missing/new migrations and recording SHA-256 checksums so historical
 *   migrations such as `0001_init.sql` are never blindly replayed.
 * - Runs `sql/setup-app-role.sql` separately and idempotently when `opts.appPassword` is given.
 */
export async function applyCrmMigrations(
  adminPool: Pool,
  opts: ApplyCrmMigrationsOptions = {},
): Promise<void> {
  const sqlDir = opts.sqlDir ?? DEFAULT_SQL_DIR;
  const migrationFiles = resolveOrderedMigrationFiles(sqlDir);
  const diskMigrations: DiskMigration[] = migrationFiles.map((filename) => {
    const sql = readFileSync(path.join(sqlDir, filename), 'utf8');
    const sha256 = createHash('sha256').update(sql, 'utf8').digest('hex');
    return { filename, sql, sha256 };
  });
  const diskByName = new Map(diskMigrations.map((m) => [m.filename, m]));

  const client = await adminPool.connect();
  let lockHeld = false;
  let destroyClient: boolean | Error = false;

  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [
      CRM_MIGRATION_LOCK_KEY_1,
      CRM_MIGRATION_LOCK_KEY_2,
    ]);
    lockHeld = true;

    const ledgerRes = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.crm_schema_migrations') IS NOT NULL AS exists`,
    );
    const ledgerExists = Boolean(ledgerRes.rows[0]?.exists);

    let pendingMigrations: DiskMigration[];

    if (ledgerExists) {
      const recordedRes = await client.query<{ filename: string; sha256: string }>(
        `SELECT filename, sha256 FROM public.crm_schema_migrations ORDER BY filename ASC`,
      );
      const recordedMap = new Map<string, string>();
      let maxRecorded: string | null = null;

      for (const row of recordedRes.rows) {
        const disk = diskByName.get(row.filename);
        if (!disk) {
          throw new Error(
            `Migration ledger integrity error: recorded migration '${row.filename}' is missing from ${sqlDir}`,
          );
        }
        if (disk.sha256 !== row.sha256) {
          throw new Error(
            `Migration ledger checksum mismatch for '${row.filename}': recorded=${row.sha256}, disk=${disk.sha256}`,
          );
        }
        recordedMap.set(row.filename, row.sha256);
        maxRecorded = row.filename;
      }

      pendingMigrations = [];
      for (const m of diskMigrations) {
        if (recordedMap.has(m.filename)) continue;
        if (maxRecorded !== null && m.filename < maxRecorded) {
          throw new Error(
            `Migration ledger integrity error: refusing out-of-order migration '${m.filename}' predating recorded '${maxRecorded}'`,
          );
        }
        pendingMigrations.push(m);
      }
    } else {
      const adoptedCount = await probePreLedgerAdoptedPrefix(client, diskMigrations);
      const idx0018 = diskMigrations.findIndex((m) => m.filename === LEGACY_WILDCARD_RLS_MIGRATION);

      if (idx0018 >= adoptedCount) {
        // Fresh DB or pre-0018 DB: run migrations through 0018 BEFORE creating crm_schema_migrations
        // because frozen 0018_v231_perf_indexes_and_rls_initplan.sql iterates public.crm_* expecting org_id.
        await runAtomicMigrationTx(client, async () => {
          for (let i = adoptedCount; i <= idx0018; i += 1) {
            // db-loop-ok: ordered bootstrap DDL replay 0001..0018 requires sequential statement boundaries and error locality (expires 2099-12-31, approved-by archway-maintainers)
            await client.query(diskMigrations[i]!.sql);
          }
          await client.query(LEDGER_TABLE_DDL);
          await recordMigrations(client, diskMigrations.slice(0, idx0018 + 1));
        });
        pendingMigrations = diskMigrations.slice(idx0018 + 1);
      } else {
        // Pre-ledger DB already at >= 0018 (or a custom migration fixture without 0018).
        await runAtomicMigrationTx(client, async () => {
          await client.query(LEDGER_TABLE_DDL);
          if (adoptedCount > 0) {
            await recordMigrations(client, diskMigrations.slice(0, adoptedCount));
          }
        });
        pendingMigrations = diskMigrations.slice(adoptedCount);
      }
    }

    for (const m of pendingMigrations) {
      await runAtomicMigrationTx(client, async () => {
        await client.query(m.sql);
        await recordMigrations(client, [m]);
      });
    }

    if (opts.appPassword) {
      const roleSqlPath = fileURLToPath(new URL('../../../sql/setup-app-role.sql', import.meta.url));
      const roleSql = readFileSync(roleSqlPath, 'utf8');
      await runAtomicMigrationTx(client, async () => {
        if (opts.appRole) {
          await client.query(`SELECT set_config('crm.app_role', $1, true)`, [opts.appRole]);
        }
        await client.query(`SELECT set_config('crm.app_password', $1, true)`, [opts.appPassword]);
        await client.query(roleSql);
      });
    }
  } catch (err) {
    if (isClientTxUncertain(client) || isConnectionError(err)) {
      destroyClient = err instanceof Error ? err : true;
    }
    throw err;
  } finally {
    if (lockHeld && !destroyClient) {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [
          CRM_MIGRATION_LOCK_KEY_1,
          CRM_MIGRATION_LOCK_KEY_2,
        ]);
      } catch (unlockErr) {
        destroyClient = unlockErr instanceof Error ? unlockErr : true;
      }
    }
    releaseClientSafely(client, destroyClient);
  }
}
