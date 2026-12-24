import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';
import {
  assertChannelPolicyAllowed,
  CrmV23Repository,
  DEFAULT_EXCLUSION_CATEGORIES,
  DEFAULT_USER_AGENT_SETTINGS,
  DEFAULT_WORKSPACE_POLICY,
  extractUserPreferenceCandidates,
  normalizeVirtualPath,
  SYSTEM_SKILLS,
} from '../dist/v23-agent-platform.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const TABLES = [
  'crm_workspace_files',
  'crm_user_agent_memories',
  'crm_workspace_policies',
  'crm_capture_policies',
  'crm_excluded_activities',
  'crm_mcp_connectors',
  'crm_validation_rules',
  'crm_formula_fields',
  'crm_meeting_preps',
];

const RECORD = '01944444-3000-7000-8000-000000000001';
const BOOKING = '01944444-3000-7000-8000-0000000000b1';
const UNKNOWN = '0198c0de-0000-4000-8000-00000000000f';

const actor = (overrides = {}) => ({
  orgId: 'org_a',
  actorId: 'rep_1',
  actorKind: 'person',
  sourceKind: 'ui',
  role: 'rep',
  ...overrides,
});
const ADMIN = actor({ actorId: 'boss', role: 'admin' });
const READER = actor({ role: 'read_only' });
const AGENT_ADMIN = { ...ADMIN, actorKind: 'agent', sourceKind: 'agent' };

const domainError = (status, code) => (err) => {
  assert.equal(err.name, 'CrmDomainError', String(err));
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
};

function mockPool(respond = () => undefined) {
  const calls = [];
  const query = async (sql, values) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    calls.push({ text, values });
    return respond(text, values) ?? { rows: [] };
  };
  return {
    calls,
    async connect() {
      return { query, release() {} };
    },
    writes: () => calls.filter((c) => /^(INSERT|UPDATE|DELETE)/.test(c.text)),
  };
}

describe('0017 migration structure', () => {
  const read = (name) => readFileSync(new URL(`../../../sql/${name}`, import.meta.url), 'utf8');
  const sql = read('0017_v23_kb_policies_exclusions_rules_prep.sql');

  it('creates exactly the nine tables, each with the org_id check', () => {
    const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(crm_[a-z_]+) \(([\s\S]*?)\n\);/g)];
    assert.deepEqual(created.map((m) => m[1]), TABLES);
    for (const [, name, body] of created) {
      assert.ok(body.includes("org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')"), name);
    }
  });

  it('uses the RLS and grant block of 0016 word for word, covering every new table', () => {
    const block = (text) => /DO \$\$\nDECLARE[\s\S]*?END \$\$;/.exec(text)[0];
    const withoutTables = (text) => block(text).replace(/ARRAY\[[^\]]+\]/, 'ARRAY[]');
    assert.equal(withoutTables(sql), withoutTables(read('0016_v22_ask_capture_inbox_collab.sql')));
    assert.deepEqual([.../ARRAY\[([^\]]+)\]/.exec(block(sql))[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]), TABLES);
  });

  it('can be replayed', () => {
    for (const [statement] of sql.matchAll(/(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ADD COLUMN)(?! IF NOT EXISTS)/g)) {
      assert.fail(statement);
    }
  });
});

describe('built-in content', () => {
  it('ships four substantial, frozen system skills', () => {
    assert.deepEqual(SYSTEM_SKILLS.map((s) => s.path), [
      'skills/system/meddicc-qualification.md',
      'skills/system/discovery-followup.md',
      'skills/system/stale-deal-rescue.md',
      'skills/system/executive-qbr-brief.md',
    ]);
    for (const skill of SYSTEM_SKILLS) {
      assert.deepEqual([skill.scope, skill.read_only], ['system', true]);
      assert.ok(skill.content_markdown.startsWith(`# ${skill.title}\n`) && skill.size_bytes > 1000, skill.slug);
      assert.throws(() => { skill.content_markdown = 'x'; }, TypeError);
    }
  });

  it('has the documented defaults', () => {
    assert.deepEqual(DEFAULT_USER_AGENT_SETTINGS, {
      record_writes: 'ask_every_time',
      external_http: 'ask_every_time',
      delete_always_confirms: true,
    });
    assert.deepEqual(Object.keys(DEFAULT_WORKSPACE_POLICY), ['in_app', 'agents', 'api']);
    assert.deepEqual(DEFAULT_EXCLUSION_CATEGORIES.map((c) => c.slug), [
      'cold_sales_pitches', 'mass_advertising', 'promotional_events', 'personal', 'automated_noise',
    ]);
    for (const category of DEFAULT_EXCLUSION_CATEGORIES) {
      assert.ok(category.name && category.description && category.applies_to.length && category.enabled, category.slug);
    }
  });
});

describe('normalizeVirtualPath', () => {
  it('splits a path and tidies it', () => {
    assert.deepEqual(normalizeVirtualPath(' knowledge/workspace//pricing/Q3 plan.md '), {
      root: 'knowledge', scope: 'workspace', normalizedPath: 'knowledge/workspace/pricing/Q3 plan.md',
    });
    assert.equal(normalizeVirtualPath('skills/system/x.md').scope, 'system');
  });

  it('rejects traversal, control characters, absolute paths, and unknown folders', () => {
    for (const raw of [
      'knowledge/workspace/../user/a.md', 'knowledge/workspace/..', '../knowledge/user/a.md', 'knowledge/user/./a.md',
      'knowledge/user/a\0.md', 'knowledge/user/a\n.md', 'knowledge\\user\\a.md', '/knowledge/user/a.md', '//knowledge/user/a.md',
      'secrets/user/a.md', 'knowledge/team/a.md', 'Knowledge/user/a.md', 'knowledge/user', 'knowledge/user/', 'knowledge', '',
      `knowledge/user/${'x'.repeat(500)}`, null, undefined, 7,
    ]) {
      assert.throws(() => normalizeVirtualPath(raw), domainError(422, 'INVALID_PATH'), JSON.stringify(raw));
    }
  });
});

