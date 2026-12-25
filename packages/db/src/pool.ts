import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const MIGRATION_FILE_RE = /^(\d{4})_.+\.sql$/;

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
 * then combines `BEGIN` + transaction-local `set_config('app.org_id', ..., true)` into
 * a single wire round-trip so every tenant query saves 1 full RTT while preserving
 * strict transaction-scoped RLS isolation.
 */
export async function withOrgTx<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
  opts: { readOnly?: boolean } = {},
): Promise<T> {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid org_id '${orgId}'`);
  }
  const client = await pool.connect();
  const beginSql = opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN';
  // Pipeline BEGIN + set_config onto the wire immediately without blocking fn(client)
  // so fn's first query travels in the same TCP burst when pipeline mode is enabled.
  const pBegin = client.query(`${beginSql}; SELECT set_config('app.org_id', '${orgId}', true)`);
  pBegin.catch(() => {});
  try {
    const out = await fn(client);
    await pBegin;
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await pBegin.catch(() => {});
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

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
  const timeoutClause =
    opts.statementTimeoutMs && Number.isInteger(opts.statementTimeoutMs) && opts.statementTimeoutMs > 0
      ? `; SET LOCAL statement_timeout = ${opts.statementTimeoutMs}`
      : '';
  const client = await pool.connect();
  try {
    const pBegin = client.query(
      `BEGIN READ ONLY; SELECT set_config('app.org_id', '${orgId}', true)${timeoutClause}`,
    );
    const pQuery = values !== undefined ? client.query<R>(sql, values) : client.query<R>(sql);
    const pCommit = client.query('COMMIT');
    const [rBegin, rQuery, rCommit] = await Promise.allSettled([pBegin, pQuery, pCommit]);
    if (rBegin.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      throw rBegin.reason;
    }
    if (rQuery.status === 'rejected') {
      const txStatus = (client as unknown as { getTransactionStatus?: () => string | null }).getTransactionStatus?.();
      if (txStatus && txStatus !== 'I') {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw rQuery.reason;
    }
    if (rCommit.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      throw rCommit.reason;
    }
    return rQuery.value;
  } finally {
    client.release();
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
  const client = await pool.connect();
  try {
    const pBegin = client.query(`BEGIN; SELECT set_config('app.org_id', '${orgId}', true)`);
    const pQuery = values !== undefined ? client.query<R>(sql, values) : client.query<R>(sql);
    const pCommit = client.query('COMMIT');
    const [rBegin, rQuery, rCommit] = await Promise.allSettled([pBegin, pQuery, pCommit]);
    if (rBegin.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      throw rBegin.reason;
    }
    if (rQuery.status === 'rejected') {
      const txStatus = (client as unknown as { getTransactionStatus?: () => string | null }).getTransactionStatus?.();
      if (txStatus && txStatus !== 'I') {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw rQuery.reason;
    }
    if (rCommit.status === 'rejected') {
      await client.query('ROLLBACK').catch(() => {});
      throw rCommit.reason;
    }
    return rQuery.value;
  } finally {
    client.release();
  }
}

export async function applyCrmMigrations(
  adminPool: Pool,
  opts: { appRole?: string; appPassword?: string } = {},
): Promise<void> {
  const migrationFiles = resolveOrderedMigrationFiles(DEFAULT_SQL_DIR);
  for (const file of migrationFiles) {
    const sql = readFileSync(path.join(DEFAULT_SQL_DIR, file), 'utf8');
    await adminPool.query(sql);
  }

  if (opts.appPassword) {
    const roleSqlPath = fileURLToPath(new URL('../../../sql/setup-app-role.sql', import.meta.url));
    const roleSql = readFileSync(roleSqlPath, 'utf8');
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      if (opts.appRole) {
        await client.query(`SELECT set_config('crm.app_role', $1, true)`, [opts.appRole]);
      }
      await client.query(`SELECT set_config('crm.app_password', $1, true)`, [opts.appPassword]);
      await client.query(roleSql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
