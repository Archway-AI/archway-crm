import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { queueAgentProposalRequestSchema } from '@archwayai/crm-contracts';
import { runPricingObjectionAutopilot, runStaleDealRescueAutopilot } from '../dist/deal-desk-autopilot.js';
import {
  extractMeddpiccSignals,
  MEDDPICC_FIELDS,
  normalizeCallTranscriptWebhook,
  processProviderTranscript,
  TRANSCRIPT_PROVIDERS,
  verifyTranscriptWebhookSignature,
} from '../dist/transcript-connectors.js';

const DEAL_ID = '01890000-0000-7000-8000-000000000001';
const PERSON_ID = '01890000-0000-7000-8000-000000000002';
const EM_DASH = '\u2014';
const ctx = { orgId: 'org_test', actorId: 'rep_1', actorKind: 'person', sourceKind: 'api', role: 'rep' };

/** Records calls and stands in for the /today queue. */
function recorder() {
  const calls = { queued: [], events: [], previews: [], simulations: [] };
  return {
    calls,
    deps: { onEvent: async (orgId, name, props) => void calls.events.push({ orgId, name, props }) },
    queueProposal: async (proposal) => {
      calls.queued.push(proposal);
      return { id: 'prop_1', status: 'pending', ...proposal };
    },
    pricePreview: async (items, currency) => {
      calls.previews.push({ items, currency });
      return { total_cents: 4_600_000, currency: currency ?? 'USD', discount_savings_cents: 400_000 };
    },
    simulate: async (dealId, discountBps) => {
      calls.simulations.push({ dealId, discountBps });
      return { would_pass: true, violations: [] };
    },
  };
}

/** The strict schema behind POST /v1/agent-proposals, so an unknown key or kind fails here. */
function assertQueueable(proposal) {
  queueAgentProposalRequestSchema.parse(proposal);
  const copy = [proposal.headline, proposal.rationale, proposal.draft_reply_subject, proposal.draft_reply_text];
  assert.ok(!copy.join('\n').includes(EM_DASH), 'generated copy must not contain an em-dash');
}

