import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CrmWave6Repository,
  computeDeterministicEmbedding,
  computeHybridRrfRanking,
  cosineSimilarity,
} from '../dist/search.js';

describe('@archwayai/crm-db Hybrid Search RRF & Semantic Vectorizer', () => {
  it('ranks conceptually related CRM deals and transcripts via RRF even with partial lexical overlap', () => {
    const candidates = [
      {
        object_slug: 'deal',
        record_id: 'd1',
        href: '/records/deal/d1',
        title: 'Northstar Q2 Wholesale Rollout',
        subtitle: 'Northstar Roasters · proposal · $48,000',
        snippet: 'Cold chain regional delivery and wholesale pallet rollout',
        searchableText: 'Northstar Q2 Wholesale Rollout cold chain regional delivery pallet quote net-30',
        ftsScore: 0.72,
        trigramScore: 0.45,
        metadata: { amount_cents: 4800000 },
      },
      {
        object_slug: 'activity',
        record_id: 'a1',
        href: '/records/deal/d2',
        title: 'Legal & security review email',
        subtitle: 'email · deal · maya',
        snippet: 'Looping in procurement for SOC 2 and W-9 vendor onboarding',
        searchableText: 'Looping in procurement for SOC 2 security questionnaire W-9 vendor onboarding MSA redlines',
        ftsScore: 0,
        trigramScore: 0.08,
        metadata: { kind: 'email' },
      },
      {
        object_slug: 'company',
        record_id: 'c1',
        href: '/records/company/c1',
        title: 'Pacific Roasters Collective',
        subtitle: 'pacificroasters.com · Specialty Coffee',
        snippet: 'Specialty Coffee distributor',
        searchableText: 'Pacific Roasters Collective specialty coffee distributor',
        ftsScore: 0,
        trigramScore: 0.05,
        metadata: {},
      },
    ];

    const res = computeHybridRrfRanking('wholesale logistics quote', candidates, 5);
    assert.ok(res.hits.length >= 1);
    assert.equal(res.hits[0].record_id, 'd1');
    assert.ok(res.hits[0].match_signals.includes('fts'));
    assert.ok(res.hits[0].match_signals.includes('semantic'));

    // Concept expansion matches procurement/legal/SOC2 activity even with zero FTS/trigram overlap
    const legalRes = computeHybridRrfRanking('legal compliance', candidates, 5);
    assert.ok(legalRes.hits.some((h) => h.record_id === 'a1' && h.match_signals.includes('semantic')));
  });

  it('produces L2-normalized deterministic vectors with high self-similarity', () => {
    const a = computeDeterministicEmbedding('net-45 discount pricing quote');
    const b = computeDeterministicEmbedding('pricing proposal discount concession');
    const c = computeDeterministicEmbedding('completely unrelated zebra astronomy');
    assert.ok(cosineSimilarity(a, a) > 0.99);
    assert.ok(cosineSimilarity(a, b) > cosineSimilarity(a, c));
  });
});

it('hybrid search preserves exact known cents before masking and omits uncertain amounts', async () => {
  const cases = [
    ['deal', 'GBP', 123456, ' · GBP 1,234.56'],
    ['quote', 'EUR', 1, ' · EUR 0.01'],
    ['quote', 'USD', 0, ' · USD 0.00'],
    ['deal', 'USD', Number.MAX_SAFE_INTEGER, ' · USD 90,071,992,547,409.91'],
    ['deal', 'USD', Number.MAX_SAFE_INTEGER + 1, ''],
    ['quote', 'USD', null, ''],
    ['deal', null, 4234, ''],
    ['quote', 'ZZZ', 4234, ''],
    ['quote', 'JPY', 4234, ' · JPY 4,234'],
    ['deal', 'KWD', 4234, ' · KWD 4.234'],
    ['company', 'USD', 4234, ''],
  ];
  const rows = cases.map(([slug, currency, cents], i) => ({
    object_slug: slug, record_id: String(i), title: 'North', href: '/records/deal/d1',
    subtitle: 'North · proposal', snippet: 'North', searchable_text: 'North', fts_score: 1, trgm_score: 1,
    metadata_json: { currency, [slug === 'quote' ? 'total_cents' : 'amount_cents']: cents },
  }));
  const client = {
    async query(sql) { return { rows: sql.includes('deal_rows AS') ? rows : [] }; },
    release() {},
  };
  const repo = new CrmWave6Repository({ connect: async () => client });
  const { hits } = await repo.hybridSearch({ orgId: 'sample' }, { query: 'North' });
  assert.equal(hits.length, rows.length);
  for (const hit of hits) {
    const i = Number(hit.record_id);
    assert.equal(hit.subtitle, rows[i].subtitle + cases[i][3]);
  }
});

