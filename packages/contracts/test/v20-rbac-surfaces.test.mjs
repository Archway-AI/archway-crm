import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { customRolePolicySchema, RbacDeniedError, resolveEffectiveRolePolicy } from '../dist/rbac.js';
import {
  filterAndMaskHybridSearchHits,
  filterAndMaskInboxThreads,
  filterAndMaskPipelineBoard,
  filterAndMaskPipelineStageDeals,
  filterAndMaskRecordContext,
  filterAndMaskRevenueReport,
  filterAndMaskTodayBriefing,
} from '../dist/rbac-surfaces.js';

// Fixtures follow the payloads built in packages/db (repository.ts, phase2.ts, search.ts).

const ME = 'rep_me';
const PEER = 'rep_peer';

const policyFor = (rules_json) =>
  resolveEffectiveRolePolicy(
    [customRolePolicySchema.parse({ slug: 'p_one', name: 'p', rules_json, assigned_actor_ids_json: [ME] })],
    ME,
    'rep',
  );
const OPEN = policyFor({});
const hide = (object, ...fields) => policyFor({ [object]: { hidden_fields: fields } });
const noRead = (object) => policyFor({ [object]: { object_access: { read: false } } });
const scoped = (object, row_scope = 'owned') => policyFor({ [object]: { row_scope } });

const denied = (message) => (err) => {
  assert.ok(err instanceof RbacDeniedError);
  assert.equal(err.code, 'RBAC_OBJECT_FORBIDDEN');
  if (message) assert.match(err.message, message);
  return true;
};

const assertNoLeak = (value, ...secrets) => {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(String(secret)), `leaked ${secret} in ${text}`);
};

/** Runs `fn` on a copy and fails if it mutated that copy. */
const pure = (input, fn) => {
  const copy = structuredClone(input);
  const out = fn(copy);
  assert.deepEqual(copy, input, 'input was mutated');
  return out;
};

const deal = (id, owner_id, amount_cents, extra = {}) => ({
  id,
  title: `Deal ${id}`,
  owner_id,
  stage_slug: 'proposal',
  status: 'open',
  amount_cents,
  probability_bps: 5000,
  weighted_cents: amount_cents / 2,
  currency: 'USD',
  company_id: 'c1',
  company_name: 'Northstar',
  company_domain: 'northstar.io',
  custom_fields: { margin_note: 'thin-margin' },
  ...extra,
});

// =========================================================================

