import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

test('template listing exposes the current automated outbound interlock without blocking reads', async t => {
  const previous = process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
  t.after(() => {
    if (previous === undefined) delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
    else process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = previous;
  });
  const { app } = createCrmApp({
    repo: { pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) } },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test' },
  });
  for (const [flag, expected] of [['0', false], ['1', true], [' Yes ', true], ['FALSE', false]]) {
    process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = flag;
    const res = await app.request('/v1/sequence-templates', { headers: { authorization: 'Bearer test' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.templates, []);
    assert.equal(body.automated_outbound_interlocked, expected);
  }
});

test('detached, automation and MCP replays keep one open run per cadence and person', async t => {
  const person = '01944444-2000-7000-8000-000000000002';
  const mailbox = '01944444-9000-7000-8000-000000000001';
  const rule = {
    slug: 'rule_replay', enabled: true, trigger_event: 'crm_test_enroll', filter_json: null,
    actions_json: [
      { type: 'enroll_cadence', cadence_slug: 'rule_intro' },
      { type: 'create_task', title: 'Enrollment processed' },
    ],
  };
  const runs = [];
  const execute = async (sql, params) => {
    if (sql.includes('FROM public.crm_playbook_rules')) return { rows: [rule] };
    if (sql.includes('FROM public.crm_mailboxes')) return { rows: [{ id: mailbox }] };
    if (sql.includes('FROM public.crm_cadence_runs')) {
      const values = params.flat();
      return { rows: runs.filter(run => values.includes(run.person_id) && values.includes(run.cadence_slug)) };
    }
    if (sql.includes('INSERT INTO public.crm_cadence_runs')) {
      const run = { id: 'run-' + runs.length, person_id: params[3], cadence_slug: params[1], status: 'active' };
      runs.push(run);
      return { rows: [run] };
    }
    return { rows: [] };
  };
  let pending = Promise.resolve();
  const connect = async () => {
    let unlock;
    return {
      async query(sql, params) {
        if (sql.includes('pg_advisory_xact_lock')) {
          const previous = pending;
          pending = new Promise(resolve => { unlock = resolve; });
          await previous;
        }
        return execute(sql, params);
      },
      release() { unlock?.(); },
    };
  };
  const createTask = t.mock.fn();
  const events = new ConnectionsEventEmitter();
  const { app } = createCrmApp({
    repo: { pool: { connect }, createTask },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test', defaultOrgId: 'org_replay' }, events,
  });

  await t.test('repeated playbook triggers still execute the following action', async t => {
    for (const count of [1, 2]) {
      await events.emit('org_replay', rule.trigger_event, { person_id: person });
      await t.waitFor(() => assert.equal(createTask.mock.callCount(), count));
      assert.equal(runs.filter(run => run.cadence_slug === 'rule_intro').length, 1);
    }
  });

  await t.test('concurrent and sequential detached replays return a conflict', async () => {
    const enroll = async () => {
      const response = await app.request('/v1/cadences/enroll', {
        method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify({ person_id: person, mailbox_id: mailbox, cadence_slug: 'custom_intro',
          steps: [{ subject: 'Intro', body_text: 'Welcome' }] }),
      });
      return { status: response.status, body: await response.json() };
    };
    const attempts = await Promise.all([enroll(), enroll()]);
    assert.deepEqual(attempts.map(row => row.status).sort(), [201, 409]);
    const replay = await enroll();
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error.code, 'ALREADY_ENROLLED');
    assert.equal(runs.filter(run => run.cadence_slug === 'custom_intro').length, 1);
  });

  await t.test('MCP reports the duplicate as a tool error', async () => {
    const enroll = async id => {
      const response = await app.request('/v1/mcp', {
        method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id, method: 'tools/call',
          params: { name: 'crm_enroll_cadence', arguments: {
            person_id: person, mailbox_id: mailbox, cadence_slug: 'mcp_intro',
            steps: [{ subject: 'Intro', body_text: 'Welcome' }],
          } },
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    assert.equal((await enroll(1)).structuredContent.run.cadence_slug, 'mcp_intro');
    const replay = await enroll(2);
    assert.equal(replay.isError, true);
    assert.equal(JSON.parse(replay.content[0].text).code, 'ALREADY_ENROLLED');
    assert.equal(runs.filter(run => run.cadence_slug === 'mcp_intro').length, 1);
  });
});

test('only the exact active sequence preview can create automatic or reviewed runs', async t => {
  const previous = process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
  process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
    else process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = previous;
  });
  const person = { id: '01944444-2000-7000-8000-000000000002', primary_email_norm: 'buyer@example.test' };
  const mailbox = { id: '01944444-9000-7000-8000-000000000001', email_address: 'rep@example.test' };
  const original = {
    id: '01944444-1000-7000-8000-000000000001', slug: 'intro_', name: 'Intro', status: 'active',
    revision_time: '1800000000.000001',
    steps_json: [{ delay_days: 1, subject: 'Hello', body_template: 'Following up.' }],
  };
  let template = original;
  const runs = [];
  const query = async (sql, params) => {
    if (sql.includes('FROM public.crm_sequence_templates')) return { rows: template?.slug === params[0] ? [template] : [] };
    if (sql.includes('FROM public.crm_mailboxes')) return { rows: [mailbox] };
    if (sql.includes('INSERT INTO public.crm_cadence_runs')) {
      const run = { id: 'run-' + runs.length, cadence_slug: params[1], steps: JSON.parse(params[5]) };
      runs.push(run);
      return { rows: [run] };
    }
    return { rows: [] };
  };
  const { app } = createCrmApp({
    repo: {
      pool: { connect: async () => ({ query, release() {} }) },
      getRecordsByIds: async () => [person],
    },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test' }, events: { emit: async () => {} },
  });
  const request = async (path, fields = {}) => {
    const res = await app.request('/v1/cadences/' + path, {
      method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({
        sequence_slug: original.slug,
        ...(path === 'enroll' ? { person_id: person.id, mailbox_id: mailbox.id } : { person_ids: [person.id] }),
        ...fields,
      }),
    });
    return { status: res.status, json: await res.json() };
  };
  const preview = await request('preview-batch');
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.json.assigned, [person.id]);
  const { template_id, template_revision } = preview.json;
  const confirmation = { template_id, template_revision };
  for (const endpoint of ['enroll-batch', 'enroll-reviewed', 'enroll']) {
    for (template of [
      { ...original, steps_json: [{ ...original.steps_json[0], subject: 'Changed' }] },
      { ...original, revision_time: '1800000000.000002' },
      { ...original, status: 'paused' },
      { ...original, status: 'archived' },
      null,
      { ...original, id: '01944444-1000-7000-8000-000000000002' },
    ]) {
      const stale = await request(endpoint, confirmation);
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error.code, 'CADENCE_TEMPLATE_CHANGED');
    }
    template = original;
    for (const incomplete of [{}, { template_id }, { template_revision }]) {
      assert.equal((await request(endpoint, incomplete)).status, 409);
    }
  }
  assert.equal(template_id, original.id);
  assert.ok(template_revision);
  assert.equal(runs.length, 0);
  for (const endpoint of ['enroll-batch', 'enroll-reviewed', 'enroll']) {
    const result = await request(endpoint, { ...confirmation, cadence_slug: 'intro' });
    assert.equal(result.status, 201);
    assert.equal(runs.at(-1).cadence_slug, 'intro_');
    if (endpoint === 'enroll') assert.equal(result.json.run.id, runs.at(-1).id);
    else assert.equal(result.json.enrolled_count, 1);
    assert.deepEqual(runs.at(-1).steps, [
      { delay_hours: 24, subject: 'Hello', body_text: 'Following up.', requires_approval: endpoint === 'enroll-reviewed' },
    ]);
  }

  const copied = { ...confirmation, steps: [{ delay_hours: 0, subject: 'Other', body_text: 'Different.' }] };
  template = { ...original, status: 'paused' };
  const stale = await request('enroll', copied);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'CADENCE_TEMPLATE_CHANGED');
  template = original;
  const saved = await request('enroll', copied);
  assert.equal(saved.status, 201);
  assert.equal(saved.json.run.steps[0].subject, 'Hello');

  const custom = { sequence_slug: undefined, cadence_slug: original.slug, steps: copied.steps };
  const collision = await request('enroll', custom);
  assert.equal(collision.status, 409);
  assert.equal(collision.json.error.code, 'CADENCE_SLUG_IN_USE');
  const detached = await request('enroll', { ...custom, cadence_slug: 'my_custom_intro' });
  assert.equal(detached.status, 201);
  assert.equal(detached.json.run.steps[0].subject, 'Other');

  template = { ...original, slug: 'intro-test' };
  for (const endpoint of ['preview-batch', 'enroll-batch', 'enroll']) {
    const invalid = await request(endpoint, { ...confirmation, sequence_slug: template.slug });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.json.error.code, 'INVALID_CADENCE_SLUG');
  }
});

