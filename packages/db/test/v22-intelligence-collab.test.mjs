import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';
import {
  buildCaptureDedupeKey,
  CrmV22Repository,
  extractMentionHandles,
  normalizeThreadKey,
} from '../dist/v22-intelligence-collab.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const TABLES = ['crm_agent_ask_sessions', 'crm_capture_suggestions', 'crm_inbox_thread_states', 'crm_inbox_thread_notes'];

const DEAL = '01944444-3000-7000-8000-000000000001';
const OTHER_DEAL = '01944444-3000-7000-8000-000000000002';
const SUGGESTION = '0198c0de-0000-4000-8000-00000000000a';
const OTHER_SUGGESTION = '0198c0de-0000-4000-8000-00000000000b';
const COMPANY = '0198c0de-0000-7000-8000-0000000000c0';
const PERSON = '0198c0de-0000-7000-8000-0000000000d0';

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

const domainError = (status, code) => (err) => {
  assert.equal(err.name, 'CrmDomainError');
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
    released: 0,
    query,
    async connect() {
      return { query, release: () => (this.released += 1) };
    },
    /** Every statement except the transaction control ones. */
    statements: () => calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)/.test(c.text)),
  };
}

const suggestionRow = (overrides = {}) => ({
  id: SUGGESTION,
  org_id: 'org_a',
  status: 'pending',
  source_kind: 'email',
  email_norm: 'maya@northstar.co',
  first_name: 'Maya',
  last_name: 'Chen',
  job_title: 'VP of Wholesale',
  company_name: 'Northstar',
  company_domain: 'northstar.co',
  confidence: 0.9,
  ...overrides,
});

/** Plays the parts of Postgres that accepting a suggestion relies on. */
function acceptPool({ suggestion = suggestionRow(), company = null, person = null } = {}) {
  return mockPool((text, values) => {
    if (text.includes('FROM public.crm_capture_suggestions WHERE id = $1 FOR UPDATE')) {
      return { rows: suggestion ? [suggestion] : [] };
    }
    if (text.startsWith('INSERT INTO public.crm_companies')) return { rows: company ? [] : [{ id: COMPANY }] };
    if (text.startsWith('SELECT id FROM public.crm_companies')) return { rows: company ? [company] : [] };
    if (text.startsWith('INSERT INTO public.crm_people')) return { rows: person ? [] : [{ id: PERSON }] };
    if (text.includes('FROM public.crm_people')) return { rows: person ? [person] : [] };
    if (text.includes("SET status = 'accepted'")) {
      return { rows: [{ ...suggestion, status: 'accepted', resolved_by: values[1], created_person_id: values[2], created_company_id: values[3] }] };
    }
    return undefined;
  });
}

const audits = (pool) =>
  pool.calls
    .filter((c) => c.text.startsWith('INSERT INTO public.crm_audit_events'))
    .map((c) => ({ object: c.values[1], id: c.values[2], action: c.values[3], changes: JSON.parse(c.values[8]) }));

describe('0016 migration structure', () => {
  const read = (name) => readFileSync(new URL(`../../../sql/${name}`, import.meta.url), 'utf8');
  const sql = read('0016_v22_ask_capture_inbox_collab.sql');

  it('creates exactly the four tables, each with the org_id check', () => {
    const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(crm_[a-z_]+) \(([\s\S]*?)\n\);/g)];
    assert.deepEqual(created.map((m) => m[1]), TABLES);
    for (const [, name, body] of created) {
      assert.ok(body.includes("org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')"), name);
    }
  });

  it('uses the RLS and grant block of 0015 word for word, covering every new table', () => {
    const block = (text) => /DO \$\$\nDECLARE[\s\S]*?END \$\$;/.exec(text)[0];
    const withoutTables = (text) => block(text).replace(/ARRAY\[[^\]]+\]/, 'ARRAY[]');
    assert.equal(withoutTables(sql), withoutTables(read('0015_worker_heartbeats_and_org_discovery.sql')));
    assert.deepEqual([.../ARRAY\[([^\]]+)\]/.exec(block(sql))[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]), TABLES);
  });

  it('can be replayed', () => {
    for (const [statement] of sql.matchAll(/(CREATE TABLE|CREATE INDEX|ADD COLUMN)(?! IF NOT EXISTS)/g)) assert.fail(statement);
  });
});

describe('extractMentionHandles', () => {
  it('finds unique lowercased handles and never matches email addresses', () => {
    assert.deepEqual(extractMentionHandles('@Maya can you ask @sam_lee? cc @maya.'), ['maya', 'sam_lee']);
    assert.deepEqual(extractMentionHandles('Write to maya@northstar.co'), []);
    assert.deepEqual(extractMentionHandles(''), []);
  });
});

