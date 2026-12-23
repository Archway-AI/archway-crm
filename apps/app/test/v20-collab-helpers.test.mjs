import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Node strips types but does not compile JSX, so the app's own TypeScript compiles these components.
const SRC = new URL('../src/', import.meta.url);
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith('@/')
      ? { url: new URL(`${specifier.slice(2)}.ts`, SRC).href, format: 'commonjs', shortCircuit: true }
      : next(specifier, context),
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
const { NotificationBell, formatNotificationBadge } = require('../src/components/NotificationBell.tsx');
const {
  STARTER_B2B_SEQUENCE_STEPS,
  SequenceTemplatesPanel,
  slugifySequenceName,
  validateSequenceDraft,
} = require('../src/components/SequenceTemplatesPanel.tsx');

const draft = (overrides = {}) => ({
  name: 'Follow-Up',
  slug: 'follow_up',
  description: '',
  stop_on_reply: true,
  stop_on_deal_close: true,
  steps: [{ delay_days: 0, subject: 'Hi', body_template: 'Hello' }],
  ...overrides,
});
const errorKeys = (value, existing) => Object.keys(validateSequenceDraft(value, existing).errors);
const withStep = (patch) => draft({ steps: [{ ...draft().steps[0], ...patch }] });

describe('formatNotificationBadge', () => {
  it('hides zero and caps at 9+', () => {
    assert.deepEqual([0, -1, NaN, 1, 9, 10, 250].map(formatNotificationBadge), ['', '', '', '1', '9', '9+', '9+']);
  });
});

describe('sequence preset', () => {
  it('has three numbered steps that pass validation and use both variables', () => {
    assert.deepEqual(STARTER_B2B_SEQUENCE_STEPS.map((s) => s.step_number), [1, 2, 3]);
    assert.equal(STARTER_B2B_SEQUENCE_STEPS[0].delay_days, 0);
    assert.deepEqual(errorKeys(draft({ steps: [...STARTER_B2B_SEQUENCE_STEPS] })), []);
    const text = JSON.stringify(STARTER_B2B_SEQUENCE_STEPS);
    assert.deepEqual([...new Set(text.match(/\{\{[^}]+\}\}/g))].sort(), ['{{company_name}}', '{{first_name}}']);
  });
});

describe('slugifySequenceName', () => {
  it('produces slugs that enrollment accepts', () => {
    assert.equal(slugifySequenceName('  Enterprise: Q1 Follow-Up! '), 'enterprise_q1_follow_up');
    assert.equal(slugifySequenceName('3-Step B2B'), 's_3_step_b2b');
    assert.equal(slugifySequenceName('!!!'), '');
    for (const name of ['x'.repeat(100), `${'a'.repeat(62)} b`, '9'.repeat(80)]) {
      assert.match(slugifySequenceName(name), /^[a-z][a-z0-9_]{1,62}$/);
    }
  });
});

describe('validateSequenceDraft', () => {
  it('accepts a complete draft and every limit exactly', () => {
    assert.deepEqual(validateSequenceDraft(draft()), { valid: true, errors: {} });
    assert.deepEqual(errorKeys(withStep({ delay_days: 90, subject: 's'.repeat(200), body_template: 'b'.repeat(8000) })), []);
  });

  it('reports the field that is wrong', () => {
    assert.deepEqual(errorKeys(draft({ name: ' ' })), ['name']);
    assert.deepEqual(errorKeys(draft({ description: 'd'.repeat(1001) })), ['description']);
    for (const slug of ['', 'a', 'Follow', 'follow-up', '1st']) assert.deepEqual(errorKeys(draft({ slug })), ['slug'], slug);
    assert.deepEqual(errorKeys(draft(), ['follow_up']), ['slug']);
    assert.deepEqual(errorKeys(draft({ steps: [] })), ['steps']);
    assert.deepEqual(errorKeys(draft({ steps: Array(11).fill(draft().steps[0]) })), ['steps']);
    for (const delay_days of [NaN, -1, 91, 1.5]) {
      assert.deepEqual(errorKeys(withStep({ delay_days })), ['steps.0.delay_days'], String(delay_days));
    }
    assert.deepEqual(errorKeys(withStep({ subject: '' })), ['steps.0.subject']);
    assert.deepEqual(errorKeys(withStep({ body_template: 'b'.repeat(8001) })), ['steps.0.body_template']);
  });
});

describe('server render', () => {
  it('renders the bell closed and without a badge', () => {
    const html = renderToStaticMarkup(createElement(NotificationBell));
    assert.match(html, /aria-label="Notifications"/);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /role="dialog"/);
  });

  it('renders the sequence panel with the builder collapsed', () => {
    const html = renderToStaticMarkup(createElement(SequenceTemplatesPanel));
    assert.match(html, /Loading sequences/);
    assert.match(html, /<div hidden="">.*Load 3-Step B2B Follow-Up Preset/s);
  });
});
