import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { CrmV24Repository, withOrgReadQuery, type ActorContext } from '@archwayai/crm-db';

export const EMBEDDING_FALLBACK_DIM = 256;
const FALLBACK_MODEL = 'deterministic-hash-v2';
const MIN_EMBED_DIM = 16;
const MAX_EMBED_DIM = 3072;
const API_BATCH_SIZE = 64;
const DEFAULT_TIMEOUT_MS = 12_000;

export interface EmbedTextsOptions {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export interface EmbedTextsResult {
  model: string;
  dimensions: number;
  vectors: number[][];
  usedApi: boolean;
}

export interface SingleChunkIndexInput {
  source_kind: string;
  source_id: string;
  object_slug: string;
  record_id?: string | null;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface IndexOrgSemanticCorpusOptions extends EmbedTextsOptions {
  sourceKinds?: string[];
  limit?: number;
}

export interface IndexOrgSemanticCorpusResult {
  indexed_chunks: number;
  model: string;
  dimensions: number;
  used_api: boolean;
}

interface CorpusDocument {
  source_kind: string;
  source_id: string;
  object_slug: string;
  record_id: string | null;
  text: string;
  metadata: Record<string, unknown>;
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function addHashedFeature(vec: Float64Array, feature: string, weight: number): void {
  const dim = vec.length;
  const h1 = fnv1a32(feature, 0x811c9dc5);
  const h2 = fnv1a32(feature, 0x9e3779b1);
  const idx = h1 % dim;
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] = (vec[idx] ?? 0) + sign * weight;
}

export function deterministicSemanticEmbed(text: string, dim = EMBEDDING_FALLBACK_DIM): number[] {
  const safeDim = Math.max(MIN_EMBED_DIM, Math.min(Math.floor(dim), MAX_EMBED_DIM));
  const vec = new Float64Array(safeDim);
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return Array.from(vec);
  }

  const rawWords = normalized.split(' ').filter((w) => w.length > 0);
  const words = rawWords.filter((w) => w.length >= 2);
  const tokens = words.length > 0 ? words : rawWords;

  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i]!;
    addHashedFeature(vec, `u:${word}`, 2.0);
    if (i + 1 < tokens.length) {
      addHashedFeature(vec, `b:${word}_${tokens[i + 1]!}`, 1.5);
    }
    const padded = `^${word}$`;
    for (let j = 0; j <= padded.length - 3; j += 1) {
      addHashedFeature(vec, `c:${padded.slice(j, j + 3)}`, 0.55);
    }
  }

  let normSq = 0;
  for (let i = 0; i < safeDim; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq === 0) {
    return Array.from(vec);
  }

  const invNorm = 1 / Math.sqrt(normSq);
  const out = new Array<number>(safeDim);
  for (let i = 0; i < safeDim; i += 1) {
    out[i] = Number(((vec[i] ?? 0) * invNorm).toFixed(6));
  }
  return out;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function chunkTextForEmbedding(text: string, maxChars = 1000, overlapChars = 150): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return [];

  const safeMax = Math.max(64, Math.floor(maxChars));
  const safeOverlap = Math.max(0, Math.min(Math.floor(overlapChars), Math.floor(safeMax / 2)));

  if (cleaned.length <= safeMax) return [cleaned];

  const chunks: string[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(cleaned.length, start + safeMax);
    if (end < cleaned.length) {
      const windowStart = start + Math.floor(safeMax * 0.7);
      const slice = cleaned.slice(windowStart, end);
      const breakCandidates = [
        slice.lastIndexOf('\n\n'),
        slice.lastIndexOf('\n'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf(' '),
      ];
      const best = breakCandidates.find((idx) => idx > 0);
      if (best !== undefined) {
        const offset = slice.startsWith('. ', best) || slice.startsWith('? ', best) || slice.startsWith('! ', best) ? 1 : 0;
        end = windowStart + best + offset;
      }
    }

    const chunk = cleaned.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= cleaned.length) break;

    const nextStart = end - safeOverlap;
    start = nextStart > start ? nextStart : end;
  }
  return chunks;
}

