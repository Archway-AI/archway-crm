import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  applyCrmMigrations, assertNonPrivilegedRuntimeRole, createCrmPool, CrmDomainError, CrmPhase2Repository, CrmRepository, reconsentEmailSuppression, withOrgReadQuery, withOrgTx,
} from '@archwayai/crm-db';
import { runOrgMailboxSyncSweep } from '@archwayai/crm-workers';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const database = process.env.CRM_TEST_DATABASE_URL;

test('GTM inquiry retains first touch, reaches human review and stops on reply before any send',
  { skip: !database && process.env.CRM_REQUIRE_PG !== '1' }, async t => {
    assert.ok(database, 'CRM_REQUIRE_PG requires CRM_TEST_DATABASE_URL');
    const admin = createCrmPool(database);
    const url = new URL(database);
    url.username = 'crm_gtm_intake_test';
    url.password = randomUUID();
    try {
      await applyCrmMigrations(admin, { appRole: url.username, appPassword: url.password });
    } finally {
      await admin.end();
    }
    const org = 'gtm_' + randomUUID();
    const pool = createCrmPool(url.toString());
    const events = new FixtureEvents();
    const mail = new SandboxMailTransport();
    t.after(async () => {
      try {
        await events.settleHooks();
        assert.equal(mail.sent.length, 0);
      } finally {
        await pool.end();
      }
    });
    assert.equal((await assertNonPrivilegedRuntimeRole(pool)).role, url.username);
    const repo = new CrmRepository(pool);
    const prompts = [];
    const { app } = createCrmApp({
      ai: { completeJson: async ({ userPrompt }) => {
        prompts.push(userPrompt);
        return { json: { intent: 'general_question' }, provider: 'fixture', model: 'fixture' };
      } },
      repo, events, mail,
      mailFrom: 'rep@wholesale.example', replyToDomain: 'replies.wholesale.example',
      replySigningSecret: 'gtm_fixture_signing_only_2026',
      auth: { standaloneToken: 'fixture', defaultOrgId: org },
    });
    const api = async (method, path, body, status = 200) => {
      const res = await app.request('/v1/' + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(path.startsWith('public/') ? {} : {
            authorization: 'Bearer fixture', 'x-archway-actor-id': 'operator',
            'x-archway-channel': 'in_app', 'idempotency-key': randomUUID(),
          }),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      assert.equal(res.status, status, JSON.stringify(json.error) ?? method + ' ' + path);
      return json;
    };
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url)));
    pack.resources.teams.push({
      slug: 'key_accounts', name: 'Key accounts',
      territory_filter_ast: { field: 'arr_cents', op: 'gte', value: 100_000 },
    });
    await api('PUT', 'config', { pack, dryRun: false });
    await api('POST', 'admin/teams', {
      slug: 'key_accounts', name: 'Key accounts', members: [{ user_id: 'key_rep', member_role: 'member' }],
    }, 201);
    const portal = await api('POST', 'portals/tokens', {
      kind: 'lead_form', slug: 'request_demo',
      config: {
        title: 'Request a demo', pipeline_slug: 'wholesale', round_robin_pool: ['rep_a', 'rep_b'],
        disable_auto_reply: true, auto_enrich: false,
      },
    }, 201);
    const email = 'buyer@synthetic.example';
    const company = { name: 'Synthetic Wholesale', domain: 'synthetic.example', industry: 'Wholesale' };
    const person = { first_name: 'Rae', last_name: 'Test', email, title: 'VP of Revenue Operations' };
    const lead = await api('POST', 'public/forms/' + portal.token + '/submit', {
      ...person, company_name: company.name, domain: company.domain, industry: company.industry,
      estimated_annual_cents: 7_200_000, notes: 'Evaluating a demo for 60 seats this quarter',
      utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'winter_demo',
    }, 201);
    assert.equal(lead.qualification_queued, true);
    assert.equal(lead.routing_reason, 'territory:key_accounts');
    assert.equal(lead.assigned_owner_id, 'key_rep');
    const read = async (slug, id) => (await api('GET', 'objects/' + slug + '/records/' + id)).record;
    const deal = await read('deal', lead.deal_id);
    assert.equal(deal.owner_id, lead.assigned_owner_id);
    assert.equal(deal.primary_person_id, lead.person_id);
    assert.equal(Number(deal.amount_cents), 7_200_000);
    const touches = await withOrgReadQuery(pool, org,
      'SELECT utm_campaign FROM public.crm_deal_attribution_touches WHERE deal_id = $1 AND person_id = $2',
      [lead.deal_id, lead.person_id]);
    assert.deepEqual(touches.rows, [{ utm_campaign: 'winter_demo' }]);
    const signal = {
      origin_bucket: 'pricing_estimator', event_type: 'completed_pricing_calculator',
      submission_id: 'winter-pricing-01', person, company, auto_enrich: false, estimated_budget_cents: 7_200_000,
    };
    const scored = await api('POST', 'gtm/capture', signal, 201);
    assert.equal(scored.person.id, lead.person_id);
    assert.equal(scored.company.id, lead.company_id);
    assert.equal(scored.origin_bucket, 'website_form');
    assert.equal(scored.distinct_bucket_count, 2);
    assert.equal(scored.router.motion_lane, 'HIGH');
    const replay = await api('POST', 'gtm/capture', signal);
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.capture_event_count, scored.capture_event_count);
    const notifications = events.emitted.map(({ event }) => event)
      .filter(event => event.properties.person_id === lead.person_id);
    assert.equal(notifications.filter(event => event.event_name === 'crm_lead_routed').length, 1);
    assert.equal(notifications.filter(event => event.event_name === 'crm_lead_scored_v1').length, 1);
    const buyer = await read('person', lead.person_id);
    assert.equal(buyer.owner_id, lead.assigned_owner_id);
    const pending = async () => (await api('GET', 'agent-proposals')).proposals.filter(p => p.person_id === lead.person_id);
    const proposals = await pending();
    assert.equal(proposals.filter(p => p.intent === 'gtm_router_high_lane').length, 1);
    const draft = proposals.find(p => p.intent === 'inbound_lead_qualification');
    assert.ok(draft);
    assert.equal(draft.deal_id, lead.deal_id);
    assert.equal(draft.status, 'pending');
    assert.match(draft.draft_reply_text, /Synthetic Wholesale/);
    const account = await read('company', lead.company_id);
    t.diagnostic(JSON.stringify({
      owner: buyer.owner_id, arr: account.arr_cents, score: scored.router.total_score,
      firstTouch: scored.origin_bucket, count: replay.capture_event_count, pending: proposals.map(p => p.intent),
    }));
    const mailbox = await api('POST', 'mailboxes', {
      email_address: 'rep@wholesale.example', provider: 'bcc', privacy_tier: 'metadata_only',
    }, 201);
    const enroll = async (personId, dealId, subject, text) => {
      const { run } = await api('POST', 'cadences/enroll', {
        cadence_slug: 'demo_follow_up', mailbox_id: mailbox.mailbox.id, person_id: personId, deal_id: dealId,
        steps: [{ delay_hours: 0, subject, body_text: text, requires_approval: true }],
      }, 201);
      return {
        id: run.id, advance: async () => (await api('POST', 'cadences/' + run.id + '/advance', {})).outcome,
      };
    };

    await t.test('the estimate routes a prospect without making them a paying customer', async () => {
      const run = await enroll(lead.person_id, lead.deal_id, draft.draft_reply_subject, draft.draft_reply_text);
      assert.equal(await run.advance(), 'awaiting_approval');
      assert.equal(Number(account.arr_cents ?? 0), 0);
      const sync = messages => api('POST', 'mailboxes/' + mailbox.mailbox.id + '/sync', { messages });
      const reply = {
        external_message_id: 'buyer_reply', direction: 'inbound', from_email: email,
        to_emails: ['rep@wholesale.example'], subject: 'Re: Demo request', occurred_at: new Date().toISOString(),
      };
      const originalIds = proposals.map(p => p.id).sort();
      const stillPending = async () => (await pending()).filter(p => originalIds.includes(p.id));
      await sync([
        { ...reply, external_message_id: 'outgoing', direction: 'outbound', from_email: 'rep@wholesale.example', to_emails: [email] },
        { ...reply, external_message_id: 'other_person', from_email: 'different@other.example' },
        { ...reply, external_message_id: 'old_mail', subject: '', occurred_at: '2020-01-01T00:00:00Z' },
      ]);
      assert.deepEqual((await stillPending()).map(p => p.id).sort(), originalIds);
      await sync([reply]);
      assert.equal(await run.advance(), 'stopped_reply');
      assert.equal(await run.advance(), 'noop');
      const stored = (await api('GET', 'cadences')).runs.find(r => r.id === run.id);
      assert.equal(stored.status, 'stopped_reply');
      t.diagnostic(JSON.stringify({ run: stored.status, mail: mail.sent.length,
        pendingAfterReply: (await pending()).map(p => p.intent) }));
      assert.deepEqual(await stillPending(), [], 'the buyer replied, so old outreach should leave review');
      const expired = async () => (await api('GET', 'agent-proposals?status=expired')).proposals
        .filter(p => originalIds.includes(p.id));
      assert.deepEqual((await expired()).map(p => p.id).sort(), originalIds);
      const today = await api('GET', 'today');
      assert.ok(!today.agentProposals.some(p => originalIds.includes(p.id)));
      const responses = async () => (await pending()).filter(p => p.payload_json?.external_message_id === 'buyer_reply');
      const originalReply = await responses();
      assert.equal(originalReply.length, 1);
      assert.deepEqual((await pending()).map(p => p.id), [originalReply[0].id]);
      for (const decision of ['approve', 'decline']) {
        const rejected = await api('POST', 'agent-proposals/' + draft.id + '/decide', { decision }, 409);
        assert.equal(rejected.error.code, 'PROPOSAL_EXPIRED');
      }
      assert.deepEqual((await expired()).map(p => p.id).sort(), originalIds);
      await Promise.all([sync([reply]), sync([reply])]);
      assert.deepEqual((await responses()).map(p => p.id), [originalReply[0].id]);
      const secondMailbox = await api('POST', 'mailboxes', {
        email_address: 'team@wholesale.example', provider: 'bcc', privacy_tier: 'metadata_only',
      }, 201);
      await api('POST', 'mailboxes/' + secondMailbox.mailbox.id + '/sync', {
        messages: [{ ...reply, to_emails: ['team@wholesale.example'] }],
      });
      assert.equal((await responses()).length, 2, 'different mailboxes may assign the same external ID');
      const stop = { ...reply, external_message_id: 'buyer_stop', subject: 'Please unsubscribe me' };
      const batch = [...Array(10).fill(reply), stop];
      const accepted = await sync(batch);
      assert.equal(accepted.syncedCount, 1);
      assert.equal((await read('person', lead.person_id)).consent_state, 'withdrawn');
      const compliance = async () => (await api('GET', 'agent-proposals?status=executed')).proposals
        .filter(p => p.person_id === lead.person_id && p.kind === 'opt_out_compliance');
      assert.equal((await compliance()).length, 1);
      assert.equal((await responses()).length, 0);
      assert.equal((await sync([stop])).syncedCount, 0);
      assert.equal((await compliance()).length, 1);
      const blocked = await api('POST', 'agent-proposals/' + originalReply[0].id + '/decide', { decision: 'approve' }, 409);
      assert.equal(blocked.error.code, 'PROPOSAL_EXPIRED');
      assert.equal(mail.sent.length, 0);
    });

    await t.test('creating a person retains the stated consent decision', async () => {
      for (const consent_state of ['granted', 'withdrawn']) {
        const { record } = await api('POST', 'objects/person/records', {
          email: consent_state + '@choices.example', consent_state,
        }, 201);
        assert.equal((await read('person', record.id)).consent_state, consent_state);
      }
    });

    await t.test('batch imports keep a withdrawal sticky while allowing non-withdrawn contacts to upgrade', async () => {
      const address = 'import@choices.example';
      const batch = records => api('POST', 'objects/person/batch/upsert', { uniqueField: 'email', records });
      const { results } = await batch([{ email: address, consent_state: 'withdrawn' }]);
      const id = results[0].id;
      assert.equal((await read('person', id)).consent_state, 'withdrawn');
      await batch([{ email: address, first_name: 'Fran' }]);
      assert.equal((await read('person', id)).consent_state, 'withdrawn');
      await batch([{ email: address, consent_state: 'granted' }]);
      assert.equal((await read('person', id)).consent_state, 'withdrawn');
      await batch([{ email: address, consent_state: 'withdrawn' }, { email: address.toUpperCase(), consent_state: 'unknown' }]);
      assert.equal((await read('person', id)).consent_state, 'withdrawn');

      const upgradeAddress = 'upgrade@choices.example';
      const { results: freshResults } = await batch([{ email: upgradeAddress, first_name: 'Sam' }]);
      const freshId = freshResults[0].id;
      assert.equal((await read('person', freshId)).consent_state, 'unknown');
      await batch([{ email: upgradeAddress, consent_state: 'granted' }]);
      assert.equal((await read('person', freshId)).consent_state, 'granted');
      await batch([{ email: upgradeAddress, consent_state: 'withdrawn' }]);
      assert.equal((await read('person', freshId)).consent_state, 'withdrawn');
      await batch([{ email: upgradeAddress, consent_state: 'granted' }]);
      assert.equal((await read('person', freshId)).consent_state, 'withdrawn');
    });

    await t.test('CSV import keeps an opt-out when the next row has no decision', async () => {
      const address = 'csv@choices.example';
      const { record } = await api('POST', 'objects/person/records', { email: address, consent_state: 'granted' }, 201);
      const { job } = await api('POST', 'bulk/csv', {
        object_slug: 'person', unique_field: 'primary_email_norm', dry_run: false,
        csv_text: 'email,consent_state\n' + address + ',withdrawn\n' + address.toUpperCase() + ',unknown',
      }, 201);
      assert.equal(job.processed_rows, 2);
      assert.equal(job.failed_rows, 0);
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');
    });

    await t.test('a bad row cannot release an unrelated opted-out buyer during bulk import', async () => {
      const address = 'mixed@choices.example';
      const { record } = await api('POST', 'objects/person/records', { email: address, consent_state: 'withdrawn' }, 201);
      const { job } = await api('POST', 'bulk/jobs', {
        kind: 'ingest', object_slug: 'person', unique_field: 'email',
        rows: [
          { email: address, consent_state: 'unknown', title: 'Buyer' },
          { email: 'invalid@choices.example', company_id: 'invalid-company-id' },
        ],
      }, 201);
      assert.equal(job.processed_rows, 1);
      assert.equal(job.failed_rows, 1);
      const updated = await read('person', record.id);
      assert.equal(updated.title, 'Buyer');
      assert.equal(updated.consent_state, 'withdrawn');
    });

    await t.test('person imports preserve ownership and visibility unless supplied, including row retries', async () => {
      const email = 'owned@choices.example';
      const { record } = await api('POST', 'objects/person/records', {
        email, owner_id: 'key_rep', visibility_scope: 'owner_only', consent_state: 'withdrawn',
      }, 201);
      const current = async () => (await withOrgReadQuery(pool, org,
        'SELECT owner_id, visibility_scope, consent_state, title FROM public.crm_people WHERE id=$1', [record.id])).rows[0];
      const expected = { owner_id: 'key_rep', visibility_scope: 'owner_only', consent_state: 'withdrawn' };
      for (const retry of [true, false]) {
        const title = retry ? 'Buyer' : 'Lead buyer';
        const rows = [{ email, title }];
        if (retry) rows.push({ email: 'bad@choices.example', company_id: 'invalid-company-id' });
        const { job } = await api('POST', 'bulk/jobs', { kind: 'ingest', object_slug: 'person', unique_field: 'email', rows }, 201);
        assert.equal(job.processed_rows, 1);
        assert.equal(job.failed_rows, Number(retry));
        assert.deepEqual(await current(), { ...expected, title });
      }
      await api('POST', 'objects/person/batch/upsert', {
        uniqueField: 'email', records: [{ email, owner_id: 'new_rep', visibility_scope: 'team' }],
      });
      assert.deepEqual(await current(), {
        owner_id: 'new_rep', visibility_scope: 'team', consent_state: 'withdrawn', title: 'Lead buyer',
      });
    });

    await t.test('editing a title loaded before an opt-out preserves the newer withdrawal', async () => {
      const { record } = await api('POST', 'objects/person/records', {
        email: 'edit@choices.example', consent_state: 'granted',
      }, 201);
      const saved = await read('person', record.id);
      assert.equal(saved.consent_state, 'granted');
      await api('PATCH', 'objects/person/records/' + record.id, { consent_state: 'withdrawn' });
      const actor = { orgId: org, actorId: 'operator', actorKind: 'person', sourceKind: 'api', role: 'admin' };
      await repo.updateRecord(actor, 'person', record.id, { title: 'Buyer' }, { preloadedExisting: saved });
      const updated = await read('person', record.id);
      assert.equal(updated.title, 'Buyer');
      assert.equal(updated.consent_state, 'withdrawn');
    });

    await t.test('cohort refreshes preserve opt-outs until an explicit audited re-consent', async () => {
      const address = 'customer@choices.example';
      const control = 'other@choices.example';
      const { record } = await api('POST', 'objects/person/records', { email: address }, 201);
      const { record: other } = await api('POST', 'objects/person/records', { email: control }, 201);
      const sync = members => api('POST', 'cdp/cohort-sync', {
        cohort_slug: 'choices', cohort_name: 'Choices', members,
      });
      const list = async () => (await api('GET', 'lists/choices/entries')).entries.map(e => e.primary_email_norm).sort();
      await sync([{ email: address, consent_state: 'granted' }, { email: control }]);
      const initial = (await read('person', other.id)).consent_state;
      await api('POST', 'mailboxes/' + mailbox.mailbox.id + '/sync', {
        messages: [{
          external_message_id: 'choices_stop', direction: 'inbound', from_email: address,
          to_emails: [mailbox.mailbox.email_address], subject: 'Please unsubscribe me', occurred_at: new Date().toISOString(),
        }],
      });
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');
      const refresh = await sync([{ email: address, traits: { region: 'west' } }, { email: control, consent_state: 'granted' }]);
      assert.equal(refresh.consentSuppressed, 1);
      assert.equal(initial, 'unknown');
      assert.deepEqual(await list(), [control]);
      await sync([{ email: address, action: 'remove' }, { email: address, consent_state: 'unknown' }]);
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');
      assert.deepEqual(await list(), [control]);

      const changes = await sync([
        { email: address }, { email: address, consent_state: 'granted' },
        { email: address, consent_state: 'withdrawn' }, { email: address.toUpperCase() },
      ]);
      assert.equal(changes.consentSuppressed, 4);
      assert.equal(changes.upserted, 0);
      assert.deepEqual(await list(), [control]);
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');

      // Plain CDP cohort sync with granted must NEVER overwrite withdrawn consent
      await sync([{ email: address, consent_state: 'granted' }, { email: control }]);
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');
      assert.equal((await read('person', other.id)).consent_state, 'granted');
      assert.deepEqual(await list(), [control]);

      // Only explicit audited re-consent lifts suppression for subsequent cohort sync
      await reconsentEmailSuppression(
        pool,
        { orgId: org, actorId: 'operator', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { email: address, reason: 'Explicit opt-in re-consent', updatePersonConsent: true },
      );
      await sync([{ email: address, consent_state: 'granted' }, { email: control }]);
      assert.equal((await read('person', record.id)).consent_state, 'granted');
      assert.equal((await read('person', other.id)).consent_state, 'granted');
      assert.deepEqual(await list(), [address, control]);
    });

    await t.test('metadata-only sync processes all eleven new replies without storing private text', async () => {
      const address = 'bulk-buyer@other.example';
      const { record } = await api('POST', 'objects/person/records', {
        first_name: 'Bulk', email: address,
      }, 201);
      const messages = Array.from({ length: 11 }, (_, i) => ({
        external_message_id: 'meta_' + i, direction: 'inbound', from_email: address,
        to_emails: ['rep@wholesale.example'], subject: 'CanarySubject' + i, body_text: 'CanaryBody' + i,
      }));
      const sync = () => api('POST', 'mailboxes/' + mailbox.mailbox.id + '/sync', { messages });
      const before = prompts.length;
      const result = await sync();
      assert.equal(prompts.length, before);
      assert.equal(result.syncedCount, 11);
      assert.equal(result.inbound_classifications.length, 11);
      assert.equal(new Set(result.inbound_classifications.map(c => c.proposal_id).filter(Boolean)).size, 11);
      assert.equal((await sync()).inbound_classifications.length, 0);
      const cards = (await api('GET', 'agent-proposals')).proposals.filter(p => p.person_id === record.id);
      assert.equal(cards.length, 11);
      const notes = await withOrgReadQuery(pool, org,
        'SELECT summary, body_text FROM public.crm_activities WHERE record_id=$1', [record.id]);
      assert.ok(notes.rows.length >= 11);
      assert.doesNotMatch(JSON.stringify([cards, notes.rows]), /CanarySubject|CanaryBody/);
    });

    await t.test('subject-only sync caps model calls at ten, processes overflow and withholds bodies', async () => {
      const address = 'limited-buyer@other.example';
      const { record } = await api('POST', 'objects/person/records', {
        first_name: 'Limited', email: address,
      }, 201);
      const { mailbox: inbox } = await api('POST', 'mailboxes', {
        email_address: 'subject@wholesale.example', provider: 'bcc', privacy_tier: 'subject_and_metadata',
      }, 201);
      const messages = Array.from({ length: 11 }, (_, i) => ({
        external_message_id: 'limited_' + i, direction: 'inbound', from_email: address,
        to_emails: [inbox.email_address], subject: 'AllowedSubject' + i, body_text: 'PrivateBody' + i,
      }));
      const sync = () => api('POST', 'mailboxes/' + inbox.id + '/sync', { messages });
      const before = prompts.length;
      const result = await sync();
      assert.equal(result.inbound_classifications.length, 11);
      assert.equal((await sync()).syncedCount, 0);
      const calls = prompts.slice(before);
      assert.equal(calls.length, 10);
      assert.ok(calls.every(text => JSON.parse(text).subject.startsWith('AllowedSubject')));
      const cards = (await api('GET', 'agent-proposals')).proposals.filter(p => p.person_id === record.id);
      assert.equal(cards.length, 11);
      assert.equal(cards.filter(p => p.payload_json.ai_provider === 'deterministic').length, 1);
      const notes = await withOrgReadQuery(pool, org,
        'SELECT summary, body_text FROM public.crm_activities WHERE record_id=$1', [record.id]);
      assert.doesNotMatch(JSON.stringify([calls, cards, notes.rows]), /PrivateBody/);
      const linked = await withOrgReadQuery(pool, org,
        `SELECT e.privacy_tier, a.visibility_level, a.body_text
         FROM public.crm_mailbox_sync_events e JOIN public.crm_activities a ON e.activity_id=a.id
         WHERE e.mailbox_id=$1`, [inbox.id]);
      assert.equal(linked.rows.length, 11);
      for (const row of linked.rows) {
        assert.deepEqual(row, { privacy_tier: 'subject_and_metadata', visibility_level: 'subject_only', body_text: null });
      }
    });

    await t.test('mailbox polling commits a body-only opt-out with the cursor exactly once', async () => {
      const address = 'polling-buyer@other.example';
      const { record } = await api('POST', 'objects/person/records', {
        first_name: 'Polling', email: address,
      }, 201);
      const { mailbox: inbox } = await api('POST', 'mailboxes', {
        email_address: 'polling@wholesale.example', provider: 'imap_smtp',
        connect_binding_ref: 'connect:synthetic/polling', privacy_tier: 'metadata_only',
      }, 201);
      const phase2 = new CrmPhase2Repository(pool, new CrmRepository(pool));
      const messages = [{
        externalMessageId: 'buyer_stop', direction: 'inbound', fromEmail: address, toEmails: [inbox.email_address],
        subject: 'Re: catalog', bodyText: 'Please do not contact me again.', occurredAt: new Date().toISOString(),
      }];
      const poll = (nextCursor = { fixture: 1 }) => runOrgMailboxSyncSweep({
        pool, phase2,
        adapters: { imap_smtp: { sync: async () => ({ messages, nextCursor }) } },
      }, org);
      const before = (await read('person', record.id)).consent_state;
      assert.notEqual(before, 'withdrawn');
      const stop = messages[0];
      messages[0] = { ...stop, externalMessageId: 'quote', bodyText: 'Send a quote.\n> To unsubscribe click here' };
      assert.equal((await poll({ fixture: 0 })).messagesSynced, 1);
      assert.equal((await read('person', record.id)).consent_state, before);
      messages[0] = stop;
      const failed = await poll({ invalid: 1n });
      assert.equal(failed.messagesSynced, 0);
      assert.equal(failed.errors.length, 1);
      assert.match(failed.errors[0].error, /BigInt|serialize/i);
      assert.equal((await read('person', record.id)).consent_state, before, 'failed cursor rolls back withdrawal');
      const polls = await Promise.all([poll(), poll()]);
      assert.equal(polls.reduce((n, r) => n + r.messagesSynced, 0), 1);
      assert.equal(polls.reduce((n, r) => n + r.deduplicated, 0), 1);
      assert.equal((await read('person', record.id)).consent_state, 'withdrawn');
      const stored = await withOrgReadQuery(pool, org,
        `SELECT cursor_json,
          (SELECT count(*)::int FROM public.crm_audit_events
           WHERE record_id=$2 AND action='person.consent_withdrawn') AS withdrawals
         FROM public.crm_mailboxes WHERE id=$1`, [inbox.id, record.id]);
      assert.equal(stored.rows.length, 1);
      assert.equal(stored.rows[0].withdrawals, 1);
      assert.equal(stored.rows[0].cursor_json.fixture, 1);
      assert.equal(stored.rows[0].cursor_json.syncHealth, 'healthy');
      assert.ok(typeof stored.rows[0].cursor_json.lastHealthySyncAt === 'string');
    });

    await t.test('a zero estimate cannot erase a paying account’s ARR or release its hold', async () => {
      const { record: paid } = await api('POST', 'objects/company/records', {
        name: 'Cobalt Apparel', domain: 'cobalt.example', owner_id: 'account_rep', arr_cents: 2_400_000,
      }, 201);
      const repeat = await api('POST', 'public/forms/' + portal.token + '/submit', {
        first_name: 'Bo', email: 'bo@cobalt.example', company_name: 'Cobalt Apparel',
        domain: 'cobalt.example', estimated_annual_cents: 0,
      }, 201);
      assert.equal(repeat.company_id, paid.id);
      assert.equal(repeat.assigned_owner_id, 'account_rep');
      const run = await enroll(repeat.person_id, repeat.deal_id, 'Demo', 'Follow up');
      const outcome = await run.advance();
      const current = await read('company', paid.id);
      assert.deepEqual({ outcome, arr: Number(current.arr_cents) }, { outcome: 'paused_existing_customer', arr: 2_400_000 });

      // Authenticated intake can still supply explicit recurring revenue.
      const renewed = await api('POST', 'routing/inbound', {
        email: 'bo@cobalt.example', domain: 'cobalt.example', source: 'renewal', arr_cents: 3_600_000,
      }, 201);
      assert.equal(renewed.company.id, paid.id);
      assert.equal(Number((await read('company', paid.id)).arr_cents), 3_600_000);
    });

    await t.test('a self-serve quote routes by value but does not book revenue', async () => {
      const estimator = await api('POST', 'portals/tokens', {
        kind: 'lead_form', slug: 'estimate', config: {
          mode: 'pricing_estimator', preset: 'saas_pricing', pipeline_slug: 'wholesale',
        },
      }, 201);
      const quote = await api('POST', 'public/estimator/' + estimator.token + '/submit', {
        first_name: 'Lee', email: 'lee@river.example', company_name: 'River Tooling', billing_cycle: 'annual',
        selections: [{ package_id: 'platform_core', quantity: 1 }, { package_id: 'revenue_seats', quantity: 8 }],
      }, 201);
      const opportunity = await read('deal', quote.deal_id);
      assert.equal(quote.assigned_owner_id, 'key_rep');
      assert.ok(quote.quote_total_cents > 0);
      assert.equal(Number(opportunity.amount_cents), quote.quote_total_cents);
      const prospect = await read('company', opportunity.company_id);
      assert.equal(Number(prospect.arr_cents ?? 0), 0);
    });

    await t.test('promoting a deal keeps the first touch and lane shown from its primary contact', async () => {
      const capturedAt = '2026-02-01T10:30:00.000Z';
      const source = 'https://buyer.example/request-demo';
      const { record: contact } = await api('POST', 'objects/person/records', {
        first_name: 'Morgan', email: 'morgan@buyer.example',
        custom_fields: {
          origin_bucket: 'website_form', origin_captured_at: capturedAt, gtm_motion_lane: 'MID', heard_about_us: 'Personal referral',
          capture_history: [{ bucket: 'website_form', captured_at: capturedAt, event: 'demo_request', source_url: source }],
        },
      }, 201);
      const { record: opportunity } = await api('POST', 'objects/deal/records', {
        title: 'Wholesale demo', primary_person_id: contact.id, pipeline_slug: 'wholesale', stage_slug: 'proposal',
      }, 201);
      const path = 'records/deal/' + opportunity.id;
      const journey = async () => (await api('GET', path + '/gtm-journey')).journey;
      const before = await journey();
      assert.equal(before.origin_bucket, 'website_form');
      assert.equal(before.motion_lane, 'MID');
      const result = await api('POST', path + '/promote-lane', { target_lane: 'HIGH' });
      assert.equal(result.origin_bucket, 'website_form');
      assert.equal(result.previous_lane, 'MID');
      const after = await journey();
      assert.equal(after.motion_lane, 'HIGH');
      assert.equal(after.previous_motion_lane, 'MID');
      assert.equal(after.origin_bucket, 'website_form');
      assert.equal(after.origin_captured_at, capturedAt);
      assert.equal(after.touches.filter(touch => touch.source_url === source).length, 1);
      const saved = await read('deal', opportunity.id);
      assert.equal(saved.custom_fields.heard_about_us, undefined);
      const proposal = (await api('GET', 'agent-proposals')).proposals.find(p => p.deal_id === opportunity.id);
      assert.equal(proposal.payload_json.origin_bucket, 'website_form');
      assert.equal(proposal.payload_json.previous_lane, 'MID');
    });

    await t.test('a failed source lookup leaves a partial deal untouched until promotion can use its company', async t => {
      const { record: account } = await api('POST', 'objects/company/records', {
        name: 'Example Retail', domain: 'example-retail.example',
        custom_fields: { origin_bucket: 'referral', origin_captured_at: '2026-01-10T00:00:00Z', gtm_motion_lane: 'LOW' },
      }, 201);
      const { record: opportunity } = await api('POST', 'objects/deal/records', {
        title: 'Retail demo', company_id: account.id, pipeline_slug: 'wholesale', stage_slug: 'proposal',
        custom_fields: { gtm_tier: 'tier_2' },
      }, 201);
      const path = 'records/deal/' + opportunity.id;
      const get = repo.getRecord.bind(repo);
      const lookup = t.mock.method(repo, 'getRecord', async (actor, slug, id) => {
        if (slug === 'company' && id === account.id) throw new CrmDomainError(503, 'SOURCE_UNAVAILABLE', 'Unavailable');
        return get(actor, slug, id);
      });
      await api('POST', path + '/promote-lane', { target_lane: 'HIGH' }, 503);
      lookup.mock.restore();
      assert.deepEqual((await read('deal', opportunity.id)).custom_fields, opportunity.custom_fields);
      assert.ok(!(await api('GET', 'agent-proposals')).proposals.some(p => p.deal_id === opportunity.id));
      const result = await api('POST', path + '/promote-lane', { target_lane: 'HIGH', queue_today_draft: false });
      assert.equal(result.previous_lane, 'MID');
      assert.equal(result.origin_bucket, 'referral');
      assert.equal((await api('GET', path + '/gtm-journey')).journey.origin_captured_at, '2026-01-10T00:00:00Z');
    });

    await t.test('a referral keeps its own dates before and after promotion, independent of a later web lead', async () => {
      const jan = '2026-01-01T00:00:00Z';
      const feb = '2026-02-01T00:00:00Z';
      const { record: contact } = await api('POST', 'objects/person/records', {
        first_name: 'Lee', email: 'lee@buyer.example',
        custom_fields: { origin_bucket: 'website_form', origin_captured_at: feb, first_seen_at: feb },
      }, 201);
      for (const [dates, captured, seen] of [
        [{ origin_captured_at: jan }, jan, jan],
        [{ origin_captured_at: feb, first_seen_at: jan }, feb, jan],
        [{ first_seen_at: jan }, null, jan],
        [{}, null, null],
      ]) {
        const { record: referral } = await api('POST', 'objects/deal/records', {
          title: 'Referral', primary_person_id: contact.id, pipeline_slug: 'wholesale', stage_slug: 'proposal',
          custom_fields: { origin_bucket: 'referral', ...dates },
        }, 201);
        const path = 'records/deal/' + referral.id;
        const checkDates = fields => {
          assert.equal(fields.origin_bucket, 'referral');
          assert.equal(fields.origin_captured_at ?? null, captured);
          assert.equal(fields.first_seen_at ?? null, seen);
        };
        const before = (await api('GET', path + '/gtm-journey')).journey;
        await api('POST', path + '/promote-lane', { target_lane: 'HIGH', queue_today_draft: false });
        checkDates((await read('deal', referral.id)).custom_fields);
        checkDates(before);
        checkDates((await api('GET', path + '/gtm-journey')).journey);
      }
    });

    await t.test('an unrelated ticket cannot release outreach while a critical ticket is open', async () => {
      const lead = await api('POST', 'public/forms/' + portal.token + '/submit', {
        first_name: 'Kai', email: 'kai@orchard.example', company_name: 'Orchard', domain: 'orchard.example',
      }, 201);
      const { record: colleague } = await api('POST', 'objects/person/records', {
        first_name: 'Liv', email: 'liv@orchard.example', company_id: lead.company_id,
      }, 201);
      const { record: other } = await api('POST', 'objects/person/records', {
        first_name: 'Sol', email: 'sol@other-shop.example',
      }, 201);
      const run = await enroll(lead.person_id, lead.deal_id, 'Demo', 'Follow up');
      assert.equal(await run.advance(), 'awaiting_approval');
      await api('POST', 'sequence-templates', {
        slug: 'orchard_follow_up', name: 'Follow up',
        steps: [{ delay_days: 0, subject: 'Demo', body_template: 'Following up on the demo.' }],
      }, 201);
      const preview = async () => {
        const { assigned, skipped } = await api('POST', 'cadences/preview-batch', {
          sequence_slug: 'orchard_follow_up', person_ids: [lead.person_id, colleague.id, other.id],
        });
        const reasons = new Map(skipped.map(row => [row.person_id, row.reason]));
        assert.ok(assigned.includes(other.id));
        return [lead.person_id, colleague.id].map(id => assigned.includes(id) ? 'eligible' : reasons.get(id));
      };
      const ticket = (ticket_id, priority, status, subject = 'Order update') => api('POST', 'estate/helpdesk/ticket', {
        contact_email: 'kai@orchard.example', ticket_id, priority, status, subject,
      });
      const blocked = ['OPEN_CRITICAL_SUPPORT_ESCALATION', 'OPEN_CRITICAL_SUPPORT_ESCALATION'];
      await ticket('HD-1', 'urgent', 'escalated');
      assert.deepEqual(await preview(), blocked);
      await ticket('HD-10', 'normal', 'open');
      const afterRoutine = await preview();
      const outcome = await run.advance();
      assert.deepEqual({ afterRoutine, outcome }, { afterRoutine: blocked, outcome: 'paused_support_escalation' });
      assert.equal(await run.advance(), 'noop');
      await ticket('HD-10', 'high', 'open');
      await ticket('HD-1', 'urgent', 'resolved');
      assert.deepEqual(await preview(), blocked);
      await ticket('HD-10', 'high', 'resolved');
      assert.deepEqual(await preview(), ['eligible', 'eligible']);

      await ticket('ACME: 17', 'urgent', 'escalated', 'Customer asked: [resolved]?');
      await ticket('ACME: 18', 'normal', 'open');
      assert.deepEqual(await preview(), blocked);
      await ticket('ACME: 18', 'urgent', 'resolved');
      assert.deepEqual(await preview(), blocked);
      const synced = await withOrgReadQuery(pool, org,
        `SELECT object_slug, helpdesk_ticket_json FROM public.crm_activities
         WHERE helpdesk_ticket_json->>'ticket_id' = $1 ORDER BY object_slug`, ['ACME: 17']);
      assert.deepEqual(synced.rows, ['company', 'person'].map(object_slug => ({
        object_slug, helpdesk_ticket_json: { ticket_id: 'ACME: 17', priority: 'urgent', status: 'escalated' },
      })));
      await ticket('ACME: 17', 'urgent', 'resolved');
      assert.deepEqual(await preview(), ['eligible', 'eligible']);
      await withOrgTx(pool, org, async () => {
        await ticket('ACME: 17', 'high', 'open');
        await ticket('ACME: 17', 'high', 'resolved');
      });
      assert.deepEqual(await preview(), blocked);
      await ticket('ACME: 17', 'normal', 'open');
      assert.deepEqual(await preview(), ['eligible', 'eligible']);

      const loggedAt = Date.now();
      const manual = (summary, daysAgo = 0) => api('POST', 'activities', {
        object_slug: 'person', record_id: lead.person_id, kind: 'helpdesk_ticket', summary,
        occurred_at: new Date(loggedAt - daysAgo * 86_400_000).toISOString(),
      }, 201);
      await manual('Helpdesk [URGENT] #HD-2: Delivery problem', 31);
      assert.deepEqual(await preview(), ['eligible', 'eligible']);
      await manual('Helpdesk [URGENT] #HD-2: Delivery problem');
      assert.deepEqual(await preview(), ['OPEN_CRITICAL_SUPPORT_ESCALATION', 'eligible']);
      await ticket('HD-2', 'urgent', 'resolved');
      assert.deepEqual(await preview(), ['eligible', 'eligible']);
      await manual('Helpdesk [HIGH · open] #HD-3: Customer asked [resolved]?', 1);
      await manual('Helpdesk [HIGH · resolved] #HD-3: Response', 1);
      assert.deepEqual(await preview(), ['OPEN_CRITICAL_SUPPORT_ESCALATION', 'eligible']);
      await ticket('HD-3', 'normal', 'open');
      assert.deepEqual(await preview(), ['eligible', 'eligible']);
      await manual('Helpdesk [HIGH · open] #ACME: 19: Delivery problem', 3);
      await manual('Helpdesk [HIGH · resolved] #ACME: 20: Reply', 2);
      await ticket('ACME', 'normal', 'open');
      assert.deepEqual(await preview(), ['OPEN_CRITICAL_SUPPORT_ESCALATION', 'eligible']);
      assert.equal(mail.sent.length, 0);
    });

    await t.test('a newer malformed activity cannot release an unrelated legacy hold', async () => {
      const { record } = await api('POST', 'objects/person/records', {
        first_name: 'Ren', email: 'ren@legacy.example',
      }, 201);
      const phase2 = new CrmPhase2Repository(pool, repo);
      const hasHold = async () => (await phase2.getCommercialEligibilityFlags({ orgId: org }, [record.id]))[record.id].has_open_critical_support;
      const log = async (summary, days) => {
        await api('POST', 'activities', {
          object_slug: 'person', record_id: record.id, kind: 'helpdesk_ticket', summary,
          occurred_at: new Date(Date.now() - days * 86_400_000).toISOString(),
        }, 201);
      };
      await log('Helpdesk [HIGH · resolved] missing ID', 1);
      assert.equal(await hasHold(), false);
      await log('Helpdesk [URGENT] missing ID, subject mentions [resolved]', 2);
      await log('Helpdesk [normal] another note', 1);
      assert.equal(await hasHold(), true);
    });

    await t.test('R4 P0-2: POST /v1/gtm/capture persists withdrawn consent fail-closed, stops active cadences, and suppresses HIGH-lane outreach proposals', async () => {
      // 1. Fresh withdrawn lead with HIGH-lane signals (demo request + VP title + $75k budget)
      const withdrawnEmail = 'withdrawn@example.org';
      const firstCapture = await api('POST', 'gtm/capture', {
        origin_bucket: 'demo_or_early_access',
        event_type: 'csv_batch_capture',
        person: {
          first_name: 'Opt',
          last_name: 'Out',
          email: withdrawnEmail,
          title: 'VP of Revenue Operations',
          consent_state: 'withdrawn',
        },
        company: { name: 'OptOut Corp', domain: 'optout-gtm.example', industry: 'SaaS' },
        estimated_budget_cents: 7_500_000,
        auto_enrich: false,
      }, 201);
      assert.equal(firstCapture.consent_state, 'withdrawn');
      assert.equal(firstCapture.suppressed_contacts, 1);
      assert.equal(firstCapture.proposal_queued, false, 'must NEVER queue outbound outreach proposal for withdrawn contact');
      assert.equal(firstCapture.notification_status, 'skipped');
      const storedWithdrawn = await read('person', firstCapture.person.id);
      assert.equal(storedWithdrawn.consent_state, 'withdrawn');
      const withdrawnProposals = (await api('GET', 'agent-proposals')).proposals
        .filter(p => p.person_id === firstCapture.person.id);
      assert.equal(withdrawnProposals.length, 0);

      // 2. Subsequent captures with omitted, unknown, pending, or granted consent_state MUST NOT overwrite withdrawn
      for (const nextConsent of [undefined, 'unknown', 'pending', 'granted']) {
        const nextPayload = {
          origin_bucket: 'pricing_estimator',
          event_type: 'csv_batch_capture',
          person: {
            email: withdrawnEmail,
            title: 'VP of Revenue Operations',
            ...(nextConsent !== undefined ? { consent_state: nextConsent } : {}),
          },
          estimated_budget_cents: 8_000_000,
          auto_enrich: false,
        };
        const replayCap = await api('POST', 'gtm/capture', nextPayload, 201);
        assert.equal(replayCap.consent_state, 'withdrawn', `consent_state=${String(nextConsent)} must keep withdrawn sticky`);
        assert.equal(replayCap.suppressed_contacts, 1);
        assert.equal(replayCap.proposal_queued, false);
        assert.equal((await read('person', firstCapture.person.id)).consent_state, 'withdrawn');
      }

      // 3. Existing granted contact with active cadence + pending reply proposal: subsequent capture with withdrawn stops cadence & expires proposal
      const dupEmail = 'dup@example.org';
      const grantedCap = await api('POST', 'gtm/capture', {
        origin_bucket: 'demo_or_early_access',
        event_type: 'csv_batch_capture',
        person: {
          first_name: 'Dup',
          last_name: 'Contact',
          email: dupEmail,
          title: 'VP of Revenue Operations',
          consent_state: 'granted',
        },
        company: { name: 'Dup Corp', domain: 'dup-gtm.example', industry: 'SaaS' },
        estimated_budget_cents: 7_500_000,
        auto_enrich: false,
      }, 201);
      assert.equal(grantedCap.consent_state, 'granted');
      assert.equal(grantedCap.suppressed_contacts, 0);
      assert.equal(grantedCap.proposal_queued, true);
      const dupPersonId = grantedCap.person.id;

      const activeRun = await enroll(dupPersonId, undefined, 'Checking in', 'Hello Dup');
      const withdrawCap = await api('POST', 'gtm/capture', {
        origin_bucket: 'linkedin_post_engager',
        event_type: 'csv_batch_capture',
        person: {
          email: dupEmail,
          consent_state: 'withdrawn',
        },
        estimated_budget_cents: 7_500_000,
        auto_enrich: false,
      }, 201);
      assert.equal(withdrawCap.consent_state, 'withdrawn');
      assert.equal(withdrawCap.suppressed_contacts, 1);
      assert.equal(withdrawCap.proposal_queued, false);
      assert.equal((await read('person', dupPersonId)).consent_state, 'withdrawn');
      const stoppedRun = (await api('GET', 'cadences')).runs.find(r => r.id === activeRun.id);
      assert.equal(stoppedRun.status, 'stopped_consent', 'active cadence must be stopped with stopped_consent');
      const remainingPending = (await api('GET', 'agent-proposals')).proposals
        .filter(p => p.person_id === dupPersonId);
      assert.equal(remainingPending.length, 0, 'pending outreach proposals must be expired on withdrawal');
    });
  });
