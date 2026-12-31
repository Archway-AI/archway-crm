import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  createCrmApp,
  normalizeStripeWebhookEvent,
  verifyStripeWebhookSignature,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_gtm_compat';
const TOKEN = 'gtm_compat_operator_token';
const STRIPE_SECRET = 'whsec_test_stripe_signing_secret_32bytes_min';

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
  const prevApolloEnv = process.env.CRM_ENRICH_APOLLO_KEY;

  const api = async (method, path, body, headers = {}) => {
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-archway-org-id': ORG,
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
      if (u.includes('/people/match')) {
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
      if (u.includes('/mixed_people/search')) {
        return new Response(JSON.stringify({
          people: [
            {
              id: 'ap_search_1',
              first_name: 'Soren',
              last_name: 'Kjeldsen',
              name: 'Soren Kjeldsen',
              title: 'Head of Ops',
              email: 'soren@fjordcold.example',
              email_status: 'verified',
              linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
              city: 'Oslo',
              country: 'Norway',
              phone_numbers: [{ sanitized_number: '+4721000011' }],
              organization: {
                name: 'Fjord Cold',
                primary_domain: 'fjordcold.example',
                industry: 'Logistics',
                estimated_num_employees: 90,
              },
            },
          ],
          pagination: { page: 1, per_page: 20, total_entries: 1, total_pages: 1 },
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
      stripeWebhookSecret: STRIPE_SECRET,
      turnstileSecretKey: '0x4_test_secret_key',
      turnstileSiteKey: '0x4_test_site_key',
      enrichmentFetch,
      portalsBaseUrl: 'https://portals.archway.example',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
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

    // BYO Apollo Prospecting Search + Import
    const searchRes = await api('POST', '/v1/enrichment/apollo/search', {
      q_keywords: 'cold chain',
      person_titles: ['Head of Ops'],
      import_to_crm: true,
    });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.prospects.length, 1);
    assert.equal(searchRes.json.prospects[0].email, 'soren@fjordcold.example');
    assert.deepEqual(searchRes.json.imported, { companies: 1, people: 1 });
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
      'att_de_99,Nordic Annual License,Proposal,85000,EUR,2027-03-15,Nordic Grid,Astrid Lindqvist <astrid@nordicgrid.eu>,Outbound';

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

    // Upload 3: Re-import same deal with updated stage/amount -> idempotent upsert, zero duplicates!
    const step3 = await api('POST', '/v1/import/migrate', {
      source: 'attio',
      default_pipeline_slug: 'wholesale',
      deals_csv: dealsCsv.replace('Proposal,85000', 'Negotiation,92000'),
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
    assert.equal(nordicDeals[0].stage_slug, 'negotiation');
    assert.equal(Number(nordicDeals[0].amount_cents), 9_200_000);
    assert.equal(nordicDeals[0].currency, 'EUR');
    assert.equal(nordicDeals[0].custom_fields.deal_source, 'Outbound');
    assert.equal(nordicDeals[0].custom_fields.external_refs.attio_id, 'att_de_99');
  });
});