describe('assertChannelPolicyAllowed', () => {
  const policy = (access) => {
    const domains = { data_model: access, playbooks: access, connectors: access, deletion: access };
    return { in_app: { ...domains }, agents: { ...domains }, api: { ...domains } };
  };
  const denied = domainError(403, 'WORKSPACE_POLICY_DENIED');

  it('picks the channel from the actor', () => {
    const cases = {
      in_app: [ADMIN, { ...ADMIN, sourceKind: 'cli' }, { ...ADMIN, actorKind: 'flow', sourceKind: 'flow' }],
      agents: [AGENT_ADMIN, { ...AGENT_ADMIN, sourceKind: 'api' }, { ...ADMIN, sourceKind: 'api', agentPrincipal: { id: 'a' } }],
      api: [{ ...ADMIN, sourceKind: 'api' }],
    };
    for (const [channel, contexts] of Object.entries(cases)) {
      const closed = policy('owners_and_admins');
      closed[channel].connectors = 'no_one';
      for (const ctx of contexts) {
        assert.throws(() => assertChannelPolicyAllowed(closed, ctx, 'connectors'), (err) => denied(err) && err.details.channel === channel);
        assertChannelPolicyAllowed(closed, ctx, 'playbooks');
      }
    }
  });

  it('maps each access level onto roles', () => {
    const allowed = (access, ctx) => {
      try {
        assertChannelPolicyAllowed(policy(access), ctx, 'data_model');
        return true;
      } catch (err) {
        return !denied(err);
      }
    };
    for (const access of ['owners_only', 'owners_and_admins', 'no_one', 'everyone', undefined]) {
      assert.equal(allowed(access, actor()), false, `rep ${access}`);
      assert.equal(allowed(access, READER), false, `reader ${access}`);
    }
    assert.equal(allowed('owners_and_admins', ADMIN), true);
    assert.equal(allowed('owners_and_admins', { ...ADMIN, workspaceOwner: false }), true);
    assert.equal(allowed('owners_only', ADMIN), true);
    assert.equal(allowed('owners_only', { ...ADMIN, workspaceOwner: true }), true);
    assert.equal(allowed('owners_only', { ...ADMIN, workspaceOwner: false }), false);
    for (const access of ['no_one', 'everyone', undefined]) assert.equal(allowed(access, { ...ADMIN, workspaceOwner: true }), false);
  });

  it('keeps agents out of connectors, playbooks, and deletion by default', () => {
    for (const domain of ['connectors', 'playbooks', 'deletion']) {
      assert.throws(() => assertChannelPolicyAllowed(DEFAULT_WORKSPACE_POLICY, AGENT_ADMIN, domain), denied);
      assertChannelPolicyAllowed(DEFAULT_WORKSPACE_POLICY, ADMIN, domain);
    }
  });
});

describe('extractUserPreferenceCandidates', () => {
  const kinds = (text) => extractUserPreferenceCandidates(text).map((c) => [c.kind, c.content]);

  it('finds preferences, corrections, and follow-ups', () => {
    assert.deepEqual(
      kinds("Please always keep answers concise. Never use tables! Also, don't include emojis.\nRemember to call Maya on Friday. No, the deal is in euros."),
      [
        ['preference', 'always keep answers concise'],
        ['preference', 'Never use tables'],
        ['preference', "don't include emojis"],
        ['follow_up', 'Remember to call Maya on Friday'],
        ['correction', 'No, the deal is in euros'],
      ],
    );
    assert.deepEqual(kinds('Remember to always quote in GBP'), [['preference', 'Remember to always quote in GBP']]);
    assert.deepEqual(kinds('I’d rather get bullet points'), [['preference', 'I’d rather get bullet points']]);
    assert.deepEqual(kinds("That's wrong. I meant the Berlin office"), [
      ['correction', "That's wrong"],
      ['correction', 'I meant the Berlin office'],
    ]);
  });

  it('ignores remarks about others, questions, quotes, and repeats', () => {
    for (const text of [
      'We never heard back from Acme.', 'They always pay late.', 'Should I always copy finance?', '> Always reply all',
      'What is the forecast?', 'Keep it up!', 'No thanks', 'No problem.', '',
    ]) {
      assert.deepEqual(kinds(text), [], text);
    }
    assert.equal(kinds('Never use tables. never use tables.').length, 1);
  });
});

describe('CrmV23Repository surface', () => {
  it('has every method the platform calls', () => {
    const methods = `listFilesystemEntries readFilesystemFile putFilesystemFile moveFilesystemFile deleteFilesystemFile searchFilesystem
      listUserMemories addUserMemory deleteUserMemory getWorkspacePolicy upsertWorkspacePolicy getUserAgentSettings upsertUserAgentSettings
      listDeletedItems restoreDeletedRecord getCapturePolicy upsertCapturePolicy listExcludedActivities quarantineActivity
      restoreExcludedActivity listMcpConnectors getMcpConnector upsertMcpConnector deleteMcpConnector updateConnectorDiscoveredTools
      listValidationRules upsertValidationRule deleteValidationRule listFormulaFields upsertFormulaField deleteFormulaField
      checkpointPlaybookStep holdPlaybookRun listPlaybookRunsByStatus releaseHeldPlaybookRun dismissHeldPlaybookRun retryPlaybookRun
      listMeetingPreps getMeetingPrep upsertMeetingPrep saveMeetingPrepCorrection`.split(/\s+/);
    for (const method of methods) assert.equal(typeof CrmV23Repository.prototype[method], 'function', method);
  });
});

