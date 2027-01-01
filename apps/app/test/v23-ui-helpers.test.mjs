import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const {
  KnowledgeSkillsPanel,
  asId,
  asRows,
  buildVirtualFilePath,
  crmSend,
  extractSkillRunPrompt,
  formatFileScopeLabel,
  stableInitialJsonKey,
} = require('../src/components/KnowledgeSkillsPanel.tsx');
const { formatRelativeTime } = require('../src/lib/format.ts');
const {
  GovernancePoliciesPanel,
  POLICY_CHANNELS,
  POLICY_DOMAINS,
  connectorDraftProblem,
  formatDeletedAge,
  formatPolicyLevel,
  parsePolicyMatrix,
} = require('../src/components/GovernancePoliciesPanel.tsx');
const {
  CAPTURE_MODES,
  CaptureRulesStudioPanel, FormulaFields,
  formatCaptureModeLabel,
  validateFormulaSyntaxPreview,
} = require('../src/components/CaptureRulesStudioPanel.tsx');
const {
  MeetingPrepBrief,
  MeetingPrepPanel,
  formatAttendeeWarmthBadge,
  formatPrepCorrectionCount,
  parseMeetingPrep,
} = require('../src/components/MeetingPrepPanel.tsx');

const render = (component, props) => renderToStaticMarkup(createElement(component, props));

describe('Knowledge and skills helpers', () => {
  it('labels scopes', () => {
    const labels = { workspace: 'Workspace', user: 'Personal', personal: 'Personal', system: 'System', shared_team: 'Shared Team', '': 'Unknown' };
    for (const [scope, label] of Object.entries(labels)) assert.equal(formatFileScopeLabel(scope), label);
  });

  it('builds a path that stays inside its folder', () => {
    assert.equal(buildVirtualFilePath('knowledge', 'workspace', 'Pricing & Terms'), 'knowledge/workspace/pricing-terms.md');
    assert.equal(buildVirtualFilePath('skills', 'user', 'Café-recap.md'), 'skills/user/cafe-recap.md');
    assert.equal(buildVirtualFilePath('skills', 'user', '../../system/x'), 'skills/user/system-x.md');
    assert.equal(buildVirtualFilePath('knowledge', 'user', ' // '), 'knowledge/user/untitled.md');
  });

  it('names the skill and its path in the prompt', () => {
    const prompt = extractSkillRunPrompt('Deal recap', 'skills/system/deal-recap.md');
    assert.match(prompt, /"Deal recap" skill \(skills\/system\/deal-recap\.md\)/);
    assert.match(extractSkillRunPrompt(' ', 'skills/a.md'), /"skills\/a\.md" skill/);
  });

  it('reads rows and ids from loose JSON', () => {
    assert.deepEqual(asRows(undefined, [{ a: 1 }, null]), [{ a: 1 }, {}]);
    assert.deepEqual(asRows({}), []);
    assert.equal(asId(undefined, '', 7), '7');
    assert.equal(asId(null), '');
  });

  it('sends PUT and DELETE and surfaces API errors', async (t) => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push([url, init.method, init.body]);
      return init.method === 'PUT'
        ? Response.json({ ok: true })
        : Response.json({ ok: false, error: { message: 'Owners only' } }, { status: 403 });
    });
    await crmSend('agent/settings', 'PUT', { record_edits: 'ask' });
    await assert.rejects(crmSend('agent/memory/m1', 'DELETE'), /Owners only/);
    assert.deepEqual(calls, [
      ['/api/crm/agent/settings', 'PUT', '{"record_edits":"ask"}'],
      ['/api/crm/agent/memory/m1', 'DELETE', '{}'],
    ]);
  });
});