describe('normalizeThreadKey', () => {
  it('splits a key and lowercases it', () => {
    const parsed = { threadKey: `deal:${DEAL}`, objectSlug: 'deal', recordId: DEAL };
    assert.deepEqual(normalizeThreadKey(`deal:${DEAL}`), parsed);
    assert.deepEqual(normalizeThreadKey(`  Deal:${DEAL.toUpperCase()} `), parsed);
    assert.equal(normalizeThreadKey(`site_visit:${DEAL}`).objectSlug, 'site_visit');
  });

  it('returns null for anything else', () => {
    for (const raw of ['', 'deal', 'deal:', `:${DEAL}`, 'deal:123', `deal:${DEAL}:x`, `9deal:${DEAL}`, `de al:${DEAL}`, null, undefined, 7]) {
      assert.equal(normalizeThreadKey(raw), null, String(raw));
    }
  });
});

describe('buildCaptureDedupeKey', () => {
  it('identifies a person by email and a company by domain', () => {
    assert.equal(buildCaptureDedupeKey(' Maya@Northstar.co ', 'northstar.co'), 'email:maya@northstar.co');
    assert.equal(buildCaptureDedupeKey(null, 'https://www.Northstar.co/about'), 'domain:northstar.co');
    assert.equal(buildCaptureDedupeKey('not-an-email', 'northstar.co'), 'domain:northstar.co');
  });

  it('returns null when neither is usable', () => {
    for (const args of [[], [null, null], ['', ''], ['maya', 'localhost']]) assert.equal(buildCaptureDedupeKey(...args), null);
  });
});

describe('Ask sessions with a mock pool', () => {
  const input = { question: ' Who owns Northstar? ', answer_markdown: '**Maya**', citations: [{ id: 1 }], latency_ms: 12.6 };

  it('stores the asker, JSON arrays, and defaults', async () => {
    const pool = mockPool((text) => (text.startsWith('INSERT') ? { rows: [{ id: 's1' }] } : undefined));
    assert.deepEqual(await new CrmV22Repository(pool).recordAskSession(actor(), input), { id: 's1' });
    assert.match(pool.calls[0].text, /^BEGIN; SELECT set_config\('app\.org_id', 'org_a', true\)$/);
    assert.deepEqual(pool.statements()[0].values, [
      'org_a', 'rep_1', 'Who owns Northstar?', null, null, null, '**Maya**', '[{"id":1}]', '[]', 'deterministic', 'rule-engine-v1', 13,
    ]);
    assert.equal(pool.released, 1);
  });

  it('rejects an empty question, an empty answer, and a malformed record id', async () => {
    const repo = new CrmV22Repository(mockPool());
    for (const bad of [{ question: ' ' }, { answer_markdown: '' }, { record_id: '42' }]) {
      await assert.rejects(repo.recordAskSession(actor(), { ...input, ...bad }), domainError(422, 'INVALID_ASK_SESSION'));
    }
  });

  it('shows members their own history and admins the whole org', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    await repo.listAskSessions(actor());
    await repo.listAskSessions(ADMIN, { limit: 1000 });
    await repo.listAskSessions(ADMIN, { actorId: 'rep_1', limit: 5 });
    assert.deepEqual(pool.statements().map((c) => c.values), [['rep_1', 50], [null, 100], ['rep_1', 5]]);
    assert.match(pool.calls[0].text, /^BEGIN READ ONLY;/);
    await assert.rejects(repo.listAskSessions(actor(), { actorId: 'boss' }), domainError(403, 'FORBIDDEN'));
  });

  it('returns null for an unknown or malformed session id', async () => {
    const repo = new CrmV22Repository(mockPool());
    assert.equal(await repo.getAskSession(actor(), SUGGESTION), null);
    assert.equal(await repo.getAskSession(actor(), 'nope'), null);
  });

  it('appends one receipt, and refuses read-only actors, non-objects, and unknown sessions', async () => {
    const pool = mockPool((text, values) => (values?.[0] === SUGGESTION ? { rows: [{ id: SUGGESTION }] } : undefined));
    const repo = new CrmV22Repository(pool);
    await repo.appendExecutedAskAction(actor(), SUGGESTION, { action: 'create_task' });
    assert.equal(pool.statements()[0].values[3], '{"action":"create_task"}');
    await assert.rejects(repo.appendExecutedAskAction(READER, SUGGESTION, {}), domainError(403, 'FORBIDDEN'));
    await assert.rejects(repo.appendExecutedAskAction(actor(), SUGGESTION, []), domainError(422, 'INVALID_ASK_SESSION'));
    await assert.rejects(repo.appendExecutedAskAction(actor(), OTHER_SUGGESTION, {}), domainError(404, 'ASK_SESSION_NOT_FOUND'));
  });
});