describe('rules enforced before anything is written', () => {
  const rejects = async (run, status, code) => {
    const pool = mockPool();
    await assert.rejects(run(new CrmV23Repository(pool)), domainError(status, code));
    assert.deepEqual(pool.writes(), []);
  };
  const file = (path, extra = {}) => ({ path, content_markdown: 'x', ...extra });
  const connector = (extra = {}) => ({ slug: 'docs', name: 'Docs', endpoint_url: 'https://mcp.vendor.com/mcp', ...extra });

  it('protects system and workspace files', async () => {
    const skill = SYSTEM_SKILLS[0].path;
    await rejects((r) => r.putFilesystemFile(ADMIN, file(skill)), 403, 'SYSTEM_FILE_READ_ONLY');
    await rejects((r) => r.deleteFilesystemFile(ADMIN, skill), 403, 'SYSTEM_FILE_READ_ONLY');
    await rejects((r) => r.moveFilesystemFile(ADMIN, skill, 'skills/workspace/mine.md'), 403, 'SYSTEM_FILE_READ_ONLY');
    await rejects((r) => r.moveFilesystemFile(ADMIN, 'skills/workspace/mine.md', 'skills/system/mine.md'), 403, 'SYSTEM_FILE_READ_ONLY');
    await rejects((r) => r.putFilesystemFile(actor(), file('knowledge/workspace/a.md')), 403, 'FORBIDDEN');
    await rejects((r) => r.moveFilesystemFile(actor(), 'knowledge/user/a.md', 'knowledge/workspace/a.md'), 403, 'FORBIDDEN');
    await rejects((r) => r.moveFilesystemFile(actor(), 'knowledge/workspace/a.md', 'knowledge/user/a.md'), 403, 'FORBIDDEN');
    await rejects((r) => r.putFilesystemFile(READER, file('knowledge/user/a.md')), 403, 'FORBIDDEN');
    await rejects((r) => r.putFilesystemFile(actor(), file('knowledge/user/a.md', { content_markdown: '€'.repeat(100_000) })), 413, 'FILE_TOO_LARGE');
  });

  it('lets only human admins change policy, and no agent change its own limits', async () => {
    const patch = { agents: { connectors: 'owners_and_admins' } };
    await rejects((r) => r.upsertWorkspacePolicy(actor(), patch), 403, 'FORBIDDEN');
    await rejects((r) => r.upsertWorkspacePolicy(AGENT_ADMIN, patch), 403, 'HUMAN_REQUIRED');
    await rejects((r) => r.upsertUserAgentSettings(AGENT_ADMIN, { record_writes: 'always_allow' }), 403, 'HUMAN_REQUIRED');
    await rejects((r) => r.releaseHeldPlaybookRun(AGENT_ADMIN, UNKNOWN), 403, 'HUMAN_REQUIRED');
    await rejects((r) => r.dismissHeldPlaybookRun({ ...ADMIN, agentPrincipal: { id: 'a' } }, UNKNOWN), 403, 'HUMAN_REQUIRED');
    await rejects((r) => r.updateConnectorDiscoveredTools(AGENT_ADMIN, 'docs', []), 403, 'HUMAN_REQUIRED');
    await rejects((r) => r.updateConnectorDiscoveredTools(actor(), 'docs', []), 403, 'FORBIDDEN');
    for (const bad of [null, [], { mobile: {} }, { api: { billing: 'no_one' } }, { api: { deletion: 'everyone' } }, { api: 'no_one' }]) {
      await rejects((r) => r.upsertWorkspacePolicy(ADMIN, bad), 422, 'INVALID_WORKSPACE_POLICY');
    }
    await rejects((r) => r.upsertUserAgentSettings(actor(), { external_http: 'yes' }), 422, 'INVALID_AGENT_SETTINGS');
  });

  it('applies the default policy when none is stored', async () => {
    const rule = { object_slug: 'deal', slug: 'needs-amount', name: 'Needs amount' };
    const formula = { object_slug: 'deal', slug: 'margin', label: 'Margin', expression: 'amount * 0.3' };
    await rejects((r) => r.upsertMcpConnector(actor(), connector()), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.upsertMcpConnector(AGENT_ADMIN, connector()), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.deleteMcpConnector(actor(), 'docs'), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.upsertValidationRule(actor(), rule), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.deleteValidationRule(actor(), 'deal', 'needs-amount'), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.upsertFormulaField(actor(), formula), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.deleteFormulaField(actor(), 'deal', 'margin'), 403, 'WORKSPACE_POLICY_DENIED');
    await rejects((r) => r.retryPlaybookRun(actor(), UNKNOWN), 403, 'WORKSPACE_POLICY_DENIED');
  });

  it('accepts only public https connector addresses without secrets in them', async () => {
    for (const endpoint_url of [
      'http://mcp.vendor.com', 'https://localhost/mcp', 'https://127.0.0.1', 'https://2130706433/', 'https://10.1.2.3', 'https://172.20.0.1',
      'https://192.168.1.1', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://[fc00::1]/', 'https://[fe80::1]/',
      'https://[::ffff:10.0.0.1]/', 'https://db.internal/', 'https://printer.local/', 'https://intranet/', 'https://user:pw@mcp.vendor.com',
      'https://mcp.vendor.com/mcp?api_key=abc', 'https://mcp.vendor.com/mcp?accessToken=abc', 'nope', '',
    ]) {
      await rejects((r) => r.upsertMcpConnector(ADMIN, connector({ endpoint_url })), 422, 'INVALID_CONNECTOR_URL');
    }
  });

  it('accepts only credential references that match the auth mode', async () => {
    for (const bad of [
      { auth_mode: 'sealed_vault_ref' },
      { auth_mode: 'sealed_vault_ref', credential_ref: 'connect:main/docs' },
      { auth_mode: 'connect_binding_ref', credential_ref: 'sk-live-abcdef0123456789' },
      { auth_mode: 'connect_binding_ref', credential_ref: 'connect:main' },
      { auth_mode: 'connect_binding_ref', credential_ref: 'env:CRM_VAULT_MASTER_KEY' },
      { auth_mode: 'sealed_vault_ref', credential_ref: 'env:CRM_VAULT_MASTER_KEY' },
      { auth_mode: 'estate_oidc', credential_ref: 'raw-token' },
      { credential_ref: 'connect:main/docs' },
    ]) {
      await rejects((r) => r.upsertMcpConnector(ADMIN, connector(bad)), 422, 'INVALID_CREDENTIAL_REF');
    }
  });

  it('rejects malformed input', async () => {
    const category = { slug: 'legal', name: 'Legal', description: '', applies_to: ['email'], enabled: true };
    for (const exclusion_categories of [
      'all', [null], [{ ...category, slug: 'Bad Slug' }], [{ ...category, applies_to: ['fax'] }], [{ ...category, applies_to: [] }],
      [{ ...category, keywords: [''] }], [category, category],
    ]) {
      await rejects((r) => r.upsertCapturePolicy(ADMIN, { exclusion_categories }), 422, 'INVALID_CAPTURE_POLICY');
    }
    await rejects((r) => r.upsertCapturePolicy(ADMIN, { capture_mode: 'sometimes' }), 422, 'INVALID_CAPTURE_POLICY');
    await rejects((r) => r.upsertCapturePolicy(actor(), { capture_mode: 'always' }), 403, 'FORBIDDEN');
    await rejects((r) => r.addUserMemory(actor(), { content: ' ' }), 422, 'INVALID_MEMORY');
    await rejects((r) => r.addUserMemory(actor(), { content: 'x', kind: 'secret' }), 422, 'INVALID_MEMORY');
    await rejects((r) => r.restoreDeletedRecord(READER, 'deal', RECORD), 403, 'FORBIDDEN');
    await rejects((r) => r.restoreDeletedRecord(ADMIN, 'deal', 'nope'), 404, 'RECORD_NOT_FOUND');
    await rejects((r) => r.checkpointPlaybookStep('org_a', UNKNOWN, -1, {}), 422, 'INVALID_PLAYBOOK_STEP');
    await rejects((r) => r.holdPlaybookRun('org_a', UNKNOWN, ' '), 422, 'INVALID_PLAYBOOK_HOLD');
    await rejects((r) => r.holdPlaybookRun('org_a', 'nope', 'why'), 404, 'PLAYBOOK_RUN_NOT_FOUND');
    await rejects((r) => r.listPlaybookRunsByStatus(ADMIN, { status: ['held', 'lost'] }), 422, 'INVALID_PLAYBOOK_STATUS');
    const prep = { object_slug: 'deal', record_id: RECORD, title: 'T', brief_markdown: 'B' };
    for (const bad of [{ record_id: '1' }, { title: '' }, { brief_markdown: '' }, { booking_id: 'x' }, { attendees: 'Maya' }]) {
      await rejects((r) => r.upsertMeetingPrep(actor(), { ...prep, ...bad }), 422, 'INVALID_MEETING_PREP');
    }
  });
});

