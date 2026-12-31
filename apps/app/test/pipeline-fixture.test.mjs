import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedDealBoard } from './directory-refresh.browser.mjs';
import { DEMO_DEALS, getDemoPipelineBoard, getDemoTodayBriefing } from '../src/lib/demo-data.ts';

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

test('Today and Pipeline count all open deals and subtotal only the stated currency', () => {
  const board = getDemoPipelineBoard();
  const { summary } = getDemoTodayBriefing();
  const open = DEMO_DEALS.filter(deal => deal.pipeline_slug === board.pipeline.slug && deal.status === 'open');
  const priced = open.filter(deal => deal.currency === board.totals.currency);
  assert.ok(priced.length > 0 && priced.length < open.length);
  const raw = priced.reduce((sum, deal) => sum + deal.amount_cents, 0);
  const weighted = priced.reduce((sum, deal) => sum + deal.weighted_cents, 0);
  assert.equal(board.totals.dealCount, open.length);
  assert.equal(board.totals.rawCents, raw);
  assert.equal(board.totals.weightedCents, weighted);
  assert.equal(summary.openDealsCount, open.length);
  assert.equal(summary.currency, board.totals.currency);
  assert.equal(summary.openPipelineCents, raw);
  assert.equal(summary.weightedPipelineCents, weighted);
});