describe('filterAndMaskPipelineBoard', () => {
  const column = (slug, deals) => ({
    stage: { slug, probability_bps: 5000 },
    dealCount: deals.length,
    rawCents: deals.reduce((t, d) => t + d.amount_cents, 0),
    weightedCents: deals.reduce((t, d) => t + d.weighted_cents, 0),
    deals,
  });
  const BOARD = {
    pipeline: { slug: 'sales' },
    availablePipelines: [{ slug: 'sales', name: 'Sales', is_default: true }],
    totals: { dealCount: 4, rawCents: 11_111_000, weightedCents: 5_555_500, currency: 'USD' },
    columns: [
      column('proposal', [deal('d1', ME, 10_000_000), deal('d2', PEER, 1_000_000)]),
      column('won', [deal('d3', ME, 100_000), deal('d4', null, 11_000)]),
    ],
  };
  const run = (policy, team) => pure(BOARD, (b) => filterAndMaskPipelineBoard(b, policy, ME, team));

  it('returns an unrestricted board unchanged', () => {
    assert.deepEqual(run(OPEN), BOARD);
  });

  it('checks currency separately for the visible board and each column', () => {
    const mine = deal('mine', ME, 600, { currency: 'GBP' });
    const theirs = deal('theirs', PEER, 1000);
    const board = {
      ...BOARD,
      totals: { ...BOARD.totals, dealCount: 2 },
      columns: [column('proposal', [mine, theirs])],
    };
    const both = filterAndMaskPipelineBoard(board, OPEN, ME);
    assert.deepEqual(both.totals, { dealCount: 2, rawCents: null, weightedCents: null, currency: null });
    assert.equal(both.columns[0].rawCents, null);
    assert.equal(both.columns[0].weightedCents, null);
    const split = filterAndMaskPipelineBoard({
      ...board, columns: [column('proposal', [mine]), column('won', [theirs])],
    }, OPEN, ME);
    assert.deepEqual(split.totals, both.totals);
    assert.deepEqual(split.columns.map(col => col.rawCents), [600, 1000]);
    const owned = filterAndMaskPipelineBoard(board, scoped('deal'), ME);
    assert.deepEqual(owned.totals, { dealCount: 1, rawCents: 600, weightedCents: 300, currency: 'GBP' });
    const hidden = filterAndMaskPipelineBoard(board, hide('deal', 'amount_cents', 'currency'), ME);
    assert.deepEqual(hidden.totals, { dealCount: 2, rawCents: 0, weightedCents: 0, currency: null });
  });

  it('keeps an unscoped deal count that includes deals without a column', () => {
    const orphaned = { ...BOARD, totals: { ...BOARD.totals, dealCount: 5 } };
    assert.equal(filterAndMaskPipelineBoard(orphaned, OPEN, ME).totals.dealCount, 5);
    assert.equal(filterAndMaskPipelineBoard(orphaned, scoped('deal'), ME).totals.dealCount, 2);
  });

  it('throws when deals are unreadable, by name or by wildcard', () => {
    assert.throws(() => run(noRead('deal')), denied(/read on 'deal'/));
    assert.throws(() => run(noRead('*')), denied());
  });

  it('drops other owners and unowned deals, then recomputes every total', () => {
    const out = run(scoped('deal'));
    assert.deepEqual(out.columns.map((c) => c.deals.map((d) => d.id)), [['d1'], ['d3']]);
    assert.deepEqual(
      out.columns.map(({ dealCount, rawCents, weightedCents }) => ({ dealCount, rawCents, weightedCents })),
      [
        { dealCount: 1, rawCents: 10_000_000, weightedCents: 5_000_000 },
        { dealCount: 1, rawCents: 100_000, weightedCents: 50_000 },
      ],
    );
    assert.deepEqual(out.totals, { dealCount: 2, rawCents: 10_100_000, weightedCents: 5_050_000, currency: 'USD' });
  });

  it('admits teammates under team scope only when team ids are supplied', () => {
    assert.equal(run(scoped('deal', 'team'), [PEER]).totals.dealCount, 3);
    assert.equal(run(scoped('deal', 'team')).totals.dealCount, 2);
  });

  it('removes the amount, the weighted value derived from it, and both sums', () => {
    const out = run(hide('deal', 'amount_cents'));
    for (const c of out.columns) {
      assert.equal(c.rawCents, 0);
      assert.equal(c.weightedCents, 0);
      for (const d of c.deals) assert.ok(!('amount_cents' in d) && !('weighted_cents' in d));
    }
    assert.deepEqual(out.totals, { dealCount: 4, rawCents: 0, weightedCents: 0, currency: 'USD' });
    assertNoLeak(out, 10_000_000, 5_000_000, 11_000_000);
  });

  it('hides only weighted values when weighted_cents or probability_bps is hidden', () => {
    for (const field of ['weighted_cents', 'probability_bps']) {
      const out = run(hide('deal', field));
      assert.equal(out.totals.weightedCents, 0, field);
      assert.equal(out.totals.rawCents, 11_111_000, field);
      assert.ok(out.columns.every((c) => c.deals.every((d) => !('weighted_cents' in d))), field);
    }
  });

  it('still applies row scope when owner_id is itself hidden', () => {
    const out = run(policyFor({ deal: { row_scope: 'owned', hidden_fields: ['owner_id'] } }));
    assert.equal(out.totals.dealCount, 2);
    assertNoLeak(out, ME);
  });

  it('masks custom fields and columns joined from an unreadable company', () => {
    assertNoLeak(run(hide('deal', 'margin_note')), 'thin-margin');
    assertNoLeak(run(noRead('company')), 'Northstar', 'northstar.io');
    const nameOnly = run(hide('company', 'name')).columns[0].deals[0];
    assert.ok(!('company_name' in nameOnly));
    assert.equal(nameOnly.company_domain, 'northstar.io');
  });

  it('tolerates an empty board', () => {
    assert.deepEqual(filterAndMaskPipelineBoard({}, OPEN, ME), {
      totals: { dealCount: 0, rawCents: 0, weightedCents: 0 },
      columns: [],
    });
  });

  it('preserves authoritative SQL-scoped aggregates across paginated stages and masks concealed fields', () => {
    const paginatedBoard = {
      sqlScopedAggregates: true,
      paginated: true,
      stageLimit: 1,
      sort: 'amount_desc',
      availableOwners: [ME, PEER],
      pipeline: { slug: 'sales' },
      availablePipelines: [{ slug: 'sales', name: 'Sales', is_default: true }],
      totals: {
        dealCount: 42,
        openDealCount: 38,
        rottingCount: 7,
        rawCents: null,
        weightedCents: null,
        currency: null,
        totalsByCurrency: {
          USD: { dealCount: 30, rawCents: 90_000_000, weightedCents: 45_000_000, rottingCount: 5 },
          JPY: { dealCount: 12, rawCents: 500_000, weightedCents: 250_000, rottingCount: 2 },
        },
        openTotalsByCurrency: {
          USD: { dealCount: 26, rawCents: 80_000_000, weightedCents: 40_000_000, rottingCount: 5 },
          JPY: { dealCount: 12, rawCents: 500_000, weightedCents: 250_000, rottingCount: 2 },
        },
      },
      columns: [
        {
          stage: { slug: 'proposal', probability_bps: 5000 },
          dealCount: 25,
          rottingCount: 5,
          rawCents: 60_000_000,
          weightedCents: 30_000_000,
          totalsByCurrency: {
            USD: { dealCount: 25, rawCents: 60_000_000, weightedCents: 30_000_000, rottingCount: 5 },
          },
          nextCursor: 'cursor_page_2',
          hasMore: true,
          deals: [deal('d1', ME, 10_000_000)],
        },
      ],
    };

    // Owned/team scope preserves SQL-computed totals (does NOT collapse dealCount from 25 -> 1)
    // and preserves null mixed-currency rawCents/weightedCents
    for (const policy of [OPEN, scoped('deal', 'owned'), scoped('deal', 'team')]) {
      const out = pure(paginatedBoard, (b) => filterAndMaskPipelineBoard(b, policy, ME, [PEER]));
      assert.equal(out.totals.dealCount, 42);
      assert.equal(out.totals.openDealCount, 38);
      assert.equal(out.totals.rottingCount, 7);
      assert.equal(out.totals.rawCents, null);
      assert.equal(out.totals.weightedCents, null);
      assert.equal(out.totals.currency, null);
      assert.equal(out.totals.openTotalsByCurrency.JPY.rawCents, 500_000);
      assert.equal(out.columns[0].dealCount, 25);
      assert.equal(out.columns[0].nextCursor, 'cursor_page_2');
      assert.equal(out.columns[0].hasMore, true);
      assert.equal(out.columns[0].deals.length, 1);
    }

    // Concealed amount_cents zeroes all money in totals + totalsByCurrency + openTotalsByCurrency
    const hiddenAmount = pure(paginatedBoard, (b) => filterAndMaskPipelineBoard(b, hide('deal', 'amount_cents'), ME));
    assert.equal(hiddenAmount.totals.dealCount, 42);
    assert.equal(hiddenAmount.totals.rawCents, 0);
    assert.equal(hiddenAmount.totals.weightedCents, 0);
    assert.deepEqual(hiddenAmount.totals.totalsByCurrency.USD, {
      dealCount: 30,
      rawCents: 0,
      weightedCents: 0,
      rottingCount: 5,
    });
    assert.deepEqual(hiddenAmount.totals.openTotalsByCurrency.JPY, {
      dealCount: 12,
      rawCents: 0,
      weightedCents: 0,
      rottingCount: 2,
    });
    assert.equal(hiddenAmount.columns[0].rawCents, 0);
    assert.equal(hiddenAmount.columns[0].weightedCents, 0);
    assert.equal(hiddenAmount.columns[0].totalsByCurrency.USD.rawCents, 0);
    assert.equal(hiddenAmount.columns[0].nextCursor, null);
    assertNoLeak(hiddenAmount, 90_000_000, 80_000_000, 60_000_000, 10_000_000, 500_000);

    // Defense in depth: even if board.sort is omitted or updated_desc, scrub any amount_desc cursor
    // while preserving safe updated_desc cursors for concealed amount_cents actors
    const encodedAmountCursor = Buffer.from(
      JSON.stringify({ s: 'amount_desc', v: 98_765_432, id: '00000000-0000-4000-8000-000000000001' }),
      'utf8',
    ).toString('base64url');
    const encodedUpdatedCursor = Buffer.from(
      JSON.stringify({ s: 'updated_desc', v: '2026-12-01T12:00:00.000000Z', id: '00000000-0000-4000-8000-000000000001' }),
      'utf8',
    ).toString('base64url');
    const mixedCursorBoard = {
      ...paginatedBoard,
      sort: 'updated_desc',
      columns: [
        { ...paginatedBoard.columns[0], nextCursor: encodedAmountCursor },
        { ...paginatedBoard.columns[0], stage: { slug: 'negotiation', probability_bps: 8000 }, nextCursor: encodedUpdatedCursor },
      ],
    };
    const scrubbed = pure(mixedCursorBoard, (b) => filterAndMaskPipelineBoard(b, hide('deal', 'amount_cents'), ME));
    assert.equal(scrubbed.columns[0].nextCursor, null);
    assert.equal(scrubbed.columns[1].nextCursor, encodedUpdatedCursor);
    assertNoLeak(scrubbed, encodedAmountCursor, 98_765_432);

    // Non-sqlScopedAggregates boards also scrub amount_desc cursors when amount_cents is concealed
    const legacyCursorBoard = {
      ...BOARD,
      sort: 'amount_desc',
      columns: [{ ...BOARD.columns[0], nextCursor: encodedAmountCursor, hasMore: true }],
    };
    const legacyScrubbed = pure(legacyCursorBoard, (b) => filterAndMaskPipelineBoard(b, hide('deal', 'amount_cents'), ME));
    assert.equal(legacyScrubbed.columns[0].nextCursor, null);
    assertNoLeak(legacyScrubbed, encodedAmountCursor);

    // Concealed weighted_cents zeroes weightedCents only while preserving rawCents
    const hiddenWeighted = pure(paginatedBoard, (b) => filterAndMaskPipelineBoard(b, hide('deal', 'weighted_cents'), ME));
    assert.equal(hiddenWeighted.totals.totalsByCurrency.USD.rawCents, 90_000_000);
    assert.equal(hiddenWeighted.totals.totalsByCurrency.USD.weightedCents, 0);
    assert.equal(hiddenWeighted.columns[0].rawCents, 60_000_000);
    assert.equal(hiddenWeighted.columns[0].weightedCents, 0);

    // Concealed currency & owner_id redact currency maps and availableOwners
    const hiddenCcyOwner = pure(paginatedBoard, (b) =>
      filterAndMaskPipelineBoard(b, hide('deal', 'currency', 'owner_id'), ME),
    );
    assert.equal(hiddenCcyOwner.totals.currency, null);
    assert.deepEqual(hiddenCcyOwner.totals.totalsByCurrency, {});
    assert.deepEqual(hiddenCcyOwner.totals.openTotalsByCurrency, {});
    assert.deepEqual(hiddenCcyOwner.columns[0].totalsByCurrency, {});
    assert.deepEqual(hiddenCcyOwner.availableOwners, []);

    // Stage deal pagination mask enforces row scope and hides concealed fields
    const stageDeals = filterAndMaskPipelineStageDeals(
      [deal('d1', ME, 10_000_000), deal('d2', PEER, 1_000_000)],
      policyFor({ deal: { row_scope: 'owned', hidden_fields: ['amount_cents'] } }),
      ME,
    );
    assert.equal(stageDeals.length, 1);
    assert.equal(stageDeals[0].id, 'd1');
    assert.ok(!('amount_cents' in stageDeals[0]) && !('weighted_cents' in stageDeals[0]));
  });

  it('conceals derived PipelineBoard next-step fields when quote, task, or activity objects or fields are restricted', () => {
    const derivedDeal = deal('d_next', ME, 4_500_000, {
      pending_quote: true,
      pending_quote_title: 'Confidential Enterprise Order Form v3',
      pending_quote_status: 'pending_approval',
      next_task_title: 'Call CFO regarding redlines',
      next_task_due_at: '2027-02-18T17:00:00.000Z',
      next_activity_summary: 'Secret pricing walkthrough with procurement',
      custom_fields: {
        margin_note: 'thin-margin',
        pending_quote_title: 'Nested Confidential Order Form',
        next_activity_summary: 'Nested Secret Walkthrough',
      },
    });
    const derivedBoard = {
      ...BOARD,
      sqlScopedAggregates: true,
      columns: [column('proposal', [derivedDeal])],
    };
    const legacyDerivedBoard = {
      ...BOARD,
      columns: [column('proposal', [derivedDeal])],
    };

    const checkBothSurfaces = (policy, verify) => {
      const sqlOut = pure(derivedBoard, (b) => filterAndMaskPipelineBoard(b, policy, ME));
      const legacyOut = pure(legacyDerivedBoard, (b) => filterAndMaskPipelineBoard(b, policy, ME));
      const stageOut = pure([derivedDeal], (ds) => filterAndMaskPipelineStageDeals(ds, policy, ME));
      verify(sqlOut.columns[0].deals[0], 'board(sqlScoped)');
      verify(legacyOut.columns[0].deals[0], 'board(legacy)');
      verify(stageOut[0], 'stageDeals');
    };

    // Unrestricted policy preserves all derived fields
    checkBothSurfaces(OPEN, (d, label) => {
      assert.equal(d.pending_quote, true, label);
      assert.equal(d.pending_quote_title, 'Confidential Enterprise Order Form v3', label);
      assert.equal(d.pending_quote_status, 'pending_approval', label);
      assert.equal(d.next_task_title, 'Call CFO regarding redlines', label);
      assert.equal(d.next_task_due_at, '2027-02-18T17:00:00.000Z', label);
      assert.equal(d.next_activity_summary, 'Secret pricing walkthrough with procurement', label);
    });

    // Unreadable quote conceals pending_quote, pending_quote_title, and pending_quote_status
    checkBothSurfaces(noRead('quote'), (d, label) => {
      assert.equal('pending_quote' in d, false, label);
      assert.equal('pending_quote_title' in d, false, label);
      assert.equal('pending_quote_status' in d, false, label);
      assert.equal('pending_quote_title' in d.custom_fields, false, label);
      assertNoLeak(d, 'Confidential Enterprise Order Form v3', 'Nested Confidential Order Form', 'pending_approval');
      assert.equal(d.next_task_title, 'Call CFO regarding redlines', label);
      assert.equal(d.next_activity_summary, 'Secret pricing walkthrough with procurement', label);
    });

    // Concealing quote.title hides pending_quote_title (and string pending_quote) while keeping boolean pending_quote and status
    checkBothSurfaces(hide('quote', 'title'), (d, label) => {
      assert.equal(d.pending_quote, true, label);
      assert.equal('pending_quote_title' in d, false, label);
      assert.equal('pending_quote_title' in d.custom_fields, false, label);
      assert.equal(d.pending_quote_status, 'pending_approval', label);
      assertNoLeak(d, 'Confidential Enterprise Order Form v3', 'Nested Confidential Order Form');
    });
    const stringQuoteDeal = deal('d_str_q', ME, 1_000_000, { pending_quote: 'Secret Quote Title String' });
    const maskedStrQuote = filterAndMaskPipelineStageDeals([stringQuoteDeal], hide('quote', 'title'), ME)[0];
    assert.equal('pending_quote' in maskedStrQuote, false);
    assertNoLeak(maskedStrQuote, 'Secret Quote Title String');

    // Concealing quote.status hides pending_quote_status while keeping pending_quote and pending_quote_title
    checkBothSurfaces(hide('quote', 'status'), (d, label) => {
      assert.equal(d.pending_quote, true, label);
      assert.equal(d.pending_quote_title, 'Confidential Enterprise Order Form v3', label);
      assert.equal('pending_quote_status' in d, false, label);
      assertNoLeak(d, 'pending_approval');
    });

    // Unreadable task conceals next_task_title and next_task_due_at
    checkBothSurfaces(noRead('task'), (d, label) => {
      assert.equal('next_task_title' in d, false, label);
      assert.equal('next_task_due_at' in d, false, label);
      assertNoLeak(d, 'Call CFO regarding redlines', '2027-02-18T17:00:00.000Z');
      assert.equal(d.next_activity_summary, 'Secret pricing walkthrough with procurement', label);
      assert.equal(d.pending_quote_title, 'Confidential Enterprise Order Form v3', label);
    });

    // Concealing task.title or task.due_at masks only the corresponding field
    checkBothSurfaces(hide('task', 'title'), (d, label) => {
      assert.equal('next_task_title' in d, false, label);
      assert.equal(d.next_task_due_at, '2027-02-18T17:00:00.000Z', label);
      assertNoLeak(d, 'Call CFO regarding redlines');
    });
    checkBothSurfaces(hide('task', 'due_at'), (d, label) => {
      assert.equal(d.next_task_title, 'Call CFO regarding redlines', label);
      assert.equal('next_task_due_at' in d, false, label);
      assertNoLeak(d, '2027-02-18T17:00:00.000Z');
    });

    // Unreadable activity conceals next_task_title, next_task_due_at, AND next_activity_summary
    checkBothSurfaces(noRead('activity'), (d, label) => {
      assert.equal('next_task_title' in d, false, label);
      assert.equal('next_task_due_at' in d, false, label);
      assert.equal('next_activity_summary' in d, false, label);
      assert.equal('next_activity_summary' in d.custom_fields, false, label);
      assertNoLeak(
        d,
        'Call CFO regarding redlines',
        '2027-02-18T17:00:00.000Z',
        'Secret pricing walkthrough with procurement',
        'Nested Secret Walkthrough',
      );
      assert.equal(d.pending_quote_title, 'Confidential Enterprise Order Form v3', label);
    });

    // Any hidden field on activity conceals next_activity_summary
    checkBothSurfaces(hide('activity', 'body_text'), (d, label) => {
      assert.equal('next_activity_summary' in d, false, label);
      assert.equal('next_activity_summary' in d.custom_fields, false, label);
      assertNoLeak(d, 'Secret pricing walkthrough with procurement', 'Nested Secret Walkthrough');
      assert.equal(d.next_task_title, 'Call CFO regarding redlines', label);
    });
  });
});

