import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmMailboxBackfillRepository,
  CrmPhase2Repository,
  CrmRepository,
  getCanonicalSaasMetrics,
  getOutboundMailIntent,
  mergeRecordsReversible,
  undoRecordMerge,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import { MailTransportError } from '@archwayai/crm-mail';
import { runOrgMailboxBackfillTick } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'Wave 15B Live PG18: P0-1 SES Uncertain Delivery, P0-5 Deal Merge Guards & Custom Index Sync, P1-4 Backfill Checkpoints, P1-7 Customer-Cohort NRR vs Subscription Retention',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    let adminPool;
    let appPool;
    const appRole = `crm_app_w15b_${Date.now().toString(36)}`;
    const appPassword = `w15b_${randomBytes(16).toString('hex')}`;
    const token = `tok_w15b_${randomBytes(8).toString('hex')}`;
    const portalSecret = `w15b_portal_secret_${randomBytes(16).toString('hex')}`;

    const makeOrgId = (suffix) => `org_w15b_${suffix}_${randomBytes(3).toString('hex')}`;
    const authHeaders = (orgId, extra = {}) => ({
      authorization: `Bearer ${token}`,
      'x-org-id': orgId,
      'x-actor-id': 'founder-w15b',
      'x-role': 'admin',
      'content-type': 'application/json',
      ...extra,
    });

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      adminPool = createCrmPool(ADMIN_URL, { max: 4 });
      await applyCrmMigrations(adminPool, { appRole, appPassword });
      const appUrl = new URL(ADMIN_URL);
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 16 });
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
    });

    it('P0-1: SES lost-response transitions compose-email to delivery_uncertain, blocks retries across restarts (transportCalls === 1), surfaces in delivery-health, and reconciles via release-for-retry and confirm-sent', async () => {
      const orgId = makeOrgId('p01');
      const repo = new CrmRepository(appPool);
      const events = new FixtureEvents();

      let transportCalls = 0;
      let transportMode = 'lost_response'; // 'lost_response' | 'ok' | 'definite_400'
      const sesTransport = {
        provider: 'ses',
        supportsProviderIdempotency: false,
        async send(msg) {
          transportCalls += 1;
          if (transportMode === 'lost_response') {
            throw new Error('socket hang up after SES accepted request');
          }
          if (transportMode === 'definite_400') {
            throw new MailTransportError('ses', 400, true, 'Amazon SES API error 400: InvalidParameterValue');
          }
          return {
            provider: 'ses',
            messageId: `ses_msg_${transportCalls}_${msg.idempotencyKey.slice(0, 8)}`,
            replyTo: msg.replyTo ?? null,
          };
        },
      };

      const makeApp = () =>
        createCrmApp({
          repo,
          events,
          mail: sesTransport,
          mailFrom: 'sales@archway-w15b.example',
          replyToDomain: 'inbound.archway-w15b.example',
          replySigningSecret: 'w15b_p01_reply_signing_secret_32_bytes_min_01',
          portalSecret,
          auth: { standaloneToken: token, defaultOrgId: orgId },
        }).app;

      const app1 = makeApp();
      const personRes = await app1.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(orgId),
          body: JSON.stringify({
            first_name: 'Elena',
            last_name: 'Vance',
            primary_email_norm: 'elena@buyer-w15b.example',
          }),
        }),
      );
      assert.equal(personRes.status, 201);
      const personId = (await personRes.json()).record.id;
      const composeUrl = `http://local/v1/objects/person/records/${personId}/compose-email`;
      const payload = {
        to_email: 'elena@buyer-w15b.example',
        subject: 'Contract review',
        text: 'Please review the attached agreement.',
      };

      // 1. Initial SES send accepts remotely then throws lost-response error
      const idemKey1 = `idem-w15b-ses-${randomUUID()}`;
      const intentKey1 = `compose:${idemKey1}`;
      const res1 = await app1.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey1 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res1.status, 502);
      const body1 = await res1.json();
      assert.equal(body1.error.code, 'EMAIL_DELIVERY_UNCERTAIN');
      assert.equal(transportCalls, 1);

      const intentAfterErr = await getOutboundMailIntent({ pool: appPool, orgId }, intentKey1);
      assert.ok(intentAfterErr);
      assert.equal(intentAfterErr.state, 'delivery_uncertain');
      assert.equal(intentAfterErr.transport_provider, 'ses');

      // 2. Same-process HTTP retry with identical Idempotency-Key -> 409, transportCalls stays 1
      transportMode = 'ok';
      const res2 = await app1.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey1 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res2.status, 409);
      const body2 = await res2.json();
      assert.equal(body2.error.code, 'EMAIL_DELIVERY_UNCERTAIN');
      assert.equal(body2.error.details.intent_key, intentKey1);
      assert.equal(body2.error.details.state, 'delivery_uncertain');
      assert.equal(body2.error.details.reconciliation_required, true);
      assert.match(String(body2.error.details.reconciliation_guidance), /release-for-retry/);
      assert.equal(transportCalls, 1, 'HTTP retry must NOT invoke SES transport a second time');

      // 3. Simulated process restart (fresh app instance) -> STILL 409, transportCalls stays 1
      const app2 = makeApp();
      const res3 = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey1 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res3.status, 409);
      assert.equal(transportCalls, 1, 'Retry after process restart must NOT re-send via SES');

      // 4. GET /v1/ops/delivery-health surfaces uncertain outbound mail intent
      const healthRes = await app2.fetch(
        new Request('http://local/v1/ops/delivery-health', { headers: authHeaders(orgId) }),
      );
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.summary.uncertain_outbound_mail_intents_count, 1);
      assert.ok(
        healthJson.uncertain_outbound_mail_intents.some(
          (item) => item.intent_key === intentKey1 && item.state === 'delivery_uncertain',
        ),
      );

      // 5. Explicit operator release-for-retry unlocks retry cleanly
      const releaseRes = await app2.fetch(
        new Request(
          `http://local/v1/ops/delivery-health/outbound-mail/${encodeURIComponent(intentKey1)}/release-for-retry`,
          {
            method: 'POST',
            headers: authHeaders(orgId),
            body: JSON.stringify({ reason: 'Verified in AWS SES logs that email was not sent' }),
          },
        ),
      );
      assert.equal(releaseRes.status, 200);
      const releaseJson = await releaseRes.json();
      assert.equal(releaseJson.already_resolved, false);
      assert.equal(releaseJson.intent.state, 'failed');

      const retryAfterRelease = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey1 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(retryAfterRelease.status, 201);
      assert.equal(transportCalls, 2, 'Retry after explicit operator release invokes transport once');

      // 6. Operator confirm-sent marks uncertain intent completed and future retries replay without sending
      transportMode = 'lost_response';
      const idemKey2 = `idem-w15b-ses-confirm-${randomUUID()}`;
      const intentKey2 = `compose:${idemKey2}`;
      const err2 = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey2 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(err2.status, 502);
      assert.equal(transportCalls, 3);

      const confirmRes = await app2.fetch(
        new Request(
          `http://local/v1/ops/delivery-health/outbound-mail/${encodeURIComponent(intentKey2)}/confirm-sent`,
          {
            method: 'POST',
            headers: authHeaders(orgId),
            body: JSON.stringify({
              provider_message_id: 'ses_confirmed_999',
              reason: 'Confirmed delivered in SES delivery log',
            }),
          },
        ),
      );
      assert.equal(confirmRes.status, 200);
      const confirmJson = await confirmRes.json();
      assert.equal(confirmJson.intent.state, 'completed');
      assert.equal(confirmJson.intent.provider_message_id, 'ses_confirmed_999');

      transportMode = 'ok';
      const replayAfterConfirm = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey2 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(replayAfterConfirm.status, 201);
      assert.equal((await replayAfterConfirm.json()).providerMessageId, 'ses_confirmed_999');
      assert.equal(transportCalls, 3, 'Confirm-sent must prevent duplicate transport call on retry');

      // 7. Definite pre-accept SES 400 validation error marks 'failed' (retryable without operator release)
      transportMode = 'definite_400';
      const idemKey3 = `idem-w15b-ses-400-${randomUUID()}`;
      const res400 = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey3 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res400.status, 500);
      const intent400 = await getOutboundMailIntent({ pool: appPool, orgId }, `compose:${idemKey3}`);
      assert.equal(intent400.state, 'failed');
      transportMode = 'ok';
      const res400Retry = await app2.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': idemKey3 }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res400Retry.status, 201);
      assert.equal(transportCalls, 5);
    });

    it('P0-5: blocks deal merges with sent/accepted quotes or linked subscriptions (409 MERGE_COMMERCIAL_DEPENDENCY), serializes concurrent merge vs quote acceptance with zero archived deal won, and syncs custom-field indexes on merge & undo', async () => {
      const orgId = makeOrgId('p05');
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool, repo);
      const ctx = {
        orgId,
        actorId: 'founder-w15b',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };

      const company = await repo.createRecord(ctx, 'company', {
        name: 'Commercial Guard Corp',
        domain_norm: 'commguard.example',
      });
      const dealWinner = await repo.createRecord(ctx, 'deal', {
        title: 'Clean Survivor Deal',
        company_id: company.id,
        amount_cents: 100_000,
        currency: 'USD',
      });
      const dealWithSentQuote = await repo.createRecord(ctx, 'deal', {
        title: 'Deal With Sent Quote',
        company_id: company.id,
        amount_cents: 250_000,
        currency: 'USD',
      });

      const { quote: quote1 } = await repo.createQuote(ctx, String(dealWithSentQuote.id), {
        title: 'Enterprise Order Form',
        currency: 'USD',
        recipient_email: 'buyer@commguard.example',
        line_items: [
          {
            name: 'Platform Annual',
            quantity: 1,
            unit_price_cents: 250_000,
            billing_interval: 'annual',
          },
        ],
      });
      await repo.markQuoteIssued(ctx, String(quote1.id), {
        ledgerActionId: `act_${randomUUID().slice(0, 8)}`,
        ledgerReceiptId: `rcpt_${randomUUID().slice(0, 8)}`,
        providerMessageId: `msg_${randomUUID().slice(0, 8)}`,
        deliveryStatus: 'provider_accepted',
        provider: 'resend',
        recipientEmail: 'buyer@commguard.example',
      });

      // (a) Losing deal with 'sent' quote MUST be rejected with 409 MERGE_COMMERCIAL_DEPENDENCY
      await assert.rejects(
        () =>
          mergeRecordsReversible(appPool, ctx, {
            objectSlug: 'deal',
            winnerId: String(dealWinner.id),
            loserId: String(dealWithSentQuote.id),
            reason: 'Attempted merge stranding sent quote',
          }),
        (err) =>
          err.status === 409 &&
          err.code === 'MERGE_COMMERCIAL_DEPENDENCY' &&
          Array.isArray(err.details?.blocking_quote_ids) &&
          err.details.blocking_quote_ids.includes(String(quote1.id)),
      );

      // (b) Two concurrent DB connections racing deal merge against public quote acceptance
      const rawPortalToken = `pt1.${orgId}.${randomBytes(12).toString('hex')}.${randomBytes(8).toString('hex')}`;
      const tokenSha256 = createHash('sha256').update(rawPortalToken).digest('hex');
      await phase2.createPortalToken(ctx, {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: String(quote1.id),
        tokenSha256,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        config: {},
      });

      const [mergeOutcome, acceptOutcome] = await Promise.allSettled([
        mergeRecordsReversible(appPool, ctx, {
          objectSlug: 'deal',
          winnerId: String(dealWinner.id),
          loserId: String(dealWithSentQuote.id),
          reason: 'Concurrent race against acceptance',
        }),
        phase2.acceptPublicQuote(orgId, tokenSha256, {
          signer_name: 'Buyer CFO',
          signer_email: 'cfo@commguard.example',
          mark_deal_won: true,
        }),
      ]);

      assert.equal(mergeOutcome.status, 'rejected');
      assert.equal(mergeOutcome.reason.code, 'MERGE_COMMERCIAL_DEPENDENCY');
      assert.equal(acceptOutcome.status, 'fulfilled');
      assert.equal(acceptOutcome.value.dealTransitionedToWon, true);

      // Verify dealWithSentQuote is NOT archived and IS won, AND now has an accepted quote + materialized subscription -> STILL blocked as loser!
      const dealRowAfterAccept = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, archived_at FROM public.crm_deals WHERE id = $1`,
          [dealWithSentQuote.id],
        )
      ).rows[0];
      assert.equal(dealRowAfterAccept.status, 'won');
      assert.equal(dealRowAfterAccept.archived_at, null);

      await assert.rejects(
        () =>
          mergeRecordsReversible(appPool, ctx, {
            objectSlug: 'deal',
            winnerId: String(dealWinner.id),
            loserId: String(dealWithSentQuote.id),
            reason: 'Attempted merge after acceptance and subscription materialization',
          }),
        (err) =>
          err.status === 409 &&
          err.code === 'MERGE_COMMERCIAL_DEPENDENCY' &&
          err.details.blocking_quote_ids.includes(String(quote1.id)) &&
          err.details.blocking_subscription_ids.length >= 1,
      );

      // Verify quote issuance & public quote acceptance BOTH fail closed with 409 DEAL_ARCHIVED_OR_MERGED on an archived/merged deal
      const dealCleanLoser = await repo.createRecord(ctx, 'deal', {
        title: 'Clean Draft Deal To Merge Away',
        company_id: company.id,
        amount_cents: 50_000,
        currency: 'USD',
      });
      const { quote: draftQuote } = await repo.createQuote(ctx, String(dealCleanLoser.id), {
        title: 'Unissued Draft Quote',
        currency: 'USD',
        recipient_email: 'draft@commguard.example',
        line_items: [{ name: 'Setup', quantity: 1, unit_price_cents: 50_000, billing_interval: 'one_time' }],
      });
      const mergedClean = await mergeRecordsReversible(appPool, ctx, {
        objectSlug: 'deal',
        winnerId: String(dealWinner.id),
        loserId: String(dealCleanLoser.id),
        reason: 'Merge clean deal with only unissued draft',
      });
      assert.equal(mergedClean.redirectRecorded, true);

      await assert.rejects(
        () =>
          repo.reserveQuoteIssueDispatch(ctx, String(draftQuote.id), {
            provider: 'resend',
            recipientEmail: 'draft@commguard.example',
          }),
        (err) => err.status === 409 && err.code === 'DEAL_ARCHIVED_OR_MERGED',
      );

      await assert.rejects(
        () =>
          repo.markQuoteIssued(ctx, String(draftQuote.id), {
            ledgerActionId: `act_arch_${randomUUID().slice(0, 8)}`,
            ledgerReceiptId: `rcpt_arch_${randomUUID().slice(0, 8)}`,
            providerMessageId: `msg_arch_${randomUUID().slice(0, 8)}`,
          }),
        (err) => err.status === 409 && err.code === 'DEAL_ARCHIVED_OR_MERGED',
      );

      // Even if a portal token already existed for a quote on a merged/archived deal, acceptance fails closed 409 DEAL_ARCHIVED_OR_MERGED
      const rawDraftToken = `pt1.${orgId}.${randomBytes(12).toString('hex')}.${randomBytes(8).toString('hex')}`;
      const draftTokenSha = createHash('sha256').update(rawDraftToken).digest('hex');
      await phase2.createPortalToken(ctx, {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: String(draftQuote.id),
        tokenSha256: draftTokenSha,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        config: {},
      });
      await assert.rejects(
        () =>
          phase2.acceptPublicQuote(orgId, draftTokenSha, {
            signer_name: 'Late Signer',
            signer_email: 'late@commguard.example',
          }),
        (err) => err.status === 409 && err.code === 'DEAL_ARCHIVED_OR_MERGED',
      );

      // (c) Custom-record merge & undo keep crm_field_index AND crm_field_unique synchronized
      const basePack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      const customPack = {
        ...basePack,
        resources: {
          ...basePack.resources,
          objects: [
            ...basePack.resources.objects,
            {
              slug: 'asset',
              singular_name: 'Asset',
              plural_name: 'Assets',
              kind: 'custom',
              fields: [
                { slug: 'serial_tag', label: 'Serial Tag', field_type: 'text', is_indexed: true, is_unique: false },
                { slug: 'asset_code', label: 'Asset Code', field_type: 'text', is_indexed: true, is_unique: true },
              ],
            },
          ],
        },
      };
      const { app: p05App } = createCrmApp({
        repo,
        events: new FixtureEvents(),
        portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      });
      const cfgRes = await p05App.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack: customPack, dryRun: false }),
        }),
      );
      assert.equal(cfgRes.status, 200, await cfgRes.text());

      const assetWinner = await repo.createRecord(ctx, 'asset', {
        display_name: 'Asset Winner',
        values_json: { serial_tag: 'TAG-WIN', asset_code: 'CODE-WIN' },
      });
      const assetLoser = await repo.createRecord(ctx, 'asset', {
        display_name: 'Asset Loser',
        values_json: { serial_tag: 'TAG-LOSE', asset_code: 'CODE-LOSE' },
      });

      const customMerge = await mergeRecordsReversible(appPool, ctx, {
        objectSlug: 'asset',
        winnerId: String(assetWinner.id),
        loserId: String(assetLoser.id),
        reason: 'Consolidate duplicate asset taking loser serial_tag and asset_code',
        winningFields: {
          values_json: { serial_tag: 'TAG-LOSE', asset_code: 'CODE-LOSE' },
        },
      });

      const idxAfterMerge = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT f.slug, fi.val_text
           FROM public.crm_field_index fi
           JOIN public.crm_field_definitions f ON f.id = fi.field_id
           WHERE fi.record_id = $1
           ORDER BY f.slug ASC`,
          [assetWinner.id],
        )
      ).rows;
      assert.deepEqual(
        idxAfterMerge.map((r) => [r.slug, r.val_text]),
        [
          ['asset_code', 'CODE-LOSE'],
          ['serial_tag', 'TAG-LOSE'],
        ],
        'crm_field_index on custom winner must sync immediately after merge',
      );

      const uniqueAfterMerge = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT record_id, norm_value FROM public.crm_field_unique WHERE record_id = ANY($1::uuid[])`,
          [[assetWinner.id, assetLoser.id]],
        )
      ).rows;
      assert.deepEqual(
        uniqueAfterMerge.map((r) => [String(r.record_id), r.norm_value]),
        [[String(assetWinner.id), 'code-lose']],
      );

      const queryMerged = await repo.queryRecords(ctx, 'asset', {
        filter: { op: 'eq', field: 'serial_tag', value: 'TAG-LOSE' },
      });
      assert.deepEqual(
        queryMerged.rows.map((r) => String(r.id)),
        [String(assetWinner.id)],
        'Indexed filter query must find custom winner by merged serial_tag',
      );

      // Undo custom merge -> BOTH winner and loser indexes & unique keys restored cleanly
      await undoRecordMerge(appPool, ctx, customMerge.merge_id, { reason: 'Undo custom merge' });

      const idxWinnerUndo = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT f.slug, fi.val_text
           FROM public.crm_field_index fi
           JOIN public.crm_field_definitions f ON f.id = fi.field_id
           WHERE fi.record_id = $1
           ORDER BY f.slug ASC`,
          [assetWinner.id],
        )
      ).rows;
      assert.deepEqual(
        idxWinnerUndo.map((r) => [r.slug, r.val_text]),
        [
          ['asset_code', 'CODE-WIN'],
          ['serial_tag', 'TAG-WIN'],
        ],
      );

      const idxLoserUndo = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT f.slug, fi.val_text
           FROM public.crm_field_index fi
           JOIN public.crm_field_definitions f ON f.id = fi.field_id
           WHERE fi.record_id = $1
           ORDER BY f.slug ASC`,
          [assetLoser.id],
        )
      ).rows;
      assert.deepEqual(
        idxLoserUndo.map((r) => [r.slug, r.val_text]),
        [
          ['asset_code', 'CODE-LOSE'],
          ['serial_tag', 'TAG-LOSE'],
        ],
      );

      const queryWinAfterUndo = await repo.queryRecords(ctx, 'asset', {
        filter: { op: 'eq', field: 'serial_tag', value: 'TAG-WIN' },
      });
      assert.deepEqual(queryWinAfterUndo.rows.map((r) => String(r.id)), [String(assetWinner.id)]);
      const queryLoseAfterUndo = await repo.queryRecords(ctx, 'asset', {
        filter: { op: 'eq', field: 'serial_tag', value: 'TAG-LOSE' },
      });
      assert.deepEqual(queryLoseAfterUndo.rows.map((r) => String(r.id)), [String(assetLoser.id)]);
    });

    it('P1-4: persists partial-page pending_message_ids in live PG crm_mailbox_backfill_jobs.checkpoint_json and resumes cleanly across ticks with zero duplicates', async () => {
      const orgId = makeOrgId('p14');
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool, repo);
      const backfillRepo = new CrmMailboxBackfillRepository(appPool);
      const ctx = {
        orgId,
        actorId: 'founder-w15b',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };

      const mb = await phase2.createMailbox(ctx, {
        provider: 'gmail',
        email_address: 'rep@w15b-backfill.example',
        connect_binding_ref: 'connect:google/w15b',
        privacy_tier: 'subject_and_metadata',
      });
      const started = await backfillRepo.startBackfillJob(ctx, {
        mailboxId: String(mb.id),
        windowDays: 90,
        anchorAt: '2027-01-01T00:00:00.000Z',
        maxMessages: 500,
      });

      const allIds = Array.from({ length: 100 }, (_, i) => `pg_gm_${String(i + 1).padStart(3, '0')}`);
      let fakeNowMs = 0;
      let batchCounter = 0;
      let listCalls = 0;
      const fetchImpl = async (url) => {
        const s = String(url);
        if (s.includes('/users/me/messages?')) {
          listCalls += 1;
          return new Response(
            JSON.stringify({ nextPageToken: null, messages: allIds.map((id) => ({ id })) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const m = /\/users\/me\/messages\/([^?]+)/.exec(s);
        if (m) {
          const msgId = decodeURIComponent(m[1]);
          batchCounter += 1;
          if (batchCounter === 5) {
            fakeNowMs += 500;
            batchCounter = 0;
          }
          return new Response(
            JSON.stringify({
              id: msgId,
              threadId: `thr_${msgId}`,
              internalDate: String(Date.parse('2026-11-20T10:00:00.000Z')),
              labelIds: ['INBOX'],
              payload: {
                headers: [
                  { name: 'From', value: 'prospect@buyer.example' },
                  { name: 'To', value: 'rep@w15b-backfill.example' },
                  { name: 'Subject', value: `PG Backfill ${msgId}` },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      };

      const workerDeps = {
        pool: appPool,
        phase2,
        resolveConnectToken: async () => 'tok_live_pg_gmail',
      };

      const tick1 = await runOrgMailboxBackfillTick(workerDeps, orgId, {
        mailboxId: String(mb.id),
        maxPagesPerTick: 5,
        maxMessagesPerTick: 250,
        maxTickDurationMs: 2_000,
        monotonicNowMs: () => fakeNowMs,
        fetchImpl,
      });
      assert.equal(tick1.elapsedMs, 2_000);
      assert.equal(tick1.budget_exceeded, true);
      assert.equal(tick1.messagesImported, 20);
      assert.equal(tick1.job.id, started.job.id);
      assert.equal(tick1.job.status, 'queued');
      assert.equal(tick1.job.checkpoint_json.pageToken, null);
      assert.equal(tick1.job.checkpoint_json.pending_message_ids.length, 80);

      let ticks = 1;
      let latestJob = tick1.job;
      while (latestJob.status !== 'completed' && ticks < 10) {
        ticks += 1;
        const tick = await runOrgMailboxBackfillTick(workerDeps, orgId, {
          mailboxId: String(mb.id),
          maxPagesPerTick: 5,
          maxMessagesPerTick: 250,
          maxTickDurationMs: 2_000,
          monotonicNowMs: () => fakeNowMs,
          fetchImpl,
        });
        latestJob = tick.job;
      }

      assert.equal(ticks, 5);
      assert.equal(latestJob.status, 'completed');
      assert.equal(latestJob.messages_imported, 100);
      assert.equal(latestJob.messages_deduped, 0);
      assert.equal(listCalls, 1);
      assert.deepEqual(latestJob.checkpoint_json.pending_message_ids, []);

      const persistedCount = Number(
        (
          await withOrgReadQuery(
            appPool,
            orgId,
            `SELECT count(*)::int AS cnt FROM public.crm_mailbox_sync_events WHERE mailbox_id = $1`,
            [mb.id],
          )
        ).rows[0].cnt,
      );
      assert.equal(persistedCount, 100);
    });

    it('P1-7: separates customer_cohort_nrr_pct from subscription_cohort_retention_pct across multi-sub expansion, replacement contracts, simultaneous churn+expansion, and multi-currency FX consolidation', async () => {
      const repo = new CrmRepository(appPool);
      const events = new FixtureEvents();

      const makeApi = (orgId) => {
        const { app } = createCrmApp({
          repo,
          events,
          portalSecret,
          auth: { standaloneToken: token, defaultOrgId: orgId },
        });
        return async (method, path, body) => {
          const res = await app.fetch(
            new Request(`http://local${path}`, {
              method,
              headers: authHeaders(orgId),
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          );
          const json = await res.json();
          return { status: res.status, json };
        };
      };

      // Scenario A: Existing $100/mo customer adds $50/mo second subscription -> 150% customer NRR vs 100% subscription retention
      {
        const orgId = makeOrgId('p17a');
        const api = makeApi(orgId);
        const comp = (await api('POST', '/v1/objects/company/records', { name: 'MultiSub Co', currency: 'USD' })).json.record;
        assert.equal(
          (
            await api('POST', '/v1/subscriptions', {
              company_id: comp.id,
              plan_name: 'Core Plan',
              currency: 'USD',
              billing_interval: 'monthly',
              current_arr_cents: 120_000,
              current_mrr_cents: 10_000,
              started_on: '2026-01-01',
              current_term_start: '2026-01-01',
              current_term_end: '2027-01-01',
            })
          ).status,
          201,
        );
        assert.equal(
          (
            await api('POST', '/v1/subscriptions', {
              company_id: comp.id,
              plan_name: 'Analytics Add-on',
              currency: 'USD',
              billing_interval: 'monthly',
              current_arr_cents: 60_000,
              current_mrr_cents: 5_000,
              started_on: '2026-02-01',
              current_term_start: '2026-02-01',
              current_term_end: '2027-02-01',
            })
          ).status,
          201,
        );

        const metrics = await getCanonicalSaasMetrics(
          appPool,
          { orgId, actorId: 'founder-w15b', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { startDate: '2026-01-01', endDate: '2026-03-31', cohortGrain: 'quarter' },
        );
        const usd = metrics.by_currency[0];
        assert.equal(usd.customer_cohort_nrr_pct, 150);
        assert.equal(usd.subscription_cohort_retention_pct, 100);
        assert.equal(usd.gross_retention_pct, 100);
        assert.equal(usd.new_business_mrr_cents, 5_000);
        assert.equal(usd.expansion_mrr_cents, 0);
        assert.equal(usd.contraction_mrr_cents, 0);
        assert.equal(usd.churn_mrr_cents, 0);
        assert.equal(usd.reactivation_mrr_cents, 0);
      }

      // Scenario B: Replacement contract ($100/mo churned, replaced by $150/mo new contract on same customer)
      {
        const orgId = makeOrgId('p17b');
        const api = makeApi(orgId);
        const comp = (await api('POST', '/v1/objects/company/records', { name: 'Replacement Co', currency: 'USD' })).json.record;
        const oldSub = (
          await api('POST', '/v1/subscriptions', {
            company_id: comp.id,
            plan_name: 'Legacy Plan',
            currency: 'USD',
            billing_interval: 'monthly',
            current_arr_cents: 120_000,
            current_mrr_cents: 10_000,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2027-01-01',
          })
        ).json.subscription;

        assert.equal(
          (
            await api('POST', `/v1/subscriptions/${oldSub.id}/revisions`, {
              event_type: 'churn',
              effective_from: '2026-02-01',
              currency: 'USD',
              new_arr_cents: 0,
              new_mrr_cents: 0,
            })
          ).status,
          201,
        );
        assert.equal(
          (
            await api('POST', '/v1/subscriptions', {
              company_id: comp.id,
              plan_name: 'Enterprise Replacement',
              currency: 'USD',
              billing_interval: 'annual',
              current_arr_cents: 180_000,
              current_mrr_cents: 15_000,
              started_on: '2026-02-01',
              current_term_start: '2026-02-01',
              current_term_end: '2027-02-01',
            })
          ).status,
          201,
        );

        const metrics = await getCanonicalSaasMetrics(
          appPool,
          { orgId, actorId: 'founder-w15b', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { startDate: '2026-01-01', endDate: '2026-03-31', cohortGrain: 'quarter' },
        );
        const usd = metrics.by_currency[0];
        assert.equal(usd.customer_cohort_nrr_pct, 150);
        assert.equal(usd.gross_retention_pct, 100);
        assert.equal(usd.subscription_cohort_retention_pct, 0);
        assert.equal(usd.churn_mrr_cents, 10_000);
        assert.equal(usd.new_business_mrr_cents, 15_000);
      }

      // Scenario C: Simultaneous churn + expansion + add-on + multi-currency FX consolidation
      {
        const orgId = makeOrgId('p17c');
        const api = makeApi(orgId);
        const compExpand = (await api('POST', '/v1/objects/company/records', { name: 'Expand Co', currency: 'USD' })).json.record;
        const compChurn = (await api('POST', '/v1/objects/company/records', { name: 'Churn Co', currency: 'USD' })).json.record;

        // FX rate: 1 EUR = 1.2 USD
        assert.equal(
          (
            await api('PUT', '/v1/fx-rates', {
              from_currency: 'EUR',
              to_currency: 'USD',
              rate_micros: 1_200_000,
            })
          ).status,
          200,
        );

        // Expand Co starts $100/mo USD, expands to $150/mo USD, AND buys €50/mo ($60/mo USD) EUR add-on -> total $210/mo USD!
        const subE = (
          await api('POST', '/v1/subscriptions', {
            company_id: compExpand.id,
            plan_name: 'US Core',
            currency: 'USD',
            billing_interval: 'monthly',
            current_arr_cents: 120_000,
            current_mrr_cents: 10_000,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2027-01-01',
          })
        ).json.subscription;
        assert.equal(
          (
            await api('POST', `/v1/subscriptions/${subE.id}/revisions`, {
              event_type: 'expansion',
              effective_from: '2026-02-01',
              currency: 'USD',
              new_arr_cents: 180_000,
              new_mrr_cents: 15_000,
            })
          ).status,
          201,
        );
        assert.equal(
          (
            await api('POST', '/v1/subscriptions', {
              company_id: compExpand.id,
              plan_name: 'EU Seat Pack',
              currency: 'EUR',
              billing_interval: 'monthly',
              current_arr_cents: 60_000,
              current_mrr_cents: 5_000,
              started_on: '2026-02-15',
              current_term_start: '2026-02-15',
              current_term_end: '2027-02-15',
            })
          ).status,
          201,
        );

        // Churn Co starts $100/mo USD and churns to $0
        const subC = (
          await api('POST', '/v1/subscriptions', {
            company_id: compChurn.id,
            plan_name: 'Starter',
            currency: 'USD',
            billing_interval: 'monthly',
            current_arr_cents: 120_000,
            current_mrr_cents: 10_000,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2027-01-01',
          })
        ).json.subscription;
        assert.equal(
          (
            await api('POST', `/v1/subscriptions/${subC.id}/revisions`, {
              event_type: 'churn',
              effective_from: '2026-02-10',
              currency: 'USD',
              new_arr_cents: 0,
              new_mrr_cents: 0,
            })
          ).status,
          201,
        );

        const metrics = await getCanonicalSaasMetrics(
          appPool,
          { orgId, actorId: 'founder-w15b', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { startDate: '2026-01-01', endDate: '2026-03-31', cohortGrain: 'quarter', targetCurrency: 'USD' },
        );
        const cons = metrics.consolidated;
        assert.ok(cons);
        // Starting cohort = $200/mo ($240k ARR).
        // Customer-cohort ending = $150/mo + $60/mo (EUR add-on) + $0 = $210/mo ($252k ARR) -> 105% Customer Cohort NRR!
        // Subscription-cohort ending = $150/mo + $0 = $150/mo ($180k ARR) -> 75% Subscription Retention!
        // Customer-cohort GRR = (min($210,$100) + min($0,$100)) / $200 = 50% GRR!
        assert.equal(cons.customer_cohort_nrr_pct, 105);
        assert.equal(cons.subscription_cohort_retention_pct, 75);
        assert.equal(cons.gross_retention_pct, 50);
        assert.equal(cons.expansion_mrr_cents, 5_000);
        assert.equal(cons.new_business_mrr_cents, 6_000);
        assert.equal(cons.churn_mrr_cents, 10_000);
      }
    });
  },
);
