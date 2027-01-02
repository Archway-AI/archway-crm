import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { askArtifactChartSchema, askArtifactTableSchema } from '@archwayai/crm-contracts';
import { computePipelineSummaryFromDeals } from '@archwayai/crm-db';
import { runAskV24 } from '../dist/ask-v24-engine.js';
import { askRevenueAgent, buildGroundedContextIndex, runGroundedAskDeterministic } from '../dist/revenue-agent-ask.js';

const uuid = (n) => `0198c0de-9900-7000-8000-${String(n).padStart(12, '0')}`;

const CTX = {
  orgId: 'org_r9_ask_unit',
  actorId: 'usr_founder',
  actorKind: 'person',
  sourceKind: 'ui',
  role: 'admin',
};

function createEmptyMockPool() {
  return {
    async connect() {
      return {
        async query() {
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  };
}

function baseSnapshot(overrides = {}) {
  return {
    deals: [],
    rottingDeals: [],
    pendingQuotes: [],
    openTasks: [],
    people: [],
    companies: [],
    inboxThreads: [],
    activeCadences: [],
    recentActivities: [],
    forecastSummary: null,
    focusedRecord: null,
    ...overrides,
  };
}

describe('Round 9 P0-3: Ask whole-pipeline aggregation, currency isolation, and retrieval failure handling', () => {
  it('reports exact $104,000 total, 41 deals, and $100,000 largest deal even when only first 40 deals are sampled', async () => {
    const first40 = Array.from({ length: 40 }, (_, i) => ({
      id: uuid(i + 1),
      title: `Small Deal ${i + 1}`,
      stage_slug: 'qualification',
      stage_name: 'Qualification',
      status: 'open',
      amount_cents: 10_000, // $100
      currency: 'USD',
      probability_bps: 2500,
    }));
    const megaDeal = {
      id: uuid(41),
      title: 'Enterprise Mega Deal',
      stage_slug: 'proposal',
      stage_name: 'Proposal',
      status: 'open',
      amount_cents: 10_000_000, // $100,000
      currency: 'USD',
      probability_bps: 5000,
    };
    const all41 = [...first40, megaDeal];
    const authoritativeSummary = computePipelineSummaryFromDeals(all41, {
      status: 'open',
      sampledRecords: 40,
    });
    assert.equal(authoritativeSummary.completeness.authoritative, true);
    assert.equal(authoritativeSummary.openDealCount, 41);
    assert.equal(authoritativeSummary.byCurrency[0].total_cents, 10_400_000);
    assert.equal(authoritativeSummary.byCurrency[0].max_deal_cents, 10_000_000);
    assert.equal(authoritativeSummary.byCurrency[0].max_deal_id, megaDeal.id);

    // Snapshot carries ONLY the bounded 40-row narrative sample + authoritative SQL summary.
    const snap = baseSnapshot({
      deals: first40,
      pipelineSummary: authoritativeSummary,
    });

    const v1 = runGroundedAskDeterministic({ question: 'What is our total open pipeline and largest deal?' }, snap);
    assert.match(v1.answer_markdown, /41 open deals worth \$104,000/);
    assert.match(v1.answer_markdown, /Enterprise Mega Deal.*\$100,000/);
    assert.doesNotMatch(v1.answer_markdown, /40 open deals worth \$4,000/);
    assert.ok(v1.citations.some((c) => c.id === megaDeal.id), 'off-page largest deal must be grounded and cited');

    const { validIndex, contextJson } = buildGroundedContextIndex(snap);
    assert.ok(validIndex.has(megaDeal.id));
    const parsedCtx = JSON.parse(contextJson);
    assert.equal(parsedCtx.totals.open_deals, 41);
    assert.equal(parsedCtx.totals.open_pipeline, '$104,000');

    const v24 = await runAskV24(
      { pool: createEmptyMockPool(), env: {} },
      CTX,
      { question: 'Give me our pipeline breakdown and largest deals', snapshot: snap },
    );
    assert.match(v24.answer_markdown, /41 open deals worth \$104,000/);
    assert.match(v24.answer_markdown, /Enterprise Mega Deal.*\$100,000/);
    assert.match(v24.answer_markdown, /Proposal: \$100,000 \(1 deal\)/);
    assert.match(v24.answer_markdown, /Qualification: \$4,000 \(40 deals\)/);
    const dealsTable = v24.artifacts.find((a) => a.id === 'art_deals_table');
    assert.ok(dealsTable);
    assert.doesNotThrow(() => askArtifactTableSchema.parse(dealsTable));
    assert.equal(dealsTable.rows[0].title, 'Enterprise Mega Deal');
    assert.equal(dealsTable.rows[0].amount_cents, 10_000_000);
    assert.equal(dealsTable.rows[0].currency, 'USD');
  });

  it('refuses to present a truncated 40-row page as the whole pipeline when nextCursor is present without SQL summary', async () => {
    const first40 = Array.from({ length: 40 }, (_, i) => ({
      id: uuid(100 + i),
      title: `Page1 Deal ${i + 1}`,
      stage_slug: 'proposal',
      status: 'open',
      amount_cents: 10_000,
      currency: 'USD',
      probability_bps: 5000,
    }));
    const truncatedSummary = computePipelineSummaryFromDeals(first40, {
      status: 'open',
      nextCursor: { id: uuid(139) },
    });
    assert.equal(truncatedSummary.completeness.authoritative, false);
    assert.equal(truncatedSummary.completeness.truncated, true);

    const snap = baseSnapshot({
      deals: first40,
      pipelineSummary: truncatedSummary,
      dealsTruncated: true,
    });

    const v1 = runGroundedAskDeterministic({ question: 'Pipeline summary' }, snap);
    assert.match(v1.answer_markdown, /Unable to calculate complete pipeline totals/i);
    assert.doesNotMatch(v1.answer_markdown, /40 open deals worth \$4,000/);

    const v24 = await runAskV24(
      { pool: createEmptyMockPool(), env: {} },
      CTX,
      { question: 'Pipeline breakdown', snapshot: snap },
    );
    assert.match(v24.answer_markdown, /Unable to calculate complete pipeline totals/i);
    assert.doesNotMatch(v24.answer_markdown, /\$4,000/);
    assert.equal(v24.artifacts.find((a) => a.id === 'art_pipeline_chart'), undefined);
  });

  it('never adds JPY minor units to USD cents in summary, stage breakdown, or chart artifacts', async () => {
    const jpyDeal = {
      id: uuid(201),
      title: 'Tokyo Expansion',
      stage_slug: 'proposal',
      stage_name: 'Proposal',
      status: 'open',
      amount_cents: 25_000, // ¥25,000 JPY (0 decimals)
      currency: 'JPY',
      probability_bps: 5000,
    };
    const usdDeal = {
      id: uuid(202),
      title: 'Austin Pilot',
      stage_slug: 'proposal',
      stage_name: 'Proposal',
      status: 'open',
      amount_cents: 10_000, // $100 USD (2 decimals)
      currency: 'USD',
      probability_bps: 5000,
    };
    const kwdDeal = {
      id: uuid(203),
      title: 'Kuwait Renewal',
      stage_slug: 'proposal',
      stage_name: 'Proposal',
      status: 'open',
      amount_cents: 1_250, // KWD 1.250 (3 decimals)
      currency: 'KWD',
      probability_bps: 5000,
    };

    const twoDealSnap = baseSnapshot({ deals: [jpyDeal, usdDeal] });
    const v1 = runGroundedAskDeterministic({ question: 'Pipeline summary by stage' }, twoDealSnap);
    assert.match(v1.answer_markdown, /¥25,000 \+ \$100|\$100 \+ ¥25,000/);
    assert.doesNotMatch(v1.answer_markdown, /\$350/);
    assert.doesNotMatch(v1.answer_markdown, /¥250\b/);

    const v24 = await runAskV24(
      { pool: createEmptyMockPool(), env: {} },
      CTX,
      { question: 'Pipeline breakdown by stage', snapshot: twoDealSnap },
    );
    assert.match(v24.answer_markdown, /Proposal: ¥25,000 \+ \$100 \(2 deals\)|Proposal: \$100 \+ ¥25,000 \(2 deals\)/);
    assert.doesNotMatch(v24.answer_markdown, /\$350/);
    assert.doesNotMatch(v24.answer_markdown, /¥250\b/);

    const chart = v24.artifacts.find((a) => a.id === 'art_pipeline_chart');
    assert.ok(chart && chart.kind === 'chart');
    assert.doesNotThrow(() => askArtifactChartSchema.parse(chart));
    assert.equal(chart.series.length, 2);
    const jpyBar = chart.series.find((s) => s.label === 'Proposal (JPY)');
    const usdBar = chart.series.find((s) => s.label === 'Proposal (USD)');
    assert.ok(jpyBar && usdBar, JSON.stringify(chart.series));
    assert.equal(jpyBar.value, 25_000);
    assert.equal(jpyBar.secondary_value, 1);
    assert.equal(usdBar.value, 10_000);
    assert.equal(usdBar.secondary_value, 1);

    const table = v24.artifacts.find((a) => a.id === 'art_deals_table');
    assert.ok(table && table.kind === 'table');
    assert.equal(table.rows.find((r) => r.id === jpyDeal.id)?.currency, 'JPY');
    assert.equal(table.rows.find((r) => r.id === usdDeal.id)?.currency, 'USD');

    // Also verify 3-decimal KWD alongside JPY and USD
    const threeCur = await runAskV24(
      { pool: createEmptyMockPool(), env: {} },
      CTX,
      { question: 'Pipeline breakdown', snapshot: baseSnapshot({ deals: [jpyDeal, usdDeal, kwdDeal] }) },
    );
    assert.match(threeCur.answer_markdown, /¥25,000/);
    assert.match(threeCur.answer_markdown, /\$100/);
    assert.match(threeCur.answer_markdown, /KWD 1\.250/);
    assert.doesNotMatch(threeCur.answer_markdown, /\$362|\$350/);
  });

  it('surfaces explicit unavailability on deal retrieval failure instead of reporting $0 (even with LLM configured)', async () => {
    const snap = baseSnapshot({
      deals: [],
      pipelineSummary: null,
      dataUnavailable: {
        deals: 'Unable to calculate pipeline totals because deal data could not be retrieved.',
      },
    });
    const fakeAi = {
      provider: 'openai_compatible',
      model: 'mock',
      configured: true,
      async completeJson() {
        throw new Error('LLM should not be called to fabricate $0 when deal data is unavailable');
      },
    };

    const v1 = await askRevenueAgent(fakeAi, { question: 'What is our total pipeline?' }, snap);
    assert.equal(v1.data_unavailable, true);
    assert.match(v1.answer_markdown, /Unable to calculate pipeline totals because deal data could not be retrieved/i);
    assert.doesNotMatch(v1.answer_markdown, /0 open deals|\$0/);

    const v24 = await runAskV24(
      { pool: createEmptyMockPool(), aiClient: fakeAi, env: {} },
      CTX,
      { question: 'Show pipeline breakdown', snapshot: snap },
    );
    assert.equal(v24.data_unavailable, true);
    assert.match(v24.answer_markdown, /Unable to calculate pipeline totals because deal data could not be retrieved/i);
    assert.doesNotMatch(v24.answer_markdown, /0 open deals|\$0/);
    assert.equal(v24.artifacts.find((a) => a.id === 'art_pipeline_chart'), undefined);
  });
});