describe('CrmWave6Repository hasHybridDefinerHelper resilience and EXECUTE privilege probe', () => {
  const sampleRow = {
    object_slug: 'company',
    record_id: 'c1',
    href: '/records/company/c1',
    title: 'Helios Cloud',
    subtitle: 'helios.example',
    snippet: 'Helios Cloud',
    searchable_text: 'Helios Cloud',
    fts_score: 0.9,
    trgm_score: 0.9,
    metadata_json: { domain_norm: 'helios.example', owner_id: 'rep_1' },
  };

  it('does not cache false on transient probe errors and upgrades to definer once probe succeeds', async () => {
    let probeAttempts = 0;
    const searchSqlModes = [];
    const client = {
      async query(sql) {
        if (sql.includes('to_regprocedure')) {
          assert.match(sql, /has_function_privilege\s*\(\s*current_user\s*,\s*fn_oid\s*,\s*'EXECUTE'\s*\)/i);
          probeAttempts += 1;
          if (probeAttempts === 1) {
            throw new Error('transient connection reset');
          }
          return { rows: [{ available: true }] };
        }
        if (sql.includes('company_rows AS')) {
          searchSqlModes.push(sql.includes('crm_hybrid_search_candidate_ids') ? 'definer' : 'indexed');
          return { rows: [sampleRow] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const repo = new CrmWave6Repository({ connect: async () => client });
    const ctx = { orgId: 'org_probe', actorId: 'admin_1', role: 'admin' };

    // 1st call: transient error during probe falls back to 'indexed' without caching false.
    const r1 = await repo.hybridSearch(ctx, { query: 'Helios', objectSlugs: ['company'] });
    assert.equal(r1.hits.length, 1);
    assert.equal(probeAttempts, 1);
    assert.deepEqual(searchSqlModes, ['indexed']);

    // 2nd call: retries probe, sees available=true, uses 'definer', and caches true.
    const r2 = await repo.hybridSearch(ctx, { query: 'Helios', objectSlugs: ['company'] });
    assert.equal(r2.hits.length, 1);
    assert.equal(probeAttempts, 2);
    assert.deepEqual(searchSqlModes, ['indexed', 'definer']);

    // 3rd call: uses cached true without re-probing.
    const r3 = await repo.hybridSearch(ctx, { query: 'Helios', objectSlugs: ['company'] });
    assert.equal(r3.hits.length, 1);
    assert.equal(probeAttempts, 2);
    assert.deepEqual(searchSqlModes, ['indexed', 'definer', 'definer']);
  });

  it('falls back to indexed when current_user lacks EXECUTE privilege instead of throwing 42501', async () => {
    let probeAttempts = 0;
    const searchSqlModes = [];
    const client = {
      async query(sql) {
        if (sql.includes('to_regprocedure')) {
          assert.match(sql, /has_function_privilege\s*\(\s*current_user\s*,\s*fn_oid\s*,\s*'EXECUTE'\s*\)/i);
          probeAttempts += 1;
          return { rows: [{ available: false }] };
        }
        if (sql.includes('crm_hybrid_search_candidate_ids')) {
          const err = new Error('permission denied for function crm_hybrid_search_candidate_ids');
          err.code = '42501';
          throw err;
        }
        if (sql.includes('company_rows AS')) {
          searchSqlModes.push('indexed');
          return { rows: [sampleRow] };
        }
        return { rows: [] };
      },
      release() {},
    };

    const repo = new CrmWave6Repository({ connect: async () => client });
    const ctx = { orgId: 'org_noexec', actorId: 'admin_1', role: 'admin' };

    const r1 = await repo.hybridSearch(ctx, { query: 'Helios', objectSlugs: ['company'] });
    assert.equal(r1.hits.length, 1);
    assert.equal(probeAttempts, 1);
    assert.deepEqual(searchSqlModes, ['indexed']);

    // Clean available=false result is cached so subsequent calls go straight to indexed.
    const r2 = await repo.hybridSearch(ctx, { query: 'Helios', objectSlugs: ['company'] });
    assert.equal(r2.hits.length, 1);
    assert.equal(probeAttempts, 1);
    assert.deepEqual(searchSqlModes, ['indexed', 'indexed']);
  });
});
