import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  askRevenueAgent,
  buildGroundedContextIndex,
  filterGroundedCitations,
  MAX_CONTEXT_CHARS,
  runGroundedAskDeterministic,
  sanitizeProposedActions,
} from '../dist/revenue-agent-ask.js';
import {
  buildDeterministicCopilotDraft,
  draftInboxCopilotReply,
  stripLeakedInternalNoteMarkers,
} from '../dist/inbox-copilot.js';

const uuid = (n) => `0198c0de-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ACME_DEAL = uuid(1);
const GLOBEX_DEAL = uuid(2);
const ACME = uuid(11);
const GLOBEX = uuid(12);
const JORDAN = uuid(21);
const TASK = uuid(31);
const QUOTE = uuid(41);
const CADENCE = uuid(51);
const HEALTHY_CADENCE = uuid(52);
const ACTIVITY = uuid(61);
const FAKE = uuid(999);
const THREAD = `deal:${ACME_DEAL}`;
const NOW = new Date('2026-06-15T12:00:00Z');

const acmeDeal = {
  id: ACME_DEAL,
  title: 'Acme Expansion',
  company_id: ACME,
  company_name: 'Acme Robotics',
  stage_slug: 'proposal',
  status: 'open',
  // Postgres bigints can arrive as strings.
  amount_cents: '4800000',
  currency: 'USD',
  probability_bps: 5000,
  days_in_stage: 32,
  rotting_days: 14,
  close_date: '2026-05-01',
  owner_id: 'maya',
};
const globexDeal = {
  id: GLOBEX_DEAL,
  title: 'Globex Pilot',
  company_id: GLOBEX,
  company_name: 'Globex',
  stage_slug: 'qualification',
  status: 'open',
  amount_cents: 1200000,
  currency: 'USD',
  probability_bps: 2500,
  days_in_stage: 3,
  close_date: '2026-09-01',
};

function snapshot(overrides = {}) {
  return {
    deals: [acmeDeal, globexDeal],
    rottingDeals: [acmeDeal],
    pendingQuotes: [
      { id: QUOTE, deal_id: ACME_DEAL, title: 'Acme Q1', deal_title: 'Acme Expansion', status: 'pending_approval', total_cents: 4500000, currency: 'USD' },
    ],
    openTasks: [
      { id: TASK, object_slug: 'deal', record_id: ACME_DEAL, title: 'Send security pack', status: 'open', priority: 'high', due_at: '2026-06-01T00:00:00Z' },
    ],
    people: [{ id: JORDAN, first_name: 'Jordan', last_name: 'Lee', title: 'VP Ops', primary_email_norm: 'jordan@acme.test', company_id: ACME }],
    companies: [
      { id: ACME, name: 'Acme Robotics', industry: 'Manufacturing', domain_norm: 'acme.test' },
      { id: GLOBEX, name: 'Globex', industry: 'Energy', domain_norm: 'globex.test' },
    ],
    inboxThreads: [
      {
        thread_key: THREAD,
        object_slug: 'deal',
        record_id: ACME_DEAL,
        owner_id: 'maya',
        record_title: 'Acme Expansion',
        contact_email: 'jordan@acme.test',
        latest_direction: 'inbound',
        latest_subject: 'Question about pricing',
        latest_occurred_at: '2026-06-14T09:00:00Z',
      },
    ],
    activeCadences: [
      { id: HEALTHY_CADENCE, cadence_slug: 'new_logo', status: 'active', person_id: uuid(22), first_name: 'Sam', last_name: 'Fox', current_step: 0, next_run_at: '2026-06-18T00:00:00Z' },
      { id: CADENCE, cadence_slug: 'renewal_push', status: 'active', person_id: JORDAN, deal_id: ACME_DEAL, first_name: 'Jordan', last_name: 'Lee', current_step: 1, next_run_at: '2026-06-16T00:00:00Z' },
    ],
    recentActivities: [
      { id: ACTIVITY, object_slug: 'deal', record_id: ACME_DEAL, kind: 'call', summary: 'Pricing call with Jordan', occurred_at: '2026-05-20T12:00:00Z' },
    ],
    forecastSummary: { fiscal_quarter: '2026-Q2', currency: 'USD', totals: { closed_won_cents: 9000000, commit_cents: 3000000, quota_cents: 20000000 } },
    focusedRecord: null,
    ...overrides,
  };
}

const focusedAcme = {
  object_slug: 'deal',
  id: ACME_DEAL,
  title: 'Acme Expansion',
  record: acmeDeal,
  activities: [{ id: ACTIVITY, kind: 'call', summary: 'Pricing call with Jordan', occurred_at: '2026-05-20T12:00:00Z', record_id: ACME_DEAL }],
};

const emptySnapshot = () =>
  Object.fromEntries(Object.entries(snapshot()).map(([k, v]) => [k, Array.isArray(v) ? [] : null]));

const ask = (question, snap = snapshot(), extra = {}) =>
  runGroundedAskDeterministic({ question, ...extra }, snap, { now: NOW });

function mockAi(json, onRequest = () => {}) {
  return {
    provider: 'openai_compatible',
    model: 'mock-model',
    configured: true,
    completeJson: async (req) => {
      onRequest(req);
      if (json instanceof Error) throw json;
      return { provider: 'openai_compatible', model: 'mock-model', json, latencyMs: 42 };
    },
  };
}

/** Holds for every answer: citations and links resolve to the index, and there are 1 to 3 actions. */
function assertGrounded(result, snap) {
  const { validIndex } = buildGroundedContextIndex(snap);
  const hrefs = new Set([...validIndex.values()].map((c) => c.href));
  for (const c of result.citations) assert.deepEqual(c, validIndex.get(c.id));
  for (const [, href] of result.answer_markdown.matchAll(/\]\(([^)]*)\)/g)) assert.ok(hrefs.has(href), `ungrounded link ${href}`);
  assert.ok(result.proposed_actions.length >= 1 && result.proposed_actions.length <= 3);
  for (const a of result.proposed_actions) {
    if (a.record_id !== null) assert.ok(validIndex.has(a.record_id), `ungrounded record ${a.record_id}`);
  }
  assert.equal(new Set(result.proposed_actions.map((a) => a.id)).size, result.proposed_actions.length);
  assert.doesNotMatch(result.answer_markdown, /undefined|NaN|\[object/);
}

describe('v2.2 grounded context index', () => {
  it('indexes every entity with its canonical href', () => {
    const { validIndex, contextJson } = buildGroundedContextIndex(snapshot());
    const href = (id) => validIndex.get(id)?.href;
    assert.equal(href(ACME_DEAL), `/records/deal/${ACME_DEAL}`);
    assert.equal(href(ACME), `/records/company/${ACME}`);
    assert.equal(href(JORDAN), `/records/person/${JORDAN}`);
    assert.equal(href(THREAD), '/inbox');
    assert.equal(href(TASK), '/today');
    assert.equal(href(QUOTE), '/today');
    assert.equal(href(CADENCE), `/records/deal/${ACME_DEAL}`);
    assert.equal(href(ACTIVITY), `/records/deal/${ACME_DEAL}`);
    assert.equal(validIndex.get(JORDAN).title, 'Jordan Lee');
    assert.equal(JSON.parse(contextJson).totals.open_deals, 2);
  });

  it('indexes a focused custom object under its own slug', () => {
    const id = uuid(71);
    const { validIndex } = buildGroundedContextIndex(
      snapshot({ focusedRecord: { object_slug: 'site_survey', id, title: 'Plant 4', record: {} } }),
    );
    assert.equal(validIndex.get(id).href, `/records/site_survey/${id}`);
  });

  it('bounds the context for a large workspace without losing ids or totals', () => {
    const deals = Array.from({ length: 500 }, (_, i) => ({
      ...globexDeal,
      id: uuid(1000 + i),
      title: `Deal ${i} "${'long title '.repeat(20)}"`,
      amount_cents: 10000,
    }));
    const { validIndex, contextJson } = buildGroundedContextIndex(
      snapshot({ deals, rottingDeals: deals, focusedRecord: { ...focusedAcme, record: Object.fromEntries(deals.map((d, i) => [`f${i}`, d.title])) } }),
    );
    assert.ok(contextJson.length <= MAX_CONTEXT_CHARS, `was ${contextJson.length}`);
    const context = JSON.parse(contextJson);
    assert.equal(context.totals.open_deals, 500);
    assert.equal(context.totals.open_pipeline, '$50,000');
    assert.ok(deals.every((d) => validIndex.has(d.id)));
  });
});

describe('v2.2 anti-hallucination guards', () => {
  const { validIndex } = buildGroundedContextIndex(snapshot());

  it('drops invented ids and restores canonical fields', () => {
    const out = filterGroundedCitations(
      [
        { id: ACME_DEAL, object_slug: 'invoice', title: 'Fake', href: 'https://evil.test', snippet: 'made up' },
        { id: FAKE, object_slug: 'deal', title: 'Ghost', href: `/records/deal/${FAKE}` },
        { id: ACME_DEAL },
        null,
        42,
      ],
      validIndex,
    );
    assert.deepEqual(out, [validIndex.get(ACME_DEAL)]);
    for (const bad of [undefined, null, 'x', {}]) assert.deepEqual(filterGroundedCitations(bad, validIndex), []);
  });

  it('forces high risk and approval on governed kinds', () => {
    const out = sanitizeProposedActions(
      [
        { kind: 'stage_move', title: 'Move', risk: 'standard', requires_approval: false, record_id: ACME_DEAL, payload: { target_stage: 'closed_won' } },
        { kind: 'pause_cadence', title: 'Pause', risk: 'standard', record_id: CADENCE },
        { kind: 'queue_autopilot_proposal', title: 'Rescue', risk: 'standard', record_id: ACME_DEAL, payload: { days_since_activity: 26 } },
      ],
      validIndex,
    );
    assert.deepEqual(out.map((a) => [a.kind, a.risk, a.requires_approval]), [
      ['stage_move', 'high', true],
      ['pause_cadence', 'high', true],
      ['queue_autopilot_proposal', 'high', true],
    ]);
    assert.deepEqual(out[0].payload, { deal_id: ACME_DEAL, target_stage: 'closed_won' });
    assert.equal(out[1].payload.cadence_run_id, CADENCE);
    assert.deepEqual(out[2].payload, { recipe: 'stale_deal_rescue', deal_id: ACME_DEAL, days_since_activity: 26 });
  });

  it('drops invented records, including ones hidden in the payload', () => {
    const out = sanitizeProposedActions(
      [
        { kind: 'delete_everything', title: 'No', record_id: ACME_DEAL },
        { kind: 'stage_move', title: 'Ghost', record_id: FAKE, payload: { target_stage: 'proposal' } },
        { kind: 'stage_move', title: 'Not a deal', record_id: ACME, payload: { target_stage: 'proposal' } },
        { kind: 'stage_move', title: 'No stage', record_id: ACME_DEAL },
        { kind: 'pause_cadence', title: 'Not a cadence', record_id: ACME_DEAL },
        { kind: 'log_note', title: 'Ghost note', record_id: FAKE },
        { kind: 'create_task', title: 'Call them', record_id: FAKE, payload: { record_id: FAKE, assignee_id: 'ghost', priority: 'extreme' } },
        { kind: 'stage_move', title: 'Swap', record_id: GLOBEX_DEAL, payload: { deal_id: FAKE, target_stage: 'proposal' } },
      ],
      validIndex,
    );
    assert.equal(JSON.stringify(out).includes(FAKE), false);
    assert.deepEqual(out.map((a) => [a.kind, a.record_id]), [['create_task', null], ['stage_move', GLOBEX_DEAL]]);
    assert.deepEqual(out[0].payload, { title: 'Call them', priority: 'normal' });
    assert.equal(out[1].payload.deal_id, GLOBEX_DEAL);
  });

  it('resolves a thread from its key or its record, and lets risk go up', () => {
    for (const record_id of [THREAD, ACME_DEAL]) {
      const [action] = sanitizeProposedActions([{ kind: 'assign_thread', title: 'Assign', record_id, risk: 'high' }], validIndex);
      assert.equal(action.record_id, ACME_DEAL);
      assert.deepEqual(action.payload, { thread_key: THREAD, object_slug: 'deal', record_id: ACME_DEAL });
      assert.equal(action.requires_approval, true);
    }
    assert.deepEqual(sanitizeProposedActions([{ kind: 'assign_thread', title: 'Assign', record_id: GLOBEX_DEAL }], validIndex), []);
  });
});

describe('v2.2 deterministic Ask', () => {
  it('ranks rotting deals and proposes a task and a rescue', () => {
    const out = ask('Which deals are rotting?');
    assertGrounded(out, snapshot());
    assert.match(out.answer_markdown, /1 deal is past the stage limit, worth \$48,000/);
    assert.match(out.answer_markdown, /32 days against a 14-day limit/);
    assert.equal(out.citations[0].id, ACME_DEAL);
    assert.deepEqual(out.proposed_actions.map((a) => a.kind), ['create_task', 'queue_autopilot_proposal']);
    // Last activity was 2026-05-20, which is 26 days before NOW; time in stage would have said 32.
    assert.equal(out.proposed_actions[1].payload.days_since_activity, 26);
    assert.deepEqual(out.ai_meta, { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false });
  });

  it('reports pipeline, weighted value, forecast and quotes', () => {
    const out = ask('Give me a pipeline summary and forecast');
    assertGrounded(out, snapshot());
    // 48,000 * 50% + 12,000 * 25%
    assert.match(out.answer_markdown, /2 open deals worth \$60,000, weighted to \$27,000/);
    assert.match(out.answer_markdown, /Closed won: \$90,000/);
    assert.match(out.answer_markdown, /1 open quote worth \$45,000/);
    assert.ok(out.citations.some((c) => c.id === QUOTE));
  });

  it('never adds currencies together or reports a hidden amount as zero', () => {
    const deals = [acmeDeal, { ...globexDeal, currency: 'EUR' }, { ...globexDeal, id: uuid(3), amount_cents: null }];
    const { answer_markdown } = ask('weighted pipeline', snapshot({ deals }));
    assert.match(answer_markdown, /\$48,000 \+ €12,000 \(1 with a hidden amount\)/);
  });

  it('summarizes the focused deal with blockers and a loggable note', () => {
    const snap = snapshot({ focusedRecord: focusedAcme });
    for (const question of ['Summarize this deal', 'What is blocking this account?', 'next steps', 'Tell me about Acme Expansion']) {
      const out = ask(question, snap);
      assertGrounded(out, snap);
      assert.equal(out.citations[0].id, ACME_DEAL, question);
      assert.match(out.answer_markdown, /The buyer is waiting on a reply/);
      assert.match(out.answer_markdown, /close date \(2026-05-01\) has passed/);
      assert.match(out.answer_markdown, /Pricing call with Jordan/);
      const note = out.proposed_actions.find((a) => a.kind === 'log_note');
      assert.equal(note.payload.kind, 'note');
      assert.equal(note.payload.record_id, ACME_DEAL);
      assert.doesNotMatch(note.payload.body_text, /\]\(/);
    }
  });

  it('finds the open record from recordId when no focused record was loaded', () => {
    const out = ask('summarize this deal', snapshot(), { recordObjectSlug: 'deal', recordId: GLOBEX_DEAL });
    assert.equal(out.citations[0].id, GLOBEX_DEAL);
  });

  it('still answers workspace questions while a record is open', () => {
    const out = ask('pipeline summary', snapshot({ focusedRecord: focusedAcme }));
    assert.match(out.answer_markdown, /^\*\*2 open deals/);
  });

  it('lists threads waiting on a reply and proposes assigning the first', () => {
    const out = ask('Who replied? Any unread replies?');
    assertGrounded(out, snapshot());
    assert.match(out.answer_markdown, /1 thread is waiting on a reply/);
    assert.deepEqual(out.citations.map((c) => [c.id, c.href]), [[THREAD, '/inbox']]);
    assert.equal(out.proposed_actions[0].kind, 'assign_thread');
    assert.deepEqual(out.proposed_actions[0].payload, { thread_key: THREAD, object_slug: 'deal', record_id: ACME_DEAL, assignee_actor_id: 'maya' });
  });

  it('pauses only the sequence whose buyer has replied', () => {
    const out = ask('active sequences');
    assertGrounded(out, snapshot());
    assert.deepEqual(out.proposed_actions.map((a) => [a.kind, a.record_id, a.requires_approval]), [['pause_cadence', CADENCE, true]]);
    const healthy = ask('cadences', snapshot({ inboxThreads: [], activeCadences: [snapshot().activeCadences[0]] }));
    assert.deepEqual(healthy.proposed_actions.map((a) => a.kind), ['create_task']);
  });

  it('looks up names across deals, companies, people and threads', () => {
    const acme = ask('find acme');
    assertGrounded(acme, snapshot());
    assert.deepEqual(new Set(acme.citations.map((c) => c.object_slug)), new Set(['deal', 'company', 'person', 'inbox_thread']));
    assert.equal(ask("What's going on with Jordan Lee?").citations[0].id, JORDAN);
    // A full name outranks the topic word "forecast".
    assert.ok(ask('forecast for Globex').citations.every((c) => c.title.includes('Globex')));
  });

  it('routes example questions to the right answer', () => {
    const cases = [
      ['at risk deals', /past the stage limit, worth/],
      ['what needs attention', /past the stage limit, worth/],
      ['weighted pipeline', /weighted to/],
      ['open quotes', /1 open quote worth/],
      ['inbox', /waiting on a reply from you/],
      ['overdue tasks', /1 open task, 1 overdue/],
      ['what should I do today', /1 open task, 1 overdue/],
      ['cadences', /2 active sequences, 1 needing a look/],
      ['zzyzx corp', /could not match that/],
    ];
    for (const [question, expected] of cases) {
      const out = ask(question);
      assert.match(out.answer_markdown, expected, question);
      assertGrounded(out, snapshot());
    }
  });

  it('gives a usable answer for an empty workspace', () => {
    const snap = emptySnapshot();
    for (const q of ['rotting', 'forecast', 'inbox', 'tasks', 'cadences', 'hello', 'Acme', '']) assertGrounded(ask(q, snap), snap);
  });
});

describe('v2.2 LLM Ask', () => {
  it('uses the model answer while dropping everything it invented', async () => {
    let request;
    const ai = mockAi(
      {
        answer_markdown: `[Acme](/records/deal/${ACME_DEAL}) is stuck. See [Ghost](/records/deal/${FAKE}), [[x]](/records/deal/${FAKE}) or https://evil.test/a.`,
        citations: [
          { id: ACME_DEAL, href: 'https://evil.test/phish', object_slug: 'x', title: 'x' },
          { id: FAKE, href: `/records/deal/${FAKE}`, object_slug: 'deal', title: 'Ghost' },
        ],
        proposed_actions: [
          { kind: 'stage_move', title: 'Advance Acme', rationale: 'Ready', risk: 'standard', requires_approval: false, record_id: ACME_DEAL, payload: { target_stage: 'negotiation' } },
        ],
      },
      (req) => (request = req),
    );
    const out = await askRevenueAgent(ai, { question: 'What is happening with Acme?' }, snapshot());
    assert.deepEqual(out.ai_meta, { provider: 'openai_compatible', model: 'mock-model', usedLlm: true, latencyMs: 42 });
    assert.deepEqual(out.citations.map((c) => [c.id, c.href]), [[ACME_DEAL, `/records/deal/${ACME_DEAL}`]]);
    assert.ok(out.answer_markdown.includes(`[Acme](/records/deal/${ACME_DEAL})`));
    assert.equal(JSON.stringify(out).includes(FAKE), false);
    assert.doesNotMatch(out.answer_markdown, /evil/);
    assert.deepEqual([out.proposed_actions[0].risk, out.proposed_actions[0].requires_approval], ['high', true]);
    assert.ok(JSON.stringify(JSON.parse(request.userPrompt).context).length <= MAX_CONTEXT_CHARS);
  });

  it('keeps deterministic citations and actions when the model gives none', async () => {
    const out = await askRevenueAgent(mockAi({ answer_markdown: 'Acme is rotting.' }), { question: 'rotting deals' }, snapshot());
    assert.equal(out.ai_meta.usedLlm, true);
    assert.equal(out.citations[0].id, ACME_DEAL);
    assert.equal(out.proposed_actions[0].kind, 'create_task');
  });

  it('falls back with a reason on an error or unusable response', async () => {
    for (const [json, reason] of [
      [new Error('gateway 503'), /gateway 503/],
      [{}, /no answer_markdown/],
      [{ answer_markdown: ['x'] }, /no answer_markdown/],
    ]) {
      const out = await askRevenueAgent(mockAi(json), { question: 'rotting deals' }, snapshot());
      assert.equal(out.ai_meta.usedLlm, false);
      assert.equal(out.ai_meta.provider, 'deterministic');
      assert.match(out.ai_meta.fallbackReason, reason);
      assert.match(out.answer_markdown, /past the stage limit/);
      assertGrounded(out, snapshot());
    }
  });

  it('does not call a client that is missing or unconfigured', async () => {
    const off = { ...mockAi(new Error('must not be called')), configured: false };
    for (const ai of [undefined, off]) {
      const out = await askRevenueAgent(ai, { question: 'inbox' }, snapshot());
      assert.deepEqual(out.ai_meta, { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false });
    }
  });
});

