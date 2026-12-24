import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDeterministicMeetingPrep, generateMeetingPrepBrief } from '../dist/meeting-prep.js';

const base = () => ({
  meeting: { title: 'Acme renewal review', starts_at: '2026-06-16T15:00:00Z', ends_at: '2026-06-16T15:30:00Z', location: 'Zoom' },
  deal: {
    id: 'deal-1',
    title: 'Acme Expansion',
    stage_slug: 'proposal',
    status: 'open',
    amount_cents: '4800000',
    currency: 'USD',
    close_date: '2026-06-30',
    days_in_stage: 21,
    rotting_days: 14,
  },
  company: { id: 'co-1', name: 'Acme Robotics', domain_norm: 'acme.test', industry: 'Robotics', lifecycle_stage: 'customer' },
  attendees: [
    { id: 'p-1', first_name: 'Jordan', last_name: 'Lee', email: 'jordan@acme.test', title: 'VP Ops', committee_role: 'champion', relationship_score: 82 },
    { id: 'p-2', name: 'Sam Ortiz', email: 'sam@acme.test', title: 'CFO', relationship_score: 12 },
    { name: 'Riley Rep', email: 'riley@seller.test', is_internal: true, relationship_score: 0 },
  ],
  recentActivities: [
    { id: 'a-1', kind: 'call', summary: 'Discovery call on rollout plan', occurred_at: '2026-06-02T10:00:00Z' },
    { id: 'a-2', kind: 'email', direction: 'inbound', summary: 'Pricing concern', body_text: 'This is too expensive for us.', occurred_at: '2026-06-10T10:00:00Z' },
  ],
  internalNotes: [{ body_text: 'We can go down to a twelve percent floor if they push hard.', author_name: 'Riley', created_at: '2026-06-11' }],
  knowledge: [
    { id: 'kb-1', title: 'Pricing objections', excerpt: 'Lead with total cost of ownership.', status: 'active', href: 'https://kb.test/pricing' },
    { id: 'kb-2', title: 'Old playbook', excerpt: 'Offer a discount first.', status: 'archived' },
    { id: 'sk-1', title: 'Renewal skill', excerpt: 'Ask about usage.', kind: 'skill', href: 'javascript:alert(1)' },
  ],
});

const healthy = () => ({
  meeting: { title: 'Check-in' },
  deal: { id: 'd', title: 'Calm deal', status: 'open', stage_slug: 'proposal', amount_cents: 100, days_in_stage: 13, rotting_days: 14 },
  attendees: [{ name: 'Bo', email: 'bo@x.test', committee_role: 'economic_buyer', relationship_score: 45 }],
});

const codes = (result) => result.risk_flags.map((flag) => flag.code);
const section = (result, heading) => {
  const part = result.brief_markdown.split('\n\n').find((s) => s.startsWith(`## ${heading}`));
  return part ?? '';
};
const client = (json, seen = []) => ({
  provider: 'anthropic',
  model: 'test-model',
  configured: true,
  async completeJson(req) {
    seen.push(req);
    if (json instanceof Error) throw json;
    return { provider: 'anthropic', model: 'test-model', json, latencyMs: 5 };
  },
});

