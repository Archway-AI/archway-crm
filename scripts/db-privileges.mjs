#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCrmMigrations, createCrmPool } from '../packages/db/dist/index.js';

const sql = new URL('../sql/', import.meta.url);
const file = new URL('privileges.json', sql);
// Keep each expanded ACL entry on one line.
export const serialize = value => JSON.stringify(value, null, 2).replace(
  /\[\n +("(?:[^"\\]|\\.)*"),\n +("(?:[^"\\]|\\.)*"),\n +("[A-Z]+"),\n +(true|false)\n +\]/g,
  '[$1, $2, $3, $4]',
) + '\n';
export const baseline = () => JSON.parse(readFileSync(file, 'utf8'));

export async function withInstallation(adminUrl, run, adopted = false) {
  const server = createCrmPool(adminUrl, { pipeline: false });
  const db = 'crm_priv_' + randomBytes(10).toString('hex');
  const options = { appRole: app, appPassword: randomBytes(24).toString('hex') };
  let pool;
  let createdRole = false;
  try {
    const { rows: [info] } = await server.query(`
      SELECT current_user AS owner, current_setting('server_version_num')::int / 10000 AS major,
             EXISTS (SELECT FROM pg_roles WHERE rolname = 'crm_app') AS existing`);
    assert.equal(info.major, 18);
    assert.notEqual(info.owner, app);
    assert.ok(![creator, 'PUBLIC', 'pg_database_owner'].includes(info.owner));
    if (info.existing && process.env.CRM_DISPOSABLE_PG !== '1') {
      throw Error('Use a clean PostgreSQL 18 test cluster. Setup resets the crm_app password.');
    }
    await server.query(`CREATE DATABASE ${db}`);
    const url = new URL(adminUrl);
    url.pathname = '/' + db;
    pool = createCrmPool(url.href, { pipeline: false });
    if (adopted) {
      const files = readdirSync(sql).filter(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) <= 23).sort();
      assert.equal(files.length, 23);
      for (const name of files) await pool.query(readFileSync(new URL(name, sql), 'utf8'));
    }
    if (!info.existing) {
      await server.query('CREATE ROLE crm_app NOLOGIN');
      createdRole = true;
    }
    await applyCrmMigrations(pool, options);
    url.username = app;
    url.password = options.appPassword;
    return await run({ pool, options, role: app, owner: info.owner, appUrl: url.href });
  } finally {
    try {
      if (pool) {
        await pool.end();
        await server.query(`DROP DATABASE ${db} WITH (FORCE)`);
      }
      if (createdRole) await server.query('DROP ROLE crm_app');
    } finally {
      await server.end();
    }
  }
}

