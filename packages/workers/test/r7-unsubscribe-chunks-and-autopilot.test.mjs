import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCrmPool, summarizeImportReconciliation } from '@archwayai/crm-db';
import {
  processInboundReplyIntent,
  runChunkedCsvIngest,
  runPricingObjectionAutopilot,
} from '../dist/index.js';

const CTX = {
  orgId: 'org_r7_workers',
  actorId: 'usr_admin',
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
};

describe('Round 7 P0-2: inbound unsubscribe enforcement & honest events', () => {
  it('suppresses unresolved sender address and emits crm_consent_address_suppressed_only (never crm_consent_optout_enforced)', async () => {
    const events = [];
    const suppressedEmails = [];
    const mockClient = {
      release() {},
      async query(sql, params) {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.includes('jsonb_build_object') && text.includes('crm_people')) {
          return { rows: [{ payload: { person: null, deal: null, matched_person_ids: [] } }], rowCount: 1 };
        }
        if (text.includes('INSERT INTO public.crm_email_suppressions')) {
          suppressedEmails.push(...(params?.[1] ?? []));
          return { rows: [], rowCount: (params?.[1] ?? []).length };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const out = await processInboundReplyIntent(
      {
        pool: { connect: async () => mockClient },
        repo: {},
        onEvent: async (_orgId, name, payload) => {
          events.push({ name, payload });
        },
      },
      CTX,
      {
        fromEmail: 'unknown.secondary@example.test',
        subject: 'Re: Outreach',
        bodyText: 'Please unsubscribe me.',
      },
    );

    assert.equal(out.classification.intent, 'unsubscribe_optout');
    assert.equal(out.resolvedPersonId, null);
    assert.equal(out.addressSuppressed, true);
    assert.deepEqual(suppressedEmails, ['unknown.secondary@example.test']);
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'crm_consent_address_suppressed_only');
    assert.notEqual(events[0].name, 'crm_consent_optout_enforced');
    assert.equal(events[0].payload.person_id, null);
    assert.equal(events[0].payload.address_suppressed, true);
    assert.equal(events[0].payload.stopped_cadences, 0);
  });

  it('suppresses ambiguous sender address, queues human review proposal, and emits crm_consent_optout_ambiguous', async () => {
    const events = [];
    const suppressedEmails = [];
    const proposals = [];
    const p1 = '01944444-1000-7000-8000-000000000001';
    const p2 = '01944444-1000-7000-8000-000000000002';
    const mockClient = {
      release() {},
      async query(sql, params) {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.includes('jsonb_build_object') && text.includes('crm_people')) {
          return { rows: [{ payload: { person: null, deal: null, matched_person_ids: [p1, p2] } }], rowCount: 1 };
        }
        if (text.includes('INSERT INTO public.crm_email_suppressions')) {
          suppressedEmails.push(...(params?.[1] ?? []));
          return { rows: [], rowCount: (params?.[1] ?? []).length };
        }
        if (text.includes('INSERT INTO public.crm_agent_proposals')) {
          proposals.push(params);
          return { rows: [{ id: 'prop_ambig_1', status: 'pending', kind: 'opt_out_compliance' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const out = await processInboundReplyIntent(
      {
        pool: { connect: async () => mockClient },
        repo: {},
        onEvent: async (_orgId, name, payload) => {
          events.push({ name, payload });
        },
      },
      CTX,
      {
        fromEmail: 'shared@example.test',
        subject: 'Opt out',
        bodyText: 'Please unsubscribe me.',
      },
    );

    assert.equal(out.identityResolution, 'ambiguous');
    assert.deepEqual(out.ambiguousPersonIds, [p1, p2]);
    assert.equal(out.addressSuppressed, true);
    assert.deepEqual(suppressedEmails, ['shared@example.test']);
    assert.equal(proposals.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'crm_consent_optout_ambiguous');
    assert.deepEqual(events[0].payload.ambiguous_person_ids, [p1, p2]);
  });
});

describe('Round 7 P0-4: deal-desk autopilot respects ISO-4217 currency exponents', () => {
  it('formats JPY and KWD counter-offers without hardcoded / 100 division', async () => {
    const jpy = await runPricingObjectionAutopilot(
      {},
      CTX,
      {
        dealId: '01944444-2000-7000-8000-000000000001',
        buyerEmail: 'tokyo@example.test',
        requestedDiscountBps: 500,
        objectionSummary: 'Need 5% off',
        items: [{ sku: 'SKU-JP', quantity: 1 }],
        targetCurrency: 'JPY',
        pricePreview: async () => ({ total_cents: 12_000, currency: 'JPY', discount_savings_cents: 632 }),
      },
    );
    assert.match(jpy.proposal.draft_reply_text, /¥12,000/);
    assert.match(jpy.proposal.rationale, /¥12,000/);
    assert.doesNotMatch(jpy.proposal.draft_reply_text, /¥120/);

    const kwd = await runPricingObjectionAutopilot(
      {},
      CTX,
      {
        dealId: '01944444-2000-7000-8000-000000000002',
        buyerEmail: 'kuwait@example.test',
        requestedDiscountBps: 500,
        objectionSummary: 'Need 5% off',
        items: [{ sku: 'SKU-KW', quantity: 1 }],
        targetCurrency: 'KWD',
        pricePreview: async () => ({ total_cents: 12_000_000, currency: 'KWD', discount_savings_cents: 631_579 }),
      },
    );
    assert.match(kwd.proposal.draft_reply_text, /KWD 12,000\.000/);
    assert.doesNotMatch(kwd.proposal.draft_reply_text, /120,000/);
  });
});

describe('Round 7 P0-5: honest import reconciliation never marks unconfirmed rows balanced/completed', () => {
  it('marks balanced=false whenever unconfirmed > 0 and prevents completed status after mid-chunk failure', async () => {
    const recMissing = summarizeImportReconciliation(1, []);
    assert.equal(recMissing.unconfirmed, 1);
    assert.equal(recMissing.balanced, false);

    const recExplicitUnconfirmed = summarizeImportReconciliation(2, [
      { disposition: 'created' },
      { disposition: 'unconfirmed' },
    ]);
    assert.equal(recExplicitUnconfirmed.unconfirmed, 1);
    assert.equal(recExplicitUnconfirmed.balanced, false);

    const recBalanced = summarizeImportReconciliation(2, [
      { disposition: 'created' },
      { disposition: 'rejected' },
    ]);
    assert.equal(recBalanced.unconfirmed, 0);
    assert.equal(recBalanced.balanced, true);

    // Simulate Astra P0-5 counterexample: failure during manifest row recording after bulk write
    let manifestStatus = 'running';
    let manifestCommitted = [];
    const persistedRows = [];
    let failNextRowRecord = true;

    const mockRepo = {
      async getOrCreateImportManifest() {
        return {
          manifest: {
            id: '01944444-3000-7000-8000-000000000010',
            committed_chunks_json: manifestCommitted,
            status: manifestStatus,
          },
          resumed: manifestCommitted.length > 0,
        };
      },
      async createBulkIngestJob() {
        return {
          id: 'job_1',
          rowDispositions: [{ rowIndex: 0, disposition: 'created', recordId: 'rec_1', uniqueValue: 'a@example.test' }],
        };
      },
      async recordImportManifestRows(_ctx, _manifestId, rows) {
        if (failNextRowRecord) {
          failNextRowRecord = false;
          throw new Error('simulated row ledger write failure');
        }
        for (const r of rows) {
          persistedRows.push({
            source_row_number: r.sourceRowNumber,
            disposition: r.disposition,
            unique_value: r.uniqueValue,
            error_code: r.errorCode,
            error_message: r.errorMessage,
          });
        }
      },
      async updateImportManifestProgress(_ctx, _manifestId, input) {
        if (input.status === 'completed' && (input.reconciliation.unconfirmed > 0 || !input.reconciliation.balanced)) {
          throw new Error('IMPORT_RECONCILIATION_UNBALANCED');
        }
        manifestCommitted = [...input.committedChunks];
        manifestStatus = input.status;
        return { id: '01944444-3000-7000-8000-000000000010', status: manifestStatus };
      },
      async getImportManifest() {
        return {
          manifest: { id: '01944444-3000-7000-8000-000000000010', status: manifestStatus },
          rows: persistedRows,
        };
      },
    };

    const fakePool = createCrmPool('postgres://localhost:5432/unused_unit_test', { max: 1, pipeline: false });
    try {
      await assert.rejects(
        runChunkedCsvIngest(
          { pool: fakePool, repo: mockRepo },
          CTX,
          {
            objectSlug: 'person',
            uniqueField: 'primary_email_norm',
            csvText: 'Email,First Name\na@example.test,Alice',
            chunkSize: 1,
          },
        ),
        /simulated row ledger write failure/,
      );
      assert.equal(manifestStatus, 'failed');
      assert.deepEqual(manifestCommitted, []);

      const resumed = await runChunkedCsvIngest(
        { pool: fakePool, repo: mockRepo },
        CTX,
        {
          objectSlug: 'person',
          uniqueField: 'primary_email_norm',
          csvText: 'Email,First Name\na@example.test,Alice',
          chunkSize: 1,
          resume: true,
        },
      );
      assert.equal(resumed.status, 'completed');
      assert.equal(resumed.reconciliation.unconfirmed, 0);
      assert.equal(resumed.reconciliation.balanced, true);
      assert.equal(resumed.processedRows, 1);
    } finally {
      await fakePool.end();
    }
  });
});
