import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  createCrmClient,
  PaginationCursorLoopError,
  PaginationLimitExceededError,
  verifyArchwayWebhookSignature,
} from '../dist/index.js';

describe('@archwayai/crm-sdk', () => {
  it('retries 503 writes with the original body and Idempotency-Key and tracks agent budget headers', async () => {
    const seenKeys = [];
    const seenBodies = [];
    let calls = 0;
    const mockFetch = async (_url, init) => {
      calls += 1;
      seenKeys.push(init.headers['idempotency-key']);
      seenBodies.push(init.body);
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'UNAVAILABLE', message: 'busy' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, record: { id: 'co_1', name: 'Northstar' } }), {
        status: 201,
        headers: {
          'content-type': 'application/json',
          'x-agent-slug': 'hermes-ops',
          'x-agent-autonomy-rung': 'bounded_autonomous',
          'x-agent-mutations-limit': '120',
          'x-agent-mutations-remaining': '118',
        },
      });
    };

    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: mockFetch,
    });

    const company = { name: 'Northstar', address: { city: 'Chicago' } };
    const original = JSON.stringify(company);
    const pending = client.createRecord('company', company);
    company.address.city = 'Denver';
    const out = await pending;
    assert.equal(out.record.id, 'co_1');
    assert.equal(calls, 2);
    assert.equal(seenKeys[0], seenKeys[1]);
    assert.ok(seenKeys[0]);
    assert.deepEqual(seenBodies, [original, original]);
    assert.equal(client.lastAgentBudget.slug, 'hermes-ops');
    assert.equal(client.lastAgentBudget.remaining, 118);
  });

  it('reports HTTP 505 without repeating a create request', async () => {
    let requests = 0;
    const client = createCrmClient({
      baseUrl: 'https://crm.example.com',
      token: 'test',
      fetchImpl: async () => {
        requests += 1;
        return Response.json({}, { status: 505 });
      },
    });

    await assert.rejects(client.createRecord('company', { name: 'Demo' }), { status: 505 });
    assert.equal(requests, 1);
  });

  for (const status of [502, 503, 504]) {
    it(`does not replay an MCP tool call after HTTP ${status}`, async () => {
      const seen = [];
      const client = createCrmClient({
        baseUrl: 'https://crm.example.com',
        token: 'test',
        fetchImpl: async (_url, init) => {
          seen.push(init.headers['idempotency-key']);
          return Response.json({}, { status });
        },
      });

      await assert.rejects(client.callTool('crm_create_record', { name: 'Demo' }), { status });
      assert.deepEqual(seen, [undefined]);
    });
  }

  it('retries a rate-limited MCP call with the original arguments and JSON-RPC ID', async () => {
    const calls = [];
    const client = createCrmClient({
      baseUrl: 'https://crm.example.com',
      token: 'test',
      fetchImpl: async (_url, init) => {
        calls.push(init.body);
        return calls.length === 1
          ? Response.json({}, { status: 429 })
          : Response.json({ jsonrpc: '2.0', id: JSON.parse(calls[0]).id, result: {} });
      },
    });

    const args = { data: { name: 'Northstar' } };
    const pending = client.mcp('tools/call', { name: 'crm_create_record', arguments: args });
    args.data.name = 'Changed';
    await pending;
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[0]).params.arguments.data.name, 'Northstar');
    assert.equal(calls[1], calls[0]);
  });

  it('verifies Archway HMAC-SHA256 webhook signatures and rejects tampered or expired payloads', () => {
    const secret = 'whsec_test_secret_value';
    const rawBody = JSON.stringify({ event_name: 'crm_agent_handoff', to_agent: 'eve' });
    const now = 1798000000;
    const digest = createHmac('sha256', secret).update(`${now}.${rawBody}`).digest('hex');

    const ok = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody,
      nowUnixSeconds: now + 30,
    });
    assert.equal(ok.valid, true);

    const tampered = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody: rawBody + ' ',
      nowUnixSeconds: now + 30,
    });
    assert.equal(tampered.valid, false);

    const expired = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody,
      nowUnixSeconds: now + 600,
    });
    assert.equal(expired.valid, false);

    // Strictly reject non-hex or wrong-length signature strings before Buffer.from(..., 'hex')
    const nonHex = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${'g'.repeat(64)}`,
      rawBody,
      nowUnixSeconds: now + 30,
    });
    assert.equal(nonHex.valid, false);
    assert.match(nonHex.reason ?? '', /Malformed/);

    const truncatedHex = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest.slice(0, 62)}zz`,
      rawBody,
      nowUnixSeconds: now + 30,
    });
    assert.equal(truncatedHex.valid, false);
    assert.match(truncatedHex.reason ?? '', /Malformed/);

    const uppercaseValid = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest.toUpperCase()}`,
      rawBody,
      nowUnixSeconds: now + 30,
    });
    assert.equal(uppercaseValid.valid, true);
  });

  it('calls v1.6.0 views, duplicates, inbox, templates, revenue analytics, and binary document endpoints', async () => {
    const seenPaths = [];
    const mockFetch = async (url, init) => {
      const u = new URL(url);
      seenPaths.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
      if (u.pathname.endsWith('/download')) {
        return new Response(new Uint8Array([37, 80, 68, 70]), {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="msa.pdf"',
          },
        });
      }
      return new Response(JSON.stringify({ ok: true, items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: mockFetch,
    });

    await client.listViews('company');
    await client.scanDuplicates('company', { min_score_bps: 7000, limit: 10 });
    await client.listInboxThreads(20);
    await client.listEmailTemplates('quote_send');
    await client.getRevenueAnalytics();
    await client.getAttribution('USD');
    const dl = await client.downloadDealDocument('doc_123');

    assert.equal(dl.filename, 'msa.pdf');
    assert.equal(dl.contentType, 'application/pdf');
    assert.equal(dl.bytes.byteLength, 4);
    assert.deepEqual(seenPaths, [
      'GET /v1/views?object_slug=company',
      'GET /v1/objects/company/duplicates?min_score_bps=7000&limit=10',
      'GET /v1/inbox/threads?limit=20',
      'GET /v1/email-templates?category=quote_send',
      'GET /v1/analytics/revenue',
      'GET /v1/analytics/attribution?currency=USD',
      'GET /v1/documents/doc_123/download',
    ]);
  });

  it('forwards keyset cursor on queryRecords and traverses multi-page results with iterateRecords', async () => {
    const requests = [];
    const cursor1 = { sort_value: 50000, record_id: '00000000-0000-4000-8000-000000000002' };
    const cursor2 = { sort_value: null, record_id: '00000000-0000-4000-8000-000000000003' };
    const pages = [
      { ok: true, rows: [{ id: 'd1', title: 'Alpha' }, { id: 'd2', title: 'Beta' }], nextCursor: cursor1 },
      { ok: true, rows: [{ id: 'd3', title: 'Gamma' }], nextCursor: cursor2 },
      { ok: true, rows: [{ id: 'd4', title: 'Delta' }], nextCursor: null },
    ];

    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        requests.push({ method: init?.method, path: `${u.pathname}${u.search}`, body: init?.body ? JSON.parse(init.body) : null });
        if (u.pathname === '/v1/inbox/threads') {
          return Response.json({ ok: true, threads: [{ thread_key: 't1' }], next_cursor: 'cur_inbox_2' });
        }
        return Response.json(pages.shift());
      },
    });

    const collected = [];
    for await (const row of client.iterateRecords('deal', {
      sort: { field: 'amount_cents', dir: 'desc' },
      limit: 2,
      compact: true,
    })) {
      collected.push(row.id);
    }

    assert.deepEqual(collected, ['d1', 'd2', 'd3', 'd4']);
    assert.deepEqual(
      requests.map((r) => r.body),
      [
        { sort: { field: 'amount_cents', dir: 'desc' }, limit: 2, compact: true },
        { sort: { field: 'amount_cents', dir: 'desc' }, limit: 2, compact: true, cursor: cursor1 },
        { sort: { field: 'amount_cents', dir: 'desc' }, limit: 2, compact: true, cursor: cursor2 },
      ],
    );

    // Explicit cursor on direct queryRecords and inbox pagination params
    pages.push({ ok: true, rows: [{ id: 'd5' }], nextCursor: null });
    const direct = await client.queryRecords('deal', { cursor: cursor1, limit: 10 });
    assert.equal(direct.rows.length, 1);
    assert.equal(direct.nextCursor, null);
    assert.deepEqual(requests.at(-1).body, { cursor: cursor1, limit: 10 });

    const inbox = await client.listInboxThreads({ limit: 25, cursor: 'cur_inbox_1', status: 'open', assignee: 'mine' });
    assert.equal(inbox.next_cursor, 'cur_inbox_2');
    assert.equal(requests.at(-1).path, '/v1/inbox/threads?limit=25&cursor=cur_inbox_1&status=open&assignee=mine');
  });

  it('exhausts cursors beyond 100 pages (5,001 and 25,001 records), guards repeating cursors with PaginationCursorLoopError, and enforces explicit maxPages with resumable PaginationLimitExceededError or allowTruncate', async () => {
    for (const totalRecords of [5_001, 25_001]) {
      const pageSize = 50;
      let calls = 0;
      const fullClient = createCrmClient({
        baseUrl: 'https://api.crm.archwayai.com',
        token: 'acrm_ag.org_demo.abc123',
        fetchImpl: async (_url, init) => {
          calls += 1;
          const body = JSON.parse(String(init?.body ?? '{}'));
          const start = body.cursor ? Number(body.cursor.sort_value) : 0;
          const end = Math.min(totalRecords, start + pageSize);
          const rows = [];
          for (let i = start; i < end; i += 1) {
            rows.push({ id: `rec_${i}` });
          }
          const nextCursor = end < totalRecords ? { sort_value: end, record_id: `rec_${end}` } : null;
          return Response.json({ ok: true, rows, nextCursor });
        },
      });
      let count = 0;
      let lastId = null;
      for await (const row of fullClient.iterateRecords('company', { limit: pageSize })) {
        count += 1;
        lastId = row.id;
      }
      assert.equal(count, totalRecords, `must yield all ${totalRecords} records without silent truncation`);
      assert.equal(lastId, `rec_${totalRecords - 1}`);
      assert.equal(calls, Math.ceil(totalRecords / pageSize));
    }

    let limitCalls = 0;
    const limitClient = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: async (_url, init) => {
        limitCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const pageIdx = body.cursor ? Number(body.cursor.sort_value) : 1;
        const hasMore = pageIdx < 5;
        return Response.json({
          ok: true,
          rows: [{ id: `row_${pageIdx}` }],
          nextCursor: hasMore
            ? { sort_value: pageIdx + 1, record_id: `00000000-0000-4000-8000-00000000000${pageIdx + 1}` }
            : null,
        });
      },
    });

    const partialIds = [];
    let caughtLimit = null;
    try {
      for await (const row of limitClient.iterateRecords('company', { limit: 1, maxPages: 3 })) {
        partialIds.push(row.id);
      }
    } catch (err) {
      caughtLimit = err;
    }
    assert.ok(caughtLimit instanceof PaginationLimitExceededError);
    assert.equal(caughtLimit.code, 'PAGINATION_LIMIT_EXCEEDED');
    assert.equal(caughtLimit.maxPages, 3);
    assert.equal(caughtLimit.pagesFetched, 3);
    assert.equal(caughtLimit.itemsYielded, 3);
    assert.deepEqual(caughtLimit.nextCursor, {
      sort_value: 4,
      record_id: '00000000-0000-4000-8000-000000000004',
    });
    assert.deepEqual(partialIds, ['row_1', 'row_2', 'row_3']);
    assert.equal(limitCalls, 3);

    for await (const row of limitClient.iterateRecords('company', {
      limit: 1,
      cursor: caughtLimit.nextCursor,
    })) {
      partialIds.push(row.id);
    }
    assert.deepEqual(partialIds, ['row_1', 'row_2', 'row_3', 'row_4', 'row_5']);

    const truncIds = [];
    for await (const row of limitClient.iterateRecords('company', {
      limit: 1,
      maxPages: 2,
      allowTruncate: true,
    })) {
      truncIds.push(row.id);
    }
    assert.deepEqual(truncIds, ['row_1', 'row_2']);

    let invalidCalls = 0;
    const invalidClient = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: async () => {
        invalidCalls += 1;
        return Response.json({ ok: true, rows: [], nextCursor: null });
      },
    });
    for (const badMaxPages of [1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(async () => {
        for await (const _row of invalidClient.iterateRecords('company', { maxPages: badMaxPages })) {
          // should reject before fetching
        }
      }, RangeError);
    }
    assert.equal(invalidCalls, 0, 'invalid maxPages must fail closed before any HTTP request');
  });

  it('throws PaginationCursorLoopError on echoed initial cursor, key-reordered duplicate cursor, or cursor cycle', async () => {
    const initialCursor = { record_id: '00000000-0000-4000-8000-000000000010', sort_value: 42 };
    let echoCalls = 0;
    const echoClient = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: async () => {
        echoCalls += 1;
        return Response.json({
          ok: true,
          rows: [{ id: `echo_${echoCalls}` }],
          nextCursor: { sort_value: 42, record_id: '00000000-0000-4000-8000-000000000010' },
        });
      },
    });

    const echoIds = [];
    await assert.rejects(async () => {
      for await (const row of echoClient.iterateRecords('deal', { cursor: initialCursor, limit: 10 })) {
        echoIds.push(row.id);
      }
    }, (err) => err instanceof PaginationCursorLoopError && err.pagesFetched === 1 && err.itemsYielded === 1);
    assert.equal(echoCalls, 1);
    assert.deepEqual(echoIds, ['echo_1']);

    let reorderCalls = 0;
    const reorderPages = [
      {
        ok: true,
        rows: [{ id: 'p1' }],
        nextCursor: { sort_value: 100, record_id: '00000000-0000-4000-8000-000000000020' },
      },
      {
        ok: true,
        rows: [{ id: 'p2' }],
        nextCursor: { sort_value: 200, record_id: '00000000-0000-4000-8000-000000000021' },
      },
      {
        ok: true,
        rows: [{ id: 'p3' }],
        nextCursor: { record_id: '00000000-0000-4000-8000-000000000020', sort_value: 100 },
      },
    ];
    const reorderClient = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: async () => {
        reorderCalls += 1;
        return Response.json(reorderPages.shift());
      },
    });

    const reorderIds = [];
    await assert.rejects(async () => {
      for await (const row of reorderClient.iterateRecords('deal', { limit: 1 })) {
        reorderIds.push(row.id);
      }
    }, (err) => err instanceof PaginationCursorLoopError && err.pagesFetched === 3 && err.itemsYielded === 3);
    assert.equal(reorderCalls, 3);
    assert.deepEqual(reorderIds, ['p1', 'p2', 'p3']);
  });

  it('forwards caller-supplied idempotencyKey header on composeRecordEmail (string and options forms)', async () => {
    const seen = [];
    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'tok_compose',
      fetchImpl: async (url, init) => {
        seen.push({
          url: String(url),
          headers: init?.headers,
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return Response.json({ ok: true, provider: 'ses', providerMessageId: 'ses_1' }, { status: 201 });
      },
    });

    await client.composeRecordEmail(
      'deal',
      'deal_1',
      { to_email: 'buyer@acme.test', subject: 'Hello', text: 'Body' },
      'idem-compose-str-1',
    );
    await client.composeRecordEmail(
      'deal',
      'deal_1',
      { to_email: 'buyer@acme.test', subject: 'Hello', text: 'Body' },
      { idempotencyKey: 'idem-compose-opt-2' },
    );

    assert.equal(seen[0].headers['idempotency-key'], 'idem-compose-str-1');
    assert.equal('idempotencyKey' in seen[0].body, false);
    assert.equal(seen[1].headers['idempotency-key'], 'idem-compose-opt-2');
    assert.equal('idempotencyKey' in seen[1].body, false);
  });

  it('encodes each segment in renameFilesystemPath and rejects traversal or empty paths', async () => {
    const seen = [];
    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'tok_fs_test',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), method: init.method, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true, path: 'renamed' });
      },
    });

    await client.renameFilesystemPath('/knowledge/workspace/q2 plan & pricing?v=1#top.md', {
      new_path: 'knowledge/workspace/q2.md',
    });
    assert.equal(seen.length, 1);
    assert.equal(
      seen[0].url,
      'https://api.crm.archwayai.com/v1/filesystem/knowledge/workspace/q2%20plan%20%26%20pricing%3Fv%3D1%23top.md',
    );

    assert.throws(() => client.renameFilesystemPath('', { new_path: 'a.md' }), /Invalid filesystem path/);
    assert.throws(() => client.renameFilesystemPath('///', { new_path: 'a.md' }), /Invalid filesystem path/);
    assert.throws(
      () => client.renameFilesystemPath('knowledge/../secret.md', { new_path: 'a.md' }),
      /Invalid filesystem path/,
    );
    assert.throws(
      () => client.renameFilesystemPath('knowledge//secret.md', { new_path: 'a.md' }),
      /Invalid filesystem path/,
    );
  });

  it('sends contract-aligned Migration v2 create and commit payloads', async () => {
    const seen = [];
    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'tok_mig_test',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), method: init.method, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true, job: { id: 'job_1', status: 'completed' } });
      },
    });

    await client.createMigrationJob({
      source: 'attio',
      options: {
        default_pipeline_slug: 'sales',
        preserve_custom_schema: true,
        timezone: 'America/New_York',
        target_list_name: 'Strategic Accounts',
        list_name: 'Strategic Accounts',
        list_filename: 'strategic-accounts.csv',
      },
    });
    await client.planMigrationJob('job_1', {
      timezone: 'America/New_York',
      target_list_name: 'Strategic Accounts',
      list_filename: 'strategic-accounts.csv',
    });
    await client.commitMigrationJob('job_1', {
      chunk_limit: 50,
      expected_plan_sha256: 'b'.repeat(64),
    });

    assert.deepEqual(seen[0].body, {
      source: 'attio',
      options: {
        default_pipeline_slug: 'sales',
        preserve_custom_schema: true,
        timezone: 'America/New_York',
        target_list_name: 'Strategic Accounts',
        list_name: 'Strategic Accounts',
        list_filename: 'strategic-accounts.csv',
      },
    });
    assert.deepEqual(seen[1].body, {
      timezone: 'America/New_York',
      target_list_name: 'Strategic Accounts',
      list_filename: 'strategic-accounts.csv',
    });
    assert.deepEqual(seen[2].body, {
      chunk_limit: 50,
      expected_plan_sha256: 'b'.repeat(64),
    });
  });

  it('round-trips full Migration v2 reconciliation parity fields (plan_sha256, content_fidelity, items, skipped_conflicts)', async () => {
    const sampleReconciliation = {
      job_id: '01950000-0000-7000-8000-0000000017a5',
      source: 'hubspot',
      status: 'completed',
      committed_at: '2027-01-02T12:00:00.000Z',
      rolled_back_at: null,
      file_hashes: {},
      before_totals: {},
      after_totals: {},
      deltas: { companies: 0, people: 1 },
      deal_pipeline_totals: {
        before: { open: {}, won: {}, lost: {} },
        after: { open: {}, won: {}, lost: {} },
        delta: { open: {}, won: {}, lost: {} },
      },
      totals_by_entity: {},
      withdrawn_addresses: {
        before_suppressions: 0,
        after_suppressions: 0,
        newly_suppressed: 0,
        suppressed_emails: [],
      },
      orphaned_associations: [],
      conflicts: [],
      unmapped_owners: [],
      stage_distribution: [],
      custom_fields_registered: [],
      unconfirmed_chunks: 0,
      remaining_chunks: 0,
      balanced: true,
      clean: true,
      plan_sha256: 'c'.repeat(64),
      content_fidelity: {
        total_rows_with_body: 1,
        preserved_rows: 1,
        unchanged_rows: 1,
        normalized_rows: 0,
        truncated_rows: 0,
        rejected_over_limit_rows: 0,
        original_body_length: 22,
        stored_body_length: 22,
        max_original_body_length: 22,
        max_stored_body_length: 22,
        content_preserved: true,
      },
      items: [
        {
          entity_type: 'person',
          chunk_index: 0,
          source_row_number: 1,
          action: 'created',
          reason_code: null,
          source_external_id: 'hs_1',
          record_id: '01950000-0000-7000-8000-0000000017a6',
          error_message: null,
          commit_status: 'committed',
          match_reason: 'new_record',
          changed_fields: [],
          identity_source_columns: { 'client@example.org': 'Email' },
          source_column: 'Email',
        },
      ],
      skipped_conflicts: [],
      warnings: [],
    };
    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'tok_mig_rec',
      fetchImpl: async () => Response.json({ ok: true, reconciliation: sampleReconciliation }),
    });
    const res = await client.getMigrationReconciliation('01950000-0000-7000-8000-0000000017a5');
    assert.equal(res.reconciliation.plan_sha256, 'c'.repeat(64));
    assert.equal(res.reconciliation.content_fidelity?.unchanged_rows, 1);
    assert.equal(res.reconciliation.items?.[0]?.commit_status, 'committed');
    assert.equal(res.reconciliation.items?.[0]?.source_column, 'Email');
    assert.deepEqual(res.reconciliation.items?.[0]?.identity_source_columns, { 'client@example.org': 'Email' });
    assert.deepEqual(res.reconciliation.skipped_conflicts, []);
    assert.equal(res.reconciliation.remaining_chunks, 0);
  });
});
