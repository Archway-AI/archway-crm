import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const pool = {
  async connect() {
    return { query: async () => ({ rows: [] }), release() {} };
  },
};

async function digest(events, dispatch = true) {
  const { app } = createCrmApp({
    repo: { pool, getPipelineBoard: async () => null },
    mail: new SandboxMailTransport(),
    events,
    auth: { standaloneToken: 'test', defaultOrgId: 'org_test' },
  });
  const response = await app.request('/v1/reports/executive-digest', {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({ dispatch_webhooks: dispatch }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ok(result.digest.headline);
  return result;
}

test('an enqueue failure still returns the digest without claiming dispatch', async t => {
  t.mock.method(console, 'error', () => {});
  const fetch = t.mock.fn();
  const result = await digest(new ConnectionsEventEmitter({ pool, url: 'https://events.invalid', fetch }));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(result.webhooks_dispatched, false);
  assert.equal(result.webhook_status, 'failed');
});

test('digest dispatch distinguishes a settled retry, a permanent failure and acceptance', async t => {
  t.mock.method(console, 'error', () => {});
  const outbox = { async connect() {
    return { query: async () => ({ rows: [{ attempts: 1 }], rowCount: 1 }), release() {} };
  } };
  for (const [status, expected] of [[503, 'queued'], [400, 'failed'], [204, 'accepted']]) {
    const events = new ConnectionsEventEmitter({
      pool: outbox, url: 'https://events.invalid', fetch: async () => new Response(null, { status }),
    });
    const result = await digest(events);
    assert.equal(result.webhook_status, expected);
    assert.equal(result.webhooks_dispatched, status === 204);
    assert.equal('connectionsStatus' in events.emitted[0].event, false);
  }
});

test('local publication and a preview never certify remote delivery', async () => {
  const events = new ConnectionsEventEmitter();
  const preview = await digest(events, false);
  assert.equal(preview.webhook_status, 'not_requested');
  assert.equal(events.emitted.length, 0);
  const local = await digest(events);
  assert.equal(local.webhook_status, 'unconfirmed');
  assert.equal(local.webhooks_dispatched, false);
});
