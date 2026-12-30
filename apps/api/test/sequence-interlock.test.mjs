import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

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
