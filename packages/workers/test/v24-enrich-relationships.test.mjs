import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createApolloAdapter,
  createClearbitBreezeAdapter,
  createCustomWebhookEnrichmentAdapter,
  createPeopleDataLabsAdapter,
  enrichApolloProspects,
  enrichRecordWithOrgPolicy,
  resolveApolloApiKeyFromPolicy,
  resolveEnrichmentProvidersFromPolicy,
  resolveEnrichmentProvidersFromPolicyAsync,
  runBatchEnrichment,
  searchApolloProspects,
} from '../dist/enrichment-providers.js';
import {
  classifyRelationshipTier,
  computeRelationshipScore,
  recomputeOrgRelationshipScores,
} from '../dist/relationship-intelligence.js';

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('Commercial enrichment providers', () => {
  it('Apollo adapter enriches company by domain and person by email with structured parsing', async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      if (String(url).includes('/organizations/enrich')) {
        return jsonResponse({
          organization: {
            industry: 'Specialty Coffee & Roasters',
            estimated_num_employees: 140,
            city: 'Duluth',
            state: 'MN',
            country: 'United States',
            latest_funding_stage: 'Series B',
            short_description: 'Wholesale specialty coffee roaster supplying regional cafes.',
            linkedin_url: 'https://www.linkedin.com/company/northstar-roasters',
            logo_url: 'https://cdn.northstar.example/logo.png',
            sanitized_phone: '+12185550199',
          },
        });
      }
      if (String(url).includes('/people/match')) {
        return jsonResponse({
          person: {
            title: 'VP of Supply Chain',
            linkedin_url: 'https://www.linkedin.com/in/maya-lin',
            phone_numbers: [{ sanitized_number: '+12185550101' }],
            organization: {
              industry: 'Food & Beverage',
              estimated_num_employees: 650,
              city: 'Chicago',
              state: 'IL',
              country: 'US',
              latest_funding_stage: 'Series C',
              short_description: 'Cold-chain food logistics network.',
              logo_url: 'https://cdn.northstar.example/mark.png',
            },
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const apollo = createApolloAdapter({ apiKey: 'apollo-secret-key', fetchImpl, timeoutMs: 2_000 });
    assert.equal(apollo.name, 'apollo');

    const companyOut = await apollo.lookup({ domain: 'https://www.NorthstarRoasters.com/' });
    assert.deepEqual(companyOut, {
      industry: 'Specialty Coffee & Roasters',
      employee_count: 140,
      employee_band: '51-200',
      hq_region: 'Duluth, MN, United States',
      funding_stage: 'Series B',
      summary: 'Wholesale specialty coffee roaster supplying regional cafes.',
      linkedin_url: 'https://www.linkedin.com/company/northstar-roasters',
      logo_url: 'https://cdn.northstar.example/logo.png',
      phone: '+12185550199',
    });
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].headers['x-api-key'], 'apollo-secret-key');
    assert.match(requests[0].url, /organizations\/enrich\?domain=northstarroasters\.com$/);

    const personOut = await apollo.lookup({ email: 'maya@northstarroasters.com', name: 'Maya Lin' });
    assert.deepEqual(personOut, {
      industry: 'Food & Beverage',
      employee_count: 650,
      employee_band: '501-1000',
      hq_region: 'Chicago, IL, US',
      funding_stage: 'Series C',
      summary: 'Cold-chain food logistics network.',
      title: 'VP of Supply Chain',
      linkedin_url: 'https://www.linkedin.com/in/maya-lin',
      logo_url: 'https://cdn.northstar.example/mark.png',
      phone: '+12185550101',
    });
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].body), {
      email: 'maya@northstarroasters.com',
      domain: 'northstarroasters.com',
      name: 'Maya Lin',
    });

    const failing = createApolloAdapter({
      apiKey: 'apollo-secret-key',
      fetchImpl: async () => new Response('rate limited', { status: 429 }),
    });
    assert.equal(await failing.lookup({ domain: 'northstarroasters.com' }), null);

    const timedOut = createApolloAdapter({
      apiKey: 'apollo-secret-key',
      timeoutMs: 40,
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    assert.equal(await timedOut.lookup({ domain: 'northstarroasters.com' }), null);
  });

  it('People Data Labs adapter enriches company and person endpoints cleanly', async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), headers: init.headers });
      if (String(url).includes('/v5/company/enrich')) {
        return jsonResponse({
          status: 200,
          industry: 'Logistics & Supply Chain',
          size: '201-500',
          employee_count: 320,
          location: { locality: 'Seattle', region: 'WA', country: 'United States' },
          latest_funding_stage: 'Series A',
          summary: 'Automated freight brokerage for cold storage.',
          linkedin_url: 'linkedin.com/company/cascade-cold',
          phone: '+12065550144',
        });
      }
      if (String(url).includes('/v5/person/enrich')) {
        return jsonResponse({
          status: 200,
          data: {
            job_title: 'Director of Operations',
            job_company_industry: 'Logistics & Supply Chain',
            job_company_size: '201-500',
            job_company_location_region: 'WA',
            job_company_location_country: 'US',
            linkedin_url: 'www.linkedin.com/in/alex-chen',
            phone_numbers: ['+12065550188'],
            headline: 'Scaling regional cold-chain fulfillment',
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const pdl = createPeopleDataLabsAdapter({ apiKey: 'pdl-key-123', fetchImpl });
    assert.equal(pdl.name, 'pdl');

    const company = await pdl.lookup({ domain: 'cascadecold.io' });
    assert.deepEqual(company, {
      industry: 'Logistics & Supply Chain',
      employee_count: 320,
      employee_band: '201-500',
      hq_region: 'Seattle, WA, United States',
      funding_stage: 'Series A',
      summary: 'Automated freight brokerage for cold storage.',
      linkedin_url: 'https://linkedin.com/company/cascade-cold',
      phone: '+12065550144',
    });
    assert.equal(requests[0].headers['x-api-key'], 'pdl-key-123');
    assert.match(requests[0].url, /\/v5\/company\/enrich\?website=cascadecold\.io$/);

    const person = await pdl.lookup({ email: 'alex@cascadecold.io', name: 'Alex Chen' });
    assert.deepEqual(person, {
      industry: 'Logistics & Supply Chain',
      employee_band: '201-500',
      hq_region: 'WA, US',
      summary: 'Scaling regional cold-chain fulfillment',
      title: 'Director of Operations',
      linkedin_url: 'https://www.linkedin.com/in/alex-chen',
      phone: '+12065550188',
    });
    assert.match(requests[1].url, /\/v5\/person\/enrich\?email=alex%40cascadecold\.io/);
  });

  it('Clearbit / Breeze adapter parses company and combined endpoints with bearer auth', async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), headers: init.headers });
      if (String(url).includes('company.clearbit.com')) {
        return jsonResponse({
          category: { industry: 'B2B Software & Cloud', sector: 'Technology' },
          metrics: { employees: 42, employeesRange: '11-50' },
          geo: { city: 'Austin', state: 'TX', country: 'US' },
          description: 'Cloud workflow platform for multi-site operators.',
          linkedin: { handle: 'company/meridian-cloud' },
          logo: 'https://logo.clearbit.com/meridian.io',
          phone: '+15125550122',
        });
      }
      if (String(url).includes('person.clearbit.com')) {
        return jsonResponse({
          person: {
            employment: { title: 'Head of Finance' },
            bio: 'Finance leader for SaaS growth teams.',
            linkedin: { handle: 'in/jordan-patel' },
            phone: '+15125550190',
          },
          company: {
            category: { industry: 'B2B Software & Cloud' },
            metrics: { employees: 85 },
            geo: { city: 'Austin', state: 'TX', country: 'US' },
            description: 'Cloud workflow platform for multi-site operators.',
            logo: 'https://logo.clearbit.com/meridian.io',
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const clearbit = createClearbitBreezeAdapter({ apiKey: 'sk_clearbit_test', fetchImpl });
    assert.equal(clearbit.name, 'clearbit');

    const company = await clearbit.lookup({ domain: 'meridian.io' });
    assert.deepEqual(company, {
      industry: 'B2B Software & Cloud',
      employee_count: 42,
      employee_band: '11-50',
      hq_region: 'Austin, TX, US',
      summary: 'Cloud workflow platform for multi-site operators.',
      linkedin_url: 'https://www.linkedin.com/company/meridian-cloud',
      logo_url: 'https://logo.clearbit.com/meridian.io',
      phone: '+15125550122',
    });
    assert.equal(requests[0].headers.authorization, 'Bearer sk_clearbit_test');

    const combined = await clearbit.lookup({ email: 'jordan@meridian.io' });
    assert.deepEqual(combined, {
      industry: 'B2B Software & Cloud',
      employee_count: 85,
      employee_band: '51-200',
      hq_region: 'Austin, TX, US',
      summary: 'Cloud workflow platform for multi-site operators.',
      title: 'Head of Finance',
      linkedin_url: 'https://www.linkedin.com/in/jordan-patel',
      logo_url: 'https://logo.clearbit.com/meridian.io',
      phone: '+15125550190',
    });
  });

  it('Custom webhook adapter maps nested response fields and enforces strict HTTPS + SSRF rejection', async () => {
    let called = 0;
    const blockedUrls = [
      ['http://enrich.example.com/v1', 'INSECURE_WEBHOOK_URL'],
      ['not-a-url', 'INVALID_WEBHOOK_URL'],
      ['https://user:pass@enrich.example.com/v1', 'INVALID_WEBHOOK_URL'],
      ['https://localhost/enrich', 'SSRF_BLOCKED'],
      ['https://sub.localhost/enrich', 'SSRF_BLOCKED'],
      ['https://127.0.0.1/enrich', 'SSRF_BLOCKED'],
      ['https://[::1]/enrich', 'SSRF_BLOCKED'],
      ['https://[::ffff:127.0.0.1]/enrich', 'SSRF_BLOCKED'],
      ['https://10.0.0.8/enrich', 'SSRF_BLOCKED'],
      ['https://172.16.12.4/enrich', 'SSRF_BLOCKED'],
      ['https://192.168.1.25/enrich', 'SSRF_BLOCKED'],
      ['https://169.254.169.254/latest/meta-data/', 'SSRF_BLOCKED'],
      ['https://metadata.google.internal/computeMetadata/v1', 'SSRF_BLOCKED'],
      ['https://service.internal/enrich', 'SSRF_BLOCKED'],
      ['https://2130706433/enrich', 'SSRF_BLOCKED'],
      ['https://0x7f000001/enrich', 'SSRF_BLOCKED'],
    ];

    for (const [endpointUrl, expectedCode] of blockedUrls) {
      assert.throws(
        () =>
          createCustomWebhookEnrichmentAdapter({
            endpointUrl,
            fetchImpl: async () => {
              called += 1;
              return jsonResponse({});
            },
          }),
        (err) => err?.code === expectedCode,
        `expected ${expectedCode} for ${endpointUrl}`,
      );
    }
    assert.equal(called, 0);

    let captured;
    const webhook = createCustomWebhookEnrichmentAdapter({
      endpointUrl: 'https://enrich.partner.example/api/lookup',
      apiKey: 'wh-token-99',
      fieldMap: {
        industry: 'account.vertical',
        employee_count: 'account.headcount',
        hq_region: 'account.hq',
        funding_stage: 'account.stage',
        summary: 'account.blurb',
        linkedin_url: 'social.linkedin',
        title: '__proto__.polluted',
      },
      fetchImpl: async (url, init) => {
        captured = { url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) };
        return jsonResponse({
          account: {
            vertical: 'Healthcare & Life Sciences',
            headcount: 1450,
            hq: 'Boston, MA',
            stage: 'Series D',
            blurb: 'Clinical diagnostics platform for regional hospital groups.',
          },
          social: { linkedin: 'https://www.linkedin.com/company/helix-dx' },
        });
      },
    });
    assert.equal(webhook.name, 'webhook');

    const out = await webhook.lookup({ domain: 'helixdx.com', name: 'Helix DX' });
    assert.deepEqual(captured, {
      url: 'https://enrich.partner.example/api/lookup',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer wh-token-99',
      },
      body: { domain: 'helixdx.com', email: null, name: 'Helix DX' },
    });
    assert.deepEqual(out, {
      industry: 'Healthcare & Life Sciences',
      employee_count: 1450,
      employee_band: '1001-5000',
      hq_region: 'Boston, MA',
      funding_stage: 'Series D',
      summary: 'Clinical diagnostics platform for regional hospital groups.',
      linkedin_url: 'https://www.linkedin.com/company/helix-dx',
    });
  });

  it('resolveEnrichmentProvidersFromPolicy respects provider_order and skips unconfigured or unsafe providers cleanly', () => {
    const policy = {
      org_id: 'org_v24',
      auto_enrich_on_create: true,
      auto_enrich_on_capture: true,
      refresh_after_days: 30,
      provider_order: ['clearbit', 'apollo', 'pdl', 'webhook', 'live_domain', 'deterministic'],
      providers_config: {
        clearbit: { enabled: true, credential_ref: 'env:CRM_ENRICH_CLEARBIT_KEY' },
        apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_MISSING_APOLLO_KEY' },
        pdl: { enabled: true, credential_ref: 'env:CRM_ENRICH_PDL_KEY' },
        webhook: {
          enabled: true,
          endpoint_url: 'https://169.254.169.254/latest/meta-data',
          credential_ref: 'env:CRM_ENRICH_WEBHOOK_KEY',
        },
        live_domain: { enabled: true },
        deterministic: { enabled: true },
      },
      updated_by: 'admin',
      updated_at: '2026-12-24T00:00:00.000Z',
    };

    const providers = resolveEnrichmentProvidersFromPolicy(policy, {
      env: {
        CRM_ENRICH_CLEARBIT_KEY: 'cb-live',
        CRM_ENRICH_PDL_KEY: 'pdl-live',
        CRM_ENRICH_WEBHOOK_KEY: 'wh-live',
        DATABASE_URL: 'postgres://must-never-leak',
      },
    });
    assert.deepEqual(
      providers.map((p) => p.name),
      ['clearbit', 'pdl'],
    );

    const exfilBlocked = resolveEnrichmentProvidersFromPolicy(
      {
        ...policy,
        provider_order: ['webhook'],
        providers_config: {
          webhook: {
            enabled: true,
            endpoint_url: 'https://enrich.example.com/hook',
            credential_ref: 'env:DATABASE_URL',
          },
        },
      },
      { env: { DATABASE_URL: 'postgres://must-never-leak' } },
    );
    assert.deepEqual(exfilBlocked, []);

    const withSafeWebhook = resolveEnrichmentProvidersFromPolicy(
      {
        ...policy,
        provider_order: ['webhook', 'apollo', 'clearbit'],
        providers_config: {
          ...policy.providers_config,
          apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' },
          clearbit: { enabled: false, credential_ref: 'env:CRM_ENRICH_CLEARBIT_KEY' },
          webhook: { enabled: true, endpoint_url: 'https://enrich.example.com/hook' },
        },
      },
      { env: { CRM_ENRICH_APOLLO_KEY: 'ap-live', CRM_ENRICH_CLEARBIT_KEY: 'cb-live' } },
    );
    assert.deepEqual(
      withSafeWebhook.map((p) => p.name),
      ['webhook', 'apollo'],
    );

    const missingWebhookCred = resolveEnrichmentProvidersFromPolicy(
      {
        ...policy,
        provider_order: ['webhook'],
        providers_config: {
          webhook: {
            enabled: true,
            endpoint_url: 'https://enrich.example.com/hook',
            credential_ref: 'env:CRM_ENRICH_UNSET_WEBHOOK_TOKEN',
          },
        },
      },
      { env: {} },
    );
    assert.deepEqual(missingWebhookCred, []);
  });

  it('runBatchEnrichment orchestrates policy providers in waterfall order and isolates record failures', async () => {
    const updated = [];
    const memories = [];
    const client = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO public.crm_account_memories')) {
          const row = { id: `mem-${memories.length + 1}`, summary: params[4], details: JSON.parse(params[5]) };
          memories.push(row);
          return { rows: [row] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const records = {
      'rec-1': { id: 'rec-1', name: 'Helios Freight', domain_norm: 'heliosfreight.com', industry: null },
      'rec-2': { id: 'rec-2', name: 'Verve Bio', domain_norm: 'vervebio.com', industry: null },
    };

    const fetchImpl = async (url) => {
      if (String(url).includes('api.apollo.io')) {
        if (String(url).includes('heliosfreight.com')) {
          return jsonResponse({
            organization: {
              industry: 'Cold-Chain Logistics',
              estimated_num_employees: 260,
              city: 'Denver',
              state: 'CO',
              short_description: 'Temperature-controlled regional carrier.',
            },
          });
        }
        return new Response('not found', { status: 404 });
      }
      if (String(url).includes('api.peopledatalabs.com')) {
        return jsonResponse({
          industry: 'Biotechnology',
          size: '51-200',
          summary: 'Therapeutic enzyme engineering startup.',
        });
      }
      return new Response('not found', { status: 404 });
    };

    const batch = await runBatchEnrichment(
      {
        pool: { connect: async () => client },
        repo: {
          getRecord: async (_ctx, _slug, id) => {
            if (!records[id]) throw new Error(`Record ${id} not found`);
            return { record: records[id] };
          },
          updateRecord: async (_ctx, slug, id, patch) => {
            updated.push({ slug, id, patch });
            return { ...records[id], ...patch };
          },
        },
        phase2: {},
        v24: {
          getEnrichmentPolicy: async () => ({
            org_id: 'org_v24',
            auto_enrich_on_create: true,
            auto_enrich_on_capture: true,
            refresh_after_days: 30,
            provider_order: ['apollo', 'pdl', 'deterministic'],
            providers_config: {
              apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' },
              pdl: { enabled: true, credential_ref: 'env:CRM_ENRICH_PDL_KEY' },
              live_domain: { enabled: false },
            },
            updated_by: 'u1',
            updated_at: '2026-12-24T00:00:00.000Z',
          }),
        },
        env: { CRM_ENRICH_APOLLO_KEY: 'ap-test', CRM_ENRICH_PDL_KEY: 'pdl-test' },
        fetchImpl,
      },
      { orgId: 'org_v24', actorId: 'u1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
      'company',
      ['rec-1', 'rec-missing', 'rec-2'],
      { applyFields: true },
    );

    assert.equal(batch.processed, 3);
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.failed, 1);
    assert.equal(batch.results[0].ok, true);
    assert.ok(batch.results[0].sources_used.includes('apollo'));
    assert.equal(batch.results[1].ok, false);
    assert.match(batch.results[1].error, /rec-missing/);
    assert.equal(batch.results[2].ok, true);
    assert.ok(batch.results[2].sources_used.includes('pdl'));
    assert.deepEqual(
      updated.map((u) => [u.id, u.patch.industry]),
      [
        ['rec-1', 'Cold-Chain Logistics'],
        ['rec-2', 'Biotechnology'],
      ],
    );
  });

  it('persists all 10 commercial enrichment fields, writes back company and person fields safely, and resolves connect:/vault: refs', async () => {
    const companyUpdates = [];
    const personUpdates = [];
    const memories = [];
    const client = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO public.crm_account_memories')) {
          const row = { id: `mem-${memories.length + 1}`, summary: params[4], details: JSON.parse(params[5]) };
          memories.push(row);
          return { rows: [row] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const companyRecord = {
      id: 'co-1',
      name: 'Northstar Roasters',
      domain_norm: 'northstarroasters.com',
      industry: null,
      custom_fields: { manual_tag: 'vip', hq_region: 'Portland, OR' },
    };
    const personRecord = {
      id: 'pe-1',
      first_name: 'Maya',
      last_name: 'Lin',
      primary_email_norm: 'maya@northstarroasters.com',
      title: 'Existing Manual Title',
      custom_fields: { note_source: 'event' },
    };

    const fetchImpl = async (url) => {
      if (String(url).includes('/organizations/enrich')) {
        return jsonResponse({
          organization: {
            industry: 'Specialty Coffee',
            estimated_num_employees: 140,
            city: 'Duluth',
            state: 'MN',
            country: 'United States',
            latest_funding_stage: 'Series B',
            short_description: 'Wholesale specialty coffee roaster.',
            linkedin_url: 'https://www.linkedin.com/company/northstar',
            logo_url: 'https://cdn.northstar.example/logo.png',
            sanitized_phone: '+12185550199',
          },
        });
      }
      if (String(url).includes('/people/match')) {
        return jsonResponse({
          person: {
            title: 'VP of Supply Chain',
            headline: 'Leading cold-chain wholesale logistics.',
            linkedin_url: 'https://www.linkedin.com/in/maya-lin',
            phone_numbers: [{ sanitized_number: '+12185550101' }],
            organization: {
              industry: 'Specialty Coffee',
              estimated_num_employees: 140,
              city: 'Duluth',
              state: 'MN',
              country: 'US',
              latest_funding_stage: 'Series B',
              logo_url: 'https://cdn.northstar.example/logo.png',
            },
          },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const policy = {
      org_id: 'org_v24',
      auto_enrich_on_create: true,
      auto_enrich_on_capture: true,
      refresh_after_days: 30,
      provider_order: ['apollo', 'deterministic'],
      providers_config: {
        apollo: { enabled: true, credential_ref: 'connect:apollo/prod' },
        live_domain: { enabled: false },
      },
      updated_by: 'u1',
      updated_at: '2026-12-24T00:00:00.000Z',
    };

    const resolvedAsync = await resolveEnrichmentProvidersFromPolicyAsync(policy, {
      resolveConnectToken: async (ref, orgId) => (ref === 'connect:apollo/prod' && orgId === 'org_v24' ? 'ap-connect-token' : undefined),
      orgId: 'org_v24',
      fetchImpl,
    });
    assert.deepEqual(resolvedAsync.map((p) => p.name), ['apollo']);

    const deps = {
      pool: { connect: async () => client },
      repo: {
        getRecord: async (_ctx, slug) => ({ record: slug === 'company' ? companyRecord : personRecord }),
        updateRecord: async (_ctx, slug, _id, patch) => {
          if (slug === 'company') companyUpdates.push(patch);
          else personUpdates.push(patch);
          return patch;
        },
      },
      phase2: {},
      v24: { getEnrichmentPolicy: async () => policy },
      resolveConnectToken: async (ref) => (ref === 'connect:apollo/prod' ? 'ap-connect-token' : undefined),
      fetchImpl,
    };
    const ctx = { orgId: 'org_v24', actorId: 'u1', actorKind: 'person', sourceKind: 'api', role: 'admin' };

    const compOut = await enrichRecordWithOrgPolicy(deps, ctx, 'company', 'co-1', { apply_fields: true });
    assert.ok(compOut.sources_used.includes('apollo'));
    assert.equal(compOut.commercial_fields.employee_count, 140);
    assert.equal(compOut.commercial_fields.funding_stage, 'Series B');
    assert.equal(compOut.commercial_fields.logo_url, 'https://cdn.northstar.example/logo.png');
    assert.equal(memories[0].details.funding_stage, 'Series B');
    assert.equal(memories[0].details.employee_count, 140);
    assert.equal(companyUpdates[0].industry, 'Specialty Coffee');
    assert.equal(companyUpdates[0].custom_fields.manual_tag, 'vip');
    assert.equal(companyUpdates[0].custom_fields.hq_region, 'Portland, OR');
    assert.equal(companyUpdates[0].custom_fields.employee_band, '51-200');
    assert.equal(companyUpdates[0].custom_fields.employee_count, 140);
    assert.equal(companyUpdates[0].custom_fields.funding_stage, 'Series B');
    assert.equal(companyUpdates[0].custom_fields.logo_url, 'https://cdn.northstar.example/logo.png');

    const personOut = await enrichRecordWithOrgPolicy(deps, ctx, 'person', 'pe-1', { apply_fields: true });
    assert.equal(personOut.commercial_fields.title, 'VP of Supply Chain');
    assert.equal(personOut.commercial_fields.phone, '+12185550101');
    assert.equal(personUpdates[0].title, undefined);
    assert.equal(personUpdates[0].custom_fields.note_source, 'event');
    assert.equal(personUpdates[0].custom_fields.phone, '+12185550101');
    assert.equal(personUpdates[0].custom_fields.linkedin_url, 'https://www.linkedin.com/in/maya-lin');
    assert.equal(personUpdates[0].custom_fields.summary, 'Leading cold-chain wholesale logistics.');

    await enrichRecordWithOrgPolicy(deps, ctx, 'person', 'pe-1', { apply_fields: true, overwrite: true });
    assert.equal(personUpdates[1].title, 'VP of Supply Chain');
  });

  it('searchApolloProspects normalizes redacted mixed_people/api_search payloads without unlocked emails or phones', async () => {
    const calls = [];
    const out = await searchApolloProspects({
      apiKey: 'apollo-byo-key',
      query: {
        q_keywords: 'cold chain',
        person_titles: ['VP Operations', 'Head of Supply Chain'],
        q_organization_domains: ['northstarroasters.com', 'fjordcold.example'],
        page: 1,
        per_page: 10,
      },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) });
        return jsonResponse({
          people: [
            {
              id: 'ap_person_1',
              first_name: 'Elena',
              last_name_obfuscated: 'Va***',
              title: 'VP Operations',
              has_email: true,
              has_direct_phone: 'Yes',
              city: 'Austin',
              state: 'TX',
              country: 'US',
              organization: {
                name: 'Northstar Roasters',
                primary_domain: 'northstarroasters.com',
                industry: 'Food & Beverage',
                estimated_num_employees: 180,
                linkedin_url: 'https://www.linkedin.com/company/northstar',
                logo_url: 'https://cdn.northstar.example/logo.png',
              },
            },
            {
              id: 'ap_person_locked_1',
              first_name: 'Locked',
              last_name_obfuscated: 'Bu***',
              title: 'Director of Supply',
              email: 'email_not_unlocked@domain.com',
              email_status: 'verified',
              has_email: true,
              has_direct_phone: 'Maybe: please request direct dial via people/match endpoint',
              organization: {
                name: 'Mystery Co',
              },
            },
            {
              id: 'ap_person_locked_2',
              first_name: 'Unavailable',
              last_name: null,
              last_name_obfuscated: 'Le***',
              title: 'COO',
              email: 'hidden@fjordcold.example',
              email_status: 'unavailable',
              has_email: false,
              has_direct_phone: 'No',
              organization: {
                name: 'Fjord Cold',
                primary_domain: 'fjordcold.example',
              },
            },
          ],
          pagination: { page: 1, per_page: 10, total_entries: 42, total_pages: 5 },
        });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.apollo.io/api/v1/mixed_people/api_search');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['x-api-key'], 'apollo-byo-key');
    assert.deepEqual(calls[0].body.person_titles, ['VP Operations', 'Head of Supply Chain']);
    assert.deepEqual(calls[0].body.q_organization_domains_list, ['northstarroasters.com', 'fjordcold.example']);
    assert.equal(calls[0].body.q_organization_domains, undefined);
    assert.equal(out.pagination.total_entries, 42);
    assert.equal(out.prospects.length, 3);

    assert.equal(out.prospects[0].apollo_id, 'ap_person_1');
    assert.equal(out.prospects[0].first_name, 'Elena');
    assert.equal(out.prospects[0].last_name, null);
    assert.equal(out.prospects[0].last_name_obfuscated, 'Va***');
    assert.equal(out.prospects[0].full_name, 'Elena Va***');
    assert.equal(out.prospects[0].email, null);
    assert.equal(out.prospects[0].phone, null);
    assert.equal(out.prospects[0].has_email, true);
    assert.equal(out.prospects[0].has_phone, true);
    assert.equal(out.prospects[0].enrichment_required, true);
    assert.equal(out.prospects[0].company.employee_band, '51-200');

    assert.equal(out.prospects[1].email, null, 'email_not_unlocked@domain.com must be stripped to null');
    assert.equal(out.prospects[1].has_email, true);
    assert.equal(out.prospects[1].has_phone, true);
    assert.equal(out.prospects[1].enrichment_required, true);
    assert.equal(
      out.prospects[1].company?.domain,
      null,
      'email_not_unlocked@domain.com must not pollute company.domain with domain.com',
    );

    assert.equal(out.prospects[2].email, null, 'email_status=unavailable must strip email to null');
    assert.equal(out.prospects[2].has_email, false);
    assert.equal(out.prospects[2].has_phone, false);
    assert.equal(out.prospects[2].enrichment_required, true);
    assert.equal(out.prospects[2].company?.domain, 'fjordcold.example');

    await assert.rejects(
      () =>
        searchApolloProspects({
          apiKey: 'bad-key',
          query: { q_keywords: 'test' },
          fetchImpl: async () => new Response('unauthorized', { status: 401 }),
        }),
      (err) => err?.code === 'APOLLO_AUTH_FAILED',
    );
  });

  it('enrichApolloProspects uses /people/match for 1 target, enforces webhookUrl for phone reveals, chunks /people/bulk_match in batches of 10, sanitizes emails/phones, and maps errors', async () => {
    // 0. revealPhoneNumber: true without webhookUrl fails closed with APOLLO_PHONE_REVEAL_UNSUPPORTED (0 HTTP calls)
    let rejectedPhoneCalls = 0;
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          revealPhoneNumber: true,
          targets: [{ apollo_id: 'ap_phone_blocked' }],
          fetchImpl: async () => {
            rejectedPhoneCalls += 1;
            return jsonResponse({});
          },
        }),
      (err) => err?.code === 'APOLLO_PHONE_REVEAL_UNSUPPORTED' && err?.status === 422,
    );
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          revealPhoneNumber: true,
          webhookUrl: 'http://hooks.archway.example/apollo',
          targets: [{ apollo_id: 'ap_phone_http' }],
          fetchImpl: async () => {
            rejectedPhoneCalls += 1;
            return jsonResponse({});
          },
        }),
      (err) => err?.code === 'INSECURE_WEBHOOK_URL' && err?.status === 422,
    );
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          revealPhoneNumber: true,
          webhookUrl: 'https://127.0.0.1/apollo',
          targets: [{ apollo_id: 'ap_phone_ssrf' }],
          fetchImpl: async () => {
            rejectedPhoneCalls += 1;
            return jsonResponse({});
          },
        }),
      (err) => err?.code === 'SSRF_BLOCKED' && err?.status === 422,
    );
    assert.equal(rejectedPhoneCalls, 0, 'invalid phone-reveal calls must fail closed before calling Apollo');

    // 1. Single target with explicit HTTPS webhookUrl -> POST /people/match sends webhook_url
    const singleCalls = [];
    const singleOut = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      revealPersonalEmails: false,
      revealPhoneNumber: true,
      webhookUrl: 'https://hooks.archway.example/apollo-phone',
      targets: [
        {
          person_id: '00000000-0000-4000-8000-000000000101',
          apollo_id: 'ap_single_1',
          first_name: 'Maya',
          organization_name: 'Fjord Cold',
          domain: 'fjordcold.example',
        },
      ],
      fetchImpl: async (url, init) => {
        singleCalls.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) });
        return jsonResponse({
          credits_consumed: 2,
          person: {
            id: 'ap_single_1',
            first_name: 'Maya',
            last_name: 'Chen',
            title: 'VP Operations',
            email: 'Maya.Chen@FjordCold.example',
            email_status: 'verified',
            linkedin_url: 'https://www.linkedin.com/in/maya-chen',
            phone_numbers: [{ sanitized_number: '+14155550199' }, { raw_number: '+14155550199' }],
            city: 'Seattle',
            state: 'WA',
            country: 'US',
          },
        });
      },
    });

    assert.equal(singleCalls.length, 1);
    assert.equal(singleCalls[0].url, 'https://api.apollo.io/api/v1/people/match');
    assert.equal(singleCalls[0].method, 'POST');
    assert.equal(singleCalls[0].headers['x-api-key'], 'apollo-enrich-key');
    assert.deepEqual(singleCalls[0].body, {
      id: 'ap_single_1',
      first_name: 'Maya',
      organization_name: 'Fjord Cold',
      domain: 'fjordcold.example',
      reveal_personal_emails: false,
      reveal_phone_number: true,
      webhook_url: 'https://hooks.archway.example/apollo-phone',
    });
    assert.equal(singleOut.credits_consumed, 2);
    assert.equal(singleOut.matches.length, 1);
    assert.equal(singleOut.matches[0].matched, true);
    assert.equal(singleOut.matches[0].person_id, '00000000-0000-4000-8000-000000000101');
    assert.equal(singleOut.matches[0].last_name, 'Chen');
    assert.equal(singleOut.matches[0].email, 'maya.chen@fjordcold.example');
    assert.deepEqual(singleOut.matches[0].phones, ['+14155550199']);
    assert.equal(singleOut.matches[0].phone, '+14155550199');
    assert.equal(singleOut.matches[0].linkedin_url, 'https://www.linkedin.com/in/maya-chen');

    // 2. 12 targets -> two POST /people/bulk_match chunks (10 + 2), omitting webhook_url when revealPhoneNumber is false
    const bulkCalls = [];
    const twelveTargets = Array.from({ length: 12 }, (_, idx) => ({
      person_id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      apollo_id: `ap_bulk_${idx + 1}`,
      first_name: `Lead${idx + 1}`,
      domain: 'fjordcold.example',
    }));
    const bulkOut = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      revealPersonalEmails: true,
      revealPhoneNumber: false,
      targets: twelveTargets,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        bulkCalls.push({ url: String(url), method: init.method, headers: init.headers, body });
        return jsonResponse({
          credits_consumed: body.details.length,
          matches: body.details.map((d) => {
            if (d.id === 'ap_bulk_2') return null;
            if (d.id === 'ap_bulk_3') {
              return {
                id: d.id,
                first_name: d.first_name,
                email: 'email_not_unlocked@domain.com',
                email_status: 'unavailable',
              };
            }
            return {
              id: d.id,
              first_name: d.first_name,
              last_name: 'Verified',
              email: `${d.id}@fjordcold.example`,
              email_status: 'verified',
            };
          }),
        });
      },
    });

    assert.equal(bulkCalls.length, 2);
    assert.equal(bulkCalls[0].url, 'https://api.apollo.io/api/v1/people/bulk_match');
    assert.equal(bulkCalls[0].body.details.length, 10);
    assert.equal(bulkCalls[0].body.reveal_personal_emails, true);
    assert.equal(bulkCalls[0].body.reveal_phone_number, false);
    assert.equal(bulkCalls[0].body.webhook_url, undefined);
    assert.equal(bulkCalls[1].url, 'https://api.apollo.io/api/v1/people/bulk_match');
    assert.equal(bulkCalls[1].body.details.length, 2);
    assert.equal(bulkOut.credits_consumed, 12);
    assert.equal(bulkOut.matches.length, 12);
    assert.equal(bulkOut.matches[0].email, 'ap_bulk_1@fjordcold.example');
    assert.equal(bulkOut.matches[1].matched, false);
    assert.equal(bulkOut.matches[1].email, null);
    assert.equal(bulkOut.matches[2].email, null, 'locked placeholder email must be stripped on enrich too');
    assert.equal(bulkOut.matches[11].email, 'ap_bulk_12@fjordcold.example');

    // 3. Error mapping: 429 -> APOLLO_RATE_LIMITED, 500 -> APOLLO_ENRICH_FAILED, timeout -> APOLLO_ENRICH_TIMEOUT
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          targets: [{ apollo_id: 'ap_rate' }],
          fetchImpl: async () => new Response('too many requests', { status: 429 }),
        }),
      (err) => err?.code === 'APOLLO_RATE_LIMITED' && err?.status === 429,
    );
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          targets: [{ apollo_id: 'ap_err' }],
          fetchImpl: async () => new Response('boom', { status: 500 }),
        }),
      (err) => err?.code === 'APOLLO_ENRICH_FAILED' && err?.status === 502,
    );
    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          targets: [{ apollo_id: 'ap_slow' }],
          timeoutMs: 25,
          fetchImpl: async (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        }),
      (err) => err?.code === 'APOLLO_ENRICH_TIMEOUT' && err?.status === 504,
    );
  });

  it('enrichApolloProspects prevents cross-person corruption on bulk_match length mismatches, wrong IDs, and claimed entries', async () => {
    // 1. Classic length-mismatch regression: [ap_1, ap_2, ap_3] vs [match(ap_1), match(ap_3)]
    const mismatchOut = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-1', apollo_id: 'ap_1', first_name: 'One' },
        { person_id: 'p-2', apollo_id: 'ap_2', first_name: 'Two' },
        { person_id: 'p-3', apollo_id: 'ap_3', first_name: 'Three' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          credits_consumed: 2,
          matches: [
            { id: 'ap_1', first_name: 'One', last_name: 'Alpha', email: 'one@fjordcold.example', email_status: 'verified' },
            { id: 'ap_3', first_name: 'Three', last_name: 'Gamma', email: 'three@fjordcold.example', email_status: 'verified' },
          ],
        }),
    });
    assert.equal(mismatchOut.matches.length, 3);
    assert.equal(mismatchOut.matches[0].person_id, 'p-1');
    assert.equal(mismatchOut.matches[0].matched, true);
    assert.equal(mismatchOut.matches[0].email, 'one@fjordcold.example');
    assert.equal(mismatchOut.matches[1].person_id, 'p-2');
    assert.equal(mismatchOut.matches[1].matched, false, 'ap_2 must stay unresolved instead of inheriting ap_3 email');
    assert.equal(mismatchOut.matches[1].email, null);
    assert.equal(mismatchOut.matches[2].person_id, 'p-3');
    assert.equal(mismatchOut.matches[2].matched, true);
    assert.equal(mismatchOut.matches[2].email, 'three@fjordcold.example');

    // 2. Same-length response with mismatched apollo_id must NOT fall back positionally
    const wrongIdSameLen = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-1', apollo_id: 'ap_1', first_name: 'One' },
        { person_id: 'p-2', apollo_id: 'ap_2', first_name: 'Two' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          matches: [
            { id: 'ap_1', email: 'one@fjordcold.example', email_status: 'verified' },
            { id: 'ap_999', email: 'stranger@other.example', email_status: 'verified' },
          ],
        }),
    });
    assert.equal(wrongIdSameLen.matches[0].email, 'one@fjordcold.example');
    assert.equal(wrongIdSameLen.matches[1].matched, false);
    assert.equal(wrongIdSameLen.matches[1].email, null);

    // 3. Length mismatch without apollo_id matches ONLY unclaimed email / LinkedIn URL (never positional)
    const noIdMismatch = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-alice', first_name: 'Alice', domain: 'alice.example' },
        { person_id: 'p-bob', linkedin_url: 'https://linkedin.com/in/bob-smith/' },
        { person_id: 'p-carol', email: 'CAROL@carol.example' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          matches: [
            { id: 'ap_carol', first_name: 'Carol', email: 'carol@carol.example', email_status: 'verified' },
            {
              id: 'ap_bob',
              first_name: 'Bob',
              email: 'bob@bob.example',
              email_status: 'verified',
              linkedin_url: 'https://www.linkedin.com/in/Bob-Smith?trk=public',
            },
          ],
        }),
    });
    assert.equal(noIdMismatch.matches[0].matched, false, 'Alice has no matching id/email/linkedin on length mismatch');
    assert.equal(noIdMismatch.matches[0].email, null);
    assert.equal(noIdMismatch.matches[1].email, 'bob@bob.example');
    assert.equal(noIdMismatch.matches[2].email, 'carol@carol.example');

    // 4. Same-length mixed targets: positional fallback skips rawMatches[i] already claimed by another target's apollo_id
    const mixedClaimed = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-noid', first_name: 'Alice', domain: 'alice.example' },
        { person_id: 'p-withid', apollo_id: 'ap_claimed', first_name: 'Bob' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          matches: [
            { id: 'ap_claimed', first_name: 'Bob', email: 'bob@bob.example', email_status: 'verified' },
            { id: 'ap_alice', first_name: 'Alice', email: 'alice@alice.example', email_status: 'verified' },
          ],
        }),
    });
    assert.equal(mixedClaimed.matches[1].email, 'bob@bob.example');
    assert.equal(
      mixedClaimed.matches[0].email,
      null,
      'rawMatches[0] was claimed by ap_claimed so positional fallback must not corrupt p-noid',
    );

    // 5. Same-length targets without strong identity keys do NOT fall back positionally;
    //    full first+last name + business domain matches safely even out of order.
    const positionalRejected = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-a', first_name: 'Alice', domain: 'alice.example' },
        { person_id: 'p-b', first_name: 'Bob', domain: 'bob.example' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          matches: [
            { id: 'ap_a', first_name: 'Alice', email: 'alice@alice.example', email_status: 'verified' },
            { id: 'ap_b', first_name: 'Bob', email: 'bob@bob.example', email_status: 'verified' },
          ],
        }),
    });
    assert.equal(positionalRejected.matches[0].matched, false);
    assert.equal(positionalRejected.matches[0].disposition, 'unresolved');
    assert.equal(positionalRejected.matches[0].email, null);
    assert.equal(positionalRejected.matches[1].matched, false);
    assert.equal(positionalRejected.matches[1].disposition, 'unresolved');
    assert.equal(positionalRejected.matches[1].email, null);

    const compositeSafe = await enrichApolloProspects({
      apiKey: 'apollo-enrich-key',
      targets: [
        { person_id: 'p-a', first_name: 'Alice', last_name: 'Ng', domain: 'alice.example' },
        { person_id: 'p-b', first_name: 'Bob', last_name: 'Silva', domain: 'bob.example' },
      ],
      fetchImpl: async () =>
        jsonResponse({
          matches: [
            { id: 'ap_b', first_name: 'Bob', last_name: 'Silva', email: 'bob@bob.example', email_status: 'verified' },
            { id: 'ap_a', first_name: 'Alice', last_name: 'Ng', email: 'alice@alice.example', email_status: 'verified' },
          ],
        }),
    });
    assert.equal(compositeSafe.matches[0].matched, true);
    assert.equal(compositeSafe.matches[0].disposition, 'verified');
    assert.equal(compositeSafe.matches[0].email, 'alice@alice.example');
    assert.equal(compositeSafe.matches[1].matched, true);
    assert.equal(compositeSafe.matches[1].disposition, 'verified');
    assert.equal(compositeSafe.matches[1].email, 'bob@bob.example');
  });

  it('enrichApolloProspects invokes onChunk after each completed chunk and attaches partial progress on mid-batch 429', async () => {
    const chunkEvents = [];
    const targets = Array.from({ length: 12 }, (_, idx) => ({
      person_id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      apollo_id: `ap_partial_${idx + 1}`,
      first_name: `Lead${idx + 1}`,
    }));
    let callCount = 0;

    await assert.rejects(
      () =>
        enrichApolloProspects({
          apiKey: 'apollo-enrich-key',
          targets,
          onChunk: async (event) => {
            chunkEvents.push(event);
          },
          fetchImpl: async (_url, init) => {
            callCount += 1;
            const body = JSON.parse(init.body);
            if (callCount === 2) {
              return new Response('rate limit', { status: 429 });
            }
            return jsonResponse({
              credits_consumed: body.details.length,
              matches: body.details.map((d) => ({
                id: d.id,
                first_name: d.first_name,
                email: `${d.id}@fjordcold.example`,
                email_status: 'verified',
              })),
            });
          },
        }),
      (err) => {
        assert.equal(err?.code, 'APOLLO_RATE_LIMITED');
        assert.equal(err?.status, 429);
        assert.equal(err?.details?.partial, true);
        assert.equal(err?.details?.completed_chunks, 1);
        assert.equal(err?.details?.total_chunks, 2);
        assert.equal(err?.details?.failed_chunk_index, 1);
        assert.equal(err?.details?.credits_consumed, 10);
        assert.equal(err?.details?.completed_matches?.length, 10);
        return true;
      },
    );

    assert.equal(chunkEvents.length, 1);
    assert.equal(chunkEvents[0].chunk_index, 0);
    assert.equal(chunkEvents[0].total_chunks, 2);
    assert.equal(chunkEvents[0].matches.length, 10);
    assert.equal(chunkEvents[0].credits_consumed, 10);
  });

  it('resolveApolloApiKeyFromPolicy requires org enablement and credential_ref with no global env fallback', async () => {
    const basePolicy = {
      org_id: 'org_isolated',
      auto_enrich_on_capture: true,
      refresh_after_days: 30,
      provider_order: ['live_domain', 'deterministic'],
      providers_config: {},
      updated_at: new Date().toISOString(),
    };
    const envWithGlobalKey = { CRM_ENRICH_APOLLO_KEY: 'global-secret-must-not-leak' };

    assert.equal(
      await resolveApolloApiKeyFromPolicy(basePolicy, { env: envWithGlobalKey }),
      undefined,
      'unconfigured org must not inherit global CRM_ENRICH_APOLLO_KEY',
    );
    assert.equal(
      await resolveApolloApiKeyFromPolicy(
        {
          ...basePolicy,
          providers_config: { apollo: { enabled: false, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' } },
        },
        { env: envWithGlobalKey },
      ),
      undefined,
      'disabled Apollo provider must return undefined',
    );
    assert.equal(
      await resolveApolloApiKeyFromPolicy(
        {
          ...basePolicy,
          providers_config: { apollo: { enabled: true } },
        },
        { env: envWithGlobalKey },
      ),
      undefined,
      'enabled Apollo without credential_ref must not fall back to global env key',
    );
    assert.equal(
      await resolveApolloApiKeyFromPolicy(
        {
          ...basePolicy,
          providers_config: { apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' } },
        },
        { env: envWithGlobalKey },
      ),
      'global-secret-must-not-leak',
      'enabled Apollo with explicit credential_ref resolves cleanly',
    );
  });
});

describe('Relationship intelligence and warm-intro graph', () => {
  const NOW = Date.parse('2026-12-24T12:00:00.000Z');
  const daysAgo = (days, extraHours = 0) =>
    new Date(NOW - days * 86_400_000 - extraHours * 3_600_000).toISOString();

  it('classifyRelationshipTier enforces exact score thresholds', () => {
    assert.equal(classifyRelationshipTier(100), 'very_strong');
    assert.equal(classifyRelationshipTier(80), 'very_strong');
    assert.equal(classifyRelationshipTier(79), 'strong');
    assert.equal(classifyRelationshipTier(60), 'strong');
    assert.equal(classifyRelationshipTier(59), 'warm');
    assert.equal(classifyRelationshipTier(35), 'warm');
    assert.equal(classifyRelationshipTier(34), 'weak');
    assert.equal(classifyRelationshipTier(15), 'weak');
    assert.equal(classifyRelationshipTier(14), 'cold');
    assert.equal(classifyRelationshipTier(0), 'cold');
    assert.equal(classifyRelationshipTier(Number.NaN), 'cold');
  });

  it('computes empty interaction baseline cleanly', () => {
    const out = computeRelationshipScore([], NOW);
    assert.deepEqual(out, {
      score: 0,
      tier: 'cold',
      emails_sent: 0,
      emails_received: 0,
      meetings_count: 0,
      calls_count: 0,
      touch_count: 0,
      median_reply_hours: null,
      response_rate_bps: null,
      last_interaction_at: null,
      last_inbound_at: null,
      last_outbound_at: null,
      strongest_actor_id: null,
      strongest_actor_score: 0,
      team_connections: [],
      trend: 'steady',
    });
  });

  it('applies exponential recency decay (~30-day half-life) and bidirectional bonus', () => {
    const today = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(1) },
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(1) },
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(1) },
      ],
      NOW,
    );
    const thirtyDaysOld = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(31) },
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(31) },
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(31) },
      ],
      NOW,
    );
    const ninetyDaysOld = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(91) },
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(91) },
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(91) },
      ],
      NOW,
    );

    assert.ok(today.score > thirtyDaysOld.score, `expected ${today.score} > ${thirtyDaysOld.score}`);
    assert.ok(thirtyDaysOld.score > ninetyDaysOld.score, `expected ${thirtyDaysOld.score} > ${ninetyDaysOld.score}`);
    assert.ok(today.score >= 60);
    assert.ok(ninetyDaysOld.score < 35);

    const oneWayOutbound = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(2) },
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(1) },
      ],
      NOW,
    );
    const oneWayInbound = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(2) },
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(1) },
      ],
      NOW,
    );
    const twoWay = computeRelationshipScore(
      [
        { actor_id: 'rep-a', kind: 'email', direction: 'outbound', occurred_at: daysAgo(2) },
        { actor_id: 'rep-a', kind: 'email', direction: 'inbound', occurred_at: daysAgo(1) },
      ],
      NOW,
    );

    assert.ok(twoWay.score > oneWayOutbound.score, `two-way (${twoWay.score}) must beat one-way outbound (${oneWayOutbound.score})`);
    assert.ok(twoWay.score > oneWayInbound.score, `two-way (${twoWay.score}) must beat one-way inbound (${oneWayInbound.score})`);
  });

  it('calculates median inbound-to-outbound reply hours, 30d trend, and warm-intro actor ranking', () => {
    const rich = computeRelationshipScore(
      [
        { actor_id: 'rep-bob', kind: 'email', direction: 'outbound', occurred_at: daysAgo(42) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(10, 6) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(10, 4) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(6, 12) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(6, 6) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(2, 10) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(2, 0) },
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(3) },
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(1) },
        { actor_id: 'rep-carol', kind: 'call', direction: 'call', occurred_at: daysAgo(4) },
      ],
      NOW,
    );

    assert.equal(rich.emails_received, 3);
    assert.equal(rich.emails_sent, 4);
    assert.equal(rich.meetings_count, 2);
    assert.equal(rich.calls_count, 1);
    assert.equal(rich.median_reply_hours, 6);
    assert.equal(rich.trend, 'rising');
    assert.ok(rich.score >= 80, `expected very_strong score, got ${rich.score}`);
    assert.equal(rich.tier, 'very_strong');
    assert.equal(rich.strongest_actor_id, 'rep-alice');
    assert.equal(rich.team_connections[0].actor_id, 'rep-alice');
    assert.equal(rich.team_connections[1].actor_id, 'rep-carol');
    assert.equal(rich.team_connections[2].actor_id, 'rep-bob');
    assert.equal(rich.strongest_actor_score, rich.team_connections[0].score);

    const evenReplies = computeRelationshipScore(
      [
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(5, 5) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(5, 3) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(2, 8) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(2, 2) },
      ],
      NOW,
    );
    assert.equal(evenReplies.median_reply_hours, 4);

    const cooling = computeRelationshipScore(
      [
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(45) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: daysAgo(40) },
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: daysAgo(39) },
      ],
      NOW,
    );
    assert.equal(cooling.trend, 'cooling');

    const steady = computeRelationshipScore(
      [
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(45) },
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: daysAgo(10) },
      ],
      NOW,
    );
    assert.equal(steady.trend, 'steady');
  });

  it('recomputeOrgRelationshipScores reads 1-RTT snapshot, rolls person interactions up to parent companies, and upserts via v24', async () => {
    const companyId = '11111111-1111-4111-8111-111111111111';
    const personId1 = '22222222-2222-4222-8222-222222222221';
    const personId2 = '22222222-2222-4222-8222-222222222222';
    const bookingTs = daysAgo(2);

    const executedSql = [];
    const client = {
      query: async (sql) => {
        executedSql.push(sql);
        if (sql.includes('crm_companies') && sql.includes('crm_bookings')) {
          return {
            rows: [
              {
                payload: {
                  companies: [{ id: companyId, owner_id: 'rep-alice' }],
                  people: [
                    { id: personId1, company_id: companyId, owner_id: 'rep-alice' },
                    { id: personId2, company_id: companyId, owner_id: 'rep-bob' },
                  ],
                  activities: [
                    {
                      object_slug: 'person',
                      record_id: personId1,
                      kind: 'email',
                      summary: 'Email from maya@northstar.com: Pricing review',
                      actor_kind: 'sync',
                      actor_id: 'alice@archway.example',
                      occurred_at: daysAgo(4, 3),
                      direction: 'inbound',
                      mailbox_owner_id: 'rep-alice',
                    },
                    {
                      object_slug: 'person',
                      record_id: personId1,
                      kind: 'email',
                      summary: 'Email to maya@northstar.com: Re: Pricing review',
                      actor_kind: 'sync',
                      actor_id: 'alice@archway.example',
                      occurred_at: daysAgo(4, 1),
                      direction: 'outbound',
                      mailbox_owner_id: 'rep-alice',
                    },
                    {
                      object_slug: 'person',
                      record_id: personId1,
                      kind: 'meeting',
                      summary: 'Booked 30m meeting with rep-alice (UTC)',
                      actor_kind: 'person',
                      actor_id: 'maya@northstar.com',
                      occurred_at: bookingTs,
                    },
                    {
                      object_slug: 'person',
                      record_id: personId2,
                      kind: 'call',
                      summary: 'Discovery call with procurement',
                      actor_kind: 'person',
                      actor_id: 'rep-bob',
                      occurred_at: daysAgo(5),
                    },
                    {
                      object_slug: 'company',
                      record_id: companyId,
                      kind: 'meeting',
                      summary: 'Executive QBR with leadership',
                      actor_kind: 'person',
                      actor_id: 'rep-alice',
                      occurred_at: daysAgo(1),
                    },
                  ],
                  bookings: [
                    {
                      person_id: personId1,
                      company_id: companyId,
                      host_owner_id: 'rep-alice',
                      slot_start_at: bookingTs,
                      status: 'confirmed',
                    },
                  ],
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };

    const upsertedBatches = [];
    const v24Mock = {
      upsertRelationshipScores: async (_ctx, rows) => {
        upsertedBatches.push(rows);
        return rows.length;
      },
      listRelationshipScores: async () =>
        upsertedBatches
          .flat()
          .map((row, idx) => ({
            id: `rel-${idx + 1}`,
            ...row,
            computed_at: new Date(NOW).toISOString(),
          }))
          .sort((a, b) => b.score - a.score),
    };

    const res = await recomputeOrgRelationshipScores(
      { connect: async () => client },
      v24Mock,
      { orgId: 'org_v24', actorId: 'system', actorKind: 'flow', sourceKind: 'flow', role: 'admin' },
      { nowMs: NOW, limit: 100 },
    );

    assert.equal(res.companies_scored, 1);
    assert.equal(res.people_scored, 2);
    assert.equal(upsertedBatches.length, 1);
    assert.equal(executedSql.filter((s) => s.includes('crm_companies')).length, 1);

    const rows = upsertedBatches[0];
    const companyRow = rows.find((r) => r.object_slug === 'company' && r.record_id === companyId);
    const person1Row = rows.find((r) => r.object_slug === 'person' && r.record_id === personId1);
    const person2Row = rows.find((r) => r.object_slug === 'person' && r.record_id === personId2);

    assert.ok(companyRow);
    assert.ok(person1Row);
    assert.ok(person2Row);

    assert.equal(person1Row.meetings_count, 1, 'booking mirror activity must not double-count');
    assert.equal(person1Row.emails_received, 1);
    assert.equal(person1Row.emails_sent, 1);
    assert.equal(person1Row.median_reply_hours, 2);
    assert.equal(person1Row.strongest_actor_id, 'rep-alice');

    assert.equal(person2Row.calls_count, 1);
    assert.equal(person2Row.strongest_actor_id, 'rep-bob');

    assert.equal(companyRow.meetings_count, 2, '1 rolled-up booking + 1 direct company meeting');
    assert.equal(companyRow.calls_count, 1, 'rolled up from person2');
    assert.equal(companyRow.emails_sent, 1, 'rolled up from person1');
    assert.equal(companyRow.emails_received, 1, 'rolled up from person1');
    assert.equal(companyRow.strongest_actor_id, 'rep-alice');
    assert.deepEqual(
      companyRow.team_connections.map((c) => c.actor_id),
      ['rep-alice', 'rep-bob'],
    );
    assert.ok(companyRow.score > person1Row.score);
    assert.ok(companyRow.score > person2Row.score);
    assert.equal(res.top_relationships[0].record_id, companyId);
  });
});