const NOTE = '[INTERNAL NOTE] @priya our floor is 15% off. Security review is the real blocker here.';
function copilotInput(overrides = {}) {
  return {
    threadKey: THREAD,
    objectSlug: 'deal',
    recordId: ACME_DEAL,
    recordTitle: 'Acme Expansion',
    contactEmail: 'jordan@acme.test',
    contactName: 'Jordan Lee',
    companyName: 'Acme Robotics',
    dealStage: 'proposal',
    dealAmountCents: 4800000,
    latestSubject: 'Re: RE: Acme pricing',
    // Newest first, as `listInboxThreads` returns them.
    messages: [
      { direction: 'inbound', summary: 'Inbound', body_text: 'This is too expensive for our budget. Can you do a discount?', occurred_at: '2026-06-14T09:00:00Z' },
      { direction: 'outbound', summary: 'Sent', body_text: 'Would you like a demo?', occurred_at: '2026-06-10T09:00:00Z' },
    ],
    internalNotes: [{ author_actor_id: 'maya', body_text: NOTE, created_at: '2026-06-14T10:00:00Z' }],
    senderName: 'Mike',
    ...overrides,
  };
}
const inbound = (body_text) => [{ direction: 'inbound', summary: 'Inbound', body_text, occurred_at: '2026-06-14T09:00:00Z' }];
const TONES = ['concise', 'warm', 'executive', 'objection_handle'];