const rights = {
  database: ['CONNECT', 'CREATE', 'TEMPORARY'],
  schemas: ['CREATE', 'USAGE'],
  tables: ['DELETE', 'INSERT', 'MAINTAIN', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'],
  sequences: ['SELECT', 'UPDATE', 'USAGE'],
  routines: ['EXECUTE'],
};

function applicationObject(catalog, alias) {
  return `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = '${catalog}'::regclass
                    AND d.objid = ${alias}.oid AND d.deptype = 'e')`;
}

const relations = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p','v','m','f','S') AND ${applicationObject('pg_class', 'c')}`;

const inventory = {
  database: `SELECT 'database' AS key, oid, datdba AS owner, datacl AS acl, 'd' AS kind
    FROM pg_database WHERE datname = current_database()`,
  schemas: `SELECT nspname AS key, oid, nspowner AS owner, nspacl AS acl, 'n' AS kind
    FROM pg_namespace n WHERE ${applicationObject('pg_namespace', 'n')}`,
  tables: `SELECT format('%I.%I', nspname, relname) AS key, c.oid, relowner AS owner,
    relacl AS acl, 'r' AS kind, relkind, relispartition, reloptions, relrowsecurity, relforcerowsecurity,
    ARRAY(SELECT json_build_array(polname, polcmd, polpermissive,
      ARRAY(SELECT CASE WHEN r=0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END FROM unnest(polroles) r ORDER BY pg_get_userbyid(r) COLLATE "C"),
      pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid))
      FROM pg_policy WHERE polrelid=c.oid ORDER BY polname COLLATE "C") AS policies,
    ARRAY(SELECT json_build_array(tgenabled, pg_get_triggerdef(t.oid))
      FROM pg_trigger t WHERE tgrelid=c.oid AND NOT tgisinternal ORDER BY tgname COLLATE "C") AS triggers
    ${relations} AND relkind <> 'S'`,
  sequences: `SELECT format('%I.%I', nspname, relname) AS key, c.oid, relowner AS owner,
    relacl AS acl, 's' AS kind ${relations} AND relkind = 'S'`,
  routines: `SELECT format('%I.%I(%s)', nspname, proname, oidvectortypes(proargtypes)) AS key,
    p.oid, proowner AS owner, proacl AS acl, 'f' AS kind, prokind, prosecdef, proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${applicationObject('pg_proc', 'p')}`,
  columns: `SELECT format('%I.%I.%I', nspname, relname, attname) AS key, c.oid, relowner AS owner,
    attacl AS acl, 'c' AS kind, attnum FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE attnum>0 AND NOT attisdropped
    AND attacl IS NOT NULL AND ${applicationObject('pg_class', 'c')}`,
  defaults: `SELECT format('%s/%s/%s', pg_get_userbyid(defaclrole), coalesce(nspname,'*'), defaclobjtype) AS key,
    a.oid, defaclrole AS owner, defaclacl AS acl, defaclobjtype AS kind
    FROM pg_default_acl a LEFT JOIN pg_namespace n ON n.oid=defaclnamespace`,
};

function catalogQuery(group) {
  const check = { columns: 'column', schemas: 'schema', tables: 'table', sequences: 'sequence', routines: 'function' }[group] ?? group;
  const effective = user => group === 'defaults' ? 'NULL' : `ARRAY(
    SELECT priv FROM unnest($2::text[]) priv
    WHERE has_${check}_privilege(${user}::name, o.oid, ${group === 'columns' ? 'attnum,' : ''} priv)
    ORDER BY priv COLLATE "C")`;
  return `SELECT key, (to_jsonb(o) - ARRAY['oid','acl','owner','key','attnum']) ||
    jsonb_build_object('owner', pg_get_userbyid(owner), 'implicit', acl IS NULL,
      'effective', ${effective('$1')}, 'public', ${effective("'public'")}, 'grants', (
        SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(grantor),
          CASE WHEN grantee<>0 THEN pg_get_userbyid(grantee) END,
          privilege_type, is_grantable))
        FROM aclexplode(coalesce(acl, acldefault(kind::"char", owner)))))
    AS value FROM (${inventory[group]}) o ORDER BY key COLLATE "C"`;
}

export async function capture(client, { owner, role }) {
  await client.query('SET LOCAL search_path = pg_catalog');
  const rows = async (query, args = [role]) => (await client.query(query, args)).rows;
  const [flags] = await rows(`SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole,
    rolreplication, rolinherit FROM pg_roles WHERE rolname=$1`);
  const memberships = await rows(`SELECT roleid::regrole::text AS target, grantor::regrole::text AS grantor,
    admin_option, inherit_option, set_option FROM pg_auth_members WHERE member=$1::regrole ORDER BY roleid::regrole::text COLLATE "C", grantor::regrole::text COLLATE "C"`);
  const access = await rows(`SELECT rolname,
    pg_has_role($1::name,oid,'MEMBER') AS member, pg_has_role($1::name,oid,'USAGE') AS usage,
    pg_has_role($1::name,oid,'SET') AS set_role FROM pg_roles WHERE rolname<>$1
    AND (pg_has_role($1::name,oid,'MEMBER') OR pg_has_role($1::name,oid,'USAGE') OR pg_has_role($1::name,oid,'SET'))
    ORDER BY rolname COLLATE "C"`);
  const manifest = { version: 1, role: flags, memberships, access };
  const [creatorFlags] = await rows(`SELECT rolsuper OR rolbypassrls AS bypass
    FROM pg_roles WHERE rolname = $1`, [owner]);
  manifest.creatorBypassesRls = creatorFlags.bypass;
  const normalize = name => {
    if (name === creator || name === 'PUBLIC') throw Error('Ambiguous role name in ACL');
    return name === owner ? creator : name;
  };
  for (const group of Object.keys(inventory)) {
    const records = await rows(catalogQuery(group), group === 'defaults' ? [] :
      [role, rights[group] ?? ['SELECT','INSERT','UPDATE','REFERENCES']]);
    manifest[group] = {};
    for (const { key, value } of records) {
      value.owner = normalize(value.owner);
      value.grants = (value.grants ?? []).map(([from, to, privilege, option]) =>
        [normalize(from), to === null ? 'PUBLIC' : normalize(to), privilege, option]).sort();
      const name = group === 'defaults' && key.startsWith(owner + '/') ? '@creator' + key.slice(owner.length) : key;
      assert.ok(!Object.hasOwn(manifest[group], name), 'Duplicate catalog identity ' + name);
      manifest[group][name] = value;
    }
  }
  return manifest;
}

async function probeDefaults(client, role) {
  await client.query('CREATE TABLE public.future_table (id integer)');
  await client.query('CREATE SEQUENCE public.future_sequence');
  await client.query('CREATE FUNCTION public.future_function() RETURNS int LANGUAGE sql AS $$SELECT 1$$');
  const privileges = { table: rights.tables, sequence: rights.sequences, function: rights.routines };
  for (const [kind, name, allowed] of [
    ['table', 'public.future_table', []],
    ['sequence', 'public.future_sequence', ['SELECT', 'USAGE']],
    ['function', 'public.future_function()', ['EXECUTE']],
  ]) {
    const { rows } = await client.query(`
      SELECT privilege FROM unnest($2::text[]) privilege
      WHERE has_${kind}_privilege($1::name, $3::text, privilege)
      ORDER BY privilege COLLATE "C"`, [role, privileges[kind], name]);
    assert.deepEqual(rows.map(row => row.privilege), allowed, 'defaults.' + name);
  }
}

export async function snapshot(fixture) {
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const result = await capture(client, fixture);
    await probeDefaults(client, fixture.role);
    return result;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

const creator = '@creator';
const app = 'crm_app';
const ledger = 'public.crm_schema_migrations';
const appendOnly = ['public.crm_audit_events', 'public.crm_config_revisions'];

function requireAccess(path, object, allowed, owner, ownerRights) {
  assert.equal(object.owner, owner, path + '.owner');
  assert.deepEqual(object.effective, allowed, path + '.effective');
  const shared = path === 'database' || path === 'schemas.public';
  assert.deepEqual(object.public, shared ? allowed : [], path + '.public');
  const grants = [
    ...ownerRights.map(p => [owner, owner, p, false]),
    ...allowed.map(p => [owner, app, p, false]),
  ];
  if (shared) grants.push([owner, 'PUBLIC', allowed[0], false]);
  assert.deepEqual(object.grants, grants.sort(), path + '.grants');
}

function enforce(m) {
  assert.equal(m.version, 1);
  assert.equal(m.creatorBypassesRls, true, 'discovery owner must bypass forced RLS');
  assert.deepEqual(m.role, {
    rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false,
    rolcreaterole: false, rolreplication: false, rolinherit: true,
  }, 'role');
  for (const key of ['memberships', 'access', 'columns', 'sequences']) {
    assert.deepEqual(m[key], ['memberships', 'access'].includes(key) ? [] : {}, key);
  }
  assert.deepEqual(Object.keys(m.database), ['database']);
  requireAccess('database', m.database.database, ['CONNECT'], creator, rights.database);
  assert.deepEqual(Object.keys(m.schemas), ['public']);
  requireAccess('schemas.public', m.schemas.public, ['USAGE'], 'pg_database_owner', rights.schemas);
  assert.deepEqual(m.defaults, {
    '@creator/public/S': {
      kind: 'S', owner: creator, implicit: false, effective: null, public: null,
      grants: [[creator, app, 'SELECT', false], [creator, app, 'USAGE', false]],
    },
  }, 'defaults');

  assert.equal(Object.keys(m.tables).length, 90, 'tables');
  assert.ok(m.tables[ledger] && appendOnly.every(key => m.tables[key]));
  const expression = '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))';
  for (const [name, table] of Object.entries(m.tables)) {
    const path = 'tables.' + name;
    const tenant = name !== ledger;
    const immutable = appendOnly.includes(name);
    const allowed = immutable ? ['INSERT', 'SELECT'] : ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    requireAccess(path, table, tenant ? allowed : [], creator, rights.tables);
    assert.match(name, /^public\.crm_\w+$/);
    assert.equal(table.relkind, 'r', path);
    assert.equal(table.relrowsecurity, tenant, path);
    assert.equal(table.relforcerowsecurity, tenant, path);
    assert.deepEqual(table.policies, tenant ?
      [['tenant_isolation', '*', true, ['PUBLIC'], expression, expression]] : [], path + '.policies');
    const base = name.slice('public.'.length);
    const trigger = 'EXECUTE FUNCTION public.crm_reject_immutable_change()';
    assert.deepEqual(table.triggers, immutable ? [
      ['O', `CREATE TRIGGER ${base}_immutable BEFORE DELETE OR UPDATE ON ${name} FOR EACH ROW ${trigger}`],
      ['O', `CREATE TRIGGER ${base}_no_truncate BEFORE TRUNCATE ON ${name} FOR EACH STATEMENT ${trigger}`],
    ] : [], path + '.triggers');
  }

  const functions = {
    'public.archway_org_id()': 'pg_catalog',
    'public.crm_cosine_similarity(real[], real[])': 'pg_catalog, pg_temp',
    'public.crm_discover_active_orgs(integer)': 'pg_catalog, pg_temp',
    'public.crm_reject_immutable_change()': 'pg_catalog, pg_temp',
  };
  assert.deepEqual(Object.keys(m.routines), Object.keys(functions), 'routines');
  for (const [name, search] of Object.entries(functions)) {
    const fn = m.routines[name];
    const path = 'routines.' + name;
    requireAccess(path, fn, name === 'public.crm_reject_immutable_change()' ? [] : ['EXECUTE'], creator, rights.routines);
    assert.equal(fn.prokind, 'f', path);
    assert.equal(fn.prosecdef, name === 'public.crm_discover_active_orgs(integer)', path);
    assert.deepEqual(fn.proconfig, ['search_path=' + search], path);
  }
}

export function compare(expected, actual) {
  try {
    assert.deepEqual(actual, expected);
    assert.ok(serialize(actual) === serialize(expected), 'Serialized bytes differ');
    enforce(actual);
  } catch (err) {
    const differences = [];
    function visit(left, right, path) {
      if (differences.length >= 5 || Object.is(left, right)) return;
      if (left && right && typeof left === 'object' && typeof right === 'object' &&
          Array.isArray(left) === Array.isArray(right)) {
        for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
          visit(left[key], right[key], path + '.' + key);
        }
      } else {
        const show = value => String(JSON.stringify(value)).slice(0, 120);
        differences.push(`${path} expected ${show(left)}, got ${show(right)}`);
      }
    }
    visit(expected, actual, 'manifest');
    throw Error('Privilege drift\n' + (differences.join('\n') || err.message.slice(0, 500)));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--write', '--check'].includes(mode)) {
    throw Error('Usage: node scripts/db-privileges.mjs --write | --check');
  }
  const url = process.env.CRM_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  assert.ok(url, 'Set CRM_TEST_DATABASE_URL to a disposable PostgreSQL 18 cluster');
  try {
    const actual = await withInstallation(url, snapshot);
    if (mode === '--write') {
      enforce(actual);
      writeFileSync(file, serialize(actual));
      console.log('Wrote sql/privileges.json');
    } else {
      const raw = readFileSync(file, 'utf8');
      compare(JSON.parse(raw), actual);
      assert.ok(raw === serialize(actual), 'Noncanonical bytes in sql/privileges.json');
      console.log('sql/privileges.json matches PostgreSQL 18.');
    }
  } catch (error) {
    console.error(error.message.slice(0, 800));
    process.exitCode = 1;
  }
}
