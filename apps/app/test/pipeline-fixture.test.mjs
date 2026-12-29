import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedDealBoard } from './directory-refresh.browser.mjs';
import { getDemoPipelineBoard } from '../src/lib/demo-data.ts';

test('the browser fixture adds a closed loss without changing any open sample deal', () => {
  const before = getDemoPipelineBoard();
  const original = structuredClone(before);
  const board = closedDealBoard();
  const stages = board.columns.map(column => column.stage.slug);
  assert.equal(new Set(stages).size, stages.length);
  const losses = board.columns.find(column => column.stage.slug === 'closed_lost');
  assert.equal(losses.stage.stage_category, 'lost');
  assert.equal(losses.deals.length, 1);
  const [lost] = losses.deals;
  assert.equal(lost.status, 'lost');
  assert.equal(lost.title, 'Lost example');
  const deals = board.columns.flatMap(column => column.deals);
  assert.equal(new Set(deals.map(deal => deal.id)).size, deals.length);
  assert.equal(board.totals.dealCount, deals.length);
  assert.equal(board.totals.rawCents, original.totals.rawCents + lost.amount_cents);
  assert.deepEqual(getDemoPipelineBoard(), original);
});