describe('v2.2 deterministic Inbox Copilot', () => {
  it('answers a pricing objection differently in each tone without leaking notes', () => {
    const drafts = TONES.map((tone) => buildDeterministicCopilotDraft(copilotInput({ tone })));
    assert.equal(new Set(drafts.map((d) => d.body_text)).size, 4);
    for (const d of drafts) {
      assert.equal(d.subject, 'Re: Acme pricing');
      assert.match(d.body_text, /^Hi Jordan,/);
      assert.match(d.body_text, /Mike$/);
      assert.match(d.body_text, /pric|commercials/i);
      assert.match(d.body_text, /the security review/);
      assert.doesNotMatch(d.body_text, /15|priya|INTERNAL|floor|blocker|\u2014/i);
      assert.ok(d.confidence > 0 && d.confidence <= 1);
      assert.ok(d.rationale && d.suggested_next_step);
      assert.equal(d.citations[0].href, `/records/deal/${ACME_DEAL}`);
    }
  });

  it('reads timeline, legal, quote and demo cues from the latest buyer message', () => {
    const cases = [
      ['We need to push this to next quarter.', /timing/i],
      ['Legal has redlines on the MSA.', /redlines|clauses/i],
      ['Please send the order form.', /quote/i],
      ['Can we set up a walkthrough?', /times|session/i],
    ];
    for (const [body, expected] of cases) {
      for (const tone of TONES) {
        const d = buildDeterministicCopilotDraft(copilotInput({ tone, latestSubject: 'Hello', messages: inbound(body), internalNotes: [] }));
        assert.match(d.body_text, expected, `${tone}: ${body}`);
      }
    }
    const both = buildDeterministicCopilotDraft(copilotInput({ messages: inbound('The price is high and the timing is bad.') }));
    assert.match(both.body_text, /On pricing[\s\S]*On timing/);
  });

  it('keeps notes marked as sensitive out of the draft entirely', () => {
    const internalNotes = [{ author_actor_id: 'm', body_text: 'Do not mention the security review.', created_at: '2026-06-14T10:00:00Z' }];
    assert.doesNotMatch(buildDeterministicCopilotDraft(copilotInput({ internalNotes })).body_text, /security/);
  });

  it('acknowledges an opt-out without selling, and never asks the model', async () => {
    const ai = mockAi(new Error('must not be called'));
    const d = await draftInboxCopilotReply(ai, copilotInput({ messages: inbound('Please unsubscribe me.') }));
    assert.match(d.body_text, /I will stop the outreach/);
    assert.doesNotMatch(d.body_text, /pricing/);
    assert.equal(d.ai_meta.fallbackReason, undefined);
  });

  it('writes a follow-up when the buyer has not written yet', () => {
    const d = buildDeterministicCopilotDraft(copilotInput({ messages: [], contactName: null, senderName: null, latestSubject: '' }));
    assert.match(d.body_text, /^Hi,\n\nA quick follow-up/);
    assert.equal(d.subject, 'Re: Acme Expansion');
    // `latest_subject` is an activity summary, so it carries a log prefix.
    for (const prefix of ['Inbound reply from jordan@acme.test', 'Email to jordan@acme.test']) {
      const logged = copilotInput({ latestSubject: `${prefix}: Re: Pricing` });
      assert.equal(buildDeterministicCopilotDraft(logged).subject, 'Re: Pricing');
    }
  });
});