describe('Governance helpers', () => {
  it('covers four domains and three channels', () => {
    assert.deepEqual(POLICY_DOMAINS.map((d) => d.label), ['Fields and stages', 'Playbooks', 'Connections', 'Archive records']);
    assert.deepEqual(POLICY_CHANNELS.map((c) => c.label), ['In the app', 'By agents', 'By other software']);
  });

  it('labels policy levels', () => {
    assert.equal(formatPolicyLevel('owners_only'), 'Owners only');
    assert.equal(formatPolicyLevel('owners_and_admins'), 'Owners and admins');
    assert.equal(formatPolicyLevel('no_one'), 'No one');
    assert.equal(formatPolicyLevel(''), 'Not set');
  });

  it('reads policies as rows or a nested map and leaves gaps unset', () => {
    const expected = { 'deletion:agents': 'no_one' };
    assert.deepEqual(parsePolicyMatrix({ policies: [{ domain: 'deletion', channel: 'agents', level: 'no_one' }] }), expected);
    assert.deepEqual(parsePolicyMatrix({ policies: { deletion: { agents: 'no_one' } } }), expected);
    assert.deepEqual(parsePolicyMatrix({}), {});
  });

  it('formats the deletion age', () => {
    assert.equal(formatDeletedAge(new Date(Date.now() - 3 * 3_600_000).toISOString()), 'Deleted 3h ago');
    assert.equal(formatDeletedAge(''), 'Deletion date unknown');
  });

  it('keeps recent relative times across UTC year rollover and shows the year for older prior-year dates', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T00:00:10Z') });
    assert.equal(formatRelativeTime('2026-12-31T23:59:50Z'), 'just now');
    assert.equal(formatRelativeTime('2026-12-31T23:50:10Z'), '10m ago');
    assert.equal(formatRelativeTime('2026-12-31T21:00:10Z'), '3h ago');
    assert.equal(formatDeletedAge('2026-12-31T21:00:10Z'), 'Deleted 3h ago');
    assert.equal(formatRelativeTime('2026-12-20T00:00:00Z'), '20 Dec 2026');
  });

  it('accepts only https endpoints and credential references', () => {
    const problem = (over) => connectorDraftProblem({ slug: 'helpdesk', endpointUrl: 'https://mcp.test/mcp', credentialRef: '', ...over });
    for (const credentialRef of ['', 'connect:main/helpdesk', 'env:HELPDESK_TOKEN']) assert.equal(problem({ credentialRef }), null);
    assert.match(problem({ credentialRef: 'sk-live-123' }), /Never paste a raw key/);
    assert.match(problem({ endpointUrl: 'http://mcp.test' }), /https/);
    assert.match(problem({ endpointUrl: 'https://user:pw@mcp.test' }), /Remove the credentials/);
    assert.match(problem({ endpointUrl: 'mcp.test' }), /full https/);
    assert.match(problem({ slug: 'Help Desk' }), /slug/);
  });
});

describe('Capture and formula helpers', () => {
  it('labels the four capture modes', () => {
    assert.deepEqual(CAPTURE_MODES.map((m) => formatCaptureModeLabel(m.id)), [
      'When you write to someone', 'When they answer', 'For every message', 'Never',
    ]);
    assert.equal(formatCaptureModeLabel('custom_mode'), 'Custom Mode');
  });

  it('accepts well-formed expressions', () => {
    const valid = [
      'ROUND(amount_cents / 100, 2)', 'SUM(deals.amount_cents)', '-amount * (1 + rate)', 'now()',
      'if(stage == "won" and not archived, 1, 0)', 'if(stage = "won" AND status != "lost", 1, 0)',
      "a != 'it\\'s' || !b", '1 - -2',
    ];
    for (const expr of valid) assert.equal(validateFormulaSyntaxPreview(expr).ok, true, expr);
  });

  it('rejects malformed expressions with a reason', () => {
    const invalid = {
      '': /Enter an expression/, 'ROUND(a, 2': /missing "\)"/, 'a)': /extra "\)"/, 'a +': /incomplete/, '* a': /value before \*/,
      'a b': /operator before b/, 'f(a,)': /value before "\)"/, '(a, b)': /comma/, '()': /value before "\)"/, 'a; b': /character ";"/,
      '"open': /Close the quoted text/, '1.2.3': /valid number/, '2(3)': /operator before "\("/, 'a ! b': /Unexpected !/,
    };
    for (const [expr, reason] of Object.entries(invalid)) {
      const result = validateFormulaSyntaxPreview(expr);
      assert.equal(result.ok, false, expr);
      assert.match(result.message, reason, expr);
    }
    assert.match(validateFormulaSyntaxPreview(Array(100).fill('1').join('+')).message, /too long/);
    assert.match(validateFormulaSyntaxPreview(`${'('.repeat(30)}1${')'.repeat(30)}`).message, /nested/);
  });
});