// =========================================================================

describe('filterAndMaskRecordContext', () => {
  const quote = (id, deal_id) => ({
    id,
    deal_id,
    title: 'Order form',
    status: 'sent',
    total_cents: 987_654_321,
    subtotal_cents: 987_654_399,
    discount_cents: 78_111,
    line_items: [{ name: 'Seats', quantity: 3, unit_price_cents: 329_218_107, line_total_cents: 987_654_322 }],
  });
  const CTX = {
    object: { slug: 'deal', fields: [] },
    record: deal('d1', ME, 987_654_321),
    redirectedFrom: null,
    links: [
      { id: 'l1', source_object_slug: 'deal', target_object_slug: 'person', target_record_id: 'p1' },
      { id: 'l2', source_object_slug: 'deal', target_object_slug: 'project', target_record_id: 'x1' },
    ],
    related: {
      company: { id: 'c1', name: 'Northstar', arr_cents: 55_443_322, owner_id: ME },
      people: [
        { id: 'p1', first_name: 'Maya', primary_email_norm: 'maya@northstar.io', owner_id: ME },
        { id: 'p2', first_name: 'Omar', primary_email_norm: 'omar@northstar.io', owner_id: PEER },
      ],
      deals: [deal('d8', ME, 700_001), deal('d9', PEER, 800_002)],
      quotes: [quote('q1', 'd1')],
    },
    activities: [{ id: 'a1', kind: 'note', summary: 'Called' }],
    tasks: [],
    history: [
      {
        id: 'h1',
        action: 'record.updated',
        field_changes_json: {
          amount_cents: { before: 111_222_333, after: 987_654_321 },
          stage_slug: { before: 'qualification', after: 'proposal' },
          custom_fields: { before: { margin_note: 'old-margin' }, after: { margin_note: 'thin-margin', tier: 'a' } },
        },
      },
      { id: 'h2', action: 'record.merged', field_changes_json: { applied_fields: { amount_cents: 444_555_666 } } },
    ],
    relationshipBreakdown: null,
  };
  const run = (policy, slug = 'deal', ctx = CTX, team) =>
    pure(ctx, (c) => filterAndMaskRecordContext(c, slug, policy, ME, team));

  it('returns an unrestricted context unchanged', () => {
    assert.deepEqual(run(OPEN), CTX);
  });

  it('throws when the object is unreadable or the record is out of scope', () => {
    assert.throws(() => run(noRead('deal')), denied(/read on 'deal'/));
    for (const owner of [PEER, null, undefined]) {
      const ctx = { ...CTX, record: { ...CTX.record, owner_id: owner } };
      assert.throws(() => run(scoped('deal'), 'deal', ctx), denied(/restricts access to 'deal' record 'd1'/));
    }
    assert.throws(() => run(scoped('deal'), 'deal', {}), denied());
    const peers = { ...CTX, record: { ...CTX.record, owner_id: PEER } };
    assert.equal(run(scoped('deal', 'team'), 'deal', peers, [PEER]).record.id, 'd1');
  });

  it('removes a hidden amount from the record, related deals, quotes, line items and history', () => {
    const out = run(hide('deal', 'amount_cents'));
    assert.ok(!('amount_cents' in out.record) && !('weighted_cents' in out.record));
    const [q] = out.related.quotes;
    assert.deepEqual([q.total_cents, q.subtotal_cents, q.discount_cents], [null, null, null]);
    assert.deepEqual(q.line_items, [{ name: 'Seats', quantity: 3, unit_price_cents: null, line_total_cents: null }]);
    assert.equal(q.status, 'sent');
    assert.deepEqual(Object.keys(out.history[0].field_changes_json), ['stage_slug', 'custom_fields']);
    assertNoLeak(out, 987_654_321, 987_654_399, 78_111, 329_218_107, 987_654_322, 700_001, 111_222_333, 444_555_666);
  });

  it('removes hidden custom fields from both sides of an audit diff', () => {
    const out = run(hide('deal', 'margin_note'));
    assertNoLeak(out, 'old-margin', 'thin-margin');
    assert.deepEqual(out.history[0].field_changes_json.custom_fields, { before: {}, after: { tier: 'a' } });
  });

  it('empties each related collection the actor cannot read', () => {
    assert.equal(run(noRead('company')).related.company, null);
    assert.deepEqual(run(noRead('person')).related.people, []);
    assert.deepEqual(run(noRead('quote')).related.quotes, []);
    const person = { ...CTX, record: { id: 'p1', owner_id: ME }, history: [] };
    const out = run(noRead('deal'), 'person', person);
    assert.deepEqual([out.related.deals, out.related.quotes], [[], []]);
    assertNoLeak(out, 987_654_321, 700_001);
  });

  it('applies row scope and field masks to related rows', () => {
    const out = run(policyFor({ person: { row_scope: 'owned', hidden_fields: ['primary_email_norm'] } }));
    assert.deepEqual(out.related.people, [{ id: 'p1', first_name: 'Maya', owner_id: ME }]);
    assertNoLeak(run(hide('company', 'arr_cents')), 55_443_322);
  });

  it('drops related rows whose owner is unknown under a restricted scope', () => {
    const { owner_id: _owner, ...unowned } = CTX.related.company;
    const ctx = { ...CTX, related: { ...CTX.related, company: unowned } };
    assert.equal(run(scoped('company'), 'deal', ctx).related.company, null);
    assert.deepEqual(run(OPEN, 'deal', ctx).related.company, unowned);
  });

  it('keeps quotes of the authorized deal, and scopes quotes shown on other objects', () => {
    assert.equal(run(scoped('deal')).related.quotes.length, 1);
    const ctx = {
      ...CTX,
      record: { id: 'c1', owner_id: ME },
      related: { ...CTX.related, quotes: [quote('q8', 'd8'), quote('q9', 'd9')] },
    };
    assert.deepEqual(run(scoped('deal'), 'company', ctx).related.quotes.map((q) => q.id), ['q8']);
  });

  it('strips joined deal_owner_id on related quotes when deal.owner_id is hidden while preserving row_scope', () => {
    const ctx = {
      ...CTX,
      record: { id: 'c1', owner_id: ME },
      related: {
        ...CTX.related,
        deals: [],
        quotes: [
          { ...quote('q_mine', 'd_mine'), deal_owner_id: ME },
          { ...quote('q_peer', 'd_peer'), deal_owner_id: PEER },
        ],
      },
    };
    const policy = policyFor({ deal: { row_scope: 'owned', hidden_fields: ['owner_id'] } });
    const out = run(policy, 'company', ctx);
    assert.deepEqual(out.related.quotes.map((q) => q.id), ['q_mine']);
    assert.ok(!('deal_owner_id' in out.related.quotes[0]));
    assertNoLeak(out.related.quotes, ME, PEER);
  });

  it('drops links to unreadable objects and activities when that object is unreadable', () => {
    assert.deepEqual(run(noRead('project')).links.map((l) => l.id), ['l1']);
    assert.deepEqual(run(noRead('activity')).activities, []);
  });

  it('withholds the relationship breakdown when the score is hidden', () => {
    const ctx = { ...CTX, record: { id: 'p1', relationship_score: 83 }, relationshipBreakdown: { score: 83, band: 'strong' } };
    assert.equal(run(hide('person', 'relationship_score'), 'person', ctx).relationshipBreakdown, null);
    assert.equal(run(OPEN, 'person', ctx).relationshipBreakdown.score, 83);
  });
});

