import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function createCrmPool(connectionString: string, extra: Omit<PoolConfig, 'connectionString'> = {}): Pool {
  return new Pool({
    connectionString,
    max: extra.max ?? 10,
    idleTimeoutMillis: extra.idleTimeoutMillis ?? 30_000,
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

export async function withOrgTx<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid org_id '${orgId}'`);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function applyCrmMigrations(
  adminPool: Pool,
  opts: { appRole?: string; appPassword?: string } = {},
): Promise<void> {
  const sqlDir = fileURLToPath(new URL('../../../sql', import.meta.url));
  const migrationFiles = readdirSync(sqlDir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  for (const file of migrationFiles) {
    const sql = readFileSync(path.join(sqlDir, file), 'utf8');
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