describe('runPricingObjectionAutopilot', () => {
  const base = {
    dealId: DEAL_ID,
    personId: PERSON_ID,
    buyerEmail: 'Maya@Northstar.example',
    objectionSummary: `Over budget ${EM_DASH} wants a lower total`,
    items: [{ sku: 'ROAST-5LB', quantity: 100 }],
    targetCurrency: 'USD',
  };

  it('offers the requested discount within the ceiling and queues a ledger-gated card', async () => {
    const r = recorder();
    const out = await runPricingObjectionAutopilot(r.deps, ctx, {
      ...base,
      requestedDiscountBps: 800,
      memories: [
        { category: 'concession', summary: `Gave 5% in Q1 ${EM_DASH} CFO approved` },
        { category: 'competitor', summary: 'Also talking to HubSpot' },
      ],
      pricePreview: r.pricePreview,
      simulate: r.simulate,
      queueProposal: r.queueProposal,
    });

    assert.equal(out.outcome, 'counter_offer');
    assert.equal(out.offeredDiscountBps, 800);
    assert.equal(out.requires_executive_approval, false);
    assert.deepEqual(r.calls.previews, [
      { items: [{ sku: 'ROAST-5LB', quantity: 100, extra_discount_bps: 800 }], currency: 'USD' },
    ]);
    assert.deepEqual(r.calls.simulations, [{ dealId: DEAL_ID, discountBps: 800 }]);

    assert.equal(r.calls.queued.length, 1);
    const [card] = r.calls.queued;
    assertQueueable(card);
    // The decide route asks the Action Ledger for a warrant only when risk is high.
    assert.equal(card.risk, 'high');
    assert.equal(card.kind, 'quote_revision');
    assert.equal(card.payload.from_email, 'maya@northstar.example');
    assert.match(card.rationale, /Gave 5% in Q1, CFO approved/);
    assert.match(card.draft_reply_text, /8% discount/);
    assert.match(card.draft_reply_text, /\$46,000\.00/);
    assert.doesNotMatch(card.draft_reply_text, /Q1|HubSpot/, 'internal memories stay out of buyer copy');
    assert.equal(out.queued.id, 'prop_1');
    assert.equal(r.calls.events[0].name, 'crm_autopilot_proposal_queued');
  });

  it('caps the offer above the ceiling and requires executive approval', async () => {
    const r = recorder();
    const out = await runPricingObjectionAutopilot(r.deps, ctx, {
      ...base,
      requestedDiscountBps: 2500,
      requestedNetTermsDays: 60,
      maxAutoDiscountBps: 1200,
      pricePreview: r.pricePreview,
      simulate: r.simulate,
      queueProposal: r.queueProposal,
    });

    assert.equal(out.outcome, 'escalated');
    assert.equal(out.offeredDiscountBps, 1200);
    assert.equal(out.requires_executive_approval, true);
    assert.equal(r.calls.previews[0].items[0].extra_discount_bps, 1200);
    assert.equal(r.calls.simulations[0].discountBps, 1200);

    const [card] = r.calls.queued;
    assertQueueable(card);
    assert.equal(card.risk, 'high');
    assert.equal(card.payload.requires_executive_approval, true);
    assert.equal(card.payload.requested_discount_bps, 2500);
    assert.equal(card.payload.offered_discount_bps, 1200);
    assert.match(card.draft_reply_text, /can offer a discount of 12%/);
    assert.match(card.draft_reply_text, /Net-60 payment terms needs a separate finance review/);
  });

  it('defaults to a 10% ceiling and treats a request equal to it as within policy', async () => {
    const run = (requestedDiscountBps) =>
      runPricingObjectionAutopilot({}, ctx, { ...base, requestedDiscountBps });
    const atCeiling = await run(1000);
    assert.equal(atCeiling.requires_executive_approval, false);
    assert.equal(atCeiling.offeredDiscountBps, 1000);
    const above = await run(1001);
    assert.equal(above.requires_executive_approval, true);
    assert.equal(above.offeredDiscountBps, 1000);
  });

  it('returns the proposal without queueing, and invents no total, when no hooks are given', async () => {
    const out = await runPricingObjectionAutopilot({}, ctx, { ...base, requestedDiscountBps: 500 });
    assert.equal(out.queued, null);
    assertQueueable(out.proposal);
    assert.equal(out.pricing, null);
    assert.doesNotMatch(out.proposal.draft_reply_text, /\$/);
    assert.match(out.proposal.rationale, /not previewed.*simulation was not run/);
  });

  it('makes no offer in the draft when the simulation fails', async () => {
    const out = await runPricingObjectionAutopilot({}, ctx, {
      ...base,
      requestedDiscountBps: 500,
      simulate: async () => ({ would_pass: false, violations: ['Margin floor breached'] }),
    });
    assert.equal(out.outcome, 'escalated');
    assert.equal(out.requires_executive_approval, true);
    assert.match(out.proposal.rationale, /Margin floor breached/);
    assert.doesNotMatch(out.proposal.draft_reply_text, /%|\$/);
  });

  it('never sets a status or ledger receipt, so it cannot approve itself', async () => {
    const { proposal } = await runPricingObjectionAutopilot({}, ctx, { ...base, requestedDiscountBps: 500 });
    for (const key of ['status', 'ledger_action_id', 'ledger_receipt_id', 'ledgerActionId', 'ledgerReceiptId']) {
      assert.ok(!(key in proposal) && !(key in proposal.payload), key);
    }
  });

  it('rejects invalid discounts and recipient addresses', async () => {
    for (const requestedDiscountBps of [-1, 10_001, Number.NaN]) {
      await assert.rejects(runPricingObjectionAutopilot({}, ctx, { ...base, requestedDiscountBps }), {
        code: 'INVALID_DISCOUNT',
      });
    }
    await assert.rejects(
      runPricingObjectionAutopilot({}, ctx, { ...base, buyerEmail: 'not-an-email', requestedDiscountBps: 500 }),
      { code: 'INVALID_BUYER_EMAIL' },
    );
  });
});