describe('capture suggestions with a mock pool', () => {
  const input = { entity_kind: 'person', source_kind: 'email', email_norm: ' Maya@Northstar.co', full_name: 'Maya de la Cruz' };

  it('normalizes the contact and splits the full name', async () => {
    const pool = mockPool((text) => (text.startsWith('INSERT') ? { rows: [suggestionRow()] } : undefined));
    await new CrmV22Repository(pool).upsertCaptureSuggestion(actor(), input);
    const { text, values } = pool.statements()[0];
    assert.match(text, /ON CONFLICT \(org_id, dedupe_key\) DO UPDATE .* WHERE s\.status = 'pending'/);
    assert.deepEqual(values.slice(1, 11), [
      'email:maya@northstar.co', 'person', 'create', 'email', null, null, 'maya@northstar.co', 'Maya de la Cruz', 'Maya', 'de la Cruz',
    ]);
    assert.equal(values[16], 0.8);
  });

  it('returns a dismissed suggestion untouched', async () => {
    const dismissed = suggestionRow({ status: 'dismissed' });
    const pool = mockPool((text) => (text.startsWith('SELECT') ? { rows: [dismissed] } : undefined));
    assert.equal(await new CrmV22Repository(pool).upsertCaptureSuggestion(actor(), input), dismissed);
  });

  it('rejects bad input before touching the database', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    for (const bad of [
      { email_norm: null },
      { entity_kind: 'deal' },
      { action_kind: 'delete' },
      { source_kind: 'fax' },
      { confidence: 1.01 },
      { confidence: Number.NaN },
      { matched_person_id: '42' },
    ]) {
      await assert.rejects(repo.upsertCaptureSuggestion(actor(), { ...input, ...bad }), domainError(422, 'INVALID_CAPTURE_SUGGESTION'));
    }
    await assert.rejects(repo.upsertCaptureSuggestion(READER, input), domainError(403, 'FORBIDDEN'));
    assert.equal(pool.statements().length, 0);
  });

  it('lists pending suggestions unless told otherwise', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    await repo.listCaptureSuggestions(actor());
    await repo.listCaptureSuggestions(actor(), { status: 'all', limit: 0 });
    assert.deepEqual(pool.statements().map((c) => c.values), [['pending', 50], [null, 1]]);
    await assert.rejects(repo.listCaptureSuggestions(actor(), { status: 'new' }), domainError(422, 'INVALID_CAPTURE_SUGGESTION'));
  });

  it('creates the company, then the person linked to it, and audits all three', async () => {
    const pool = acceptPool();
    const result = await new CrmV22Repository(pool).acceptCaptureSuggestion(actor(), SUGGESTION);
    assert.equal(result.created_company_id, COMPANY);
    assert.equal(result.created_person_id, PERSON);
    assert.equal(result.merged_existing, false);
    assert.equal(result.suggestion.status, 'accepted');
    assert.equal(result.suggestion.resolved_by, 'rep_1');

    const person = pool.calls.find((c) => c.text.startsWith('INSERT INTO public.crm_people'));
    assert.deepEqual(person.values, ['org_a', 'Maya', 'Chen', 'maya@northstar.co', 'VP of Wholesale', COMPANY, 'rep_1']);
    assert.deepEqual(audits(pool).map((a) => [a.object, a.id, a.action]), [
      ['company', COMPANY, 'record.created'],
      ['person', PERSON, 'record.created'],
      ['capture_suggestion', SUGGESTION, 'capture.accepted'],
    ]);
    assert.equal(pool.calls.filter((c) => c.text.startsWith('BEGIN')).length, 1);
    assert.equal(pool.calls.at(-1).text, 'COMMIT');
  });

  it('fills only the gaps of an existing person', async () => {
    const pool = acceptPool({
      company: { id: COMPANY },
      person: { id: PERSON, first_name: 'May', last_name: ' ', title: null, company_id: 'other-company' },
    });
    const result = await new CrmV22Repository(pool).acceptCaptureSuggestion(actor(), SUGGESTION);
    assert.equal(result.merged_existing, true);
    assert.equal(result.created_person_id, PERSON);
    const update = pool.calls.find((c) => c.text.startsWith('UPDATE public.crm_people'));
    assert.deepEqual(update.values, [PERSON, null, 'Chen', 'VP of Wholesale', null]);
    assert.deepEqual(audits(pool)[0].changes, {
      last_name: { before: ' ', after: 'Chen' },
      title: { before: null, after: 'VP of Wholesale' },
    });
  });

  it('leaves a complete person alone', async () => {
    const person = { id: PERSON, first_name: 'Maya', last_name: 'Chen', title: 'CEO', company_id: COMPANY };
    const pool = acceptPool({ company: { id: COMPANY }, person });
    await new CrmV22Repository(pool).acceptCaptureSuggestion(actor(), SUGGESTION);
    assert.ok(!pool.calls.some((c) => c.text.startsWith('UPDATE public.crm_people')));
    assert.deepEqual(audits(pool).map((a) => a.action), ['capture.accepted']);
  });

  it('accepts a company without a person, and a person without a company', async () => {
    const companyOnly = acceptPool({ suggestion: suggestionRow({ email_norm: null }) });
    const a = await new CrmV22Repository(companyOnly).acceptCaptureSuggestion(actor(), SUGGESTION);
    assert.deepEqual([a.created_company_id, a.created_person_id, a.merged_existing], [COMPANY, null, false]);

    const personOnly = acceptPool({ suggestion: suggestionRow({ company_name: null, company_domain: null }) });
    const b = await new CrmV22Repository(personOnly).acceptCaptureSuggestion(actor(), SUGGESTION);
    assert.deepEqual([b.created_company_id, b.created_person_id, b.merged_existing], [null, PERSON, false]);
  });

  it('refuses resolved, unknown, and malformed suggestions and rolls back', async () => {
    for (const status of ['accepted', 'dismissed']) {
      const pool = acceptPool({ suggestion: suggestionRow({ status }) });
      await assert.rejects(new CrmV22Repository(pool).acceptCaptureSuggestion(actor(), SUGGESTION), domainError(409, 'CAPTURE_ALREADY_RESOLVED'));
      assert.equal(pool.calls.at(-1).text, 'ROLLBACK');
      assert.equal(pool.released, 1);
    }
    const missing = new CrmV22Repository(acceptPool({ suggestion: null }));
    for (const id of [SUGGESTION, 'nope']) {
      await assert.rejects(missing.acceptCaptureSuggestion(actor(), id), domainError(404, 'CAPTURE_SUGGESTION_NOT_FOUND'));
    }
    await assert.rejects(missing.acceptCaptureSuggestion(READER, SUGGESTION), domainError(403, 'FORBIDDEN'));
  });

  it('dismisses once and never undoes an accept', async () => {
    const withStatus = (status) =>
      mockPool((text) => {
        if (text.includes('FOR UPDATE')) return { rows: [suggestionRow({ status })] };
        if (text.startsWith('UPDATE')) return { rows: [suggestionRow({ status: 'dismissed' })] };
        return undefined;
      });
    assert.equal((await new CrmV22Repository(withStatus('pending')).dismissCaptureSuggestion(actor(), SUGGESTION)).status, 'dismissed');
    const again = withStatus('dismissed');
    await new CrmV22Repository(again).dismissCaptureSuggestion(actor(), SUGGESTION);
    assert.ok(!again.calls.some((c) => c.text.startsWith('UPDATE')));
    await assert.rejects(
      new CrmV22Repository(withStatus('accepted')).dismissCaptureSuggestion(actor(), SUGGESTION),
      domainError(409, 'CAPTURE_ALREADY_RESOLVED'),
    );
  });
});