test('template writes reject identifiers the cadence runner cannot execute', async () => {
  const { app } = createCrmApp({
    repo: { pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) } },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test' },
  });
  for (const slug of ['intro-test', 'Intro', '1start', 'a', 'a'.repeat(64), ' intro ']) {
    const response = await app.request('/v1/sequence-templates', {
      method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ slug, name: 'Intro', steps: [{ delay_days: 0, subject: 'Hi', body_template: 'Hello' }] }),
    });
    assert.equal(response.status, 422, slug);
    assert.equal((await response.json()).error.code, 'INVALID_CADENCE_SLUG');
  }
});

test('saved enrollment resolves prior client slugs without guessing at shared aliases', async t => {
  const person = { id: '01944444-2000-7000-8000-000000000002', primary_email_norm: 'buyer@example.test' };
  const mailbox = { id: '01944444-9000-7000-8000-000000000001', email_address: 'rep@example.test' };
  const template = {
    id: '01944444-1000-7000-8000-000000000001', slug: 'intro_', name: 'Intro', status: 'active',
    revision_time: '1800000000.000001', steps_json: [{ delay_days: 1, subject: 'Hello', body_template: 'Welcome' }],
  };
  const templates = [template];
  const runs = [];
  const events = new ConnectionsEventEmitter();
  const createTask = t.mock.fn();
  const rule = {
    slug: 'legacy_enroll', enabled: true, trigger_event: 'crm_legacy_enroll', filter_json: null,
    actions_json: [
      { type: 'enroll_cadence', cadence_slug: template.slug },
      { type: 'create_task', title: 'Legacy enrollment processed' },
    ],
  };
  const query = async (sql, params) => {
    if (sql.includes('FROM public.crm_playbook_rules')) return { rows: [rule] };
    if (sql.includes('FROM public.crm_sequence_templates')) {
      const matches = sql.includes('slug = $1');
      return { rows: templates.filter(row => (row.slug === params[0]) === matches) };
    }
    if (sql.includes('FROM public.crm_mailboxes')) return { rows: [mailbox] };
    if (sql.includes('FROM public.crm_cadence_runs')) {
      const values = params.flat();
      return { rows: runs.filter(row => values.includes(row.cadence_slug) && values.includes(row.person_id)) };
    }
    if (sql.includes('INSERT INTO public.crm_cadence_runs')) {
      const row = { id: 'unexpected', cadence_slug: params[1], person_id: params[3], status: 'active' };
      runs.push(row);
      return { rows: [row] };
    }
    return { rows: [] };
  };
  const { app } = createCrmApp({
    repo: { pool: { connect: async () => ({ query, release() {} }) }, getRecordsByIds: async () => [person], createTask },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test', defaultOrgId: 'org_legacy' }, events,
  });
  const post = async (endpoint, confirmation = {}) => {
    const response = await app.request('/v1/cadences/' + endpoint, {
      method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ sequence_slug: template.slug, ...confirmation,
        ...(endpoint === 'enroll' ? { person_id: person.id, mailbox_id: mailbox.id } : { person_ids: [person.id] }),
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  for (const [slug, alias, status, other] of [
    ['intro_', 'intro', 'active'], ['intro_', 'intro', 'paused'], ['a'.repeat(63), 'a'.repeat(62), 'paused'],
    ['intro_', 'intro', 'active', 'intro'], ['intro_', 'intro', 'paused', 'intro__'],
    ['intro', 'intro', 'active', 'intro_'],
  ]) {
    await t.test(slug + ' with ' + status + ' run and ' + (other ?? 'no other owner'), async t => {
      template.slug = slug;
      templates.length = 1;
      if (other) templates.push({ slug: other, status: 'archived' });
      const historical = { cadence_slug: alias, status, person_id: person.id };
      runs.splice(0, runs.length, historical);
      const reason = other ? 'CADENCE_LEGACY_ALIAS_AMBIGUOUS' : 'ALREADY_ENROLLED';
      const preview = await post('preview-batch');
      assert.equal(preview.status, 200);
      assert.deepEqual(preview.body.skipped, [{ person_id: person.id, reason }]);
      const { template_id, template_revision } = preview.body;
      const single = await post('enroll', { template_id, template_revision });
      assert.equal(single.status, 409);
      assert.equal(single.body.error.code, reason);
      for (const endpoint of ['enroll-batch', 'enroll-reviewed']) {
        const batch = await post(endpoint, { template_id, template_revision });
        assert.equal(batch.status, 201);
        assert.equal(batch.body.enrolled_count, 0);
        assert.deepEqual(batch.body.skipped, preview.body.skipped);
      }
      const mcp = await app.request('/v1/mcp', {
        method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'crm_enroll_cadence', arguments: {
            person_id: person.id, mailbox_id: mailbox.id, cadence_slug: slug,
            steps: [{ subject: 'Intro', body_text: 'Welcome' }],
          } },
        }),
      });
      assert.equal(mcp.status, 200);
      const { result } = await mcp.json();
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).code, reason);
      assert.deepEqual(runs, [historical]);

      rule.actions_json[0].cadence_slug = slug;
      const before = createTask.mock.callCount();
      await events.emit('org_legacy', rule.trigger_event, { person_id: person.id });
      await t.waitFor(() => assert.equal(createTask.mock.callCount(), before + 1));
      assert.deepEqual(runs, [historical]);
    });
  }
});
