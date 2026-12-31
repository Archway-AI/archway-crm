import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  askArtifactChartSchema,
  askArtifactTableSchema,
  askProposedActionKindV24Schema,
  askSchemaProposalSchema,
  askToolTraceSchema,
} from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';
import {
  chunkTextForEmbedding,
  cosineSimilarity,
  deterministicSemanticEmbed,
  EMBEDDING_FALLBACK_DIM,
  embedTexts,
  indexOrgSemanticCorpus,
  indexSingleContentChunk,
} from '../dist/embeddings.js';
import {
  ASK_AGENT_TOOL_REGISTRY,
  runAskV24,
  streamAskV24Events,
} from '../dist/ask-v24-engine.js';
import {
  applyFieldBackfillProposals,
  extractFieldValueDeterministic,
  runFieldBackfillJob,
} from '../dist/field-backfill.js';

const uuid = (n) => `0198c0de-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ACME_DEAL = uuid(1);
const GLOBEX_DEAL = uuid(2);
const ACME = uuid(11);
const GLOBEX = uuid(12);
const JORDAN = uuid(21);
const TASK = uuid(31);
const ACTIVITY = uuid(61);
const JOB_ID = uuid(91);

const CTX = {
  orgId: 'org_test_v24',
  actorId: 'rep_maya',
  actorKind: 'person',
  sourceKind: 'ui',
  role: 'admin',
};

function createMockPool(handler) {
  const queries = [];
  const pool = {
    queries,
    async connect() {
      return {
        async query(sql, params) {
          const sqlStr = typeof sql === 'string' ? sql : String(sql?.text ?? '');
          if (
            sqlStr.startsWith('BEGIN') ||
            sqlStr === 'COMMIT' ||
            sqlStr === 'ROLLBACK'
          ) {
            return { rows: [], rowCount: 0 };
          }
          queries.push({ sql: sqlStr, params: params ?? [] });
          return handler(sqlStr, params ?? []);
        },
        release() {},
      };
    },
  };
  return pool;
}

function makeSnapshot() {
  return {
    deals: [
      {
        id: ACME_DEAL,
        title: 'Acme Expansion',
        company_id: ACME,
        company_name: 'Acme Robotics',
        stage_slug: 'proposal',
        status: 'open',
        amount_cents: 4800000,
        currency: 'USD',
        probability_bps: 5000,
        days_in_stage: 24,
        rotting_days: 14,
        close_date: '2026-07-15',
        owner_id: 'rep_maya',
      },
      {
        id: GLOBEX_DEAL,
        title: 'Globex Pilot',
        company_id: GLOBEX,
        company_name: 'Globex Energy',
        stage_slug: 'qualification',
        status: 'open',
        amount_cents: 1800000,
        currency: 'USD',
        probability_bps: 2500,
        days_in_stage: 5,
        close_date: '2026-09-01',
        owner_id: 'rep_sam',
      },
    ],
    rottingDeals: [
      {
        id: ACME_DEAL,
        title: 'Acme Expansion',
        company_id: ACME,
        company_name: 'Acme Robotics',
        stage_slug: 'proposal',
        status: 'open',
        amount_cents: 4800000,
        currency: 'USD',
        probability_bps: 5000,
        days_in_stage: 24,
        rotting_days: 14,
        close_date: '2026-07-15',
        owner_id: 'rep_maya',
      },
    ],
    pendingQuotes: [],
    openTasks: [
      {
        id: TASK,
        object_slug: 'deal',
        record_id: ACME_DEAL,
        title: 'Share SOC2 packet',
        status: 'open',
        priority: 'high',
        due_at: '2026-06-20T00:00:00Z',
      },
    ],
    people: [
      {
        id: JORDAN,
        first_name: 'Jordan',
        last_name: 'Lee',
        title: 'VP Operations',
        primary_email_norm: 'jordan@acme.test',
        company_id: ACME,
        relationship_score: 82,
        owner_id: 'rep_maya',
      },
    ],
    companies: [
      {
        id: ACME,
        name: 'Acme Robotics',
        industry: 'Manufacturing',
        domain_norm: 'acme.test',
        arr_cents: 12000000,
        lifecycle_stage: 'customer',
      },
      {
        id: GLOBEX,
        name: 'Globex Energy',
        industry: 'Energy',
        domain_norm: 'globex.test',
        arr_cents: 0,
        lifecycle_stage: 'prospect',
      },
    ],
    inboxThreads: [],
    activeCadences: [],
    recentActivities: [
      {
        id: ACTIVITY,
        object_slug: 'deal',
        record_id: ACME_DEAL,
        kind: 'call',
        summary: 'Discussed Salesforce migration and Q3 timeline',
        occurred_at: '2026-06-10T15:00:00Z',
      },
    ],
    forecastSummary: {
      fiscal_quarter: '2026-Q3',
      currency: 'USD',
      totals: { closed_won_cents: 5000000, commit_cents: 4800000, quota_cents: 15000000 },
    },
    focusedRecord: null,
  };
}

describe('v2.4 dense semantic embeddings', () => {
  it('produces L2-normalized deterministic vectors with strong topical similarity', () => {
    assert.equal(EMBEDDING_FALLBACK_DIM, 256);

    const a = deterministicSemanticEmbed('Enterprise renewal pricing objection with Salesforce competitor');
    const b = deterministicSemanticEmbed('Pricing objection during enterprise renewal versus Salesforce');
    const c = deterministicSemanticEmbed('Sourdough banana bread baking recipe in cast iron skillet');
    const empty = deterministicSemanticEmbed('   !!!   ');

    assert.equal(a.length, 256);
    assert.equal(empty.length, 256);
    assert.ok(empty.every((v) => v === 0));

    const normA = Math.sqrt(a.reduce((acc, v) => acc + v * v, 0));
    assert.ok(Math.abs(normA - 1) < 1e-4, `expected unit norm, got ${normA}`);

    const simSelf = cosineSimilarity(a, a);
    const simRelated = cosineSimilarity(a, b);
    const simUnrelated = cosineSimilarity(a, c);

    assert.ok(Math.abs(simSelf - 1) < 1e-4);
    assert.ok(simRelated > 0.5, `expected related similarity > 0.5, got ${simRelated}`);
    assert.ok(simRelated > simUnrelated + 0.35, `expected related (${simRelated}) >> unrelated (${simUnrelated})`);
  });

  it('chunks long documents with overlap and handles short/empty inputs cleanly', () => {
    assert.deepEqual(chunkTextForEmbedding('   '), []);
    assert.deepEqual(chunkTextForEmbedding('Short note.'), ['Short note.']);

    const sentence = 'Enterprise buyer confirmed security review requirements and procurement timeline. ';
    const longText = sentence.repeat(12);
    const chunks = chunkTextForEmbedding(longText, 220, 40);

    assert.ok(chunks.length >= 4, `expected >= 4 chunks, got ${chunks.length}`);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 220, `chunk exceeded maxChars: ${chunk.length}`);
    }
    const tailOfFirst = chunks[0].slice(-25).trim();
    assert.ok(chunks[1].includes(tailOfFirst.slice(-12)), 'expected adjacent chunks to share overlap');
  });

  it('supports NEON_AI_GATEWAY_TOKEN fallback alongside NEON_AI_GATEWAY_API_KEY', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const res = await embedTexts(['hello neon gateway'], {
      env: {
        NEON_AI_GATEWAY_TOKEN: 'neon_tok_123',
        NEON_AI_GATEWAY_BASE_URL: 'https://gateway.neon.example/v1',
      },
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = init.headers.authorization;
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: Array.from({ length: 16 }, (_, i) => i / 16) }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.equal(res.usedApi, true);
    assert.equal(res.dimensions, 16);
    assert.equal(seenUrl, 'https://gateway.neon.example/v1/embeddings');
    assert.equal(seenAuth, 'Bearer neon_tok_123');
  });

  it('calls OpenAI-compatible /v1/embeddings when configured', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const vec1 = Array.from({ length: 32 }, (_, i) => Number(((i + 1) / 32).toFixed(4)));
    const vec2 = Array.from({ length: 32 }, (_, i) => Number(((32 - i) / 32).toFixed(4)));

    const mockFetch = async (url, init) => {
      seenUrl = String(url);
      seenAuth = String(init?.headers?.authorization ?? '');
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: vec2 },
            { index: 0, embedding: vec1 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await embedTexts(['hello crm', 'goodbye crm'], {
      fetchImpl: mockFetch,
      env: {
        CRM_EMBEDDING_API_KEY: 'sk-test-123',
        CRM_EMBEDDING_BASE_URL: 'https://openrouter.ai/api/v1',
        CRM_EMBEDDING_MODEL: 'text-embedding-3-small',
      },
    });

    assert.equal(seenUrl, 'https://openrouter.ai/api/v1/embeddings');
    assert.equal(seenAuth, 'Bearer sk-test-123');
    assert.equal(res.usedApi, true);
    assert.equal(res.model, 'text-embedding-3-small');
    assert.equal(res.dimensions, 32);
    assert.deepEqual(res.vectors, [vec1, vec2]);
  });

  it('calls Gemini batchEmbedContents when GEMINI_API_KEY is configured', async () => {
    let seenUrl = '';
    let seenApiKey = '';
    const vec = Array.from({ length: 24 }, () => 0.25);

    const mockFetch = async (url, init) => {
      seenUrl = String(url);
      seenApiKey = String(init?.headers?.['x-goog-api-key'] ?? '');
      return new Response(JSON.stringify({ embeddings: [{ values: vec }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const res = await embedTexts(['gemini semantic test'], {
      fetchImpl: mockFetch,
      env: { GEMINI_API_KEY: 'gem-key-xyz' },
    });

    assert.equal(
      seenUrl,
      'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents',
    );
    assert.equal(seenApiKey, 'gem-key-xyz');
    assert.equal(res.usedApi, true);
    assert.equal(res.dimensions, 24);
    assert.deepEqual(res.vectors, [vec]);
  });

  it('falls back cleanly to deterministic embeddings when unconfigured or network fails', async () => {
    const unconfigured = await embedTexts(['pipeline forecast'], { env: {} });
    assert.equal(unconfigured.usedApi, false);
    assert.equal(unconfigured.dimensions, EMBEDDING_FALLBACK_DIM);
    assert.equal(unconfigured.vectors.length, 1);

    const failingFetch = async () => new Response('upstream error', { status: 503 });
    const recovered = await embedTexts(['pipeline forecast'], {
      fetchImpl: failingFetch,
      env: { OPENAI_API_KEY: 'sk-broken' },
    });
    assert.equal(recovered.usedApi, false);
    assert.equal(recovered.dimensions, EMBEDDING_FALLBACK_DIM);
    assert.deepEqual(recovered.vectors[0], unconfigured.vectors[0]);
  });

  it('indexes a single content chunk with SHA-256 hash via CrmV24Repository', async () => {
    let capturedChunks = [];
    const fakeRepo = {
      async upsertSemanticEmbeddings(_ctx, chunks) {
        capturedChunks = chunks;
        return chunks.length;
      },
    };

    const count = await indexSingleContentChunk(
      fakeRepo,
      CTX,
      {
        source_kind: 'note',
        source_id: ACTIVITY,
        object_slug: 'deal',
        record_id: ACME_DEAL,
        text: 'Buyer requested annual security review and multi-year discount.',
        metadata: { title: 'Security note' },
      },
      { env: {} },
    );

    assert.equal(count, 1);
    assert.equal(capturedChunks.length, 1);
    assert.match(capturedChunks[0].content_sha256, /^[a-f0-9]{64}$/);
    assert.equal(capturedChunks[0].embedding.length, EMBEDDING_FALLBACK_DIM);
  });

  it('indexes all 7 org semantic corpus tables via withOrgReadQuery and upserts embeddings', async () => {
    const upsertedParams = [];
    const pool = createMockPool((sql, params) => {
      if (sql.includes('FROM public.crm_companies')) {
        return { rows: [{ id: ACME, name: 'Acme Robotics', domain_norm: 'acme.test', industry: 'Manufacturing', lifecycle_stage: 'customer', arr_cents: 12000000, currency: 'USD', custom_fields: {} }] };
      }
      if (sql.includes('FROM public.crm_people')) {
        return { rows: [{ id: JORDAN, first_name: 'Jordan', last_name: 'Lee', primary_email_norm: 'jordan@acme.test', title: 'VP Ops', company_id: ACME, custom_fields: {} }] };
      }
      if (sql.includes('FROM public.crm_deals')) {
        return { rows: [{ id: ACME_DEAL, title: 'Acme Expansion', pipeline_slug: 'sales', stage_slug: 'proposal', status: 'open', amount_cents: 4800000, currency: 'USD', close_date: '2026-07-15', loss_reason_code: null, custom_fields: {} }] };
      }
      if (sql.includes('FROM public.crm_activities')) {
        return { rows: [{ id: ACTIVITY, object_slug: 'deal', record_id: ACME_DEAL, kind: 'call', summary: 'Security review', body_text: 'Buyer asked about SOC2.', occurred_at: '2026-06-10T15:00:00Z' }] };
      }
      if (sql.includes('FROM public.crm_account_memories')) {
        return { rows: [{ id: uuid(71), object_slug: 'company', record_id: ACME, category: 'competitor', summary: 'Evaluating Salesforce', details_json: {} }] };
      }
      if (sql.includes('FROM public.crm_deal_room_comments')) {
        return { rows: [{ id: uuid(72), deal_id: ACME_DEAL, author_side: 'buyer', author_name: 'Jordan', body_text: 'Can we finalize redlines by Friday?', created_at: '2026-06-12T10:00:00Z' }] };
      }
      if (sql.includes('FROM public.crm_workspace_files')) {
        return { rows: [{ id: uuid(73), root: 'knowledge', scope: 'workspace', path: '/knowledge/pricing.md', title: 'Pricing Guide', tldr: 'Standard discount tiers', content_markdown: 'Up to 15% multi-year discount.' }] };
      }
      if (sql.includes('INSERT INTO public.crm_semantic_embeddings')) {
        upsertedParams.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const out = await indexOrgSemanticCorpus(pool, CTX, { env: {} });
    assert.equal(out.indexed_chunks, 7);
    assert.equal(out.used_api, false);
    assert.equal(out.dimensions, EMBEDDING_FALLBACK_DIM);
    assert.equal(upsertedParams.length, 1);
    const indexedKinds = new Set(upsertedParams.flatMap((p) => p[1]));
    assert.deepEqual(
      indexedKinds,
      new Set(['company', 'person', 'deal', 'activity', 'memory', 'deal_room_comment', 'workspace_file']),
    );
  });
});

describe('v2.4 multi-turn Ask & Act engine', () => {
  it('exposes the full declarative ASK_AGENT_TOOL_REGISTRY', () => {
    const names = ASK_AGENT_TOOL_REGISTRY.map((t) => t.name);
    assert.deepEqual(names, [
      'search_semantic',
      'query_deals',
      'query_relationships',
      'pipeline_breakdown',
      'propose_schema_change',
      'plan_field_backfill',
    ]);
  });

  it('produces inline table and chart artifacts with tool traces for pipeline queries', async () => {
    const pool = createMockPool(() => ({ rows: [] }));
    const res = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Show our open pipeline breakdown by stage and top deals',
        snapshot: makeSnapshot(),
      },
    );

    const toolNames = res.tool_calls.map((t) => t.tool);
    assert.ok(toolNames.includes('query_deals'));
    assert.ok(toolNames.includes('pipeline_breakdown'));
    for (const trace of res.tool_calls) {
      assert.doesNotThrow(() => askToolTraceSchema.parse(trace));
    }

    const table = res.artifacts.find((a) => a.kind === 'table');
    const chart = res.artifacts.find((a) => a.kind === 'chart');
    assert.ok(table, 'expected interactive table artifact');
    assert.ok(chart, 'expected interactive chart artifact');
    assert.doesNotThrow(() => askArtifactTableSchema.parse(table));
    assert.doesNotThrow(() => askArtifactChartSchema.parse(chart));
    assert.equal(table.rows.length, 2);
    assert.equal(chart.series.length, 2);
    assert.ok(res.citations.some((c) => c.id === ACME_DEAL));
  });

  it('queries relationship scores and emits relationship artifacts', async () => {
    const pool = createMockPool((sql) => {
      if (sql.includes('FROM public.crm_relationship_scores')) {
        return {
          rows: [
            {
              id: uuid(81),
              object_slug: 'company',
              record_id: ACME,
              score: 88,
              tier: 'very_strong',
              emails_sent: 12,
              emails_received: 10,
              meetings_count: 4,
              calls_count: 3,
              median_reply_hours: 2.5,
              last_interaction_at: '2026-06-14T10:00:00Z',
              strongest_actor_id: 'rep_maya',
              strongest_actor_score: 88,
              team_connections_json: [],
              trend: 'rising',
              computed_at: '2026-06-14T12:00:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Which accounts have the strongest relationship warmth?',
        snapshot: makeSnapshot(),
      },
    );

    assert.ok(res.tool_calls.some((t) => t.tool === 'query_relationships'));
    const relTable = res.artifacts.find((a) => a.id === 'art_relationships_table');
    assert.ok(relTable && relTable.kind === 'table');
    assert.equal(relTable.rows[0].name, 'Acme Robotics');
    assert.equal(relTable.rows[0].score, 88);
    assert.ok(res.answer_markdown.includes('Acme Robotics'));
  });

  it('invokes search_semantic and grounds citations from crm_semantic_embeddings', async () => {
    const docId = uuid(77);
    const pool = createMockPool((sql) => {
      if (sql.includes('FROM public.crm_semantic_embeddings')) {
        return {
          rows: [
            {
              id: uuid(78),
              source_kind: 'workspace_file',
              source_id: docId,
              object_slug: 'workspace_file',
              record_id: docId,
              chunk_index: 0,
              content_sha256: 'a'.repeat(64),
              content_preview: 'SOC2 Type II security questionnaire packet lives in /knowledge/security.md',
              embedding_model: 'deterministic-hash-v2',
              dimensions: EMBEDDING_FALLBACK_DIM,
              similarity: 0.87,
              metadata_json: { title: 'Security FAQ' },
              updated_at: '2026-06-14T12:00:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Search our knowledge docs for security SOC2 questionnaire details',
        snapshot: makeSnapshot(),
      },
    );

    assert.ok(res.tool_calls.some((t) => t.tool === 'search_semantic'));
    assert.ok(res.citations.some((c) => c.id === docId));
    assert.ok(res.answer_markdown.includes('SOC2 Type II'));
  });

  it('detects schema field additions and backfill plans across single and multi-turn conversations', async () => {
    const pool = createMockPool(() => ({ rows: [] }));

    const turn1 = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Add a custom field to track competitor on deals and backfill it from call notes',
        snapshot: makeSnapshot(),
      },
    );

    assert.ok(turn1.tool_calls.some((t) => t.tool === 'propose_schema_change'));
    assert.ok(turn1.tool_calls.some((t) => t.tool === 'plan_field_backfill'));
    assert.equal(turn1.schema_proposals.length, 1);
    assert.doesNotThrow(() => askSchemaProposalSchema.parse(turn1.schema_proposals[0]));
    assert.equal(turn1.schema_proposals[0].object_slug, 'deal');
    assert.equal(turn1.schema_proposals[0].field_slug, 'competitor');

    const actionKinds = turn1.proposed_actions.map((a) => a.kind);
    for (const kind of actionKinds) {
      assert.doesNotThrow(() => askProposedActionKindV24Schema.parse(kind));
    }
    assert.ok(actionKinds.includes('propose_schema_field'));
    assert.ok(actionKinds.includes('start_field_backfill'));

    const turn2 = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Now backfill that across open deals',
        priorTurns: [
          {
            question: 'Add a renewal risk field on deals',
            answer_markdown: 'Proposed schema addition for renewal_risk on deal.',
          },
        ],
        snapshot: makeSnapshot(),
      },
    );

    const backfillAction = turn2.proposed_actions.find((a) => a.kind === 'start_field_backfill');
    assert.ok(backfillAction, 'expected follow-up turn to plan start_field_backfill');
    assert.equal(backfillAction.payload.field_slug, 'renewal_risk');
    assert.equal(backfillAction.payload.object_slug, 'deal');
  });

  it('streams SSE events in canonical order with lossless markdown delta reconstruction', async () => {
    const pool = createMockPool(() => ({ rows: [] }));
    const result = await runAskV24(
      { pool, env: {} },
      CTX,
      {
        question: 'Add a custom field to track competitor on deals and show open pipeline breakdown',
        snapshot: makeSnapshot(),
      },
    );

    const events = [];
    for await (const ev of streamAskV24Events(result)) {
      events.push(ev);
    }

    const types = events.map((e) => e.type);
    assert.equal(types[0], 'status');
    assert.equal(types[types.length - 1], 'done');

    const firstToolIdx = types.indexOf('tool_call');
    const firstDeltaIdx = types.indexOf('delta');
    const firstArtifactIdx = types.indexOf('artifact');
    const firstSchemaIdx = types.indexOf('schema_proposal');
    const firstProposalIdx = types.indexOf('proposal');
    const doneIdx = types.indexOf('done');

    assert.ok(firstToolIdx > 0 && firstToolIdx < firstDeltaIdx);
    assert.ok(firstDeltaIdx < firstArtifactIdx);
    assert.ok(firstArtifactIdx < firstSchemaIdx);
    assert.ok(firstSchemaIdx < firstProposalIdx);
    assert.ok(firstProposalIdx < doneIdx);

    const reconstructed = events
      .filter((e) => e.type === 'delta')
      .map((e) => e.text)
      .join('');
    assert.equal(reconstructed, result.answer_markdown);
    assert.deepEqual(events[doneIdx].result, result);
  });

  it('guards LLM output against hallucinated links and falls back cleanly on LLM error', async () => {
    const pool = createMockPool(() => ({ rows: [] }));
    const mockAi = {
      provider: 'openai_compatible',
      model: 'mock-gpt',
      configured: true,
      async completeJson() {
        return {
          provider: 'openai_compatible',
          model: 'mock-gpt',
          latencyMs: 42,
          json: {
            answer_markdown: `Focus on [Acme Expansion](/records/deal/${ACME_DEAL}) and ignore [Fake](https://evil.test/phish).`,
            citations: [{ id: ACME_DEAL }, { id: uuid(999) }],
            proposed_actions: [
              {
                kind: 'update_record',
                title: 'Update hallucinated deal',
                rationale: 'Should be rejected because record_id is fabricated',
                record_id: uuid(999),
                payload: {},
              },
              {
                kind: 'enrich_record',
                title: 'Enrich Acme Robotics',
                rationale: 'Refresh firmographic fields',
                record_id: ACME,
                payload: { apply_fields: true },
              },
            ],
          },
        };
      },
    };

    const llmOut = await runAskV24(
      { pool, aiClient: mockAi, env: {} },
      CTX,
      { question: 'What needs attention on Acme?', snapshot: makeSnapshot() },
    );

    assert.equal(llmOut.ai_meta.usedLlm, true);
    assert.ok(llmOut.answer_markdown.includes(`/records/deal/${ACME_DEAL}`));
    assert.ok(!llmOut.answer_markdown.includes('evil.test'));
    assert.ok(!llmOut.citations.some((c) => c.id === uuid(999)));
    assert.ok(!llmOut.proposed_actions.some((a) => a.record_id === uuid(999)));
    assert.ok(llmOut.proposed_actions.some((a) => a.kind === 'enrich_record' && a.record_id === ACME));

    const brokenAi = {
      provider: 'openai_compatible',
      model: 'mock-gpt',
      configured: true,
      async completeJson() {
        throw new Error('upstream timeout');
      },
    };

    const fallbackOut = await runAskV24(
      { pool, aiClient: brokenAi, env: {} },
      CTX,
      { question: 'Show open pipeline', snapshot: makeSnapshot() },
    );

    assert.equal(fallbackOut.ai_meta.usedLlm, false);
    assert.match(fallbackOut.ai_meta.fallbackReason ?? '', /upstream timeout/);
    assert.ok(fallbackOut.artifacts.length >= 1);
  });
});

