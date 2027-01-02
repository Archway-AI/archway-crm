#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { withRollback } from '../packages/db/rollback.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyCrmMigrations, createCrmPool } from '../packages/db/dist/index.js';

const sql = new URL('../sql/', import.meta.url);
const file = new URL('privileges.json', sql);
// Keep each expanded ACL entry on one line.
export const serialize = value => JSON.stringify(value, null, 2).replace(
  /\[\n +("(?:[^"\\]|\\.)*"),\n +("(?:[^"\\]|\\.)*"),\n +("[A-Z]+"),\n +(true|false)\n +\]/g,
  '[$1, $2, $3, $4]',
) + '\n';
export const baseline = () => JSON.parse(readFileSync(file, 'utf8'));

async function preflight(client) {
  const { rows: [info] } = await client.query(`
    SELECT current_user AS owner, session_user AS login,
           current_setting('server_version_num')::int / 10000 AS major,
           EXISTS (SELECT FROM pg_roles WHERE rolname = 'crm_app') AS existing`);
  assert.equal(info.major, 18);
  assert.equal(info.owner, info.login);
  assert.ok(![app, creator, 'PUBLIC', 'pg_database_owner'].includes(info.owner));
  return info;
}

export async function withInstallation(adminUrl, run, adopted = false, makePool = createCrmPool) {
  await using cleanup = new AsyncDisposableStack();
  const server = makePool(adminUrl, { pipeline: false });
  cleanup.defer(() => server.end());
  const info = await preflight(server);
  if (info.existing) throw Error('Use a clean PostgreSQL 18 cluster without crm_app.');
  const db = 'crm_priv_' + randomBytes(10).toString('hex');
  const options = { appRole: app, appPassword: randomBytes(24).toString('hex') };
  await server.query(`CREATE DATABASE ${db}`);
  await using database = new AsyncDisposableStack();
  database.defer(() => server.query(`DROP DATABASE ${db} WITH (FORCE)`));
  const url = new URL(adminUrl);
  url.pathname = '/' + db;
  const pool = makePool(url.href, { pipeline: false });
  if (typeof pool.on === 'function') pool.on('error', () => {});
  database.defer(() => pool.end());
  const roleQuery = "SELECT oid::text AS oid FROM pg_roles WHERE rolname = 'crm_app'";
  const client = await pool.connect();
  let created;
  try {
    await client.query('BEGIN');
    await client.query('CREATE ROLE crm_app NOLOGIN');
    ({ rows: [created] } = await client.query(roleQuery));
    assert.ok(created?.oid, 'Missing crm_app OID');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  cleanup.defer(async () => {
    const { rows: [current] } = await server.query(roleQuery);
    if (current?.oid === created.oid) await server.query('DROP ROLE crm_app');
  });
  if (adopted) {
    const files = readdirSync(sql).filter(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) <= 23).sort();
    assert.equal(files.length, 23);
    for (const name of files) await pool.query(readFileSync(new URL(name, sql), 'utf8'));
  }
  await applyCrmMigrations(pool, options);
  const fixtureUrl = url.href;
  url.username = app;
  url.password = options.appPassword;
  return await run({
    pool, options, role: app, owner: info.owner, adminUrl: fixtureUrl, appUrl: url.href,
  });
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
  defaults: `SELECT json_build_array(coalesce(nspname,'*'), defaclobjtype)::text AS key,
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
      const name = group === 'defaults' ? [value.owner, ...JSON.parse(key)].join('/') : key;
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

export function snapshot(fixture) {
  return withRollback(fixture.pool, async client => {
    const result = await capture(client, fixture);
    await probeDefaults(client, fixture.role);
    return result;
  }, 'BEGIN ISOLATION LEVEL REPEATABLE READ');
}

async function check(url) {
  await using cleanup = new AsyncDisposableStack();
  const pool = createCrmPool(url, { pipeline: false });
  cleanup.defer(() => pool.end());
  await withRollback(pool, async client => {
    const { owner, existing } = await preflight(client);
    assert.ok(existing, 'Missing runtime login crm_app');
    const actual = await capture(client, { owner, role: app });
    const raw = readFileSync(file);
    compare(JSON.parse(raw), actual);
    assert.ok(raw.equals(Buffer.from(serialize(actual))), 'Noncanonical bytes in sql/privileges.json');
  }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  console.log('sql/privileges.json matches PostgreSQL 18.');
}

const creator = '@creator';
const app = 'crm_app';
const ledger = 'public.crm_schema_migrations';
const appendOnly = ['public.crm_audit_events', 'public.crm_config_revisions'];
const noDelete = [
  'public.crm_email_suppressions',
  'public.crm_import_manifest_chunks',
  'public.crm_mailbox_backfill_jobs',
  'public.crm_mailbox_daily_sends',
  'public.crm_mailbox_reply_probes',
  'public.crm_migration_job_chunks',
  'public.crm_migration_job_items',
  'public.crm_migration_jobs',
  'public.crm_outbound_mail_intents',
  'public.crm_record_merge_snapshots',
  'public.crm_subscription_revisions',
  'public.crm_subscriptions',
];

const tenantTables = [
  'crm_account_memories', 'crm_activities', 'crm_agent_ask_sessions', 'crm_agent_ask_threads',
  'crm_agent_eval_runs', 'crm_agent_leases', 'crm_agent_mutation_budgets', 'crm_agent_principals', 'crm_agent_proposals',
  'crm_agent_runs', 'crm_audit_events', 'crm_bookings', 'crm_bulk_jobs', 'crm_buyer_effect_outbox', 'crm_cadence_dispatch_claims', 'crm_cadence_runs',
  'crm_calendar_connections', 'crm_capture_policies', 'crm_capture_suggestions', 'crm_companies',
  'crm_config_revisions', 'crm_connections_outbox', 'crm_contact_email_identities', 'crm_custom_records', 'crm_deal_attribution_touches',
  'crm_deal_documents', 'crm_deal_line_items', 'crm_deal_room_comments',
  'crm_deal_room_milestones', 'crm_deals', 'crm_document_blobs', 'crm_email_suppressions', 'crm_email_templates',
  'crm_email_tracking_events', 'crm_enrichment_policies', 'crm_excluded_activities',
  'crm_field_backfill_jobs', 'crm_field_definitions', 'crm_field_index', 'crm_field_unique',
  'crm_formula_fields', 'crm_fx_rates', 'crm_import_manifest_chunks', 'crm_import_manifest_rows', 'crm_import_manifests', 'crm_inbox_thread_notes', 'crm_inbox_thread_states',
  'crm_list_entries', 'crm_lists', 'crm_local_users', 'crm_local_warrants', 'crm_mailbox_backfill_jobs', 'crm_mailbox_daily_sends', 'crm_mailbox_reply_probes', 'crm_mailbox_sync_events', 'crm_mailboxes',
  'crm_mcp_connectors', 'crm_meeting_preps', 'crm_migration_job_chunks', 'crm_migration_job_items', 'crm_migration_jobs', 'crm_migration_source_identities', 'crm_notifications', 'crm_oauth_sealed_bindings',
  'crm_oauth_states', 'crm_object_definitions', 'crm_org_quotas', 'crm_outbound_mail_intents', 'crm_people',
  'crm_pipeline_snapshots', 'crm_pipeline_stages', 'crm_pipelines', 'crm_playbook_rules',
  'crm_playbook_runs', 'crm_portal_tokens', 'crm_price_books', 'crm_products',
  'crm_quote_line_items', 'crm_quote_signers', 'crm_quotes', 'crm_record_layouts',
  'crm_record_links', 'crm_record_merge_snapshots', 'crm_record_redirects', 'crm_relation_definitions',
  'crm_relationship_scores', 'crm_rep_quotas', 'crm_report_dashboards', 'crm_report_widgets',
  'crm_rest_idempotency_keys', 'crm_role_policies', 'crm_scim_tokens', 'crm_scim_users', 'crm_semantic_embeddings',
  'crm_sequence_templates', 'crm_slack_connections', 'crm_slack_deliveries', 'crm_sso_providers',
  'crm_subscription_revisions', 'crm_subscriptions',
  'crm_tasks', 'crm_team_members', 'crm_teams', 'crm_territory_rules', 'crm_user_agent_memories',
  'crm_validation_rules', 'crm_views', 'crm_webhook_deliveries', 'crm_webhook_subscriptions',
  'crm_worker_heartbeats', 'crm_workspace_files', 'crm_workspace_policies',
].map(name => 'public.' + name);
const expectedTables = [...tenantTables, ledger].sort();
const claims = 'public.crm_cadence_dispatch_claims';
const claimColumns = {
  acknowledged_at: 'UPDATE', org_id: 'INSERT', receipt_id: 'UPDATE',
  run_id: 'INSERT', step_index: 'INSERT', transport: 'INSERT',
};

function requireAccess(path, object, allowed, owner, ownerRights) {
  assert.equal(object.owner, owner, path + '.owner');
  const shared = path === 'database' || path === 'schemas.public';
  assert.deepEqual(object.public, shared ? allowed : [], path + '.public');
  assert.deepEqual(object.effective, allowed, path + '.effective');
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
  const flags = {
    rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false,
    rolcreaterole: false, rolreplication: false, rolinherit: true,
  };
  for (const [key, value] of Object.entries(flags)) assert.equal(m.role[key], value, 'role.' + key);
  assert.deepEqual(m.role, flags, 'role');
  assert.deepEqual(m.memberships, [], 'memberships');
  assert.deepEqual(m.access, [], 'access');
  const [sequence] = Object.keys(m.sequences);
  assert.deepEqual(m.sequences, {}, sequence ? 'sequences.' + sequence : 'sequences');
  const expectedColumns = new Set(Object.keys(claimColumns).map(name => claims + '.' + name));
  for (const name of Object.keys(m.columns)) {
    assert.ok(expectedColumns.has(name), 'columns.' + name);
  }
  for (const [column, privilege] of Object.entries(claimColumns)) {
    const name = claims + '.' + column;
    // SELECT is inherited from the table. Only the narrower writes have column grants.
    assert.deepEqual(m.columns[name], {
      kind: 'c', owner: creator, implicit: false, public: [],
      effective: ['SELECT', privilege].sort(), grants: [[creator, app, privilege, false]],
    }, 'columns.' + name);
  }
  assert.deepEqual(Object.keys(m.database), ['database']);
  requireAccess('database', m.database.database, ['CONNECT'], creator, rights.database);
  assert.deepEqual(Object.keys(m.schemas), ['public']);
  requireAccess('schemas.public', m.schemas.public, ['USAGE'], 'pg_database_owner', rights.schemas);
  const sequenceDefaults = '@creator/public/S';
  assert.deepEqual(Object.keys(m.defaults), [sequenceDefaults], 'defaults');
  const { grants, ...metadata } = m.defaults[sequenceDefaults];
  assert.deepEqual(metadata, {
    kind: 'S', owner: creator, implicit: false, effective: null, public: null,
  }, 'defaults.' + sequenceDefaults);
  assert.deepEqual(grants, [[creator, app, 'SELECT', false], [creator, app, 'USAGE', false]],
    'defaults.' + sequenceDefaults + '.grants');

  const actualTables = Object.keys(m.tables).sort();
  const missing = expectedTables.filter(name => !Object.hasOwn(m.tables, name));
  const unexpected = actualTables.filter(name => !expectedTables.includes(name));
  if (missing.length || unexpected.length) {
    throw Error(`tables missing [${missing.join(', ')}], unexpected [${unexpected.join(', ')}]`);
  }
  const expression = '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))';
  for (const [name, table] of Object.entries(m.tables)) {
    const path = 'tables.' + name;
    const tenant = name !== ledger;
    const immutable = appendOnly.includes(name);
    const keepHistory = noDelete.includes(name);
    const allowed = name === claims
      ? ['SELECT']
      : immutable
        ? ['INSERT', 'SELECT']
        : keepHistory
          ? ['INSERT', 'SELECT', 'UPDATE']
          : ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    requireAccess(path, table, tenant ? allowed : [], creator, rights.tables);
    assert.equal(table.relkind, 'r', path + '.relkind');
    assert.equal(table.relispartition, false, path + '.relispartition');
    assert.equal(table.relrowsecurity, tenant, path + '.relrowsecurity');
    assert.equal(table.relforcerowsecurity, tenant, path + '.relforcerowsecurity');
    assert.deepEqual(table.policies, tenant ?
      [['tenant_isolation', '*', true, ['PUBLIC'], expression, expression]] : [], path + '.policies');
    const base = name.slice('public.'.length);
    const trigger = 'EXECUTE FUNCTION public.crm_reject_immutable_change()';
    const expectedTriggers = immutable
      ? [
          ['O', `CREATE TRIGGER ${base}_immutable BEFORE DELETE OR UPDATE ON ${name} FOR EACH ROW ${trigger}`],
          ['O', `CREATE TRIGGER ${base}_no_truncate BEFORE TRUNCATE ON ${name} FOR EACH STATEMENT ${trigger}`],
        ]
      : name === 'public.crm_deals'
        ? [
            [
              'O',
              'CREATE TRIGGER crm_deals_validate_pipeline_stage BEFORE INSERT OR UPDATE OF pipeline_slug, stage_slug, archived_at ON public.crm_deals FOR EACH ROW EXECUTE FUNCTION public.crm_validate_deal_pipeline_stage()',
            ],
          ]
        : [];
    assert.deepEqual(table.triggers, expectedTriggers, path + '.triggers');
  }

  const functions = {
    'public.archway_org_id()': 'pg_catalog',
    'public.crm_buyer_effect_due_orgs(integer)': 'pg_catalog, pg_temp',
    'public.crm_connections_due_orgs(text)': 'pg_catalog, pg_temp',
    'public.crm_cosine_similarity(real[], real[])': 'pg_catalog, pg_temp',
    'public.crm_discover_active_orgs(integer)': 'pg_catalog, pg_temp',
    'public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[])': 'pg_catalog, pg_temp',
    'public.crm_reject_immutable_change()': 'pg_catalog, pg_temp',
    'public.crm_validate_deal_pipeline_stage()': 'pg_catalog, pg_temp',
  };
  assert.deepEqual(Object.keys(m.routines), Object.keys(functions), 'routines');
  for (const [name, search] of Object.entries(functions)) {
    const fn = m.routines[name];
    const path = 'routines.' + name;
    const isTriggerOnly =
      name === 'public.crm_reject_immutable_change()' || name === 'public.crm_validate_deal_pipeline_stage()';
    requireAccess(path, fn, isTriggerOnly ? [] : ['EXECUTE'], creator, rights.routines);
    assert.equal(fn.prokind, 'f', path);
    const discovery =
      name === 'public.crm_buyer_effect_due_orgs(integer)' ||
      name === 'public.crm_discover_active_orgs(integer)' ||
      name === 'public.crm_connections_due_orgs(text)' ||
      name === 'public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[])';
    assert.equal(fn.prosecdef, discovery, path);
    assert.deepEqual(fn.proconfig, ['search_path=' + search], path + '.proconfig');
  }
}

export function compare(expected, actual) {
  try {
    assert.ok(isDeepStrictEqual(actual, expected), 'Manifest structure differs');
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
  if (process.argv.length !== 3 || !['--write', '--check', '--provision'].includes(mode)) {
    throw Error('Usage: node scripts/db-privileges.mjs --write | --check | --provision');
  }
  const url = process.env.CRM_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  assert.ok(url, 'Set CRM_TEST_DATABASE_URL or DATABASE_URL');
  try {
    if (mode === '--check') {
      await check(url);
    } else if (mode === '--provision') {
      await withInstallation(url, async fixture => {
        await snapshot(fixture);
        execFileSync('pnpm', ['db:privileges:check'], {
          env: { ...process.env, CRM_TEST_DATABASE_URL: fixture.adminUrl }, stdio: 'inherit',
        });
      });
    } else {
      const actual = await withInstallation(url, snapshot);
      enforce(actual);
      writeFileSync(file, serialize(actual));
      console.log('Wrote sql/privileges.json');
    }
  } catch (error) {
    function report(err) {
      if (err instanceof SuppressedError) {
        report(err.suppressed);
        report(err.error);
      } else if (err instanceof AggregateError) {
        err.errors.forEach(report);
      } else {
        console.error(err.message.slice(0, 800));
      }
    }
    report(error);
    process.exitCode = 1;
  }
}
