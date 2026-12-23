import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Node strips types but does not compile JSX, so the app's own TypeScript compiles these components.
const SRC = new URL('../src/', import.meta.url);
const CONTRACTS = '@archwayai/crm-contracts';
const contractsUrl = import.meta.resolve(CONTRACTS);
registerHooks({
  resolve: (specifier, context, next) => {
    // The contracts package only exports an `import` condition, which require() does not use.
    if (specifier === CONTRACTS) return { url: contractsUrl, format: 'module', shortCircuit: true };
    if (!specifier.startsWith('@/')) return next(specifier, context);
    const url = ['.ts', '.tsx'].map((ext) => new URL(`${specifier.slice(2)}${ext}`, SRC)).find((u) => existsSync(u));
    return { url: url.href, format: 'commonjs', shortCircuit: true };
  },
  load: (url, context, next) => {
    if (!url.startsWith(SRC.href)) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    return { format: 'commonjs', source: outputText, shortCircuit: true };
  },
});

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { isNotifyingStreamFrame } = require('../src/components/NotificationBell.tsx');
const { cadenceStatusTone, hydrateSequenceSteps } = require('../src/components/InboxWorkspace.tsx');
const { WorkerHealthCard, formatWorkerHealthSummary } = require('../src/components/WorkerHealthCard.tsx');

describe('isNotifyingStreamFrame', () => {
  const frame = (event_name) => JSON.stringify({ event_id: 'e1', org_id: 'o1', event_name, properties: {} });

  it('matches the events that can change notifications', () => {
    for (const name of [
      'crm_notification_created',
      'crm_deal_room_comment_posted',
      'crm_deal_won',
      'crm_booking_created',
      'crm_activity_logged',
    ]) {
      assert.equal(isNotifyingStreamFrame(frame(name)), true, name);
    }
  });

  it('ignores other events and malformed frames', () => {
    for (const data of [frame('crm_quote_created'), frame(undefined), 'null', '[]', '{', '', undefined]) {
      assert.equal(isNotifyingStreamFrame(data), false, String(data));
    }
  });
});

describe('hydrateSequenceSteps', () => {
  it('converts days to hours and keeps the step copy', () => {
    const steps_json = [
      { step_number: 1, delay_days: 0, subject: 'Hi {{first_name}}', body_template: 'One' },
      { step_number: 2, delay_days: 3, subject: 'Again', body_template: 'Two' },
    ];
    assert.deepEqual(hydrateSequenceSteps({ steps_json }), [
      { delay_hours: 0, subject: 'Hi {{first_name}}', body_text: 'One', requires_approval: false },
      { delay_hours: 72, subject: 'Again', body_text: 'Two', requires_approval: false },
    ]);
  });
});

describe('cadenceStatusTone', () => {
  it('covers every status the database allows', () => {
    const tones = {
      active: 'crm-pill-ok',
      paused: 'crm-pill-warn',
      completed: 'crm-pill-ok',
      stopped_reply: 'crm-pill-warn',
      stopped_consent: 'crm-pill-warn',
      stopped_deal_closed: 'crm-pill-warn',
      cancelled: 'crm-dim',
    };
    for (const [status, tone] of Object.entries(tones)) assert.equal(cadenceStatusTone(status), tone, status);
  });
});

describe('formatWorkerHealthSummary', () => {
  const NOW = Date.parse('2026-12-23T15:00:00.000Z');
  const heartbeat = (overrides = {}) => ({
    status: 'healthy',
    worker_version: '2.1.0',
    shadow_mode: false,
    last_tick_at: '2026-12-23T14:58:00.000Z',
    webhooks_delivered: 3,
    rotting_escalated: 4,
    mailboxes_polled: 2,
    cadences_advanced: 1,
    last_error: null,
    ...overrides,
  });
  const label = (value) => formatWorkerHealthSummary(value, NOW).label;

  it('reports healthy, degraded, and missing workers', () => {
    assert.equal(label(heartbeat()), 'Healthy');
    assert.equal(label(heartbeat({ status: 'degraded' })), 'Degraded');
    assert.equal(label(null), 'Not yet reported');
  });

  it('does not call a worker healthy after it stops ticking', () => {
    assert.equal(label(heartbeat({ last_tick_at: '2026-12-23T14:45:00.000Z' })), 'Healthy');
    assert.equal(label(heartbeat({ last_tick_at: '2026-12-23T14:44:59.000Z' })), 'Degraded');
  });

  it('flags shadow mode and maps each counter to its metric', () => {
    assert.equal(formatWorkerHealthSummary(heartbeat(), NOW).shadowMode, false);
    const { shadowMode, metrics } = formatWorkerHealthSummary(heartbeat({ shadow_mode: true }), NOW);
    assert.equal(shadowMode, true);
    assert.deepEqual(metrics, [
      { label: 'Cadences Sent', value: 1 },
      { label: 'Mailboxes Polled', value: 2 },
      { label: 'Webhooks Delivered', value: 3 },
      { label: 'Rotting Escalated', value: 4 },
    ]);
  });

  it('server-renders the loading state', () => {
    assert.match(renderToStaticMarkup(createElement(WorkerHealthCard)), /Loading worker status/);
  });
});
