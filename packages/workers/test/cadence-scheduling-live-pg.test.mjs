import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations, createCrmPool, CrmEnterpriseRepository, CrmPhase2Repository, CrmRepository,
  CrmWave6Repository, withOrgReadQuery, withOrgWriteQuery,
} from '@archwayai/crm-db';
import {
  advanceRepCadenceStep, enrollRepCadence, listCadenceRuns, pauseRepCadenceRun, resumeRepCadenceRun,
} from '../dist/index.js';
import { runWorkerTickForOrg } from '../dist/runner.js';

const database = process.env.CRM_TEST_DATABASE_URL;

test('scheduled cadence work must respect a newer stop, step or due time',
  { skip: !database && process.env.CRM_REQUIRE_PG !== '1' }, async t => {
    assert.ok(database, 'CRM_REQUIRE_PG requires CRM_TEST_DATABASE_URL');
    const admin = createCrmPool(database);
    const url = new URL(database);
    url.username = 'crm_schedule_test';
    url.password = randomUUID();
    try {
      await applyCrmMigrations(admin, { appRole: url.username, appPassword: url.password });
    } finally {
      await admin.end();
    }
    const pool = createCrmPool(url.toString());
    t.after(() => pool.end());
    const ctx = { orgId: 'org_' + randomUUID(), actorId: 'rep', actorKind: 'flow', sourceKind: 'api', role: 'admin' };
    const repo = new CrmRepository(pool);
    const compliance = new CrmWave6Repository(pool);
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url)));
    await repo.applyConfigPack(ctx, pack, { dryRun: false });
    const mailbox = await new CrmPhase2Repository(pool, repo).createMailbox(ctx, {
      email_address: 'rep@fixture.example', provider: 'imap_smtp', connect_binding_ref: 'connect:fixture/test',
    });
    const freshSyncIso = new Date().toISOString();
    await withOrgWriteQuery(
      pool,
      ctx.orgId,
      `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
      [mailbox.id, JSON.stringify({ syncHealth: 'healthy', lastSyncedAt: freshSyncIso, lastHealthySyncAt: freshSyncIso })],
    );

    async function fixture({ requiresApproval = false, finalStep = false } = {}) {
      const person = await repo.createRecord(ctx, 'person', {
        first_name: 'Buyer', primary_email_norm: randomUUID() + '@fixture.example',
      });
      const send = t.mock.fn(async () => ({ externalMessageId: randomUUID() }));
      const deps = { repo, pool, phase2: new CrmPhase2Repository(pool, repo), adapters: { imap_smtp: { send } } };
      const step = { subject: 'Synthetic', body_text: 'Follow up', delay_hours: 0, requires_approval: requiresApproval };
      const run = await enrollRepCadence(deps, ctx, {
        mailbox_id: mailbox.id, person_id: person.id, cadence_slug: 'follow_up',
        steps: finalStep ? [step] : [step, { ...step, delay_hours: 24 }],
      });
      const read = async () => (await withOrgReadQuery(pool, ctx.orgId,
        'SELECT status, current_step, next_run_at, updated_at FROM public.crm_cadence_runs WHERE id = $1', [run.id])).rows[0];
      const advance = async (opts = {}) => (await advanceRepCadenceStep(deps, ctx, run.id,
        { scheduled: true, env: {}, ...opts })).outcome;
      return { deps, run, person, send, read, advance };
    }

    const pollCount = async () => (await withOrgReadQuery(pool, ctx.orgId,
      'SELECT count(scheduler_polled_at)::int AS n FROM public.crm_cadence_runs')).rows[0].n;

    const claims = async (run, orgId = ctx.orgId) => (await withOrgReadQuery(pool, orgId,
      `SELECT step_index, transport, receipt_id, acknowledged_at IS NOT NULL AS acknowledged
       FROM public.crm_cadence_dispatch_claims WHERE run_id = $1 ORDER BY step_index`, [run.id])).rows;

    await t.test('an ambiguous handoff stays claimed during ordinary overflow', async t => {
      const { deps, send, run } = await fixture();
      for (let i = 0; i < 20; i++) await fixture();
      send.mock.mockImplementationOnce(async () => { throw new Error('synthetic lost acknowledgement'); });
      const warnings = t.mock.method(console, 'error', () => {});
      const tick = () => runWorkerTickForOrg(deps, new CrmEnterpriseRepository(pool), ctx.orgId, 'synthetic');
      assert.equal((await tick()).cadencesAdvanced, 19);
      assert.equal(warnings.mock.callCount(), 1);
      assert.equal(await pollCount(), 0);
      assert.equal((await claims(run))[0].acknowledged, false);
      assert.equal((await tick()).cadencesAdvanced, 1);
      assert.equal(send.mock.callCount(), 21);
      assert.equal(new Set(send.mock.calls.map(call => call.arguments[0].idempotencyKey)).size, 21);
    });

    await t.test('claimed steps cannot crowd other work out of the scheduled batch', async () => {
      const { run, deps, send, read } = await fixture();
      await withOrgWriteQuery(pool, ctx.orgId,
        `WITH blocked AS (
           INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, steps_json, next_run_at, started_by)
           SELECT org_id, cadence_slug, mailbox_id, person_id, steps_json, now() - interval '1 day', started_by
           FROM public.crm_cadence_runs CROSS JOIN generate_series(1, 20)
           WHERE id = $1 RETURNING org_id, id
         )
         INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         SELECT org_id, id, 0, 'adapter' FROM blocked`, [run.id]);
      const tick = await runWorkerTickForOrg(deps, new CrmEnterpriseRepository(pool), ctx.orgId, 'synthetic');
      assert.equal(tick.cadencesAdvanced, 1);
      assert.equal(send.mock.callCount(), 1);
      assert.equal((await read()).current_step, 1);
      assert.deepEqual(await claims(run, 'other_' + randomUUID()), []);
    });

    await t.test('twenty older approval waits leave room for dispatch and still evaluate stops', async () => {
      const waiting = [];
      for (let i = 0; i < 20; i++) waiting.push(await fixture({ requiresApproval: true }));
      const ready = await fixture();
      const tick = () => runWorkerTickForOrg(ready.deps, new CrmEnterpriseRepository(pool), ctx.orgId, 'synthetic');
      const first = await tick();
      assert.equal((await ready.read()).current_step, 1);
      assert.equal(ready.send.mock.callCount(), 1);
      assert.equal(first.cadencesAdvanced, 1);
      assert.equal(await pollCount(), 0);
      assert.equal(await waiting[0].advance({ scheduled: false }), 'awaiting_approval');
      assert.deepEqual(await claims(waiting[0].run), []);

      await withOrgWriteQuery(pool, ctx.orgId,
        "UPDATE public.crm_people SET consent_state = 'withdrawn' WHERE id = $1", [waiting[0].person.id]);
      await ready.deps.phase2.ingestMailboxMessages(ctx, mailbox.id, [{
        externalMessageId: randomUUID(), direction: 'inbound', fromEmail: waiting[1].person.primary_email_norm,
        toEmails: [mailbox.email_address], summary: 'Synthetic reply', bodyText: null,
        visibilityLevel: 'metadata_only', occurredAt: new Date().toISOString(),
      }]);
      const second = await tick();
      assert.equal((await waiting[0].read()).status, 'stopped_consent');
      assert.equal((await waiting[1].read()).status, 'stopped_reply');
      assert.equal(second.cadencesAdvanced, 2);
      assert.equal(ready.send.mock.callCount(), 1);
      assert.equal((await waiting[2].read()).current_step, 0);
      assert.deepEqual(await claims(waiting[2].run), []);
    });

    await t.test('large approval backlogs rotate stop checks without blocking ready work', async () => {
      const head = await fixture({ requiresApproval: true });
      const initial = await head.read();
      await withOrgWriteQuery(pool, ctx.orgId,
        `INSERT INTO public.crm_cadence_runs
           (org_id, cadence_slug, mailbox_id, person_id, steps_json, next_run_at, started_by)
         SELECT org_id, cadence_slug, mailbox_id, person_id, steps_json, next_run_at, started_by
         FROM public.crm_cadence_runs CROSS JOIN generate_series(1, 160)
         WHERE id = $1`, [head.run.id]);
      const withdrawn = await fixture({ requiresApproval: true });
      const replied = await fixture({ requiresApproval: true });
      const ready = await fixture();
      await withOrgWriteQuery(pool, ctx.orgId,
        "UPDATE public.crm_people SET consent_state = 'withdrawn' WHERE id = $1", [withdrawn.person.id]);
      await ready.deps.phase2.ingestMailboxMessages(ctx, mailbox.id, [{
        externalMessageId: randomUUID(), direction: 'inbound', fromEmail: replied.person.primary_email_norm,
        toEmails: [mailbox.email_address], summary: 'Synthetic reply', bodyText: null,
        visibilityLevel: 'metadata_only', occurredAt: new Date().toISOString(),
      }]);
      const tick = () => runWorkerTickForOrg(ready.deps, new CrmEnterpriseRepository(pool), ctx.orgId, 'synthetic');
      await tick();
      assert.equal((await ready.read()).current_step, 1);
      assert.equal(await pollCount(), 20);
      assert.equal((await withdrawn.read()).status, 'active');
      assert.equal((await replied.read()).status, 'active');
      for (let i = 0; i < 10; i++) await tick();
      assert.equal((await withdrawn.read()).status, 'stopped_consent');
      assert.equal((await replied.read()).status, 'stopped_reply');
      assert.equal(ready.send.mock.callCount(), 1);
      assert.deepEqual(await head.read(), initial);
      assert.equal(await head.advance({ scheduled: false }), 'awaiting_approval');
      assert.deepEqual(await claims(head.run), []);
    });

    await t.test('looking past approval waits preserves the twenty-dispatch limit', async () => {
      const { deps, send } = await fixture();
      for (let i = 0; i < 20; i++) await fixture();
      const tick = await runWorkerTickForOrg(deps, new CrmEnterpriseRepository(pool), ctx.orgId, 'synthetic');
      assert.equal(tick.cadencesAdvanced, 20);
      assert.equal(send.mock.callCount(), 20);
    });

    await t.test('an approval-only check cannot send a newer ordinary step', async () => {
      const { advance, read, send, run } = await fixture();
      assert.equal(await advance({ approvalCheckOnly: true }), 'noop');
      assert.equal(send.mock.callCount(), 0);
      assert.equal((await read()).current_step, 0);
      assert.deepEqual(await claims(run), []);
      assert.equal(await advance(), 'sent');
    });

    await t.test('manual controls and public run views omit the polling timestamp', async () => {
      const { run, deps } = await fixture({ requiresApproval: true });
      const paused = await pauseRepCadenceRun(pool, ctx, run.id);
      const resumed = await resumeRepCadenceRun(pool, ctx, run.id);
      const listed = (await listCadenceRuns(deps, ctx.orgId)).find(row => row.id === run.id);
      for (const row of [run, paused, resumed, listed]) {
        assert.equal(row.id, run.id);
        assert.equal('scheduler_polled_at' in row, false);
      }
    });

    // Let PostgreSQL execute the write, then fail the transaction before COMMIT.
    function failAfter(statement) {
      return {
        async connect() {
          const client = await pool.connect();
          return {
            release: () => client.release(),
            async query(sql, ...args) {
              const result = await client.query(sql, ...args);
              if (sql.includes(statement)) throw new Error('synthetic failure');
              return result;
            },
          };
        },
      };
    }

    await t.test('an escalation committed during mailbox preparation prevents the dispatch claim', async () => {
      const { deps, run, person, send, read, advance } = await fixture();
      deps.resolveConnectToken = async () => {
        const result = await deps.phase2.syncHelpdeskTicket(ctx, {
          contact_email: person.primary_email_norm, ticket_id: 'ACME: 17',
          subject: 'Order update', priority: 'urgent', status: 'escalated',
        });
        assert.equal(result.personId, person.id);
      };
      assert.equal(await advance(), 'paused_support_escalation');
      assert.equal((await read()).status, 'paused');
      assert.deepEqual(await claims(run), []);
      assert.equal(send.mock.callCount(), 0);
    });

    await t.test('a rolled back claim never reaches transport and leaves the step eligible', async () => {
      const { deps, run, send, advance } = await fixture();
      deps.pool = failAfter('INSERT INTO public.crm_cadence_dispatch_claims');
      await assert.rejects(advance(), /synthetic failure/);
      assert.deepEqual(await claims(run), []);
      assert.equal(send.mock.callCount(), 0);
      deps.pool = pool;
      assert.equal(await advance(), 'sent');
      assert.equal(send.mock.callCount(), 1);
    });

    for (const fault of ['lost response', 'missing receipt', 'receipt rollback', 'history failure', 'progress rollback']) {
      await t.test(`${fault} blocks manual and scheduled redispatch`, async () => {
        const { deps, run, read, send, advance } = await fixture();
        const received = randomUUID();
        send.mock.mockImplementation(async () => {
          if (fault === 'lost response') throw new Error('synthetic failure');
          return { externalMessageId: fault === 'missing receipt' ? '' : received };
        });
        if (fault === 'receipt rollback') deps.pool = failAfter('UPDATE public.crm_cadence_dispatch_claims');
        if (fault === 'progress rollback') deps.pool = failAfter('UPDATE public.crm_cadence_runs');
        if (fault === 'history failure') {
          deps.phase2.ingestMailboxMessages = async () => { throw new Error('synthetic failure'); };
        }
        await assert.rejects(advance(), fault === 'missing receipt' ? /Missing cadence dispatch receipt/ : /synthetic failure/);
        const acknowledged = fault === 'history failure' || fault === 'progress rollback';
        assert.deepEqual(await claims(run), [{
          step_index: 0, transport: 'adapter', receipt_id: acknowledged ? received : null, acknowledged,
        }]);
        deps.pool = pool;
        deps.phase2 = new CrmPhase2Repository(pool, repo);
        assert.equal(await advance(), 'noop');
        assert.equal(await advance({ scheduled: false }), 'noop');
        assert.equal(send.mock.callCount(), 1);
        assert.equal((await read()).current_step, 0);
      });
    }

    await t.test('a last-step send cannot report completion after an in-flight stop', async () => {
      const { read, send, person, advance, run } = await fixture({ finalStep: true });
      const received = randomUUID();
      send.mock.mockImplementation(async () => {
        assert.equal(pool.totalCount, pool.idleCount);
        await compliance.enforceOptOutCompliance(ctx, person.id, { reason: 'Synthetic opt-out' });
        return { externalMessageId: received };
      });
      const outcome = await advance();
      assert.equal((await claims(run))[0].receipt_id, received);
      const stopped = await read();
      assert.equal(stopped.status, 'stopped_consent');
      assert.equal(stopped.current_step, 0);
      assert.equal(await advance(), 'noop');
      assert.equal(send.mock.callCount(), 1);
      assert.equal(outcome, 'sent');
    });

    await t.test('overlapping scheduled and manual calls dispatch the same step once', { timeout: 10000 }, async () => {
      const { advance, read, deps, send } = await fixture();
      const ready = Promise.withResolvers();
      const release = Promise.withResolvers();
      const first = Promise.withResolvers();
      const second = Promise.withResolvers();
      let prepared = 0;
      let dispatched = 0;
      deps.resolveConnectToken = async () => {
        if (++prepared === 2) ready.resolve();
        await ready.promise;
      };
      send.mock.mockImplementation(async () => {
        first.resolve();
        if (++dispatched === 2) second.resolve();
        await release.promise;
        return { externalMessageId: randomUUID() };
      });
      const attempts = [advance(), advance({ scheduled: false })];
      try {
        // Keep the winner in transport until the other call either returns or dispatches.
        await Promise.all([first.promise, Promise.race([...attempts, second.promise])]);
        assert.equal(pool.totalCount, pool.idleCount);
      } finally {
        release.resolve();
      }
      const results = await Promise.all(attempts);
      assert.equal(send.mock.callCount(), 1);
      assert.deepEqual(results.sort(), ['noop', 'sent']);
      assert.equal((await read()).current_step, 1);
    });

    await t.test('a stale due ID cannot dispatch tomorrow’s step, but a manual advance remains explicit', async () => {
      const { advance, read, send } = await fixture();
      assert.equal(await advance(), 'sent');
      const tomorrow = await read();
      assert.equal(await advance(), 'noop');
      assert.deepEqual(await read(), tomorrow);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(await advance({ scheduled: false }), 'completed');
      assert.equal(send.mock.callCount(), 2);
    });

    await t.test('a deferral committed during setup wins', async () => {
      const { deps, send, run, advance } = await fixture();
      deps.resolveConnectToken = async () => {
        await withOrgWriteQuery(pool, ctx.orgId,
          "UPDATE public.crm_cadence_runs SET next_run_at = now() + interval '1 day' WHERE id = $1", [run.id]);
      };
      assert.equal(await advance(), 'noop');
      assert.equal(send.mock.callCount(), 0);
    });

    for (const action of ['pause', 'cap']) {
      for (const change of ['stop', 'step']) {
        await t.test(`a stale ${action} cannot overwrite a committed ${change}`, async () => {
          const { deps, run, person, read, advance, send } = await fixture();
          let changed;
          const commitChange = async () => {
            if (change === 'stop') {
              await compliance.enforceOptOutCompliance(ctx, person.id, { reason: 'Synthetic opt-out' });
            } else {
              await withOrgWriteQuery(pool, ctx.orgId,
                'UPDATE public.crm_cadence_runs SET current_step = 1 WHERE id = $1', [run.id]);
            }
            changed = await read();
          };
          if (action === 'pause') {
            // Commit between the snapshot transaction and the attempted pause.
            let first = true;
            deps.pool = { async connect() {
              if (!first && !changed) await commitChange();
              first = false;
              return pool.connect();
            } };
          } else {
            const policy = deps.phase2.getRecipientConsentAndDailyCount.bind(deps.phase2);
            deps.phase2.getRecipientConsentAndDailyCount = async (...args) => {
              const state = await policy(...args);
              await commitChange();
              return { ...state, dailySentCount: state.mailbox.daily_send_cap };
            };
          }
          const outcome = await advance({ env: action === 'pause' ? { CRM_DISABLE_AUTOMATED_OUTBOUND: '1' } : {} });
          assert.ok(changed);
          assert.deepEqual(await read(), changed);
          assert.equal(outcome, 'noop');
          assert.equal(send.mock.callCount(), 0);
        });
      }
    }

    await t.test('a withdrawal stops an approval wait even when its email has been cleared', async () => {
      const { person, run, read, advance, send } = await fixture({ requiresApproval: true });
      await withOrgWriteQuery(pool, ctx.orgId,
        "UPDATE public.crm_people SET consent_state = 'withdrawn', primary_email_norm = NULL WHERE id = $1",
        [person.id]);
      assert.equal(await advance({ approvalCheckOnly: true }), 'stopped_consent');
      assert.equal((await read()).status, 'stopped_consent');
      assert.deepEqual(await claims(run), []);
      assert.equal(send.mock.callCount(), 0);
    });

    for (const errors of [20, 0, 10]) {
      await t.test(`rotate past ${errors} missing emails and ${20 - errors} archived recipients`, async t => {
        const actor = { ...ctx, orgId: 'org_' + randomUUID() };
        await repo.applyConfigPack(actor, pack, { dryRun: false });
        const phase2 = new CrmPhase2Repository(pool, repo);
        const box = await phase2.createMailbox(actor, {
          email_address: 'sender@fixture.example', provider: 'imap_smtp', connect_binding_ref: 'connect:fixture/test',
        });
        const boxFreshIso = new Date().toISOString();
        await withOrgWriteQuery(
          pool,
          actor.orgId,
          `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
          [box.id, JSON.stringify({ syncHealth: 'healthy', lastSyncedAt: boxFreshIso, lastHealthySyncAt: boxFreshIso })],
        );
        const send = t.mock.fn(async () => ({ externalMessageId: randomUUID() }));
        const deps = { repo, pool, phase2, adapters: { imap_smtp: { send } } };
        const person = email => repo.createRecord(actor, 'person', { first_name: 'Buyer', primary_email_norm: email });
        const missing = await person('missing@fixture.example');
        const archived = await person('archived@fixture.example');
        const valid = await person('ready@fixture.example');
        await withOrgWriteQuery(pool, actor.orgId, 'UPDATE public.crm_people SET primary_email_norm = NULL WHERE id = $1', [missing.id]);
        await withOrgWriteQuery(pool, actor.orgId, 'UPDATE public.crm_people SET archived_at = now() WHERE id = $1', [archived.id]);

        const enroll = (id, index) => enrollRepCadence(deps, actor, {
          mailbox_id: box.id, person_id: id, cadence_slug: 'ordinary_' + index,
          steps: [{ subject: 'Synthetic', body_text: 'Follow up', delay_hours: 0 }],
        });
        for (let i = 0; i < 20; i++) await enroll(i < errors ? missing.id : archived.id, i);
        const ready = await enroll(valid.id, 20);
        const blocked = async () => (await withOrgReadQuery(pool, actor.orgId,
          'SELECT id, status, current_step, next_run_at, updated_at FROM public.crm_cadence_runs WHERE id <> $1 ORDER BY id',
          [ready.id])).rows;
        const initial = await blocked();
        const warnings = t.mock.method(console, 'error', () => {});
        const tick = () => runWorkerTickForOrg(deps, new CrmEnterpriseRepository(pool), actor.orgId, 'synthetic');
        assert.equal((await tick()).cadencesAdvanced, 0);
        assert.equal(send.mock.callCount(), 0);
        assert.equal(warnings.mock.callCount(), errors);
        assert.equal((await tick()).cadencesAdvanced, 1);
        assert.equal(send.mock.callCount(), 1);
        assert.equal(send.mock.calls[0].arguments[0].toEmail, 'ready@fixture.example');
        assert.deepEqual(await blocked(), initial);
        const claimed = await withOrgReadQuery(pool, actor.orgId, 'SELECT run_id FROM public.crm_cadence_dispatch_claims');
        assert.deepEqual(claimed.rows, [{ run_id: ready.id }]);
      });
    }
  });