// =========================================================================

describe('filterAndMaskHybridSearchHits', () => {
  const HITS = {
    deal: {
      object_slug: 'deal',
      record_id: 'd1',
      owner_id: ME,
      href: '/records/deal/d1',
      title: 'Expansion',
      subtitle: 'Northstar · proposal · $9876543',
      snippet: 'Expansion (sales / proposal)',
      rrf_score: 0.5,
      metadata: { stage_slug: 'proposal', amount_cents: 987_654_321, currency: 'USD', company_name: 'Northstar' },
    },
    company: {
      object_slug: 'company',
      record_id: 'c1',
      owner_id: PEER,
      title: 'Acme',
      subtitle: 'acme.io',
      snippet: 'Acme (Retail)',
      metadata: { arr_cents: 55_443_322, industry: 'Retail' },
    },
    quote: {
      object_slug: 'quote',
      record_id: 'q1',
      owner_id: ME,
      title: 'Order form',
      subtitle: 'Quote v1 · sent · $9876543',
      snippet: 'Order form (sent)',
      metadata: { deal_id: 'd1', status: 'sent', total_cents: 987_654_321 },
    },
    memory: {
      object_slug: 'memory',
      record_id: 'm1',
      owner_id: ME,
      title: 'Budget capped at $9876543',
      subtitle: 'Memory · objection · deal',
      snippet: 'Budget capped at $9876543',
      metadata: { parent_object_slug: 'deal', parent_record_id: 'd1', category: 'objection' },
    },
  };
  const ALL = Object.values(HITS);
  const run = (policy, hits = ALL, team) => pure(hits, (h) => filterAndMaskHybridSearchHits(h, policy, ME, team));
  const ids = (hits) => hits.map((h) => h.record_id);

  it('returns unrestricted hits unchanged and in order', () => {
    assert.deepEqual(run(OPEN), ALL);
    assert.deepEqual(run(OPEN, []), []);
  });

  it('drops hits on unreadable objects, and hits that belong to them', () => {
    assert.deepEqual(ids(run(noRead('company'))), ['d1', 'q1', 'm1']);
    assert.deepEqual(ids(run(noRead('deal'))), ['c1']);
    assert.deepEqual(ids(run(noRead('memory'))), ['d1', 'c1', 'q1']);
  });

  it('drops hits whose known owner is out of scope', () => {
    assert.deepEqual(ids(run(scoped('company'))), ['d1', 'q1', 'm1']);
    assert.deepEqual(ids(run(scoped('company', 'team'), ALL, [PEER])), ids(ALL));
    const unowned = { ...HITS.deal, owner_id: null };
    assert.deepEqual(run(scoped('deal'), [unowned]), []);
    const peersQuote = { ...HITS.quote, owner_id: PEER };
    assert.deepEqual(run(scoped('deal'), [peersQuote]), []);
  });

  it('keeps a hit with no owner_id only as an opaque reference under a restricted scope', () => {
    const { owner_id: _owner, ...hit } = HITS.deal;
    assert.deepEqual(run(scoped('deal'), [hit]), [
      {
        object_slug: 'deal',
        record_id: 'd1',
        href: '/records/deal/d1',
        title: 'Restricted deal',
        subtitle: 'Deal',
        snippet: 'Deal details are restricted by your role policy',
        rrf_score: 0.5,
        metadata: {},
      },
    ]);
    assert.deepEqual(run(scoped('company'), [hit]), [hit]);
  });

  it('removes a hidden amount from deal, quote and memory hits', () => {
    const out = run(hide('deal', 'amount_cents'));
    assertNoLeak(out, 9_876_543, 987_654_321);
    const [dealHit, companyHit, quoteHit, memoryHit] = out;
    assert.equal(dealHit.title, 'Expansion');
    assert.equal(dealHit.metadata.stage_slug, 'proposal');
    assert.deepEqual(companyHit, HITS.company);
    assert.equal(quoteHit.metadata.total_cents, null);
    assert.equal(memoryHit.title, 'Restricted memory');
  });

  it('redacts a title built from a hidden field', () => {
    assertNoLeak(run(hide('company', 'name'), [HITS.company]), 'Acme');
  });

  it('removes a company name joined into deal hits when companies are unreadable', () => {
    assertNoLeak(run(noRead('company'), [HITS.deal]), 'Northstar');
    assert.deepEqual(run(hide('company', 'arr_cents'), [HITS.deal]), [HITS.deal]);
  });

  it('does not add optional text fields to a minimal hit', () => {
    const hit = { object_slug: 'deal', record_id: 'd1' };
    assert.deepEqual(run(hide('deal', 'amount_cents'), [hit]), [hit]);
  });
});