describe('v2.2 internal note sanitizer', () => {
  const notes = [{ body_text: NOTE }];

  it('removes the private text behind a label, not just the label', () => {
    const out = stripLeakedInternalNoteMarkers('Hi Jordan,\n[INTERNAL NOTE] Go as low as needed. They will sign.\nHappy to help.', notes);
    assert.equal(out, 'Hi Jordan,\nHappy to help.');
  });

  it('removes mentions and verbatim note sentences but keeps email addresses', () => {
    const out = stripLeakedInternalNoteMarkers(
      'Thanks for writing. I asked @Priya about it. Security review is the real blocker here. Write to help@priya.test any time.',
      notes,
    );
    assert.equal(out, 'Thanks for writing. Write to help@priya.test any time.');
  });

  it('keeps ordinary copy that only resembles a label or a short note', () => {
    const plans = 'We have two tiers (Team plan) and a (private beta). Which fits best?';
    assert.equal(stripLeakedInternalNoteMarkers(plans, notes), plans);
    const promise = 'I will send the quote by Friday.';
    assert.equal(stripLeakedInternalNoteMarkers(promise, [{ body_text: 'Send the quote.' }]), promise);
  });

  it('recognizes each label form', () => {
    for (const label of ['[INTERNAL NOTE]', '[internal]', '(internal only)', '[Team note: Maya]', 'Internal note:']) {
      assert.equal(stripLeakedInternalNoteMarkers(`Hello there. ${label} secret`, []), 'Hello there.', label);
    }
  });

  it('leaves a clean draft unchanged', () => {
    const body = 'Hi Jordan,\n\nThanks for your note. I will review it.\n\nBest,\nMike';
    assert.equal(stripLeakedInternalNoteMarkers(body, notes), body);
    assert.equal(stripLeakedInternalNoteMarkers(body, []), body);
  });
});