describe('runStaleDealRescueAutopilot', () => {
  const base = {
    dealId: DEAL_ID,
    dealTitle: `Northstar ${EM_DASH} Q2 Rollout`,
    daysSinceActivity: 21,
    stageSlug: 'negotiation',
    amountCents: 4_500_000,
    currency: 'USD',
  };
  const contact = { id: PERSON_ID, name: 'Maya Chen', email: 'maya@northstar.example', consentState: 'granted' };

  // `withdrawn` is the value crm_people.consent_state really holds; the other two come from the brief.
  for (const consentState of ['withdrawn', 'unsubscribed', 'do_not_contact', 'Do Not Contact']) {
    it(`refuses to draft or queue anything when consent is '${consentState}'`, async () => {
      const r = recorder();
      const out = await runStaleDealRescueAutopilot(r.deps, ctx, {
        ...base,
        primaryContact: { ...contact, consentState },
        queueProposal: r.queueProposal,
      });
      assert.equal(out.outcome, 'blocked_opt_out');
      assert.equal(out.proposal, null);
      assert.ok(!('draft' in out));
      assert.equal(r.calls.queued.length, 0);
      assert.ok(!JSON.stringify(out).includes(contact.email));
      assert.equal(out.suggestedTask.record_id, DEAL_ID);
      assert.match(out.suggestedTask.title, /^Internal account review: Northstar, Q2 Rollout/);
    });
  }

  it('drafts a note from the latest memory topic without quoting the internal note', async () => {
    const r = recorder();
    const out = await runStaleDealRescueAutopilot(r.deps, ctx, {
      ...base,
      primaryContact: contact,
      memories: [
        { category: 'competitor', summary: 'HubSpot pricing came in lower' },
        { category: 'objection', summary: 'Maya is nervous about her CFO and Net-45 terms' },
      ],
      queueProposal: r.queueProposal,
    });
    assert.equal(out.outcome, 'proposed');
    const [card] = r.calls.queued;
    assertQueueable(card);
    assert.equal(card.risk, 'standard');
    assert.equal(card.kind, 'reply_response');
    assert.equal(card.person_id, PERSON_ID);
    assert.equal(card.payload.from_email, contact.email);
    assert.match(card.draft_reply_text, /^Hi Maya,/);
    assert.match(card.draft_reply_text, /payment terms/);
    assert.doesNotMatch(card.draft_reply_text, /HubSpot|nervous|CFO/);
    assert.match(card.rationale, /HubSpot pricing came in lower/);
  });

  it('falls back to the deal stage when there is no memory', async () => {
    const out = await runStaleDealRescueAutopilot({}, ctx, { ...base, primaryContact: contact });
    assert.match(out.draft.text, /negotiation step/);
    assert.equal(out.queued, null);
  });

  it('queues a card that cannot send when there is no contact email, and flags unknown consent', async () => {
    const out = await runStaleDealRescueAutopilot({}, ctx, { ...base, primaryContact: null });
    assertQueueable(out.proposal);
    assert.ok(!('draft_reply_text' in out.proposal));
    assert.ok(!('from_email' in out.proposal.payload));
    assert.match(out.proposal.headline, /^Add a contact email/);
    assert.match(out.proposal.rationale, /consent is unknown/);
  });
});

