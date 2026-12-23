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
const {
  AgentAnswer,
  RevenueAgentDrawer,
  agentScopeLabel,
  askActionRiskTone,
  buildContextualStarters,
  dispatchRevenueAgentAsk,
  parseAskSession,
  sanitizeCitationHref,
} = require('../src/components/RevenueAgentDrawer.tsx');
const {
  AutoCaptureQueueCard,
  captureSourceLabel,
  filterHighConfidenceIds,
  formatCaptureConfidence,
} = require('../src/components/AutoCaptureQueueCard.tsx');
const {
  InboxWorkspace,
  computeSnoozeUntilIso,
  extractDraftMentionPreview,
  matchesInboxTriageFilter,
} = require('../src/components/InboxWorkspace.tsx');

describe('sanitizeCitationHref', () => {
  it('keeps relative page paths', () => {
    for (const href of ['/today', '/records/deal/d1?tab=quotes#q2', '/directory/company']) {
      assert.equal(sanitizeCitationHref(href), href);
    }
  });

  it('sends everything else to /today', () => {
    const blocked = [
      'javascript:alert(1)', 'data:text/html,x', 'https://evil.test/a', 'today', '', undefined,
      '//evil.test', '/\\evil.test', '/\t/evil.test', '/.//evil.test', '/api/auth/sign-out',
    ];
    for (const href of blocked) assert.equal(sanitizeCitationHref(href), '/today', String(href));
  });
});

describe('buildContextualStarters', () => {
  it('returns three distinct starters for each route', () => {
    const paths = ['/today', '/pipeline', '/inbox', '/directory/company', '/records/deal/d1'];
    const sets = paths.map((path) => buildContextualStarters(path));
    for (const starters of sets) assert.equal(new Set(starters).size, 3);
    assert.equal(new Set(sets.map((s) => s.join())).size, paths.length);
  });

  it('names the open record and falls back to the Today starters', () => {
    assert.ok(buildContextualStarters('/records/deal/d1', 'Northstar Q1').every((s) => s.includes('Northstar Q1')));
    assert.deepEqual(buildContextualStarters('/reports'), buildContextualStarters('/today'));
  });
});

describe('Revenue Agent helpers', () => {
  it('warns only for high-risk actions', () => {
    assert.equal(askActionRiskTone('high'), 'crm-pill-warn');
    assert.equal(askActionRiskTone('standard'), 'crm-pill-ok');
  });

  it('labels the record or route scope', () => {
    assert.equal(agentScopeLabel('/records/deal/d1', 'deal', 'Northstar Q1'), 'Scoped to Deal · Northstar Q1');
    assert.equal(agentScopeLabel('/today'), 'Workspace-wide · Today');
  });

  it('dispatches the ask event with its detail', (t) => {
    const target = new EventTarget();
    globalThis.window = target;
    t.after(() => delete globalThis.window);
    let received;
    target.addEventListener('archway-crm:ask-agent', (e) => (received = e.detail));
    dispatchRevenueAgentAsk({ question: 'Why is this at risk?', recordId: 'd1' });
    assert.deepEqual(received, { question: 'Why is this at risk?', recordId: 'd1' });
  });
});

describe('parseAskSession', () => {
  it('reads stored history rows and marks actions that already ran', () => {
    const session = parseAskSession({
      id: 's1',
      question: 'Q',
      answer_markdown: 'A',
      citations_json: [{ title: 'Deal', href: '/records/deal/d1' }],
      proposed_actions_json: [{ id: 'a1', title: 'Log call' }, { id: 'a2', title: 'Add task' }, { id: 'a3', title: 'Email' }],
      executed_actions_json: [
        { action_id: 'a1', mode: 'queue_autopilot', summary: 'Call logged' },
        { action_id: 'a2', status: 'failed' },
      ],
      ai_provider: 'deterministic',
      latency_ms: 12,
    });
    assert.deepEqual(session.actions.map((a) => a.receipt), ['Queued in Autopilot · Call logged', null, null]);
    assert.deepEqual(session.citations, [{ href: '/records/deal/d1', label: 'Deal' }]);
    assert.equal(session.aiMeta.usedLlm, false);
    assert.equal(session.aiMeta.latencyMs, 12);
  });
});

describe('AgentAnswer', () => {
  const render = (markdown) => renderToStaticMarkup(createElement(AgentAnswer, { markdown }));

  it('renders headings, paragraphs, lists, and emphasis', () => {
    const html = render('## Risks\nTwo deals **slipped**.\n\n- One\n- Two\n\n1. Call');
    assert.match(html, /<strong>Risks<\/strong>/);
    assert.match(html, /<p[^>]*>Two deals <strong>slipped<\/strong>\.<\/p>/);
    assert.match(html, /<ul[^>]*><li>One<\/li><li>Two<\/li><\/ul>/);
    assert.match(html, /<ol[^>]*><li>Call<\/li><\/ol>/);
  });

  it('escapes HTML and drops unsafe link targets', () => {
    const html = render('<img src=x onerror=alert(1)> [safe](/pipeline) [bad](javascript:void)');
    assert.doesNotMatch(html, /<img|javascript:/);
    assert.match(html, /href="\/pipeline"/);
    assert.match(html, /bad/);
  });
});

