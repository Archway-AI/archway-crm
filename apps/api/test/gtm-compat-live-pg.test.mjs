import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository, withOrgWriteQuery } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  createCrmApp,
  normalizeStripeWebhookEvent,
  verifyStripeWebhookSignature,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_gtm_compat';
const ORG_NO_APOLLO = 'org_gtm_no_apollo';
const TOKEN = 'gtm_compat_operator_token';
const READ_ONLY_TOKEN = 'gtm_compat_readonly_token';
const AGENT_TOKEN = 'gtm_compat_agent_token';
const REP_RESTRICTED_TOKEN = 'gtm_compat_rep_restricted_token';
const REP_OWNED_SCOPE_TOKEN = 'gtm_compat_rep_owned_scope_token';
const ORG_NO_APOLLO_TOKEN = 'gtm_compat_org_no_apollo_token';
const STRIPE_SECRET = 'whsec_test_stripe_signing_secret_32bytes_min';
const COMMERCE_SECRET = 'archway_commerce_secret_32_bytes_minimum';

function signStripe(rawBody, secret, nowSec = Math.floor(Date.now() / 1000), extraV1) {
  const sig = createHmac('sha256', secret).update(`${nowSec}.${rawBody}`).digest('hex');
  return extraV1 ? `t=${nowSec},v1=${extraV1},v1=${sig}` : `t=${nowSec},v1=${sig}`;
}

describe('Native Stripe webhook verification & normalization', () => {
  it('verifies valid, rotated multi-v1 Stripe-Signature headers and rejects tampered or expired ones', () => {
    const now = 1_770_000_000;
    const raw = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
    const header = signStripe(raw, STRIPE_SECRET, now, '0'.repeat(64));

    assert.deepEqual(verifyStripeWebhookSignature(raw, header, STRIPE_SECRET, { nowSec: now + 30 }), {
      ok: true,
      timestampSec: now,
    });
    assert.equal(verifyStripeWebhookSignature(raw + ' ', header, STRIPE_SECRET, { nowSec: now + 30 }).ok, false);
    assert.equal(verifyStripeWebhookSignature(raw, header, STRIPE_SECRET, { nowSec: now + 301 }).ok, false);
    assert.equal(verifyStripeWebhookSignature(raw, undefined, STRIPE_SECRET, { nowSec: now }).ok, false);
  });

  it('normalizes checkout.session.completed, invoice.paid, payment_intent.succeeded, and ignores unrelated events', () => {
    const quoteId = '00000000-0000-4000-8000-000000000099';
    const checkout = normalizeStripeWebhookEvent({
      id: 'evt_cs_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          payment_intent: 'pi_test_1',
          payment_status: 'paid',
          amount_total: 480_000,
          currency: 'usd',
          metadata: { org_id: ORG, quote_id: quoteId },
        },
      },
    });
    assert.equal(checkout.handled, true);
    if (checkout.handled) {
      assert.equal(checkout.payload.provider, 'stripe');
      assert.equal(checkout.payload.event_type, 'payment_succeeded');
      assert.equal(checkout.payload.amount_cents, 480_000);
      assert.equal(checkout.payload.currency, 'USD');
      assert.equal(checkout.payload.payment_reference, 'pi_test_1');
    }

    const invoice = normalizeStripeWebhookEvent({
      id: 'evt_inv_1',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_test_1',
          amount_paid: 120_000,
          currency: 'eur',
          hosted_invoice_url: 'https://invoice.stripe.com/i/acct_1/test',
          parent: { subscription_details: { metadata: { org_id: ORG, quote_id: quoteId } } },
        },
      },
    });
    assert.equal(invoice.handled, true);
    if (invoice.handled) {
      assert.equal(invoice.payload.currency, 'EUR');
      assert.equal(invoice.payload.receipt_url, 'https://invoice.stripe.com/i/acct_1/test');
    }

    const ignored = normalizeStripeWebhookEvent({
      id: 'evt_other',
      type: 'customer.created',
      data: { object: { id: 'cus_1' } },
    });
    assert.equal(ignored.handled, false);

    assert.throws(
      () =>
        normalizeStripeWebhookEvent({
          id: 'evt_missing_meta',
          type: 'payment_intent.succeeded',
          data: { object: { id: 'pi_2', amount_received: 5000, currency: 'usd', metadata: {} } },
        }),
      (err) => err?.code === 'MISSING_STRIPE_METADATA',
    );
  });
});