// =========================================================================

describe('filterAndMaskInboxThreads', () => {
  const EMAIL = 'maya@northstar.io';
  const BODY = 'Can we do 111000111 for the first year?';

  const message = (id, extra = {}) => ({
    id,
    direction: 'outbound',
    summary: `Email to ${EMAIL}: Rollout pricing`,
    body_text: BODY,
    actor_id: ME,
    actor_kind: 'person',
    occurred_at: '2026-12-01T10:00:00Z',
    ...extra,
  });
  // Text and actor ids follow the email activities written by the API and the deal room.
  const thread = (object_slug, record_id, owner_id, extra = {}) => ({
    thread_key: `${object_slug}:${record_id}`,
    object_slug,
    record_id,
    owner_id,
    record_title: `Title ${record_id}`,
    contact_email: EMAIL,
    latest_direction: 'inbound',
    latest_subject: `Inbound deal room Q&A from Maya Chen (${EMAIL})`,
    latest_occurred_at: '2026-12-02T10:00:00Z',
    message_count: 2,
    messages: [
      message('m1'),
      message('m2', {
        direction: 'inbound',
        summary: `Inbound deal room Q&A from Maya Chen (${EMAIL})`,
        actor_id: EMAIL,
        actor_kind: 'buyer',
      }),
    ],
    ...extra,
  });

  const THREADS = [
    thread('deal', 'd1', ME),
    thread('deal', 'd2', PEER),
    thread('deal', 'd3', null),
    thread('company', 'c1', ME),
    thread('person', 'p1', ME),
    thread('subscription', 's1', PEER),
  ];
  const run = (policy, threads = THREADS, team) =>
    pure(threads, (copy) => filterAndMaskInboxThreads(copy, policy, ME, team));
  const ids = (threads) => threads.map((t) => t.record_id);

  it('returns unrestricted threads unchanged and in order', () => {
    assert.deepEqual(run(OPEN), THREADS);
    assert.deepEqual(run(OPEN, []), []);
  });

  it('returns nothing when activities are unreadable, by name or by wildcard', () => {
    assert.deepEqual(run(noRead('activity')), []);
    assert.deepEqual(run(noRead('*')), []);
  });

  it('drops only the threads whose parent object is unreadable', () => {
    assert.deepEqual(ids(run(noRead('deal'))), ['c1', 'p1', 's1']);
    assert.deepEqual(ids(run(noRead('subscription'))), ['d1', 'd2', 'd3', 'c1', 'p1']);
  });

  it('keeps only the actor\'s own threads under owned scope', () => {
    assert.deepEqual(ids(run(scoped('deal'))), ['d1', 'c1', 'p1', 's1']);
    assert.deepEqual(ids(run(scoped('subscription'))), ['d1', 'd2', 'd3', 'c1', 'p1']);
    assert.deepEqual(ids(run(scoped('*'))), ['d1', 'c1', 'p1']);
  });

  it('admits teammates under team scope only when team ids are supplied', () => {
    assert.deepEqual(ids(run(scoped('deal', 'team'))), ['d1', 'c1', 'p1', 's1']);
    assert.deepEqual(ids(run(scoped('deal', 'team'), THREADS, [PEER])), ['d1', 'd2', 'c1', 'p1', 's1']);
  });

  it('drops threads with a null, missing or empty owner under a restricted scope', () => {
    const { owner_id: _owner, ...missing } = thread('deal', 'd4', ME);
    const unowned = [missing, thread('deal', 'd5', undefined), thread('deal', 'd6', null), thread('deal', 'd7', '')];
    assert.deepEqual(run(scoped('deal'), unowned), []);
    assert.deepEqual(run(scoped('deal', 'team'), unowned, [PEER]), []);
    assert.equal(run(OPEN, unowned).length, 4);
  });

  it('still applies row scope when owner_id is itself hidden, and removes it from that object only', () => {
    const out = run(policyFor({ deal: { row_scope: 'owned', hidden_fields: ['owner_id'] } }));
    assert.deepEqual(ids(out), ['d1', 'c1', 'p1', 's1']);
    assert.deepEqual(out.map((t) => 'owner_id' in t), [false, true, true, true]);
  });

  it('removes a hidden contact email from every field that carries it', () => {
    for (const policy of [hide('person', 'primary_email_norm'), hide('*', 'primary_email_norm')]) {
      const out = run(policy);
      assertNoLeak(out, EMAIL);
      assert.deepEqual(ids(out), ids(THREADS));
      assert.ok(out.every((t) => t.contact_email === null));
      assert.equal(out[0].record_title, 'Title d1');
      assert.equal(out[0].latest_subject, 'Email details are restricted by your role policy');
      assert.deepEqual(out[0].messages[0], {
        ...THREADS[0].messages[0],
        summary: 'Email details are restricted by your role policy',
        body_text: null,
      });
      assert.equal(out[0].messages[1].actor_id, 'restricted');
    }
  });

  it('removes the contact email from other threads when people are unreadable', () => {
    const out = run(noRead('person'));
    assert.deepEqual(ids(out), ['d1', 'd2', 'd3', 'c1', 's1']);
    assertNoLeak(out, EMAIL);
  });

  it('redacts the title of an unnamed person when their email is hidden', () => {
    const [out] = run(hide('person', 'primary_email_norm'), [thread('person', 'p2', ME, { record_title: EMAIL })]);
    assert.equal(out.record_title, 'Restricted person');
    assertNoLeak(out, EMAIL);
  });

  it('redacts a title built from a hidden field, on that object only', () => {
    const cases = [
      ['deal', 'title', 'd1'],
      ['company', 'name', 'c1'],
      ['person', 'first_name', 'p1'],
      ['person', 'last_name', 'p1'],
      ['subscription', 'display_name', 's1'],
      ['subscription', 'name', 's1'],
    ];
    for (const [object, field, id] of cases) {
      const out = run(hide(object, field));
      assert.equal(out.find((t) => t.record_id === id).record_title, `Restricted ${object}`, `${object}.${field}`);
      const others = (threads) => threads.filter((t) => t.object_slug !== object);
      assert.deepEqual(others(out), others(THREADS));
    }
  });

  it('replaces message text, but not the title or contact, when another parent field is hidden', () => {
    const [out] = run(hide('deal', 'amount_cents'));
    assertNoLeak(out, '111000111', 'Rollout pricing');
    assert.equal(out.record_title, 'Title d1');
    assert.equal(out.contact_email, EMAIL);
  });

  it('replaces message text on every thread when an activity field is hidden', () => {
    assertNoLeak(run(hide('activity', 'body_text')), '111000111');
  });

  it('does not add optional fields to a minimal thread', () => {
    const minimal = [{ object_slug: 'deal', record_id: 'd1', owner_id: ME }];
    assert.deepEqual(run(hide('*', 'title', 'primary_email_norm'), minimal), minimal);
  });

  it('accepts deeply frozen input', () => {
    const freeze = (value) => {
      if (value && typeof value === 'object') Object.values(value).forEach(freeze);
      return Object.freeze(value);
    };
    const frozen = freeze(structuredClone(THREADS));
    assertNoLeak(filterAndMaskInboxThreads(frozen, hide('*', 'title', 'primary_email_norm'), ME), EMAIL);
    assert.deepEqual(frozen, THREADS);
  });
});

