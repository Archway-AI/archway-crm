import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionsEventEmitter, signConnectionsEvent } from '../dist/events.js';

const url = 'https://events.invalid/ingress';

test('standalone emit publishes to current listeners synchronously', async () => {
  const emitter = new ConnectionsEventEmitter();
  const observed = [];
  const unsubscribe = emitter.subscribe('org_a', event => observed.push(event));
  const pending = emitter.emit('org_a', 'crm_task_created', {});
  unsubscribe();
  assert.deepEqual(observed, [await pending]);
});

test('Connections surfaces HTTP 503 and runs independent hooks once', async () => {
  const observed = [];
  const emitter = new ConnectionsEventEmitter({
    url,
    fetch: async () => new Response('untrusted body', { status: 503 }),
    onEmit: event => observed.push(event.event_id),
  });
  await assert.rejects(emitter.emit('org_a', 'crm_lead_routed', {}), /HTTP 503/);
  assert.deepEqual(observed, [emitter.emitted[0].event.event_id]);
});

test('successful delivery sends a signed event with its stable idempotency key', async () => {
  let posted;
  const emitter = new ConnectionsEventEmitter({
    url,
    webhookSecret: 'test-signing-secret',
    fetch: async (_, init) => {
      posted = init;
      return new Response(null, {status: 204});
    },
  });
  const event = await emitter.emit('org_a', 'crm_lead_routed', { score: 97 });
  const headers = new Headers(posted.headers);
  assert.equal(headers.get('idempotency-key'), event.event_id);
  assert.deepEqual(JSON.parse(posted.body), event);
  const signature = headers.get('x-archway-signature');
  assert.equal(signature, signConnectionsEvent(posted.body, 'test-signing-secret', Number(signature.match(/^t=(\d+),/)[1])));
});

test('Connections caps retries and keeps transport details private', async () => {
  const { deliveryStatus } = await import('../dist/connections-outbox.js');
  for (const status of [null, 408, 429, 500, 503]) {
    assert.equal(deliveryStatus(5, status), 'retrying');
    assert.equal(deliveryStatus(6, status), 'dead_letter');
  }
  for (const status of [301, 400, 404]) assert.equal(deliveryStatus(1, status), 'dead_letter');
  const emitter = new ConnectionsEventEmitter({
    url,
    fetch: async () => { throw new Error('sensitive provider details'); },
  });
  await assert.rejects(emitter.emit('org_a', 'crm_lead_routed', {}), error =>
    /transport failure/.test(error.message) && !error.message.includes('sensitive provider details'));
});

test('enqueue failure has a safe event id and never bypasses the outbox', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const fetch = t.mock.fn(async () => new Response(null, { status: 204 }));
  const pool = { async connect() { throw new Error('private database detail'); } };
  const emitter = new ConnectionsEventEmitter({ url, pool, fetch });
  const local = [];
  emitter.subscribe('org_a', event => local.push(event));
  await assert.rejects(emitter.emit('org_a', 'crm_task_created', { title: 'private' }), error =>
    /enqueue/.test(error.message) && !error.message.includes('private'));
  const receipt = await emitter.afterCommit().emit('org_a', 'crm_task_created', { title: 'private' });
  assert.equal(receipt.deliveryFailure, 'enqueue');
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(local.length, 1);
  assert.equal(local[0].event_id, receipt.event_id);
  assert.equal('deliveryFailure' in local[0], false);
  assert.equal(errors.mock.callCount(), 2);
  const signal = errors.mock.calls[1].arguments[1];
  assert.equal(signal.phase, 'enqueue');
  assert.equal(signal.event_id, receipt.event_id);
  assert.equal(signal.outcome, 'unconfirmed');
  assert.doesNotMatch(JSON.stringify(errors.mock.calls), /private|org_a|events\.invalid/);
});

