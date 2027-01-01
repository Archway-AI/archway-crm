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

test('An empty selection with active enrollments suggests refreshing instead of adding a contact', () => {
  const { emptyEnrollmentMessage } = require('../src/components/SequenceTemplatesPanel.tsx');
  assert.match(emptyEnrollmentMessage(5), /More.*Refresh people/);
  assert.doesNotMatch(emptyEnrollmentMessage(5), /Add a contact/);
  assert.match(emptyEnrollmentMessage(0), /Add a contact/);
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