describe('batch accept with a mock pool', () => {
  it('accepts each suggestion in its own transaction and reports the ones it skipped', async () => {
    const single = acceptPool();
    const pool = mockPool((text, values) => {
      if (text.startsWith('SELECT id FROM public.crm_capture_suggestions')) return { rows: [{ id: SUGGESTION }] };
      return single.query(text, values);
    });
    const result = await new CrmV22Repository(pool).acceptCaptureSuggestionsBatch(actor(), {
      ids: [SUGGESTION.toUpperCase(), OTHER_SUGGESTION, 'nope'],
      minConfidence: 0.85,
    });
    assert.equal(result.accepted.length, 1);
    assert.deepEqual(result.skipped_ids, [OTHER_SUGGESTION, 'nope']);
    assert.deepEqual(pool.statements()[0].values, [[SUGGESTION, OTHER_SUGGESTION], 0.85, 3]);
    assert.equal(pool.calls.filter((c) => c.text === 'COMMIT').length, 2);
  });

  it('skips a suggestion that someone else resolved in the meantime', async () => {
    const pool = mockPool((text) => {
      if (text.startsWith('SELECT id FROM')) return { rows: [{ id: SUGGESTION }] };
      if (text.includes('FOR UPDATE')) return { rows: [suggestionRow({ status: 'dismissed' })] };
      return undefined;
    });
    const result = await new CrmV22Repository(pool).acceptCaptureSuggestionsBatch(actor(), { minConfidence: 0.8 });
    assert.deepEqual(result, { accepted: [], skipped_ids: [SUGGESTION] });
  });

  it('requires a selection, and a ledger receipt from agents', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    const agent = actor({ actorKind: 'agent', sourceKind: 'agent' });
    await assert.rejects(repo.acceptCaptureSuggestionsBatch(actor(), {}), domainError(422, 'INVALID_CAPTURE_SUGGESTION'));
    await assert.rejects(repo.acceptCaptureSuggestionsBatch(READER, { minConfidence: 0.9 }), domainError(403, 'FORBIDDEN'));
    await assert.rejects(repo.acceptCaptureSuggestionsBatch(agent, { minConfidence: 0.9 }), domainError(403, 'WARRANT_REQUIRED'));
    await assert.rejects(
      repo.acceptCaptureSuggestionsBatch(actor({ agentPrincipal: { id: 'a' } }), { minConfidence: 0.9 }),
      domainError(403, 'WARRANT_REQUIRED'),
    );
    assert.equal(pool.calls.length, 0);
    const approved = { ...agent, ledgerReceiptId: 'rcpt_1' };
    assert.deepEqual(await repo.acceptCaptureSuggestionsBatch(approved, { minConfidence: 0.9 }), { accepted: [], skipped_ids: [] });
  });
});

