import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmDomainError,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import {
  GoogleCalendarAdapter,
  MailTransportError,
} from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_r6_wave7b';
const TOKEN = 'r6_wave7b_live_pg_token_32_bytes_ok';

function resolveJsonPointer(root, ref) {
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    assert.ok(cur && typeof cur === 'object' && Object.hasOwn(cur, part), `dangling $ref: ${ref}`);
    cur = cur[part];
  }
  return cur;
}

function assertMatchesOpenApiRequired(spec, method, oaPath, statusCode, body) {
  const op = spec.paths?.[oaPath]?.[method.toLowerCase()];
  assert.ok(op, `missing OpenAPI operation ${method} ${oaPath}`);
  const rawResp = op.responses?.[String(statusCode)];
  assert.ok(rawResp, `missing OpenAPI response ${statusCode} for ${method} ${oaPath}`);
  const resp = rawResp.$ref ? resolveJsonPointer(spec, rawResp.$ref) : rawResp;
  const rawSchema = resp?.content?.['application/json']?.schema;
  assert.ok(rawSchema, `missing JSON schema for ${method} ${oaPath} ${statusCode}`);
  const schema = rawSchema.$ref ? resolveJsonPointer(spec, rawSchema.$ref) : rawSchema;
  assert.ok(Array.isArray(schema.required) && schema.required.length > 1, `${method} ${oaPath} must require >1 top-level keys, got ${JSON.stringify(schema.required)}`);
  for (const reqKey of schema.required) {
    assert.ok(
      body && typeof body === 'object' && Object.hasOwn(body, reqKey),
      `${method} ${oaPath} (${statusCode}) response missing OpenAPI required key '${reqKey}': ${JSON.stringify(Object.keys(body ?? {}))}`,
    );
  }
}

function createControlledMailTransport(provider, supportsProviderIdempotency) {
  let seq = 0;
  const sent = [];
  let nextError = null;
  let calls = 0;
  return {
    provider,
    supportsProviderIdempotency,
    sent,
    get calls() {
      return calls;
    },
    setNextError(err) {
      nextError = err;
    },
    async send(msg) {
      calls += 1;
      if (nextError) {
        const err = nextError;
        nextError = null;
        throw err;
      }
      sent.push(msg);
      return {
        provider,
        messageId: `${provider}_r6_${++seq}`,
        replyTo: msg.replyTo ?? null,
      };
    },
  };
}

