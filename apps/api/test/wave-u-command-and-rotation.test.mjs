import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGtmCommandSweepSummary,
  planMultiInboxBatchEnrollment,
  summarizeCadenceRunHealth,
} from '../dist/cadence-rotation.js';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';
import { computeBuyingCommitteeThreadingGaps, synthesizeGtmDreamingProposal } from '../dist/gtm-dreaming.js';
import {
  computeOriginBucketAnalytics,
  findDuplicateCaptureSubmission,
  isConsumerEmailDomain,
  mergeImmutableOriginBucket,
} from '../dist/gtm-router.js';
import { computeClosedLostRevivalRadar } from '../dist/revival-and-evidence.js';

describe('Wave U Multi-Inbox Sequence Rotation, Command Sweep & Unified Executive Digest', () => {
  it('rotates contacts across active mailboxes respecting daily caps and skipping ineligible contacts', () => {
    const plan = planMultiInboxBatchEnrollment({
      cadenceSlug: 'saas_outbound_3step',
      mailboxes: [
        { id: 'mb1', email_address: 'alice@archwayai.com', provider: 'gmail', status: 'active', daily_send_cap: 50, sent_today: 49 },
        { id: 'mb2', email_address: 'marcus@archwayai.com', provider: 'm365', status: 'active', daily_send_cap: 50, sent_today: 48 },
        { id: 'mb3', email_address: 'paused@archwayai.com', provider: 'gmail', status: 'paused', daily_send_cap: 100, sent_today: 0 },
      ],
      people: [
        { id: 'p1', primary_email_norm: 'one@acme.io', consent_state: 'opted_in' },
        { id: 'p2', primary_email_norm: 'two@acme.io', consent_state: 'opted_in' },
        { id: 'p3', primary_email_norm: 'three@acme.io', consent_state: 'opted_in' },
        { id: 'p4', primary_email_norm: 'four@acme.io', consent_state: 'opted_in' },
        { id: 'p5', primary_email_norm: 'optout@acme.io', consent_state: 'withdrawn' },
        { id: 'p6', primary_email_norm: null, consent_state: 'unknown' },
        { id: 'p7', primary_email_norm: 'already@acme.io', consent_state: 'opted_in' },
      ],
      existingRuns: [{ person_id: 'p7', cadence_slug: 'saas_outbound_3step', status: 'active' }],
    });

    assert.equal(plan.assignments.length, 3, 'Total remaining daily cap across mb1(1) + mb2(2) is 3');
    assert.equal(plan.assignments[0].mailbox_id, 'mb2', 'Highest remaining capacity mailbox goes first');
    assert.equal(plan.assignments[1].mailbox_id, 'mb1', 'Round-robin rotates to second active mailbox');
    assert.equal(plan.assignments[2].mailbox_id, 'mb2', 'Skips exhausted mb1 and assigns remaining slot on mb2');

    const skipByPerson = new Map(plan.skipped.map((s) => [s.person_id, s.reason]));
    assert.equal(skipByPerson.get('p4'), 'MAILBOX_CAPACITY_EXHAUSTED');
    assert.equal(skipByPerson.get('p5'), 'CONSENT_WITHDRAWN');
    assert.equal(skipByPerson.get('p6'), 'MISSING_EMAIL');
    assert.equal(skipByPerson.get('p7'), 'ALREADY_ENROLLED');
  });

  it('summarizes cadence run health, command sweep actions, and unified executive digest', () => {
    assert.equal(summarizeCadenceRunHealth([]).reply_pause_rate_pct, null);
    const cadenceHealth = summarizeCadenceRunHealth([
      { status: 'active' },
      { status: 'active' },
      { status: 'stopped_reply' },
      { status: 'completed' },
    ]);
    assert.equal(cadenceHealth.active, 2);
    assert.equal(cadenceHealth.stopped_reply, 1);
    assert.equal(cadenceHealth.reply_pause_rate_pct, 25);

    const originSource = {
      people: [
        {
          id: 'p1',
          primary_email_norm: 'a@acme.io',
          first_name: 'Alice',
          last_name: 'Kim',
          company_id: 'c1',
          custom_fields: { origin_bucket: 'pricing_estimator', gtm_motion_lane: 'HIGH', gtm_promoted: true },
          created_at: '2026-10-01T00:00:00.000Z',
        },
      ],
      companies: [
        { id: 'c1', name: 'Acme Cloud', domain_norm: 'acme.io', custom_fields: {}, created_at: '2026-10-01T00:00:00.000Z' },
      ],
      deals: [
        {
          id: 'd1',
          title: 'Acme Lost Timing',
          stage_slug: 'closed_lost',
          status: 'lost',
          amount_cents: 5_000_000,
          company_id: 'c1',
          primary_person_id: 'p1',
          custom_fields: {
            origin_bucket: 'pricing_estimator',
            deal_outcome: 'lost',
            reason_for_loss: 'Budget freeze until January 2027 board approval.',
            time_in_motion_days: 18,
          },
          created_at: '2026-10-02T00:00:00.000Z',
          updated_at: '2026-10-20T00:00:00.000Z',
        },
      ],
    };

    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource, '2026-12-25T00:00:00.000Z');
    const threadingGaps = computeBuyingCommitteeThreadingGaps([
      {
        id: 'd2',
        title: 'Northstar Enterprise',
        stage_slug: 'negotiation',
        amount_cents: 9_000_000,
        close_date: '2027-01-30',
        company_id: 'c2',
        company_name: 'Northstar Roasters',
        owner_id: 'alice',
        primary_person_id: 'p2',
        linked_people: [],
      },
    ]);
    const dreamingProposal = synthesizeGtmDreamingProposal({
      originBuckets,
      revivalRadar,
      threadingGaps,
      existingMarkdown: null,
    });

    const sweep = buildGtmCommandSweepSummary({
      dryRun: false,
      revivalRadar,
      threadingGaps,
      dreamingProposal,
      cadenceHealth,
      queuedRevivals: 1,
      queuedThreading: 1,
    });

    assert.equal(sweep.counts.revivals_ready_now, 1);
    assert.equal(sweep.counts.single_threaded_deals, 1);
    assert.equal(sweep.counts.dreaming_has_drift, true);
    assert.equal(sweep.queued.total_queued, 2);
    assert.ok(sweep.top_actions.some((a) => a.code === 'MULTI_THREAD_DEALS'));
    assert.ok(sweep.top_actions.some((a) => a.code === 'REVIVE_CLOSED_LOST'));
    assert.ok(sweep.top_actions.some((a) => a.code === 'APPROVE_GTM_DREAMING'));

    const digest = buildExecutivePipelineDigest({
      quarter: '2026-Q4',
      originBuckets,
      revivalRadar,
      threadingGaps,
      dreamingProposal,
    });
    assert.equal(digest.gtm_command_center.single_threaded_deals, 1);
    assert.equal(digest.gtm_command_center.ready_revivals, 1);
    assert.equal(digest.gtm_command_center.dreaming_has_drift, true);
    assert.match(digest.markdown, /GTM Command Center/);
    assert.match(digest.slack_summary, /1 single-threaded/);
  });

  it('Wave V suppresses existing customers, critical support escalations, and outbound interlocks in rotation plans', () => {
    const guarded = planMultiInboxBatchEnrollment({
      cadenceSlug: 'saas_outbound_3step',
      mailboxes: [
        { id: 'mb1', email_address: 'alice@archwayai.com', provider: 'gmail', status: 'active', daily_send_cap: 50, sent_today: 0 },
      ],
      people: [
        { id: 'p_ok', primary_email_norm: 'prospect@acme.io', consent_state: 'opted_in' },
        { id: 'p_cust', primary_email_norm: 'buyer@customer.io', consent_state: 'opted_in', is_existing_customer: true },
        { id: 'p_sup', primary_email_norm: 'vp@escalated.io', consent_state: 'opted_in', has_open_critical_support: true },
      ],
      existingRuns: [],
    });

    assert.equal(guarded.assignments.length, 1);
    assert.equal(guarded.assignments[0].person_id, 'p_ok');
    const skipMap = new Map(guarded.skipped.map((s) => [s.person_id, s.reason]));
    assert.equal(skipMap.get('p_cust'), 'EXISTING_CUSTOMER_SUPPRESSED');
    assert.equal(skipMap.get('p_sup'), 'OPEN_CRITICAL_SUPPORT_ESCALATION');

    const interlocked = planMultiInboxBatchEnrollment({
      cadenceSlug: 'saas_outbound_3step',
      mailboxes: [
        { id: 'mb1', email_address: 'alice@archwayai.com', provider: 'gmail', status: 'active', daily_send_cap: 50, sent_today: 0 },
      ],
      people: [{ id: 'p_ok', primary_email_norm: 'prospect@acme.io', consent_state: 'opted_in' }],
      existingRuns: [],
      outboundInterlocked: true,
    });
    assert.equal(interlocked.assignments.length, 0);
    assert.equal(interlocked.skipped[0]?.reason, 'OUTBOUND_INTERLOCK_ACTIVE');
  });

  it('Wave V guards consumer email domains and detects duplicate GTM capture submission_ids', () => {
    assert.equal(isConsumerEmailDomain('gmail.com'), true);
    assert.equal(isConsumerEmailDomain('hey.com'), true);
    assert.equal(isConsumerEmailDomain('pm.me'), true);
    assert.equal(isConsumerEmailDomain('archwayai.com'), false);

    const first = mergeImmutableOriginBucket({}, 'pricing_estimator', {
      eventType: 'completed_pricing_calculator',
      submissionId: 'sub_abc_123',
      nowIso: '2026-12-25T12:00:00.000Z',
    });
    assert.equal(findDuplicateCaptureSubmission(first.custom_fields, 'sub_abc_123'), true);
    assert.equal(findDuplicateCaptureSubmission(first.custom_fields, 'sub_other_999'), false);
    assert.equal(findDuplicateCaptureSubmission(first.custom_fields, undefined), false);
  });
});

