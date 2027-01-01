import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { GmailWorkspaceAdapter, SandboxMailTransport } from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  enrichApolloProspects,
  runOrgMailboxSyncSweep,
} from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const TOKEN = 'tok_r9_live_e2e_secret_32_bytes_minimum_value';

describe(
  'Round 9 E2E (live PG18): P0-1 identities & conflict suppression, P0-2 deal conflict quarantine, P0-5 opt-out & review, P1-1 Gmail DRAFT exclusion, P1-2 Apollo confidence',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_r9_api_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_r9_api_password_2027';
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;
    let app;
    let b2bPack;

    const headers = (orgId) => ({
      authorization: `Bearer ${TOKEN}`,
      'x-archway-org-id': orgId,
      'x-archway-actor-id': 'usr_founder_r9',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    });

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      b2bPack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString());
      const events = new FixtureEvents();
      repo = new CrmRepository(appPool, events);
      phase2 = new CrmPhase2Repository(appPool);
      const created = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r9_live_reply_signing_secret_32_bytes_min_01234',
        auth: { standaloneToken: TOKEN, defaultOrgId: 'org_r9_default' },
      });
      app = created.app;
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('P0-1 E2E: HubSpot Billing/Backup emails + conflicting duplicate rows produce 0 outbound sends across all 3 addresses via cadence worker', async () => {
      const orgId = 'org_r9_api_p0_1';
      const ctx = { orgId, actorId: 'usr_founder_r9', actorKind: 'person', sourceKind: 'api', role: 'admin' };
      await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

      // 1. Import HubSpot contact with Email + Billing Email + Backup Email + Unsubscribed=true
      const res1 = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: headers(orgId),
          body: JSON.stringify({
            source: 'hubspot',
            dry_run: false,
            people_csv: 'Email,Billing Email,Backup Email,Unsubscribed\na@example.com,b@example.com,c@example.com,true',
          }),
        }),
      );
      assert.equal(res1.status, 201);
      const body1 = await res1.json();
      assert.equal(body1.suppressed_contacts, 1);
      assert.deepEqual(body1.suppressed_emails, ['a@example.com', 'b@example.com', 'c@example.com']);

      // 2. Import Astra's conflicting duplicate contact rows via HTTP API
      const res2 = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: headers(orgId),
          body: JSON.stringify({
            source: 'hubspot',
            dry_run: false,
            people_csv: 'Record ID,Email,Unsubscribed\n1,conflict@example.com,false\n,conflict@example.com,true',
          }),
        }),
      );
      assert.equal(res2.status, 201);
      const body2 = await res2.json();
      assert.equal(body2.suppressed_contacts, 1);
      assert.deepEqual(body2.suppressed_emails, ['conflict@example.com']);
      assert.ok(body2.conflicts.some((c) => c.reason === 'consent_conflict' && c.code === 'CONSENT_WITHDRAWN_CONFLICT'));

      // 3. Create new separate contacts targeting b@example.com, c@example.com, and conflict@example.com
      // and attempt to dispatch cadence emails -> 0 outbound sends permitted!
      let sentCalls = 0;
      const stubAdapter = {
        provider: 'gmail',
        async sync() {
          return { messages: [], nextCursor: {} };
        },
        async send() {
          sentCalls += 1;
          throw new Error('Suppressed address MUST NEVER be sent an email');
        },
      };

      const mbId = await withOrgTx(appPool, orgId, async (client) => {
        const mb = await client.query(
          `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap, connect_binding_ref, cursor_json)
           VALUES ($1, 'usr_founder_r9', 'gmail', 'rep@archway.example', 'active', 50, 'env:TEST_GMAIL', $2::jsonb)
           RETURNING id`,
          [orgId, JSON.stringify({ syncHealth: 'healthy', lastHealthySyncAt: new Date().toISOString() })],
        );
        return mb.rows[0].id;
      });

      const targetEmails = ['a@example.com', 'b@example.com', 'c@example.com', 'conflict@example.com'];
      for (const addr of targetEmails) {
        assert.equal((await checkEmailSuppression(appPool, orgId, addr)).suppressed, true);
        const pId = await withOrgTx(appPool, orgId, async (client) => {
          const existing = await client.query(
            `SELECT id FROM public.crm_people WHERE primary_email_norm = $1 AND archived_at IS NULL LIMIT 1`,
            [addr],
          );
          if (existing.rows[0]) return existing.rows[0].id;
          const ins = await client.query(
            `INSERT INTO public.crm_people (org_id, first_name, primary_email_norm, consent_state, owner_id, visibility_scope)
             VALUES ($1, 'Test', $2, 'granted', 'usr_founder_r9', 'org')
             RETURNING id`,
            [orgId, addr],
          );
          return ins.rows[0].id;
        });

        const runId = await withOrgTx(appPool, orgId, async (client) => {
          const r = await client.query(
            `INSERT INTO public.crm_cadence_runs
               (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
             VALUES ($1, 'r9_suppression_check', $2, $3, 'active', 0, $4::jsonb, now() - interval '1 minute', 'usr_founder_r9')
             RETURNING id`,
            [orgId, mbId, pId, JSON.stringify([{ delay_hours: 0, subject: 'Hello', body_text: 'Checking in' }])],
          );
          return r.rows[0].id;
        });

        const adv = await advanceRepCadenceStep(
          {
            pool: appPool,
            repo,
            phase2,
            adapters: { gmail: stubAdapter },
            resolveConnectToken: async () => 'tok_unused',
          },
          ctx,
          runId,
          { env: { CRM_DISABLE_AUTOMATED_OUTBOUND: '0' } },
        );
        assert.equal(adv.outcome, 'stopped_consent', `cadence to ${addr} must stop for consent`);
      }
      assert.equal(sentCalls, 0, 'ZERO outbound sends allowed to any suppressed identity');
    });

    it('P0-2 E2E: POST /v1/import/migrate quarantines contradictory duplicate deal rows identically in both orders with 0 persisted deals', async () => {
      const orgFwd = 'org_r9_api_p0_2_fwd';
      const orgRev = 'org_r9_api_p0_2_rev';
      for (const o of [orgFwd, orgRev]) {
        await repo.applyConfigPack(
          { orgId: o, actorId: 'usr_founder_r9', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          b2bPack,
          { dryRun: false },
        );
      }

      const fwd = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: headers(orgFwd),
          body: JSON.stringify({
            source: 'hubspot',
            dry_run: false,
            deals_csv: 'Record ID,Deal Name,Amount,Currency,Deal Stage\n1,Acme,10000,USD,Closed Won\n1,Beta,,JPY,Closed Lost',
          }),
        }),
      );
      const rev = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: headers(orgRev),
          body: JSON.stringify({
            source: 'hubspot',
            dry_run: false,
            deals_csv: 'Record ID,Deal Name,Amount,Currency,Deal Stage\n1,Beta,,JPY,Closed Lost\n1,Acme,10000,USD,Closed Won',
          }),
        }),
      );

      assert.equal(fwd.status, 201);
      assert.equal(rev.status, 201);
      const fwdBody = await fwd.json();
      const revBody = await rev.json();
      assert.equal(fwdBody.imported.deals, 0);
      assert.equal(revBody.imported.deals, 0);
      assert.deepEqual(fwdBody.conflicts, revBody.conflicts);
      assert.equal(fwdBody.conflicts[0].reason, 'duplicate_deal_conflict');
      assert.equal(fwdBody.conflicts[0].code, 'DUPLICATE_DEAL_CONFLICT');

      const listFwd = await app.fetch(
        new Request('http://local/v1/objects/deal/query', {
          method: 'POST',
          headers: headers(orgFwd),
          body: JSON.stringify({ limit: 20 }),
        }),
      );
      assert.equal(listFwd.status, 200);
      assert.equal((await listFwd.json()).rows.length, 0);
    });

    it('P0-5 + P1-1 + P1-2 E2E: live Gmail sync skips founder DRAFT opt-out, suppresses buyer ordinary opt-out, queues review for ambiguous buyer reply, and Apollo rejects conflicting ID match', async () => {
      const orgId = 'org_r9_api_mail_worker';
      const ctx = { orgId, actorId: 'usr_founder_r9', actorKind: 'person', sourceKind: 'api', role: 'admin' };
      await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

      const founder = await repo.createRecord(ctx, 'person', {
        first_name: 'Founder',
        primary_email_norm: 'founder@archway.example',
        consent_state: 'granted',
      });
      const optOutBuyer = await repo.createRecord(ctx, 'person', {
        first_name: 'Pat',
        primary_email_norm: 'pat@buyer.example',
        consent_state: 'granted',
      });
      const ambiguousBuyer = await repo.createRecord(ctx, 'person', {
        first_name: 'Morgan',
        primary_email_norm: 'morgan@buyer.example',
        consent_state: 'granted',
      });

      const { mbId, optOutRunId } = await withOrgTx(appPool, orgId, async (client) => {
        const mb = await client.query(
          `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap, privacy_tier, connect_binding_ref, cursor_json)
           VALUES ($1, 'usr_founder_r9', 'gmail', 'founder@archway.example', 'active', 50, 'full_content', 'env:TEST_GMAIL', '{"historyId":"100"}'::jsonb)
           RETURNING id`,
          [orgId],
        );
        const run = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
           VALUES ($1, 'r9_live_seq', $2, $3, 'active', 0, $4::jsonb, now() + interval '1 hour', 'usr_founder_r9')
           RETURNING id`,
          [orgId, mb.rows[0].id, optOutBuyer.id, JSON.stringify([{ delay_hours: 1, subject: 'Hi', body_text: 'Ping' }])],
        );
        return { mbId: mb.rows[0].id, optOutRunId: run.rows[0].id };
      });

      const gmail = new GmailWorkspaceAdapter({
        retryBaseDelayMs: 0,
        fetch: async (url) => {
          const u = String(url);
          if (u.includes('/users/me/history')) {
            return new Response(
              JSON.stringify({
                historyId: '250',
                history: [
                  {
                    messagesAdded: [
                      { message: { id: 'gm_draft_founder', threadId: 'thr_1' } },
                      { message: { id: 'gm_optout_pat', threadId: 'thr_2' } },
                      { message: { id: 'gm_ambig_morgan', threadId: 'thr_3' } },
                    ],
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          const mkMsg = (id, threadId, labels, from, to, subject, body) =>
            new Response(
              JSON.stringify({
                id,
                threadId,
                labelIds: labels,
                snippet: body,
                internalDate: String(Date.parse('2027-01-01T15:00:00Z')),
                payload: {
                  mimeType: 'text/plain',
                  body: { data: Buffer.from(body, 'utf8').toString('base64url') },
                  headers: [
                    { name: 'From', value: from },
                    { name: 'To', value: to },
                    { name: 'Subject', value: subject },
                  ],
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          if (u.includes('gm_draft_founder')) {
            return mkMsg('gm_draft_founder', 'thr_1', ['DRAFT'], 'founder@archway.example', 'pat@buyer.example', 'Draft', 'Please unsubscribe me');
          }
          if (u.includes('gm_optout_pat')) {
            return mkMsg('gm_optout_pat', 'thr_2', ['INBOX'], 'pat@buyer.example', 'founder@archway.example', 'Re: Hello', 'Please remove us from your mailing list');
          }
          if (u.includes('gm_ambig_morgan')) {
            return mkMsg('gm_ambig_morgan', 'thr_3', ['INBOX'], 'morgan@buyer.example', 'founder@archway.example', 'Re: Hello', "Not sure why I'm on this list");
          }
          return new Response('not found', { status: 404 });
        },
      });

      const sweep = await runOrgMailboxSyncSweep(
        {
          pool: appPool,
          repo,
          phase2,
          adapters: { gmail },
          resolveConnectToken: async () => 'tok_gmail_live',
        },
        orgId,
      );
      assert.equal(sweep.errors.length, 0);
      assert.equal(sweep.messagesSynced, 2, 'only 2 real replies synced; Gmail DRAFT excluded');

      // Founder was NOT suppressed!
      assert.equal((await checkEmailSuppression(appPool, orgId, 'founder@archway.example')).suppressed, false);
      assert.equal((await repo.getRecord(ctx, 'person', founder.id)).record.consent_state, 'granted');

      // Pat ("Please remove us from your mailing list") WAS durably suppressed & cadence halted!
      assert.equal((await checkEmailSuppression(appPool, orgId, 'pat@buyer.example')).suppressed, true);
      assert.equal((await repo.getRecord(ctx, 'person', optOutBuyer.id)).record.consent_state, 'withdrawn');

      const postState = await withOrgTx(appPool, orgId, async (client) => {
        const run = await client.query(`SELECT status FROM public.crm_cadence_runs WHERE id = $1`, [optOutRunId]);
        const mb = await client.query(`SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1`, [mbId]);
        const props = await client.query(
          `SELECT kind, intent, status, payload_json FROM public.crm_agent_proposals WHERE person_id = $1`,
          [ambiguousBuyer.id],
        );
        return {
          runStatus: run.rows[0]?.status,
          cursor: mb.rows[0]?.cursor_json,
          ambigProposals: props.rows,
        };
      });

      assert.equal(postState.runStatus, 'stopped_consent');
      assert.equal(postState.cursor.historyId, '250');
      assert.equal(postState.cursor.syncHealth, 'healthy');
      assert.equal(postState.ambigProposals.length, 1);
      assert.equal(postState.ambigProposals[0].kind, 'opt_out_compliance');
      assert.equal(postState.ambigProposals[0].intent, 'opt_out_review');
      assert.equal(postState.ambigProposals[0].status, 'pending');
      assert.equal(postState.ambigProposals[0].payload_json.requires_compliance_review, true);

      // P1-2 sanity check in E2E suite
      const apolloOut = await enrichApolloProspects({
        apiKey: 'apollo-r9-e2e',
        targets: [
          {
            person_id: founder.id,
            apollo_id: 'ap_e2e_1',
            first_name: 'Sam',
            last_name: 'Smith',
            domain: 'a.example',
          },
        ],
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              person: {
                id: 'ap_e2e_1',
                first_name: 'Bob',
                last_name: 'Jones',
                email: 'bob@b.example',
                match_confidence: 'low',
                email_confidence: 0.1,
                organization: { primary_domain: 'b.example' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      assert.equal(apolloOut.matches[0].matched, false);
      assert.equal(apolloOut.matches[0].disposition, 'conflicting');
      assert.equal(apolloOut.matches[0].email, null);
    });
  },
);