describe('verifyTranscriptWebhookSignature', () => {
  const secret = 'whsec_test';
  const rawBody = JSON.stringify({ meetingId: 'abc', eventType: 'Transcription completed' });
  const hex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const verify = (over) =>
    verifyTranscriptWebhookSignature({ provider: 'fireflies', rawBody, signatureHeader: hex, secret, ...over });

  it('accepts sha256=, v1= and raw hex for every provider', () => {
    for (const provider of TRANSCRIPT_PROVIDERS) {
      for (const signatureHeader of [`sha256=${hex}`, `v1=${hex}`, hex, hex.toUpperCase()]) {
        assert.equal(verify({ provider, signatureHeader }), true, `${provider} ${signatureHeader.slice(0, 8)}`);
      }
    }
    assert.equal(verify({ rawBody: Buffer.from(rawBody) }), true);
  });

  it('rejects tampering, wrong secrets, malformed headers and missing values without throwing', () => {
    const flipped = (hex[0] === '0' ? '1' : '0') + hex.slice(1);
    for (const over of [
      { rawBody: `${rawBody} ` },
      { secret: 'other' },
      { secret: '' },
      { secret: undefined },
      { signatureHeader: flipped },
      { signatureHeader: hex.slice(0, 62) },
      { signatureHeader: `sha512=${hex}` },
      { signatureHeader: `${hex}00` },
      { signatureHeader: 'not-hex' },
      { signatureHeader: '' },
      { signatureHeader: null },
      { provider: 'unknown' },
    ]) {
      assert.equal(verify(over), false, JSON.stringify(over));
    }
  });
});

const LINES = [
  ['Rep One', 'Thanks for joining today.'],
  ['Maya Chen', 'We need to cut order processing time by 40% this year.'],
  ['Maya Chen', 'Dana Lee, our CFO, has final say on spend.'],
];
const EXPECTED_TEXT = LINES.map(([speaker, text]) => `${speaker}: ${text}`).join('\n');

const PAYLOADS = {
  granola: {
    note: {
      id: 'not_1d3tmYTlCICgjy',
      title: 'Northstar discovery',
      owner: { name: 'Rep One', email: 'rep@seller.example' },
      attendees: [{ name: 'Maya Chen', email: 'maya@northstar.example' }],
      created_at: '2026-12-01T14:58:00Z',
      calendar_event: { scheduled_start_time: '2026-12-01T15:00:00Z', scheduled_end_time: '2026-12-01T16:00:00Z' },
    },
    transcript: LINES.map(([speaker, text], i) => ({
      speaker: speaker === 'Rep One' ? { source: 'microphone', attribution: 'me' } : { source: 'speaker', name: speaker },
      text,
      start_time: `2026-12-01T15:${i}0:00Z`,
      end_time: `2026-12-01T15:${i}5:00Z`,
    })),
  },
  fireflies: {
    meetingId: 'ASxwZxCstx',
    eventType: 'Transcription completed',
    title: 'Northstar discovery',
    date: Date.parse('2026-12-01T15:00:00Z'),
    duration: 25,
    participants: ['rep@seller.example', 'maya@northstar.example'],
    meeting_attendees: [{ displayName: 'Maya Chen', email: 'maya@northstar.example' }],
    sentences: LINES.map(([speaker_name, text], index) => ({ index, speaker_name, text })),
  },
  zoom: {
    event: 'recording.transcript_completed',
    event_ts: 1764602700000,
    payload: {
      account_id: 'acc',
      object: {
        id: 96593000000,
        uuid: '4444AAAiAAAAAiAiAiiAii==',
        topic: 'Northstar discovery',
        host_email: 'rep@seller.example',
        start_time: '2026-12-01T15:00:00Z',
        duration: 25,
        recording_files: [{ file_type: 'TRANSCRIPT', recording_type: 'audio_transcript', file_extension: 'VTT' }],
        transcript_vtt: [
          'WEBVTT\r\n',
          '1\r\n00:00:01.000 --> 00:00:03.000\r\nRep One: Thanks for joining today.\r\n',
          '2\r\n00:00:04.000 --> 00:00:06.000\r\nMaya Chen: We need to cut order processing\r\n',
          '3\r\n00:00:06.000 --> 00:00:08.000\r\nMaya Chen: time by 40% this year.\r\n',
          '4\r\n00:00:09.000 --> 00:00:12.000\r\nMaya Chen: Dana Lee, our CFO, has final say on spend.\r\n',
        ].join('\r\n'),
      },
    },
  },
  google_meet: {
    title: 'Northstar discovery',
    conferenceRecord: {
      name: 'conferenceRecords/abc-123',
      startTime: '2026-12-01T15:00:00Z',
      endTime: '2026-12-01T15:25:00Z',
    },
    participants: [
      { name: 'conferenceRecords/abc-123/participants/1', signedinUser: { user: 'users/1', displayName: 'Rep One' } },
      { name: 'conferenceRecords/abc-123/participants/2', anonymousUser: { displayName: 'Maya Chen' } },
    ],
    entries: LINES.map(([speaker, text]) => ({
      participant: `conferenceRecords/abc-123/participants/${speaker === 'Rep One' ? 1 : 2}`,
      text,
      languageCode: 'en-US',
    })),
  },
  recall_ai: {
    bot_id: 'bot_77',
    title: 'Northstar discovery',
    recording: { started_at: '2026-12-01T15:00:00Z', completed_at: '2026-12-01T15:25:00Z' },
    transcript: {
      words: LINES.flatMap(([speaker, text]) => text.split(' ').map((word) => ({ text: word, speaker }))),
    },
  },
};
const EXPECTED_IDS = {
  granola: 'not_1d3tmYTlCICgjy',
  fireflies: 'ASxwZxCstx',
  zoom: '4444AAAiAAAAAiAiAiiAii==',
  google_meet: 'conferenceRecords/abc-123',
  recall_ai: 'bot_77',
};