describe('buildDeterministicMeetingPrep', () => {
  it('grounds the brief in CRM rows', () => {
    const out = buildDeterministicMeetingPrep(base());
    assert.equal(out.title, 'Meeting prep: Acme renewal review');
    assert.match(out.brief_markdown, /When: 2026-06-16 15:00 UTC to 2026-06-16 15:30 UTC/);
    const deal = section(out, 'Deal');
    for (const fact of ['Stage: proposal', 'Amount: $48,000', 'Close date: 2026-06-30', 'Rotting: yes']) {
      assert.ok(deal.includes(fact), fact);
    }
    assert.match(section(out, 'Company'), /Industry: Robotics/);
    assert.match(section(out, 'Attendees'), /\*\*Jordan Lee\*\* \(VP Ops; champion; warmth 82\/100, strong\)/);
    assert.deepEqual(out.ai_meta, { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false });
    assert.deepEqual(buildDeterministicMeetingPrep(base()), out);
  });

  it('raises each risk, and none for a healthy deal', () => {
    const out = buildDeterministicMeetingPrep(base());
    assert.deepEqual(codes(out), ['rotting_sla', 'missing_economic_buyer', 'open_objection', 'low_warmth']);
    assert.match(out.risk_flags[0].message, /21 days against a 14 day SLA/);
    // The colleague scores zero but is on our side.
    assert.match(out.risk_flags[3].message, /Sam Ortiz is cold \(12\/100\)/);
    assert.deepEqual(codes(buildDeterministicMeetingPrep(healthy())), []);
  });

  it('assigns warmth bands at their boundaries', () => {
    const bands = [70, 69, 45, 44, 20, 19, 0, null].map((score) => {
      const input = { ...healthy(), attendees: [{ name: 'Bo', relationship_score: score }] };
      return buildDeterministicMeetingPrep(input).attendees[0].warmth_band;
    });
    assert.deepEqual(bands, ['strong', 'warm', 'warm', 'fading', 'fading', 'cold', 'cold', 'unknown']);
  });

  it('gives three to five specific talking points', () => {
    const rich = buildDeterministicMeetingPrep(base()).talking_points;
    assert.equal(rich.length, 5);
    assert.match(rich[0], /Pricing concern/);
    const bare = buildDeterministicMeetingPrep({ meeting: { title: 'Intro' }, attendees: [] });
    assert.equal(bare.talking_points.length, 3);
    assert.deepEqual(bare.risk_flags, []);
  });

  it('says when a committee economic buyer is not invited', () => {
    const input = { ...base(), buyingCommittee: [{ id: 'p-9', name: 'Dana Kim', committee_role: 'economic_buyer' }] };
    const flag = buildDeterministicMeetingPrep(input).risk_flags.find((f) => f.code === 'missing_economic_buyer');
    assert.deepEqual([flag.severity, flag.message], ['medium', 'Economic buyer Dana Kim is not on the invite.']);
  });

  it('takes a missing attendee role from the buying committee', () => {
    const input = { ...base(), buyingCommittee: [{ id: 'p-2', name: 'Sam Ortiz', committee_role: 'economic_buyer' }] };
    const out = buildDeterministicMeetingPrep(input);
    assert.equal(out.attendees[1].role, 'economic_buyer');
    assert.ok(!codes(out).includes('missing_economic_buyer'));
  });

  it('ignores outbound messages when looking for objections', () => {
    const input = base();
    input.recentActivities[1].direction = 'outbound';
    assert.ok(!codes(buildDeterministicMeetingPrep(input)).includes('open_objection'));
    input.openObjections = [{ summary: 'Security review is not finished' }];
    assert.ok(codes(buildDeterministicMeetingPrep(input)).includes('open_objection'));
  });

  it('labels internal notes as seller-only and keeps them out of talking points', () => {
    const out = buildDeterministicMeetingPrep(base());
    assert.match(section(out, 'Internal team notes (seller-only, do not share)'), /twelve percent floor/);
    assert.ok(!out.talking_points.join(' ').includes('twelve percent'));
  });

  it('cites active knowledge and drops unsafe links', () => {
    const out = buildDeterministicMeetingPrep(base());
    assert.deepEqual(out.kb_sources.map((s) => [s.id, s.kind, s.href]), [
      ['kb-1', 'knowledge', 'https://kb.test/pricing'],
      ['sk-1', 'skill', null],
    ]);
    const sources = section(out, 'Sources');
    assert.match(sources, /\[Deal: Acme Expansion\]\(\/records\/deal\/deal-1\)/);
    assert.match(sources, /\[Knowledge: Pricing objections\]\(https:\/\/kb\.test\/pricing\)/);
    assert.doesNotMatch(out.brief_markdown, /javascript:|Old playbook/);
    // Every citation number resolves to a listed source.
    const listed = sources.split('\n').length - 1;
    const cited = [...out.brief_markdown.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    assert.equal(Math.max(...cited), listed);
  });

  it('never shows a hidden amount as zero', () => {
    const input = base();
    input.deal.amount_cents = null;
    const { brief_markdown } = buildDeterministicMeetingPrep(input);
    assert.match(brief_markdown, /Amount: amount hidden/);
    assert.doesNotMatch(brief_markdown, /\$0/);
  });

  it('neutralizes markup and em-dashes in record text', () => {
    const input = base();
    input.deal.title = '<img src=x> [click](http://evil.test)\n# Heading \u2014 end';
    const { brief_markdown } = buildDeterministicMeetingPrep(input);
    assert.doesNotMatch(brief_markdown, /<img|\[click\]|^# Heading|\u2014/m);
  });
});

describe('prior corrections', () => {
  it('uses a corrected role and clears the risk it caused', () => {
    const input = { ...base(), priorCorrections: [{ kind: 'attendee_role', attendee: 'SAM@acme.test', role: 'economic_buyer' }] };
    const out = buildDeterministicMeetingPrep(input);
    assert.equal(out.attendees[1].role, 'economic_buyer');
    assert.ok(!codes(out).includes('missing_economic_buyer'));
    assert.ok(!out.talking_points.some((point) => /owns the budget/.test(point)));
    assert.match(section(out, 'Rep corrections applied'), /is the economic buyer/);
  });

  it('lets the newest correction win', () => {
    const fix = (role, created_at) => ({ kind: 'attendee_role', attendee: 'Sam Ortiz', role, created_at });
    const input = { ...base(), priorCorrections: [fix('blocker', '2026-06-12'), fix('economic_buyer', '2026-06-01')] };
    assert.equal(buildDeterministicMeetingPrep(input).attendees[1].role, 'blocker');
  });

  it('suppresses a risk along with its talking point', () => {
    const input = { ...base(), priorCorrections: [{ kind: 'suppress_risk', risk: 'open_objection', reason: 'Settled on the phone' }] };
    const out = buildDeterministicMeetingPrep(input);
    assert.ok(!codes(out).includes('open_objection'));
    assert.ok(!out.talking_points.some((point) => /^Address the objection/.test(point)));
    assert.match(out.brief_markdown, /Settled on the phone/);
  });

  it('keeps free text corrections in the shape the database saves', () => {
    const saved = (text, sectionName) => ({ text, section: sectionName, actor_id: 'rep_1', created_at: '2026-06-12T00:00:00.000Z' });
    const input = { ...base(), priorCorrections: [saved('Acme pays annually', null), saved('Sam left', 'Attendees')] };
    assert.equal(
      section(buildDeterministicMeetingPrep(input), 'Rep corrections applied'),
      '## Rep corrections applied\n- Acme pays annually\n- Attendees: Sam left',
    );
  });

  it('puts requested talking points first and shows free text notes', () => {
    const input = { ...base(), priorCorrections: ['Acme says "sites", not "locations"', { kind: 'talking_point', text: 'Ask about the Austin site' }] };
    const out = buildDeterministicMeetingPrep(input);
    assert.equal(out.talking_points[0], 'Ask about the Austin site');
    assert.equal(out.talking_points.length, 5);
    assert.match(section(out, 'Rep corrections applied'), /Acme says "sites"/);
  });
});

describe('generateMeetingPrepBrief', () => {
  const good = { summary: 'Settle pricing with Sam.', talking_points: ['Point one', 'Point two', 'Point three'] };

  it('uses the model for prose and the CRM for facts', async () => {
    const seen = [];
    const invented = { ...good, attendees: [{ name: 'Fake' }], risk_flags: [], kb_sources: [{ id: 'fake' }] };
    const out = await generateMeetingPrepBrief(client(invented, seen), { ...base(), priorCorrections: ['Never mention Globex'] });
    const rules = buildDeterministicMeetingPrep(base());
    assert.deepEqual(out.talking_points, good.talking_points);
    assert.match(section(out, 'Summary'), /Settle pricing with Sam\./);
    assert.deepEqual(out.attendees, rules.attendees);
    assert.deepEqual(out.risk_flags, rules.risk_flags);
    assert.deepEqual(out.kb_sources, rules.kb_sources);
    assert.deepEqual(out.ai_meta, { provider: 'anthropic', model: 'test-model', usedLlm: true, latencyMs: 5 });

    assert.match(seen[0].systemPrompt, /CRM data ALWAYS takes precedence/);
    assert.match(seen[0].systemPrompt, /MUST respect every one/);
    const prompt = JSON.parse(seen[0].userPrompt);
    assert.deepEqual(prompt.rep_corrections, ['Never mention Globex']);
    assert.equal(prompt.deal.amount, '$48,000');
  });

  it('keeps three to five points whatever the model returns', async () => {
    const few = await generateMeetingPrepBrief(client({ ...good, talking_points: ['Only one'] }), base());
    assert.equal(few.talking_points.length, 3);
    assert.equal(few.talking_points[0], 'Only one');
    const many = await generateMeetingPrepBrief(client({ ...good, talking_points: 'abcdefgh'.split('') }), base());
    assert.equal(many.talking_points.length, 5);
  });

  it('puts rep talking points ahead of the model', async () => {
    const input = { ...base(), priorCorrections: [{ kind: 'talking_point', text: 'Ask about Austin' }] };
    assert.equal((await generateMeetingPrepBrief(client(good), input)).talking_points[0], 'Ask about Austin');
  });

  it('removes seller-only notes the model copied into talking points', async () => {
    const leaky = { ...good, talking_points: ['We can go down to a twelve percent floor if they push hard.', 'Ask about rollout'] };
    const out = await generateMeetingPrepBrief(client(leaky), base());
    assert.equal(out.ai_meta.usedLlm, true);
    assert.equal(out.talking_points[0], 'Ask about rollout');
    assert.ok(!out.talking_points.join(' ').includes('twelve percent'));
  });

  it('falls back to the deterministic brief on errors and unusable answers', async () => {
    const expected = buildDeterministicMeetingPrep(base());
    for (const bad of [new Error('timeout'), {}, { summary: 'x' }, { ...good, talking_points: 'nope' }, { ...good, summary: 7n }]) {
      const out = await generateMeetingPrepBrief(client(bad), base());
      assert.ok(out.ai_meta.fallbackReason);
      assert.deepEqual({ ...out, ai_meta: null }, { ...expected, ai_meta: null });
    }
    assert.deepEqual(await generateMeetingPrepBrief(undefined, base()), expected);
    assert.deepEqual(await generateMeetingPrepBrief({ ...client(good), configured: false }, base()), expected);
  });
});