describe('shared inbox with a mock pool', () => {
  const thread = { thread_key: `deal:${DEAL}`, object_slug: 'deal', record_id: DEAL };

  it('looks up valid keys once each and skips the query when there are none', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    await repo.getThreadStatesByKeys(actor(), [`deal:${DEAL}`, `DEAL:${DEAL}`, 'junk']);
    assert.deepEqual(pool.statements()[0].values, [[`deal:${DEAL}`]]);
    assert.deepEqual(await repo.getThreadStatesByKeys(actor(), ['junk']), []);
    assert.deepEqual(await repo.listThreadNotesByKeys(actor(), []), []);
    assert.equal(pool.statements().length, 1);
  });

  it('snoozes when only a time is given', async () => {
    const pool = mockPool(() => ({ rows: [{}] }));
    await new CrmV22Repository(pool).upsertThreadState(actor(), { ...thread, snoozed_until: '2027-01-04T09:00:00Z' });
    const { values } = pool.statements()[0];
    assert.deepEqual([values[4], values[7]], ['snoozed', '2027-01-04T09:00:00.000Z']);
  });

  it('rejects mismatched, malformed, and read-only changes', async () => {
    const pool = mockPool();
    const repo = new CrmV22Repository(pool);
    for (const bad of [
      { record_id: OTHER_DEAL },
      { object_slug: 'person' },
      { status: 'archived' },
      { priority: 'low' },
      { snoozed_until: 'tomorrow-ish' },
      { assignee_actor_id: 'x'.repeat(257) },
      { tags: 'vip' },
      { tags: [''] },
      { tags: ['x'.repeat(41)] },
      { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
    ]) {
      await assert.rejects(repo.upsertThreadState(actor(), { ...thread, ...bad }), domainError(422, 'INVALID_THREAD_STATE'), JSON.stringify(bad));
    }
    await assert.rejects(repo.upsertThreadState(actor(), { ...thread, thread_key: 'deal' }), domainError(422, 'INVALID_THREAD'));
    await assert.rejects(repo.upsertThreadState(READER, thread), domainError(403, 'FORBIDDEN'));
    assert.equal(pool.calls.length, 0);
  });

  it('stores a note with its mentions', async () => {
    const pool = mockPool(() => ({ rows: [{ id: 'n1' }] }));
    const repo = new CrmV22Repository(pool);
    await repo.addThreadNote(actor(), { thread_key: `deal:${DEAL}`, body_text: ' @Sam please call maya@northstar.co ', author_name: 'Rep One' });
    assert.deepEqual(pool.statements()[0].values, [
      'org_a', `deal:${DEAL}`, 'rep_1', 'Rep One', '@Sam please call maya@northstar.co', '["sam"]',
    ]);
    for (const body_text of [undefined, '  ', 'x'.repeat(8001)]) {
      await assert.rejects(repo.addThreadNote(actor(), { thread_key: `deal:${DEAL}`, body_text }), domainError(422, 'INVALID_THREAD_NOTE'));
    }
    await assert.rejects(repo.addThreadNote(actor(), { thread_key: 'junk', body_text: 'x' }), domainError(422, 'INVALID_THREAD'));
    await assert.rejects(repo.listThreadNotes(actor(), 'junk'), domainError(422, 'INVALID_THREAD'));
    await assert.rejects(repo.addThreadNote(READER, { thread_key: `deal:${DEAL}`, body_text: 'x' }), domainError(403, 'FORBIDDEN'));
  });
});