describe('filterAndMaskTodayBriefing', () => {
  const quote = (id, deal_id) => ({
    id,
    deal_id,
    title: 'Order form',
    total_cents: 987_654_321,
    deal_title: `Deal ${deal_id}`,
    stage_slug: 'proposal',
    company_name: 'Northstar',
  });
  const TODAY = {
    generatedAt: '2026-12-23T15:00:00.000Z',
    summary: {
      openDealsCount: 9,
      openPipelineCents: 555_000_111,
      weightedPipelineCents: 222_000_333,
      rottingDealsCount: 2,
      openTasksCount: 3,
      pendingDecisionsCount: 6,
      currency: 'USD',
    },
    pendingQuotes: [quote('q1', 'd1'), quote('q2', 'd2')],
    agentProposals: [
      { id: 'ap1', object_slug: 'deal', record_id: 'd1', deal_id: 'd1', deal_amount_cents: 987_654_321, person_email: 'maya@northstar.io' },
      { id: 'ap2', object_slug: 'deal', record_id: 'd2', deal_id: 'd2', deal_amount_cents: 123_123_123, person_email: 'omar@acme.io', payload_json: { revision: { total_cents: 321_321_321 } } },
    ],
    rottingDeals: [deal('d1', ME, 4_000_000), deal('d2', PEER, 2_000_000)],
    openTasks: [
      { id: 't1', object_slug: 'deal', record_id: 'd1', assignee_id: PEER, title: 'Unblock d1' },
      { id: 't2', object_slug: 'deal', record_id: 'd2', assignee_id: ME, title: 'Help with d2' },
      { id: 't3', object_slug: 'deal', record_id: 'd2', assignee_id: PEER, title: 'Unblock d2' },
    ],
    recentActivities: [
      { id: 'a1', object_slug: 'deal', record_id: 'd2', actor_id: PEER, summary: 'Peer call' },
      { id: 'a2', object_slug: 'company', record_id: 'c1', actor_id: PEER, summary: 'Company note' },
    ],
    upcomingBookings: [
      { id: 'b1', host_owner_id: PEER, deal_id: 'd2' },
      { id: 'b2', host_owner_id: PEER, deal_id: null },
    ],
  };
  const OPEN_DEALS = [...TODAY.rottingDeals, deal('d5', ME, 6_000_000), deal('d6', PEER, 9_000_000)];
  const run = (policy, briefing = TODAY, team) => pure(briefing, (b) => filterAndMaskTodayBriefing(b, policy, ME, team));
  const ids = (list) => list.map((row) => row.id);

  it('returns an unrestricted briefing unchanged', () => {
    assert.deepEqual(run(OPEN), TODAY);
  });

  it('limits every list to the actor under owned scope and marks partial totals', () => {
    const out = run(scoped('deal'));
    assert.deepEqual(ids(out.rottingDeals), ['d1']);
    assert.deepEqual(ids(out.pendingQuotes), ['q1']);
    assert.deepEqual(ids(out.agentProposals), ['ap1']);
    assert.deepEqual(ids(out.openTasks), ['t1', 't2']);
    assert.deepEqual(ids(out.recentActivities), ['a2']);
    assert.deepEqual(ids(out.upcomingBookings), ['b2']);
    assert.deepEqual(out.summary, {
      openDealsCount: 1,
      openPipelineCents: 4_000_000,
      weightedPipelineCents: 2_000_000,
      rottingDealsCount: 1,
      openTasksCount: 2,
      pendingDecisionsCount: 3,
      currency: 'USD',
      openTotalsPartial: true,
    });
  });

  it('keeps Today counts and computes amounts only for one visible currency', () => {
    const briefing = { ...TODAY, openDeals: [deal('d1', ME, 600, { currency: 'GBP' }), deal('d2', PEER, 100)] };
    const money = ({ summary: s }) => [s.openDealsCount, s.openPipelineCents, s.weightedPipelineCents, s.currency];
    assert.deepEqual(money(run(OPEN, briefing)), [2, null, null, null]);
    assert.deepEqual(money(run(scoped('deal'), briefing)), [1, 600, 300, 'GBP']);
    assert.deepEqual(money(run(hide('deal', 'amount_cents'), briefing)), [2, 0, 0, null]);
    assert.deepEqual(money(run(OPEN, { ...briefing, openDeals: [] })), [0, 0, 0, 'USD']);
  });

  it('computes exact scoped totals when the full open-deal list is supplied', () => {
    const { summary, openDeals } = run(scoped('deal'), { ...TODAY, openDeals: OPEN_DEALS });
    assert.deepEqual(ids(openDeals), ['d1', 'd5']);
    assert.equal(summary.openDealsCount, 2);
    assert.equal(summary.openPipelineCents, 10_000_000);
    assert.equal(summary.weightedPipelineCents, 5_000_000);
    assert.ok(!('openTotalsPartial' in summary));
  });

  it('derives weighted value from probability when a deal carries no weighted_cents', () => {
    const { weighted_cents: _weighted, ...bare } = deal('d1', ME, 3_000_000, { probability_bps: 2500 });
    const out = run(scoped('deal'), { ...TODAY, openDeals: [bare] });
    assert.equal(out.summary.weightedPipelineCents, 750_000);
  });

  it('drops quotes of unknown ownership unless the quote carries its deal owner', () => {
    const briefing = { ...TODAY, pendingQuotes: [quote('q7', 'd7'), { ...quote('q8', 'd8'), deal_owner_id: ME }] };
    assert.deepEqual(ids(run(scoped('deal'), briefing).pendingQuotes), ['q8']);
  });

  it('evaluates row_scope on deal_owner_id before stripping deal_owner_id when deal.owner_id is hidden', () => {
    const briefing = {
      ...TODAY,
      pendingQuotes: [
        { ...quote('q_mine', 'd_mine'), deal_owner_id: ME },
        { ...quote('q_peer', 'd_peer'), deal_owner_id: PEER },
      ],
      agentProposals: [
        { id: 'ap_mine', object_slug: 'deal', record_id: 'd_mine', deal_id: 'd_mine', deal_owner_id: ME },
        { id: 'ap_peer', object_slug: 'deal', record_id: 'd_peer', deal_id: 'd_peer', deal_owner_id: PEER },
      ],
      openTasks: [
        { id: 't_mine', object_slug: 'deal', record_id: 'd_mine', assignee_id: PEER, deal_owner_id: ME },
        { id: 't_peer', object_slug: 'deal', record_id: 'd_peer', assignee_id: PEER, deal_owner_id: PEER },
      ],
      upcomingBookings: [
        { id: 'b_mine', host_owner_id: PEER, deal_id: 'd_mine', deal_owner_id: ME },
        { id: 'b_peer', host_owner_id: PEER, deal_id: 'd_peer', deal_owner_id: PEER },
      ],
    };
    const policy = policyFor({ deal: { row_scope: 'owned', hidden_fields: ['owner_id'] } });
    const out = run(policy, briefing);
    assert.deepEqual(ids(out.pendingQuotes), ['q_mine']);
    assert.deepEqual(ids(out.agentProposals), ['ap_mine']);
    assert.deepEqual(ids(out.openTasks), ['t_mine']);
    assert.deepEqual(ids(out.upcomingBookings), ['b_mine']);
    for (const list of [out.pendingQuotes, out.agentProposals, out.openTasks, out.upcomingBookings]) {
      for (const item of list) {
        assert.ok(!('deal_owner_id' in item), `expected deal_owner_id stripped from ${JSON.stringify(item)}`);
      }
    }
    assertNoLeak(out, ME);
    assertNoLeak(out.pendingQuotes, PEER);
    assertNoLeak(out.agentProposals, PEER);
    assertNoLeak(out.rottingDeals, PEER);
  });

  it('admits teammates under team scope', () => {
    assert.deepEqual(ids(run(scoped('deal', 'team'), TODAY, [PEER]).rottingDeals), ['d1', 'd2']);
  });

  it('removes a hidden amount from deals, quotes, proposals and totals', () => {
    const out = run(hide('deal', 'amount_cents'));
    assert.equal(out.summary.openPipelineCents, 0);
    assert.equal(out.summary.weightedPipelineCents, 0);
    assert.equal(out.summary.openDealsCount, 9);
    assert.equal(out.pendingQuotes[0].total_cents, null);
    assertNoLeak(out, 4_000_000, 2_000_000, 987_654_321, 123_123_123, 321_321_321, 555_000_111, 222_000_333);
  });

  it('zeroes only the weighted total when weighted_cents is hidden', () => {
    const { summary } = run(hide('deal', 'weighted_cents'));
    assert.equal(summary.openPipelineCents, 555_000_111);
    assert.equal(summary.weightedPipelineCents, 0);
  });

  it('empties deal content without throwing when deals are unreadable', () => {
    const out = run(noRead('deal'));
    assert.deepEqual(
      [out.rottingDeals, out.pendingQuotes, out.agentProposals, out.openTasks].map((l) => l.length),
      [0, 0, 0, 0],
    );
    assert.deepEqual(ids(out.recentActivities), ['a2']);
    assert.deepEqual(ids(out.upcomingBookings), ['b2']);
    assert.deepEqual(out.summary, {
      openDealsCount: 0,
      openPipelineCents: 0,
      weightedPipelineCents: 0,
      rottingDealsCount: 0,
      openTasksCount: 0,
      pendingDecisionsCount: 0,
      currency: 'USD',
    });
  });

  it('removes joined person and company columns the actor cannot read', () => {
    assertNoLeak(run(noRead('person')).agentProposals, 'maya@northstar.io');
    assertNoLeak(run(hide('company', 'name')).pendingQuotes, 'Northstar');
    assert.deepEqual(run(noRead('activity')).recentActivities, []);
  });

  it('preserves authoritative SQL-scoped Today summary when sqlScopedSummary is true', () => {
    const sqlToday = {
      ...TODAY,
      sqlScopedSummary: true,
      openDeals: [deal('d1', ME, 4_000_000)],
      rottingDeals: [deal('d1', ME, 4_000_000)],
      summary: {
        openDealsCount: 65,
        openPipelineCents: 999_000_000,
        weightedPipelineCents: 444_000_000,
        rottingDealsCount: 12,
        openTasksCount: 3,
        pendingDecisionsCount: 16,
        currency: 'USD',
        openTotalsByCurrency: {
          USD: { dealCount: 65, rawCents: 999_000_000, weightedCents: 444_000_000, rottingCount: 12 },
        },
      },
    };

    const owned = run(scoped('deal', 'owned'), sqlToday);
    assert.equal(owned.summary.openDealsCount, 65);
    assert.equal(owned.summary.openPipelineCents, 999_000_000);
    assert.equal(owned.summary.weightedPipelineCents, 444_000_000);
    assert.equal(owned.summary.rottingDealsCount, 12);
    assert.ok(!('openTotalsPartial' in owned.summary));
    assert.equal(owned.summary.openTotalsByCurrency.USD.rawCents, 999_000_000);

    const hiddenAmount = run(hide('deal', 'amount_cents'), sqlToday);
    assert.equal(hiddenAmount.summary.openDealsCount, 65);
    assert.equal(hiddenAmount.summary.openPipelineCents, 0);
    assert.equal(hiddenAmount.summary.weightedPipelineCents, 0);
    assert.equal(hiddenAmount.summary.openTotalsByCurrency.USD.rawCents, 0);
    assert.equal(hiddenAmount.summary.openTotalsByCurrency.USD.weightedCents, 0);
    assertNoLeak(hiddenAmount, 999_000_000, 444_000_000, 4_000_000);

    const unreadable = run(noRead('deal'), sqlToday);
    assert.equal(unreadable.summary.openDealsCount, 0);
    assert.equal(unreadable.summary.openPipelineCents, 0);
    assert.equal(unreadable.summary.rottingDealsCount, 0);
    assert.deepEqual(unreadable.summary.openTotalsByCurrency, {});
  });
});

