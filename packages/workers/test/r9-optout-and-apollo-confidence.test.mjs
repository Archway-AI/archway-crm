import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GmailWorkspaceAdapter } from '@archwayai/crm-mail';
import {
  classifyBuyerReplyIntent,
  classifyBuyerReplyWithAi,
  enrichApolloProspects,
  prepareMailboxMessage,
  processInboundReplyIntent,
} from '../dist/index.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Round 9 P0-5: Expanded ordinary opt-out directives & ambiguous compliance review fallback', () => {
  const base = { fromEmail: 'buyer@example.test', subject: 'Re: Quick question' };

  const positiveReplies = [
    'Please stop. Thanks!',
    'Stop please',
    'Please stop',
    'Please remove us from your mailing list',
    'I do not want to receive any more emails',
    'We do not want to receive any more emails',
    'Remove us from your list',
    'Take us off your mailing list',
    'Please stop contacting us',
    "Don't want any more emails",
    'No longer interested, please stop',
    'Please stop sending us emails.',
    'Remove our company from your mailing list',
    'Unsubscribe us please',
  ];

  for (const bodyText of positiveReplies) {
    it(`classifies ${JSON.stringify(bodyText)} as unsubscribe_optout (and prepareMailboxMessage marks explicitOptOut=true)`, () => {
      const res = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.equal(res.intent, 'unsubscribe_optout');
      assert.equal(res.proposalKind, 'opt_out_compliance');
      assert.ok(res.extractedSignals.optOutPhrase, `expected optOutPhrase for ${bodyText}`);

      const prepared = prepareMailboxMessage(
        {
          externalMessageId: 'msg_optout',
          direction: 'inbound',
          fromEmail: base.fromEmail,
          toEmails: ['rep@archway.test'],
          subject: base.subject,
          bodyText,
          bodyAvailable: true,
          bodyOmittedByPrivacyTier: false,
          occurredAt: '2027-01-01T12:00:00Z',
        },
        'full_content',
      );
      assert.equal(prepared.explicitOptOut, true);
    });
  }

  const negativeControls = [
    "Don't stop sending product updates",
    'Can we stop by your office next Tuesday?',
    "Please don't hesitate to contact me again",
    "Great demo! Let's talk.\n\nOn Mon, Rep wrote:\n> Click here to unsubscribe",
    'Please stop by our booth at the conference.',
    'Can we remove 2 seats from the quote?',
    "If you don't email me by Friday we will pick this up Monday.",
    'Please do not unsubscribe me.',
    "I don't want to opt out.",
  ];

  for (const bodyText of negativeControls) {
    it(`keeps negative control ${JSON.stringify(bodyText)} out of opt-out and compliance review`, () => {
      const res = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.notEqual(res.intent, 'unsubscribe_optout');
      assert.notEqual(res.requiresComplianceReview, true);
    });
  }

  const ambiguousCandidates = [
    "Not sure why I'm on this list",
    'Wrong person, stop sending to this address?',
    'How did you get my email address?',
    'Can we pause outreach for a while?',
  ];

  for (const bodyText of ambiguousCandidates) {
    it(`flags ambiguous withdrawal ${JSON.stringify(bodyText)} with requiresComplianceReview=true and blocks LLM downgrade`, async () => {
      const det = classifyBuyerReplyIntent({ ...base, bodyText });
      assert.notEqual(det.intent, 'unsubscribe_optout');
      assert.equal(det.requiresComplianceReview, true);
      assert.equal(det.proposalKind, 'opt_out_compliance');
      assert.equal(det.risk, 'high');
      assert.equal(det.draftReplyText, '');
      assert.ok(det.extractedSignals.complianceReviewPhrase);

      let llmCalled = false;
      const aiRes = await classifyBuyerReplyWithAi(
        {
          provider: 'gemini',
          model: 'gemini-test',
          configured: true,
          async completeJson() {
            llmCalled = true;
            return {
              provider: 'gemini',
              model: 'gemini-test',
              latencyMs: 5,
              json: { intent: 'general_question', confidenceBps: 9000 },
            };
          },
        },
        { ...base, bodyText },
      );
      assert.equal(llmCalled, false, 'LLM must not override ambiguous compliance review hold');
      assert.equal(aiRes.classification.requiresComplianceReview, true);
      assert.equal(aiRes.classification.proposalKind, 'opt_out_compliance');
    });
  }

  it('processInboundReplyIntent persists a pending opt_out_review compliance proposal for ambiguous candidates', async () => {
    const personId = '01955555-0000-7000-8000-000000000901';
    const createdProposals = [];
    const mockClient = {
      release() {},
      async query(sql, params) {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.includes('INSERT INTO public.crm_agent_proposals')) {
          createdProposals.push({ sql: text, params });
          return {
            rows: [{ id: '01955555-0000-7000-8000-000000000999', kind: params[1], intent: params[2], status: params[5] }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const out = await processInboundReplyIntent(
      {
        pool: { connect: async () => mockClient },
        repo: {
          async getRecord(_ctx, slug, id) {
            return { record: { id, object_slug: slug } };
          },
          async createActivity() {
            return { id: 'act_1' };
          },
        },
      },
      { orgId: 'org_r9_review', actorId: 'usr_admin', actorKind: 'person', sourceKind: 'sync', role: 'admin' },
      {
        fromEmail: 'buyer@example.test',
        subject: 'Re: Outreach',
        bodyText: "Not sure why I'm on this list",
        personId,
      },
    );

    assert.equal(out.classification.requiresComplianceReview, true);
    assert.equal(out.proposal?.kind, 'opt_out_compliance');
    assert.equal(out.proposal?.intent, 'opt_out_review');
    assert.equal(out.proposal?.status, 'pending');
    assert.equal(createdProposals.length, 1);
  });

  it('R9 P1-1 + P0-5 integration: Gmail DRAFT containing "Please unsubscribe me" never reaches inbound reply opt-out processing', async () => {
    const gmail = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/history')) {
          return jsonResponse({
            historyId: '200',
            history: [{ messagesAdded: [{ message: { id: 'draft_optout_1', threadId: 'thr_1' } }] }],
          });
        }
        if (u.includes('/users/me/messages/draft_optout_1')) {
          return jsonResponse({
            id: 'draft_optout_1',
            threadId: 'thr_1',
            labelIds: ['DRAFT'],
            snippet: 'Please unsubscribe me',
            internalDate: String(Date.parse('2027-01-01T12:00:00Z')),
            payload: {
              headers: [
                { name: 'From', value: 'founder@acme.example' },
                { name: 'To', value: 'prospect@example.com' },
                { name: 'Subject', value: 'Draft' },
              ],
            },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const synced = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_gmail' });
    assert.equal(synced.messages.length, 0);
    assert.equal(synced.nextCursor.historyId, '200');
    assert.equal(synced.nextCursor.syncHealth, 'healthy');
    const prepared = synced.messages.map((m) => prepareMailboxMessage(m, 'full_content'));
    assert.equal(prepared.filter((m) => m.explicitOptOut).length, 0);
  });
});

describe('Round 9 P1-2: Apollo apollo_id match separated from attribute & confidence verification', () => {
  it('Astra R9 P1-2 counterexample (single & bulk): matching apollo_id + Bob Jones @ b.example vs Sam Smith @ a.example + low confidence + email_confidence 0.1 -> matched=false, conflicting, email=null', async () => {
    const target = {
      person_id: '00000000-0000-4000-8000-000000000912',
      apollo_id: 'ap_sam_001',
      first_name: 'Sam',
      last_name: 'Smith',
      domain: 'a.example',
    };
    const returnedPerson = {
      id: 'ap_sam_001',
      first_name: 'Bob',
      last_name: 'Jones',
      email: 'bob.jones@b.example',
      email_status: 'extrapolated',
      match_confidence: 'low',
      email_confidence: 0.1,
      organization: {
        name: 'Beta Corp',
        primary_domain: 'b.example',
      },
    };

    const single = await enrichApolloProspects({
      apiKey: 'apollo-r9-key',
      targets: [target],
      fetchImpl: async () => jsonResponse({ credits_consumed: 1, person: returnedPerson }),
    });

    const bulk = await enrichApolloProspects({
      apiKey: 'apollo-r9-key',
      targets: [
        target,
        {
          person_id: '00000000-0000-4000-8000-000000000913',
          apollo_id: 'ap_ok_002',
          first_name: 'Maya',
          last_name: 'Chen',
          domain: 'northstar.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          credits_consumed: 2,
          matches: [
            returnedPerson,
            {
              id: 'ap_ok_002',
              first_name: 'Maya',
              last_name: 'Chen',
              email: 'maya@northstar.example',
              email_status: 'verified',
              email_confidence: 0.95,
              organization: { name: 'Northstar', primary_domain: 'northstar.example' },
            },
          ],
        }),
    });

    for (const m of [single.matches[0], bulk.matches[0]]) {
      assert.equal(m.matched, false);
      assert.equal(m.disposition, 'conflicting');
      assert.equal(m.email, null);
      assert.equal(m.first_name, null);
      assert.equal(m.last_name, null);
      assert.equal(m.company, null);
      assert.equal(m.provenance.apollo_id_matched, true);
      assert.equal(m.provenance.confidenceLabel, 'low');
      assert.equal(m.provenance.email_confidence, 0.1);
      assert.deepEqual(m.identity_conflict, {
        expected_apollo_id: 'ap_sam_001',
        returned_apollo_id: 'ap_sam_001',
        reason: 'attribute_conflict',
      });
    }
    assert.deepEqual(single.matches[0], bulk.matches[0]);
    assert.equal(bulk.matches[1].matched, true);
    assert.equal(bulk.matches[1].disposition, 'verified');
    assert.equal(bulk.matches[1].email, 'maya@northstar.example');
  });

  it('rejects conflicting name + domain on matching apollo_id even when match_confidence is high', async () => {
    const out = await enrichApolloProspects({
      apiKey: 'apollo-r9-key',
      targets: [
        {
          person_id: 'p-conflict-high',
          apollo_id: 'ap_same_1',
          first_name: 'Sam',
          last_name: 'Smith',
          domain: 'a.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_same_1',
            first_name: 'Bob',
            last_name: 'Jones',
            email: 'bob@b.example',
            match_confidence: 'high',
            email_confidence: 0.9,
            organization: { primary_domain: 'b.example' },
          },
        }),
    });

    const m = out.matches[0];
    assert.equal(m.matched, false);
    assert.equal(m.disposition, 'conflicting');
    assert.equal(m.email, null);
    assert.equal(m.provenance.apollo_id_matched, true);
  });

  it('classifies matching apollo_id with consistent identity but low match_confidence as low_confidence (matched=false)', async () => {
    const out = await enrichApolloProspects({
      apiKey: 'apollo-r9-key',
      targets: [
        {
          person_id: 'p-low-match',
          apollo_id: 'ap_low_1',
          first_name: 'Sam',
          last_name: 'Smith',
          domain: 'a.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_low_1',
            first_name: 'Sam',
            last_name: 'Smith',
            email: 'sam@a.example',
            match_confidence: 'low',
            organization: { primary_domain: 'a.example' },
          },
        }),
    });

    const m = out.matches[0];
    assert.equal(m.matched, false);
    assert.equal(m.disposition, 'low_confidence');
    assert.equal(m.email, null);
    assert.equal(m.provenance.apollo_id_matched, true);
  });

  it('keeps verified match when apollo_id & identity agree and match_confidence is ok, but withholds email when email_confidence < 0.5', async () => {
    const out = await enrichApolloProspects({
      apiKey: 'apollo-r9-key',
      targets: [
        {
          person_id: 'p-low-email',
          apollo_id: 'ap_ok_low_email',
          first_name: 'Sam',
          last_name: 'Smith',
          domain: 'a.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_ok_low_email',
            first_name: 'Sam',
            last_name: 'Smith',
            title: 'VP Engineering',
            email: 'guess@a.example',
            email_status: 'extrapolated',
            match_confidence: 'high',
            email_confidence: 0.1,
            organization: { name: 'Alpha Inc', primary_domain: 'a.example' },
          },
        }),
    });

    const m = out.matches[0];
    assert.equal(m.matched, true);
    assert.equal(m.disposition, 'verified');
    assert.equal(m.first_name, 'Sam');
    assert.equal(m.last_name, 'Smith');
    assert.equal(m.title, 'VP Engineering');
    assert.equal(m.email, null, 'email_confidence 0.1 (< 0.5) must withhold email for human review');
    assert.equal(m.provenance.apollo_id_matched, true);
    assert.equal(m.provenance.low_confidence_email_withheld, true);
    assert.equal(m.provenance.email_confidence, 0.1);
  });

  it('Wave 15B P1-6: classifies same apollo_id + matching name + changed employer domain (alpha.example -> beta.example) as probable_employment_change (NOT verified), employer_conflict without name, and ambiguous_identity on partial name conflict', async () => {
    const empChange = await enrichApolloProspects({
      apiKey: 'apollo-w15b-key',
      targets: [
        {
          person_id: 'p-emp-change',
          apollo_id: 'ap_jane_1',
          first_name: 'Jane',
          last_name: 'Doe',
          domain: 'alpha.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_jane_1',
            first_name: 'Jane',
            last_name: 'Doe',
            title: 'VP Engineering',
            email: 'jane.doe@beta.example',
            email_status: 'verified',
            match_confidence: 'high',
            email_confidence: 0.95,
            organization: { name: 'Beta Corp', primary_domain: 'beta.example' },
          },
        }),
    });

    const m1 = empChange.matches[0];
    assert.equal(m1.matched, false, 'employer change must not auto-overwrite active contact');
    assert.equal(m1.disposition, 'probable_employment_change');
    assert.equal(m1.email, null);
    assert.equal(m1.provenance.disposition, 'probable_employment_change');
    assert.equal(m1.provenance.requires_review, true);
    assert.equal(m1.provenance.prior_domain, 'alpha.example');
    assert.equal(m1.provenance.returned_domain, 'beta.example');
    assert.equal(m1.provenance.candidate_email, 'jane.doe@beta.example');
    assert.equal(m1.identity_conflict?.reason, 'employer_domain_changed');

    const empConflictNoName = await enrichApolloProspects({
      apiKey: 'apollo-w15b-key',
      targets: [
        {
          person_id: 'p-emp-conflict',
          apollo_id: 'ap_id_only',
          domain: 'alpha.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_id_only',
            first_name: 'Jane',
            last_name: 'Doe',
            email: 'jane@beta.example',
            email_status: 'verified',
            organization: { primary_domain: 'beta.example' },
          },
        }),
    });
    assert.equal(empConflictNoName.matches[0].matched, false);
    assert.equal(empConflictNoName.matches[0].disposition, 'employer_conflict');
    assert.equal(empConflictNoName.matches[0].email, null);

    const partialNameConflict = await enrichApolloProspects({
      apiKey: 'apollo-w15b-key',
      targets: [
        {
          person_id: 'p-ambig',
          apollo_id: 'ap_ambig_1',
          first_name: 'Sam',
          last_name: 'Smith',
          domain: 'alpha.example',
        },
      ],
      fetchImpl: async () =>
        jsonResponse({
          person: {
            id: 'ap_ambig_1',
            first_name: 'Jordan',
            last_name: 'Smith',
            email: 'jordan.smith@alpha.example',
            email_status: 'verified',
            organization: { primary_domain: 'alpha.example' },
          },
        }),
    });
    assert.equal(partialNameConflict.matches[0].matched, false);
    assert.equal(partialNameConflict.matches[0].disposition, 'ambiguous_identity');
    assert.equal(partialNameConflict.matches[0].email, null);
  });
});