describe('CrmV22Repository on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG_A = `org_v22_a_${run}`;
  const ORG_B = `org_v22_b_${run}`;
  const rep = actor({ orgId: ORG_A });
  const admin = { ...ADMIN, orgId: ORG_A };
  const outsider = { ...ADMIN, orgId: ORG_B };
  // node --test runs files in parallel, so this suite gets its own database and login role.
  const scratch = `crm_v22_test_${run}`;
  const appPassword = 'crm_app_v22_test_password_2026';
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
    repo = new CrmV22Repository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  const inOrg = (sql, values) => withOrgTx(appPool, ORG_A, (client) => client.query(sql, values)).then((res) => res.rows);
  const suggest = (overrides = {}) =>
    repo.upsertCaptureSuggestion(rep, { entity_kind: 'person_and_company', source_kind: 'email', ...overrides });

  it('has FORCE RLS on every table and the new heartbeat counters', async () => {
    const res = await adminPool.query(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity ORDER BY relname`,
      [TABLES],
    );
    assert.deepEqual(res.rows.map((r) => r.relname), [...TABLES].sort());
    await inOrg('INSERT INTO public.crm_worker_heartbeats (org_id) VALUES ($1)', [ORG_A]);
    assert.deepEqual(await inOrg('SELECT snoozed_reopened, captures_found FROM public.crm_worker_heartbeats'), [
      { snoozed_reopened: 0, captures_found: 0 },
    ]);
  });

  it('records Ask sessions, keeps them private to the asker, and appends receipts in order', async () => {
    const session = await repo.recordAskSession(rep, {
      question: 'Q',
      answer_markdown: 'A',
      citations: [{ record_id: DEAL }],
      proposed_actions: ['call'],
      record_object_slug: 'deal',
      record_id: DEAL,
    });
    assert.deepEqual([session.citations_json, session.proposed_actions_json, session.executed_actions_json], [[{ record_id: DEAL }], ['call'], []]);
    await repo.appendExecutedAskAction(rep, session.id, { n: 1 });
    await repo.appendExecutedAskAction(rep, session.id, { n: 2, tags: ['x'] });
    assert.deepEqual((await repo.getAskSession(rep, session.id)).executed_actions_json, [{ n: 1 }, { n: 2, tags: ['x'] }]);

    const colleague = { ...rep, actorId: 'rep_2' };
    assert.deepEqual(await repo.listAskSessions(colleague), []);
    assert.equal(await repo.getAskSession(colleague, session.id), null);
    assert.equal((await repo.listAskSessions(rep)).length, 1);
    assert.equal((await repo.listAskSessions(admin)).length, 1);
    assert.equal(await repo.getAskSession(outsider, session.id), null);
  });

  it('refreshes a pending suggestion without losing what it knew', async () => {
    const first = await suggest({ email_norm: 'ana@acme.io', full_name: 'Ana Ruiz', job_title: 'CEO', confidence: 0.9, metadata: { a: 1 } });
    assert.equal(first.confidence, 0.9);
    const second = await suggest({ email_norm: 'ANA@acme.io', source_kind: 'booking', company_domain: 'acme.io', confidence: 0.7, metadata: { b: 2 } });
    assert.equal(second.id, first.id);
    assert.deepEqual(
      [second.full_name, second.job_title, second.company_domain, second.source_kind, second.confidence, second.metadata_json],
      ['Ana Ruiz', 'CEO', 'acme.io', 'booking', 0.9, { a: 1, b: 2 }],
    );
  });

  it('never brings back a dismissed suggestion', async () => {
    const { id } = await suggest({ email_norm: 'spam@vendor.io' });
    await repo.dismissCaptureSuggestion(rep, id);
    const again = await suggest({ email_norm: 'spam@vendor.io', full_name: 'Very Keen', confidence: 1 });
    assert.deepEqual([again.id, again.status, again.full_name, again.resolved_by], [id, 'dismissed', null, 'rep_1']);
    assert.ok(!(await repo.listCaptureSuggestions(rep)).some((s) => s.id === id));
    assert.equal((await repo.getCaptureSuggestion(rep, id)).status, 'dismissed');
    await assert.rejects(repo.acceptCaptureSuggestion(rep, id), domainError(409, 'CAPTURE_ALREADY_RESOLVED'));
  });

  it('creates one company for two colleagues accepted at the same moment', async () => {
    const both = await Promise.all(
      ['maya', 'sam'].map((name) =>
        suggest({ email_norm: `${name}@northstar.co`, full_name: `${name} Chen`, company_name: 'Northstar', company_domain: 'northstar.co' }),
      ),
    );
    const [a, b] = await Promise.all(both.map((s) => repo.acceptCaptureSuggestion(rep, s.id)));
    assert.equal(a.created_company_id, b.created_company_id);
    assert.notEqual(a.created_person_id, b.created_person_id);
    const people = await inOrg(`SELECT first_name, company_id, owner_id FROM public.crm_people WHERE primary_email_norm LIKE '%@northstar.co' ORDER BY 1`);
    assert.deepEqual(people, ['maya', 'sam'].map((first_name) => ({ first_name, company_id: a.created_company_id, owner_id: 'rep_1' })));
    const trail = await inOrg(`SELECT action FROM public.crm_audit_events WHERE record_id = ANY($1::uuid[]) ORDER BY action`, [
      [a.created_company_id, a.created_person_id, a.suggestion.id],
    ]);
    assert.deepEqual(trail.map((r) => r.action), ['capture.accepted', 'record.created', 'record.created']);
  });

  it('lets only one of two simultaneous accepts win', async () => {
    const { id } = await suggest({ email_norm: 'race@race.io' });
    const results = await Promise.allSettled([repo.acceptCaptureSuggestion(rep, id), repo.acceptCaptureSuggestion(admin, id)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'CAPTURE_ALREADY_RESOLVED');
  });

  it('completes an existing person without overwriting anything', async () => {
    const [{ id }] = await inOrg(
      `INSERT INTO public.crm_people (org_id, first_name, primary_email_norm, owner_id) VALUES ($1, 'Lee', 'lee@oak.com', 'rep_9') RETURNING id`,
      [ORG_A],
    );
    const suggestion = await suggest({ email_norm: 'lee@oak.com', full_name: 'Leonard Oak', job_title: 'Buyer', company_name: 'Oak', company_domain: 'oak.com' });
    const result = await repo.acceptCaptureSuggestion(rep, suggestion.id);
    assert.deepEqual([result.created_person_id, result.merged_existing], [id, true]);
    const [person] = await inOrg('SELECT first_name, last_name, title, company_id, owner_id FROM public.crm_people WHERE id = $1', [id]);
    assert.deepEqual(person, { first_name: 'Lee', last_name: 'Oak', title: 'Buyer', company_id: result.created_company_id, owner_id: 'rep_9' });
  });

  it('reuses a company by name when there is no domain', async () => {
    const accept = async (email_norm, company_name) => {
      const { id } = await suggest({ email_norm, company_name });
      return (await repo.acceptCaptureSuggestion(rep, id)).created_company_id;
    };
    assert.equal(await accept('a@gmail.com', 'Corner Bakery'), await accept('b@gmail.com', 'corner bakery'));
  });

  it('batch accepts by confidence and by id', async () => {
    const low = await suggest({ email_norm: 'low@batch.io', confidence: 0.96 });
    const high = await suggest({ email_norm: 'high@batch.io', confidence: 0.98 });
    const byConfidence = await repo.acceptCaptureSuggestionsBatch(rep, { minConfidence: 0.97 });
    assert.deepEqual(byConfidence.accepted.map((r) => r.suggestion.id), [high.id]);
    const byId = await repo.acceptCaptureSuggestionsBatch(rep, { ids: [low.id, high.id] });
    assert.deepEqual(byId.accepted.map((r) => r.suggestion.id), [low.id]);
    assert.deepEqual(byId.skipped_ids, [high.id]);
    assert.deepEqual((await repo.acceptCaptureSuggestionsBatch(rep, { ids: [] })).accepted, []);
  });

  it('keeps omitted thread fields, clears nulls, and drops the timer when a thread leaves snooze', async () => {
    const thread = { thread_key: `deal:${DEAL}`, object_slug: 'deal', record_id: DEAL };
    const created = await repo.upsertThreadState(rep, { ...thread, assignee_actor_id: 'rep_2', priority: 'high', tags: ['vip', 'vip'] });
    assert.deepEqual([created.status, created.snoozed_until, created.tags_json], ['open', null, ['vip']]);

    const until = new Date(Date.now() + 86_400_000);
    const snoozed = await repo.upsertThreadState(rep, { ...thread, status: 'snoozed', snoozed_until: until });
    assert.deepEqual(
      [snoozed.status, snoozed.snoozed_until, snoozed.assignee_actor_id, snoozed.priority, snoozed.tags_json],
      ['snoozed', until, 'rep_2', 'high', ['vip']],
    );
    const tagged = await repo.upsertThreadState(rep, { ...thread, tags: [], assignee_actor_id: null });
    assert.deepEqual([tagged.status, tagged.snoozed_until, tagged.assignee_actor_id, tagged.tags_json], ['snoozed', until, null, []]);

    for (const status of ['open', 'closed']) {
      await repo.upsertThreadState(rep, { ...thread, snoozed_until: until });
      const left = await repo.upsertThreadState(rep, { ...thread, status, snoozed_until: until });
      assert.deepEqual([left.status, left.snoozed_until], [status, null]);
    }
    assert.equal((await repo.getThreadStatesByKeys(rep, [thread.thread_key]))[0].status, 'closed');
    assert.deepEqual(await repo.getThreadStatesByKeys(outsider, [thread.thread_key]), []);
  });

  it('reopens only expired snoozes, once, within the limit', async () => {
    const snooze = (n, snoozed_until) => {
      const record_id = `01944444-3000-7000-8000-0000000001${n}`;
      return repo.upsertThreadState(rep, {
        thread_key: `person:${record_id}`, object_slug: 'person', record_id, status: 'snoozed', assignee_actor_id: 'rep_2', snoozed_until,
      });
    };
    const oldest = await snooze(10, new Date(Date.now() - 60_000));
    const newer = await snooze(11, new Date(Date.now() - 30_000));
    await snooze(12, new Date(Date.now() + 60_000));
    await snooze(13, null);

    assert.deepEqual(await repo.reopenExpiredSnoozedThreads(ORG_B), []);
    assert.deepEqual(await repo.reopenExpiredSnoozedThreads(ORG_A, 1), [
      { thread_key: oldest.thread_key, object_slug: 'person', record_id: oldest.record_id, assignee_actor_id: 'rep_2' },
    ]);
    const rest = await Promise.all([repo.reopenExpiredSnoozedThreads(ORG_A), repo.reopenExpiredSnoozedThreads(ORG_A)]);
    assert.deepEqual(rest.flat().map((t) => t.thread_key), [newer.thread_key]);
    const [state] = await repo.getThreadStatesByKeys(rep, [newer.thread_key]);
    assert.deepEqual([state.status, state.snoozed_until], ['open', null]);
  });

  it('lists notes oldest first per thread', async () => {
    const other = `deal:${OTHER_DEAL}`;
    await repo.addThreadNote(rep, { thread_key: `deal:${DEAL}`, body_text: 'one @sam' });
    await repo.addThreadNote(admin, { thread_key: other, body_text: 'two' });
    await repo.addThreadNote(rep, { thread_key: `deal:${DEAL}`, body_text: 'three' });
    const notes = await repo.listThreadNotes(rep, `deal:${DEAL}`);
    assert.deepEqual(notes.map((n) => [n.body_text, n.mentions_json]), [['one @sam', ['sam']], ['three', []]]);
    assert.deepEqual((await repo.listThreadNotesByKeys(rep, [`deal:${DEAL}`, other])).map((n) => n.body_text), ['one @sam', 'two', 'three']);
    assert.deepEqual(await repo.listThreadNotes(outsider, other), []);
  });

  it('blocks writes into another org', async () => {
    const statements = {
      crm_agent_ask_sessions: `(org_id, actor_id, question, answer_markdown) VALUES ($1, 'x', 'q', 'a')`,
      crm_capture_suggestions: `(org_id, dedupe_key, entity_kind, source_kind) VALUES ($1, 'email:x', 'person', 'email')`,
      crm_inbox_thread_states: `(org_id, thread_key, object_slug, record_id, updated_by) VALUES ($1, 'k', 'deal', '${DEAL}', 'x')`,
      crm_inbox_thread_notes: `(org_id, thread_key, author_actor_id, body_text) VALUES ($1, 'k', 'x', 'b')`,
    };
    assert.deepEqual(Object.keys(statements), TABLES);
    for (const [table, values] of Object.entries(statements)) {
      await assert.rejects(inOrg(`INSERT INTO public.${table} ${values}`, [ORG_B]), { code: '42501' }, table);
    }
  });
});