describe('Meeting prep helpers', () => {
  it('labels warmth and counts corrections', () => {
    assert.equal(formatAttendeeWarmthBadge('strong'), 'Strong warmth');
    for (const band of [undefined, null, '', 'unknown']) assert.equal(formatAttendeeWarmthBadge(band), 'Warmth unknown');
    assert.equal(formatPrepCorrectionCount(), 'No corrections yet');
    assert.equal(formatPrepCorrectionCount([{}]), '1 correction');
    assert.equal(formatPrepCorrectionCount([{}, {}]), '2 corrections');
  });

  it('counts saved meeting corrections in the response and after a reload', () => {
    const first = { section: 'timing', text: 'Launch in Q2.' };
    const saved = { id: 'p1', user_corrections_json: [first] };
    const reloaded = { ...saved, user_corrections_json: [first, { text: 'Bring the quote.' }] };
    for (const [response, expected] of [
      [saved, '1 correction'],
      [reloaded, '2 corrections'],
      [{ id: 'p1', corrections_json: [first] }, '1 correction'],
    ]) {
      const html = render(MeetingPrepBrief, { prep: parseMeetingPrep(response), busy: null, onCorrect: async () => true });
      assert.ok(html.includes(expected), 'expected ' + expected);
      assert.doesNotMatch(html, /No corrections yet/);
    }
  });

  it('renders a brief without trusting its HTML or links', () => {
    const prep = parseMeetingPrep({
      id: 'p1',
      title: 'Northstar review',
      brief_markdown: '## Goal\n<img src=x onerror=alert(1)>',
      attendees: [{ name: 'Priya', warmth_band: 'fading' }],
      risk_flags: ['No next step', { label: 'Champion left' }],
      talking_points: ['Confirm budget'],
      sources: [{ label: 'Deal', href: '/records/deal/d1' }, { label: 'KB page', href: 'https://kb.test/x' }, 'knowledge/workspace/pricing.md'],
      corrections: [{}],
    });
    const html = render(MeetingPrepBrief, { prep, busy: null, onCorrect: async () => true });
    for (const text of ['Northstar review', 'Priya, Fading warmth', 'No next step', 'Champion left', 'Confirm budget', 'KB page', 'pricing.md', '1 correction']) {
      assert.ok(html.includes(text), text);
    }
    assert.match(html, /href="\/records\/deal\/d1"/);
    assert.doesNotMatch(html, /<img|href="https/);
  });
});

describe('server rendering', () => {
  it('renders Knowledge & Skills with the shared playbook tabs', () => {
    const html = render(KnowledgeSkillsPanel);
    for (const initial of ['Knowledge','Skills','Assistant memory','Playbooks']) {
      const tabs=render(KnowledgeSkillsPanel,{initial});
      assert.match(tabs,new RegExp('<button[^>]*aria-selected="true"[^>]*>'+initial+'</button>'));
      assert.equal(tabs.match(/aria-selected="false"/g)?.length, initial === 'Knowledge' ? 3 : 2);
      if (initial !== 'Knowledge') assert.match(tabs, /<summary>Knowledge settings<\/summary>.*Knowledge/s);
    }
    // The mode is unknown until the first response.
    assert.doesNotMatch(html, /Standalone|Connected/);
  });

  it('renders the four governance panels', () => {
    const html = render(GovernancePoliciesPanel,{bootstrap:{deleted_items:{items:[]}}});
    for (const text of ['Channel governance policy', 'Agents acting for you', 'Other tools', 'Nothing archived yet']) assert.ok(html.includes(text), text);
    assert.match(html, /Archiving always asks first. Archived records can be brought back\./);
  });

  it('renders the capture and rules studio', () => {
    const html = render(CaptureRulesStudioPanel) + render(CaptureRulesStudioPanel,{initial:'Checks'});
    for (const text of ['Mail and meetings', 'Left out lately', 'Add a check']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /Calculated fields/);
    assert.match(render(FormulaFields), /Calculated fields.*<button[^>]*>Add<\/button>/s);
  });

  it('offers a record brief only when a record is given', () => {
    assert.match(render(MeetingPrepPanel, { objectSlug: 'deal', recordId: 'd1' }), /Prepare brief/);
    assert.doesNotMatch(render(MeetingPrepPanel, { compact: true }), /Prepare brief/);
  });

  for (const [link, slug, id] of [
    [{ deal_id: 'd1', person_id: 'p1' }, 'deal', 'd1'],
    [{ deal_id: null, person_id: 'p1' }, 'person', 'p1'],
  ]) {
    it('prepares a booking against the linked ' + slug, (t) => {
      // Static HTML drops event handlers. Keep the real element to exercise its click.
      const jsx = t.mock.method(require('react/jsx-runtime'), 'jsx');
      const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, prep: { id: 'prep' } }));
      const booking = { id: 'b1', guest_name: 'Maya', ...link };
      const html = render(MeetingPrepPanel, { bookingId: booking.id, bookings: [booking], initialPreps: [] });
      assert.match(html, /aria-label="Prepare brief for Maya"/);
      const button = jsx.mock.calls.map(call => call.result).find(el => el.props['aria-label'] === 'Prepare brief for Maya');
      assert.equal(button.props.disabled, false);
      button.props.onClick();
      assert.equal(fetch.mock.calls.length, 1);
      const [path, request] = fetch.mock.calls[0].arguments;
      assert.equal(path, '/api/crm/meetings/prep');
      assert.equal(request.method, 'POST');
      assert.deepEqual(JSON.parse(request.body), { booking_id: 'b1', object_slug: slug, record_id: id });
    });
  }

  it('explains an unlinked booking and keeps a saved brief accessible', () => {
    const bookings = [{ id: 'b1', guest_name: 'Maya', deal_id: null, person_id: null }];
    const html = render(MeetingPrepPanel, { bookingId: 'b1', bookings, initialPreps: [] });
    assert.doesNotMatch(html, /Prepare brief/);
    assert.match(html, /Link a deal or person to prepare a brief/);
    const archive = render(MeetingPrepPanel, { bookings, initialPreps: [{ id: 'p1', booking_id: 'b1' }] });
    assert.match(archive, /aria-label="Open brief for Maya"/);
    assert.doesNotMatch(archive, /Link a deal or person/);
  });

  it('produces a stable initial snapshot key across fresh wrapper objects', () => {
    const preps = [{ id: 'p1', title: 'Discovery' }];
    assert.equal(stableInitialJsonKey('meetings/prep', null), null);
    assert.equal(
      stableInitialJsonKey('meetings/prep', { preps }),
      stableInitialJsonKey('meetings/prep', { preps: [{ id: 'p1', title: 'Discovery' }] }),
    );
    assert.notEqual(
      stableInitialJsonKey('meetings/prep', { preps }),
      stableInitialJsonKey('meetings/prep?object_slug=deal&record_id=d1', { preps }),
    );
    assert.notEqual(
      stableInitialJsonKey('meetings/prep', { preps }),
      stableInitialJsonKey('meetings/prep', { preps: [] }),
    );
    const circular = {};
    circular.self = circular;
    assert.equal(stableInitialJsonKey('meetings/prep', circular), 'meetings/prep\u0000unserializable');
    assert.match(render(MeetingPrepPanel, { compact: true, initialPreps: [] }), /No meeting briefs yet\./);
  });
});
