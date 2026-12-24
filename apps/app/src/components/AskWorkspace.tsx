'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Link from 'next/link';
import type {
  AskArtifactChart,
  AskArtifactTable,
  AskSchemaProposal,
  AskToolTrace,
} from '@archwayai/crm-contracts';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Layers,
  ListPlus,
  MessageSquare,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Wrench,
} from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  AskArtifactChartCard,
  AskArtifactTableCard,
  AskSchemaProposalCard,
  sanitizeSafeRelativePath,
  type SchemaProposalAppliedResult,
} from './AskRichArtifacts';
import {
  AgentAnswer,
  CitationChips,
  aiEngineLabel,
  asObject,
  asText,
  askActionRiskTone,
  crmRequest,
  errorMessage,
  parseAiMeta,
  parseCitations,
  type AgentAiMeta,
  type AgentCitation,
  type JsonObject,
} from './RevenueAgentDrawer';

export interface AskBootstrapInput {
  threads?: unknown[];
  active_thread?: unknown | null;
  backfill_jobs?: unknown[];
  embedding_stats?: unknown;
}

export interface AskWorkspaceProps {
  initialBootstrap?: AskBootstrapInput | null;
}

type AskArtifact = AskArtifactTable | AskArtifactChart;

interface AskThreadSummary {
  id: string;
  title: string;
  turn_count: number;
  last_message_at: string;
  created_at: string;
}

interface AskProposedActionItem {
  id: string;
  kind: string;
  title: string;
  rationale: string;
  risk: string;
  requires_approval: boolean;
  object_slug: string | null;
  record_id: string | null;
  payload: JsonObject;
  receipt: string | null;
}

interface AskPipelineProposalItem {
  action: 'create_pipeline' | 'add_stage' | 'update_stage' | 'reorder_stages';
  pipeline_slug: string;
  pipeline_name?: string;
  description?: string;
  currency?: string;
  is_default?: boolean;
  stages?: Array<{
    slug: string;
    name: string;
    position?: number;
    probability_bps?: number;
    stage_category?: 'open' | 'won' | 'lost';
    rotting_days?: number | null;
  }>;
  stage?: {
    slug: string;
    name: string;
    position?: number;
    probability_bps?: number;
    stage_category?: 'open' | 'won' | 'lost';
    rotting_days?: number | null;
  };
  rationale?: string;
}

interface AskTurnModel {
  id: string;
  thread_id: string | null;
  turn_index: number;
  question: string;
  answer_markdown: string;
  citations: AgentCitation[];
  proposed_actions: AskProposedActionItem[];
  tool_calls: AskToolTrace[];
  artifacts: AskArtifact[];
  schema_proposals: AskSchemaProposal[];
  pipeline_proposals: AskPipelineProposalItem[];
  ai_meta: AgentAiMeta;
  ai_model: string | null;
  created_at: string | null;
}

interface BackfillProposalItem {
  record_id: string;
  record_title: string;
  proposed_value: unknown;
  confidence: number;
  evidence: string;
  applied: boolean;
}

interface BackfillJobModel {
  id: string;
  object_slug: string;
  field_slug: string;
  prompt: string;
  mode: 'propose' | 'apply';
  status: 'queued' | 'running' | 'completed' | 'failed';
  total_records: number;
  processed_records: number;
  proposed_count: number;
  applied_count: number;
  proposals: BackfillProposalItem[];
  error_message: string | null;
  created_at: string;
}

interface EmbeddingStatsModel {
  total_chunks: number;
  by_kind: Record<string, number>;
  models: string[];
  last_indexed_at: string | null;
}

type ActionRunMode = 'execute' | 'queue_autopilot';
type ActionRunState =
  | { phase: 'busy'; mode: ActionRunMode }
  | { phase: 'done'; receipt: string }
  | { phase: 'failed'; message: string };

const QUICK_PROMPTS: readonly string[] = [
  'Pipeline breakdown by stage',
  'Top account relationships & warm intros',
  'Add Competitor field to deals and backfill from transcripts',
  'Find deals mentioning SOC 2 or security review',
];

const FIELD_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;

const BACKFILL_OBJECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'deal', label: 'Deal' },
  { value: 'company', label: 'Company' },
  { value: 'person', label: 'Person' },
];

const BACKFILL_MODE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'propose', label: 'Propose (review first)', hint: 'Writes zero records until approved' },
  { value: 'apply', label: 'Apply (auto-write ≥70%)', hint: 'Writes high-confidence extractions immediately' },
];

function parseThreadSummary(raw: unknown): AskThreadSummary | null {
  const r = asObject(raw);
  const id = asText(r.id);
  if (!id) return null;
  return {
    id,
    title: asText(r.title) || 'Untitled thread',
    turn_count: typeof r.turn_count === 'number' ? r.turn_count : Number(r.turn_count ?? 0),
    last_message_at: asText(r.last_message_at, r.updated_at, r.created_at) || new Date().toISOString(),
    created_at: asText(r.created_at) || new Date().toISOString(),
  };
}

function parseToolTrace(raw: unknown, idx: number): AskToolTrace | null {
  const r = asObject(raw);
  const tool = asText(r.tool);
  if (!tool) return null;
  return {
    id: asText(r.id) || `tool_${idx}_${tool}`,
    tool,
    args_summary: asText(r.args_summary),
    result_summary: asText(r.result_summary),
    duration_ms: typeof r.duration_ms === 'number' ? Math.max(0, Math.round(r.duration_ms)) : 0,
  };
}

function parseArtifact(raw: unknown): AskArtifact | null {
  const r = asObject(raw);
  const kind = asText(r.kind);
  const id = asText(r.id);
  const title = asText(r.title);
  if (!id || !title) return null;
  if (kind === 'table' && Array.isArray(r.columns) && Array.isArray(r.rows)) {
    const columns = r.columns
      .map(asObject)
      .flatMap((c) => {
        const key = asText(c.key);
        const label = asText(c.label) || key;
        if (!key) return [];
        const fmt = asText(c.format);
        const validFmt =
          fmt === 'currency_cents' || fmt === 'number' || fmt === 'date' || fmt === 'badge' || fmt === 'link'
            ? fmt
            : 'text';
        return [{ key, label, format: validFmt as AskArtifactTable['columns'][number]['format'] }];
      });
    if (columns.length === 0) return null;
    const rows = r.rows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && !Array.isArray(row)));
    return {
      id,
      kind: 'table',
      title,
      ...(asText(r.object_slug) ? { object_slug: asText(r.object_slug) } : {}),
      columns,
      rows,
    };
  }
  if (kind === 'chart' && Array.isArray(r.series)) {
    const ct = asText(r.chart_type);
    const chartType: AskArtifactChart['chart_type'] =
      ct === 'line' || ct === 'area' || ct === 'funnel' || ct === 'stacked_bar' ? ct : 'bar';
    const rawUnit = asText(r.unit);
    const unit: AskArtifactChart['unit'] =
      rawUnit === 'currency_cents' || rawUnit === 'percent' ? rawUnit : 'count';
    const series = r.series.map(asObject).flatMap((s) => {
      const label = asText(s.label);
      const value = typeof s.value === 'number' && Number.isFinite(s.value) ? s.value : Number(s.value);
      if (!label || !Number.isFinite(value)) return [];
      const secondary =
        typeof s.secondary_value === 'number' && Number.isFinite(s.secondary_value)
          ? s.secondary_value
          : undefined;
      const href = asText(s.href) || undefined;
      return [{ label, value, ...(secondary !== undefined ? { secondary_value: secondary } : {}), ...(href ? { href } : {}) }];
    });
    return {
      id,
      kind: 'chart',
      chart_type: chartType,
      title,
      ...(asText(r.subtitle) ? { subtitle: asText(r.subtitle) } : {}),
      unit,
      series,
    };
  }
  return null;
}

function parseSchemaProposal(raw: unknown): AskSchemaProposal | null {
  const r = asObject(raw);
  const id = asText(r.id);
  const objectSlug = asText(r.object_slug);
  const fieldSlug = asText(r.field_slug);
  const label = asText(r.label);
  const rationale = asText(r.rationale);
  if (!id || !objectSlug || !fieldSlug || !label || !rationale) return null;
  const ft = asText(r.field_type);
  const allowedTypes: readonly AskSchemaProposal['field_type'][] = [
    'text',
    'select',
    'number',
    'money',
    'date',
    'boolean',
    'url',
    'email',
    'ai_magic',
  ];
  const fieldType = allowedTypes.includes(ft as AskSchemaProposal['field_type'])
    ? (ft as AskSchemaProposal['field_type'])
    : 'text';
  const options = Array.isArray(r.options)
    ? r.options.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : undefined;
  const backfillPrompt = asText(r.backfill_prompt) || undefined;
  return {
    id,
    object_slug: objectSlug,
    field_slug: fieldSlug,
    label,
    field_type: fieldType,
    ...(options && options.length > 0 ? { options } : {}),
    ...(backfillPrompt ? { backfill_prompt: backfillPrompt } : {}),
    rationale,
  };
}