it('keeps paused runs and revoked consent out of reviewed enrollment', () => {
  const plan = planMultiInboxBatchEnrollment({
    cadenceSlug:'renewal', mailboxes:[{id:'m',email_address:'rep@example.test'}],
    people:[{id:'a',primary_email:'a@example.test'}, {id:'b',primary_email:'b@example.test',consent_state:'revoked'}],
    existingRuns:[{person_id:'a',cadence_slug:'renewal',status:'paused'}],
  });
  assert.deepEqual(plan.assignments, []);
  assert.deepEqual(plan.skipped.map(item => item.reason), ['ALREADY_ENROLLED','CONSENT_WITHDRAWN']);
});

it('excludes capture-only BCC mailboxes from multi-inbox cadence rotation', () => {
  const plan = planMultiInboxBatchEnrollment({
    cadenceSlug: 'outbound_q1',
    mailboxes: [
      { id: 'mb_bcc', email_address: 'bcc-capture@archwayai.com', provider: 'bcc', status: 'active', daily_send_cap: 500, sent_today: 0 },
      { id: 'mb_gmail', email_address: 'rep@archwayai.com', provider: 'gmail', status: 'active', daily_send_cap: 2, sent_today: 1 },
    ],
    people: [
      { id: 'p1', primary_email_norm: 'one@acme.io', consent_state: 'granted' },
      { id: 'p2', primary_email_norm: 'two@acme.io', consent_state: 'granted' },
    ],
    existingRuns: [],
  });
  assert.equal(plan.mailbox_summary.length, 1);
  assert.equal(plan.mailbox_summary[0].mailbox_id, 'mb_gmail');
  assert.equal(plan.assignments.length, 1);
  assert.equal(plan.assignments[0].mailbox_id, 'mb_gmail');
  assert.deepEqual(plan.skipped, [{ person_id: 'p2', reason: 'MAILBOX_CAPACITY_EXHAUSTED' }]);

  const bccOnly = planMultiInboxBatchEnrollment({
    cadenceSlug: 'outbound_q1',
    mailboxes: [
      { id: 'mb_bcc', email_address: 'bcc-capture@archwayai.com', provider: 'bcc', status: 'active', daily_send_cap: 100, sent_today: 0 },
    ],
    mailboxIds: ['mb_bcc'],
    people: [{ id: 'p1', primary_email_norm: 'one@acme.io', consent_state: 'granted' }],
    existingRuns: [],
  });
  assert.equal(bccOnly.assignments.length, 0);
  assert.equal(bccOnly.mailbox_summary.length, 0);
  assert.deepEqual(bccOnly.skipped, [{ person_id: 'p1', reason: 'MAILBOX_CAPACITY_EXHAUSTED' }]);
});