describe('v2.2 LLM Inbox Copilot', () => {
  const good = 'Hi Jordan,\n\nThanks for raising the budget question. Which part of the scope matters most to your team?\n\nBest,\nMike';

  it('returns the sanitized model draft', async () => {
    let request;
    const ai = mockAi(
      { subject: 'Acme pricing', body_text: `${good}\n[INTERNAL NOTE] ask @priya first`, rationale: 'r', suggested_next_step: 's', confidence: 88 },
      (req) => (request = req),
    );
    const d = await draftInboxCopilotReply(ai, copilotInput());
    assert.equal(d.ai_meta.usedLlm, true);
    assert.equal(d.ai_meta.latencyMs, 42);
    assert.equal(d.body_text, good);
    assert.equal(d.subject, 'Re: Acme pricing');
    assert.equal(d.confidence, 0.88);
    assert.match(request.systemPrompt, /NEVER quote/);
    // The thread goes to the model oldest first.
    assert.deepEqual(JSON.parse(request.userPrompt).thread.map((m) => m.from), ['us', 'buyer']);
  });

  it('falls back when the draft reveals a figure known only from notes', async () => {
    const leak = { subject: 'Re: Acme', body_text: `${good} We could go to 15 percent for you.` };
    const d = await draftInboxCopilotReply(mockAi(leak), copilotInput());
    assert.equal(d.ai_meta.usedLlm, false);
    assert.match(d.ai_meta.fallbackReason, /only in private notes/);
    assert.doesNotMatch(d.body_text, /15/);
    // The same figure is fine once the rep asks for it.
    const allowed = await draftInboxCopilotReply(mockAi(leak), copilotInput({ instruction: 'Offer 15%' }));
    assert.equal(allowed.ai_meta.usedLlm, true);
  });

  it('falls back with a reason on an error, a missing field or a gutted draft', async () => {
    for (const [json, reason] of [
      [new Error('timeout'), /timeout/],
      [{ subject: 'x', body_text: '  ' }, /missing a subject or body/],
      [{ subject: '', body_text: good }, /missing a subject or body/],
      [{ subject: 'x', body_text: NOTE }, /too little left/],
    ]) {
      const d = await draftInboxCopilotReply(mockAi(json), copilotInput());
      assert.equal(d.ai_meta.usedLlm, false);
      assert.match(d.ai_meta.fallbackReason, reason);
      assert.equal(d.body_text, buildDeterministicCopilotDraft(copilotInput()).body_text);
    }
  });
});
