import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { buildSignedRecordReplyTo, SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 8 Live Postgres 18 FORCE RLS E2E: Reply-To, Views, Merge, Inbox, Templates, Deal Blobs & 45-Tool MCP', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave8_alpha';
  const ORG_B = 'org_wave8_beta';
  const TOKEN = 'wave8_live_token';
  const REPLY_SECRET = 'wave8_reply_signing_secret_32_bytes_ok';
  const PORTAL_SECRET = 'wave8_portal_signing_secret_32_bytes_ok';

  const authHeaders = (orgId = ORG_A) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave8_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave8_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const res = await app.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack, dryRun: false }),
        }),
      );
      assert.equal(res.status, 200);
    }
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('enforces FORCE RLS across signed reply+ ingestion, views, fuzzy dedupe + merge, templates, inbox, binary blobs, buyer portal downloads, and 45-tool MCP', async () => {
    // 1. Seed Org A companies (including fuzzy duplicate), person, deal, and quote
    const compA1 = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'Northstar Roasters',
            domain_norm: 'northstarroasters.com',
            industry: 'Food & Beverage',
            arr_cents: 4_800_000,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(compA1.ok, true);

    const compA2 = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'Northstar Roasters LLC',
            industry: 'Specialty Coffee',
            arr_cents: 4_800_000,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(compA2.ok, true);

    const personA = await app
      .fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            first_name: 'Maya',
            last_name: 'Chen',
            primary_email_norm: 'maya@northstarroasters.com',
            title: 'VP of Wholesale Buying',
            company_id: compA1.record.id,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(personA.ok, true);

    const dealA = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Northstar Q1 Regional Wholesale Rollout',
            pipeline_slug: 'wholesale',
            stage_slug: 'proposal',
            amount_cents: 4_800_000,
            currency: 'USD',
            company_id: compA1.record.id,
            primary_person_id: personA.record.id,
            close_date: '2026-12-30',
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(dealA.ok, true);

    const quoteA = await app
      .fetch(
        new Request(`http://local/v1/deals/${dealA.record.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Northstar Q1 Net-30 Order Form',
            currency: 'USD',
            line_items: [
              {
                name: 'Single-Origin Wholesale Pallet',
                sku: 'SKU-ROAST-48',
                quantity: 20,
                unit_price_cents: 240_000,
                discount_bps: 0,
              },
            ],
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(quoteA.ok, true);

    // 2. v1.2.1 Signed reply+ webhook: reject forged signature, accept valid HMAC, log activity
    const forgedReplyRes = await app.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reply_address: 'reply+org_wave8_alpha.d.aaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbb@inbound.crm.archwayai.com',
          external_message_id: 'msg-forged-1@example.com',
          from_email: 'maya@northstarroasters.com',
          to_emails: ['quotes@archwayai.com'],
          subject: 'Re: Quote',
          body_text: 'Forged message',
        }),
      }),
    );
    assert.equal(forgedReplyRes.status, 401);

    const signedReplyTo = buildSignedRecordReplyTo(
      ORG_A,
      'deal',
      dealA.record.id,
      'inbound.crm.archwayai.com',
      REPLY_SECRET,
    );
    const validReplyRes = await app.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reply_address: signedReplyTo,
          external_message_id: 'msg-valid-1@northstarroasters.com',
          from_email: 'maya@northstarroasters.com',
          to_emails: ['quotes@archwayai.com'],
          subject: 'Re: Northstar Q1 Net-30 Order Form',
          body_text: 'Looks great, ready to sign with PO #PO-2026-991 once MSA is attached.',
        }),
      }),
    );
    assert.equal(validReplyRes.status, 200);
    const validReplyJson = await validReplyRes.json();
    assert.equal(validReplyJson.ok, true);
    assert.equal(validReplyJson.record_id, dealA.record.id);

    // 3. v1.3.0 Saved Views CRUD + cross-tenant isolation
    const saveViewRes = await app.fetch(
      new Request('http://local/v1/views', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'enterprise_roasters',
          name: 'Enterprise Roasters',
          object_slug: 'company',
          view_type: 'table',
          sort: {
            field: 'arr_cents',
            direction: 'desc',
            columns: ['name', 'domain_norm', 'industry', 'arr_cents'],
          },
        }),
      }),
    );
    assert.equal(saveViewRes.status, 201);

    const viewsA = await app
      .fetch(new Request('http://local/v1/views?object_slug=company', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(viewsA.views.some((v) => v.slug === 'enterprise_roasters'));

    const viewsB = await app
      .fetch(new Request('http://local/v1/views?object_slug=company', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(viewsB.views.some((v) => v.slug === 'enterprise_roasters'), false);

    // 4. v1.3.0 Duplicate Hygiene scanner + atomic winning_fields merge
    const dupRes = await app
      .fetch(new Request('http://local/v1/objects/company/duplicates?min_score_bps=5000', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(dupRes.ok, true);
    assert.ok(dupRes.candidates.length >= 1, 'expected fuzzy duplicate candidate for Northstar Roasters');

    const mergeRes = await app.fetch(
      new Request('http://local/v1/objects/company/merge', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          winner_id: compA1.record.id,
          loser_id: compA2.record.id,
          reason: 'Duplicate roaster account',
          winning_fields: { industry: 'Specialty Wholesale' },
        }),
      }),
    );
    assert.equal(mergeRes.status, 200);
    const mergedWinner = await app
      .fetch(new Request(`http://local/v1/objects/company/records/${compA1.record.id}`, { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(mergedWinner.record.industry, 'Specialty Wholesale');

    // 5. v1.4.0 Email Templates (0009_email_templates.sql) + Unified Inbox + FORCE RLS isolation
    const tplRes = await app.fetch(
      new Request('http://local/v1/email-templates', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'msa_ready',
          name: 'MSA Ready for Signature',
          category: 'quote_send',
          subject_template: 'MSA + Order Form for {{deal_title}}',
          body_template: 'Hi {{contact_name}}, we attached the MSA for {{company_name}}.',
        }),
      }),
    );
    assert.equal(tplRes.status, 201);
    const tplJson = await tplRes.json();
    assert.deepEqual(tplJson.template.variables_json, ['deal_title', 'contact_name', 'company_name']);

    const tplListB = await app
      .fetch(new Request('http://local/v1/email-templates', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(tplListB.templates.length, 0);

    const inboxA = await app
      .fetch(new Request('http://local/v1/inbox/threads', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(inboxA.threads.some((t) => t.record_id === dealA.record.id && t.latest_direction === 'inbound'));

    const inboxB = await app
      .fetch(new Request('http://local/v1/inbox/threads', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(inboxB.threads.length, 0);

    // 6. v1.5.0 & v1.6.0 Binary Deal-Room Blobs (0010_document_blobs.sql) + Cross-Tenant & Buyer Portal Enforcement
    const sharedBytes = Buffer.from('%PDF-1.4\n% Archway CRM Signed MSA Blob\n%%EOF\n', 'utf8');
    const privateBytes = Buffer.from('CONFIDENTIAL INTERNAL MARGIN SHEET - DO NOT SHARE', 'utf8');

    const sharedUpload = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${dealA.record.id}/documents/upload`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Master Services Agreement (Net-30)',
            doc_kind: 'msa',
            filename: 'archway-msa-2026.pdf',
            content_type: 'application/pdf',
            content_base64: sharedBytes.toString('base64'),
            share_with_buyer_portal: true,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(sharedUpload.ok, true);
    assert.ok(String(sharedUpload.document.storage_ref).startsWith('blob:'));

    const privateUpload = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${dealA.record.id}/documents/upload`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Internal Deal Desk Margin Sheet',
            doc_kind: 'other',
            filename: 'internal-margin.txt',
            content_type: 'text/plain',
            content_base64: privateBytes.toString('base64'),
            share_with_buyer_portal: false,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(privateUpload.ok, true);

    // Authenticated download works for Org A with exact bytes + security headers
    const dlA = await app.fetch(
      new Request(`http://local/v1/documents/${sharedUpload.document.id}/download`, {
        headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': ORG_A },
      }),
    );
    assert.equal(dlA.status, 200);
    assert.equal(dlA.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dlA.headers.get('etag') ?? '', /^"(sha256-)?[0-9a-f]{64}"$/);
    assert.deepEqual(Buffer.from(await dlA.arrayBuffer()), sharedBytes);

    // Cross-tenant FORCE RLS check: Org B CANNOT download Org A's blob
    const dlB = await app.fetch(
      new Request(`http://local/v1/documents/${sharedUpload.document.id}/download`, {
        headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': ORG_B },
      }),
    );
    assert.equal(dlB.status, 404);

    // Buyer Portal signed download check: shared doc allowed, private doc 404, forged token 401
    const portalTok = await app
      .fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            kind: 'quote_room',
            target_object_slug: 'quote',
            target_record_id: quoteA.quote.id,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(portalTok.ok, true);

    const publicQuote = await app
      .fetch(new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}`))
      .then((r) => r.json());
    assert.equal(publicQuote.ok, true);
    assert.equal(publicQuote.documents.length, 1);
    assert.equal(publicQuote.documents[0].id, sharedUpload.document.id);

    const publicSharedDl = await app.fetch(
      new Request(
        `http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/documents/${sharedUpload.document.id}/download`,
      ),
    );
    assert.equal(publicSharedDl.status, 200);
    assert.equal(publicSharedDl.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await publicSharedDl.arrayBuffer()), sharedBytes);

    const publicPrivateDl = await app.fetch(
      new Request(
        `http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/documents/${privateUpload.document.id}/download`,
      ),
    );
    assert.equal(publicPrivateDl.status, 404);

    const forgedPortalDl = await app.fetch(
      new Request(`http://local/v1/public/quotes/pt1.invalid.token.sig/documents/${sharedUpload.document.id}/download`),
    );
    assert.equal(forgedPortalDl.status, 401);

    // 7. 45-Tool MCP parity verified live against Postgres 18
    const mcpList = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ jsonrpc: '2.0', id: 801, method: 'tools/list' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpList.result.tools.length, 104);

    const mcpRender = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 802,
            method: 'tools/call',
            params: {
              name: 'crm_manage_email_templates',
              arguments: {
                action: 'render',
                slug: 'msa_ready',
                variables: { deal_title: 'Northstar Q1', contact_name: 'Maya', company_name: 'Northstar Roasters' },
              },
            },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpRender.result.structuredContent.subject, 'MSA + Order Form for Northstar Q1');

    const mcpRev = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 803,
            method: 'tools/call',
            params: { name: 'crm_get_revenue_report', arguments: {} },
          }),
        }),
      )
      .then((r) => r.json());
    assert.ok(mcpRev.result.structuredContent.revenue);
    assert.ok(mcpRev.result.structuredContent.forecast);
  });
});