// =========================================================================

describe('filterAndMaskRevenueReport', () => {
  const REPORT = {
    group: 'crm_revenue',
    grain: { temporal: 'daily', entity: 'merchant' },
    generatedAt: '2026-12-23T15:00:00.000Z',
    measures: {
      open_pipeline_cents: 111_000_111,
      weighted_pipeline_cents: 222_000_222,
      closed_won_revenue_cents: 333_000_333,
      deals_won: 4,
      win_rate_bps: 5000,
    },
    accounts: [{ name: 'Northstar', arr_cents: 444_000_444 }],
    totals: { forecastCents: 555_000_555, commit_cents: 666_000_666 },
  };
  const run = (policy) => pure(REPORT, (r) => filterAndMaskRevenueReport(r, policy));

  it('returns an unrestricted report unchanged, without redacted_fields', () => {
    assert.deepEqual(run(OPEN), REPORT);
    assert.deepEqual(run(hide('deal', 'title')), REPORT);
  });

  it('throws when deals are unreadable', () => {
    assert.throws(() => run(noRead('deal')), denied());
  });

  it('nulls all deal money when amount_cents is hidden and keeps counts and ARR', () => {
    const out = run(hide('deal', 'amount_cents'));
    assert.deepEqual(out.measures, {
      open_pipeline_cents: null,
      weighted_pipeline_cents: null,
      closed_won_revenue_cents: null,
      deals_won: 4,
      win_rate_bps: 5000,
    });
    assert.deepEqual(out.totals, { forecastCents: null, commit_cents: null });
    assert.equal(out.accounts[0].arr_cents, 444_000_444);
    assert.deepEqual(out.redacted_fields, [
      'closed_won_revenue_cents',
      'commit_cents',
      'forecastCents',
      'open_pipeline_cents',
      'weighted_pipeline_cents',
    ]);
  });

  it('nulls only weighted and forecast metrics when weighted_cents is hidden', () => {
    const out = run(hide('deal', 'weighted_cents'));
    assert.deepEqual(out.redacted_fields, ['forecastCents', 'weighted_pipeline_cents']);
    assert.equal(out.measures.open_pipeline_cents, 111_000_111);
  });

  it('nulls only ARR when arr_cents is hidden or companies are unreadable', () => {
    for (const policy of [hide('company', 'arr_cents'), noRead('company')]) {
      const out = run(policy);
      assert.deepEqual(out.redacted_fields, ['arr_cents']);
      assert.equal(out.accounts[0].arr_cents, null);
      assert.deepEqual(out.measures, REPORT.measures);
    }
  });

  it('masks renewal radar deal money and ARR/MRR metrics consistently at every nesting depth', () => {
    const RENEWALS_WRAP = {
      renewals: {
        active_arr_cents: 12_000_000,
        net_new_arr_cents: 2_000_000,
        implied_mrr_cents: 1_000_000,
        at_risk_renewal_arr_cents: 3_000_000,
        one_time_won_cents: 500_000,
        unclassified_won_cents: 250_000,
        expansion_pipeline_cents: 4_000_000,
        renewal_pipeline_cents: 6_000_000,
        customer_count: 5,
        by_currency: [
          {
            currency: 'USD',
            active_arr_cents: 12_000_000,
            active_mrr_cents: 1_000_000,
            arpa_cents: 12_000_000,
            bookings_recurring_cents: 8_000_000,
            bookings_one_time_cents: 500_000,
          },
        ],
        upcoming_renewals: [{ company_id: 'c1', company_name: 'Northstar', arr_cents: 3_000_000 }],
      },
    };

    for (const policy of [hide('company', 'arr_cents'), noRead('company')]) {
      const hiddenArr = pure(RENEWALS_WRAP, (r) => filterAndMaskRevenueReport(r, policy));
      assert.equal(hiddenArr.renewals.active_arr_cents, null);
      assert.equal(hiddenArr.renewals.net_new_arr_cents, null);
      assert.equal(hiddenArr.renewals.implied_mrr_cents, null);
      assert.equal(hiddenArr.renewals.at_risk_renewal_arr_cents, null);
      assert.equal(hiddenArr.renewals.by_currency[0].active_arr_cents, null);
      assert.equal(hiddenArr.renewals.by_currency[0].active_mrr_cents, null);
      assert.equal(hiddenArr.renewals.by_currency[0].arpa_cents, null);
      assert.equal(hiddenArr.renewals.upcoming_renewals[0].arr_cents, null);
      assert.ok(hiddenArr.redacted_fields.includes('arpa_cents'));
      assert.ok(hiddenArr.redacted_fields.includes('active_arr_cents'));
      assertNoLeak(hiddenArr, 12_000_000, 3_000_000);
      assert.equal(hiddenArr.renewals.renewal_pipeline_cents, 6_000_000);
      assert.equal(hiddenArr.renewals.one_time_won_cents, 500_000);
    }

    const hiddenDeal = pure(RENEWALS_WRAP, (r) => filterAndMaskRevenueReport(r, hide('deal', 'amount_cents')));
    assert.equal(hiddenDeal.renewals.one_time_won_cents, null);
    assert.equal(hiddenDeal.renewals.unclassified_won_cents, null);
    assert.equal(hiddenDeal.renewals.expansion_pipeline_cents, null);
    assert.equal(hiddenDeal.renewals.renewal_pipeline_cents, null);
    assert.equal(hiddenDeal.renewals.by_currency[0].bookings_recurring_cents, null);
    assert.equal(hiddenDeal.renewals.by_currency[0].bookings_one_time_cents, null);
    assert.equal(hiddenDeal.renewals.active_arr_cents, 12_000_000);
    assert.equal(hiddenDeal.renewals.by_currency[0].arpa_cents, 12_000_000);
  });
});