describe(
  'Astra 6.3 Round 6 Wave 7B: P0-3 Quote Lifecycle, P0-4 Atomic Multi-Signer, P0-5 SES Uncertain Outbox, P0-7 Pending Meet, & 4.2 Strict OpenAPI (live PG18)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratch = `crm_r6w7b_${suffix}`;
    const appPassword = `crm_r6w7b_pw_${suffix}_2027!`;
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;
    let outboxRepo;
    let resendMail;
    let sesMail;
    let events;
    let app;
    let sesApp;
    let drainResend;
    let drainSes;
    let companyId;
    let personId;

    const callApp = async (targetApp, method, path, { body, unauth = false } = {}) => {
      const headers = {};
      if (!unauth) {
        headers.authorization = `Bearer ${TOKEN}`;
        headers['x-archway-org-id'] = ORG;
        headers['x-archway-actor-id'] = 'alice_admin';
        headers['x-archway-role'] = 'admin';
      }
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await targetApp.fetch(
        new Request(`http://local${path}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString());

      repo = new CrmRepository(appPool);
      phase2 = new CrmPhase2Repository(appPool);
      outboxRepo = new CrmBuyerEffectOutboxRepository(appPool);
      events = new FixtureEvents();
      resendMail = createControlledMailTransport('resend', true);
      sesMail = createControlledMailTransport('ses', false);

      const pendingGoogleCalendar = new GoogleCalendarAdapter({
        baseUrl: 'https://gcal.r6-live.test/calendar/v3',
        fetch: async (rawUrl, init) => {
          const u = String(rawUrl);
          if (u.includes('/freeBusy')) {
            return new Response(
              JSON.stringify({ calendars: { 'alice@archway.test': { busy: [] } } }),
              { status: 200 },
            );
          }
          if (init?.method === 'GET' && u.includes('privateExtendedProperty=')) {
            return new Response(JSON.stringify({ items: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: `gcal_pending_${Date.now()}`,
              htmlLink: 'https://calendar.google.com/calendar/event?eid=pending_live_99',
              conferenceData: {
                createRequest: {
                  requestId: 'req_pending_99',
                  conferenceSolutionKey: { type: 'hangoutsMeet' },
                  status: { statusCode: 'pending' },
                },
              },
            }),
            { status: 200 },
          );
        },
      });

      const createdResend = createCrmApp({
        repo,
        events,
        mail: resendMail,
        mailFrom: 'quotes@r6.example',
        replyToDomain: 'replies.r6.example',
        replySigningSecret: 'r6_reply_signing_secret_minimum_32_bytes_ok',
        portalSigningSecret: 'r6_portal_signing_secret_minimum_32_bytes_ok',
        portalsBaseUrl: 'https://portals.r6.example',
        publicApiBaseUrl: 'https://api.r6.example',
        calendarAdapters: { google_calendar: pendingGoogleCalendar },
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      });
      app = createdResend.app;
      drainResend = createdResend.drainBuyerEffectOutbox;

      const createdSes = createCrmApp({
        repo,
        events,
        mail: sesMail,
        mailFrom: 'quotes@r6.example',
        replyToDomain: 'replies.r6.example',
        replySigningSecret: 'r6_reply_signing_secret_minimum_32_bytes_ok',
        portalSigningSecret: 'r6_portal_signing_secret_minimum_32_bytes_ok',
        portalsBaseUrl: 'https://portals.r6.example',
        publicApiBaseUrl: 'https://api.r6.example',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      });
      sesApp = createdSes.app;
      drainSes = createdSes.drainBuyerEffectOutbox;

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      assert.equal((await callApp(app, 'PUT', '/v1/config', { body: { pack, dryRun: false } })).status, 200);

      const compRes = await callApp(app, 'POST', '/v1/objects/company/records', {
        body: { name: 'R6 Verification Corp', domain_norm: 'r6verify.example' },
      });
      assert.equal(compRes.status, 201);
      companyId = compRes.json.record.id;

      const personRes = await callApp(app, 'POST', '/v1/objects/person/records', {
        body: {
          first_name: 'Nora',
          last_name: 'Buyer',
          primary_email_norm: 'nora@r6verify.example',
          company_id: companyId,
        },
      });
      assert.equal(personRes.status, 201);
      personId = personRes.json.record.id;
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('P0-3: enforces sent-only acceptance (409 QUOTE_NOT_ISSUED on draft & pending_approval) and defaults createQuote sync_to_deal=false', async () => {
      const dealRes = await callApp(app, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'P0-3 Lifecycle Deal',
          stage_slug: 'proposal',
          amount_cents: 1_000_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      assert.equal(dealRes.status, 201);
      const dealId = dealRes.json.record.id;

      // 1. Draft quote created WITHOUT sync_to_deal must NOT mutate crm_deals.amount_cents / currency
      const draftQuoteRes = await callApp(app, 'POST', `/v1/deals/${dealId}/quotes`, {
        body: {
          title: 'Speculative EUR Revision',
          recipient_email: 'nora@r6verify.example',
          currency: 'EUR',
          line_items: [{ name: 'Speculative Addon', quantity: 1, unit_price_cents: 4_200_000 }],
        },
      });
      assert.equal(draftQuoteRes.status, 201);
      const draftQuoteId = draftQuoteRes.json.quote.id;
      assert.equal(draftQuoteRes.json.quote.status, 'draft');
      assert.equal(draftQuoteRes.json.quote.synced_to_deal, false);

      const dealAfterDraft = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1`,
        [dealId],
      );
      assert.equal(Number(dealAfterDraft.rows[0].amount_cents), 1_000_000);
      assert.equal(dealAfterDraft.rows[0].currency, 'USD');
      assert.equal(dealAfterDraft.rows[0].status, 'open');

      // Explicit sync_to_deal: true DOES sync deal amount & currency
      const syncedQuoteRes = await callApp(app, 'POST', `/v1/deals/${dealId}/quotes`, {
        body: {
          title: 'Explicit Sync Quote',
          recipient_email: 'nora@r6verify.example',
          currency: 'USD',
          sync_to_deal: true,
          line_items: [{ name: 'Core Suite', quantity: 1, unit_price_cents: 1_500_000 }],
        },
      });
      assert.equal(syncedQuoteRes.status, 201);
      assert.equal(syncedQuoteRes.json.quote.synced_to_deal, true);
      const dealAfterSync = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT amount_cents, currency FROM public.crm_deals WHERE id = $1`,
        [dealId],
      );
      assert.equal(Number(dealAfterSync.rows[0].amount_cents), 1_500_000);

      // 2. Signing/accepting a draft quote fails closed with 409 QUOTE_NOT_ISSUED
      const tokRes = await callApp(app, 'POST', '/v1/portals/tokens', {
        body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: draftQuoteId },
      });
      assert.equal(tokRes.status, 201);
      const rawTok = tokRes.json.token;

      const draftAccept = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora Buyer', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(draftAccept.status, 409, JSON.stringify(draftAccept.json));
      assert.equal(draftAccept.json.error.code, 'QUOTE_NOT_ISSUED');

      // 3. Signing/accepting a pending_approval quote ALSO fails closed with 409 QUOTE_NOT_ISSUED
      await withOrgWriteQuery(
        appPool,
        ORG,
        `UPDATE public.crm_quotes SET status = 'pending_approval' WHERE id = $1`,
        [draftQuoteId],
      );
      const pendingAccept = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora Buyer', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(pendingAccept.status, 409, JSON.stringify(pendingAccept.json));
      assert.equal(pendingAccept.json.error.code, 'QUOTE_NOT_ISSUED');

      // Deal must still be open and ZERO outbox rows exist
      const dealStillOpen = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status FROM public.crm_deals WHERE id = $1`,
        [dealId],
      );
      assert.equal(dealStillOpen.rows[0].status, 'open');
      assert.equal(await outboxRepo.getByKey(ORG, `quote_accept:${draftQuoteId}`), null);

      // 4. Once issued ('sent'), buyer acceptance succeeds and syncs quote total & currency onto the won deal
      await withOrgWriteQuery(
        appPool,
        ORG,
        `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`,
        [draftQuoteId],
      );
      const sentAccept = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora Buyer', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(sentAccept.status, 200, JSON.stringify(sentAccept.json));
      assert.equal(sentAccept.json.quote.status, 'accepted');
      assert.equal(sentAccept.json.dealTransitionedToWon, true);

      const wonDeal = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status, amount_cents, currency FROM public.crm_deals WHERE id = $1`,
        [dealId],
      );
      assert.equal(wonDeal.rows[0].status, 'won');
      assert.equal(Number(wonDeal.rows[0].amount_cents), 4_200_000);
      assert.equal(wonDeal.rows[0].currency, 'EUR');
    });

    it('P0-4: commits multi-signer final signature + acceptance in ONE atomic TX, rolls back both on failure, and converges legacy fully-signed quotes', async () => {
      const dealRes = await callApp(app, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'P0-4 Atomic Multi-Signer Deal',
          stage_slug: 'proposal',
          amount_cents: 2_500_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      const dealId = dealRes.json.record.id;
      const qRes = await callApp(app, 'POST', `/v1/deals/${dealId}/quotes`, {
        body: {
          title: 'Multi-Signer Enterprise Quote',
          recipient_email: 'cfo@r6verify.example',
          currency: 'USD',
          line_items: [{ name: 'Enterprise Plan', quantity: 1, unit_price_cents: 2_500_000 }],
        },
      });
      const quoteId = qRes.json.quote.id;

      const setSigners = await callApp(app, 'PUT', `/v1/quotes/${quoteId}/signers`, {
        body: {
          signers: [
            { signer_role: 'legal', signer_name: 'Devon Legal', signer_email: 'legal@r6verify.example', signing_order: 1 },
            { signer_role: 'finance', signer_name: 'Nora CFO', signer_email: 'cfo@r6verify.example', signing_order: 2 },
          ],
        },
      });
      assert.equal(setSigners.status, 200);

      const tokRes = await callApp(app, 'POST', '/v1/portals/tokens', {
        body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteId },
      });
      const rawTok = tokRes.json.token;

      // Multi-signer draft quote is rejected with 409 QUOTE_NOT_ISSUED and leaves signers untouched
      const draftMultiReject = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Devon Legal', signer_email: 'legal@r6verify.example' },
      });
      assert.equal(draftMultiReject.status, 409);
      assert.equal(draftMultiReject.json.error.code, 'QUOTE_NOT_ISSUED');

      // Issue quote to 'sent'
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteId]);

      // Signer 1 signs -> allSigned=false, quote stays 'sent', deal stays 'open'
      const firstSign = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Devon Legal', signer_email: 'legal@r6verify.example' },
      });
      assert.equal(firstSign.status, 200, JSON.stringify(firstSign.json));
      assert.equal(firstSign.json.allSigned, false);
      assert.equal(firstSign.json.quote.status, 'sent');
      assert.equal(firstSign.json.nextPendingSigner.signer_role, 'finance');

      // Inject failure INSIDE the atomic TX after final signer & acceptance writes, BEFORE commit!
      const portalRow = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT token_sha256 FROM public.crm_portal_tokens WHERE target_record_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [quoteId],
      );
      const tokenSha = portalRow.rows[0].token_sha256;

      await assert.rejects(
        () =>
          phase2.acceptPublicQuote(
            ORG,
            tokenSha,
            { signer_name: 'Nora CFO', signer_email: 'cfo@r6verify.example', po_number: 'PO-ROLLBACK' },
            {
              onBeforeCommitTx: async () => {
                throw new Error('INJECTED_CRASH_BEFORE_COMMIT');
              },
            },
          ),
        /INJECTED_CRASH_BEFORE_COMMIT/,
      );

      // Verify PostgreSQL rolled back BOTH Signer 2 AND quote acceptance / deal / outbox atomically!
      const signersAfterCrash = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT signer_email, status, po_number FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order`,
        [quoteId],
      );
      assert.equal(signersAfterCrash.rows[0].status, 'signed');
      assert.equal(signersAfterCrash.rows[1].status, 'pending', 'Final signer MUST roll back atomically with quote acceptance');
      assert.equal(signersAfterCrash.rows[1].po_number, null);

      const quoteAfterCrash = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status FROM public.crm_quotes WHERE id = $1`,
        [quoteId],
      );
      assert.equal(quoteAfterCrash.rows[0].status, 'sent');
      assert.equal(await outboxRepo.getByKey(ORG, `quote_accept:${quoteId}`), null);

      // Normal retry of Signer 2 now commits BOTH final signature AND acceptance in 1 TX
      const finalSign = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora CFO', signer_email: 'cfo@r6verify.example', po_number: 'PO-ATOMIC-1' },
      });
      assert.equal(finalSign.status, 200, JSON.stringify(finalSign.json));
      assert.equal(finalSign.json.allSigned, true);
      assert.equal(finalSign.json.already_accepted, false);
      assert.equal(finalSign.json.quote.status, 'accepted');
      assert.equal(finalSign.json.dealTransitionedToWon, true);

      // Repeat confirmation of final signer returns idempotent accepted outcome cleanly
      const repeatFinal = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(rawTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora CFO', signer_email: 'cfo@r6verify.example', po_number: 'PO-ATOMIC-1' },
      });
      assert.equal(repeatFinal.status, 200);
      assert.equal(repeatFinal.json.allSigned, true);
      assert.equal(repeatFinal.json.already_accepted, true);

      // Legacy stranded state convergence: all signers signed in DB while quote.status is still 'sent'
      const legacyDeal = (
        await callApp(app, 'POST', '/v1/objects/deal/records', {
          body: { title: 'Legacy Stranded Deal', stage_slug: 'proposal', amount_cents: 800_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const legacyQuote = (
        await callApp(app, 'POST', `/v1/deals/${legacyDeal.id}/quotes`, {
          body: { title: 'Legacy Stranded Quote', currency: 'USD', line_items: [{ name: 'Seat', quantity: 1, unit_price_cents: 800_000 }] },
        })
      ).json.quote;
      await callApp(app, 'PUT', `/v1/quotes/${legacyQuote.id}/signers`, {
        body: {
          signers: [
            { signer_role: 'legal', signer_name: 'L', signer_email: 'l@r6verify.example', signing_order: 1 },
            { signer_role: 'finance', signer_name: 'F', signer_email: 'f@r6verify.example', signing_order: 2 },
          ],
        },
      });
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [legacyQuote.id]);
      // Simulate pre-P0-4 crash: both signers committed as 'signed' while quote remained 'sent'
      await withOrgWriteQuery(
        appPool,
        ORG,
        `UPDATE public.crm_quote_signers SET status = 'signed', signed_at = now() WHERE quote_id = $1`,
        [legacyQuote.id],
      );
      const legacyTok = (
        await callApp(app, 'POST', '/v1/portals/tokens', {
          body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: legacyQuote.id },
        })
      ).json.token;

      // Repeat final-signer submit converges cleanly instead of wedging on SIGNER_ALREADY_RECORDED!
      const converged = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(legacyTok)}/accept`, {
        unauth: true,
        body: { signer_name: 'F', signer_email: 'f@r6verify.example' },
      });
      assert.equal(converged.status, 200, JSON.stringify(converged.json));
      assert.equal(converged.json.allSigned, true);
      assert.equal(converged.json.quote.status, 'accepted');
      assert.equal(converged.json.dealTransitionedToWon, true);

      // Direct reconcileFullySignedQuote also works cleanly on a separate stranded quote & is idempotent
      const recDeal = (
        await callApp(app, 'POST', '/v1/objects/deal/records', {
          body: { title: 'Reconcile Direct Deal', stage_slug: 'proposal', amount_cents: 500_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const recQuote = (
        await callApp(app, 'POST', `/v1/deals/${recDeal.id}/quotes`, {
          body: { title: 'Reconcile Direct Quote', currency: 'USD', line_items: [{ name: 'Seat', quantity: 1, unit_price_cents: 500_000 }] },
        })
      ).json.quote;
      await callApp(app, 'PUT', `/v1/quotes/${recQuote.id}/signers`, {
        body: { signers: [{ signer_role: 'executive', signer_name: 'CEO', signer_email: 'ceo@r6verify.example', signing_order: 1 }] },
      });
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [recQuote.id]);
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quote_signers SET status = 'signed', signed_at = now() WHERE quote_id = $1`, [recQuote.id]);

      const repaired1 = await phase2.reconcileFullySignedQuote(ORG, recQuote.id);
      assert.equal(repaired1.reconciled, true);
      assert.equal(repaired1.quote.status, 'accepted');
      const repaired2 = await phase2.reconcileFullySignedQuote(ORG, recQuote.id);
      assert.equal(repaired2.reconciled, false);
      assert.equal(repaired2.alreadyAccepted, true);
      const drainedRepaired = await drainResend(ORG, { forceDue: true });
      assert.equal(drainedRepaired.completed, 1, 'Reconciled legacy quote outbox effect must drain cleanly');
    });

    it('P0-5: auto-retries Resend on lost response, immediately dead-letters SES as DELIVERY_UNCERTAIN with 0 duplicate sends, and reconciles via Ops Health Confirm sent & Retry now', async () => {
      // Part A: Resend (supportsProviderIdempotency=true) auto-retries lost response cleanly
      const dealA = (
        await callApp(app, 'POST', '/v1/objects/deal/records', {
          body: { title: 'Resend Retry Deal', stage_slug: 'proposal', amount_cents: 300_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const quoteA = (
        await callApp(app, 'POST', `/v1/deals/${dealA.id}/quotes`, {
          body: { title: 'Resend Quote', currency: 'USD', line_items: [{ name: 'Item', quantity: 1, unit_price_cents: 300_000 }] },
        })
      ).json.quote;
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteA.id]);
      const tokA = (
        await callApp(app, 'POST', '/v1/portals/tokens', {
          body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteA.id },
        })
      ).json.token;

      const resendCallsBefore = resendMail.calls;
      resendMail.setNextError(new Error('socket hang up after Resend accepted'));
      const resA = await callApp(app, 'POST', `/v1/public/quotes/${encodeURIComponent(tokA)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(resA.status, 200);
      assert.equal(resA.json.delivery_pending, true);
      const outboxA = await outboxRepo.getByKey(ORG, `quote_accept:${quoteA.id}`);
      assert.equal(outboxA.status, 'retrying', 'Resend supports provider idempotency so automatic retry is safe');
      const drainedA = await drainResend(ORG, { forceDue: true });
      assert.equal(drainedA.completed, 1);
      assert.equal(resendMail.calls - resendCallsBefore, 2);

      // Part B: SES (supportsProviderIdempotency=false) definite 400 pre-send failure still retries normally
      const dealSes400 = (
        await callApp(sesApp, 'POST', '/v1/objects/deal/records', {
          body: { title: 'SES 400 Pre-Send Deal', stage_slug: 'proposal', amount_cents: 350_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const quoteSes400 = (
        await callApp(sesApp, 'POST', `/v1/deals/${dealSes400.id}/quotes`, {
          body: { title: 'SES 400 Quote', currency: 'USD', line_items: [{ name: 'Item', quantity: 1, unit_price_cents: 350_000 }] },
        })
      ).json.quote;
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteSes400.id]);
      const tokSes400 = (
        await callApp(sesApp, 'POST', '/v1/portals/tokens', {
          body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteSes400.id },
        })
      ).json.token;

      sesMail.setNextError(new MailTransportError('ses', 400, true, 'Amazon SES API error 400: MessageRejected'));
      const resSes400 = await callApp(sesApp, 'POST', `/v1/public/quotes/${encodeURIComponent(tokSes400)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(resSes400.status, 200);
      const outboxSes400 = await outboxRepo.getByKey(ORG, `quote_accept:${quoteSes400.id}`);
      assert.equal(outboxSes400.status, 'retrying', 'Definite 400 pre-send failure is safe to retry');
      await drainSes(ORG, { forceDue: true });
      assert.equal((await outboxRepo.getByKey(ORG, `quote_accept:${quoteSes400.id}`)).status, 'completed');

      // Part C: SES ambiguous lost response -> IMMEDIATE dead_letter (DELIVERY_UNCERTAIN), ZERO duplicate sends!
      const dealB = (
        await callApp(sesApp, 'POST', '/v1/objects/deal/records', {
          body: { title: 'SES Uncertain Deal', stage_slug: 'proposal', amount_cents: 450_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const quoteB = (
        await callApp(sesApp, 'POST', `/v1/deals/${dealB.id}/quotes`, {
          body: { title: 'SES Uncertain Quote', currency: 'USD', line_items: [{ name: 'Item', quantity: 1, unit_price_cents: 450_000 }] },
        })
      ).json.quote;
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteB.id]);
      const tokB = (
        await callApp(sesApp, 'POST', '/v1/portals/tokens', {
          body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteB.id },
        })
      ).json.token;

      const sesCallsBefore = sesMail.calls;
      sesMail.setNextError(new Error('ETIMEDOUT: response dropped after SES accepted'));
      const resB = await callApp(sesApp, 'POST', `/v1/public/quotes/${encodeURIComponent(tokB)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora', signer_email: 'nora@r6verify.example' },
      });
      assert.equal(resB.status, 200);
      assert.equal(resB.json.delivery_pending, true);
      assert.equal(sesMail.calls - sesCallsBefore, 1);

      const effectKeyB = `quote_accept:${quoteB.id}`;
      const outboxB = await outboxRepo.getByKey(ORG, effectKeyB);
      assert.equal(outboxB.status, 'dead_letter', 'SES uncertain delivery MUST immediately transition to dead_letter');
      assert.equal(outboxB.attempts, 1);
      assert.match(String(outboxB.last_error), /^DELIVERY_UNCERTAIN:/);
      assert.equal(outboxB.payload_json.delivery_uncertain, true);

      // Automatic background drains MUST NOT re-send!
      const drainNoop = await drainSes(ORG, { forceDue: true });
      assert.equal(drainNoop.claimed, 0);
      assert.equal(sesMail.calls - sesCallsBefore, 1, 'Zero duplicate SES sends allowed on automatic drain');

      // Ops Delivery Health surfaces delivery_uncertain=true clearly
      const healthRes = await callApp(sesApp, 'GET', '/v1/ops/delivery-health');
      assert.equal(healthRes.status, 200);
      const surfaced = healthRes.json.buyer_effects.find((item) => item.effect_key === effectKeyB);
      assert.ok(surfaced, 'Expected uncertain SES effect in /v1/ops/delivery-health');
      assert.equal(surfaced.delivery_uncertain, true);
      assert.equal(surfaced.delivery_uncertain_provider, 'ses');
      assert.equal(surfaced.status, 'dead_letter');

      // Operator verifies in SES logs that email WAS sent -> clicks Confirm sent -> completes WITHOUT re-sending!
      const confirmRes = await callApp(
        sesApp,
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(effectKeyB)}/confirm-sent`,
        { body: { provider_message_id: 'ses-0100018a-verified', note: 'Verified in CloudWatch SES logs' } },
      );
      assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.json));
      assert.equal(confirmRes.json.item.status, 'completed');
      assert.equal(confirmRes.json.item.step_receipts_json.mail_sent.provider, 'manual_confirmed');
      assert.equal(confirmRes.json.item.step_receipts_json.mail_sent.message_id, 'ses-0100018a-verified');
      assert.equal(sesMail.calls - sesCallsBefore, 1, 'Confirm sent must NEVER re-send email via SES');

      // Part D: Separate uncertain SES effect where operator verifies NOT sent in SES logs and triggers Retry now
      const dealC = (
        await callApp(sesApp, 'POST', '/v1/objects/deal/records', {
          body: { title: 'SES Uncertain Retry Deal', stage_slug: 'proposal', amount_cents: 480_000, currency: 'USD', company_id: companyId },
        })
      ).json.record;
      const quoteC = (
        await callApp(sesApp, 'POST', `/v1/deals/${dealC.id}/quotes`, {
          body: { title: 'SES Uncertain Retry Quote', currency: 'USD', line_items: [{ name: 'Item', quantity: 1, unit_price_cents: 480_000 }] },
        })
      ).json.quote;
      await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteC.id]);
      const tokC = (
        await callApp(sesApp, 'POST', '/v1/portals/tokens', {
          body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteC.id },
        })
      ).json.token;

      const sesCallsBeforeC = sesMail.calls;
      sesMail.setNextError(new MailTransportError('ses', 503, false, 'Amazon SES API error 503: ServiceUnavailable'));
      await callApp(sesApp, 'POST', `/v1/public/quotes/${encodeURIComponent(tokC)}/accept`, {
        unauth: true,
        body: { signer_name: 'Nora', signer_email: 'nora@r6verify.example' },
      });
      const effectKeyC = `quote_accept:${quoteC.id}`;
      assert.equal((await outboxRepo.getByKey(ORG, effectKeyC)).status, 'dead_letter');
      assert.equal(sesMail.calls - sesCallsBeforeC, 1);

      const retryResC = await callApp(
        sesApp,
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(effectKeyC)}/retry`,
        { body: {} },
      );
      assert.equal(retryResC.status, 200, JSON.stringify(retryResC.json));
      assert.equal(retryResC.json.item.status, 'completed');
      assert.equal(retryResC.json.item.payload_json.delivery_uncertain, undefined);
      assert.equal(sesMail.calls - sesCallsBeforeC, 2, 'Manual operator Retry now sends once after verification');

      // Part E: Crash window after durable pre-send mail_attempt_started marker -> next worker claim NEVER re-sends SES!
      const crashKey = `quote_accept:01944444-6666-7777-8888-${suffix}0001`;
      await withOrgWriteQuery(
        appPool,
        ORG,
        `INSERT INTO public.crm_buyer_effect_outbox
          (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
         VALUES ($1, $2, 'quote_accepted', $3::jsonb, $4::jsonb, 'retrying', 0, NULL, now() - interval '1 minute')`,
        [
          ORG,
          crashKey,
          JSON.stringify({
            quote: { id: '01944444-6666-7777-8888-000000000001', version_num: 1, title: 'Crash Quote', total_cents: 100000, currency: 'USD', signed_at: new Date().toISOString() },
            dealId: dealC.id,
            deal: null,
            company: null,
            line_items: [],
            signers: [],
            signer: { signer_name: 'Nora', signer_email: 'nora@r6verify.example' },
            dealTransitionedToWon: false,
            wonStageSlug: null,
          }),
          JSON.stringify({
            mail_attempt_started: { completed_at: new Date().toISOString(), started_at: new Date().toISOString(), provider: 'ses' },
          }),
        ],
      );
      const sesCallsBeforeCrash = sesMail.calls;
      const crashDrain = await drainSes(ORG, { forceDue: true });
      assert.equal(crashDrain.deadLettered, 1);
      assert.equal(sesMail.calls, sesCallsBeforeCrash, 'Unfinished non-idempotent attempt must NEVER blind-resend after worker crash/lease loss');
      const crashedRow = await outboxRepo.getByKey(ORG, crashKey);
      assert.equal(crashedRow.status, 'dead_letter');
      assert.equal(crashedRow.payload_json.delivery_uncertain, true);
      assert.match(String(crashedRow.last_error), /^DELIVERY_UNCERTAIN:/);
    });

    it('P0-7: booking with Google pending conference never prints htmlLink as Join link in confirmation email', async () => {
      // Seed active Google calendar connection with env-backed OAuth token for alice_admin
      const envKey = `CRM_R6_GCAL_TOK_${suffix.toUpperCase()}`;
      process.env[envKey] = 'ya29.r6_pending_meet_token';
      try {
        const calRes = await callApp(app, 'PUT', '/v1/calendars', {
          body: {
            provider: 'google_calendar',
            calendar_email: 'alice@archway.test',
            connect_binding_ref: `env:${envKey}`,
            timezone: 'UTC',
            working_hours: {
              mon: { start: '00:00', end: '23:59' },
              tue: { start: '00:00', end: '23:59' },
              wed: { start: '00:00', end: '23:59' },
              thu: { start: '00:00', end: '23:59' },
              fri: { start: '00:00', end: '23:59' },
              sat: { start: '00:00', end: '23:59' },
              sun: { start: '00:00', end: '23:59' },
            },
          },
        });
        assert.equal(calRes.status, 200, JSON.stringify(calRes.json));

        const bookTokRes = await callApp(app, 'POST', '/v1/portals/tokens', {
          body: {
            kind: 'booking_link',
            slug: 'r6_pending_meet_call',
            config: { host_owner_id: 'alice_admin', duration_minutes: 30 },
          },
        });
        assert.equal(bookTokRes.status, 201);
        const bookTok = bookTokRes.json.token;

        const slotsRes = await callApp(app, 'GET', `/v1/public/bookings/${encodeURIComponent(bookTok)}/slots`, {
          unauth: true,
        });
        assert.equal(slotsRes.status, 200);
        assert.ok(slotsRes.json.slots.length > 0);
        const slotStart = slotsRes.json.slots[0].start_at;

        const mailBefore = resendMail.sent.length;
        const bookRes = await callApp(app, 'POST', `/v1/public/bookings/${encodeURIComponent(bookTok)}`, {
          unauth: true,
          body: {
            guest_name: 'Nora Buyer',
            guest_email: 'nora@r6verify.example',
            company_name: 'R6 Verification Corp',
            slot_start_at: slotStart,
            duration_minutes: 30,
            timezone: 'UTC',
          },
        });
        assert.equal(bookRes.status, 201, JSON.stringify(bookRes.json));
        assert.equal(bookRes.json.calendar_event.meetingJoinUrl, null);
        assert.equal(bookRes.json.calendar_event.meetingLink, null);
        assert.equal(bookRes.json.calendar_event.conferenceStatus, 'pending');
        assert.equal(
          bookRes.json.calendar_event.calendarEventUrl,
          'https://calendar.google.com/calendar/event?eid=pending_live_99',
        );

        assert.equal(resendMail.sent.length, mailBefore + 1);
        const bookingEmail = resendMail.sent.at(-1);
        assert.doesNotMatch(bookingEmail.text, /Join link:/i, 'Must NEVER label Google htmlLink as Join link');
        assert.match(bookingEmail.text, /Calendar event: https:\/\/calendar\.google\.com\/calendar\/event\?eid=pending_live_99/);
        assert.match(bookingEmail.text, /still being provisioned/i);
        assert.doesNotMatch(String(bookingEmail.html ?? ''), />Join link</i);
        assert.match(String(bookingEmail.html ?? ''), />Calendar event</i);

        // Legacy persisted calendar_created receipt with meetingLink === htmlLink must NOT render Join link on retry
        const legacyBookKey = `booking_create:legacy_${suffix}`;
        const legacyHtmlLink = 'https://calendar.google.com/calendar/event?eid=legacy_eq_html';
        await withOrgWriteQuery(
          appPool,
          ORG,
          `INSERT INTO public.crm_buyer_effect_outbox
            (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
           VALUES ($1, $2, 'booking_created', $3::jsonb, $4::jsonb, 'retrying', 1, NULL, now() - interval '1 minute')`,
          [
            ORG,
            legacyBookKey,
            JSON.stringify({
              booking_id: `legacy_${suffix}`,
              host_owner_id: 'alice_admin',
              person_id: null,
              company_id: null,
              guest_name: 'Legacy Guest',
              guest_email: 'legacy@r6verify.example',
              company_name: 'Legacy Co',
              slot_start_at: slotStart,
              slot_end_at: new Date(Date.parse(slotStart) + 30 * 60_000).toISOString(),
              duration_minutes: 30,
              timezone: 'UTC',
              notes: null,
            }),
            JSON.stringify({
              calendar_created: {
                completed_at: new Date().toISOString(),
                skipped: false,
                calendar_event: {
                  provider: 'google_calendar',
                  externalEventId: 'legacy_evt_1',
                  htmlLink: legacyHtmlLink,
                  meetingLink: legacyHtmlLink,
                },
              },
            }),
          ],
        );
        const mailBeforeLegacy = resendMail.sent.length;
        const legacyDrain = await drainResend(ORG, { forceDue: true });
        assert.equal(legacyDrain.completed, 1);
        assert.equal(resendMail.sent.length, mailBeforeLegacy + 1);
        const legacyEmail = resendMail.sent.at(-1);
        assert.doesNotMatch(legacyEmail.text, /Join link:/i, 'Legacy receipt with meetingLink===htmlLink must not print Join link');
        assert.match(legacyEmail.text, /Calendar event: https:\/\/calendar\.google\.com\/calendar\/event\?eid=legacy_eq_html/);
      } finally {
        delete process.env[envKey];
      }
    });

    it('4.2: OpenAPI reports 103 forced-RLS tables, declares MigrationResult.stage_distribution, and enforces strict top-30 required response schemas against live PG18', async () => {
      const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
      assert.match(spec.info.summary, /103 tables across 38 migrations/);
      assert.doesNotMatch(spec.info.summary, /98 tables/);

      // MigrationResult.stage_distribution & BulkCsv string warnings schemas
      assert.ok(spec.components.schemas.MigrationStageDistributionEntry);
      assert.equal(
        spec.components.schemas.MigrationResult.properties.stage_distribution.items.$ref,
        '#/components/schemas/MigrationStageDistributionEntry',
      );
      assert.equal(spec.components.schemas.BulkCsvDryRunResponse.properties.warnings.items.type, 'string');
      assert.equal(spec.components.schemas.BulkCsvCommitResponse.properties.warnings.items.type, 'string');

      // Count /v1 operations whose primary JSON success schema requires >1 top-level keys (beyond just 'ok')
      let strictTopLevelOps = 0;
      for (const [oaPath, pathItem] of Object.entries(spec.paths)) {
        if (!oaPath.startsWith('/v1/')) continue;
        for (const [method, op] of Object.entries(pathItem)) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
          const successStatus = ['200', '201', '202'].find((code) => op.responses?.[code]);
          if (!successStatus) continue;
          const rawResp = op.responses[successStatus];
          const resp = rawResp.$ref ? resolveJsonPointer(spec, rawResp.$ref) : rawResp;
          const rawSchema = resp?.content?.['application/json']?.schema;
          if (!rawSchema) continue;
          const schema = rawSchema.$ref ? resolveJsonPointer(spec, rawSchema.$ref) : rawSchema;
          if (Array.isArray(schema.required) && schema.required.length > 1) {
            strictTopLevelOps += 1;
          }
        }
      }
      assert.ok(strictTopLevelOps >= 40, `Expected >= 40 strict /v1 response schemas, got ${strictTopLevelOps}`);

      // Validate live PG18 responses across key top-30 workflows
      const migRes = await callApp(app, 'POST', '/v1/import/migrate', {
        body: {
          source: 'hubspot',
          dry_run: true,
          deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency\nhs-1,Mig Deal,Proposal,10000,USD\n',
        },
      });
      assert.equal(migRes.status, 200, JSON.stringify(migRes.json));
      assertMatchesOpenApiRequired(spec, 'POST', '/v1/import/migrate', 200, migRes.json);
      assert.ok(Array.isArray(migRes.json.stage_distribution) && migRes.json.stage_distribution.length >= 1);

      const checks = [
        ['GET', '/v1/auth/standalone/status', '/v1/auth/standalone/status', 200, undefined, true],
        ['GET', '/v1/metadata', '/v1/metadata', 200],
        ['GET', '/v1/pipelines', '/v1/pipelines', 200],
        ['GET', '/v1/pipelines/board', '/v1/pipelines/board', 200],
        ['POST', '/v1/objects/{slug}/query', '/v1/objects/company/query', 200, { limit: 10 }],
        ['GET', '/v1/objects/{slug}/records/{id}', `/v1/objects/company/records/${companyId}`, 200],
        ['GET', '/v1/objects/{slug}/records/{id}/360', `/v1/objects/company/records/${companyId}/360`, 200],
        ['GET', '/v1/objects/{slug}/records/{id}/history', `/v1/objects/company/records/${companyId}/history`, 200],
        ['GET', '/v1/forecast', '/v1/forecast', 200],
        ['GET', '/v1/analytics/revenue', '/v1/analytics/revenue', 200],
        ['GET', '/v1/inbox/threads', '/v1/inbox/threads', 200],
        ['GET', '/v1/inbox/bootstrap', '/v1/inbox/bootstrap', 200],
        ['GET', '/v1/mailboxes', '/v1/mailboxes', 200],
        ['GET', '/v1/agent-proposals', '/v1/agent-proposals', 200],
        ['POST', '/v1/search/hybrid', '/v1/search/hybrid', 200, { query: 'R6 Verification' }],
        ['GET', '/v1/ops/delivery-health', '/v1/ops/delivery-health', 200],
      ];

      for (const [method, oaPath, livePath, expectedStatus, body, unauth] of checks) {
        const res = await callApp(app, method, livePath, { body, unauth });
        assert.equal(res.status, expectedStatus, `${method} ${livePath} returned ${res.status}: ${res.text}`);
        assertMatchesOpenApiRequired(spec, method, oaPath, expectedStatus, res.json);
      }
    });
  },
);