function formatActionReceipt(status: string, mode: ActionRunMode, summary: string): string {
  const queued = mode === 'queue_autopilot' || /queued|pending/.test(status);
  return `${queued ? 'Queued in Autopilot' : 'Executed'} · ${summary}`;
}

function parseProposedAction(raw: unknown, executedRows: JsonObject[]): AskProposedActionItem | null {
  const a = asObject(raw);
  const id = asText(a.id, a.action_id);
  if (!id) return null;
  const title = asText(a.title) || 'Proposed action';
  const run = executedRows.find((e) => asText(e.action_id, e.id) === id && !/fail|error/.test(asText(e.status)));
  const runMode: ActionRunMode = run?.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
  return {
    id,
    kind: asText(a.kind) || 'create_task',
    title,
    rationale: asText(a.rationale),
    risk: asText(a.risk, a.risk_level) || 'standard',
    requires_approval: a.requires_approval === true,
    object_slug: asText(a.object_slug) || null,
    record_id: asText(a.record_id) || null,
    payload: asObject(a.payload),
    receipt: run ? formatActionReceipt(asText(run.status), runMode, asText(run.summary) || title) : null,
  };
}

function parseTurn(raw: unknown): AskTurnModel | null {
  const r = asObject(raw);
  const id = asText(r.id, r.session_id);
  const question = asText(r.question);
  if (!id && !question) return null;
  const rawExecuted = r.executed_actions ?? r.executed_actions_json;
  const executedRows = (Array.isArray(rawExecuted) ? rawExecuted : []).map(asObject);
  const rawActions = r.proposed_actions ?? r.proposed_actions_json;
  const rawTools = r.tool_calls ?? r.tool_calls_json;
  const rawArtifacts = r.artifacts ?? r.artifacts_json;
  const rawSchema = r.schema_proposals ?? r.schema_proposals_json;
  const rawPipelines = r.pipeline_proposals;
  const storedProvider = asText(r.ai_provider);
  const storedMeta = {
    usedLlm: storedProvider !== '' && storedProvider !== 'deterministic',
    provider: storedProvider,
    latencyMs: r.latency_ms,
  };
  return {
    id: id || `turn_${Date.now()}`,
    thread_id: asText(r.thread_id) || null,
    turn_index: typeof r.turn_index === 'number' ? r.turn_index : Number(r.turn_index ?? 0),
    question,
    answer_markdown: asText(r.answer_markdown),
    citations: parseCitations(r.citations ?? r.citations_json),
    proposed_actions: (Array.isArray(rawActions) ? rawActions : [])
      .map((a) => parseProposedAction(a, executedRows))
      .filter((a): a is AskProposedActionItem => a !== null),
    tool_calls: (Array.isArray(rawTools) ? rawTools : [])
      .map((t, idx) => parseToolTrace(t, idx))
      .filter((t): t is AskToolTrace => t !== null),
    artifacts: (Array.isArray(rawArtifacts) ? rawArtifacts : [])
      .map(parseArtifact)
      .filter((a): a is AskArtifact => a !== null),
    schema_proposals: (Array.isArray(rawSchema) ? rawSchema : [])
      .map(parseSchemaProposal)
      .filter((p): p is AskSchemaProposal => p !== null),
    pipeline_proposals: (Array.isArray(rawPipelines) ? rawPipelines : []).filter(
      (p): p is AskPipelineProposalItem =>
        Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).pipeline_slug === 'string'),
    ),
    ai_meta: parseAiMeta(r.ai_meta ?? storedMeta),
    ai_model: asText(r.ai_model, asObject(r.ai_meta).model) || null,
    created_at: asText(r.created_at) || null,
  };
}

function parseBackfillJob(raw: unknown): BackfillJobModel | null {
  const r = asObject(raw);
  const id = asText(r.id);
  if (!id) return null;
  const rawProposals = Array.isArray(r.proposals)
    ? r.proposals
    : Array.isArray(r.proposals_json)
      ? r.proposals_json
      : [];
  const proposals: BackfillProposalItem[] = rawProposals.map(asObject).flatMap((p) => {
    const recordId = asText(p.record_id);
    if (!recordId) return [];
    const conf = typeof p.confidence === 'number' ? p.confidence : Number(p.confidence ?? 0);
    return [
      {
        record_id: recordId,
        record_title: asText(p.record_title) || recordId.slice(0, 8),
        proposed_value: p.proposed_value ?? null,
        confidence: Number.isFinite(conf) ? conf : 0,
        evidence: asText(p.evidence),
        applied: p.applied === true,
      },
    ];
  });
  const rawStatus = asText(r.status);
  const status: BackfillJobModel['status'] =
    rawStatus === 'running' || rawStatus === 'completed' || rawStatus === 'failed' ? rawStatus : 'queued';
  return {
    id,
    object_slug: asText(r.object_slug) || 'deal',
    field_slug: asText(r.field_slug) || 'field',
    prompt: asText(r.prompt),
    mode: r.mode === 'apply' ? 'apply' : 'propose',
    status,
    total_records: Number(r.total_records ?? 0),
    processed_records: Number(r.processed_records ?? 0),
    proposed_count: Number(r.proposed_count ?? 0),
    applied_count: Number(r.applied_count ?? 0),
    proposals,
    error_message: asText(r.error_message) || null,
    created_at: asText(r.created_at) || new Date().toISOString(),
  };
}

function parseEmbeddingStats(raw: unknown): EmbeddingStatsModel {
  const r = asObject(raw);
  const byKindRaw = asObject(r.by_kind);
  const byKind: Record<string, number> = {};
  for (const [k, v] of Object.entries(byKindRaw)) {
    const n = Number(v);
    if (Number.isFinite(n)) byKind[k] = n;
  }
  const models = Array.isArray(r.models)
    ? r.models.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
    : [];
  return {
    total_chunks: Number(r.total_chunks ?? 0) || 0,
    by_kind: byKind,
    models,
    last_indexed_at: asText(r.last_indexed_at) || null,
  };
}

function parseBootstrap(raw: AskBootstrapInput | null | undefined) {
  const obj = asObject(raw);
  const threads = (Array.isArray(obj.threads) ? obj.threads : [])
    .map(parseThreadSummary)
    .filter((t): t is AskThreadSummary => t !== null);
  const activeObj = asObject(obj.active_thread);
  const activeThread = parseThreadSummary(activeObj.thread);
  const activeTurns = (Array.isArray(activeObj.turns) ? activeObj.turns : [])
    .map(parseTurn)
    .filter((t): t is AskTurnModel => t !== null);
  const backfillJobs = (Array.isArray(obj.backfill_jobs) ? obj.backfill_jobs : [])
    .map(parseBackfillJob)
    .filter((j): j is BackfillJobModel => j !== null);
  const embeddingStats = parseEmbeddingStats(obj.embedding_stats);
  return {
    threads,
    activeThreadId: activeThread?.id ?? null,
    turns: activeTurns,
    backfillJobs,
    embeddingStats,
  };
}

function parseSseFrames(buffer: string): { frames: Array<{ event: string; data: string }>; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const remainder = parts.pop() ?? '';
  const frames: Array<{ event: string; data: string }> = [];
  for (const rawBlock of parts) {
    if (!rawBlock.trim()) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of rawBlock.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event: eventName, data: dataLines.join('\n') });
    }
  }
  return { frames, remainder };
}

function formatProposedValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return new Intl.NumberFormat('en-US').format(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function AskWorkspace({ initialBootstrap }: AskWorkspaceProps) {
  const initialParsed = useRef(parseBootstrap(initialBootstrap));

  const [activeTab, setActiveTab] = useState<'ask' | 'backfill'>('ask');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [threads, setThreads] = useState<AskThreadSummary[]>(() => initialParsed.current.threads);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() => initialParsed.current.activeThreadId);
  const [turns, setTurns] = useState<AskTurnModel[]>(() => initialParsed.current.turns);
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);

  const [composer, setComposer] = useState('');
  const [streamingTurn, setStreamingTurn] = useState<AskTurnModel | null>(null);
  const [streamStatus, setStreamStatus] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);

  const [actionStates, setActionStates] = useState<Record<string, ActionRunState>>({});
  const runningActions = useRef(new Set<string>());
  const abortRef = useRef<AbortController | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);

  const [embeddingStats, setEmbeddingStats] = useState<EmbeddingStatsModel>(() => initialParsed.current.embeddingStats);
  const [reindexing, setReindexing] = useState(false);
  const [reindexNotice, setReindexNotice] = useState<string | null>(null);

  const [backfillJobs, setBackfillJobs] = useState<BackfillJobModel[]>(() => initialParsed.current.backfillJobs);
  const [bfObjectSlug, setBfObjectSlug] = useState('deal');
  const [bfFieldSlug, setBfFieldSlug] = useState('competitor');
  const [bfPrompt, setBfPrompt] = useState('');
  const [bfMode, setBfMode] = useState<'propose' | 'apply'>('propose');
  const [bfMaxRecords, setBfMaxRecords] = useState(50);
  const [bfSubmitting, setBfSubmitting] = useState(false);
  const [bfRefreshing, setBfRefreshing] = useState(false);
  const [bfApplyingJobId, setBfApplyingJobId] = useState<string | null>(null);
  const [bfNotice, setBfNotice] = useState<string | null>(null);
  const [bfError, setBfError] = useState<string | null>(null);

  // Zero client mount requests when initialBootstrap is provided.
  useEffect(() => {
    if (initialBootstrap != null) return;
    let cancelled = false;
    void crmRequest('ask/bootstrap')
      .then((json) => {
        if (cancelled) return;
        const parsed = parseBootstrap(json as AskBootstrapInput);
        setThreads(parsed.threads);
        setActiveThreadId(parsed.activeThreadId);
        setTurns(parsed.turns);
        setBackfillJobs(parsed.backfillJobs);
        setEmbeddingStats(parsed.embeddingStats);
      })
      .catch(() => {
        // Leave clean empty workspace if bootstrap endpoint is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [initialBootstrap]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const upsertThread = useCallback((thread: AskThreadSummary) => {
    setThreads((prev) => {
      const rest = prev.filter((t) => t.id !== thread.id);
      return [thread, ...rest];
    });
  }, []);

  const startNewThread = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingTurn(null);
    setStreamStatus(null);
    setAskError(null);
    setActiveThreadId(null);
    setTurns([]);
    setActiveTab('ask');
    setMobileSidebarOpen(false);
    composerRef.current?.focus();
  };

  const selectThread = async (threadId: string) => {
    if (threadId === activeThreadId && !streamingTurn) {
      setActiveTab('ask');
      setMobileSidebarOpen(false);
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingTurn(null);
    setStreamStatus(null);
    setAskError(null);
    setLoadingThreadId(threadId);
    setActiveTab('ask');
    setMobileSidebarOpen(false);
    try {
      const json = await crmRequest(`agent/ask/threads/${encodeURIComponent(threadId)}`);
      const loadedThread = parseThreadSummary(json.thread);
      const loadedTurns = (Array.isArray(json.turns) ? json.turns : [])
        .map(parseTurn)
        .filter((t): t is AskTurnModel => t !== null);
      if (loadedThread) {
        setActiveThreadId(loadedThread.id);
        upsertThread(loadedThread);
      } else {
        setActiveThreadId(threadId);
      }
      setTurns(loadedTurns);
    } catch (err) {
      setAskError(errorMessage(err));
    } finally {
      setLoadingThreadId(null);
    }
  };

  const deleteThread = async (threadId: string) => {
    setDeletingThreadId(threadId);
    try {
      await crmRequest(`agent/ask/threads/${encodeURIComponent(threadId)}`, 'DELETE');
      setThreads((prev) => prev.filter((t) => t.id !== threadId));
      if (activeThreadId === threadId) {
        setActiveThreadId(null);
        setTurns([]);
      }
    } catch (err) {
      setAskError(errorMessage(err));
    } finally {
      setDeletingThreadId(null);
    }
  };

  const handleReindexCorpus = async () => {
    setReindexing(true);
    setReindexNotice(null);
    try {
      const json = await crmRequest('search/embeddings/reindex', 'POST', { limit: 150 });
      const indexedChunks = Number(json.indexed_chunks ?? 0);
      const model = asText(json.model) || 'local-hash-v1';
      setReindexNotice(`Indexed ${indexedChunks} chunks · ${model}`);
      const statsRes = await crmRequest('search/embeddings/stats').catch(() => null);
      if (statsRes?.stats) {
        setEmbeddingStats(parseEmbeddingStats(statsRes.stats));
      } else {
        setEmbeddingStats((prev) => ({
          ...prev,
          total_chunks: Math.max(prev.total_chunks, indexedChunks),
          models: prev.models.includes(model) ? prev.models : [model, ...prev.models],
          last_indexed_at: new Date().toISOString(),
        }));
      }
    } catch (err) {
      setReindexNotice(errorMessage(err));
    } finally {
      setReindexing(false);
    }
  };

  const submitQuestion = async (rawText: string) => {
    const question = rawText.trim();
    if (!question || streamingTurn) return;

    setActiveTab('ask');
    setMobileSidebarOpen(false);
    setAskError(null);
    setComposer('');

    const controller = new AbortController();
    abortRef.current = controller;

    const draftTurn: AskTurnModel = {
      id: `streaming_${Date.now()}`,
      thread_id: activeThreadId,
      turn_index: turns.length,
      question,
      answer_markdown: '',
      citations: [],
      proposed_actions: [],
      tool_calls: [],
      artifacts: [],
      schema_proposals: [],
      pipeline_proposals: [],
      ai_meta: { usedLlm: false, provider: null, latencyMs: null },
      ai_model: null,
      created_at: new Date().toISOString(),
    };

    let currentTurn: AskTurnModel = draftTurn;
    let receivedDone = false;
    setStreamingTurn(draftTurn);
    setStreamStatus('Connecting to Ask & Act stream…');

    const applyTurnUpdate = (updater: (t: AskTurnModel) => AskTurnModel) => {
      currentTurn = updater(currentTurn);
      setStreamingTurn(currentTurn);
    };

    const runJsonFallback = async () => {
      setStreamStatus('Falling back to JSON Ask endpoint…');
      const json = await crmRequest('agent/ask/v2', 'POST', {
        question,
        ...(activeThreadId ? { thread_id: activeThreadId } : {}),
        route_context: '/ask',
        enable_tools: true,
        stream: false,
      });
      const returnedThread = parseThreadSummary(json.thread);
      if (returnedThread) {
        setActiveThreadId(returnedThread.id);
        upsertThread(returnedThread);
      }
      const turnSource = json.turn && typeof json.turn === 'object' ? { ...json, ...asObject(json.turn) } : json;
      const finalTurn = parseTurn({
        ...turnSource,
        id: asText(json.session_id, asObject(json.turn).id) || currentTurn.id,
        question,
      });
      if (finalTurn) {
        setTurns((prev) => [...prev, finalTurn]);
      }
    };

    try {
      const res = await fetch('/api/crm/agent/ask/stream', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify({
          question,
          ...(activeThreadId ? { thread_id: activeThreadId } : {}),
          route_context: '/ask',
          enable_tools: true,
          stream: true,
        }),
        signal: controller.signal,
      });

      const contentType = res.headers.get('content-type') ?? '';
      if (!res.ok || !res.body || !contentType.includes('text/event-stream')) {
        await runJsonFallback();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      const processFrame = (frame: { event: string; data: string }) => {
        let parsed: JsonObject;
        try {
          parsed = asObject(JSON.parse(frame.data));
        } catch {
          return;
        }
        const evType = asText(parsed.type) || frame.event;

        if (frame.event === 'thread' || parsed.thread) {
          const threadSummary = parseThreadSummary(parsed.thread);
          const sessionId = asText(parsed.session_id);
          if (threadSummary) {
            setActiveThreadId(threadSummary.id);
            upsertThread(threadSummary);
          }
          if (sessionId || threadSummary) {
            applyTurnUpdate((prev) => ({
              ...prev,
              id: sessionId || prev.id,
              thread_id: threadSummary?.id ?? prev.thread_id,
              turn_index: typeof parsed.turn_index === 'number' ? parsed.turn_index : prev.turn_index,
            }));
          }
          return;
        }

        if (evType === 'status') {
          setStreamStatus(asText(parsed.message) || 'Working…');
          return;
        }

        if (evType === 'tool_call') {
          const trace = parseToolTrace(parsed.trace, currentTurn.tool_calls.length);
          if (trace) {
            applyTurnUpdate((prev) =>
              prev.tool_calls.some((t) => t.id === trace.id)
                ? prev
                : { ...prev, tool_calls: [...prev.tool_calls, trace] },
            );
          }
          return;
        }

        if (evType === 'delta') {
          const delta = typeof parsed.text === 'string' ? parsed.text : '';
          if (delta) {
            applyTurnUpdate((prev) => ({ ...prev, answer_markdown: prev.answer_markdown + delta }));
          }
          return;
        }

        if (evType === 'artifact') {
          const artifact = parseArtifact(parsed.artifact);
          if (artifact) {
            applyTurnUpdate((prev) =>
              prev.artifacts.some((a) => a.id === artifact.id)
                ? prev
                : { ...prev, artifacts: [...prev.artifacts, artifact] },
            );
          }
          return;
        }

        if (evType === 'schema_proposal') {
          const proposal = parseSchemaProposal(parsed.proposal);
          if (proposal) {
            applyTurnUpdate((prev) =>
              prev.schema_proposals.some((p) => p.id === proposal.id)
                ? prev
                : { ...prev, schema_proposals: [...prev.schema_proposals, proposal] },
            );
          }
          return;
        }

        if (evType === 'pipeline_proposal') {
          const prop = parsed.proposal as AskPipelineProposalItem | undefined;
          if (prop && typeof prop.pipeline_slug === 'string') {
            applyTurnUpdate((prev) =>
              prev.pipeline_proposals.some((p) => p.action === prop.action && p.pipeline_slug === prop.pipeline_slug)
                ? prev
                : { ...prev, pipeline_proposals: [...prev.pipeline_proposals, prop] },
            );
          }
          return;
        }

        if (evType === 'proposal') {
          const action = parseProposedAction(parsed.action, []);
          if (action) {
            applyTurnUpdate((prev) =>
              prev.proposed_actions.some((a) => a.id === action.id)
                ? prev
                : { ...prev, proposed_actions: [...prev.proposed_actions, action] },
            );
          }
          return;
        }

        if (evType === 'done') {
          receivedDone = true;
          const resultObj = asObject(parsed.result);
          const merged = parseTurn({
            ...resultObj,
            id: currentTurn.id,
            thread_id: currentTurn.thread_id,
            turn_index: currentTurn.turn_index,
            question,
            answer_markdown: asText(resultObj.answer_markdown) || currentTurn.answer_markdown,
            tool_calls: Array.isArray(resultObj.tool_calls) ? resultObj.tool_calls : currentTurn.tool_calls,
            artifacts: Array.isArray(resultObj.artifacts) ? resultObj.artifacts : currentTurn.artifacts,
            schema_proposals: Array.isArray(resultObj.schema_proposals)
              ? resultObj.schema_proposals
              : currentTurn.schema_proposals,
            pipeline_proposals: Array.isArray(resultObj.pipeline_proposals)
              ? resultObj.pipeline_proposals
              : currentTurn.pipeline_proposals,
            proposed_actions: Array.isArray(resultObj.proposed_actions)
              ? resultObj.proposed_actions
              : currentTurn.proposed_actions,
            created_at: currentTurn.created_at,
          });
          if (merged) {
            currentTurn = merged;
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { frames, remainder } = parseSseFrames(buffer);
        buffer = remainder;
        for (const frame of frames) {
          processFrame(frame);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const { frames } = parseSseFrames(`${buffer}\n\n`);
        for (const frame of frames) {
          processFrame(frame);
        }
      }

      if (receivedDone || currentTurn.answer_markdown.trim() !== '') {
        setTurns((prev) => [...prev, currentTurn]);
      } else {
        await runJsonFallback();
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (currentTurn.answer_markdown.trim() !== '') {
          setTurns((prev) => [...prev, currentTurn]);
        }
      } else {
        try {
          await runJsonFallback();
        } catch (fallbackErr) {
          setComposer(question);
          setAskError(errorMessage(fallbackErr));
        }
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setStreamingTurn(null);
      setStreamStatus(null);
      setTimeout(() => {
        streamEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 40);
    }
  };

  const handleComposerSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitQuestion(composer);
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitQuestion(composer);
    }
  };

  const handleSchemaApplied = useCallback((result: SchemaProposalAppliedResult) => {
    if (!result.backfill_job) return;
    const parsedJob = parseBackfillJob(result.backfill_job);
    if (!parsedJob) return;
    setBackfillJobs((prev) => [parsedJob, ...prev.filter((j) => j.id !== parsedJob.id)]);
  }, []);

  const executeProposedAction = async (
    turnId: string,
    action: AskProposedActionItem,
    mode: ActionRunMode,
  ) => {
    const key = `${turnId}:${action.id}`;
    if (runningActions.current.has(key)) return;
    runningActions.current.add(key);
    const setState = (state: ActionRunState) => setActionStates((prev) => ({ ...prev, [key]: state }));
    setState({ phase: 'busy', mode });

    try {
      if (mode === 'execute' && action.kind === 'propose_schema_field') {
        const p = action.payload;
        const json = await crmRequest('agent/ask/apply-schema', 'POST', {
          object_slug: asText(p.object_slug, action.object_slug),
          field_slug: asText(p.field_slug),
          label: asText(p.label, p.field_slug),
          field_type: asText(p.field_type) || 'text',
          ...(Array.isArray(p.options) ? { options: p.options } : {}),
          run_backfill: false,
        });
        setState({
          phase: 'done',
          receipt: formatActionReceipt(
            'executed',
            'execute',
            `Applied field ${asText(json.object_slug)}.${asText(json.field_slug)}`,
          ),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'start_field_backfill') {
        const p = action.payload;
        const json = await crmRequest('agents/backfill-field', 'POST', {
          object_slug: asText(p.object_slug, action.object_slug) || 'deal',
          field_slug: asText(p.field_slug),
          prompt: asText(p.prompt) || action.rationale,
          mode: p.mode === 'apply' ? 'apply' : 'propose',
          max_records: typeof p.max_records === 'number' ? p.max_records : 50,
        });
        const job = parseBackfillJob(json.job);
        if (job) {
          setBackfillJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
        }
        setState({
          phase: 'done',
          receipt: formatActionReceipt(
            'executed',
            'execute',
            job
              ? `Backfill job created (${job.proposed_count} proposed / ${job.processed_records} scanned)`
              : action.title,
          ),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'enrich_record' && action.object_slug && action.record_id) {
        const json = await crmRequest(`objects/${encodeURIComponent(action.object_slug)}/enrich-batch`, 'POST', {
          record_ids: [action.record_id],
          apply_fields: action.payload.apply_fields !== false,
        });
        const enrichedCount = Number(json.enriched ?? json.processed ?? 1);
        setState({
          phase: 'done',
          receipt: formatActionReceipt('executed', 'execute', `Enriched ${enrichedCount} ${action.object_slug} record`),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'create_record' && action.object_slug) {
        const draftFields = asObject(action.payload.fields ?? action.payload.record);
        if (Object.keys(draftFields).length > 0) {
          const json = await crmRequest(`objects/${encodeURIComponent(action.object_slug)}/records`, 'POST', draftFields);
          const createdId = asText(asObject(json.record).id);
          setState({
            phase: 'done',
            receipt: formatActionReceipt(
              'executed',
              'execute',
              `Created ${action.object_slug}${createdId ? ` (${createdId.slice(0, 8)})` : ''}`,
            ),
          });
          return;
        }
      }

      if (mode === 'execute' && action.kind === 'update_record' && action.object_slug && action.record_id) {
        const patch = asObject(action.payload.patch ?? action.payload.fields);
        if (Object.keys(patch).length > 0) {
          await crmRequest(
            `objects/${encodeURIComponent(action.object_slug)}/records/${encodeURIComponent(action.record_id)}`,
            'PATCH',
            patch,
          );
          setState({
            phase: 'done',
            receipt: formatActionReceipt('executed', 'execute', `Updated ${action.object_slug} fields`),
          });
          return;
        }
      }

      const effectiveMode: ActionRunMode =
        action.kind === 'create_record' || action.kind === 'update_record' ? 'queue_autopilot' : mode;
      const json = await crmRequest('agent/ask/execute', 'POST', {
        session_id: turnId,
        action_id: action.id,
        mode: effectiveMode,
      });
      const receipt = asObject(json.receipt);
      const summary = asText(json.summary, receipt.summary, json.message) || action.title;
      setState({
        phase: 'done',
        receipt: formatActionReceipt(asText(json.status, receipt.status), effectiveMode, summary),
      });
    } catch (err) {
      setState({ phase: 'failed', message: errorMessage(err) });
    } finally {
      runningActions.current.delete(key);
    }
  };

  const refreshBackfillJobs = async () => {
    setBfRefreshing(true);
    setBfError(null);
    try {
      const json = await crmRequest('agents/backfill-jobs?limit=25');
      const jobs = (Array.isArray(json.jobs) ? json.jobs : [])
        .map(parseBackfillJob)
        .filter((j): j is BackfillJobModel => j !== null);
      setBackfillJobs(jobs);
    } catch (err) {
      setBfError(errorMessage(err));
    } finally {
      setBfRefreshing(false);
    }
  };

  const launchBackfillJob = async (e: FormEvent) => {
    e.preventDefault();
    const cleanField = bfFieldSlug.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    const cleanPrompt = bfPrompt.trim();
    if (!FIELD_SLUG_RE.test(cleanField)) {
      setBfError('Field slug must start with a letter and use lowercase letters, digits, or underscores.');
      return;
    }
    if (cleanPrompt.length < 3) {
      setBfError('Enter an extraction prompt (at least 3 characters).');
      return;
    }

    setBfSubmitting(true);
    setBfError(null);
    setBfNotice(null);
    try {
      const json = await crmRequest('agents/backfill-field', 'POST', {
        object_slug: bfObjectSlug,
        field_slug: cleanField,
        prompt: cleanPrompt,
        mode: bfMode,
        max_records: Math.max(1, Math.min(250, Number(bfMaxRecords) || 50)),
      });
      const job = parseBackfillJob(json.job);
      if (job) {
        setBackfillJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
        setBfNotice(
          `Backfill job completed for ${job.object_slug}.${job.field_slug}: ${job.proposed_count} proposed, ${job.applied_count} applied.`,
        );
      }
      setBfPrompt('');
    } catch (err) {
      setBfError(errorMessage(err));
    } finally {
      setBfSubmitting(false);
    }
  };

  const applyHighConfidenceJob = async (jobId: string, minConfidence = 0.7) => {
    setBfApplyingJobId(jobId);
    setBfError(null);
    setBfNotice(null);
    try {
      const json = await crmRequest(`agents/backfill-jobs/${encodeURIComponent(jobId)}/apply`, 'POST', {
        min_confidence: minConfidence,
      });
      const updated = parseBackfillJob(json.job);
      if (updated) {
        setBackfillJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
        setBfNotice(`Applied high-confidence proposals on ${updated.object_slug}.${updated.field_slug} (${updated.applied_count} total applied).`);
      }
    } catch (err) {
      setBfError(errorMessage(err));
    } finally {
      setBfApplyingJobId(null);
    }
  };

  const visibleTurns = streamingTurn ? [...turns, streamingTurn] : turns;

  return (
    <div className="crm-page" style={{ maxWidth: '84rem', gap: '1rem', minWidth: 0 }}>
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          minWidth: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
          <button
            type="button"
            className="crm-btn crm-btn-sm lg:hidden"
            aria-expanded={mobileSidebarOpen}
            aria-controls="ask-workspace-sidebar"
            onClick={() => setMobileSidebarOpen((v) => !v)}
          >
            <PanelLeft size={14} aria-hidden="true" />
            <span>Threads ({threads.length})</span>
          </button>
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
              Ask &amp; Act
            </h1>
            <span className="crm-dim" style={{ overflowWrap: 'anywhere' }}>
              Multi-turn revenue intelligence, live tool traces, interactive artifacts &amp; governed execution
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <span className="crm-pill crm-num">
            <span
              className="crm-live-dot"
              style={{
                backgroundColor: embeddingStats.total_chunks > 0 ? 'var(--ds-success)' : 'var(--ds-dim)',
              }}
              aria-hidden="true"
            />
            {embeddingStats.total_chunks} indexed chunks
          </span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={startNewThread}>
            <Plus size={13} aria-hidden="true" /> New Thread
          </button>
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)] gap-4 items-start min-w-0 w-full">
        {/* Left Sidebar */}
        <aside
          id="ask-workspace-sidebar"
          aria-label="Ask workspace sidebar"
          className={`${mobileSidebarOpen ? 'grid' : 'hidden'} lg:grid gap-3 min-w-0`}
          style={{ alignContent: 'start' }}
        >
          <button
            type="button"
            className="crm-btn crm-btn-primary"
            style={{ width: '100%' }}
            onClick={startNewThread}
          >
            <Plus size={14} aria-hidden="true" /> New Thread
          </button>

          {/* Threads list */}
          <section className="crm-card" style={{ padding: '0.75rem', gap: '0.5rem' }} aria-label="Conversation threads">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>Threads</span>
              <span className="crm-dim crm-num">{threads.length}</span>
            </div>

            {threads.length === 0 ? (
              <p className="crm-dim" style={{ margin: 0, lineHeight: 1.45 }}>
                Your multi-turn threads appear here once you ask your first question.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.3125rem', maxHeight: '18.5rem', overflowY: 'auto' }}>
                {threads.map((thread) => {
                  const isActive = thread.id === activeThreadId;
                  const isLoading = loadingThreadId === thread.id;
                  const isDeleting = deletingThreadId === thread.id;
                  return (
                    <div
                      key={thread.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        padding: '0.375rem 0.5rem',
                        borderRadius: 'var(--ds-radius-sm)',
                        border: `1px solid ${isActive ? 'var(--ds-foreground)' : 'transparent'}`,
                        backgroundColor: isActive ? 'var(--ds-subtle)' : 'transparent',
                        minWidth: 0,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => void selectThread(thread.id)}
                        disabled={isLoading || isDeleting}
                        style={{
                          all: 'unset',
                          flex: 1,
                          minWidth: 0,
                          cursor: 'pointer',
                          display: 'grid',
                          gap: '0.125rem',
                        }}
                      >
                        <span
                          style={{
                            fontSize: '0.8125rem',
                            fontWeight: isActive ? 600 : 500,
                            color: 'var(--ds-foreground)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {thread.title}
                        </span>
                        <span className="crm-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                          <span className="crm-num">
                            {thread.turn_count} {thread.turn_count === 1 ? 'turn' : 'turns'}
                          </span>
                          <span>·</span>
                          <span>{isLoading ? 'Loading…' : formatRelativeTime(thread.last_message_at)}</span>
                        </span>
                      </button>

                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        style={{ minHeight: '1.625rem', padding: '0.1875rem', color: 'var(--ds-dim)', flexShrink: 0 }}
                        aria-label={`Delete thread ${thread.title}`}
                        disabled={isDeleting}
                        onClick={() => void deleteThread(thread.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Semantic Index Status Widget */}
          <section className="crm-card" style={{ padding: '0.75rem', gap: '0.5rem' }} aria-label="Semantic index status">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.75rem', fontWeight: 600 }}>
                <Database size={13} aria-hidden="true" style={{ color: 'var(--ds-accent)' }} />
                Semantic Index
              </span>
              <span className="crm-pill crm-num">{embeddingStats.total_chunks}</span>
            </div>

            <dl className="crm-dl" style={{ fontSize: '0.75rem', gap: '0.25rem 0.5rem' }}>
              <dt>Model</dt>
              <dd className="crm-mono" style={{ fontSize: '0.6875rem' }}>
                {embeddingStats.models[0] ?? 'Not indexed'}
              </dd>
              <dt>Updated</dt>
              <dd>{formatRelativeTime(embeddingStats.last_indexed_at)}</dd>
            </dl>

            {Object.keys(embeddingStats.by_kind).length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                {Object.entries(embeddingStats.by_kind)
                  .slice(0, 6)
                  .map(([kind, count]) => (
                    <span key={kind} className="crm-chip" style={{ fontSize: '0.6875rem', padding: '0.125rem 0.4375rem' }}>
                      {formatHumanLabel(kind)} <span className="crm-num">{count}</span>
                    </span>
                  ))}
              </div>
            )}

            <button
              type="button"
              className="crm-btn crm-btn-sm"
              style={{ width: '100%' }}
              disabled={reindexing}
              onClick={() => void handleReindexCorpus()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              {reindexing ? 'Reindexing corpus…' : 'Reindex Corpus'}
            </button>

            {reindexNotice && (
              <div className="crm-dim" role="status" style={{ overflowWrap: 'anywhere', lineHeight: 1.4 }}>
                {reindexNotice}
              </div>
            )}
          </section>

          {/* Quick-prompt chips */}
          <section className="crm-card" style={{ padding: '0.75rem', gap: '0.5rem' }} aria-label="Quick prompts">
            <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>Quick Prompts</span>
            <div style={{ display: 'grid', gap: '0.375rem' }}>
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={streamingTurn !== null}
                  onClick={() => void submitQuestion(prompt)}
                  style={{
                    justifyContent: 'flex-start',
                    textAlign: 'left',
                    height: 'auto',
                    whiteSpace: 'normal',
                    lineHeight: 1.35,
                    padding: '0.4375rem 0.625rem',
                    fontWeight: 400,
                  }}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </section>
        </aside>

        {/* Main Workspace Pane */}
        <main className="grid gap-3 min-w-0" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
          {/* Calm Underline Tabs */}
          <div className="crm-underline-bar">
            <div className="crm-underline-tabs" role="tablist" aria-label="Ask workspace views">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'ask'}
                data-active={activeTab === 'ask'}
                className="crm-underline-tab"
                onClick={() => setActiveTab('ask')}
              >
                <MessageSquare size={14} aria-hidden="true" />
                <span>Ask &amp; Act</span>
                {visibleTurns.length > 0 && <span className="crm-dim crm-num">({visibleTurns.length})</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'backfill'}
                data-active={activeTab === 'backfill'}
                className="crm-underline-tab"
                onClick={() => setActiveTab('backfill')}
              >
                <Layers size={14} aria-hidden="true" />
                <span>AI Field Backfill Jobs</span>
                <span className="crm-dim crm-num">({backfillJobs.length})</span>
              </button>
            </div>
          </div>

          {activeTab === 'ask' ? (
            <section className="grid gap-3 min-w-0" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }} aria-label="Ask and Act stream">
              {askError && (
                <div className="crm-gate-callout" role="alert" style={{ overflowWrap: 'anywhere' }}>
                  {askError}
                </div>
              )}

              {visibleTurns.length === 0 ? (
                <div
                  className="crm-card"
                  style={{
                    gridTemplateColumns: 'minmax(0, 1fr)',
                    justifyItems: 'center',
                    padding: '1.5rem 1rem',
                    gap: '1.125rem',
                    textAlign: 'center',
                    minWidth: 0,
                    maxWidth: '100%',
                    overflow: 'hidden',
                  }}
                >
                  <div className="crm-empty-icon">
                    <Sparkles size={18} aria-hidden="true" style={{ color: 'var(--ds-accent)' }} />
                  </div>
                  <div style={{ display: 'grid', gap: '0.375rem', width: '100%', maxWidth: '34rem', minWidth: 0 }}>
                    <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600, letterSpacing: '-0.015em', overflowWrap: 'anywhere' }}>
                      Ask across your CRM, transcripts, and relationships
                    </h2>
                    <p className="crm-muted" style={{ margin: 0, lineHeight: 1.55, overflowWrap: 'anywhere' }}>
                      Run live multi-turn analysis with inline sortable tables, SVG charts, schema-evolution proposals,
                      and Action Ledger governed execution.
                    </p>
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(min(14rem, 100%), 1fr))',
                      gap: '0.5rem',
                      width: '100%',
                      maxWidth: '42rem',
                      minWidth: 0,
                    }}
                  >
                    {QUICK_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className="crm-btn"
                        disabled={streamingTurn !== null}
                        onClick={() => void submitQuestion(prompt)}
                        style={{
                          width: '100%',
                          maxWidth: '100%',
                          minWidth: 0,
                          height: 'auto',
                          justifyContent: 'flex-start',
                          textAlign: 'left',
                          whiteSpace: 'normal',
                          overflowWrap: 'anywhere',
                          lineHeight: 1.4,
                          padding: '0.625rem 0.75rem',
                          fontWeight: 500,
                        }}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div
                  aria-live="polite"
                  aria-busy={streamingTurn !== null}
                  style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '1rem', minWidth: 0 }}
                >
                  {visibleTurns.map((turn, idx) => {
                    const isStreamingThis = streamingTurn !== null && turn.id === streamingTurn.id;
                    return (
                      <article
                        key={`${turn.id}-${idx}`}
                        style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', minWidth: 0 }}
                      >
                        {/* User Prompt */}
                        <div
                          style={{
                            padding: '0.75rem 1rem',
                            border: '1px solid var(--ds-line)',
                            borderRadius: 'var(--ds-radius-md)',
                            backgroundColor: 'var(--ds-subtle)',
                            display: 'grid',
                            gap: '0.25rem',
                            minWidth: 0,
                          }}
                        >
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                            <span className="crm-dim" style={{ fontWeight: 600 }}>
                              You · Turn {idx + 1}
                            </span>
                            {turn.created_at && (
                              <span className="crm-dim">{formatRelativeTime(turn.created_at)}</span>
                            )}
                          </div>
                          <p style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 500, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                            {turn.question}
                          </p>
                        </div>

                        {/* Agent Response */}
                        <div
                          className="crm-card"
                          style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.875rem', minWidth: 0 }}
                        >
                          {isStreamingThis && streamStatus && (
                            <div
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.5rem',
                                fontSize: '0.75rem',
                                color: 'var(--ds-accent)',
                                fontWeight: 500,
                              }}
                            >
                              <span className="crm-live-dot" style={{ backgroundColor: 'var(--ds-accent)' }} aria-hidden="true" />
                              <span>{streamStatus}</span>
                            </div>
                          )}

                          {/* Collapsible tool-call trace chips */}
                          {turn.tool_calls.length > 0 && (
                            <ToolTraceStrip traces={turn.tool_calls} />
                          )}

                          {/* Streamed markdown answer */}
                          {turn.answer_markdown ? (
                            <AgentAnswer markdown={turn.answer_markdown} />
                          ) : isStreamingThis ? (
                            <div className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                              Synthesizing grounded response…
                            </div>
                          ) : (
                            <p className="crm-muted" style={{ margin: 0 }}>
                              The agent returned no answer.
                            </p>
                          )}

                          {/* Grounded clickable citations */}
                          <CitationChips citations={turn.citations} />

                          {/* Inline interactive tables & SVG charts */}
                          {turn.artifacts.length > 0 && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.75rem', minWidth: 0 }}>
                              {turn.artifacts.map((artifact) =>
                                artifact.kind === 'table' ? (
                                  <AskArtifactTableCard key={artifact.id} artifact={artifact} />
                                ) : (
                                  <AskArtifactChartCard key={artifact.id} artifact={artifact} />
                                ),
                              )}
                            </div>
                          )}

                          {/* Pipeline evolution proposals */}
                          {turn.pipeline_proposals.length > 0 && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', minWidth: 0 }}>
                              {turn.pipeline_proposals.map((prop, pIdx) => {
                                const pKey = `pipeline:${turn.id}:${prop.action}:${prop.pipeline_slug}:${pIdx}`;
                                const pState = actionStates[pKey];
                                return (
                                  <div
                                    key={pKey}
                                    style={{
                                      padding: '0.75rem 0.875rem',
                                      border: '1px solid var(--ds-line)',
                                      borderRadius: 'var(--ds-radius-sm)',
                                      backgroundColor: 'var(--ds-subtle)',
                                      display: 'grid',
                                      gap: '0.4375rem',
                                      minWidth: 0,
                                    }}
                                  >
                                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                                      <strong style={{ fontSize: '0.8125rem', fontWeight: 600 }}>
                                        Pipeline proposal: {prop.action.replace(/_/g, ' ')} ({prop.pipeline_name ?? prop.pipeline_slug})
                                      </strong>
                                      <span className="crm-pill crm-mono">{prop.pipeline_slug}</span>
                                    </div>
                                    {prop.rationale && (
                                      <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                                        {prop.rationale}
                                      </p>
                                    )}
                                    {Array.isArray(prop.stages) && prop.stages.length > 0 && (
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                                        {prop.stages.map((st) => (
                                          <span key={st.slug} className="crm-pill">
                                            {st.name} ({Math.round((st.probability_bps ?? 0) / 100)}%)
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                    {prop.stage && (
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                                        <span className="crm-pill">
                                          Stage: {prop.stage.name} ({Math.round((prop.stage.probability_bps ?? 0) / 100)}%)
                                        </span>
                                      </div>
                                    )}
                                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                                      <button
                                        type="button"
                                        className="crm-btn crm-btn-primary crm-btn-sm"
                                        disabled={pState?.phase === 'busy' || pState?.phase === 'done'}
                                        onClick={async () => {
                                          setActionStates((prev) => ({ ...prev, [pKey]: { phase: 'busy', mode: 'execute' } }));
                                          try {
                                            await crmRequest('agent/ask/apply-pipeline', 'POST', prop as unknown as Record<string, unknown>);
                                            setActionStates((prev) => ({
                                              ...prev,
                                              [pKey]: {
                                                phase: 'done',
                                                receipt: formatActionReceipt(
                                                  'executed',
                                                  'execute',
                                                  `Applied ${prop.action} on pipeline ${prop.pipeline_slug}`,
                                                ),
                                              },
                                            }));
                                          } catch (err) {
                                            setActionStates((prev) => ({
                                              ...prev,
                                              [pKey]: {
                                                phase: 'failed',
                                                message: err instanceof Error ? err.message : 'Pipeline proposal failed',
                                              },
                                            }));
                                          }
                                        }}
                                      >
                                        {pState?.phase === 'busy'
                                          ? 'Applying…'
                                          : pState?.phase === 'done'
                                            ? 'Applied'
                                            : 'Apply Pipeline Change'}
                                      </button>
                                      {pState?.phase === 'done' && (
                                        <Link
                                          href={`/pipeline?pipeline=${encodeURIComponent(prop.pipeline_slug)}`}
                                          className="crm-btn crm-btn-sm"
                                        >
                                          Open Pipeline →
                                        </Link>
                                      )}
                                      {pState?.phase === 'failed' && (
                                        <span style={{ fontSize: '0.75rem', color: 'var(--ds-danger)' }}>{pState.message}</span>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Schema evolution proposals */}
                          {turn.schema_proposals.length > 0 && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', minWidth: 0 }}>
                              {turn.schema_proposals.map((proposal) => (
                                <AskSchemaProposalCard
                                  key={proposal.id}
                                  proposal={proposal}
                                  onApplied={handleSchemaApplied}
                                />
                              ))}
                            </div>
                          )}

                          {/* Governed proposed actions */}
                          {turn.proposed_actions.length > 0 && (
                            <section
                              aria-label="Proposed actions"
                              style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0 }}
                            >
                              <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>
                                Governed Actions
                              </span>
                              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0 }}>
                                {turn.proposed_actions.map((action) => {
                                  const stateKey = `${turn.id}:${action.id}`;
                                  const state =
                                    actionStates[stateKey] ??
                                    (action.receipt ? { phase: 'done' as const, receipt: action.receipt } : undefined);
                                  const busyMode = state?.phase === 'busy' ? state.mode : null;
                                  return (
                                    <div
                                      key={action.id}
                                      style={{
                                        padding: '0.75rem 0.875rem',
                                        border: '1px solid var(--ds-line)',
                                        borderRadius: 'var(--ds-radius-sm)',
                                        backgroundColor: 'var(--ds-subtle)',
                                        display: 'grid',
                                        gap: '0.4375rem',
                                        minWidth: 0,
                                      }}
                                    >
                                      <div
                                        style={{
                                          display: 'flex',
                                          flexWrap: 'wrap',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: '0.5rem',
                                        }}
                                      >
                                        <strong style={{ fontSize: '0.8125rem', fontWeight: 600, overflowWrap: 'anywhere' }}>
                                          {action.title}
                                        </strong>
                                        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.3125rem' }}>
                                          <span className="crm-pill">{formatHumanLabel(action.kind)}</span>
                                          <span className={`crm-pill ${askActionRiskTone(action.risk)}`}>
                                            {action.risk === 'high' ? 'High risk' : 'Standard'}
                                          </span>
                                        </div>
                                      </div>

                                      {action.rationale && (
                                        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                                          {action.rationale}
                                        </p>
                                      )}

                                      {state?.phase === 'failed' && (
                                        <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                                          {state.message}
                                        </div>
                                      )}

                                      {state?.phase === 'done' ? (
                                        <div
                                          className="crm-subtle-banner"
                                          role="status"
                                          style={{
                                            justifyContent: 'flex-start',
                                            gap: '0.375rem',
                                            backgroundColor: 'var(--ds-success-soft)',
                                            color: 'var(--ds-success)',
                                          }}
                                        >
                                          <Check size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
                                          <span style={{ overflowWrap: 'anywhere' }}>{state.receipt}</span>
                                        </div>
                                      ) : (
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4375rem' }}>
                                          <button
                                            type="button"
                                            className="crm-btn crm-btn-primary crm-btn-sm"
                                            disabled={busyMode !== null || isStreamingThis}
                                            onClick={() => void executeProposedAction(turn.id, action, 'execute')}
                                          >
                                            <Play size={12} aria-hidden="true" />
                                            {busyMode === 'execute' ? 'Executing…' : 'Execute'}
                                          </button>
                                          <button
                                            type="button"
                                            className="crm-btn crm-btn-sm"
                                            disabled={busyMode !== null || isStreamingThis}
                                            onClick={() => void executeProposedAction(turn.id, action, 'queue_autopilot')}
                                          >
                                            <ListPlus size={12} aria-hidden="true" />
                                            {busyMode === 'queue_autopilot' ? 'Queuing…' : 'Queue to Autopilot'}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </section>
                          )}

                          {/* Footer meta */}
                          {!isStreamingThis && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', paddingTop: '0.25rem' }}>
                              <span className="crm-pill crm-pill-agent">{aiEngineLabel(turn.ai_meta)}</span>
                              {turn.ai_model && <span className="crm-dim crm-mono">{turn.ai_model}</span>}
                              {turn.ai_meta.latencyMs != null && turn.ai_meta.latencyMs > 0 && (
                                <span className="crm-pill crm-num">{Math.round(turn.ai_meta.latencyMs)} ms</span>
                              )}
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })}
                  <div ref={streamEndRef} />
                </div>
              )}

              {/* Bottom Composer */}
              <form
                onSubmit={handleComposerSubmit}
                className="crm-card"
                style={{
                  padding: '0.75rem',
                  gap: '0.5rem',
                  minWidth: 0,
                  maxWidth: '100%',
                }}
              >
                <textarea
                  ref={composerRef}
                  aria-label="Ask the Revenue Agent"
                  className="crm-textarea"
                  rows={2}
                  style={{ width: '100%', minHeight: '3.25rem', maxHeight: '10rem', resize: 'vertical' }}
                  placeholder="Ask about pipeline by stage, warm intros, transcript objections, or propose a new custom field…"
                  value={composer}
                  onChange={(e) => setComposer(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                />
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                  }}
                >
                  <span className="crm-dim">
                    {activeThreadId ? 'Continuing multi-turn thread' : 'New thread'} · Enter to send, Shift+Enter for newline
                  </span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
                    {streamingTurn && (
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        onClick={() => abortRef.current?.abort()}
                      >
                        <Square size={12} aria-hidden="true" /> Stop
                      </button>
                    )}
                    <button
                      type="submit"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      disabled={streamingTurn !== null || !composer.trim()}
                    >
                      <Send size={13} aria-hidden="true" />
                      {streamingTurn ? 'Streaming…' : 'Send'}
                    </button>
                  </div>
                </div>
              </form>
            </section>
          ) : (
            /* Tab 2: AI Field Backfill Jobs */
            <section
              className="grid gap-3 min-w-0"
              style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
              aria-label="AI Field Backfill Jobs"
            >
              {/* Launch Governed Backfill Form */}
              <section className="crm-card" style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.875rem' }}>
                <div className="crm-section-head">
                  <div>
                    <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>
                      Launch Governed AI Field Backfill
                    </h2>
                    <p className="crm-dim" style={{ margin: '0.1875rem 0 0' }}>
                      Extract structured field values from emails, call transcripts, notes, and deal context.
                    </p>
                  </div>
                  <span className="crm-pill crm-pill-agent">Evidence-grounded</span>
                </div>

                <form onSubmit={launchBackfillJob} className="crm-form-panel">
                  <div className="crm-form-grid">
                    <div className="crm-form-field">
                      <label htmlFor="ask-bf-object" className="crm-form-label">Target object</label>
                      <CrmSelect
                        id="ask-bf-object"
                        ariaLabel="Target object"
                        value={bfObjectSlug}
                        options={BACKFILL_OBJECT_OPTIONS}
                        onChange={setBfObjectSlug}
                      />
                    </div>

                    <div className="crm-form-field">
                      <label htmlFor="ask-bf-field" className="crm-form-label">Field slug</label>
                      <input
                        id="ask-bf-field"
                        className="crm-input crm-mono"
                        placeholder="e.g. competitor"
                        value={bfFieldSlug}
                        onChange={(e) => setBfFieldSlug(e.target.value)}
                      />
                    </div>

                    <div className="crm-form-field">
                      <label htmlFor="ask-bf-mode" className="crm-form-label">Execution mode</label>
                      <CrmSelect
                        id="ask-bf-mode"
                        ariaLabel="Execution mode"
                        value={bfMode}
                        options={BACKFILL_MODE_OPTIONS}
                        onChange={(val) => setBfMode(val === 'apply' ? 'apply' : 'propose')}
                      />
                    </div>

                    <div className="crm-form-field">
                      <label htmlFor="ask-bf-max" className="crm-form-label">Max records</label>
                      <input
                        id="ask-bf-max"
                        type="number"
                        min={1}
                        max={250}
                        className="crm-input crm-num"
                        value={bfMaxRecords}
                        onChange={(e) => setBfMaxRecords(Number(e.target.value))}
                      />
                    </div>
                  </div>

                  <div className="crm-form-field">
                    <label htmlFor="ask-bf-prompt" className="crm-form-label">Extraction prompt</label>
                    <textarea
                      id="ask-bf-prompt"
                      className="crm-textarea"
                      rows={2}
                      placeholder="Extract the primary incumbent competitor mentioned in call transcripts, buyer emails, or deal notes."
                      value={bfPrompt}
                      onChange={(e) => setBfPrompt(e.target.value)}
                    />
                  </div>

                  {bfError && (
                    <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                      {bfError}
                    </div>
                  )}

                  {bfNotice && (
                    <div
                      className="crm-subtle-banner"
                      role="status"
                      style={{
                        backgroundColor: 'var(--ds-success-soft)',
                        color: 'var(--ds-success)',
                        justifyContent: 'flex-start',
                        gap: '0.375rem',
                      }}
                    >
                      <Check size={14} aria-hidden="true" />
                      <span style={{ overflowWrap: 'anywhere' }}>{bfNotice}</span>
                    </div>
                  )}

                  <div className="crm-form-footer">
                    <span className="crm-dim">
                      Propose mode writes zero records until you apply high-confidence proposals.
                    </span>
                    <button
                      type="submit"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      disabled={bfSubmitting}
                    >
                      <Sparkles size={13} aria-hidden="true" />
                      {bfSubmitting ? 'Running backfill…' : 'Start AI Backfill Job'}
                    </button>
                  </div>
                </form>
              </section>

              {/* Backfill Jobs List */}
              <div className="crm-section-head">
                <h2>Backfill Jobs ({backfillJobs.length})</h2>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={bfRefreshing}
                  onClick={() => void refreshBackfillJobs()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  {bfRefreshing ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>

              {backfillJobs.length === 0 ? (
                <div className="crm-empty-card">
                  <div className="crm-empty-icon">
                    <Layers size={18} aria-hidden="true" />
                  </div>
                  <strong style={{ fontSize: '0.9375rem' }}>No AI field backfill jobs yet</strong>
                  <p className="crm-muted" style={{ margin: 0, maxWidth: '30rem' }}>
                    Launch a batch backfill above or approve a schema evolution proposal from Ask &amp; Act to populate
                    custom fields with confidence scores and transcript evidence.
                  </p>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.75rem', minWidth: 0 }}>
                  {backfillJobs.map((job) => {
                    const highConfidencePending = job.proposals.filter(
                      (p) => !p.applied && p.proposed_value !== null && p.confidence >= 0.7,
                    );
                    const eligiblePending =
                      highConfidencePending.length > 0
                        ? highConfidencePending
                        : job.proposals.filter((p) => !p.applied && p.proposed_value !== null && p.confidence >= 0.5);
                    const applyThreshold = highConfidencePending.length > 0 ? 0.7 : 0.5;
                    const statusTone =
                      job.status === 'completed'
                        ? 'crm-pill crm-pill-ok'
                        : job.status === 'failed'
                          ? 'crm-pill crm-pill-danger'
                          : 'crm-pill crm-pill-warn';

                    return (
                      <article
                        key={job.id}
                        className="crm-card"
                        style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.75rem', minWidth: 0 }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.5rem',
                          }}
                        >
                          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.4375rem', minWidth: 0 }}>
                            <strong className="crm-mono" style={{ fontSize: '0.875rem', overflowWrap: 'anywhere' }}>
                              {job.object_slug}.{job.field_slug}
                            </strong>
                            <span className={statusTone}>{formatHumanLabel(job.status)}</span>
                            <span className="crm-pill">{job.mode === 'apply' ? 'Auto-apply' : 'Propose'}</span>
                          </div>
                          <span className="crm-dim">{formatRelativeTime(job.created_at)}</span>
                        </div>

                        {job.prompt && (
                          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                            {job.prompt}
                          </p>
                        )}

                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.5rem',
                          }}
                        >
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.75rem' }}>
                            <span className="crm-chip crm-num">
                              Scanned {job.processed_records}/{job.total_records}
                            </span>
                            <span className="crm-chip crm-num">Proposed {job.proposed_count}</span>
                            <span className="crm-chip crm-num">Applied {job.applied_count}</span>
                          </div>

                          {eligiblePending.length > 0 && (
                            <button
                              type="button"
                              className="crm-btn crm-btn-primary crm-btn-sm"
                              disabled={bfApplyingJobId === job.id}
                              onClick={() => void applyHighConfidenceJob(job.id, applyThreshold)}
                            >
                              <Check size={12} aria-hidden="true" />
                              {bfApplyingJobId === job.id
                                ? 'Applying…'
                                : `Apply High-Confidence Proposals (${eligiblePending.length})`}
                            </button>
                          )}
                        </div>

                        {job.error_message && (
                          <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem' }}>
                            {job.error_message}
                          </div>
                        )}

                        {job.proposals.length > 0 && (
                          <div className="crm-table-wrap">
                            <table className="crm-table">
                              <thead>
                                <tr>
                                  <th scope="col">Record</th>
                                  <th scope="col">Proposed Value</th>
                                  <th scope="col">Confidence</th>
                                  <th scope="col">Evidence</th>
                                  <th scope="col" style={{ textAlign: 'right' }}>Status</th>
                                </tr>
                              </thead>
                              <tbody>
                                {job.proposals.map((prop) => {
                                  const recordHref = sanitizeSafeRelativePath(
                                    `/records/${job.object_slug}/${prop.record_id}`,
                                  );
                                  const pct = Math.round(prop.confidence * 100);
                                  const confTone =
                                    prop.confidence >= 0.7
                                      ? 'crm-pill crm-pill-ok crm-num'
                                      : prop.confidence >= 0.5
                                        ? 'crm-pill crm-pill-warn crm-num'
                                        : 'crm-pill crm-num';
                                  return (
                                    <tr key={prop.record_id}>
                                      <td style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>
                                        {recordHref ? (
                                          <Link
                                            href={recordHref}
                                            style={{
                                              color: 'var(--ds-foreground)',
                                              textDecoration: 'underline',
                                              textUnderlineOffset: '2px',
                                            }}
                                          >
                                            {prop.record_title}
                                          </Link>
                                        ) : (
                                          prop.record_title
                                        )}
                                      </td>
                                      <td className="crm-mono" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                                        {formatProposedValue(prop.proposed_value)}
                                      </td>
                                      <td style={{ whiteSpace: 'nowrap' }}>
                                        <span className={confTone}>{pct}%</span>
                                      </td>
                                      <td style={{ color: 'var(--ds-muted)', minWidth: '14rem', maxWidth: '26rem', overflowWrap: 'anywhere' }}>
                                        {prop.evidence || '—'}
                                      </td>
                                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                        {prop.applied ? (
                                          <span className="crm-pill crm-pill-ok">
                                            <span className="crm-pill-dot" aria-hidden="true" />
                                            Applied
                                          </span>
                                        ) : (
                                          <span className="crm-pill">Pending</span>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                            <div className="crm-table-footer">
                              <span className="crm-num">
                                {job.proposals.length} proposal{job.proposals.length === 1 ? '' : 's'} · {job.applied_count} applied
                              </span>
                              <span>Records apply automatically at ≥ 70% confidence in Apply mode.</span>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </main>
      </div>
    </div>
  );
}

function ToolTraceStrip({ traces }: { traces: AskToolTrace[] }) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const toggle = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div
      role="group"
      aria-label="Tool call traces"
      style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', minWidth: 0 }}
    >
      {traces.map((trace) => {
        const open = Boolean(expandedIds[trace.id]);
        return (
          <div
            key={trace.id}
            style={{
              display: 'grid',
              gap: '0.25rem',
              maxWidth: '100%',
              minWidth: 0,
            }}
          >
            <button
              type="button"
              className="crm-chip"
              aria-expanded={open}
              onClick={() => toggle(trace.id)}
              style={{
                cursor: 'pointer',
                maxWidth: '100%',
                minWidth: 0,
                overflow: 'hidden',
                textAlign: 'left',
              }}
            >
              {open ? (
                <ChevronDown size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
              ) : (
                <ChevronRight size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
              )}
              <Wrench size={11} aria-hidden="true" style={{ color: 'var(--ds-accent)', flexShrink: 0 }} />
              <span className="crm-mono" style={{ fontWeight: 600, flexShrink: 0 }}>
                {trace.tool}
              </span>
              {trace.result_summary && (
                <span
                  className="crm-muted"
                  style={{
                    fontSize: '0.75rem',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    maxWidth: 'min(14rem, 42vw)',
                  }}
                >
                  {trace.result_summary}
                </span>
              )}
              <span className="crm-dim crm-num" style={{ flexShrink: 0 }}>
                {trace.duration_ms} ms
              </span>
            </button>

            {open && (
              <div
                style={{
                  padding: '0.4375rem 0.625rem',
                  border: '1px solid var(--ds-line)',
                  borderRadius: 'var(--ds-radius-sm)',
                  backgroundColor: 'var(--ds-subtle)',
                  fontSize: '0.75rem',
                  display: 'grid',
                  gap: '0.25rem',
                  overflowWrap: 'anywhere',
                }}
              >
                {trace.args_summary && (
                  <div>
                    <span className="crm-dim">Args: </span>
                    <code className="crm-mono">{trace.args_summary}</code>
                  </div>
                )}
                {trace.result_summary && (
                  <div>
                    <span className="crm-dim">Result: </span>
                    <span>{trace.result_summary}</span>
                  </div>
                )}
                <div className="crm-dim crm-num">Duration: {trace.duration_ms} ms</div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