describe('normalizeCallTranscriptWebhook', () => {
  for (const provider of TRANSCRIPT_PROVIDERS) {
    it(`normalizes a ${provider} payload to the shared shape`, () => {
      const out = normalizeCallTranscriptWebhook(provider, PAYLOADS[provider]);
      assert.equal(out.provider, provider);
      assert.equal(out.externalCallId, EXPECTED_IDS[provider]);
      assert.equal(out.title, 'Northstar discovery');
      assert.equal(out.occurredAt, '2026-12-01T15:00:00.000Z');
      assert.equal(out.durationMinutes, 25);
      // A flat Recall.ai word list has no break between two sentences by the same speaker.
      const expected = provider === 'recall_ai' ? EXPECTED_TEXT.replace('year.\nMaya Chen: ', 'year. ') : EXPECTED_TEXT;
      assert.equal(out.transcriptText, expected);
      assert.equal(extractMeddpiccSignals(out.transcriptText).economic_buyer[0].value, 'Dana Lee (CFO)');
      const names = out.participants.map((p) => p.name).filter(Boolean);
      assert.deepEqual([...names].sort(), ['Maya Chen', 'Rep One']);
    });
  }

  it('reads the Recall.ai download format and nested bot id', () => {
    const out = normalizeCallTranscriptWebhook('recall_ai', {
      event: 'transcript.done',
      data: { bot: { id: 'bot_88', metadata: {} }, transcript: { id: 'tr_1', metadata: {} } },
      transcript: LINES.map(([name, text], i) => ({
        participant: { id: i, name },
        words: [
          {
            text,
            start_timestamp: { relative: i * 60, absolute: `2026-12-01T15:0${i}:00Z` },
            end_timestamp: { relative: i * 60 + 60, absolute: null },
          },
        ],
      })),
    });
    assert.equal(out.externalCallId, 'bot_88');
    assert.equal(out.transcriptText, EXPECTED_TEXT);
    assert.equal(out.occurredAt, '2026-12-01T15:00:00.000Z');
    assert.equal(out.durationMinutes, 3);
  });

  it('accepts the Fireflies v2 id and leaves unknown times null', () => {
    const out = normalizeCallTranscriptWebhook('fireflies', {
      event: 'meeting.transcribed',
      timestamp: 1710876543210,
      meeting_id: 'v2id',
      transcript: { sentences: [{ speaker_name: 'Maya Chen', text: 'Hello.' }] },
    });
    assert.equal(out.externalCallId, 'v2id');
    assert.equal(out.occurredAt, null);
    assert.equal(out.durationMinutes, null);
  });

  it('rejects an id-only webhook, a missing id and an unknown provider', () => {
    const { transcript_vtt: _omitted, ...object } = PAYLOADS.zoom.payload.object;
    assert.throws(() => normalizeCallTranscriptWebhook('zoom', { payload: { object } }), {
      code: 'TRANSCRIPT_TEXT_MISSING',
    });
    assert.throws(() => normalizeCallTranscriptWebhook('fireflies', { sentences: [{ text: 'Hi.' }] }), {
      code: 'TRANSCRIPT_ID_MISSING',
    });
    assert.throws(() => normalizeCallTranscriptWebhook('zoom', null), { code: 'TRANSCRIPT_ID_MISSING' });
    assert.throws(() => normalizeCallTranscriptWebhook('teams', {}), { code: 'UNKNOWN_TRANSCRIPT_PROVIDER' });
  });
});