test('post-commit settlement is distinguished from a failed HTTP attempt', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let calls = 0;
  const pool = { async connect() {
    if (++calls > 1) throw new Error('private database detail');
    return { query: async () => ({ rows: [{ attempts: 1 }] }), release() {} };
  } };
  const fetch = t.mock.fn(async () => new Response(null, { status: 204 }));
  const emitter = new ConnectionsEventEmitter({ pool, url, fetch });
  const receipt = await emitter.afterCommit().emit('org_a', 'crm_task_created', {});
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(receipt.deliveryFailure, 'settle');
  assert.equal(errors.mock.calls[0].arguments[1].http_status, 204);
  assert.equal(errors.mock.calls[0].arguments[1].event_id, receipt.event_id);
  await assert.rejects(emitter.afterCommit().emit('org_a', 'crm_task_created', { invalid: 1n }), TypeError);
});

test('staged record publication requires an insert receipt and a successful outer commit', async t => {
  const { mutateWithRecordEvent } = await import('../dist/record-events.js');
  const errors = t.mock.method(console, 'error', () => {});
  const fetch = t.mock.fn(async () => new Response(null, { status: 204 }));
  const emitter = new ConnectionsEventEmitter({ url, pool: {}, fetch });
  const local = [];
  emitter.subscribe('org_a', event => local.push(event));
  const mutate = rows => mutateWithRecordEvent(emitter.afterCommit(), 'org_a', 'crm_record_created',
    async beforeCommit => {
      await beforeCommit({ query: async () => ({ rows }) }, { id: 'private' });
      throw new Error('outer transaction failed');
    },
    record => ({ record_id: record.id }),
  );
  await assert.rejects(mutate([]), { code: 'CONNECTIONS_ENQUEUE_FAILED', status: 503 });
  const signal = errors.mock.calls[0].arguments[1];
  assert.equal(signal.outcome, 'rollback');
  assert.equal(signal.phase, 'enqueue');
  assert.match(signal.event_id, /^evt_/);
  assert.doesNotMatch(JSON.stringify(signal), /private|org_a|events\.invalid/);
  await assert.rejects(mutate([{ attempts: 1 }]), /outer transaction failed/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(local, []);
});

test('only configured durable delivery stages events in the CRM transaction', async () => {
  const { mutateWithRecordEvent } = await import('../dist/record-events.js');
  const emitter = new ConnectionsEventEmitter();
  const local = [];
  emitter.subscribe('org_a', event => local.push(event));
  const record = await mutateWithRecordEvent(emitter.afterCommit(), 'org_a', 'crm_record_created',
    async beforeCommit => {
      assert.equal(beforeCommit, undefined);
      assert.deepEqual(local, []);
      return { id: 'standalone' };
    },
    result => ({ record_id: result.id }),
  );
  assert.equal(local[0].properties.record_id, record.id);
  assert.equal(new ConnectionsEventEmitter({ url }).afterCommit().stage, undefined);
  const shadow = new ConnectionsEventEmitter({ url, pool: {} });
  shadow.applyShadowConfig({ enabled: true });
  assert.equal(shadow.afterCommit().stage, undefined);
});

test('a deferred external receipt still precedes publication when the repository skips staging', async () => {
  const { mutateWithRecordEvent } = await import('../dist/record-events.js');
  const order = [];
  const events = {
    stage: async () => assert.fail('a transaction cannot complete an external warrant'),
    emit: async (_org, _name, properties) => { order.push(properties.record_id); },
  };
  const update = async () => {
    order.push('receipt');
    return { id: 'saved' };
  };
  await mutateWithRecordEvent(events, 'org_a', 'crm_record_updated', update, row => ({ record_id: row.id }));
  assert.deepEqual(order, ['receipt', 'saved']);
  await assert.rejects(mutateWithRecordEvent(events, 'org_a', 'crm_record_updated',
    async () => { throw new Error('receipt unavailable'); }, row => ({ record_id: row.id })), /receipt unavailable/);
  assert.deepEqual(order, ['receipt', 'saved']);
});
