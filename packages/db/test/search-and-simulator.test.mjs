import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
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