function validateVectors(vectors: unknown, expectedCount: number): number[][] | null {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount || expectedCount === 0) {
    return null;
  }
  const out: number[][] = [];
  let dim = 0;
  for (const raw of vectors) {
    if (!Array.isArray(raw) || raw.length < MIN_EMBED_DIM || raw.length > MAX_EMBED_DIM) {
      return null;
    }
    if (dim === 0) dim = raw.length;
    if (raw.length !== dim) return null;
    const nums = new Array<number>(dim);
    for (let i = 0; i < dim; i += 1) {
      const n = Number(raw[i]);
      if (!Number.isFinite(n)) return null;
      nums[i] = n;
    }
    out.push(nums);
  }
  return out;
}

function resolveOpenAiEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/embeddings')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/embeddings`;
  return `${clean}/v1/embeddings`;
}

async function embedViaOpenAiCompatible(
  texts: string[],
  cfg: { apiKey: string; baseUrl: string; model: string; timeoutMs: number; fetchImpl: typeof fetch },
): Promise<EmbedTextsResult> {
  const endpoint = resolveOpenAiEndpoint(cfg.baseUrl);
  const allVectors: number[][] = [];

  for (let offset = 0; offset < texts.length; offset += API_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + API_BATCH_SIZE);
    const res = await cfg.fetchImpl(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ model: cfg.model, input: batch }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible embeddings failed (${res.status})`);
    }
    const payload = (await res.json()) as { data?: Array<{ index?: number; embedding?: unknown }> };
    if (!Array.isArray(payload.data) || payload.data.length !== batch.length) {
      throw new Error('Embeddings payload length mismatch');
    }
    const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const validated = validateVectors(
      sorted.map((item) => item.embedding),
      batch.length,
    );
    if (!validated) {
      throw new Error('Embeddings payload contained invalid vectors');
    }
    allVectors.push(...validated);
  }

  return {
    model: cfg.model,
    dimensions: allVectors[0]!.length,
    vectors: allVectors,
    usedApi: true,
  };
}

async function embedViaGemini(
  texts: string[],
  cfg: { apiKey: string; baseUrl: string; model: string; timeoutMs: number; fetchImpl: typeof fetch },
): Promise<EmbedTextsResult> {
  const modelName = cfg.model.replace(/^models\//, '');
  const modelPath = `models/${modelName}`;
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/v1beta/${modelPath}:batchEmbedContents`;
  const allVectors: number[][] = [];

  for (let offset = 0; offset < texts.length; offset += API_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + API_BATCH_SIZE);
    const res = await cfg.fetchImpl(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': cfg.apiKey,
      },
      body: JSON.stringify({
        requests: batch.map((text) => ({
          model: modelPath,
          content: { parts: [{ text }] },
        })),
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini batchEmbedContents failed (${res.status})`);
    }
    const payload = (await res.json()) as { embeddings?: Array<{ values?: unknown }> };
    const validated = validateVectors(
      (payload.embeddings ?? []).map((item) => item.values),
      batch.length,
    );
    if (!validated) {
      throw new Error('Gemini embeddings payload contained invalid vectors');
    }
    allVectors.push(...validated);
  }

  return {
    model: modelName,
    dimensions: allVectors[0]!.length,
    vectors: allVectors,
    usedApi: true,
  };
}

export async function embedTexts(texts: string[], opts: EmbedTextsOptions = {}): Promise<EmbedTextsResult> {
  if (texts.length === 0) {
    return { model: FALLBACK_MODEL, dimensions: EMBEDDING_FALLBACK_DIM, vectors: [], usedApi: false };
  }

  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const mode = (env.CRM_EMBEDDING_PROVIDER ?? 'auto').trim().toLowerCase();
  const timeoutMs = env.CRM_EMBEDDING_TIMEOUT_MS
    ? Math.max(1000, Number(env.CRM_EMBEDDING_TIMEOUT_MS))
    : DEFAULT_TIMEOUT_MS;

  if (mode !== 'deterministic' && mode !== 'off' && mode !== 'none') {
    const openAiKey = env.CRM_EMBEDDING_API_KEY || env.OPENAI_API_KEY || env.NEON_AI_GATEWAY_API_KEY;
    if (openAiKey && (mode === 'auto' || mode === 'openai' || mode === 'openai_compatible')) {
      const baseUrl = env.CRM_EMBEDDING_API_KEY
        ? (env.CRM_EMBEDDING_BASE_URL ?? 'https://api.openai.com/v1')
        : env.OPENAI_API_KEY
          ? (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1')
          : (env.NEON_AI_GATEWAY_BASE_URL ?? 'https://api.openai.com/v1');
      const model = env.CRM_EMBEDDING_MODEL ?? 'text-embedding-3-small';
      try {
        return await embedViaOpenAiCompatible(texts, { apiKey: openAiKey, baseUrl, model, timeoutMs, fetchImpl });
      } catch {
        // Fall through to Gemini or deterministic fallback
      }
    }

    const geminiKey = env.GEMINI_API_KEY;
    if (geminiKey && (mode === 'auto' || mode === 'gemini')) {
      const baseUrl = env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com';
      const model = env.CRM_EMBEDDING_GEMINI_MODEL ?? env.CRM_EMBEDDING_MODEL ?? 'text-embedding-004';
      try {
        return await embedViaGemini(texts, { apiKey: geminiKey, baseUrl, model, timeoutMs, fetchImpl });
      } catch {
        // Fall through to deterministic fallback
      }
    }
  }

  return {
    model: FALLBACK_MODEL,
    dimensions: EMBEDDING_FALLBACK_DIM,
    vectors: texts.map((text) => deterministicSemanticEmbed(text, EMBEDDING_FALLBACK_DIM)),
    usedApi: false,
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function formatCustomFields(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || value === undefined || value === '') continue;
    const textVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
    pairs.push(`${key}: ${textVal.slice(0, 160)}`);
    if (pairs.length >= 12) break;
  }
  return pairs.join('; ');
}

function joinParts(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter((p) => p.length > 0)
    .join('\n');
}

export async function indexSingleContentChunk(
  v24Repo: CrmV24Repository,
  ctx: ActorContext,
  input: SingleChunkIndexInput,
  opts: EmbedTextsOptions = {},
): Promise<number> {
  const chunks = chunkTextForEmbedding(input.text);
  if (chunks.length === 0) return 0;

  const embedded = await embedTexts(chunks, opts);
  const rows = chunks.map((chunk, chunkIndex) => ({
    source_kind: input.source_kind,
    source_id: input.source_id,
    object_slug: input.object_slug,
    record_id: input.record_id ?? null,
    chunk_index: chunkIndex,
    content_sha256: sha256Hex(chunk),
    content_preview: chunk.slice(0, 1000),
    embedding_model: embedded.model,
    embedding: embedded.vectors[chunkIndex]!,
    metadata: input.metadata ?? {},
  }));

  return v24Repo.upsertSemanticEmbeddings(ctx, rows);
}

export async function indexOrgSemanticCorpus(
  pool: Pool,
  ctx: ActorContext,
  opts: IndexOrgSemanticCorpusOptions = {},
): Promise<IndexOrgSemanticCorpusResult> {
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 150), 500));
  const allowedKinds =
    opts.sourceKinds && opts.sourceKinds.length > 0 ? new Set(opts.sourceKinds) : null;
  const wants = (...kinds: string[]) => !allowedKinds || kinds.some((k) => allowedKinds.has(k));

  const docs: CorpusDocument[] = [];

  if (wants('company')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, name, domain_norm, industry, lifecycle_stage, arr_cents, currency, custom_fields
       FROM public.crm_companies
       WHERE org_id = $1 AND archived_at IS NULL
       ORDER BY updated_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const id = String(r.id);
      const text = joinParts([
        `Company: ${String(r.name ?? '')}`,
        r.domain_norm ? `Domain: ${String(r.domain_norm)}` : null,
        r.industry ? `Industry: ${String(r.industry)}` : null,
        r.lifecycle_stage ? `Lifecycle: ${String(r.lifecycle_stage)}` : null,
        r.arr_cents != null ? `ARR cents: ${String(r.arr_cents)} ${String(r.currency ?? 'USD')}` : null,
        formatCustomFields(r.custom_fields),
      ]);
      if (text) {
        docs.push({
          source_kind: 'company',
          source_id: id,
          object_slug: 'company',
          record_id: id,
          text,
          metadata: { title: String(r.name ?? ''), domain: r.domain_norm ?? null },
        });
      }
    }
  }

  if (wants('person')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, first_name, last_name, primary_email_norm, title, company_id, custom_fields
       FROM public.crm_people
       WHERE org_id = $1 AND archived_at IS NULL
       ORDER BY updated_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const id = String(r.id);
      const fullName = `${String(r.first_name ?? '')} ${String(r.last_name ?? '')}`.trim();
      const text = joinParts([
        `Person: ${fullName || String(r.primary_email_norm ?? id)}`,
        r.title ? `Title: ${String(r.title)}` : null,
        r.primary_email_norm ? `Email: ${String(r.primary_email_norm)}` : null,
        formatCustomFields(r.custom_fields),
      ]);
      if (text) {
        docs.push({
          source_kind: 'person',
          source_id: id,
          object_slug: 'person',
          record_id: id,
          text,
          metadata: { title: fullName || String(r.primary_email_norm ?? ''), company_id: r.company_id ?? null },
        });
      }
    }
  }

  if (wants('deal')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date, loss_reason_code, custom_fields
       FROM public.crm_deals
       WHERE org_id = $1 AND archived_at IS NULL
       ORDER BY updated_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const id = String(r.id);
      const text = joinParts([
        `Deal: ${String(r.title ?? '')}`,
        `Pipeline: ${String(r.pipeline_slug ?? 'sales')} | Stage: ${String(r.stage_slug ?? '')} | Status: ${String(r.status ?? 'open')}`,
        r.amount_cents != null ? `Amount cents: ${String(r.amount_cents)} ${String(r.currency ?? 'USD')}` : null,
        r.close_date ? `Close date: ${String(r.close_date)}` : null,
        r.loss_reason_code ? `Loss reason: ${String(r.loss_reason_code)}` : null,
        formatCustomFields(r.custom_fields),
      ]);
      if (text) {
        docs.push({
          source_kind: 'deal',
          source_id: id,
          object_slug: 'deal',
          record_id: id,
          text,
          metadata: { title: String(r.title ?? ''), stage_slug: String(r.stage_slug ?? '') },
        });
      }
    }
  }

  if (wants('activity', 'email', 'note', 'transcript')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, object_slug, record_id, kind, summary, body_text, occurred_at
       FROM public.crm_activities
       WHERE org_id = $1 AND COALESCE(visibility_level, 'workspace') <> 'private'
       ORDER BY occurred_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const rawKind = String(r.kind ?? 'activity');
      const mappedKind = rawKind === 'email' ? 'email' : rawKind === 'note' ? 'note' : 'activity';
      const effectiveKind =
        !allowedKinds || allowedKinds.has(mappedKind)
          ? mappedKind
          : allowedKinds.has('activity')
            ? 'activity'
            : null;
      if (!effectiveKind) continue;

      const text = joinParts([
        `Activity (${rawKind}): ${String(r.summary ?? '')}`,
        r.body_text ? String(r.body_text) : null,
      ]);
      if (text) {
        docs.push({
          source_kind: effectiveKind,
          source_id: String(r.id),
          object_slug: String(r.object_slug ?? 'deal'),
          record_id: r.record_id ? String(r.record_id) : null,
          text,
          metadata: { title: String(r.summary ?? ''), kind: rawKind, occurred_at: r.occurred_at ?? null },
        });
      }
    }
  }

  if (wants('memory')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, object_slug, record_id, category, summary, details_json
       FROM public.crm_account_memories
       WHERE org_id = $1
       ORDER BY updated_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const text = joinParts([
        `Account memory (${String(r.category ?? 'context')}): ${String(r.summary ?? '')}`,
        formatCustomFields(r.details_json),
      ]);
      if (text) {
        docs.push({
          source_kind: 'memory',
          source_id: String(r.id),
          object_slug: String(r.object_slug ?? 'company'),
          record_id: r.record_id ? String(r.record_id) : null,
          text,
          metadata: { title: String(r.summary ?? ''), category: String(r.category ?? '') },
        });
      }
    }
  }

  if (wants('deal_room_comment')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, deal_id, author_side, author_name, body_text, created_at
       FROM public.crm_deal_room_comments
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const text = joinParts([
        `Deal room comment (${String(r.author_side ?? 'buyer')} - ${String(r.author_name ?? '')}):`,
        String(r.body_text ?? ''),
      ]);
      if (text) {
        docs.push({
          source_kind: 'deal_room_comment',
          source_id: String(r.id),
          object_slug: 'deal',
          record_id: r.deal_id ? String(r.deal_id) : null,
          text,
          metadata: { title: `Comment by ${String(r.author_name ?? 'participant')}`, author_side: r.author_side },
        });
      }
    }
  }

  if (wants('workspace_file')) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, root, scope, path, title, tldr, content_markdown
       FROM public.crm_workspace_files
       WHERE org_id = $1 AND scope IN ('workspace', 'system')
       ORDER BY updated_at DESC
       LIMIT $2`,
      [ctx.orgId, limit],
    );
    for (const r of res.rows) {
      const id = String(r.id);
      const text = joinParts([
        `Workspace file (${String(r.root ?? 'knowledge')}): ${String(r.title ?? r.path ?? '')}`,
        r.tldr ? `Summary: ${String(r.tldr)}` : null,
        String(r.content_markdown ?? ''),
      ]);
      if (text) {
        docs.push({
          source_kind: 'workspace_file',
          source_id: id,
          object_slug: 'workspace_file',
          record_id: id,
          text,
          metadata: { title: String(r.title ?? ''), path: String(r.path ?? ''), root: String(r.root ?? '') },
        });
      }
    }
  }

  const chunkItems: Array<{
    doc: CorpusDocument;
    chunkIndex: number;
    chunkText: string;
  }> = [];

  for (const doc of docs) {
    const pieces = chunkTextForEmbedding(doc.text);
    for (let i = 0; i < pieces.length; i += 1) {
      chunkItems.push({ doc, chunkIndex: i, chunkText: pieces[i]! });
    }
  }

  if (chunkItems.length === 0) {
    return {
      indexed_chunks: 0,
      model: FALLBACK_MODEL,
      dimensions: EMBEDDING_FALLBACK_DIM,
      used_api: false,
    };
  }

  const embedded = await embedTexts(
    chunkItems.map((item) => item.chunkText),
    { fetchImpl: opts.fetchImpl, env: opts.env },
  );

  const v24Repo = new CrmV24Repository(pool);
  const indexedChunks = await v24Repo.upsertSemanticEmbeddings(
    ctx,
    chunkItems.map((item, idx) => ({
      source_kind: item.doc.source_kind,
      source_id: item.doc.source_id,
      object_slug: item.doc.object_slug,
      record_id: item.doc.record_id,
      chunk_index: item.chunkIndex,
      content_sha256: sha256Hex(item.chunkText),
      content_preview: item.chunkText.slice(0, 1000),
      embedding_model: embedded.model,
      embedding: embedded.vectors[idx]!,
      metadata: item.doc.metadata,
    })),
  );

  return {
    indexed_chunks: indexedChunks,
    model: embedded.model,
    dimensions: embedded.dimensions,
    used_api: embedded.usedApi,
  };
}