describe('v2.4 governed batch AI field backfill', () => {
  it('extracts competitors, budget, timeline, industry, use case, renewal risk, sentiment, and options deterministically', () => {
    const comp = extractFieldValueDeterministic({
      field_slug: 'competitor',
      prompt: 'Extract primary competitor from deal notes',
      record: { title: 'Acme Expansion' },
      corpusTexts: ['Jordan mentioned they are migrating from Salesforce and also evaluating HubSpot.'],
    });
    assert.equal(comp.value, 'Salesforce, HubSpot');
    assert.ok(comp.confidence >= 0.8);

    const budget = extractFieldValueDeterministic({
      field_slug: 'budget_range',
      prompt: 'Extract stated buyer budget',
      record: { title: 'Acme Expansion' },
      corpusTexts: ['Finance approved a budget of $150k for this fiscal year.'],
    });
    assert.equal(budget.value, '$150k');
    assert.ok(budget.confidence >= 0.8);

    const timeline = extractFieldValueDeterministic({
      field_slug: 'target_timeline',
      prompt: 'Extract target launch timeline',
      record: { title: 'Acme Expansion' },
      corpusTexts: ['Operations needs go-live by Q3 2026 before annual audit.'],
    });
    assert.equal(timeline.value, 'Q3 2026');

    const industry = extractFieldValueDeterministic({
      field_slug: 'industry_vertical',
      prompt: 'Classify company industry',
      record: { name: 'MedCore' },
      corpusTexts: ['Hospital network modernizing clinical scheduling workflows.'],
    });
    assert.equal(industry.value, 'Healthcare');

    const useCase = extractFieldValueDeterministic({
      field_slug: 'primary_use_case',
      prompt: 'Identify primary use case',
      record: { title: 'Globex Pilot' },
      corpusTexts: ['Team is looking to automate quote approvals and deal room reviews.'],
    });
    assert.equal(useCase.value, 'automate quote approvals and deal room reviews');

    const risk = extractFieldValueDeterministic({
      field_slug: 'renewal_risk',
      prompt: 'Classify renewal risk as low, medium, or high',
      record: { title: 'Acme Renewal' },
      corpusTexts: ['Executive champion left and CFO announced a budget freeze.'],
    });
    assert.equal(risk.value, 'high');
    assert.ok(risk.confidence >= 0.8);

    const sentiment = extractFieldValueDeterministic({
      field_slug: 'buyer_sentiment',
      prompt: 'Classify buyer sentiment',
      record: { title: 'Acme Expansion' },
      corpusTexts: ['VP Ops was excited and impressed with the security posture.'],
    });
    assert.equal(sentiment.value, 'positive');

    const customOpt = extractFieldValueDeterministic({
      field_slug: 'deployment_model',
      prompt: 'Classify deployment model as one of: cloud, hybrid, on-prem',
      record: { name: 'BankCo' },
      corpusTexts: ['Infosec requires hybrid deployment inside customer VPC.'],
    });
    assert.equal(customOpt.value, 'hybrid');

    const missing = extractFieldValueDeterministic({
      field_slug: 'competitor',
      prompt: 'Extract primary competitor mentioned in deal notes',
      record: { title: 'Quiet Deal' },
      corpusTexts: ['Quick intro call to confirm deal next steps.'],
    });
    assert.equal(missing.value, null);
    assert.equal(missing.confidence, 0);
  });

  it('runs propose and apply field backfill jobs and selectively applies proposals without clobbering sibling custom_fields', async () => {
    const dealRows = [
      {
        id: ACME_DEAL,
        title: 'Acme Expansion',
        status: 'open',
        custom_fields: { region: 'NA' },
      },
      {
        id: GLOBEX_DEAL,
        title: 'Globex Pilot',
        status: 'open',
        custom_fields: { region: 'EMEA' },
      },
    ];

    const pool = createMockPool((sql) => {
      if (sql.includes('FROM public.crm_deals')) {
        return { rows: dealRows };
      }
      if (sql.includes('FROM public.crm_activities')) {
        return {
          rows: [
            {
              record_id: ACME_DEAL,
              kind: 'call',
              summary: 'Discovery call',
              body_text: 'Buyer is migrating from Salesforce after contract renewal.',
            },
            {
              record_id: GLOBEX_DEAL,
              kind: 'note',
              summary: 'Intro',
              body_text: 'General overview call.',
            },
          ],
        };
      }
      if (sql.includes('FROM public.crm_account_memories')) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    const appliedUpdates = [];
    const savedJobs = new Map();

    const fakeRepo = {
      async getRecord(_ctx, _slug, id) {
        const rec = dealRows.find((d) => d.id === id);
        return { record: rec, redirectedFrom: null };
      },
      async updateRecord(_ctx, slug, id, patch) {
        appliedUpdates.push({ slug, id, patch });
        return { id, ...patch };
      },
    };

    const fakeV24 = {
      async createFieldBackfillJob(_ctx, input) {
        const job = {
          id: JOB_ID,
          org_id: CTX.orgId,
          ...input,
          filter_ast: input.filter_ast ?? null,
          error_message: input.error_message ?? null,
          created_by: CTX.actorId,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        savedJobs.set(job.id, job);
        return job;
      },
      async getFieldBackfillJob(_ctx, jobId) {
        return savedJobs.get(jobId) ?? null;
      },
      async updateFieldBackfillJobProposals(_ctx, jobId, patch) {
        const cur = savedJobs.get(jobId);
        if (!cur) return null;
        const next = { ...cur, ...patch, updated_at: new Date().toISOString() };
        savedJobs.set(jobId, next);
        return next;
      },
    };

    const proposeJob = await runFieldBackfillJob(
      { pool, repo: fakeRepo, v24: fakeV24 },
      CTX,
      {
        object_slug: 'deal',
        field_slug: 'competitor',
        prompt: 'Extract primary competitor mentioned in deal activities',
        mode: 'propose',
      },
    );

    assert.equal(proposeJob.status, 'completed');
    assert.equal(proposeJob.total_records, 2);
    assert.equal(proposeJob.proposed_count, 1);
    assert.equal(proposeJob.applied_count, 0);
    assert.equal(appliedUpdates.length, 0);
    assert.equal(proposeJob.proposals[0].record_id, ACME_DEAL);
    assert.equal(proposeJob.proposals[0].proposed_value, 'Salesforce');
    assert.equal(proposeJob.proposals[0].applied, false);

    const appliedJob = await applyFieldBackfillProposals(
      { repo: fakeRepo, v24: fakeV24 },
      CTX,
      JOB_ID,
      { min_confidence: 0.7 },
    );

    assert.equal(appliedJob.applied_count, 1);
    assert.equal(appliedJob.proposals[0].applied, true);
    assert.equal(appliedUpdates.length, 1);
    assert.deepEqual(appliedUpdates[0].patch, {
      custom_fields: { region: 'NA', competitor: 'Salesforce' },
    });

    const autoApplyJob = await runFieldBackfillJob(
      { pool, repo: fakeRepo, v24: fakeV24 },
      CTX,
      {
        object_slug: 'deal',
        field_slug: 'competitor',
        prompt: 'Extract primary competitor mentioned in deal activities',
        mode: 'apply',
      },
    );

    assert.equal(autoApplyJob.applied_count, 1);
    assert.equal(appliedUpdates.length, 2);

    const filteredJob = await runFieldBackfillJob(
      { pool, repo: fakeRepo, v24: fakeV24 },
      CTX,
      {
        object_slug: 'deal',
        field_slug: 'competitor',
        prompt: 'Extract primary competitor mentioned in deal activities',
        filter_ast: { op: 'eq', field: 'title', value: 'Globex Pilot' },
        mode: 'propose',
      },
    );

    assert.equal(filteredJob.total_records, 1);
    assert.equal(filteredJob.proposed_count, 0);

    await assert.rejects(
      () => applyFieldBackfillProposals({ repo: fakeRepo, v24: fakeV24 }, CTX, uuid(404)),
      (err) => err instanceof CrmDomainError && err.status === 404 && err.code === 'BACKFILL_JOB_NOT_FOUND',
    );
  });
});