describe('GTM compat end-to-end (Live PG18 + FORCE RLS)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_gtm_compat_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_gtm_compat_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let app;
  const apolloRequests = [];
  let failPartialChunkTwoWith429 = false;
  const prevApolloEnv = process.env.CRM_ENRICH_APOLLO_KEY;

  const api = async (method, path, body, headers = {}, bearer = TOKEN) => {
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          'x-archway-org-id': headers['x-archway-org-id'] ?? ORG,
          'content-type': 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    process.env.CRM_ENRICH_APOLLO_KEY = 'apollo_live_test_key_123';
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());

    const enrichmentFetch = async (targetUrl, init) => {
      const u = String(targetUrl);
      apolloRequests.push({ url: u, method: init?.method, headers: init?.headers, body: init?.body });
      if (u.includes('/organizations/enrich')) {
        return new Response(JSON.stringify({
          organization: {
            industry: 'Cold-Chain Logistics',
            estimated_num_employees: 210,
            city: 'Seattle',
            state: 'WA',
            country: 'US',
            latest_funding_stage: 'Series B',
            short_description: 'Automated cold-chain logistics.',
            linkedin_url: 'https://www.linkedin.com/company/cascade-cold',
            logo_url: 'https://cdn.cascadecold.example/logo.png',
            sanitized_phone: '+12065550199',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/people/bulk_match')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}'));
        if (reqBody.reveal_phone_number && !reqBody.webhook_url) {
          return new Response(JSON.stringify({ error: 'webhook_url is required for reveal_phone_number' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        const details = Array.isArray(reqBody.details) ? reqBody.details : [];
        if (failPartialChunkTwoWith429 && details.some((d) => String(d.id ?? '').startsWith('ap_chunk_11'))) {
          failPartialChunkTwoWith429 = false;
          return new Response('rate limited', { status: 429 });
        }
        return new Response(JSON.stringify({
          credits_consumed: details.length,
          matches: details.map((detail) => {
            if (typeof detail.id === 'string' && detail.id.startsWith('ap_chunk_')) {
              return {
                id: detail.id,
                first_name: detail.first_name ?? 'Chunk',
                last_name: 'Unlocked',
                email: `${detail.id}@fjordcold.example`,
                email_status: 'verified',
              };
            }
            if (detail.id === 'ap_search_soren') {
              return {
                id: 'ap_search_soren',
                first_name: 'Soren',
                last_name: 'Kjeldsen',
                name: 'Soren Kjeldsen',
                title: 'Head of Ops',
                email: 'soren@fjordcold.example',
                email_status: 'verified',
                linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
                city: 'Oslo',
                country: 'Norway',
                phone_numbers: [],
              };
            }
            if (detail.id === 'ap_search_maya') {
              return {
                id: 'ap_search_maya',
                first_name: 'Maya',
                last_name: 'Chen',
                name: 'Maya Chen',
                title: 'VP Logistics',
                email: 'maya.chen@fjordcold.example',
                email_status: 'verified',
                linkedin_url: 'https://www.linkedin.com/in/maya-chen',
                phone_numbers: [{ sanitized_number: '+12065550188' }],
              };
            }
            if (detail.id === 'ap_search_dup') {
              return {
                id: 'ap_search_dup',
                first_name: 'Dup',
                last_name: 'Buyer',
                email: 'nora@cascadecold.example',
                email_status: 'verified',
              };
            }
            if (detail.id === 'ap_search_unresolved') {
              return null;
            }
            return null;
          }),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/people/match')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}'));
        if (reqBody.reveal_phone_number && !reqBody.webhook_url) {
          return new Response(JSON.stringify({ error: 'webhook_url is required for reveal_phone_number' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (reqBody.id === 'ap_owned_self') {
          return new Response(JSON.stringify({
            credits_consumed: 1,
            person: {
              id: 'ap_owned_self',
              first_name: 'Owned',
              last_name: 'Lead',
              email: 'owned.lead@fjordcold.example',
              email_status: 'verified',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (reqBody.id === 'ap_search_soren') {
          return new Response(JSON.stringify({
            credits_consumed: 1,
            person: {
              id: 'ap_search_soren',
              first_name: 'Soren',
              last_name: 'Kjeldsen',
              name: 'Soren Kjeldsen',
              title: 'Head of Ops',
              email: 'soren@fjordcold.example',
              email_status: 'verified',
              linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
              city: 'Oslo',
              country: 'Norway',
              phone_numbers: [],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          person: {
            title: 'VP of Procurement',
            headline: 'Enterprise supply chain buyer.',
            linkedin_url: 'https://www.linkedin.com/in/nora-berg',
            phone_numbers: [{ sanitized_number: '+12065550144' }],
            organization: { industry: 'Cold-Chain Logistics', estimated_num_employees: 210 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/mixed_people/api_search')) {
        return new Response(JSON.stringify({
          people: [
            {
              id: 'ap_search_soren',
              first_name: 'Soren',
              last_name_obfuscated: 'Kj***',
              title: 'Head of Ops',
              has_email: true,
              has_direct_phone: 'Yes',
              city: 'Oslo',
              country: 'Norway',
              organization: {
                name: 'Fjord Cold',
                primary_domain: 'fjordcold.example',
                industry: 'Logistics',
                estimated_num_employees: 90,
              },
            },
            {
              id: 'ap_search_maya',
              first_name: 'Maya',
              last_name_obfuscated: 'Ch***',
              title: 'VP Logistics',
              has_email: true,
              has_direct_phone: 'Maybe: please request direct dial via people/match endpoint',
              organization: {
                name: 'Fjord Cold',
                primary_domain: 'fjordcold.example',
              },
            },
            {
              id: 'ap_search_dup',
              first_name: 'Dup',
              last_name_obfuscated: 'Bu***',
              title: 'Procurement Lead',
              has_email: true,
              has_direct_phone: 'No',
              organization: {
                name: 'Cascade Cold',
                primary_domain: 'cascadecold.example',
              },
            },
            {
              id: 'ap_search_unresolved',
              first_name: 'Ghost',
              last_name_obfuscated: 'Un***',
              title: 'Advisor',
              has_email: false,
              has_direct_phone: 'No',
              organization: {
                name: 'Fjord Cold',
                primary_domain: 'fjordcold.example',
              },
            },
          ],
          pagination: { page: 1, per_page: 20, total_entries: 4, total_pages: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    app = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'gtm_compat_reply_secret_32_bytes_min',
      commerceWebhookSecret: COMMERCE_SECRET,
      stripeWebhookSecret: STRIPE_SECRET,
      turnstileSecretKey: '0x4_test_secret_key',
      turnstileSiteKey: '0x4_test_site_key',
      enrichmentFetch,
      portalsBaseUrl: 'https://portals.archway.example',
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG,
        verifyToken: async (token) => {
          if (token === READ_ONLY_TOKEN) {
            return { orgId: ORG, actorId: 'viewer_1', actorKind: 'person', sourceKind: 'human', role: 'read_only', teamIds: [] };
          }
          if (token === AGENT_TOKEN) {
            return { orgId: ORG, actorId: 'agent_direct', actorKind: 'agent', sourceKind: 'agent', role: 'admin', teamIds: [] };
          }
          if (token === REP_RESTRICTED_TOKEN) {
            return { orgId: ORG, actorId: 'rep_restricted', actorKind: 'person', sourceKind: 'human', role: 'rep', teamIds: [] };
          }
          if (token === REP_OWNED_SCOPE_TOKEN) {
            return { orgId: ORG, actorId: 'rep_owned_scope', actorKind: 'person', sourceKind: 'human', role: 'rep', teamIds: [] };
          }
          if (token === ORG_NO_APOLLO_TOKEN) {
            return { orgId: ORG_NO_APOLLO, actorId: 'org_b_admin', actorKind: 'person', sourceKind: 'human', role: 'admin', teamIds: [] };
          }
          return null;
        },
      },
    }).app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    assert.equal((await api('PUT', '/v1/config', { pack, dryRun: false })).status, 200);
  });

  after(async () => {
    if (prevApolloEnv === undefined) delete process.env.CRM_ENRICH_APOLLO_KEY;
    else process.env.CRM_ENRICH_APOLLO_KEY = prevApolloEnv;
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('returns turnstile_site_key from GET /v1/public/forms/:token', async () => {
    const minted = await api('POST', '/v1/portals/tokens', {
      kind: 'lead_form',
      slug: 'turnstile_check',
      config: { title: 'Turnstile Check' },
    });
    assert.equal(minted.status, 201);
    const res = await app.fetch(new Request(`http://local/v1/public/forms/${encodeURIComponent(minted.json.token)}`));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.form.turnstile_required, true);
    assert.equal(body.form.turnstile_site_key, '0x4_test_site_key');
  });

  it('settles an accepted quote via native Stripe-Signature checkout.session.completed webhook', async () => {
    const comp = await api('POST', '/v1/objects/company/records', { name: 'Stripe Buyer Co', domain: 'stripebuyer.example' });
    const deal = await api('POST', '/v1/objects/deal/records', {
      title: 'Stripe Deal',
      pipeline_slug: 'wholesale',
      stage_slug: 'proposal',
      amount_cents: 150_000,
      company_id: comp.json.record.id,
    });
    const quote = await api('POST', `/v1/deals/${deal.json.record.id}/quotes`, {
      title: 'Stripe Order Form',
      currency: 'USD',
      line_items: [{ name: 'Pallet', quantity: 3, unit_price_cents: 50_000 }],
    });
    assert.equal(quote.status, 201);
    await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quote.json.quote.id]);
    const qPortal = await api('POST', '/v1/portals/tokens', {
      kind: 'quote_room',
      target_object_slug: 'quote',
      target_record_id: quote.json.quote.id,
    });
    assert.equal(qPortal.status, 201);
    const acceptRes = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(qPortal.json.token)}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signer_name: 'Buyer CFO', signer_email: 'cfo@stripebuyer.example' }),
      }),
    );
    assert.equal(acceptRes.status, 200);

    const stripePayload = JSON.stringify({
      id: 'evt_stripe_live_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_1',
          payment_intent: 'pi_live_991',
          payment_status: 'paid',
          amount_total: 150_000,
          currency: 'usd',
          metadata: { org_id: ORG, quote_id: quote.json.quote.id },
        },
      },
    });

    // Reject bad Stripe signature
    const badRes = await app.fetch(
      new Request('http://local/v1/commerce/payments/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': 't=1700000000,v1=' + 'a'.repeat(64) },
        body: stripePayload,
      }),
    );
    assert.equal(badRes.status, 401);

    // Accept valid Stripe signature
    const okRes = await app.fetch(
      new Request('http://local/v1/commerce/payments/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': signStripe(stripePayload, STRIPE_SECRET) },
        body: stripePayload,
      }),
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.paymentStatus, 'paid');
    assert.equal(okJson.paymentReference, 'pi_live_991');
  });

  it('wires org enrichment policy into single-record REST & MCP enrich + Apollo prospecting search & import', async () => {
    const pol = await api('PUT', '/v1/enrichment/policy', {
      provider_order: ['apollo', 'deterministic'],
      providers_config: {
        apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' },
        live_domain: { enabled: false },
      },
    });
    assert.equal(pol.status, 200);

    const comp = await api('POST', '/v1/objects/company/records', { name: 'Cascade Cold', domain: 'cascadecold.example' });
    const enrichCo = await api('POST', `/v1/objects/company/records/${comp.json.record.id}/enrich`, { apply_fields: true });
    assert.equal(enrichCo.status, 200);
    assert.ok(enrichCo.json.enrichment.sources_used.includes('apollo'));
    assert.equal(enrichCo.json.enrichment.commercial_fields.funding_stage, 'Series B');

    const loadedCo = await api('GET', `/v1/objects/company/records/${comp.json.record.id}`);
    assert.equal(loadedCo.json.record.industry, 'Cold-Chain Logistics');
    assert.equal(loadedCo.json.record.custom_fields.employee_count, 210);
    assert.equal(loadedCo.json.record.custom_fields.funding_stage, 'Series B');
    assert.equal(loadedCo.json.record.custom_fields.logo_url, 'https://cdn.cascadecold.example/logo.png');

    // Enrich person via MCP crm_enrich_record
    const person = await api('POST', '/v1/objects/person/records', {
      first_name: 'Nora',
      last_name: 'Berg',
      primary_email_norm: 'nora@cascadecold.example',
      company_id: comp.json.record.id,
    });
    const mcpEnrich = await api('POST', '/v1/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'crm_enrich_record',
        arguments: { object_slug: 'person', record_id: person.json.record.id, apply_fields: true },
      },
    });
    assert.equal(mcpEnrich.status, 200);
    assert.equal(mcpEnrich.json.result.isError ?? false, false);
    const loadedPerson = await api('GET', `/v1/objects/person/records/${person.json.record.id}`);
    assert.equal(loadedPerson.json.record.title, 'VP of Procurement');
    assert.equal(loadedPerson.json.record.custom_fields.phone, '+12065550144');
    assert.equal(loadedPerson.json.record.custom_fields.linkedin_url, 'https://www.linkedin.com/in/nora-berg');

    // Step 1a: Realistic redacted Apollo People Search with selected_apollo_ids persists ONLY the selected email-less prospect
    const subsetSearchRes = await api('POST', '/v1/enrichment/apollo/search', {
      q_keywords: 'cold chain',
      person_titles: ['Head of Ops'],
      q_organization_domains: ['fjordcold.example'],
      import_to_crm: true,
      selected_apollo_ids: ['ap_search_soren'],
    });
    assert.equal(subsetSearchRes.status, 200);
    assert.equal(subsetSearchRes.json.prospects.length, 4);
    assert.equal(subsetSearchRes.json.prospects[0].apollo_id, 'ap_search_soren');
    assert.equal(subsetSearchRes.json.prospects[0].email, null, 'realistic /mixed_people/api_search returns no unlocked email');
    assert.equal(subsetSearchRes.json.prospects[0].phone, null, 'realistic /mixed_people/api_search returns no unlocked phone');
    assert.equal(subsetSearchRes.json.prospects[0].last_name_obfuscated, 'Kj***');
    assert.equal(subsetSearchRes.json.prospects[0].has_email, true);
    assert.equal(subsetSearchRes.json.prospects[0].has_phone, true);
    assert.equal(subsetSearchRes.json.prospects[0].enrichment_required, true);
    assert.equal(subsetSearchRes.json.prospects[1].last_name_obfuscated, 'Ch***');
    assert.equal(subsetSearchRes.json.prospects[3].has_email, false);
    assert.equal(subsetSearchRes.json.credits_estimated_to_enrich, 1);
    assert.equal(subsetSearchRes.json.imported.companies, 1);
    assert.equal(subsetSearchRes.json.imported.people, 1);
    assert.equal(subsetSearchRes.json.imported.updated, 0);
    assert.equal(subsetSearchRes.json.imported.enrichment_required, 1);
    assert.equal(subsetSearchRes.json.imported.duplicates, 0);
    assert.equal(subsetSearchRes.json.imported.suppressed, 0);
    assert.equal(subsetSearchRes.json.imported.person_ids.length, 1);

    // Step 1b: Full search import deduplicates already-imported Soren and persists the remaining 3 email-less prospects
    const searchRes = await api('POST', '/v1/enrichment/apollo/search', {
      q_keywords: 'cold chain',
      person_titles: ['Head of Ops'],
      q_organization_domains: ['fjordcold.example'],
      import_to_crm: true,
    });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.prospects.length, 4);
    assert.equal(searchRes.json.credits_estimated_to_enrich, 4);
    assert.equal(searchRes.json.imported.companies, 0);
    assert.equal(searchRes.json.imported.people, 3);
    assert.equal(searchRes.json.imported.updated, 0);
    assert.equal(searchRes.json.imported.enrichment_required, 4);
    assert.equal(searchRes.json.imported.duplicates, 1);
    assert.equal(searchRes.json.imported.suppressed, 0);
    assert.equal(searchRes.json.imported.person_ids.length, 4);

    const lastApolloReq = apolloRequests.findLast((r) => r.url.includes('/mixed_people/api_search'));
    assert.ok(lastApolloReq, 'Apollo search must hit /mixed_people/api_search');
    const lastApolloBody = JSON.parse(lastApolloReq.body);
    assert.deepEqual(lastApolloBody.q_organization_domains_list, ['fjordcold.example']);
    assert.equal(lastApolloBody.q_organization_domains, undefined);

    const peopleAfterSearch = await api('POST', '/v1/objects/person/query', {});
    const sorenBeforeEnrich = peopleAfterSearch.json.rows.find(
      (r) => r.custom_fields?.external_refs?.apollo_id === 'ap_search_soren',
    );
    const mayaBeforeEnrich = peopleAfterSearch.json.rows.find(
      (r) => r.custom_fields?.external_refs?.apollo_id === 'ap_search_maya',
    );
    const dupBeforeEnrich = peopleAfterSearch.json.rows.find(
      (r) => r.custom_fields?.external_refs?.apollo_id === 'ap_search_dup',
    );
    const unresolvedBeforeEnrich = peopleAfterSearch.json.rows.find(
      (r) => r.custom_fields?.external_refs?.apollo_id === 'ap_search_unresolved',
    );
    assert.ok(sorenBeforeEnrich, 'email-less Soren must be persisted by apollo_id');
    assert.equal(sorenBeforeEnrich.primary_email_norm, null);
    assert.equal(sorenBeforeEnrich.last_name, null);
    assert.equal(sorenBeforeEnrich.custom_fields.apollo_enrichment_required, true);
    assert.equal(sorenBeforeEnrich.custom_fields.apollo_has_email, true);
    assert.equal(sorenBeforeEnrich.custom_fields.apollo_has_phone, true);
    assert.equal(sorenBeforeEnrich.custom_fields.apollo_last_name_obfuscated, 'Kj***');
    assert.ok(mayaBeforeEnrich && dupBeforeEnrich && unresolvedBeforeEnrich);

    // Step 2: Re-running search import deduplicates cleanly by apollo_id without creating duplicates
    const repeatSearchRes = await api('POST', '/v1/enrichment/apollo/search', {
      q_keywords: 'cold chain',
      q_organization_domains: ['fjordcold.example'],
      import_to_crm: true,
    });
    assert.equal(repeatSearchRes.status, 200);
    assert.equal(repeatSearchRes.json.imported.companies, 0);
    assert.equal(repeatSearchRes.json.imported.people, 0);
    assert.equal(repeatSearchRes.json.imported.updated, 0);
    assert.equal(repeatSearchRes.json.imported.duplicates, 4);
    assert.equal(repeatSearchRes.json.imported.enrichment_required, 4);

    const peopleAfterRepeat = await api('POST', '/v1/objects/person/query', {});
    assert.equal(
      peopleAfterRepeat.json.rows.filter((r) => r.custom_fields?.external_refs?.apollo_id === 'ap_search_soren').length,
      1,
      're-running search import must never duplicate people by apollo_id',
    );

    // Seed a withdrawn person to verify suppression handling during preview + confirmed enrichment
    const withdrawnPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Opted',
      last_name: 'Out',
      consent_state: 'withdrawn',
      custom_fields: { external_refs: { apollo_id: 'ap_search_withdrawn' } },
    });
    assert.equal(withdrawnPerson.status, 201);

    // Step 3a: Requesting reveal_phone_number: true fails closed with 422 APOLLO_PHONE_REVEAL_UNSUPPORTED on both preview and enrich (ZERO Apollo calls)
    const reqCountBeforePhoneReject = apolloRequests.length;
    const phonePreviewReject = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: [sorenBeforeEnrich.id],
      reveal_phone_number: true,
      confirm_credit_spend: false,
    });
    assert.equal(phonePreviewReject.status, 422);
    assert.equal(phonePreviewReject.json.error.code, 'APOLLO_PHONE_REVEAL_UNSUPPORTED');

    const phoneEnrichReject = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: [sorenBeforeEnrich.id],
      reveal_phone_number: true,
      confirm_credit_spend: true,
    });
    assert.equal(phoneEnrichReject.status, 422);
    assert.equal(phoneEnrichReject.json.error.code, 'APOLLO_PHONE_REVEAL_UNSUPPORTED');
    assert.equal(
      apolloRequests.length,
      reqCountBeforePhoneReject,
      'unsupported reveal_phone_number: true must make ZERO HTTP calls to Apollo',
    );

    // Step 3b: Calling /v1/enrichment/apollo/enrich WITHOUT confirm_credit_spend returns preview with ZERO Apollo HTTP calls
    const reqCountBeforePreview = apolloRequests.length;
    const previewRes = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: [sorenBeforeEnrich.id, withdrawnPerson.json.record.id],
      reveal_phone_number: false,
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.ok, true);
    assert.equal(previewRes.json.confirmation_required, true);
    assert.equal(previewRes.json.estimated_credits, 1, '1 email credit for Soren (0 phone credits); 0 for withdrawn');
    assert.equal(previewRes.json.target_count, 1);
    assert.equal(previewRes.json.skipped_suppressed, 1);
    assert.equal(previewRes.json.targets.length, 1);
    assert.equal(previewRes.json.targets[0].person_id, sorenBeforeEnrich.id);
    assert.equal(previewRes.json.targets[0].needs_phone, false);
    assert.equal(previewRes.json.targets[0].estimated_credits, 1);
    assert.equal(
      apolloRequests.length,
      reqCountBeforePreview,
      'unconfirmed enrich preview must make ZERO HTTP calls to Apollo',
    );

    // Step 4a: Confirm single-target enrichment -> calls /people/match and merges verified email/last_name
    const singleEnrichRes = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: [sorenBeforeEnrich.id, withdrawnPerson.json.record.id],
      reveal_phone_number: false,
      confirm_credit_spend: true,
    });
    assert.equal(singleEnrichRes.status, 200);
    assert.equal(singleEnrichRes.json.confirmation_required, false);
    assert.equal(singleEnrichRes.json.credits_estimated, 1);
    assert.equal(singleEnrichRes.json.enriched, 1);
    assert.equal(singleEnrichRes.json.updated, 1);
    assert.equal(singleEnrichRes.json.unresolved, 0);
    assert.equal(singleEnrichRes.json.duplicates, 0);
    assert.equal(singleEnrichRes.json.suppressed, 1);

    const lastMatchReq = apolloRequests.at(-1);
    assert.ok(lastMatchReq.url.includes('/people/match'), 'single confirmed enrich must invoke /people/match');
    const lastMatchBody = JSON.parse(lastMatchReq.body);
    assert.equal(lastMatchBody.id, 'ap_search_soren');
    assert.equal(lastMatchBody.reveal_phone_number, false);
    assert.equal(lastMatchBody.webhook_url, undefined);

    const sorenAfterEnrich = await api('GET', `/v1/objects/person/records/${sorenBeforeEnrich.id}`);
    assert.equal(sorenAfterEnrich.json.record.primary_email_norm, 'soren@fjordcold.example');
    assert.equal(sorenAfterEnrich.json.record.last_name, 'Kjeldsen');
    assert.deepEqual(sorenAfterEnrich.json.record.phones_json, []);
    assert.equal(sorenAfterEnrich.json.record.linkedin_url_norm, 'https://www.linkedin.com/in/soren-kjeldsen');
    assert.equal(sorenAfterEnrich.json.record.custom_fields.apollo_enrichment_required, false);
    assert.equal(sorenAfterEnrich.json.record.custom_fields.external_refs.apollo_id, 'ap_search_soren');

    // Step 4b: Confirm multi-target enrichment -> calls /people/bulk_match and accurately classifies enriched, duplicate, unresolved, suppressed
    const bulkEnrichRes = await api('POST', '/v1/enrichment/apollo/enrich', {
      apollo_ids: ['ap_search_maya', 'ap_search_dup', 'ap_search_unresolved', 'ap_search_withdrawn'],
      reveal_phone_number: false,
      confirm_credit_spend: true,
    });
    assert.equal(bulkEnrichRes.status, 200);
    assert.equal(bulkEnrichRes.json.confirmation_required, false);
    assert.equal(bulkEnrichRes.json.credits_estimated, 3);
    assert.equal(bulkEnrichRes.json.enriched, 1);
    assert.equal(bulkEnrichRes.json.updated, 1);
    assert.equal(bulkEnrichRes.json.duplicates, 1);
    assert.equal(bulkEnrichRes.json.unresolved, 1);
    assert.equal(bulkEnrichRes.json.suppressed, 1);
    assert.equal(bulkEnrichRes.json.duplicate_conflicts.length, 1);
    assert.equal(bulkEnrichRes.json.duplicate_conflicts[0].existing_person_id, person.json.record.id);

    const lastBulkReq = apolloRequests.at(-1);
    assert.ok(lastBulkReq.url.includes('/people/bulk_match'), 'multi-target enrich must invoke /people/bulk_match');
    const lastBulkBody = JSON.parse(lastBulkReq.body);
    assert.equal(lastBulkBody.details.length, 3, 'withdrawn contact must never be sent to Apollo bulk_match');

    const mayaAfterEnrich = await api('GET', `/v1/objects/person/records/${mayaBeforeEnrich.id}`);
    assert.equal(mayaAfterEnrich.json.record.primary_email_norm, 'maya.chen@fjordcold.example');
    assert.equal(mayaAfterEnrich.json.record.last_name, 'Chen');
    assert.equal(mayaAfterEnrich.json.record.custom_fields.apollo_enrichment_required, false);

    const unresolvedAfterEnrich = await api('GET', `/v1/objects/person/records/${unresolvedBeforeEnrich.id}`);
    assert.equal(unresolvedAfterEnrich.json.record.primary_email_norm, null);
    assert.equal(unresolvedAfterEnrich.json.record.custom_fields.apollo_enrichment_required, true);

    const withdrawnAfterEnrich = await api('GET', `/v1/objects/person/records/${withdrawnPerson.json.record.id}`);
    assert.equal(withdrawnAfterEnrich.json.record.consent_state, 'withdrawn');
    assert.equal(withdrawnAfterEnrich.json.record.primary_email_norm, null);

    // Re-running preview on already-enriched Soren estimates 0 credits
    const alreadyEnrichedPreview = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: [sorenBeforeEnrich.id],
      reveal_phone_number: false,
    });
    assert.equal(alreadyEnrichedPreview.status, 200);
    assert.equal(alreadyEnrichedPreview.json.estimated_credits, 0);
    assert.equal(alreadyEnrichedPreview.json.target_count, 0);

    const auditRows = await adminPool.query(
      `SELECT object_slug, field_changes_json
       FROM public.crm_audit_events
       WHERE org_id = $1 AND record_id = $2`,
      [ORG, sorenBeforeEnrich.id],
    );
    assert.ok(auditRows.rows.length >= 2, 'expected create + enrich audit events for Apollo person');
    assert.equal(
      auditRows.rows.some((row) => row.field_changes_json?.migration_source === 'apollo'),
      true,
      'Apollo import audit log must record migration_source: "apollo"',
    );
    assert.equal(
      auditRows.rows.some((row) => row.field_changes_json?.apollo_enrichment === true),
      true,
      'Apollo enrich audit log must record apollo_enrichment: true',
    );
    assert.equal(
      auditRows.rows.some((row) => row.field_changes_json?.migration_source === 'attio'),
      false,
      'Apollo import audit log must never record migration_source: "attio"',
    );
  });

  it('enforces cross-tenant Apollo policy isolation, read_only & agent blocks, custom RBAC policies, and dedicated Stripe secret', async () => {
    const reqCountBefore = apolloRequests.length;

    // 1. Cross-tenant isolation: ORG_NO_APOLLO has not enabled Apollo even though CRM_ENRICH_APOLLO_KEY is in env
    const otherOrgRes = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: false },
      { 'x-archway-org-id': ORG_NO_APOLLO },
      ORG_NO_APOLLO_TOKEN,
    );
    assert.equal(otherOrgRes.status, 422);
    assert.equal(otherOrgRes.json.error.code, 'APOLLO_NOT_CONFIGURED');

    // 2. read_only actor is blocked even when import_to_crm is false
    const readOnlyRes = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: false },
      {},
      READ_ONLY_TOKEN,
    );
    assert.equal(readOnlyRes.status, 403);
    assert.equal(readOnlyRes.json.error.code, 'FORBIDDEN');

    // 3. actorKind: 'agent' is blocked on import_to_crm: true
    const agentImportRes = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: true },
      {},
      AGENT_TOKEN,
    );
    assert.equal(agentImportRes.status, 403);
    assert.equal(agentImportRes.json.error.code, 'AGENT_SCOPED_TO_MCP');

    // 4. Custom crm_role_policies: rep_restricted cannot create company -> import_to_crm: true rejected with 403
    const policyRes = await api('POST', '/v1/rbac/policies', {
      slug: 'no_apollo_import_rep',
      name: 'No Company Create Rep',
      base_role: 'rep',
      rules_json: {
        company: {
          object_access: { read: true, create: false, update: false, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'all',
        },
        person: {
          object_access: { read: true, create: true, update: true, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'all',
        },
      },
      assigned_actor_ids_json: ['rep_restricted'],
    });
    assert.equal(policyRes.status, 201);

    const rbacDeniedCo = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: true },
      {},
      REP_RESTRICTED_TOKEN,
    );
    assert.equal(rbacDeniedCo.status, 403);
    assert.equal(rbacDeniedCo.json.error.code, 'RBAC_OBJECT_FORBIDDEN');

    // None of the 4 rejected requests above should have made an external Apollo API call
    assert.equal(apolloRequests.length, reqCountBefore, 'blocked Apollo requests must fail before hitting Apollo API');

    // Allow company.create but deny person.create -> still rejected on import_to_crm: true
    const policyRes2 = await api('POST', '/v1/rbac/policies', {
      slug: 'no_apollo_import_rep',
      name: 'No Person Create Rep',
      base_role: 'rep',
      rules_json: {
        company: {
          object_access: { read: true, create: true, update: true, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'all',
        },
        person: {
          object_access: { read: true, create: false, update: false, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'all',
        },
      },
      assigned_actor_ids_json: ['rep_restricted'],
    });
    assert.equal(policyRes2.status, 201);

    const rbacDeniedPerson = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: true },
      {},
      REP_RESTRICTED_TOKEN,
    );
    assert.equal(rbacDeniedPerson.status, 403);
    assert.equal(rbacDeniedPerson.json.error.code, 'RBAC_OBJECT_FORBIDDEN');
    assert.equal(apolloRequests.length, reqCountBefore);

    // Search-only (import_to_crm: false) for rep_restricted still succeeds
    const repSearchOnly = await api(
      'POST',
      '/v1/enrichment/apollo/search',
      { q_keywords: 'cold chain', import_to_crm: false },
      {},
      REP_RESTRICTED_TOKEN,
    );
    assert.equal(repSearchOnly.status, 200);
    assert.equal(repSearchOnly.json.imported, undefined);

    // 4b. RBAC and tenant isolation on POST /v1/enrichment/apollo/enrich (must never call Apollo when blocked)
    const reqCountBeforeEnrichBlocks = apolloRequests.length;
    const enrichOtherOrg = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { apollo_ids: ['ap_search_soren'], confirm_credit_spend: true },
      { 'x-archway-org-id': ORG_NO_APOLLO },
      ORG_NO_APOLLO_TOKEN,
    );
    assert.equal(enrichOtherOrg.status, 422);
    assert.equal(enrichOtherOrg.json.error.code, 'APOLLO_NOT_CONFIGURED');

    const enrichReadOnly = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { apollo_ids: ['ap_search_soren'], confirm_credit_spend: false },
      {},
      READ_ONLY_TOKEN,
    );
    assert.equal(enrichReadOnly.status, 403);
    assert.equal(enrichReadOnly.json.error.code, 'FORBIDDEN');

    const enrichAgent = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { apollo_ids: ['ap_search_soren'], confirm_credit_spend: true },
      {},
      AGENT_TOKEN,
    );
    assert.equal(enrichAgent.status, 403);
    assert.equal(enrichAgent.json.error.code, 'AGENT_SCOPED_TO_MCP');

    const enrichRbacDenied = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { apollo_ids: ['ap_search_soren'], confirm_credit_spend: true },
      {},
      REP_RESTRICTED_TOKEN,
    );
    assert.equal(enrichRbacDenied.status, 403);
    assert.equal(enrichRbacDenied.json.error.code, 'RBAC_OBJECT_FORBIDDEN');
    assert.equal(
      apolloRequests.length,
      reqCountBeforeEnrichBlocks,
      'blocked /v1/enrichment/apollo/enrich requests must never hit Apollo API',
    );

    // 4c. RBAC row_scope: 'owned' blocks preview AND enrich on another owner's person, while succeeding on own person
    const ownedPolicyRes = await api('POST', '/v1/rbac/policies', {
      slug: 'owned_only_apollo_rep',
      name: 'Owned Scope Person Rep',
      base_role: 'rep',
      rules_json: {
        person: {
          object_access: { read: true, create: true, update: true, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'owned',
        },
      },
      assigned_actor_ids_json: ['rep_owned_scope'],
    });
    assert.equal(ownedPolicyRes.status, 201);

    const otherOwnersPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'OtherOwner',
      owner_id: 'another_rep',
      custom_fields: { external_refs: { apollo_id: 'ap_other_owner' }, apollo_enrichment_required: true },
    });
    assert.equal(otherOwnersPerson.status, 201);

    const ownPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Owned',
      owner_id: 'rep_owned_scope',
      custom_fields: { external_refs: { apollo_id: 'ap_owned_self' }, apollo_enrichment_required: true },
    });
    assert.equal(ownPerson.status, 201);

    const reqCountBeforeRowScope = apolloRequests.length;
    const rowForbiddenPreview = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { person_ids: [otherOwnersPerson.json.record.id], confirm_credit_spend: false },
      {},
      REP_OWNED_SCOPE_TOKEN,
    );
    assert.equal(rowForbiddenPreview.status, 403);
    assert.equal(rowForbiddenPreview.json.error.code, 'RBAC_ROW_FORBIDDEN');

    const rowForbiddenEnrich = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { person_ids: [otherOwnersPerson.json.record.id], confirm_credit_spend: true },
      {},
      REP_OWNED_SCOPE_TOKEN,
    );
    assert.equal(rowForbiddenEnrich.status, 403);
    assert.equal(rowForbiddenEnrich.json.error.code, 'RBAC_ROW_FORBIDDEN');

    const rowForbiddenMixedByApolloId = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { apollo_ids: ['ap_owned_self', 'ap_other_owner'], confirm_credit_spend: true },
      {},
      REP_OWNED_SCOPE_TOKEN,
    );
    assert.equal(rowForbiddenMixedByApolloId.status, 403);
    assert.equal(rowForbiddenMixedByApolloId.json.error.code, 'RBAC_ROW_FORBIDDEN');
    assert.equal(
      apolloRequests.length,
      reqCountBeforeRowScope,
      'RBAC row_scope denial must reject before hitting Apollo API',
    );

    const ownPreview = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { person_ids: [ownPerson.json.record.id], confirm_credit_spend: false },
      {},
      REP_OWNED_SCOPE_TOKEN,
    );
    assert.equal(ownPreview.status, 200);
    assert.equal(ownPreview.json.confirmation_required, true);
    assert.equal(ownPreview.json.target_count, 1);

    const ownEnrich = await api(
      'POST',
      '/v1/enrichment/apollo/enrich',
      { person_ids: [ownPerson.json.record.id], confirm_credit_spend: true },
      {},
      REP_OWNED_SCOPE_TOKEN,
    );
    assert.equal(ownEnrich.status, 200);
    assert.equal(ownEnrich.json.enriched, 1);
    const ownPersonAfter = await api('GET', `/v1/objects/person/records/${ownPerson.json.record.id}`);
    assert.equal(ownPersonAfter.json.record.primary_email_norm, 'owned.lead@fjordcold.example');

    // 4d. Mid-batch chunk failure (12 targets: chunk 1 succeeds, chunk 2 hits 429) persists chunk 1 in PG18 and retry spends only 2 credits
    const chunkPersonIds = [];
    for (let i = 1; i <= 12; i += 1) {
      const created = await api('POST', '/v1/objects/person/records', {
        first_name: `ChunkLead${i}`,
        custom_fields: { external_refs: { apollo_id: `ap_chunk_${i}` }, apollo_enrichment_required: true },
      });
      assert.equal(created.status, 201);
      chunkPersonIds.push(created.json.record.id);
    }

    failPartialChunkTwoWith429 = true;
    const partialRes = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: chunkPersonIds,
      confirm_credit_spend: true,
    });
    assert.equal(partialRes.status, 429);
    assert.equal(partialRes.json.ok, false);
    assert.equal(partialRes.json.error.code, 'APOLLO_RATE_LIMITED');
    assert.equal(partialRes.json.error.details.partial, true);
    assert.equal(partialRes.json.error.details.completed_chunks, 1);
    assert.equal(partialRes.json.error.details.total_chunks, 2);
    assert.equal(partialRes.json.error.details.enriched, 10);
    assert.equal(partialRes.json.error.details.updated, 10);
    assert.equal(partialRes.json.error.details.credits_consumed, 10);
    assert.equal(partialRes.json.error.details.remaining_person_ids.length, 2);

    // Verify directly in PostgreSQL that chunk 1's 10 paid unlocked emails are durably persisted
    const persistedAfterPartial = await adminPool.query(
      `SELECT id, primary_email_norm, custom_fields->'external_refs'->>'apollo_id' AS apollo_id
       FROM public.crm_people
       WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [ORG, chunkPersonIds],
    );
    const byChunkId = new Map(persistedAfterPartial.rows.map((r) => [r.apollo_id, r.primary_email_norm]));
    for (let i = 1; i <= 10; i += 1) {
      assert.equal(
        byChunkId.get(`ap_chunk_${i}`),
        `ap_chunk_${i}@fjordcold.example`,
        `chunk 1 target ap_chunk_${i} must be durably persisted in PG18 despite chunk 2 429`,
      );
    }
    assert.equal(byChunkId.get('ap_chunk_11'), null);
    assert.equal(byChunkId.get('ap_chunk_12'), null);

    // Retrying the exact same 12 person_ids skips the 10 persisted records and enriches ONLY the remaining 2
    const reqCountBeforeRetry = apolloRequests.length;
    const retryRes = await api('POST', '/v1/enrichment/apollo/enrich', {
      person_ids: chunkPersonIds,
      confirm_credit_spend: true,
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.credits_estimated, 2, 'retry must skip 10 already-persisted records and charge only 2');
    assert.equal(retryRes.json.enriched, 2);
    assert.equal(retryRes.json.updated, 2);
    assert.equal(apolloRequests.length, reqCountBeforeRetry + 1);
    const retryApolloBody = JSON.parse(apolloRequests.at(-1).body);
    assert.equal(retryApolloBody.details.length, 2);

    const persistedAfterRetry = await adminPool.query(
      `SELECT primary_email_norm, custom_fields->'external_refs'->>'apollo_id' AS apollo_id
       FROM public.crm_people
       WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [ORG, chunkPersonIds],
    );
    assert.equal(
      persistedAfterRetry.rows.filter((r) => r.primary_email_norm !== null).length,
      12,
      'all 12 targets must have unlocked emails after idempotent retry',
    );

    // 5. Stripe webhook secret isolation: an app without stripeWebhookSecret must NOT fall back to commerceWebhookSecret
    const prevStripeEnv = process.env.STRIPE_WEBHOOK_SECRET;
    const prevCrmStripeEnv = process.env.CRM_STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.CRM_STRIPE_WEBHOOK_SECRET;
    try {
      const noStripeApp = createCrmApp({
        repo: new CrmRepository(appPool),
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'gtm_compat_reply_secret_32_bytes_min',
        commerceWebhookSecret: COMMERCE_SECRET,
        portalsBaseUrl: 'https://portals.archway.example',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      }).app;
      const body = JSON.stringify({
        id: 'evt_fallback_reject',
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_x', amount_received: 1000, currency: 'usd', metadata: { org_id: ORG, quote_id: '00000000-0000-4000-8000-000000000001' } } },
      });
      const fallbackRes = await noStripeApp.fetch(
        new Request('http://local/v1/commerce/payments/webhook', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripe(body, COMMERCE_SECRET),
          },
          body,
        }),
      );
      assert.equal(fallbackRes.status, 401, 'Stripe webhook must never accept commerceWebhookSecret fallback');
      const fallbackJson = await fallbackRes.json();
      assert.equal(fallbackJson.error.code, 'INVALID_WEBHOOK_SIGNATURE');
    } finally {
      if (prevStripeEnv !== undefined) process.env.STRIPE_WEBHOOK_SECRET = prevStripeEnv;
      if (prevCrmStripeEnv !== undefined) process.env.CRM_STRIPE_WEBHOOK_SECRET = prevCrmStripeEnv;
    }
  });

  it('imports Attio CSVs with cross-upload company/person linking, deal idempotency, external_refs, and custom_fields', async () => {
    // Upload 1: Companies only
    const step1 = await api('POST', '/v1/import/migrate', {
      source: 'attio',
      companies_csv:
        'Record ID,Name,Domains,Categories,Estimated ARR,HQ City\n' +
        'att_co_99,Nordic Grid,"nordicgrid.eu, nordicgrid.com",Energy,240000,Stockholm',
    });
    assert.equal(step1.status, 201);
    assert.equal(step1.json.imported.companies, 1);

    // Upload 2: People + Deals referencing company imported in Upload 1
    const peopleCsv =
      'Record ID,Name,Email addresses,Job title,Company,Lists,LinkedIn\n' +
      'att_pe_99,Astrid Lindqvist,astrid@nordicgrid.eu,VP Sales,Nordic Grid,"EMEA Targets, Founders",https://linkedin.com/in/astrid';
    const dealsCsv =
      'Record ID,Name,Stage,Value,Currency,Close Date,Associated company,Associated people,Deal Source\n' +
      'att_de_99,Nordic Annual License,Discovery,85000,EUR,2027-03-15,Nordic Grid,Astrid Lindqvist <astrid@nordicgrid.eu>,Outbound';

    const step2 = await api('POST', '/v1/import/migrate', {
      source: 'attio',
      default_pipeline_slug: 'wholesale',
      people_csv: peopleCsv,
      deals_csv: dealsCsv,
    });
    assert.equal(step2.status, 201);
    assert.equal(step2.json.imported.people, 1);
    assert.equal(step2.json.imported.deals, 1);
    assert.equal(step2.json.imported.lists, 2);

    const step2Deals = (await api('POST', '/v1/objects/deal/query', {})).json.rows.filter(
      (r) => r.title === 'Nordic Annual License',
    );
    assert.equal(step2Deals.length, 1);
    assert.equal(step2Deals[0].stage_slug, 'sample_review');

    // Upload 3: Re-import same deal with updated stage/amount -> idempotent upsert, zero duplicates!
    const step3 = await api('POST', '/v1/import/migrate', {
      source: 'attio',
      default_pipeline_slug: 'wholesale',
      deals_csv: dealsCsv.replace('Discovery,85000', 'Proposal,92000'),
    });
    assert.equal(step3.status, 201);
    assert.equal(step3.json.imported.deals, 1);

    const companiesQ = await api('POST', '/v1/objects/company/query', {});
    const nordicCo = companiesQ.json.rows.find((r) => r.domain_norm === 'nordicgrid.eu');
    assert.ok(nordicCo);
    assert.equal(nordicCo.external_refs.attio_id, 'att_co_99');
    assert.equal(nordicCo.custom_fields.hq_city, 'Stockholm');

    const peopleQ = await api('POST', '/v1/objects/person/query', {});
    const astrid = peopleQ.json.rows.find((r) => r.primary_email_norm === 'astrid@nordicgrid.eu');
    assert.ok(astrid);
    assert.equal(astrid.company_id, nordicCo.id);
    assert.equal(astrid.custom_fields.external_refs.attio_id, 'att_pe_99');
    assert.equal(astrid.custom_fields.linkedin, 'https://linkedin.com/in/astrid');

    const dealsQ = await api('POST', '/v1/objects/deal/query', {});
    const nordicDeals = dealsQ.json.rows.filter((r) => r.title === 'Nordic Annual License');
    assert.equal(nordicDeals.length, 1, 'Re-importing deal must upsert instead of duplicating');
    assert.equal(nordicDeals[0].company_id, nordicCo.id);
    assert.equal(nordicDeals[0].primary_person_id, astrid.id);
    assert.equal(nordicDeals[0].stage_slug, 'proposal');
    assert.equal(Number(nordicDeals[0].amount_cents), 9_200_000);
    assert.equal(nordicDeals[0].currency, 'EUR');
    assert.equal(nordicDeals[0].custom_fields.deal_source, 'Outbound');
    assert.equal(nordicDeals[0].custom_fields.external_refs.attio_id, 'att_de_99');
  });
});
