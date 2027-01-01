import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const render = (component, props) => renderToStaticMarkup(createElement(component, props));

test('AskArtifactChartCard formats mixed JPY + USD stage bars separately without $350 or ¥250', () => {
  const { AskArtifactChartCard } = require('../src/components/AskRichArtifacts.tsx');
  const html = render(AskArtifactChartCard, {
    artifact: {
      id: 'art_pipeline_chart',
      kind: 'chart',
      chart_type: 'bar',
      title: 'Open Pipeline by Stage',
      subtitle: '2 open deals grouped by stage and currency (JPY, USD)',
      unit: 'currency_cents',
      series: [
        { label: 'Proposal (JPY)', value: 25_000, secondary_value: 1, href: '/deals?stage=proposal' },
        { label: 'Proposal (USD)', value: 10_000, secondary_value: 1, href: '/deals?stage=proposal' },
      ],
    },
  });

  assert.match(html, /Proposal \(JPY\)/);
  assert.match(html, /¥25,000/);
  assert.match(html, /Proposal \(USD\)/);
  assert.match(html, /\$100/);
  assert.doesNotMatch(html, /\$350|\$250|¥250/);
});

test('AskArtifactChartCard formats non-USD vertical/line axis ticks and funnel values using ISO-4217 exponents', () => {
  const { AskArtifactChartCard } = require('../src/components/AskRichArtifacts.tsx');

  const funnelHtml = render(AskArtifactChartCard, {
    artifact: {
      id: 'art_jpy_funnel',
      kind: 'chart',
      chart_type: 'funnel',
      title: 'Japan Pipeline Funnel',
      subtitle: '1 open deal grouped by stage · JPY',
      unit: 'currency_cents',
      series: [{ label: 'Proposal (JPY)', value: 25_000, secondary_value: 1 }],
    },
  });
  assert.match(funnelHtml, /¥25,000/);
  assert.match(funnelHtml, /Value \(JPY\)/);
  assert.doesNotMatch(funnelHtml, /Value \(USD\)|¥250|\$250/);

  const lineHtml = render(AskArtifactChartCard, {
    artifact: {
      id: 'art_jpy_line',
      kind: 'chart',
      chart_type: 'line',
      title: 'Monthly Bookings',
      subtitle: 'Revenue · JPY',
      unit: 'currency_cents',
      series: [
        { label: 'Jan', value: 25_000 },
        { label: 'Feb', value: 50_000 },
      ],
    },
  });
  assert.match(lineHtml, /¥25,000/);
  assert.match(lineHtml, /¥50,000/);
  assert.match(lineHtml, /¥50K/);
  assert.doesNotMatch(lineHtml, /\$500|\$250|¥250|Value \(USD\)/);

  const stackedBarHtml = render(AskArtifactChartCard, {
    artifact: {
      id: 'art_jpy_stacked_bar',
      kind: 'chart',
      chart_type: 'stacked_bar',
      title: 'Japan Quarterly Bookings',
      subtitle: 'Pipeline & Won · JPY',
      unit: 'currency_cents',
      series: [
        { label: 'Q1', value: 25_000 },
        { label: 'Q2', value: 40_000 },
      ],
    },
  });
  assert.match(stackedBarHtml, /¥40K/);
  assert.match(stackedBarHtml, /¥20K/);
  assert.match(stackedBarHtml, /¥0/);
  assert.match(stackedBarHtml, /¥25,000/);
  assert.match(stackedBarHtml, /¥40,000/);
  assert.doesNotMatch(stackedBarHtml, /\$|¥250\b|¥400\b|Value \(USD\)/);
});

test('AskArtifactTableCard formats each currency_cents row using its row currency (JPY, USD, KWD)', () => {
  const { AskArtifactTableCard } = require('../src/components/AskRichArtifacts.tsx');
  const html = render(AskArtifactTableCard, {
    artifact: {
      id: 'art_deals_table',
      kind: 'table',
      title: 'Workspace Deals',
      object_slug: 'deal',
      columns: [
        { key: 'title', label: 'Deal', format: 'text' },
        { key: 'amount_cents', label: 'Amount', format: 'currency_cents' },
      ],
      rows: [
        { id: 'd1', title: 'Tokyo Deal', amount_cents: 25_000, currency: 'JPY' },
        { id: 'd2', title: 'Austin Deal', amount_cents: 10_000, currency: 'USD' },
        { id: 'd3', title: 'Kuwait Deal', amount_cents: 1_250, currency: 'KWD' },
      ],
    },
  });

  assert.match(html, /Tokyo Deal.*¥25,000/s);
  assert.match(html, /Austin Deal.*\$100/s);
  assert.match(html, /Kuwait Deal.*KWD 1\.250/s);
  assert.doesNotMatch(html, /\$250|¥250|\$12\.50/);
});
