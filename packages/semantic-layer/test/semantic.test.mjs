import assert from 'node:assert/strict';
import test from 'node:test';
import { CRM_DUCKDB_REVENUE_SQL, CRM_REVENUE_GROUP } from '../dist/index.js';

test('CRM_REVENUE_GROUP satisfies Archway Semantic Layer v3 conventions & additivity rules', () => {
  assert.equal(CRM_REVENUE_GROUP.schema, 'archway.semantic-layer.group.v3');
  assert.equal(CRM_REVENUE_GROUP.name, 'crm_revenue');
  assert.equal(CRM_REVENUE_GROUP.holdsPlatformClaims, false);
  assert.deepEqual(CRM_REVENUE_GROUP.grain, { temporal: 'daily', entity: 'merchant' });

  const measures = Object.values(CRM_REVENUE_GROUP.measures);
  assert.ok(measures.length >= 10);

  for (const m of measures) {
    assert.equal(m.basis, 'business', `${m.name} must use business basis`);
    assert.ok(m.sourcePlatforms.includes('archway_crm'), `${m.name} missing sourcePlatform`);
    assert.ok(m.tags.length > 0, `${m.name} missing tags`);
    if (m.type === 'ratio_bps') {
      assert.equal(m.additivity, 'non-additive');
      assert.deepEqual(m.additiveOver, []);
    }
    if (m.additivity === 'semi-additive') {
      assert.ok(!m.additiveOver.includes('date'), `${m.name} semi-additive measure must not sum over date`);
    }
  }

  assert.match(CRM_DUCKDB_REVENUE_SQL, /open_pipeline_cents/);
  assert.match(CRM_DUCKDB_REVENUE_SQL, /weighted_pipeline_cents/);
});

test('unconverted deal money requires recomputing from rows across dates or pipelines', () => {
  const measures = CRM_REVENUE_GROUP.measures;
  for (const name of ['open_pipeline_cents', 'weighted_pipeline_cents', 'closed_won_revenue_cents']) {
    const metric = measures[name];
    assert.equal(metric.rollupStrategy, 'recompute', name);
    assert.equal(metric.additivity, 'non-additive', name);
    assert.deepEqual(metric.additiveOver, [], name);
    assert.ok(CRM_DUCKDB_REVENUE_SQL.includes(metric.formula + ' AS ' + name));
  }
  assert.equal(measures.deals_won.rollupStrategy, 'sum');
  assert.deepEqual(measures.deals_won.additiveOver, ['date', 'pipeline']);
});