describe('CrmV23Repository on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG_A = `org_v23_a_${run}`;
  const ORG_B = `org_v23_b_${run}`;
  const rep = actor({ orgId: ORG_A });
  const colleague = { ...rep, actorId: 'rep_2' };
  const admin = { ...ADMIN, orgId: ORG_A };
  const agent = { ...AGENT_ADMIN, orgId: ORG_A };
  const outsider = { ...ADMIN, orgId: ORG_B };
  // node --test runs files in parallel, so this suite gets its own database and login role.
  const scratch = `crm_v23_test_${run}`;
  const appPassword = 'crm_app_v23_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    // Twice, because every deploy replays all migrations.
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmV23Repository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  const inOrg = (sql, values) => withOrgTx(appPool, ORG_A, (client) => client.query(sql, values)).then((res) => res.rows);
  const audits = (id) =>
    inOrg('SELECT action, actor_id, field_changes_json AS changes FROM public.crm_audit_events WHERE record_id = $1 ORDER BY occurred_at, id', [id]);

  it('has FORCE RLS on every table', async () => {
    const res = await adminPool.query(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity ORDER BY relname`,
      [TABLES],
    );
    assert.deepEqual(res.rows.map((r) => r.relname), [...TABLES].sort());
  });

  it('blocks writes into another org', async () => {
    const statements = {
      crm_workspace_files: `(org_id, root, scope, path, title, content_markdown, etag, updated_by) VALUES ($1, 'skills', 'workspace', 'p', 't', 'c', 'e', 'x')`,
      crm_user_agent_memories: `(org_id, actor_id, content) VALUES ($1, 'x', 'c')`,
      crm_workspace_policies: `(org_id, policy_key, updated_by) VALUES ($1, 'governance', 'x')`,
      crm_capture_policies: `(org_id, mailbox_key, updated_by) VALUES ($1, 'default', 'x')`,
      crm_excluded_activities: `(org_id, source_kind, category_slug, category_name, subject) VALUES ($1, 'email', 'c', 'C', 's')`,
      crm_mcp_connectors: `(org_id, slug, name, endpoint_url, created_by) VALUES ($1, 'ab', 'n', 'https://x.io', 'x')`,
      crm_validation_rules: `(org_id, object_slug, slug, name, created_by) VALUES ($1, 'deal', 'ab', 'n', 'x')`,
      crm_formula_fields: `(org_id, object_slug, slug, label, expression, created_by) VALUES ($1, 'deal', 'ab', 'l', '1', 'x')`,
      crm_meeting_preps: `(org_id, object_slug, record_id, title, brief_markdown) VALUES ($1, 'deal', '${RECORD}', 't', 'b')`,
    };
    assert.deepEqual(Object.keys(statements), TABLES);
    for (const [table, values] of Object.entries(statements)) {
      await assert.rejects(inOrg(`INSERT INTO public.${table} ${values}`, [ORG_B]), { code: '42501' }, table);
    }
  });

  it('keeps each person\'s files apart, even under the same name', async () => {
    const path = 'knowledge/user/notes.md';
    const mine = await repo.putFilesystemFile(rep, { path, content_markdown: '# Mine\nabc' });
    const theirs = await repo.putFilesystemFile(colleague, { path, content_markdown: '# Theirs' });
    assert.notEqual(mine.id, theirs.id);
    assert.deepEqual([mine.path, mine.title, mine.size_bytes, mine.read_only], [path, 'Mine', 10, false]);
    assert.equal((await repo.readFilesystemFile(rep, path)).content_markdown, '# Mine\nabc');
    assert.equal((await repo.readFilesystemFile(colleague, path)).content_markdown, '# Theirs');
    assert.equal(await repo.readFilesystemFile(admin, path), null);
    assert.deepEqual((await repo.listFilesystemEntries(admin, { scope: 'user' })), []);
    assert.deepEqual(await repo.searchFilesystem(admin, 'theirs'), []);
    assert.deepEqual((await repo.searchFilesystem(colleague, 'theirs')).map((h) => h.path), [path]);
    assert.deepEqual(await repo.deleteFilesystemFile(admin, path), { path, deleted: false });
    // An actor id cannot be shaped to land in someone else's folder.
    const sly = { ...rep, actorId: 'rep_1/notes.md' };
    assert.equal(await repo.readFilesystemFile(sly, path), null);
    assert.deepEqual(await repo.deleteFilesystemFile(rep, path), { path, deleted: true });
    assert.equal(await repo.readFilesystemFile(rep, path), null);
    assert.ok(await repo.readFilesystemFile(colleague, path));
  });

  it('shares workspace files, detects conflicting edits, and audits them', async () => {
    const path = 'knowledge/workspace/pricing.md';
    const first = await repo.putFilesystemFile(admin, { path, content_markdown: 'v1', title: 'Pricing', frontmatter: { a: 1 }, expected_etag: null });
    assert.deepEqual([first.title, first.frontmatter_json], ['Pricing', { a: 1 }]);
    const seen = await repo.readFilesystemFile(rep, path);
    assert.deepEqual([seen.etag, seen.read_only], [first.etag, true]);
    const second = await repo.putFilesystemFile(admin, { path, content_markdown: 'v2', title: 'Pricing', expected_etag: first.etag });
    assert.equal(second.id, first.id);
    assert.notEqual(second.etag, first.etag);
    const changed = domainError(409, 'FILE_CHANGED');
    await assert.rejects(repo.putFilesystemFile(admin, { path, content_markdown: 'v3', expected_etag: first.etag }), changed);
    await assert.rejects(repo.putFilesystemFile(admin, { path, content_markdown: 'v3', expected_etag: null }), changed);
    const gone = 'knowledge/workspace/gone.md';
    await assert.rejects(repo.putFilesystemFile(admin, { path: gone, content_markdown: 'v3', expected_etag: first.etag }), changed);
    assert.equal(await repo.readFilesystemFile(admin, gone), null);
    assert.equal((await repo.readFilesystemFile(rep, path)).content_markdown, 'v2');
    assert.equal(await repo.readFilesystemFile(outsider, path), null);
    assert.deepEqual((await audits(first.id)).map((a) => a.action), ['file.created', 'file.updated']);
  });

  it('moves files without overwriting, and hands a published file to the workspace', async () => {
    await repo.putFilesystemFile(admin, { path: 'skills/user/draft.md', content_markdown: 'draft' });
    await repo.putFilesystemFile(admin, { path: 'skills/workspace/taken.md', content_markdown: 'taken' });
    await assert.rejects(repo.moveFilesystemFile(admin, 'skills/user/draft.md', 'skills/workspace/taken.md'), domainError(409, 'FILE_EXISTS'));
    await assert.rejects(repo.moveFilesystemFile(admin, 'skills/user/none.md', 'skills/user/x.md'), domainError(404, 'FILE_NOT_FOUND'));
    const moved = await repo.moveFilesystemFile(admin, 'skills/user/draft.md', 'knowledge/workspace/published.md');
    assert.deepEqual([moved.root, moved.scope, moved.path], ['knowledge', 'workspace', 'knowledge/workspace/published.md']);
    assert.equal((await repo.readFilesystemFile(rep, moved.path)).content_markdown, 'draft');
    assert.equal(await repo.readFilesystemFile(admin, 'skills/user/draft.md'), null);
    assert.ok(!JSON.stringify(await audits(moved.id)).includes('draft.md'));
  });

  it('merges built-in skills into listing, reading, and search', async () => {
    const skills = await repo.listFilesystemEntries(rep, { root: 'skills' });
    assert.equal(skills.filter((s) => s.scope === 'system').length, 4);
    assert.ok(skills.every((s) => s.root === 'skills' && !('content_markdown' in s)));
    assert.deepEqual(skills.map((s) => s.path), skills.map((s) => s.path).sort());
    assert.match((await repo.readFilesystemFile(rep, 'skills/system/meddicc-qualification.md')).content_markdown, /Economic buyer/);
    assert.equal(await repo.readFilesystemFile(rep, 'skills/system/nope.md'), null);
    const [top] = await repo.searchFilesystem(rep, 'How should I qualify a deal with MEDDICC?');
    assert.equal(top.path, 'skills/system/meddicc-qualification.md');
    assert.ok(top.snippet.length > 0 && top.snippet.length <= 280);
    assert.deepEqual(await repo.searchFilesystem(rep, '%_\\ .* ('), []);
    assert.deepEqual(await repo.searchFilesystem(rep, 'pricing', { root: 'skills', scope: 'workspace' }), []);
  });

  it('keeps memories private, unique, and erasable', async () => {
    const memory = await repo.addUserMemory(rep, { content: 'Never use tables' });
    assert.deepEqual([memory.kind, memory.actor_id, memory.active], ['preference', 'rep_1', true]);
    assert.equal((await repo.addUserMemory(rep, { content: ' never use tables ' })).id, memory.id);
    await repo.addUserMemory(colleague, { content: 'Never use tables' });
    for (const other of [colleague, admin, outsider]) {
      assert.ok(!(await repo.listUserMemories(other)).some((m) => m.id === memory.id));
      assert.deepEqual(await repo.deleteUserMemory(other, memory.id), { id: memory.id, deleted: false });
    }
    assert.deepEqual((await repo.listUserMemories(rep)).map((m) => m.content), ['Never use tables']);
    assert.deepEqual(await repo.deleteUserMemory(rep, memory.id), { id: memory.id, deleted: true });
    assert.deepEqual(await inOrg('SELECT 1 FROM public.crm_user_agent_memories WHERE id = $1', [memory.id]), []);
  });

  it('merges policy changes, enforces them, and never locks admins out', async () => {
    assert.deepEqual(await repo.getWorkspacePolicy(rep), DEFAULT_WORKSPACE_POLICY);
    const closed = await repo.upsertWorkspacePolicy(admin, { in_app: { connectors: 'no_one' } });
    assert.deepEqual([closed.in_app.connectors, closed.in_app.playbooks, closed.api.connectors], ['no_one', 'owners_and_admins', 'owners_and_admins']);
    const connector = { slug: 'policy-check', name: 'P', endpoint_url: 'https://mcp.vendor.com' };
    await assert.rejects(repo.upsertMcpConnector(admin, connector), domainError(403, 'WORKSPACE_POLICY_DENIED'));
    await repo.upsertMcpConnector({ ...admin, sourceKind: 'api' }, connector);
    await repo.upsertWorkspacePolicy(admin, { in_app: { deletion: 'owners_only' } });
    assert.equal((await repo.getWorkspacePolicy(rep)).in_app.connectors, 'no_one');
    await repo.upsertWorkspacePolicy(admin, { in_app: { connectors: 'owners_and_admins' } });
    await repo.deleteMcpConnector(admin, connector.slug);
    assert.deepEqual(await repo.getWorkspacePolicy(outsider), DEFAULT_WORKSPACE_POLICY);
    const [trail] = await audits('00000000-0000-0000-0000-000000000000');
    assert.deepEqual([trail.action, trail.changes.after.in_app.connectors], ['policy.updated', 'no_one']);
  });

  it('stores agent settings per person and always confirms deletes', async () => {
    assert.deepEqual(await repo.getUserAgentSettings(rep), DEFAULT_USER_AGENT_SETTINGS);
    const saved = await repo.upsertUserAgentSettings(rep, { record_writes: 'always_allow', delete_always_confirms: false });
    assert.deepEqual(saved, { record_writes: 'always_allow', external_http: 'ask_every_time', delete_always_confirms: true });
    assert.deepEqual(await repo.getUserAgentSettings(rep), saved);
    assert.deepEqual(await repo.getUserAgentSettings(colleague), DEFAULT_USER_AGENT_SETTINGS);
    await inOrg(`UPDATE public.crm_workspace_policies SET policy_json = '{"delete_always_confirms": false}' WHERE policy_key = 'agent_settings:rep_1'`);
    assert.deepEqual(await repo.getUserAgentSettings(rep), DEFAULT_USER_AGENT_SETTINGS);
  });

  describe('deleted items', () => {
    const insert = async (table, columns) => {
      const names = Object.keys(columns);
      const [row] = await inOrg(
        `INSERT INTO public.${table} (org_id, ${names.join(', ')}) VALUES ($1, ${names.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
        [ORG_A, ...Object.values(columns)],
      );
      return row.id;
    };
    const archived_at = new Date('2026-12-01T10:00:00Z');

    it('lists and restores all record types', async () => {
      const objectId = await insert('crm_object_definitions', { slug: 'site_visit', singular_name: 'Site visit', plural_name: 'Site visits', kind: 'custom', storage_table: 'crm_custom_records' });
      const ids = {
        company: await insert('crm_companies', { name: 'Oak', domain_norm: 'oak.com', archived_at }),
        person: await insert('crm_people', { first_name: 'Lee', primary_email_norm: 'lee@oak.com', archived_at }),
        deal: await insert('crm_deals', { title: 'Oak renewal', archived_at }),
        site_visit: await insert('crm_custom_records', { object_id: objectId, display_name: 'Oak HQ', archived_at }),
      };
      await insert('crm_deals', { title: 'Still open' });
      const items = await repo.listDeletedItems(rep);
      assert.deepEqual(new Map(items.map((i) => [i.object_slug, [i.id, i.title]])), new Map([
        ['company', [ids.company, 'Oak']], ['person', [ids.person, 'Lee']], ['deal', [ids.deal, 'Oak renewal']], ['site_visit', [ids.site_visit, 'Oak HQ']],
      ].sort((a, b) => items.findIndex((i) => i.object_slug === a[0]) - items.findIndex((i) => i.object_slug === b[0]))));
      assert.deepEqual((await repo.listDeletedItems(rep, { objectSlug: 'site_visit' })).map((i) => i.id), [ids.site_visit]);
      assert.deepEqual(await repo.listDeletedItems(outsider), []);

      await assert.rejects(repo.restoreDeletedRecord(rep, 'company', ids.deal), domainError(404, 'RECORD_NOT_FOUND'));
      await assert.rejects(repo.restoreDeletedRecord(rep, 'other_object', ids.site_visit), domainError(404, 'RECORD_NOT_FOUND'));
      await assert.rejects(repo.restoreDeletedRecord(rep, 'constructor', ids.deal), domainError(404, 'RECORD_NOT_FOUND'));
      await assert.rejects(repo.restoreDeletedRecord(outsider, 'deal', ids.deal), domainError(404, 'RECORD_NOT_FOUND'));
      for (const [slug, id] of Object.entries(ids)) {
        assert.deepEqual(await repo.restoreDeletedRecord(rep, slug, id), { id, object_slug: slug });
        const [event] = await audits(id);
        assert.deepEqual([event.action, event.actor_id, event.changes.archived_at], ['record.restored', 'rep_1', { before: archived_at.toISOString(), after: null }]);
        await assert.rejects(repo.restoreDeletedRecord(rep, slug, id), domainError(409, 'RECORD_NOT_DELETED'));
      }
      assert.deepEqual(await repo.listDeletedItems(rep), []);
    });

    it('refuses to restore over a live duplicate or a merge', async () => {
      const old = await insert('crm_companies', { name: 'Elm (old)', domain_norm: 'elm.com', archived_at });
      const live = await insert('crm_companies', { name: 'Elm', domain_norm: 'elm.com' });
      await assert.rejects(repo.restoreDeletedRecord(admin, 'company', old), domainError(409, 'RESTORE_CONFLICT'));
      assert.deepEqual(await audits(old), []);

      const loser = await insert('crm_companies', { name: 'Elm Ltd', archived_at });
      await inOrg(
        `INSERT INTO public.crm_record_redirects (org_id, object_slug, merged_from_id, merged_into_id, merged_by) VALUES ($1, 'company', $2, $3, 'x')`,
        [ORG_A, loser, live],
      );
      assert.deepEqual((await repo.listDeletedItems(admin, { objectSlug: 'company' })).map((i) => i.id), [old]);
      await assert.rejects(repo.restoreDeletedRecord(admin, 'company', loser), (err) => {
        assert.equal(err.details.merged_into_id, live);
        return domainError(409, 'RECORD_MERGED')(err);
      });
    });

    it('follows record visibility', async () => {
      const team_id = await insert('crm_teams', { slug: 'west', name: 'West' });
      const own = await insert('crm_deals', { title: 'Private', visibility_scope: 'owner_only', owner_id: 'rep_1', archived_at });
      const team = await insert('crm_deals', { title: 'Team', visibility_scope: 'team', team_id, owner_id: 'rep_1', archived_at });
      const visibleTo = async (ctx) => (await repo.listDeletedItems(ctx, { objectSlug: 'deal' })).map((i) => i.id).sort();
      assert.deepEqual(await visibleTo(rep), [own, team].sort());
      assert.deepEqual(await visibleTo(admin), [own, team].sort());
      assert.deepEqual(await visibleTo(colleague), []);
      assert.deepEqual(await visibleTo({ ...colleague, teamIds: [team_id] }), [team]);
      await assert.rejects(repo.restoreDeletedRecord(colleague, 'deal', own), domainError(404, 'RECORD_NOT_FOUND'));
      await repo.restoreDeletedRecord({ ...colleague, teamIds: [team_id] }, 'deal', team);
    });
  });

  it('resolves capture policy from mailbox to org default to built-in', async () => {
    const builtIn = await repo.getCapturePolicy(rep, 'Rep@Oak.com');
    assert.deepEqual([builtIn.mailbox_key, builtIn.capture_mode, builtIn.source], ['rep@oak.com', 'on_outbound', 'built_in']);
    assert.deepEqual(builtIn.exclusion_categories_json, DEFAULT_EXCLUSION_CATEGORIES);

    const legal = { slug: 'legal', name: 'Legal', description: 'Contracts under dispute', applies_to: ['email'], enabled: true, keywords: ['subpoena'] };
    const org = await repo.upsertCapturePolicy(admin, { exclusion_categories: [legal] });
    assert.deepEqual([org.source, org.capture_mode, org.exclusion_categories_json], ['org_default', 'on_outbound', [legal]]);
    assert.equal((await repo.getCapturePolicy(rep, 'rep@oak.com')).source, 'org_default');

    const own = { mailbox_key: 'Rep@Oak.com', capture_mode: 'off' };
    await assert.rejects(repo.upsertCapturePolicy(rep, own), domainError(403, 'FORBIDDEN'));
    await inOrg(`INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider) VALUES ($1, 'rep_1', 'rep@oak.com', 'bcc')`, [ORG_A]);
    await assert.rejects(repo.upsertCapturePolicy(colleague, own), domainError(403, 'FORBIDDEN'));
    const mailbox = await repo.upsertCapturePolicy(rep, own);
    assert.deepEqual([mailbox.source, mailbox.capture_mode, mailbox.exclusion_categories_json], ['mailbox', 'off', [legal]]);
    assert.deepEqual((await repo.upsertCapturePolicy(rep, { ...own, exclusion_categories: [] })).exclusion_categories_json, []);
    assert.equal((await repo.getCapturePolicy(rep)).capture_mode, 'on_outbound');
  });

  it('quarantines a message once and remembers that it was restored', async () => {
    const input = {
      source_kind: 'email', category_slug: 'cold_sales_pitches', category_name: 'Cold sales pitches',
      subject: 'Boost\0 your leads', sender_email: 'Max@Pitch.io', payload: { body: 'a\0b' }, source_ref: 'msg-1',
    };
    const [first, again] = await Promise.all([repo.quarantineActivity(rep, input), repo.quarantineActivity(rep, input)]);
    assert.equal(first.id, again.id);
    assert.deepEqual([first.subject, first.sender_email, first.payload_json], ['Boost your leads', 'max@pitch.io', { body: 'ab', source_ref: 'msg-1' }]);
    assert.deepEqual((await repo.listExcludedActivities(rep)).map((a) => a.id), [first.id]);
    assert.deepEqual(await repo.listExcludedActivities(outsider), []);
    const restored = await repo.restoreExcludedActivity(rep, first.id);
    assert.deepEqual([restored.status, restored.restored_by], ['restored', 'rep_1']);
    assert.deepEqual((await repo.restoreExcludedActivity(admin, first.id)).restored_by, 'rep_1');
    assert.equal((await repo.quarantineActivity(rep, input)).status, 'restored');
    assert.deepEqual(await repo.listExcludedActivities(rep), []);
    assert.equal((await repo.listExcludedActivities(rep, { status: 'all' })).length, 1);
    await assert.rejects(repo.restoreExcludedActivity(outsider, first.id), domainError(404, 'EXCLUDED_ACTIVITY_NOT_FOUND'));
    // Without a source_ref there is nothing to match on.
    const { source_ref: _ref, ...loose } = input;
    assert.notEqual((await repo.quarantineActivity(rep, loose)).id, (await repo.quarantineActivity(rep, loose)).id);
  });

  it('saves connectors with writes off, and forgets tools when the address changes', async () => {
    const base = { slug: 'docs', name: 'Docs', endpoint_url: 'https://mcp.vendor.com/mcp' };
    const created = await repo.upsertMcpConnector(admin, { ...base, auth_mode: 'connect_binding_ref', credential_ref: 'connect:main/docs' });
    assert.deepEqual([created.allow_writes, created.allow_in_playbooks, created.status], [false, false, 'active']);
    const tool = { name: 'search', description: 'Search', readOnlyHint: true, inputSchema: { type: 'object' } };
    const discovered = await repo.updateConnectorDiscoveredTools(admin, 'docs', [tool, { name: 'erase', readOnlyHint: 'yes' }]);
    assert.deepEqual(discovered.discovered_tools_json, [tool, { name: 'erase', description: '', readOnlyHint: false, inputSchema: {} }]);
    assert.ok(discovered.last_discovered_at instanceof Date);

    const paused = await repo.upsertMcpConnector(admin, { ...base, name: 'Docs 2', status: 'paused', allow_writes: true });
    assert.deepEqual([paused.id, paused.credential_ref, paused.discovered_tools_json.length, paused.allow_writes], [created.id, 'connect:main/docs', 2, true]);
    assert.equal((await repo.updateConnectorDiscoveredTools(admin, 'docs', [tool])).status, 'paused');
    assert.equal((await repo.updateConnectorDiscoveredTools(admin, 'docs', [tool], 'error')).status, 'error');

    const moved = await repo.upsertMcpConnector(admin, { ...base, endpoint_url: 'https://other.vendor.com/mcp', auth_mode: 'none' });
    assert.deepEqual([moved.discovered_tools_json, moved.last_discovered_at, moved.credential_ref], [[], null, null]);
    assert.equal(await repo.getMcpConnector(outsider, 'docs'), null);
    assert.deepEqual((await repo.listMcpConnectors(rep)).map((c) => c.slug), ['docs']);
    assert.deepEqual(await repo.deleteMcpConnector(admin, 'docs'), { slug: 'docs', deleted: true });
    assert.deepEqual(await repo.deleteMcpConnector(admin, 'docs'), { slug: 'docs', deleted: false });
    await assert.rejects(repo.updateConnectorDiscoveredTools(admin, 'docs', []), domainError(404, 'CONNECTOR_NOT_FOUND'));
  });

  it("refuses to point a connector at a colleague's vault binding", async () => {
    await inOrg(
      `INSERT INTO public.crm_oauth_sealed_bindings (org_id, owner_id, binding_ref, provider, account_email, sealed_iv, sealed_tag, sealed_ciphertext)
       VALUES ($1, 'rep_1', 'vault:google/rep', 'google', 'rep@oak.com', 'i', 't', 'c')`,
      [ORG_A],
    );
    const input = { slug: 'mail', name: 'M', endpoint_url: 'https://mcp.vendor.com', auth_mode: 'sealed_vault_ref', credential_ref: 'vault:google/rep' };
    await assert.rejects(repo.upsertMcpConnector(admin, input), domainError(403, 'CREDENTIAL_NOT_OWNED'));
    assert.equal((await repo.upsertMcpConnector({ ...admin, actorId: 'rep_1' }, input)).credential_ref, 'vault:google/rep');
  });

  it('keeps the logic of a rule or formula when only its name or switch changes', async () => {
    const key = { object_slug: 'deal', slug: 'needs-amount' };
    const conditions = { stage_slug: 'proposal' };
    const requirements = { required_fields: ['amount_cents'] };
    await repo.upsertValidationRule(admin, { ...key, name: 'Amount', description: 'Why', conditions, requirements });
    const off = await repo.upsertValidationRule(admin, { ...key, name: 'Amount 2', enabled: false });
    assert.deepEqual([off.name, off.description, off.enabled, off.conditions_json, off.requirements_json], ['Amount 2', 'Why', false, conditions, requirements]);
    const renamed = await repo.upsertValidationRule(admin, { ...key, name: 'Amount 3', description: null });
    assert.deepEqual([renamed.enabled, renamed.description], [false, null]);
    assert.equal((await repo.listValidationRules(rep, 'deal')).length, 1);
    assert.deepEqual(await repo.listValidationRules(rep, 'person'), []);
    assert.deepEqual(await repo.deleteValidationRule(admin, 'person', 'needs-amount'), { slug: 'needs-amount', deleted: false });
    assert.deepEqual(await repo.deleteValidationRule(admin, 'deal', 'needs-amount'), { slug: 'needs-amount', deleted: true });

    const formula = { object_slug: 'deal', slug: 'margin', label: 'Margin', expression: "amount_cents * 0.3; DROP TABLE x --'" };
    const created = await repo.upsertFormulaField(admin, { ...formula, output_type: 'currency' });
    assert.deepEqual([created.output_type, created.enabled, created.expression], ['currency', true, formula.expression]);
    assert.equal((await repo.upsertFormulaField(admin, { ...formula, enabled: false })).output_type, 'currency');
    assert.equal((await repo.listFormulaFields(rep)).length, 1);
    assert.deepEqual(await repo.deleteFormulaField(admin, 'deal', 'margin'), { slug: 'margin', deleted: true });
  });

  it('checkpoints steps once, holds for a person, and resumes where it stopped', async () => {
    const start = async (status, event) =>
      (await inOrg(
        `INSERT INTO public.crm_playbook_runs (org_id, playbook_slug, trigger_event_id, trigger_event_name, status) VALUES ($1, 'p', $2, 'e', $3) RETURNING id`,
        [ORG_A, event, status],
      ))[0].id;
    const id = await start('running', 'evt-1');
    await Promise.all([1, 2, 3].map(() => repo.checkpointPlaybookStep(ORG_A, id, 0, { task: 't1' })));
    await repo.checkpointPlaybookStep(ORG_A, id, 1, null);
    const run = await repo.checkpointPlaybookStep(ORG_A, id, 0, { task: 'late duplicate' });
    assert.deepEqual(run.completed_steps_json.map((s) => [s.step_index, s.result]), [[0, { task: 't1' }], [1, null]]);
    assert.equal(run.resume_from_step, 2);

    const held = await repo.holdPlaybookRun(ORG_A, id, 'Email needs approval');
    assert.deepEqual([held.status, held.held_reason], ['held', 'Email needs approval']);
    const wrongState = domainError(409, 'PLAYBOOK_RUN_STATE');
    await assert.rejects(repo.checkpointPlaybookStep(ORG_A, id, 2, {}), wrongState);
    await assert.rejects(repo.retryPlaybookRun(admin, id), wrongState);
    assert.deepEqual((await repo.listPlaybookRunsByStatus(rep)).map((r) => r.id), [id]);
    assert.deepEqual(await repo.listPlaybookRunsByStatus(outsider), []);
    await assert.rejects(repo.releaseHeldPlaybookRun(outsider, id), domainError(404, 'PLAYBOOK_RUN_NOT_FOUND'));
    await repo.upsertWorkspacePolicy(admin, { agents: { playbooks: 'owners_and_admins' } });
    await assert.rejects(repo.releaseHeldPlaybookRun(agent, id), domainError(403, 'HUMAN_REQUIRED'));

    const decisions = await Promise.allSettled([repo.releaseHeldPlaybookRun(admin, id), repo.dismissHeldPlaybookRun(admin, id)]);
    assert.deepEqual(decisions.map((d) => d.status).sort(), ['fulfilled', 'rejected']);
    const second = await start('running', 'evt-2');
    await repo.checkpointPlaybookStep(ORG_A, second, 0, {});
    await repo.holdPlaybookRun(ORG_A, second, 'why');
    const released = await repo.releaseHeldPlaybookRun(admin, second);
    assert.deepEqual([released.status, released.held_reason, released.resume_from_step], ['queued', null, 1]);
    await repo.holdPlaybookRun(ORG_A, second, 'again');
    const dismissed = await repo.dismissHeldPlaybookRun(admin, second);
    assert.ok(dismissed.status === 'dismissed' && dismissed.finished_at instanceof Date);
    assert.deepEqual((await audits(second)).map((a) => a.action), ['playbook_run.release', 'playbook_run.dismiss']);

    const failed = await start('failed', 'evt-3');
    assert.equal((await repo.retryPlaybookRun(admin, failed)).status, 'queued');
    await assert.rejects(repo.holdPlaybookRun(ORG_A, await start('completed', 'evt-4'), 'x'), wrongState);
  });

  it('regenerates a prep in place and keeps corrections', async () => {
    const base = { booking_id: BOOKING, object_slug: 'deal', record_id: RECORD, title: 'Oak call', brief_markdown: 'v1', attendees: ['Lee'], risk_flags: [{ kind: 'stale' }] };
    const [a, b] = await Promise.all([repo.upsertMeetingPrep(rep, base), repo.upsertMeetingPrep(rep, base)]);
    assert.equal(a.id, b.id);
    await repo.saveMeetingPrepCorrection(rep, a.id, 'Lee is the CFO');
    await repo.saveMeetingPrepCorrection(colleague, a.id, { text: 'Budget is 40k', section: 'Risks' });
    const next = await repo.upsertMeetingPrep(admin, { ...base, brief_markdown: 'v2', generated_by: 'model' });
    assert.deepEqual([next.id, next.brief_markdown, next.generated_by, next.attendees_json, next.risk_flags_json], [a.id, 'v2', 'model', ['Lee'], [{ kind: 'stale' }]]);
    assert.deepEqual(next.user_corrections_json.map((c) => [c.text, c.section, c.actor_id]), [['Lee is the CFO', null, 'rep_1'], ['Budget is 40k', 'Risks', 'rep_2']]);
    const byId = await repo.upsertMeetingPrep(rep, { ...base, id: a.id, title: 'Renamed' });
    assert.deepEqual([byId.title, byId.user_corrections_json.length], ['Renamed', 2]);

    const { booking_id: _booking, ...loose } = base;
    assert.notEqual((await repo.upsertMeetingPrep(rep, loose)).id, (await repo.upsertMeetingPrep(rep, loose)).id);
    assert.equal((await repo.listMeetingPreps(rep, { object_slug: 'deal', record_id: RECORD })).length, 3);
    assert.deepEqual((await repo.listMeetingPreps(rep, { booking_id: BOOKING })).map((p) => p.id), [a.id]);
    assert.equal(await repo.getMeetingPrep(outsider, a.id), null);
    const missing = domainError(404, 'MEETING_PREP_NOT_FOUND');
    await assert.rejects(repo.saveMeetingPrepCorrection(outsider, a.id, 'x'), missing);
    await assert.rejects(repo.upsertMeetingPrep(outsider, { ...base, id: a.id }), missing);
  });
});