describe('Auto-capture helpers', () => {
  it('formats and clamps confidence', () => {
    for (const [value, text] of [[0.92, '92%'], [0, '0%'], [1.4, '100%'], [-1, '0%'], [NaN, '0%']]) {
      assert.equal(formatCaptureConfidence(value), text);
    }
  });

  it('labels each source', () => {
    const labels = { email: 'Gmail / Email', calendar: 'Calendar', transcript: 'Call Transcript', booking: 'Booking', deal_room: 'Deal Room' };
    for (const [kind, label] of Object.entries(labels)) assert.equal(captureSourceLabel(kind), label);
    assert.equal(captureSourceLabel('web_form'), 'Web Form');
  });

  it('selects pending rows at or above the threshold', () => {
    const items = [
      { id: 'a', confidence: 0.8 },
      { id: 'b', confidence: 0.79, status: 'pending' },
      { id: 'c', confidence: 0.99, status: 'dismissed' },
      { id: 'd', confidence: 0.95, status: 'pending' },
    ];
    assert.deepEqual(filterHighConfidenceIds(items), ['a', 'd']);
    assert.deepEqual(filterHighConfidenceIds(items, 0.9), ['d']);
  });
});

describe('computeSnoozeUntilIso', () => {
  // Local-time constructors keep these independent of the machine's time zone.
  const local = (day, hour) => new Date(2026, 11, day, hour).getTime();
  const iso = (day, hour) => new Date(local(day, hour)).toISOString();

  it('adds two hours or wakes at 9am the next day', () => {
    assert.equal(computeSnoozeUntilIso('2h', local(23, 15)), iso(23, 17));
    assert.equal(computeSnoozeUntilIso('tomorrow_9am', local(23, 15)), iso(24, 9));
  });

  it('always picks a later Monday', () => {
    assert.equal(computeSnoozeUntilIso('next_monday', local(23, 15)), iso(28, 9)); // Wednesday
    assert.equal(computeSnoozeUntilIso('next_monday', local(27, 15)), iso(28, 9)); // Sunday
    assert.equal(computeSnoozeUntilIso('next_monday', local(21, 8)), iso(28, 9)); // Monday
  });
});

describe('matchesInboxTriageFilter', () => {
  it('treats a thread without triage state as open and unassigned', () => {
    assert.equal(matchesInboxTriageFilter({}, 'open'), true);
    assert.equal(matchesInboxTriageFilter({}, 'unassigned'), true);
    assert.equal(matchesInboxTriageFilter({}, 'closed'), false);
    assert.equal(matchesInboxTriageFilter({}, 'all'), true);
    assert.equal(matchesInboxTriageFilter({}, 'nonsense'), false);
  });

  it('matches status, and reopens a thread once its snooze ends', () => {
    const snoozed = (snoozed_until) => ({ triage_state: { status: 'snoozed', snoozed_until } });
    assert.equal(matchesInboxTriageFilter({ triage_state: { status: 'closed' } }, 'closed'), true);
    assert.equal(matchesInboxTriageFilter(snoozed('2999-01-01T00:00:00Z'), 'snoozed'), true);
    assert.equal(matchesInboxTriageFilter(snoozed('2999-01-01T00:00:00Z'), 'open'), false);
    assert.equal(matchesInboxTriageFilter(snoozed('2020-01-01T00:00:00Z'), 'open'), true);
  });

  it('matches assignee and direction', () => {
    const thread = { triage_state: { status: 'open', assignee_actor_id: 'maya' }, latest_direction: 'inbound' };
    assert.equal(matchesInboxTriageFilter(thread, 'unassigned'), false);
    assert.equal(matchesInboxTriageFilter(thread, 'mine', 'maya'), true);
    assert.equal(matchesInboxTriageFilter(thread, 'mine'), false);
    assert.equal(matchesInboxTriageFilter(thread, 'inbound'), true);
    assert.equal(matchesInboxTriageFilter(thread, 'outbound'), false);
  });

  it('finds Deal Room threads by their buyer messages', () => {
    assert.equal(matchesInboxTriageFilter({ messages: [{ summary: 'Hi', actor_kind: 'buyer' }] }, 'deal_room'), true);
    assert.equal(matchesInboxTriageFilter({ messages: [{ actor_kind: 'user' }] }, 'deal_room'), false);
  });
});

describe('extractDraftMentionPreview', () => {
  it('returns unique lowercase handles and skips email addresses', () => {
    assert.deepEqual(extractDraftMentionPreview('Ask @Maya. Then @sam_r and @maya, not bob@acme.com'), ['maya', 'sam_r']);
    assert.deepEqual(extractDraftMentionPreview(''), []);
  });
});

describe('server rendering', () => {
  it('renders the Revenue Agent with its scope and starters', () => {
    const html = renderToStaticMarkup(
      createElement(RevenueAgentDrawer, { pathname: '/records/deal/d1', recordObjectSlug: 'deal', recordId: 'd1', recordTitle: 'Northstar Q1' }),
    );
    assert.match(html, /Scoped to Deal · Northstar Q1/);
    assert.match(html, /What should I do next on Northstar Q1\?/);
    assert.match(html, /Recent Questions/);
  });

  it('renders the auto-capture loading state', () => {
    const html = renderToStaticMarkup(createElement(AutoCaptureQueueCard, { compact: true }));
    assert.match(html, /Zero-Entry Auto-Capture/);
    assert.match(html, /Loading suggestions/);
  });

  it('opens the inbox on the Open filter', () => {
    assert.match(renderToStaticMarkup(createElement(InboxWorkspace)), /aria-pressed="true"[^>]*>Open /);
  });
});
