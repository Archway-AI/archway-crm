import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pipelineSum, targetShare, quarterLabel, stageRule } from '../src/lib/format.ts';

test('forecast compares won and committed amounts to target', () => {
  const row = {closed_won_cents: 10, commit_cents: 20, quota_cents: 40};
  assert.equal(targetShare(row), '75.0%');
  assert.equal(targetShare({...row, quota_cents:0}), 'No target set');
  assert.equal(quarterLabel('2027-Q4'), 'October to December 2027');
});

test('each pipeline currency retains its own total', () => {
  const deals = [{currency:'USD', amount_cents:400}, {currency:'EUR', amount_cents:700}];
  assert.equal(pipelineSum(deals, 'amount_cents', 'USD'), '$4 · €7');
  assert.equal(stageRule('Proposal stage requires deal amount >= $5'), 'Deal amount must be at least $5');
});