const FULL_CALL = [
  'Rep One: Who signs off on the budget?',
  'Maya Chen: Dana Lee, our CFO, has final say on anything over $50k.',
  'Maya Chen: We need to cut order processing time by 40% this year.',
  `Maya Chen: Our biggest problem is manual entry ${EM_DASH} orders keep falling through the cracks.`,
  'Maya Chen: SOC 2 is a must-have for us.',
  'Maya Chen: It goes to legal review and then the steering committee.',
  "Priya Patel: I'll champion this internally with the ops team.",
  'Maya Chen: We are also evaluating Salesforce and HubSpot.',
  'Maya Chen: Honestly the price is too high, and we may have to push this back because of a budget freeze.',
  "Rep One: I'll send the revised quote by Friday.",
].join('\n');

describe('extractMeddpiccSignals', () => {
  it('extracts all seven fields, next steps and risk flags', () => {
    const out = extractMeddpiccSignals(FULL_CALL);
    const values = (field) => out[field].map((item) => item.value);
    assert.deepEqual(values('economic_buyer'), ['Dana Lee (CFO)']);
    assert.deepEqual(values('champion'), ['Priya Patel']);
    assert.deepEqual(values('competition'), ['Salesforce', 'HubSpot']);
    assert.deepEqual(values('metrics'), ['We need to cut order processing time by 40% this year.']);
    assert.deepEqual(values('decision_criteria'), ['SOC 2 is a must-have for us.']);
    assert.deepEqual(values('decision_process'), ['It goes to legal review and then the steering committee.']);
    assert.match(values('identify_pain')[0], /biggest problem/);
    assert.deepEqual(values('next_steps'), ["I'll send the revised quote by Friday."]);
    assert.deepEqual(out.risk_flags.map((r) => r.flag).sort(), [
      'budget_risk',
      'legal_or_security_review',
      'pricing_objection',
      'timeline_slip',
    ]);
    assert.equal(out.confidence_bps, 9400);
  });

  it('quotes the transcript verbatim for every item, including sentences too long to quote whole', () => {
    const filler = 'and we talked about many other things '.repeat(20);
    const long = `Maya Chen: So ${filler}and we need to cut processing time by 40% ${filler}`;
    for (const transcript of [FULL_CALL, long]) {
      const out = extractMeddpiccSignals(transcript);
      const items = [...MEDDPICC_FIELDS, 'next_steps', 'risk_flags'].flatMap((field) => out[field]);
      assert.ok(items.length > 0);
      assert.equal(out.citations.length, items.length);
      for (const { quote } of [...items, ...out.citations]) {
        assert.ok(quote.length > 0 && transcript.includes(quote), quote);
      }
    }
    assert.match(extractMeddpiccSignals(long).metrics[0].quote, /40%/);
  });

  it('skips questions, negated statements and people it cannot identify', () => {
    const out = extractMeddpiccSignals(
      [
        'Rep One: Are you looking at Salesforce?',
        'Maya Chen: We are not evaluating HubSpot.',
        "Maya Chen: Our CFO doesn't sign off on this.",
        'Maya Chen: My boss has final say.',
        "Speaker A: I'll champion this internally.",
        'Maya Chen: There is no legal review for this size of deal.',
        'Maya Chen: We are looking at March for the launch.',
        "Maya Chen: We don't have a champion yet.",
      ].join('\n'),
    );
    for (const field of MEDDPICC_FIELDS) assert.deepEqual(out[field], [], field);
    assert.deepEqual(out.risk_flags.map((r) => r.flag), ['no_champion']);
    assert.equal(out.confidence_bps, 0);
  });

  it('returns empty signals for an empty transcript', () => {
    assert.deepEqual(extractMeddpiccSignals('').citations, []);
  });
});

