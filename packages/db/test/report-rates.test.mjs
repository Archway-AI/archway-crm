import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CrmPhase2Repository } from '../dist/phase2.js';
import { CrmV24Repository } from '../dist/v24-platform.js';

const actor = {orgId:'01944444-1000-7000-8000-000000000001'};
function pool(row) {
  return {connect: async () => ({query: async () => ({rows:[row]}), release() {}})};
}

for (const [base, expected] of [[0,null],[1,0]]) {
  test('revenue rates with denominator ' + base, async () => {
    const repo = new CrmPhase2Repository(pool({deals_won:0, deals_lost:base, quotes_issued:base, quotes_accepted:0}));
    const {measures} = await repo.getRevenueAnalytics(actor);
    assert.equal(measures.win_rate_bps, expected);
    assert.equal(measures.quote_acceptance_rate_bps, expected);
  });

  test('mail rates with denominator ' + base, async () => {
    const repo = new CrmV24Repository(pool({sent:base, opens:base ? 0 : 1}));
    const [row] = await repo.getEmailTrackingStats(actor);
    assert.deepEqual([row.open_rate_pct,row.click_rate_pct,row.reply_rate_pct], [expected,expected,expected]);
  });
}
