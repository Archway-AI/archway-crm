import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository, withOrgReadQuery, withOrgWriteQuery } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsOutbox } from '../dist/connections-outbox.js';
import { ConnectionsEventEmitter, signConnectionsEvent } from '../dist/events.js';

const database = process.env.CRM_TEST_DATABASE_URL;
test('Connections outbox survives restart, fences leases and delivers the original signed body once',
  { skip: !database && process.env.CRM_REQUIRE_PG !== '1' }, async t => {
    assert.ok(database, 'CRM_REQUIRE_PG requires CRM_TEST_DATABASE_URL');
    const admin = createCrmPool(database);
    t.after(() => admin.end());
    const credentials = new URL(database);
    credentials.username = 'crm_outbox_test_app';
    credentials.password = 'outbox_test_role_password';
    await applyCrmMigrations(admin, {appRole: credentials.username, appPassword: credentials.password});
    const pool = createCrmPool(credentials.toString());
    t.after(() => pool.end());
    const org = 'test_' + randomUUID();
    const url = 'https://example.invalid/' + org;
    const headers = [];
    const bodies = [];
    const options = {
      pool, url, webhookSecret: 'test_outbox',
      fetch: async (_, init) => {
        headers.push(new Headers(init.headers));
        bodies.push(init.body);
        return new Response(null, {status: bodies.length === 1 ? 503 : 204});
      },
    };
    const read = async (orgId = org, targetOrg = orgId) => (await withOrgReadQuery(pool, orgId,
      'SELECT * FROM public.crm_connections_outbox WHERE org_id = $1', [targetOrg])).rows;
    const makeDue = () => withOrgWriteQuery(pool, org,
      "UPDATE public.crm_connections_outbox SET next_attempt_at = now() WHERE status IN ('pending','retrying')");
    const emitter = new ConnectionsEventEmitter(options);
    await assert.rejects(emitter.emit(org, 'crm_lead_routed', {score: 83}), /HTTP 503 \(retrying\)/);
    const [failed] = await read();
    assert.equal(failed.status, 'retrying');
    assert.equal(failed.http_status, 503);
    assert.ok(failed.next_attempt_at > failed.updated_at);
    assert.deepEqual(await read('other_org', org), []);
    await makeDue();
    await new ConnectionsEventEmitter({...options, shadow: {enabled: true}}).retryDue();
    await new ConnectionsEventEmitter({...options, url: url + '/different'}).retryDue();
    assert.equal(bodies.length, 1);

    const outbox = new ConnectionsOutbox(pool, url);
    const [stale] = await outbox.claimDue();
    assert.equal(stale.attempts, 2);
    assert.deepEqual(await outbox.claimDue(), []);
    await makeDue(); // The process holding the previous lease stopped before acknowledging.
    const restarted = new ConnectionsEventEmitter(options);
    await Promise.all([restarted.retryDue(), new ConnectionsEventEmitter(options).retryDue()]);
    assert.deepEqual(bodies, [failed.payload, failed.payload]);
    for (const h of headers) {
      assert.equal(h.get('idempotency-key'), failed.event_id);
      const signature = h.get('x-archway-signature');
      assert.equal(signature, signConnectionsEvent(failed.payload, options.webhookSecret, Number(signature.match(/^t=(\d+),/)[1])));
    }
    await assert.rejects(outbox.settle(stale, 503), /lease expired/);
    const [success] = await read();
    assert.equal(success.status, 'delivered');
    assert.equal(success.attempts, 3);
    assert.equal(success.payload, null);
    assert.equal(success.next_attempt_at, null);
    assert.equal(restarted.emitted.length, 0);
    await assert.rejects(new ConnectionsEventEmitter({...options, fetch: async () => new Response(null, {status: 400})})
      .emit(org, 'crm_lead_routed', {}), /HTTP 400 \(dead_letter\)/);
    assert.equal((await read()).find(r => r.http_status === 400).status, 'dead_letter');
    assert.deepEqual(await outbox.claimDue(), []);
    await withOrgWriteQuery(pool, org,
      "UPDATE public.crm_connections_outbox SET updated_at = now() - interval '8 days' WHERE status = 'dead_letter'");
    await restarted.retryDue();
    assert.deepEqual((await read()).map(r => r.status), ['delivered']);

    // A worker that crashed during its last permitted attempt cannot cause a seventh POST.
    await outbox.enqueue(org, 'evt_crashed', '{}');
    await withOrgWriteQuery(pool, org,
      "UPDATE public.crm_connections_outbox SET attempts = 6, next_attempt_at = now() WHERE event_id = 'evt_crashed'");
    await restarted.retryDue();
    assert.equal((await read()).find(r => r.event_id === 'evt_crashed').status, 'dead_letter');
    assert.equal(bodies.length, 2);

    for (const failure of ['enqueue', 'send']) {
      await t.test(`committed tasks survive ${failure} failure and sequential idempotent replay`, async () => {
        const taskOrg = 'task_' + randomUUID();
        const attempts = [];
        const taskOptions = {
          pool, url: url + '/' + taskOrg,
          fetch: async (_, init) => {
            attempts.push(JSON.parse(init.body));
            return new Response(null, { status: attempts.length === 1 ? 503 : 204 });
          },
        };
        const transport = new ConnectionsEventEmitter({
          ...taskOptions,
          pool: failure === 'enqueue' ? { connect: async () => { throw new Error('offline'); } } : pool,
        });
        const { app } = createCrmApp({
          repo: new CrmRepository(pool), mail: new SandboxMailTransport(), events: transport,
          auth: { standaloneToken: 'task_test', defaultOrgId: taskOrg },
        });
        const post = () => app.request('/v1/tasks', {
          method: 'POST',
          headers: { authorization: 'Bearer task_test', 'content-type': 'application/json', 'idempotency-key': 'one-task' },
          body: JSON.stringify({ title: 'Review account' }),
        });
        const first = await post();
        const replay = await post();
        assert.equal(first.status, 201);
        assert.equal(replay.headers.get('x-idempotent-replayed'), 'true');
        const taskId = (await first.json()).task.id;
        assert.equal((await replay.json()).task.id, taskId);
        assert.deepEqual((await withOrgReadQuery(pool, taskOrg,
          'SELECT id FROM public.crm_tasks WHERE org_id = $1', [taskOrg])).rows, [{ id: taskId }]);
        assert.equal(transport.emitted.length, 1);
        const eventId = transport.emitted[0].event.event_id;
        if (failure === 'enqueue') {
          assert.deepEqual(attempts, []);
          assert.deepEqual(await read(taskOrg), []);
          return;
        }
        assert.equal(attempts.length, 1);
        assert.equal((await read(taskOrg))[0].status, 'retrying');
        await withOrgWriteQuery(pool, taskOrg,
          'UPDATE public.crm_connections_outbox SET next_attempt_at = now() WHERE event_id = $1', [eventId]);
        await new ConnectionsEventEmitter(taskOptions).retryDue();
        assert.deepEqual(attempts.map(e => e.event_id), [eventId, eventId]);
        assert.equal((await read(taskOrg))[0].status, 'delivered');
      });
    }
  });