describe('processProviderTranscript', () => {
  const payload = {
    meetingId: 'call_1',
    title: `Northstar ${EM_DASH} discovery`,
    sentences: FULL_CALL.split('\n').map((line) => {
      const [speaker_name, ...rest] = line.split(': ');
      return { speaker_name, text: rest.join(': ') };
    }),
  };
  const run = (over = {}) =>
    processProviderTranscript({
      provider: 'fireflies',
      payload,
      dealId: DEAL_ID,
      missingStageGateFields: ['economic_buyer', 'competitors', 'pain_points', 'close_date'],
      targetStage: 'proposal',
      ...over,
    });

  it('proposes fills only for missing fields the call has evidence for', () => {
    const { normalized, stageGateDiffProposal: card } = run();
    assertQueueable(card);
    assert.equal(card.intent, 'stage_gate_autofill');
    assert.ok(!('from_email' in card.payload), 'approving a field fill must not send email');
    assert.deepEqual(
      card.payload.field_diff.map((d) => [d.field, d.meddpicc_field]),
      [
        ['economic_buyer', 'economic_buyer'],
        ['competitors', 'competition'],
        ['pain_points', 'identify_pain'],
      ],
    );
    assert.equal(card.payload.field_diff[0].proposed_value, 'Dana Lee (CFO)');
    assert.equal(card.payload.field_diff[1].proposed_value, 'Salesforce, HubSpot');
    assert.deepEqual(card.payload.still_missing, ['close_date']);
    for (const diff of card.payload.field_diff) {
      assert.ok(normalized.transcriptText.includes(diff.quote));
      assert.ok(!diff.proposed_value.includes(EM_DASH));
    }
  });

  it('creates memories the crm_account_memories table accepts, each with its verbatim quote', () => {
    const { normalized, memoriesToCreate } = run();
    const allowed = ['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment'];
    assert.ok(memoriesToCreate.length >= 10);
    for (const memory of memoriesToCreate) {
      assert.ok(allowed.includes(memory.category), memory.category);
      assert.equal(memory.object_slug, 'deal');
      assert.equal(memory.record_id, DEAL_ID);
      assert.ok(memory.confidence_bps > 0 && memory.confidence_bps <= 10_000);
      assert.ok(!memory.summary.includes(EM_DASH));
      assert.ok(normalized.transcriptText.includes(memory.details.quote));
      assert.equal(memory.details.external_call_id, 'call_1');
    }
    assert.deepEqual(
      memoriesToCreate.filter((m) => m.category === 'competitor').map((m) => m.summary),
      ['Competitor: Salesforce', 'Competitor: HubSpot'],
    );
  });

  it('returns no proposal when nothing is missing or nothing can be filled', () => {
    assert.equal(run({ missingStageGateFields: undefined }).stageGateDiffProposal, null);
    assert.equal(run({ missingStageGateFields: ['close_date', 'constructor'] }).stageGateDiffProposal, null);
  });
});
