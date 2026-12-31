import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

const snapshots = [
  {
    snapshot_date: '2026-12-01', deal_id: 'deal_a', title: 'Renewal', amount_cents: '12345',
    currency: 'EUR', probability_bps: 7500, stage_slug: 'proposal', status: 'open',
  },
  {
    snapshot_date: '2026-12-01', deal_id: 'deal_b', title: 'Expansion', amount_cents: '54321',
    currency: 'GBP', probability_bps: 5000, stage_slug: 'qualified', status: 'open',
  },
];

function fixture(deal) {
  let snapshotReads = 0;
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('crm_role_policies')) {
            if (deal instanceof Error) throw deal;
            return { rows: [{
              slug: 'reporters', base_role: 'rep', assigned_actor_ids_json: ['reporter'], rules_json: { deal },
            }] };
          }
          if (sql.includes('crm_pipeline_snapshots')) {
            snapshotReads++;
            return { rows: snapshots };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  const standaloneToken = randomUUID();
  const { app } = createCrmApp({
    repo: { pool }, mail: new SandboxMailTransport(), replySigningSecret: randomUUID(),
    auth: { standaloneToken, defaultOrgId: 'org_reports' },
  });
  const headers = {
    authorization: `Bearer ${standaloneToken}`, 'x-archway-role': 'rep', 'x-archway-actor-id': 'reporter',
  };
  return {
    export: () => app.request('/v1/analytics/snapshots/export.ndjson', { headers }),
    waterfall: () => app.request('/v1/analytics/pipeline-waterfall', {
      headers, method: 'POST', body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-02' }),
    }),
    snapshotReads: () => snapshotReads,
  };
}

for (const [restriction, rule] of [
  ['no deal access', { object_access: { read: false } }],
  ['owned deals', { row_scope: 'owned' }],
  ['team deals', { row_scope: 'team' }],
]) {
  test(`snapshot export and waterfall deny ${restriction} before reading snapshots`, async () => {
    const api = fixture(rule);
    for (const request of [api.export, api.waterfall]) {
      const response = await request();
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'RBAC_OBJECT_FORBIDDEN');
    }
    assert.equal(api.snapshotReads(), 0);
  });
}

test('snapshot reads fail closed when the role policy is unavailable', async () => {
  const api = fixture(new Error('policy unavailable'));
  for (const request of [api.export, api.waterfall]) assert.equal((await request()).status, 500);
  assert.equal(api.snapshotReads(), 0);
});

test('snapshot export removes hidden deal fields and identifiers from every line', async () => {
  const api = fixture({ hidden_fields: ['amount_cents', 'currency', 'probability_bps', 'title', 'id'] });
  const response = await api.export();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.text()).split('\n').map(JSON.parse), [
    { snapshot_date: '2026-12-01', stage_slug: 'proposal', status: 'open' },
    { snapshot_date: '2026-12-01', stage_slug: 'qualified', status: 'open' },
  ]);
});

test('an organization-wide reporter receives the permitted snapshot fields as NDJSON', async () => {
  const response = await fixture({ row_scope: 'all' }).export();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/);
  assert.deepEqual((await response.text()).split('\n').map(JSON.parse), [
    { ...snapshots[0], amount_cents: 12345 },
    { ...snapshots[1], amount_cents: 54321 },
  ]);
});
