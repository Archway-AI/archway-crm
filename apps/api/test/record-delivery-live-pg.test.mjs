import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  applyCrmMigrations, createCrmPool, CrmRepository, withOrgReadQuery, withOrgTx, withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsOutbox } from '../dist/connections-outbox.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const database = process.env.CRM_TEST_DATABASE_URL;

test('REST record writes, audit entries and Connections deliveries commit together',
  { skip: !database && process.env.CRM_REQUIRE_PG !== '1' }, async t => {
    assert.ok(database, 'CRM_REQUIRE_PG requires CRM_TEST_DATABASE_URL');
    const admin = createCrmPool(database);
    t.after(() => admin.end());
    const appUrl = new URL(database);
    appUrl.username = 'crm_record_event_test';
    appUrl.password = 'record_event_test_password';
    await applyCrmMigrations(admin, { appRole: appUrl.username, appPassword: appUrl.password });
    const pool = createCrmPool(appUrl.toString());
    t.after(() => pool.end());
    const org = 'test_' + randomUUID();
    const attempts = [];
    const local = [];
    const options = {
      url: 'https://connections.invalid/' + org, pool,
      fetch: async (_, init) => {
        attempts.push({ body: init.body, key: new Headers(init.headers).get('idempotency-key') });
        return new Response(null, { status: attempts.length % 2 ? 503 : 204 });
      },
    };
    const events = new ConnectionsEventEmitter(options);
    events.subscribe(org, event => local.push(event));
    const repo = new CrmRepository(pool);
    const { app } = createCrmApp({
      repo, mail: new SandboxMailTransport(), events,
      auth: { standaloneToken: 'fixture', defaultOrgId: org },
    });
    const request = async (method, path, body, key = randomUUID()) => {
      const res = await app.request('/v1/' + path, {
        method,
        headers: {
          authorization: 'Bearer fixture', 'x-archway-channel': 'in_app',
          'content-type': 'application/json', 'idempotency-key': key,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json(), replay: res.headers.get('x-idempotent-replayed') };
    };
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url)));
    assert.equal((await request('PUT', 'config', { pack, dryRun: false })).status, 200);
    await t.test('initial lease starts at insertion even after waiting inside the transaction', async () => {
      const leaseOrg = org + '_lease';
      await withOrgTx(pool, leaseOrg, async client => {
        // PostgreSQL now() is fixed at BEGIN, even as real time passes.
        await client.query('SELECT pg_sleep(0.08)');
        const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS before_insert');
        const outbox = new ConnectionsOutbox(pool, options.url + '/lease');
        const delivery = await outbox.enqueue(leaseOrg, 'lease_test', '{}', client);
        const { rows: [lease] } = await client.query(
          `SELECT next_attempt_at >= $2::timestamptz + interval '60 seconds' AS full_lease
           FROM public.crm_connections_outbox WHERE event_id = $1`,
          [delivery.event_id, clock.before_insert]);
        assert.equal(lease.full_lease, true);
      });
    });
    const territory = await request('POST', 'admin/territories', {
      slug: 'deals_rr', name: 'Deal rotation', priority: 10, enabled: true,
      object_slug: 'deal', conditions: {}, round_robin_actors: ['rep_a', 'rep_b'],
    });
    assert.equal(territory.status, 201, JSON.stringify(territory));
    const snapshot = async () => (await withOrgReadQuery(pool, org, `
      SELECT (SELECT json_agg(json_build_array(id, stage_slug, archived_at) ORDER BY id)
              FROM public.crm_deals WHERE org_id = $1) AS records,
             (SELECT count(*)::int FROM public.crm_audit_events WHERE org_id = $1 AND object_slug = 'deal') AS audits,
             (SELECT count(*)::int FROM public.crm_activities WHERE org_id = $1 AND object_slug = 'deal') AS activities,
             (SELECT round_robin_cursor FROM public.crm_territory_rules WHERE org_id = $1 AND slug = 'deals_rr') AS cursor,
             (SELECT count(*)::int FROM public.crm_connections_outbox WHERE org_id = $1) AS deliveries`, [org])).rows[0];
    const read = async eventId => (await withOrgReadQuery(pool, org,
      'SELECT status, payload, attempts FROM public.crm_connections_outbox WHERE org_id = $1 AND event_id = $2',
      [org, eventId])).rows[0];

    const mutate = async (method, path, body, name) => {
      const key = randomUUID();
      const before = await snapshot();
      const count = attempts.length;
      const observed = local.length;
      // Include a real PostgreSQL uniqueness failure as well as simulated outages.
      for (const failure of ['unavailable', 'duplicate', 'lost receipt']) {
        const enqueue = ConnectionsOutbox.prototype.enqueue;
        const fault = t.mock.method(ConnectionsOutbox.prototype, 'enqueue', async function (...args) {
          if (failure !== 'unavailable') await enqueue.apply(this, args);
          if (failure === 'duplicate') return enqueue.apply(this, args);
          throw new Error('private fixture failure');
        });
        const failed = await request(method, path, body, key);
        fault.mock.restore();
        assert.equal(fault.mock.callCount(), 1, JSON.stringify(failed));
        assert.deepEqual(await snapshot(), before, name + ' write leaked past failed enqueue');
        assert.equal(failed.status, 503);
        assert.equal(failed.body.error.code, 'CONNECTIONS_ENQUEUE_FAILED');
        assert.doesNotMatch(JSON.stringify(failed), /private fixture/);
        assert.equal(attempts.length, count);
        assert.equal(local.length, observed);
      }

      const saved = await request(method, path, body, key);
      assert.equal(saved.status, name === 'crm_record_created' ? 201 : 200, JSON.stringify(saved));
      const replayed = await request(method, path, body, key);
      assert.equal(replayed.replay, 'true');
      assert.deepEqual(replayed.body, saved.body);
      const after = await snapshot();
      assert.equal(after.audits, before.audits + 1);
      assert.equal(after.deliveries, before.deliveries + 1);
      assert.equal(attempts.length, count + 1);
      assert.equal(local.length, observed + 1);
      const first = attempts.at(-1);
      const event = JSON.parse(first.body);
      assert.equal(event.event_name, name);
      assert.equal(event.event_id, first.key);
      assert.equal(event.event_id, local.at(-1).event_id);
      assert.equal(event.org_id, org);
      assert.deepEqual(await read(first.key), { status: 'retrying', payload: first.body, attempts: 1 });
      await withOrgWriteQuery(pool, org,
        'UPDATE public.crm_connections_outbox SET next_attempt_at = now() WHERE org_id = $1 AND event_id = $2',
        [org, first.key]);
      await new ConnectionsEventEmitter(options).retryDue();
      assert.equal(attempts.length, count + 2);
      assert.deepEqual(attempts.at(-1), first);
      assert.equal(local.length, observed + 1);
      assert.deepEqual(await read(first.key), { status: 'delivered', payload: null, attempts: 2 });
      return { ...saved.body, properties: event.properties };
    };
    const path = 'objects/deal/records';
    const created = await mutate('POST', path, {
      title: 'Wholesale', pipeline_slug: 'wholesale', stage_slug: 'inbound_application',
    }, 'crm_record_created');
    assert.equal(created.record.owner_id, 'rep_a', 'retry with the same key keeps the first assignment');
    assert.equal((await snapshot()).cursor, 1, 'only one committed turn including replay');
    const id = created.record.id;
    const record = path + '/' + id;
    assert.equal(created.properties.record_id, id);
    const moved = await mutate('PATCH', record, { stage_slug: 'sample_review' }, 'crm_deal_stage_changed');
    assert.equal(moved.properties.from_stage, 'inbound_application');
    assert.equal(moved.properties.to_stage, 'sample_review');
    assert.equal((await request('PATCH', record, { title: 'Revised' })).status, 200);
    assert.equal(local.length, 2, 'an unrelated edit must not emit a stage change');
    // A concurrent writer could already have made the requested stage change.
    // A stale access-check snapshot must not create a second event after locking.
    const originalGet = repo.getRecord;
    const stale = t.mock.method(repo, 'getRecord', async function (...args) {
      const result = await originalGet.apply(this, args);
      return { ...result, record: { ...result.record, stage_slug: 'inbound_application' } };
    });
    assert.equal((await request('PATCH', record, { stage_slug: 'sample_review' })).status, 200);
    const edit = await request('PATCH', record, { title: 'Changed while moving' });
    stale.mock.restore();
    assert.equal(edit.status, 200);
    assert.equal(edit.body.record.stage_slug, 'sample_review', 'title-only PATCH must not reverse a concurrent move');
    assert.equal(local.length, 2, 'the locked record already occupied this stage');
    assert.equal((await snapshot()).deliveries, 2);
    const transfer = await mutate('POST', 'deals/' + id + '/transfer-pipeline', {
      pipeline_slug: 'wholesale', stage_slug: 'inbound_application',
    }, 'crm_record_updated');
    assert.equal(transfer.properties.from_stage_slug, 'sample_review');
    assert.equal(transfer.properties.to_stage_slug, 'inbound_application');
    const archived = await mutate('DELETE', record, undefined, 'crm_record_archived');
    assert.equal(archived.properties.archived_at, archived.archived.archived_at);
    assert.equal((await request('GET', record)).status, 404);
    const restored = await mutate('POST', record + '/restore', {}, 'crm_record_restored');
    assert.equal(restored.properties.record_id, id);
    assert.equal((await request('GET', record)).status, 200);

    // Interrupt the handler immediately after COMMIT, before any local hook or POST.
    const before = await snapshot();
    const count = attempts.length;
    const observed = local.length;
    const create = repo.createRecord;
    const interrupt = t.mock.method(repo, 'createRecord', async function (...args) {
      await create.apply(this, args);
      throw new Error('simulated post-commit interruption');
    });
    const interrupted = await request('POST', path, {
      title: 'Interrupted', pipeline_slug: 'wholesale', stage_slug: 'inbound_application',
    });
    interrupt.mock.restore();
    assert.equal(interrupted.status, 500);
    const committed = await snapshot();
    assert.equal(committed.cursor, 2);
    assert.equal(committed.records.length, before.records.length + 1);
    assert.equal(committed.deliveries, before.deliveries + 1);
    assert.equal(committed.audits, before.audits + 1);
    assert.equal(attempts.length, count);
    assert.equal(local.length, observed);
    const pending = await withOrgWriteQuery(pool, org,
      `UPDATE public.crm_connections_outbox SET next_attempt_at = now()
       WHERE org_id = $1 AND status = 'pending' RETURNING event_id, payload`, [org]);
    assert.equal(pending.rows.length, 1);
    const { event_id, payload } = pending.rows[0];
    const retried = [];
    await new ConnectionsEventEmitter({ ...options, fetch: async (_, init) => {
      retried.push({ body: init.body, key: new Headers(init.headers).get('idempotency-key') });
      return new Response(null, { status: 204 });
    } }).retryDue();
    assert.deepEqual(retried, [{ key: event_id, body: payload }]);
    assert.deepEqual(await read(event_id), { status: 'delivered', payload: null, attempts: 2 });
    assert.deepEqual(await snapshot(), committed);
  });
