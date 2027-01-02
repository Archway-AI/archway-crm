'use client';

import { Notice } from './Notice';
import { Disclosure, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { PageActions } from '@archwayai/ui/frame';
import { SidePanel, Button, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { confirmedRecord, ProposalChanges, reviewProposal, sendProposal, type ProposalRequest } from './ProposalChanges';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type {
  AskArtifactChart,
  AskArtifactTable,
  AskSchemaProposal,
  AskToolTrace,
} from '@archwayai/crm-contracts';
import { Check, ChevronDown, ChevronRight, Database, Ellipsis, PanelLeft, MessageSquare, Trash2 } from 'lucide-react';
import { formatHumanLabel, formatShortDate, formatRelativeTime } from '@/lib/format';
import { isPrimarySubmitKeydown } from '@/lib/power-user';
import { recordRecentChat } from '@/lib/recent-chats';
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
  receiptText as formatActionReceipt,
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
  missingThreadId?: string;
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
  sessionRecord?: string | null;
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
  confidence: number | null;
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
  creator: string;
  processed_records: number | null;
  proposed_count: number | null;
  applied_count: number | null;
  proposals: BackfillProposalItem[];
  error_message: string | null;
  created_at: string;
}

interface BackfillRequest {
  object_slug: string;
  field_slug: string;
  prompt: string;
  mode: 'propose' | 'apply';
  max_records: number;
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
  { value: 'deal', label: 'Deals' },
  { value: 'company', label: 'Companies' },
  { value: 'person', label: 'People' },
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
      if (s.value == null || typeof s.value === 'boolean' || String(s.value).trim() === '') return [];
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
      subtitle: [asText(r.subtitle), series.length < r.series.length ? 'Some values are unavailable.' : ''].filter(Boolean).join(' · '),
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
    receipt: run ? formatActionReceipt(asText(run.status) || (run.mode === 'queue_autopilot' ? 'queued_autopilot' : ''), runMode, asText(run.summary) || title) : null,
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
    sessionRecord: asText(r.record_id),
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
    const conf = p.confidence == null ? NaN : Number(p.confidence);
    return [
      {
        record_id: recordId,
        record_title: asText(p.record_title) || 'Record name unavailable',
        proposed_value: p.proposed_value ?? null,
        confidence: Number.isFinite(conf) ? conf : null,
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
    creator: asText(r.created_by_name),
    processed_records: typeof r.processed_records === 'number' && Number.isFinite(r.processed_records) ? r.processed_records : null,
    proposed_count: typeof r.proposed_count === 'number' && Number.isFinite(r.proposed_count) ? r.proposed_count : null,
    applied_count: typeof r.applied_count === 'number' && Number.isFinite(r.applied_count) ? r.applied_count : null,
    proposals,
    error_message: asText(r.error_message) || null,
    created_at: asText(r.created_at),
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
  if (Array.isArray(value)) return value.map(formatProposedValue).join(', ');
  return Object.entries(value).map(([name, item]) => formatHumanLabel(name) + ' · ' + formatProposedValue(item)).join(', ');
}

function confirmAutomaticSave(limit: number) {
  return window.confirm(`Automatically replace current values on up to ${limit} records at 70% confidence or higher without reviewing each one?`);
}

export function AskWorkspace({ initialBootstrap, missingThreadId }: AskWorkspaceProps) {
  const initialParsed = useRef(parseBootstrap(initialBootstrap));

  const params = useSearchParams();
  const activeTab = params?.get('view') === 'fill' ? 'backfill' : 'ask';
  const setActiveTab = (tab: 'ask' | 'backfill') => {
    if (tab === activeTab) return;
    const url = new URL(window.location.href);
    if (tab === 'backfill') url.searchParams.set('view', 'fill');
    else url.searchParams.delete('view');
    window.history.pushState(null, '', url);
  };
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [threads, setThreads] = useState<AskThreadSummary[]>(() => initialParsed.current.threads);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() => missingThreadId ?? initialParsed.current.activeThreadId);
  const [turns, setTurns] = useState<AskTurnModel[]>(() => initialParsed.current.turns);
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);

  const [currencyEdit, setCurrencyEdit] = useState('');
  const [websiteEdit, setWebsiteEdit] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [reviewKey, setReviewKey] = useState<string | null>(null);
  const [composer, setComposer] = useState('');
  const [streamingTurn, setStreamingTurn] = useState<AskTurnModel | null>(null);
  const [streamStatus, setStreamStatus] = useState<string | null>(null);
  const [failedQuestion, setFailedQuestion] = useState('');
  const [askError, setAskError] = useState<string | null>(missingThreadId
    ? 'This question is unavailable. Its answer and proposed changes could not be loaded.'
    : null);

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
  const [bfSelectedJobId, setBfSelectedJobId] = useState<string | null>(null);
  const [bfOverwrite, setBfOverwrite] = useState<BackfillRequest | null>(null);
  const [discardedRuns, setDiscardedRuns] = useState<string[]>([]);
  const [submittedPrompt, setSubmittedPrompt] = useState('');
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

  const startNewThread = (question?: string) => {
    if (loadingThreadId) return;
    if (composer.trim() && !window.confirm('Start a new question and discard your draft?')) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingTurn(null);
    setStreamStatus(null);
    setAskError(null);
    setFailedQuestion('');
    setActiveThreadId(null);
    setReviewKey(null);
    setComposer(question ?? '');
    setTurns([]);
    setActiveTab('ask');
    setMobileSidebarOpen(false);
    composerRef.current?.focus();
  };

  const selectThread = async (threadId: string) => {
    if (loadingThreadId) return;
    if (threadId === activeThreadId && !streamingTurn && !askError) {
      setActiveTab('ask');
      setMobileSidebarOpen(false);
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingTurn(null);
    setStreamStatus(null);
    setAskError(null);
    setFailedQuestion('');
    setTurns([]);
    setActiveThreadId(threadId);
    setLoadingThreadId(threadId);
    setActiveTab('ask');
    setMobileSidebarOpen(false);
    try {
      const json = await crmRequest(`agent/ask/threads/${encodeURIComponent(threadId)}`);
      const loadedThread = parseThreadSummary(json.thread);
      const loadedTurns = (Array.isArray(json.turns) ? json.turns : [])
        .map(parseTurn)
        .filter((t): t is AskTurnModel => t !== null && (!t.thread_id || t.thread_id === threadId));
      if (loadedThread?.id !== threadId) throw new Error('This conversation is unavailable.');
      upsertThread(loadedThread);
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
    if (!question || abortRef.current || loadingThreadId || (activeThreadId && askError && !failedQuestion && turns.length === 0)) return;

    setActiveTab('ask');
    setMobileSidebarOpen(false);
    setAskError(null);
    setFailedQuestion('');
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
      if (abortRef.current !== controller || controller.signal.aborted) return;
      const returnedThread = parseThreadSummary(json.thread);
      if (activeThreadId && returnedThread && returnedThread.id !== activeThreadId) throw new Error('The answer belongs to a different conversation. Ask again.');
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
        if (abortRef.current !== controller || controller.signal.aborted) return;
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
          if (activeThreadId && threadSummary && threadSummary.id !== activeThreadId) {
            throw new Error('The answer belongs to a different conversation. Ask again.');
          }
          if (threadSummary) {
            setActiveThreadId(threadSummary.id);
            upsertThread(threadSummary);
            recordRecentChat({ id: threadSummary.id, title: threadSummary.title });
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

      if (abortRef.current !== controller) return;
      if (receivedDone || currentTurn.answer_markdown.trim() !== '') {
        setTurns((prev) => [...prev, currentTurn]);
      } else {
        await runJsonFallback();
      }
    } catch (err) {
      if (abortRef.current !== controller) return;
      if (controller.signal.aborted) {
        setTurns(prev => [...prev, {...currentTurn, proposed_actions:[], schema_proposals:[], pipeline_proposals:[]}]);
      } else {
        try {
          await runJsonFallback();
        } catch (fallbackErr) {
          if (abortRef.current !== controller || controller.signal.aborted) return;
          setComposer(question);
          setFailedQuestion(question);
          setAskError(errorMessage(fallbackErr));
        }
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setStreamingTurn(null);
        setStreamStatus(null);
        setTimeout(() => {
          streamEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 40);
      }
    }
  };

  const handleComposerSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitQuestion(composer);
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const isPlainEnter =
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.repeat &&
      !e.nativeEvent.isComposing;
    if (isPrimarySubmitKeydown(e) || isPlainEnter) {
      e.preventDefault();
      if (Boolean(missingThread) || loadingThreadId !== null || streamingTurn !== null || !composer.trim()) return;
      void submitQuestion(composer);
    }
  };

  const handleSchemaApplied = useCallback((result: SchemaProposalAppliedResult) => {
    if (!result.backfill_job) {
      if (result.prompt) {
        setBfFieldSlug(result.field_slug);
        setBfObjectSlug(result.object_slug);
        setBfPrompt(result.prompt);
        setBfMode('propose');
      }
      return;
    }
    const parsedJob = parseBackfillJob(result.backfill_job);
    if (!parsedJob) return;
    setBackfillJobs((prev) => [parsedJob, ...prev.filter((j) => j.id !== parsedJob.id)]);
  }, []);

  const executeProposedAction = async (
    turnId: string,
    action: AskProposedActionItem,
    request: ProposalRequest,
  ) => {
    const mode = request.body.mode === 'queue_autopilot' && request.path === 'agent/ask/execute' ? 'queue_autopilot' : 'execute';
    const key = `${turnId}:${action.id}`;
    if (runningActions.current.has(key)) return;
    if (mode === 'execute' && action.kind === 'start_field_backfill' && request.body.mode === 'apply' &&
        !confirmAutomaticSave(typeof request.body.max_records === 'number' ? request.body.max_records : 50)) return;
    runningActions.current.add(key);
    const setState = (state: ActionRunState) => setActionStates((prev) => ({ ...prev, [key]: state }));
    setState({ phase: 'busy', mode });

    try {
      const json = await sendProposal(request, crmRequest);
      const status = asText(json.status, asObject(json.receipt).status);
      if (json.applied === false || /refused|denied|rejected|fail|error/.test(status)) {
        throw new Error(asText(json.reason, json.message, json.summary, asObject(json.receipt).summary) || 'Change not applied.');
      }
      if (/queued|pending|accepted/.test(status)) {
        setState({ phase: 'done', receipt: formatActionReceipt(status, mode, asText(json.summary, json.message) || action.title) });
        return;
      }
      if (mode === 'execute' && action.kind === 'propose_schema_field') {
        if (typeof asObject(json.applied).revision !== 'number' || json.field_slug !== request.body.field_slug ||
            json.object_slug !== request.body.object_slug) throw new Error('Field change unconfirmed.');
        setState({
          phase: 'done',
          receipt: formatActionReceipt(
            'executed',
            'execute',
            `Added ${formatHumanLabel(asText(json.field_slug))} to ${formatHumanLabel(asText(json.object_slug)).toLowerCase()} records`,
          ),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'start_field_backfill') {
        const job = parseBackfillJob(json.job);
        if (!job) throw new Error('Field run unconfirmed.');
        setBackfillJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
        setState({
          phase: 'done',
          receipt: formatActionReceipt(
            'executed',
            'execute',
            `Backfill job created (${job.proposed_count ?? 'Not known'} proposed / ${job.processed_records ?? 'Not known'} scanned)`,
          ),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'enrich_record' && action.object_slug && action.record_id) {
        const enrichedCount = json.enriched ?? json.processed;
        if (typeof enrichedCount !== 'number') throw new Error('Enrichment unconfirmed.');
        setState({
          phase: 'done',
          receipt: formatActionReceipt('executed', 'execute', `Enriched ${enrichedCount} ${action.object_slug} record`),
        });
        return;
      }

      if (mode === 'execute' && action.kind === 'create_record' && action.object_slug) {
        const createdId = confirmedRecord(json);
        if (!createdId) throw new Error('Creation unconfirmed. Check the directory before trying again.');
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

      if (mode === 'execute' && action.kind === 'update_record' && action.object_slug && action.record_id) {
        if (!confirmedRecord(json, action.record_id)) throw new Error('Edit unconfirmed. Check the record before trying again.');
        setState({
          phase: 'done',
          receipt: formatActionReceipt('executed', 'execute', `Updated ${action.object_slug} fields`),
        });
        return;
      }

      const receipt = asObject(json.receipt);
      const summary = asText(json.summary, receipt.summary, json.message) || action.title;
      setState({
        phase: 'done',
        receipt: formatActionReceipt(asText(json.status, receipt.status), mode, summary),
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

  const launchBackfillJob = (e: FormEvent) => {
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

    if (bfSubmitting || bfOverwrite) return;
    const request: BackfillRequest = {
      object_slug: bfObjectSlug,
      field_slug: cleanField,
      prompt: cleanPrompt,
      mode: bfMode,
      max_records: Math.max(1, Math.min(250, Number(bfMaxRecords) || 50)),
    };
    if (request.mode === 'apply') {
      setBfOverwrite(request);
      return;
    }
    void runBackfill(request);
  };

  const runBackfill = async (request: BackfillRequest) => {
    setBfSubmitting(true);
    setBfOverwrite(null);
    setBfError(null);
    try {
      const json = await crmRequest('agents/backfill-field', 'POST', {...request});
      const job = parseBackfillJob(json.job);
      if (!job) throw new Error('Could not confirm this run. Refresh runs before trying again.');
      setBackfillJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setBfSelectedJobId(job.id);
      setSubmittedPrompt(request.prompt);
    } catch (err) {
      setBfError(errorMessage(err));
    } finally {
      setBfSubmitting(false);
    }
  };

  const applyHighConfidenceJob = async (jobId: string, proposals: BackfillProposalItem[], minConfidence: number) => {
    if (bfApplyingJobId || !window.confirm(`Save the ${proposals.length === 1 ? 'shown value' : proposals.length + ' shown values'}? This replaces any current value for this field.`)) return;
    setBfApplyingJobId(jobId);
    setBfError(null);
    try {
      const json = await crmRequest(`agents/backfill-jobs/${encodeURIComponent(jobId)}/apply`, 'POST', {
        min_confidence: minConfidence,
        record_ids: proposals.map(proposal => proposal.record_id),
      });
      const updated = parseBackfillJob(json.job);
      if (updated?.id === jobId) {
        setBackfillJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
        if (!proposals.every(proposal => updated.proposals.some(row => row.record_id === proposal.record_id && row.applied))) {
          setBfError('Some values were not confirmed. Check the saved rows before trying again.');
        }
      } else {
        throw new Error('The saved values were not confirmed. Refresh runs before trying again.');
      }
    } catch (err) {
      setBfError(errorMessage(err));
    } finally {
      setBfApplyingJobId(null);
    }
  };

  useDraftNavigation(Boolean(composer || bfPrompt.trim() !== submittedPrompt));
  const visibleTurns = streamingTurn ? [...turns, streamingTurn] : turns;
  const selectedJob = backfillJobs.find(job => job.id === bfSelectedJobId) ?? backfillJobs[0];
  const discarded = selectedJob && discardedRuns.includes(selectedJob.id);
  const values = selectedJob?.proposals.filter(proposal => !discarded || proposal.applied) ?? [];
  const qualifying = values.filter(proposal => !proposal.applied && proposal.proposed_value != null &&
    proposal.confidence != null && proposal.confidence >= 0.7 && proposal.proposed_value !== '');
  const selectedTitle = threads.find(thread => thread.id === activeThreadId)?.title ?? "Not known";
  const missingThread = activeThreadId && askError && !failedQuestion && turns.length === 0;

  return (
    <div className="crm-assistant" style={{ display:'grid', gridTemplateColumns:'minmax(0,1fr)', maxWidth: '84rem', gap: '1rem', minWidth: 0 }}>
      <PageActions title={activeTab === 'ask' ? 'Assistant' : 'Fill a field'}
        back={activeTab === 'ask' ? undefined : { label: 'Assistant', href: params?.get('thread_id') ? '/ask?thread_id=' + encodeURIComponent(params.get('thread_id')!) : '/ask' }}>
        {activeTab === 'ask' && <>
          <Button variant="secondary" onClick={() => setActiveTab('backfill')}>Fill a field</Button>
          <Popover>
            <PopoverTrigger asChild><Button variant="ghost" aria-label="More"><Ellipsis size={16} /></Button></PopoverTrigger>
            <PopoverContent align="end" style={{ maxHeight:'70vh',overflow:'auto' }}>
              <strong>For developers</strong>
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

              {reindexing ? 'Reindexing corpus…' : 'Reindex Corpus'}
            </button>

            {reindexNotice && (
              <div className="crm-dim" role="status" style={{ overflowWrap: 'anywhere', lineHeight: 1.4 }}>
                {reindexNotice}
              </div>
            )}
          </section>
          {visibleTurns.map(turn => <section key={turn.id}>
            <strong>{turn.question}</strong>
            {turn.tool_calls.length > 0 && <ToolTraceStrip traces={turn.tool_calls} />}
            {streamingTurn?.id !== turn.id && <p>{aiEngineLabel(turn.ai_meta)} · {turn.ai_model} · {turn.ai_meta.latencyMs} ms</p>}
          </section>)}

            </PopoverContent>
          </Popover>
        </>}
        {activeTab === 'backfill' && <Popover>
          <PopoverTrigger asChild><Button variant="ghost" aria-label="More"><Ellipsis size={16} /></Button></PopoverTrigger>
          <PopoverContent align="end"><Button variant="secondary" disabled={bfRefreshing} onClick={()=>void refreshBackfillJobs()}>Refresh runs</Button></PopoverContent>
        </Popover>}
      </PageActions>
      {activeTab === 'ask' &&
      <header
        className="flex lg:hidden flex-wrap items-center justify-between gap-3 min-w-0"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            aria-expanded={mobileSidebarOpen}
            aria-controls="ask-workspace-sidebar"
            onClick={() => setMobileSidebarOpen((v) => !v)}
          >
            <PanelLeft size={14} aria-hidden="true" />
            <span>Earlier</span>
          </button>
        </div>
      </header>}

      <div className={activeTab === 'ask' ? 'crm-ask-grid' : 'crm-field-page'}>
        {/* Left Sidebar */}
        {activeTab === 'ask' && <aside
          id="ask-workspace-sidebar"
          aria-label="Ask workspace sidebar"
          className={`${mobileSidebarOpen ? 'grid' : 'hidden'} lg:grid gap-3 min-w-0`}
          style={{ alignContent: 'start' }}
        >
          <button
            type="button"
            className="crm-btn"
            style={{ width: '100%' }}
            onClick={() => startNewThread()}
          >
             New question
          </button>

          {/* Threads list */}
          <section className="grid gap-1" aria-label="Conversation threads">
            <h2 className="crm-dim px-2">Earlier</h2>


            {missingThread && !threads.some(thread => thread.id === activeThreadId) &&
              <span className="crm-thread-chip" aria-current="true">{selectedTitle}</span>}
            {streamingTurn && !activeThreadId && <span className="crm-thread-chip" aria-current="true">{streamingTurn.question}</span>}
            {threads.length === 0 && !missingThread && !streamingTurn ? (
              <p className="crm-dim" style={{ margin: 0, lineHeight: 1.45 }}>
                No earlier questions.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.3125rem', maxHeight: '18.5rem', overflowY: 'auto' }}>
                {[...threads].sort((a,b) => Number(b.id === activeThreadId) - Number(a.id === activeThreadId)).map((thread) => {
                  const isActive = thread.id === activeThreadId;
                  const isLoading = loadingThreadId === thread.id;
                  const isDeleting = deletingThreadId === thread.id;
                  return (
                    <div
                      key={thread.id} className="crm-history-item" aria-current={isActive || undefined}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        padding: '0.2rem 0.5rem',
                        borderRadius: 'var(--ds-radius-sm)',

                        backgroundColor: isActive ? 'var(--ds-subtle)' : 'transparent',
                        minWidth: 0,
                      }}
                    >
                      <button
                        type="button"
                        title={thread.turn_count + " · " + formatRelativeTime(thread.last_message_at)}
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
                            fontWeight: isActive ? 500 : 400,
                            color: isActive ? 'var(--ds-foreground)' : 'var(--ds-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {thread.title}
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


        </aside>}

        {/* Main Workspace Pane */}
        <div style={{minWidth:0}}>
          {activeTab === 'ask' ? (
            <section className="grid gap-3 min-w-0" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }} aria-label="Assistant conversation">
              {missingThread && <div className="crm-question">{selectedTitle}</div>}
              {askError && <Notice error title={missingThread ? 'This question is unavailable.' : 'Request failed.'}
                action={missingThread && activeThreadId ? <>
                  <Button variant="secondary" size="sm" onClick={() => void selectThread(activeThreadId)}>Try again</Button>
                  <Button variant="secondary" size="sm" onClick={() => startNewThread()}>New question</Button>
                </> : failedQuestion && composer.trim() === failedQuestion &&
                  <Button variant="secondary" size="sm" onClick={() => void submitQuestion(failedQuestion)}>Try again</Button>}>
                {askError.replace(/^This question is unavailable\. /, '')}
              </Notice>}

              {missingThread ? null : visibleTurns.length === 0 ? (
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
                    <MessageSquare size={18} aria-hidden="true" style={{ color: 'var(--ds-accent)' }} />
                  </div>
                  <div style={{ display: 'grid', gap: '0.375rem', width: '100%', maxWidth: '34rem', minWidth: 0 }}>
                    <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600, letterSpacing: '-0.015em', overflowWrap: 'anywhere' }}>
                      What would you like to know?
                    </h2>
                    <p className="crm-muted" style={{ margin: 0, lineHeight: 1.55, overflowWrap: 'anywhere' }}>
                      Review suggested changes before you approve them.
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
                  style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: streamingTurn ? '0.25rem' : '1rem', minWidth: 0 }}
                >
                  {visibleTurns.map((turn, idx) => {
                    const isStreamingThis = streamingTurn !== null && turn.id === streamingTurn.id;
                    return (
                      <article
                        key={`${turn.id}-${idx}`}
                        style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', minWidth: 0 }}
                      >
                        {/* User Prompt */}
                        <div className="crm-question">
                          <p style={{ margin: 0, fontSize: '0.875rem', fontWeight: 400, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                            {turn.question}
                          </p>
                        </div>

                        {/* Agent Response */}
                        <div
                          className="crm-runs"
                          style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.875rem', minWidth: 0 }}
                        >
                          {isStreamingThis && <div className="crm-answer-progress">
                            <progress aria-label="Preparing an answer" />
                            {streamStatus?.startsWith('Falling back') ? 'Trying another way to read the records…' : 'Looking through your pipeline and recent messages…'}
                            <Button variant="secondary" onClick={() => abortRef.current?.abort()}>Stop</Button>
                          </div>}
                          {turn.answer_markdown ? (
                            <div className="crm-answer"><span aria-hidden="true">A</span><AgentAnswer markdown={turn.answer_markdown} /></div>
                          ) : isStreamingThis ? null : (
                            <p className="crm-muted" style={{ margin: 0 }}>
                              The Assistant returned no answer.
                            </p>
                          )}

                          {/* Grounded clickable citations */}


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
                                const creating = prop.action === 'create_pipeline';
                                const currency = currencyEdit || prop.currency || 'USD';
                                const request = creating ? {
                                  action: prop.action, pipeline_slug: prop.pipeline_slug, pipeline_name: prop.pipeline_name,
                                  currency, description: prop.description, is_default: prop.is_default, stages: prop.stages,
                                } : prop;
                                return (
                                  <div key={pKey} className="crm-change-card">
                                    <span>{creating ? 'Create a pipeline' : formatHumanLabel(prop.action)} · {prop.pipeline_name ?? prop.pipeline_slug}</span>
                                    <Button variant="secondary" onClick={() => {setCurrencyEdit(''); setReviewKey(pKey);}}>Review pipeline</Button>
                                    {reviewKey === pKey && <SidePanel title={creating ? 'Create a pipeline' : 'Review pipeline'} onClose={() => {
                                      if (pState?.phase !== 'busy') setReviewKey(null);
                                    }}>
                                    <div className="crm-change-card">
                                      {creating ? <>
                                        <strong>{prop.pipeline_name || formatHumanLabel(prop.pipeline_slug)}</strong>
                                        {prop.description && <p>{prop.description}</p>}
                                        {prop.is_default && <p>This will be the default pipeline.</p>}
                                        <div className="crm-form-field crm-form-label">Currency
                                          <CrmSelect ariaLabel="Currency" value={currency} onChange={setCurrencyEdit}
                                            disabled={pState?.phase === 'busy' || pState?.phase === 'done'}
                                            options={Array.from(new Set(['USD','EUR','GBP','CAD','AUD',currency])).map(value=>({
                                              value,label:value === 'USD' ? 'US dollar' : value === 'EUR' ? 'Euro' : value
                                            }))}/>
                                        </div>
                                        <div className="crm-table-wrap"><table className="crm-table">
                                          <thead><tr><th>Stage</th><th>Chance</th></tr></thead>
                                          <tbody>{prop.stages?.map(stage=><tr key={stage.slug}><td>{stage.name}
                                            {Object.entries(stage).filter(([key])=>!['slug','name','probability_bps'].includes(key)).map(([key,value])=>
                                              <div key={key} className="crm-muted">{formatHumanLabel(key)} · {formatProposedValue(value)}</div>)}
                                          </td><td>{stage.probability_bps == null ? '—' : stage.probability_bps/100+'%'}</td></tr>)}</tbody>
                                        </table></div>
                                        <Disclosure summary="For developers"><pre>{JSON.stringify(request,null,2)}</pre></Disclosure>
                                      </> : <ProposalChanges kind={prop.action} payload={{...prop}} />}
                                      {prop.rationale && <p className="crm-muted">{prop.rationale}</p>}
                                      <button
                                        type="button"
                                        className="crm-btn crm-btn-primary crm-btn-sm"
                                        disabled={pState?.phase === 'busy' || pState?.phase === 'done'}
                                        onClick={async () => {
                                          setActionStates((prev) => ({ ...prev, [pKey]: { phase: 'busy', mode: 'execute' } }));
                                          try {
                                            const result = await crmRequest('agent/ask/apply-pipeline', 'POST', {...request});
                                            if (result.applied !== true || asObject(result.pipeline).slug !== prop.pipeline_slug) {
                                              throw Error('Pipeline change unconfirmed.');
                                            }
                                            setActionStates((prev) => ({
                                              ...prev,
                                              [pKey]: {
                                                phase: 'done',
                                                receipt: formatActionReceipt(
                                                  'executed',
                                                  'execute',
                                                  `Applied ${formatHumanLabel(prop.action)} on ${prop.pipeline_name || formatHumanLabel(prop.pipeline_slug)}`,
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
                                            : creating ? 'Create pipeline' : 'Apply pipeline change'}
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
                                      <Button variant="secondary" disabled={pState?.phase === 'busy'} onClick={()=>setReviewKey(null)}>{pState?.phase === 'done' ? 'Close' : 'Cancel'}</Button>
                                    </div>
                                    </SidePanel>}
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
                          {turn.proposed_actions.some(action => !dismissed.includes(turn.id + ":" + action.id)) && (
                            <section
                              aria-label="Proposed actions"
                              className={turn.proposed_actions.every(action => action.kind === 'create_record') ? "crm-record-proposals" : "crm-proposal-list"}
                              style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0 }}
                            >
                              <span>
                                Suggested next steps
                              </span>
                              <p className="crm-muted">Nothing changes until you approve. Hide removes a suggestion for this visit.</p>
                              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0 }}>
                                {turn.proposed_actions.map((action) => {
                                  const stateKey = `${turn.id}:${action.id}`;
                                  if (dismissed.includes(stateKey)) return null;
                                  const state =
                                    actionStates[stateKey] ??
                                    (action.receipt ? { phase: 'done' as const, receipt: action.receipt } : undefined);
                                  const review = reviewProposal(action, turn);
                                  const fields = review.request.body;
                                  const createCompany = action.kind === 'create_record' && action.object_slug === 'company' && review.allowed && !action.requires_approval &&
                                    typeof fields.name === 'string' && typeof fields.domain === 'string' && Object.values(fields).every(value=>typeof value === 'string');
                                  const draft = Boolean(action.payload.draft_reply_text || action.payload.draft_email_body);
                                  const record = turn.artifacts.flatMap(item => item.kind === 'table' ? item.rows : []).find(row => row.id === action.record_id);
                                  const company = asText(record?.company_name);
                                  const busyMode = state?.phase === 'busy' ? state.mode : null;
                                  const changes = <>
                                      <ProposalChanges inline={reviewKey !== stateKey} review={review} kind={action.kind} payload={action.payload} />
                                      {action.rationale && !review.conflict && !review.task && (
                                        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                                          {action.rationale}
                                        </p>
                                      )}

                                      {state?.phase === 'failed' && (
                                        <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                                          {state.message}
                                        </div>
                                      )}

                                  </>;
                                  const controls = <>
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
                                          {!action.requires_approval && review.request!==review.queue && <button
                                            type="button"
                                            className="crm-btn crm-btn-sm"
                                            disabled={!review.allowed || busyMode !== null || isStreamingThis}
                                            onClick={() => void executeProposedAction(turn.id, action, review.request)}
                                          >

                                            {busyMode === 'execute' ? 'Executing…' : 'Approve and run'}
                                          </button>}
                                          <button
                                            type="button"
                                            className={action.requires_approval && !review.conflict ? 'crm-btn crm-btn-primary' : 'crm-btn crm-btn-sm'}
                                            disabled={!review.queueAllowed || busyMode !== null || isStreamingThis}
                                            onClick={() => void executeProposedAction(turn.id, action, review.queue)}
                                          >

                                            {busyMode === 'queue_autopilot' ? 'Queuing…' : review.conflict ? 'Approve change' : action.requires_approval ? 'Request approval' : 'Queue for later'}
                                          </button>
                                        </div>
                                      )}
                                      {!review.allowed && <Button variant="secondary" onClick={() => startNewThread(turn.question)}>Ask again</Button>}
                                  </>;
                                  return (
                                    <div
                                      key={action.id}
                                      className={createCompany ? "crm-change-card" : undefined}
                                      style={createCompany ? undefined : {
                                        padding: '.75rem', borderTop:'1px solid var(--ds-line)',
                                        display: 'flex', flexWrap:'wrap',alignItems:'center',justifyContent:'space-between',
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
                                        <strong style={{ fontSize: '0.875rem', fontWeight: 500, overflowWrap: 'anywhere' }}>
                                          {action.title}
                                          {review.task && !review.conflict && <span className="crm-step-detail">{company && company + ', '}{review.task.target} · New task. {review.task.due ? 'Due ' + review.task.due : 'No due date'}</span>}
                                          {draft && <span className="crm-step-detail">Open the draft to review its recipient and full text.</span>}
                                        </strong>
                                        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.3125rem' }}>
                                          {action.risk === 'high' && <span className="crm-state">High risk</span>}
                                        </div>
                                      </div>

                                      <div className="crm-step-buttons">
                                        {state?.phase !== 'done' && <Button variant="secondary" disabled={busyMode !== null}
                                          onClick={() => setDismissed(prev => [...prev,stateKey])}>Hide</Button>}
                                        <Button variant="secondary" onClick={() => {setWebsiteEdit(null);setReviewKey(stateKey);}}>
                                          {state?.phase === 'done' ? 'View result' : review.task ? 'Approve task' : draft ? 'Read draft' : 'Review change'}
                                        </Button>
                                      </div>
                                      {reviewKey === stateKey && createCompany ? (
                                        <SidePanel title="Create a record" onClose={()=>{if (!busyMode) setReviewKey(null);}}>
                                          <div className="crm-change-card">
                                            <strong>{asText(fields.name)}</strong>
                                            <dl className="crm-plain-facts">
                                              <dt>Record type</dt><dd>Company</dd>
                                              {Object.entries(fields).filter(([key])=>key !== 'name' && key !== 'domain').map(([key,value])=>
                                                <div key={key} style={{display:'contents'}}><dt>{formatHumanLabel(key)}</dt><dd>{String(value) || 'Empty'}</dd></div>)}
                                            </dl>
                                            <label className="crm-form-field">Website
                                              <input className="crm-input" value={websiteEdit ?? asText(fields.domain)} disabled={!!busyMode || state?.phase === 'done'}
                                                onChange={event=>setWebsiteEdit(event.target.value)} />
                                            </label>
                                            {state?.phase === 'failed' && <p role="alert">{state.message}</p>}
                                            {state?.phase === 'done' ? <p role="status">{state.receipt}</p> : <>
                                              <Button variant="ink" disabled={!!busyMode} onClick={()=>void executeProposedAction(turn.id,action,{
                                                ...review.request,body:{...fields,domain:websiteEdit ?? fields.domain}
                                              })}>Create company</Button>
                                              <Button variant="secondary" disabled={!!busyMode} onClick={()=>setReviewKey(null)}>Cancel</Button>
                                              <Button variant="secondary" disabled={!review.queueAllowed || !!busyMode || (websiteEdit !== null && websiteEdit !== fields.domain)}
                                                onClick={()=>void executeProposedAction(turn.id,action,review.queue)}>Queue original for later</Button>
                                              {websiteEdit !== null && websiteEdit !== fields.domain && <p className="crm-muted">Only the original website can be queued.</p>}
                                            </>}
                                          </div>
                                        </SidePanel>
                                      ) : reviewKey === stateKey ? (
                                        <SidePanel title="Review change" onClose={() => setReviewKey(null)}
                                          footer={<div className="crm-panel-buttons">
                                            {controls}
                                            {!review.conflict && <Button variant="secondary" disabled={busyMode !== null} onClick={() => setReviewKey(null)}>
                                              {state?.phase === 'done' ? 'Close' : 'Cancel'}
                                            </Button>}
                                          </div>}>
                                          {!review.conflict && <h3 className="text-sm font-medium">{action.kind === 'create_task' ? 'Add a task' : action.title}</h3>}
                                          {review.task && !review.conflict && <p className="crm-help" style={{marginTop:"-.75rem"}}>{company && company + ' · '}{review.task.target}</p>}
                                          {changes}
                                        </SidePanel>
                                      ) : !action.requires_approval && (action.kind !== 'create_record' || !review.allowed) ? (
                                        <div className="crm-section" style={{ width:'100%' }}>
                                          {changes}
                                          {controls}
                                        </div>
                                      ) : state?.phase === 'failed' ? (
                                        <p role="alert" className="crm-gate-callout">{state.message}</p>
                                      ) : !review.allowed && (
                                        <p role="alert" className="crm-muted">
                                          {review.conflict ? 'The target changed.' : review.heading || 'No changes available to review'}
                                        </p>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </section>
                          )}

                          <CitationChips showFrom citations={turn.citations} />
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
                className="crm-question-field"
              >
                <textarea
                  ref={composerRef}
                  aria-label="Ask the Assistant"
                  disabled={Boolean(missingThread)}
                  className="crm-textarea"
                  rows={1}
                  placeholder="Ask about deals, people or replies"
                  value={composer}
                  onChange={(e) => setComposer(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                />
                <Button type="submit" variant="ink" size="sm"
                  disabled={Boolean(missingThread) || loadingThreadId !== null || streamingTurn !== null || !composer.trim()}>
                  Ask
                </Button>
              </form>
            </section>
          ) : (
            /* Tab 2: AI Field Backfill Jobs */
            <section
              className="grid gap-3 min-w-0"
              style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
              aria-label="Fill a field"
            >
              <div className="crm-fill-grid">
              <section>
                <form onSubmit={launchBackfillJob} className="crm-runs">
                  <div className="crm-form-field">
                    <label htmlFor="ask-bf-object" className="crm-form-label">Records</label>
                    <CrmSelect id="ask-bf-object" ariaLabel="Records" value={bfObjectSlug}
                      options={BACKFILL_OBJECT_OPTIONS} onChange={setBfObjectSlug} />
                  </div>
                  <label className="crm-form-field">
                    <span className="crm-form-label">Field</span>
                    <input className="crm-input" value={bfFieldSlug} required maxLength={63}
                      onChange={event => setBfFieldSlug(event.target.value)} />
                  </label>
                  <label className="crm-form-field">
                    <span className="crm-form-label">What to look for</span>
                    <textarea className="crm-textarea" rows={3} required minLength={3} maxLength={2000}
                      placeholder="Describe what to find in emails, call notes and history."
                      value={bfPrompt} onChange={event => setBfPrompt(event.target.value)} />
                  </label>
                  <fieldset className="crm-backfill-modes">
                    <legend className="crm-form-label">When it finds a value</legend>
                    <label><input type="radio" name="backfill-mode" checked={bfMode === 'propose'}
                      onChange={() => setBfMode('propose')} /> Ask me first</label>
                    <label><input type="radio" name="backfill-mode" checked={bfMode === 'apply'}
                      onChange={() => setBfMode('apply')} /> Save it when it is 70% sure or more</label>
                  </fieldset>
                  <label className="crm-form-field">
                    <span className="crm-form-label">Up to</span>
                    <span className="crm-record-limit"><input type="number" required min={1} max={250} className="crm-input crm-num"
                      value={bfMaxRecords} onChange={event => setBfMaxRecords(Number(event.target.value))} /><span aria-hidden="true">records</span></span>
                    <span className="crm-help">1 to 250 records</span>
                  </label>

                  {bfError && (
                    <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                      {bfError}
                    </div>
                  )}

                  <Button type="submit" variant={bfOverwrite ? "secondary" : "ink"} disabled={bfSubmitting}>
                    {bfSubmitting ? 'Looking for values…' : 'Start'}
                  </Button>
                  <span className="crm-dim">
                    {bfMode === 'propose' ? 'It reads emails, call notes and history. With "Ask me first", nothing is written until you say so.'
                      : 'Automatic saving can replace values at 70% confidence or higher.'}
                  </span>
                </form>
              </section>

              <div className="crm-runs">
              <div className="crm-table-wrap">
                <table className="crm-table crm-run-table" aria-label="Runs" aria-busy={bfRefreshing}>
                  <thead><tr><th>Run</th><th>Read</th><th>Found</th><th>Saved</th><th>State</th></tr></thead>
                  <tbody>
                    {backfillJobs.map(job => {
                      const pending = job.status === 'completed' && job.proposals.some(item => !item.applied && item.proposed_value != null && item.proposed_value !== '');
                      const hidden = discardedRuns.includes(job.id);
                      return <tr key={job.id} aria-selected={selectedJob?.id === job.id}>
                        <td><button type="button" onClick={()=>setBfSelectedJobId(job.id)}>
                          <strong>{formatHumanLabel(job.field_slug)}, {job.object_slug === 'person' ? 'people' : formatHumanLabel(job.object_slug).toLowerCase()+'s'}</strong>
                          <span className="crm-muted">{job.created_at ? formatShortDate(job.created_at) : '—'}{job.creator && ', '+job.creator}</span>
                        </button></td>
                        <td>{job.processed_records ?? '—'}</td><td>{job.proposed_count ?? '—'}</td><td>{job.applied_count ?? '—'}</td>
                        <td data-pending={pending && !hidden} className={job.status === 'failed' ? 'crm-job-failed' : ''}>{pending ? hidden ? 'Discarded here' : 'Waiting for you' : job.status === 'completed' ? 'Done' : formatHumanLabel(job.status)}</td>
                      </tr>;
                    })}
                    {!backfillJobs.length && <tr><td colSpan={5}>{bfRefreshing ? 'Loading…' : 'Start a run to see values and evidence here.'}</td></tr>}
                  </tbody>
                </table>
              </div>
              {selectedJob && <section className="crm-runs" aria-label="Run results">
                {selectedJob.error_message && <JobFailure reason={selectedJob.error_message} />}
                <div className="crm-found-values">
                {(!discarded || values.length > 0) && <DataTable label="Values found" compactColumns={['record','value','confidence','evidence']} rows={values} rowId={proposal => proposal.record_id}
                  rowHref={proposal => sanitizeSafeRelativePath(`/records/${selectedJob.object_slug}/${proposal.record_id}`) ?? '/directory'}
                  LinkComponent={Link}
                  columns={[
                    {id:'record', width:'27%', label:'Record', phone:'primary', cell:proposal => <span className="crm-name-line" title={proposal.record_title}>{proposal.record_title}</span>},
                    {id:'value', width:'17%', label:'Found value', phone:'secondary', cell:proposal => formatProposedValue(proposal.proposed_value)},
                    {id:'confidence', width:'4.5rem', align:'right', label:'Sure', phone:'value', cell:proposal => proposal.confidence == null ? '—' : `${Math.round(proposal.confidence * 100)}%`},
                    {id:'evidence', label:'Where it says so', phone:'extra', cell:proposal => {
                      const [line,...source] = proposal.evidence.split('\n');
                      return <>{line || '—'}{source.length > 0 && <div className="crm-help">{source.join(' ')}</div>}</>;
                    }},
                    {id:'saved', label:'State', phone:'state', cell:proposal => proposal.applied ? 'Saved' : 'Pending'},
                  ]}
                  rowActions={proposal => proposal.applied ? <span className="hidden md:inline">Saved</span> : proposal.proposed_value != null && proposal.proposed_value !== '' && (
                    <Button variant="secondary" size="sm" disabled={bfApplyingJobId !== null}
                      onClick={() => void applyHighConfidenceJob(selectedJob.id, [proposal], 0)}>Save</Button>
                  )}/>}
                {discarded ? <p role="status">Discarded pending values for this visit. <button className="font-medium text-ds-muted" onClick={()=>setDiscardedRuns(ids=>ids.filter(id=>id!==selectedJob.id))}>Show again</button></p> :
                  <p className="crm-muted">{selectedJob.proposed_count ?? 'Not known'} found in {selectedJob.processed_records ?? 'Not known'} records.</p>}
                </div>
                <div className="crm-panel-buttons">
                  {!discarded && (qualifying.length > 0 ? <Button variant="ink" disabled={bfApplyingJobId !== null}
                    onClick={() => void applyHighConfidenceJob(selectedJob.id, qualifying, 0.7)}>
                    {bfApplyingJobId ? 'Saving…' : `Save the ${qualifying.length} it is 70% sure of`}
                  </Button> : <span className="crm-dim">No pending values at 70% confidence or higher.</span>)}
                  {values.some(item=>!item.applied && item.proposed_value != null) && <>
                    <Button variant="secondary" disabled={bfApplyingJobId !== null} onClick={()=>{
                      if (window.confirm('Discard all pending values for this visit? The run stays in CRM. Saved values will not change.')) {
                        setDiscardedRuns(ids=>[...ids,selectedJob.id]);
                      }
                    }}>Discard all</Button>
                    <span className="text-[13px] text-ds-muted">This visit only</span>
                  </>}
                </div>
              </section>}
              <Dialog open={bfOverwrite !== null} onOpenChange={open => {
                if (!open) {setBfOverwrite(null); setBfMode('propose');}
              }}>
                <DialogContent>
                  <DialogTitle>Save new values automatically?</DialogTitle>
                  {bfOverwrite && <><DialogDescription>
                    Update {formatHumanLabel(bfOverwrite.field_slug)} on up to {bfOverwrite.max_records} {bfOverwrite.max_records === 1 ? 'record' : 'records'}.
                    Values at 70% confidence or higher replace existing values without individual review.
                  </DialogDescription>
                  <dl className="crm-plain-facts">
                    <dt>Field</dt><dd>{formatHumanLabel(bfOverwrite.field_slug)}</dd>
                    <dt>Records</dt><dd>{BACKFILL_OBJECT_OPTIONS.find(option => option.value === bfOverwrite.object_slug)?.label ?? formatHumanLabel(bfOverwrite.object_slug)}</dd>
                    <dt>Limit</dt><dd>Up to {bfOverwrite.max_records}</dd>
                  </dl></>}
                  <DialogFooter>
                    <Button variant="secondary" onClick={() => {setBfOverwrite(null); setBfMode('propose');}}>Cancel</Button>
                    <Button variant="ink" disabled={!bfOverwrite || bfSubmitting}
                      onClick={() => {if (bfOverwrite) void runBackfill(bfOverwrite);}}>Start and save values</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
              </div>
              </div>
            </section>
          )}
        </div>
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


export function JobFailure({reason}: {reason: string}) {
  return <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem' }}>
    Could not complete this job. {reason}
  </div>;
}
