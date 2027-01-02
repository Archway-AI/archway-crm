import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

test('Inbox counts sequence templates independently of enrollment rows and active totals', () => {
  const { InboxWorkspace } = require('../src/components/InboxWorkspace.tsx');
  const inbox = data => renderToStaticMarkup(createElement(InboxWorkspace, {
    initialData: { ok: true, threads: [], cadences: [{ id: 'a' }, { id: 'b' }], ...data },
  })).replace(/<[^>]*>/g, ' ');
  const template = { slug: 'sample', name: 'Sample', steps_json: [], metrics: { active: 5 } };
  assert.match(inbox({ sequence_templates: [template] }), /Sequences\s*1\b/);
  assert.match(inbox({ sequence_templates: [] }), /Sequences\s*0\b/);
  assert.match(inbox({}), /Sequences\s*–/);
});

test('An empty selection with active enrollments says what the list covers instead of adding a contact', () => {
  const { emptyEnrollmentMessage } = require('../src/components/SequenceTemplatesPanel.tsx');
  const message = emptyEnrollmentMessage(5);
  assert.match(message, /Only people among the latest 100 enrollments across all sequences can be listed here\./);
  assert.match(message, /Anyone active who enrolled earlier is counted but not listed\./);
  assert.match(message, /Under More, Refresh people loads the latest 100 again\./);
  assert.doesNotMatch(message, /Add a contact/);
  assert.match(emptyEnrollmentMessage(0), /Add a contact/);
});

test('An unknown active total does not read as none', () => {
  const { emptyEnrollmentMessage } = require('../src/components/SequenceTemplatesPanel.tsx');
  for (const active of [undefined, null, NaN]) {
    const message = emptyEnrollmentMessage(active);
    assert.match(message, /the active total is unknown/);
    assert.match(message, /latest 100 enrollments across all sequences/);
    assert.doesNotMatch(message, /No people|Add a contact|counted/);
  }
});

test('The sample active total gets no promise that a refresh lists those people', () => {
  const { emptyEnrollmentMessage } = require('../src/components/SequenceTemplatesPanel.tsx');
  const { getPreviewInboxBootstrap } = require('../src/lib/preview-bootstraps.ts');
  const message = emptyEnrollmentMessage(getPreviewInboxBootstrap().sequence_templates[0].metrics.active);
  assert.match(message, /The latest results don’t show the active enrollments\./);
  assert.match(message, /latest 100 enrollments across all sequences/);
  assert.doesNotMatch(message, /choose Refresh people|Add a contact/);
});

test('Your charts distinguishes chart periods from the forecast quarter', () => {
  const { SearchParamsContext } = require('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { ReportsDashboardView } = require('../src/components/ReportsDashboardView.tsx');
  const widget = { slug: 'pipeline', title: 'Pipeline', object_slug: 'deal', widget_type: 'bar',
    metric: 'sum_amount_cents', group_by: 'stage_slug', filter_json: null };
  const initialData = {
    ok: true,
    widgets: [widget],
    widget_results: { pipeline: [{ group_key: 'proposal', value: 500, record_count: 1, currencies: ['USD'] }] },
  };
  const report = tab => renderToStaticMarkup(createElement(SearchParamsContext.Provider,
    { value: new URLSearchParams({ tab }) }, createElement(ReportsDashboardView, { initialData })));
  const charts = report('charts');
  assert.match(charts, /Time sets the forecast and sales summary quarter\. Charts use their own date filters\./);
  assert.match(charts, /Sum of deal amount · All time · USD/);
  assert.match(report('sales'), /All time unless dated/);
});
