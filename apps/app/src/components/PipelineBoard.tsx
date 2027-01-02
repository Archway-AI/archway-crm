'use client';

import { WorkDateInput } from './WorkDateInput';
import { Initials } from './Initials';
import { Notice } from './Notice';
import { Disclosure, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { PageActions } from '@archwayai/ui/frame';
import { Button, CardContent, EmptyState, Card, CardHeader, CardTitle, SidePanel, MetricStrip, Tabs, TabsList, TabsTrigger, DataTable, SelectField } from '@archwayai/ui/ui';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Building2,
  Calendar,
  Clock,
  DollarSign,
  ExternalLink,
  GripVertical,
  Kanban,
  List,
  Lock,
  MoreHorizontal,
  Plus,
  Radio,
  Search,
  Settings2,
  ShieldCheck,
  MessageSquare,
  TrendingUp,
  User,
  Users,
  X,
} from 'lucide-react';
import { minorUnitsToMajorString } from '@archwayai/crm-contracts';
import { parseMoneyToCents } from '@/lib/directory-inline-csv';
import { stageAge, pipelineSum, formatTotalsByCurrency, targetShare, stageRule, quarterLabel, percentFromBps, formatCurrencyCents, formatHumanLabel, formatShortDate, formatWorkDate, recordOwnerLabel, type CurrencyTotalsEntry } from '@/lib/format';
import { ensureQuarterInOptions, getCurrentQuarter, getSurroundingQuarters } from '@/lib/quarters';
import { computeDealHealthScore } from '@/lib/deal-health';
import { hasOpenModalDialog, isTypingTarget } from '@/lib/power-user';
import { useCrmStream } from '@/lib/use-crm-stream';
import { CreateRecordDialog } from './CreateRecordDialog';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { DealOutcomeButton, DealOutcomeDialog, resolveClosedDealOutcome } from './DealOutcomeDialog';
import { StaleDealRescueButton } from './DealDeskAutopilotControls';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';

const PipelineBuilderDrawer = dynamic(
  () => import('./PipelineBuilderDrawer').then((m) => m.PipelineBuilderDrawer),
  { ssr: false },
);

interface StageColumn {
  stage: Record<string, unknown>;
  dealCount: number;
  rottingCount?: number;
  rawCents?: number | null;
  weightedCents?: number | null;
  totalsByCurrency?: Record<string, CurrencyTotalsEntry>;
  nextCursor?: string | null;
  hasMore?: boolean;
  deals: Array<Record<string, unknown>>;
}

interface BoardTotals {
  dealCount: number;
  openDealCount?: number;
  rottingCount?: number;
  rawCents?: number | null;
  weightedCents?: number | null;
  currency?: string | null;
  totalsByCurrency?: Record<string, CurrencyTotalsEntry>;
  openTotalsByCurrency?: Record<string, CurrencyTotalsEntry>;
}

interface BoardData {
  source: 'live' | 'preview';
  sqlScopedAggregates?: boolean;
  paginated?: boolean;
  stageLimit?: number;
  sort?: 'amount_desc' | 'updated_desc';
  availableOwners?: string[];
  pipeline: Record<string, unknown>;
  availablePipelines: Array<{ slug: string; name: string; is_default: boolean }>;
  totals?: BoardTotals;
  columns: StageColumn[];
}

function hasKnownDealAmount(deal: Record<string, unknown>): boolean {
  return deal.amount_cents !== undefined && deal.amount_cents !== null && Number.isFinite(Number(deal.amount_cents));
}

export function adjustCurrencyTotals(
  map: Record<string, CurrencyTotalsEntry> | undefined,
  currencyRaw: unknown,
  deltaCount: number,
  deltaRaw: number,
  deltaWeighted: number,
  deltaRotting = 0,
  amountVisible = true,
): Record<string, CurrencyTotalsEntry> | undefined {
  if (!map || !amountVisible) return map;
  const code = typeof currencyRaw === 'string' ? currencyRaw.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(code)) return map;
  const next: Record<string, CurrencyTotalsEntry> = { ...map };
  const cur = next[code] ?? { dealCount: 0, rawCents: 0, weightedCents: 0, rottingCount: 0 };
  const updatedCount = Math.max(0, cur.dealCount + deltaCount);
  const updatedRaw = Math.max(0, cur.rawCents + deltaRaw);
  const updatedWeighted = Math.max(0, cur.weightedCents + deltaWeighted);
  const updatedRotting = Math.max(0, Number(cur.rottingCount ?? 0) + deltaRotting);
  if (updatedCount === 0 && updatedRaw === 0 && updatedWeighted === 0) {
    delete next[code];
  } else {
    next[code] = {
      dealCount: updatedCount,
      rawCents: updatedRaw,
      weightedCents: updatedWeighted,
      ...(cur.rottingCount !== undefined || deltaRotting !== 0 ? { rottingCount: updatedRotting } : {}),
    };
  }
  return next;
}

interface SimulationSummary {
  would_pass: boolean;
  requires_approval: boolean;
  impact: {
    weighted_before_cents?: number;
    weighted_after_cents?: number;
    weighted_delta_cents?: number;
    currency?: string;
  };
  downstream_flows: string[];
  ledger_verdict: { verdict: string; reason?: string; source: string };
  simulation_digest: string;
}

interface GateFeedback {
  kind: 'gate_failed' | 'approval_required';
  dealId: string;
  dealTitle: string;
  deal: Record<string, unknown>;
  targetStageSlug: string;
  targetStage: string;
  message: string;
  violations?: Array<{ code: string; field: string | null; message: string }>;
  simulation?: SimulationSummary;
  approvalRequest?: {
    status: 'pending_approval' | 'approved' | 'error';
    actionId?: string;
    approvalUrl?: string;
    message?: string;
  };
}

function sentenceCase(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}


function readTrimmedString(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function deriveDealNextStep(deal: Record<string, unknown>): string {
  const fields = deal.custom_fields as Record<string, unknown> | undefined;
  const explicit = readTrimmedString(fields?.next_step) || readTrimmedString(deal.next_step);
  if (explicit) return explicit;

  const pendingQuoteRaw = deal.pending_quote ?? fields?.pending_quote;
  const pendingQuoteStatus = readTrimmedString(deal.pending_quote_status ?? fields?.pending_quote_status).toLowerCase();
  const hasPendingQuote =
    Boolean(pendingQuoteRaw) ||
    pendingQuoteStatus === 'draft' ||
    pendingQuoteStatus === 'sent' ||
    pendingQuoteStatus === 'pending_approval';
  if (hasPendingQuote) {
    const quoteTitle =
      (typeof pendingQuoteRaw === 'string' ? pendingQuoteRaw.trim() : '') ||
      readTrimmedString(deal.pending_quote_title ?? fields?.pending_quote_title);
    return quoteTitle ? `Follow up on quote: ${quoteTitle}` : 'Follow up on quote';
  }

  const nextTask = readTrimmedString(deal.next_task_title ?? fields?.next_task_title);
  if (nextTask) return nextTask;

  const nextActivity = readTrimmedString(deal.next_activity_summary ?? fields?.next_activity_summary);
  if (nextActivity) return nextActivity;

  const status = readTrimmedString(deal.status).toLowerCase();
  const closeDate = readTrimmedString(deal.close_date);
  if (closeDate && status !== 'won' && status !== 'lost') {
    const formatted = formatShortDate(closeDate);
    return `Close target ${formatted && formatted !== '—' ? formatted : closeDate}`;
  }

  return 'Schedule next step';
}

function nextStep(deal: Record<string, unknown>) {
  return deriveDealNextStep(deal);
}

function nextStepDue(deal: Record<string, unknown>) {
  const fields = deal.custom_fields as Record<string, unknown> | undefined;
  return formatWorkDate(fields?.next_step_due_at ?? fields?.next_step_due_date ?? deal.next_task_due_at);
}

function nextQuarter(quarter: string) {
  const match = /^(\d{4})-Q([1-4])$/.exec(quarter);
  if (!match) return null;
  const start = new Date(Date.UTC(Number(match[1]), Number(match[2]) * 3, 1));
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 3, 1));
  return {
    label: quarterLabel(`${start.getUTCFullYear()}-Q${start.getUTCMonth() / 3 + 1}`),
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

type PipelineListRow =
  | { kind: 'stage'; column: StageColumn }
  | { kind: 'deal'; column: StageColumn; deal: Record<string, unknown> };

function StageChecklist({ stage, deal }: {
  stage?: Record<string, unknown>;
  deal: Record<string, unknown>;
}) {
  if (!stage) return <p>Winning stage requirements unavailable.</p>;
  const gate = (stage.stage_gate_json ?? {}) as {
    required_fields?: string[];
    required_link_roles?: string[];
    rules?: Array<{ id?: string; message?: string }>;
    requires_approval?: boolean;
  };
  const { required_fields: fields, required_link_roles: roles, rules, requires_approval: approval } = gate;
  if (!fields?.length && !roles?.length && !rules?.length && !approval) {
    return <p>No additional requirements listed for {String(stage.name)}.</p>;
  }
  return <div className="crm-runs">
    {fields?.map(field => {
      const ready = isDealFieldSatisfied(deal, field);
      return <div key={field} className="crm-section-head">
        <label className="crm-panel-buttons">
          <input className="crm-condition" type="checkbox" checked={ready} disabled />
          {field === 'amount_cents' ? 'Deal amount' : sentenceCase(formatHumanLabel(field).toLowerCase())}
        </label>
        <span className="sr-only">{ready ? 'Ready' : 'Missing'}</span>
      </div>;
    })}
    {roles?.map(role => <span key={role}>Check for a linked contact · {formatHumanLabel(role)}</span>)}
    {rules?.map((rule, index) => <span key={rule.id ?? index}>{stageRule(rule.message ?? formatHumanLabel(rule.id ?? 'gate_rule'))}</span>)}
    {approval && <span>Action Ledger approval is required.</span>}
  </div>;
}

function isDealFieldSatisfied(deal: Record<string, unknown>, field: string): boolean {
  const val = deal[field];
  if (val === null || val === undefined) return false;
  if (typeof val === 'number') return val > 0;
  if (typeof val === 'string') return val.trim().length > 0;
  return Boolean(val);
}

function fieldInputMeta(field: string): { label: string; type: 'date' | 'currency' | 'percent' | 'text'; placeholder: string } {
  if (field === 'close_date') {
    return { label: 'Expected close date', type: 'date', placeholder: 'YYYY-MM-DD' };
  }
  if (field === 'amount_cents') {
    return { label: 'Deal amount (USD)', type: 'currency', placeholder: '25000' };
  }
  if (field === 'probability_bps') {
    return { label: 'Win probability (%)', type: 'percent', placeholder: '60' };
  }
  return { label: sentenceCase(formatHumanLabel(field).toLowerCase()), type: 'text', placeholder: `Enter ${formatHumanLabel(field).toLowerCase()}` };
}

interface ForecastPayload {
  fiscal_quarter: string;
  missing_fx_pairs?: string[];
  date_range: { start: string; end: string };
  currency: string;
  totals: {
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    pipeline_cents: number;
    weighted_pipeline_cents: number;
    quota_cents: number;
    manager_commit_cents: number;
    attainment_bps: number | null;
    commit_attainment_bps: number | null;
  };
  reps: Array<{
    owner_id: string;
    owner_name?: string | null;
    quota_cents: number;
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    pipeline_cents: number;
    effective_commit_cents: number;
    attainment_bps: number | null;
    commit_attainment_bps: number | null;
    deal_count: number;
  }>;
}

function DealContacts({id}: {id: string}) {
  const [names, setNames] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/crm/objects/deal/records/' + encodeURIComponent(id) + '/context', {signal: controller.signal})
      .then(async response => {
        const data = await response.json();
        if (!response.ok || !data.ok || !Array.isArray(data.related?.people)) throw Error();
        if (!controller.signal.aborted) setNames(data.related.people.map((person: Record<string,unknown>) =>
          [person.first_name, person.last_name].filter(Boolean).join(' ') || String(person.display_name ?? 'Name unavailable')));
      })
      .catch(() => {if (!controller.signal.aborted) setFailed(true);});
    return () => controller.abort();
  }, [id]);
  return <>{failed ? 'Not known' : names ? names.join(', ') || 'None linked' : 'Loading…'}</>;
}

function forecastOwner(name: string) {
  if (name === 'Assigned owner' || name === 'Unassigned') return name;
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('');
  return <span className="crm-owner crm-forecast-owner"><span aria-hidden="true">{initials}</span><bdi>{name}</bdi></span>;
}

function forecastShare(row: Pick<ForecastPayload['totals'], 'quota_cents' | 'closed_won_cents' | 'commit_cents'>) {
  if (!(row.quota_cents > 0)) return targetShare(row);
  const share = (Number(row.closed_won_cents) + Number(row.commit_cents)) / row.quota_cents;
  return <span className="crm-forecast-share">
    <meter aria-label="Share of target" min={0} max={1} value={Math.max(0, Math.min(share, 1))}/>
    {share < 1 && share >= .995 ? targetShare(row) : Math.round(share * 100) + "%"}
  </span>;
}

export function PipelineBoard({ initialBoard }: { initialBoard: BoardData }) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<'board' | 'list' | 'forecast'>('board');
  const [owner, setOwner] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [rottingOnly, setRottingOnly] = useState(false);
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null);
  const [kbdDealId, setKbdDealId] = useState<string | null>(null);
  const [forecastQuarter, setForecastQuarter] = useState<string>(() => getCurrentQuarter());
  const [forecast, setForecast] = useState<ForecastPayload | null>(null);
  const [forecastError, setForecastError] = useState('');
  const [forecastAttempt, setForecastAttempt] = useState(0);
  const [loadingForecast, setLoadingForecast] = useState(false);
  const [columns, setColumns] = useState<StageColumn[]>(initialBoard.columns);
  const [boardTotals, setBoardTotals] = useState<BoardTotals | undefined>(initialBoard.totals);
  const [availableOwners, setAvailableOwners] = useState<string[]>(initialBoard.availableOwners ?? []);
  const [boardSort, setBoardSort] = useState<'amount_desc' | 'updated_desc'>(initialBoard.sort ?? 'amount_desc');
  const [loadingStages, setLoadingStages] = useState<Record<string, boolean>>({});
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [filterRefreshNonce, setFilterRefreshNonce] = useState(0);
  const hasServerFilterFetchedRef = useRef(false);
  const [feedback, setFeedback] = useState<GateFeedback | null>(null);
  const [remediateValues, setRemediateValues] = useState<Record<string, string>>({});
  const [remediating, setRemediating] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [requestingApproval, setRequestingApproval] = useState(false);
  const [busyDealId, setBusyDealId] = useState<string | null>(null);
  const [draggingDealId, setDraggingDealId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);

  const [createDealOpen, setCreateDealOpen] = useState(false);
  const [createTargetStage, setCreateTargetStage] = useState<string | null>(null);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderView, setBuilderView] = useState<'customize' | 'create'>('customize');
  const [outcomePrompt, setOutcomePrompt] = useState<{
    dealId: string;
    dealTitle: string;
    amount?: string;
    defaultOutcome: 'won' | 'lost';
    existingCustomFields?: Record<string, unknown>;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshBoardData = useCallback(() => {
    if (hasServerFilterFetchedRef.current) {
      setFilterRefreshNonce((n) => n + 1);
    } else {
      router.refresh();
    }
  }, [router]);

  useEffect(() => {
    if (hasServerFilterFetchedRef.current) return;
    setColumns(initialBoard.columns);
    setBoardTotals(initialBoard.totals);
    setAvailableOwners(initialBoard.availableOwners ?? []);
    setBoardSort(initialBoard.sort ?? 'amount_desc');
  }, [initialBoard.columns, initialBoard.totals, initialBoard.availableOwners, initialBoard.sort]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearchQuery(searchQuery), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const isPaginatedServerBoard = Boolean(
    initialBoard.source === 'live' &&
      (initialBoard.paginated || initialBoard.columns.some((col) => Boolean(col.hasMore))),
  );

  useEffect(() => {
    const trimmedQ = debouncedSearchQuery.trim();
    const hasFilter = Boolean(owner || trimmedQ || rottingOnly);
    if (!isPaginatedServerBoard && !hasServerFilterFetchedRef.current) return;
    if (!hasFilter && !hasServerFilterFetchedRef.current) return;
    hasServerFilterFetchedRef.current = hasFilter;

    const controller = new AbortController();
    const pipelineSlug = String(initialBoard.pipeline.slug ?? '');
    const qs = new URLSearchParams({ stage_limit: '25', sort: boardSort });
    if (owner) qs.set('owner_id', owner);
    if (trimmedQ) qs.set('q', trimmedQ);
    if (rottingOnly) qs.set('rotting_only', 'true');
    const url = pipelineSlug
      ? `/api/crm/pipelines/${encodeURIComponent(pipelineSlug)}/board?${qs.toString()}`
      : `/api/crm/pipelines/board?${qs.toString()}`;

    setLoadingBoard(true);
    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          ok?: boolean;
          columns?: StageColumn[];
          totals?: BoardTotals;
          availableOwners?: string[];
          sort?: 'amount_desc' | 'updated_desc';
        };
        if (controller.signal.aborted || !json.ok || !Array.isArray(json.columns)) return;
        setColumns(json.columns);
        if (json.totals) setBoardTotals(json.totals);
        if (Array.isArray(json.availableOwners) && json.availableOwners.length > 0) {
          setAvailableOwners(json.availableOwners);
        }
        if (json.sort === 'amount_desc' || json.sort === 'updated_desc') {
          setBoardSort(json.sort);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setLoadingBoard(false);
      });

    return () => controller.abort();
  }, [boardSort, debouncedSearchQuery, filterRefreshNonce, initialBoard.pipeline.slug, isPaginatedServerBoard, owner, rottingOnly]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (viewMode !== 'forecast') return;
    let cancelled = false;
    setLoadingForecast(true);
    setForecast(null);
    setForecastError('');
    const pipelineSlug = String(initialBoard.pipeline.slug ?? '');
    const qs = new URLSearchParams({ quarter: forecastQuarter });
    if (pipelineSlug) qs.set('pipeline', pipelineSlug);
    fetch(`/api/crm/forecast?${qs.toString()}`)
      .then(async response => {
        if (cancelled) return;
        if ([401,403].includes(response.status)) {
          setForecastError('You don’t have access to this forecast.');
          return;
        }
        const result = await response.json();
        if (!response.ok || !result.ok || !result.forecast?.totals || !Array.isArray(result.forecast.reps)) throw Error();
        if (!cancelled) setForecast(result.forecast);
      })
      .catch(() => { if (!cancelled) setForecastError('Could not load the forecast.'); })
      .finally(() => { if (!cancelled) setLoadingForecast(false); });
    return () => {
      cancelled = true;
    };
  }, [viewMode, forecastQuarter, forecastAttempt, initialBoard.pipeline.slug]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  const stream = useCrmStream({
    enabled: initialBoard.source === 'live',
    onEvent: () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => refreshBoardData(), 300);
    },
  });

  const [cardMenuId, setCardMenuId] = useState<string | null>(null);
  const stageList = useMemo(
    () =>
      columns.map((c) => ({
        slug: String(c.stage.slug),
        name: String(c.stage.name),
        probabilityBps: Number(c.stage.probability_bps ?? 0),
        stageCategory: String(c.stage.stage_category ?? 'open'),
      })),
    [columns],
  );

  const pipelineOptions = useMemo<CrmSelectOption[]>(
    () =>
      initialBoard.availablePipelines.map((p) => ({
        value: p.slug,
        label: p.name,
        hint: p.is_default ? 'Default' : undefined,
      })),
    [initialBoard.availablePipelines],
  );

  const stageSelectOptions = useMemo<CrmSelectOption[]>(
    () => stageList.map((s) => ({ value: s.slug, label: s.name })),
    [stageList],
  );

  const forecastQuarterOptions = useMemo<CrmSelectOption[]>(() => {
    const quarters = ensureQuarterInOptions(getSurroundingQuarters(getCurrentQuarter(), 4, 4), forecastQuarter);
    return quarters.map((q) => ({ value: q, label: quarterLabel(q) }));
  }, [forecastQuarter]);

  const dialogStageList = useMemo(() => {
    if (!createTargetStage) return stageList;
    const target = stageList.find((s) => s.slug === createTargetStage);
    if (!target) return stageList;
    return [target, ...stageList.filter((s) => s.slug !== createTargetStage)];
  }, [stageList, createTargetStage]);

  const stageNameOf = (slug: string) =>
    stageList.find((s) => s.slug === slug)?.name ?? formatHumanLabel(slug);

  const applyOptimisticStageMove = (
    deal: Record<string, unknown>,
    targetStageSlug: string,
    extraPatch: Record<string, unknown> = {},
  ) => {
    const dealId = String(deal.id);
    const sourceStageSlug = String(deal.stage_slug ?? '');
    const targetMeta = stageList.find((s) => s.slug === targetStageSlug);
    const oldAmountVisible = hasKnownDealAmount(deal);
    const oldAmount = oldAmountVisible ? Number(deal.amount_cents) : 0;
    const oldWeighted = Number(deal.weighted_cents ?? 0);
    const oldCcy = deal.currency;
    const oldStatus = String(deal.status ?? 'open');
    const wasRotting = Boolean(deal.is_rotting);
    const newAmountVisible =
      extraPatch.amount_cents !== undefined
        ? extraPatch.amount_cents !== null && Number.isFinite(Number(extraPatch.amount_cents))
        : oldAmountVisible;
    const mergedAmount = newAmountVisible
      ? Number(extraPatch.amount_cents !== undefined ? extraPatch.amount_cents : deal.amount_cents)
      : 0;
    const newCcy = extraPatch.currency !== undefined ? extraPatch.currency : oldCcy;
    let mergedProb: number;
    let weightedCents: number;
    let nextStatus = oldStatus;
    if (targetMeta?.stageCategory === 'lost') {
      mergedProb = 0;
      weightedCents = 0;
      nextStatus = 'lost';
    } else if (targetMeta?.stageCategory === 'won') {
      mergedProb = 10000;
      weightedCents = mergedAmount;
      nextStatus = 'won';
    } else {
      mergedProb =
        extraPatch.probability_bps !== undefined
          ? Number(extraPatch.probability_bps)
          : targetMeta?.probabilityBps ?? Number(deal.probability_bps ?? 0);
      weightedCents = Math.round((mergedAmount * mergedProb) / 10000);
      nextStatus = 'open';
    }
    const updatedDeal: Record<string, unknown> = {
      ...deal,
      ...extraPatch,
      stage_slug: targetStageSlug,
      status: nextStatus,
      probability_bps: mergedProb,
      days_in_stage: 0,
      is_rotting: false,
      weighted_cents: weightedCents,
    };

    setColumns((prev) =>
      prev.map((col) => {
        const stSlug = String(col.stage.slug);
        const hadDeal = col.deals.some((d) => String(d.id) === dealId);
        const filtered = col.deals.filter((d) => String(d.id) !== dealId);
        if (stSlug === sourceStageSlug && stSlug === targetStageSlug) {
          const nextDeals = [updatedDeal, ...filtered];
          const dec = adjustCurrencyTotals(col.totalsByCurrency, oldCcy, -1, -oldAmount, -oldWeighted, wasRotting ? -1 : 0, oldAmountVisible);
          const inc = adjustCurrencyTotals(dec, newCcy, 1, mergedAmount, weightedCents, 0, newAmountVisible);
          return {
            ...col,
            rottingCount: col.rottingCount !== undefined ? Math.max(0, col.rottingCount - (wasRotting ? 1 : 0)) : undefined,
            totalsByCurrency: inc,
            deals: nextDeals,
          };
        }
        if (stSlug === sourceStageSlug) {
          return {
            ...col,
            dealCount: Math.max(0, col.dealCount - (hadDeal ? 1 : 0)),
            rottingCount: col.rottingCount !== undefined ? Math.max(0, col.rottingCount - (wasRotting ? 1 : 0)) : undefined,
            totalsByCurrency: hadDeal
              ? adjustCurrencyTotals(col.totalsByCurrency, oldCcy, -1, -oldAmount, -oldWeighted, wasRotting ? -1 : 0, oldAmountVisible)
              : col.totalsByCurrency,
            deals: filtered,
          };
        }
        if (stSlug === targetStageSlug) {
          const nextDeals = [updatedDeal, ...filtered];
          return {
            ...col,
            dealCount: col.dealCount + (hadDeal ? 0 : 1),
            totalsByCurrency: adjustCurrencyTotals(col.totalsByCurrency, newCcy, hadDeal ? 0 : 1, mergedAmount, weightedCents, 0, newAmountVisible),
            deals: nextDeals,
          };
        }
        return col;
      }),
    );

    setBoardTotals((prev) => {
      if (!prev) return prev;
      const nextTotalsByCurrency = adjustCurrencyTotals(
        adjustCurrencyTotals(prev.totalsByCurrency, oldCcy, -1, -oldAmount, -oldWeighted, wasRotting ? -1 : 0, oldAmountVisible),
        newCcy,
        1,
        mergedAmount,
        weightedCents,
        0,
        newAmountVisible,
      );
      let nextOpenTotals = prev.openTotalsByCurrency;
      let openCountDelta = 0;
      if (oldStatus === 'open') {
        nextOpenTotals = adjustCurrencyTotals(nextOpenTotals, oldCcy, -1, -oldAmount, -oldWeighted, wasRotting ? -1 : 0, oldAmountVisible);
        openCountDelta -= 1;
      }
      if (nextStatus === 'open') {
        nextOpenTotals = adjustCurrencyTotals(nextOpenTotals, newCcy, 1, mergedAmount, weightedCents, 0, newAmountVisible);
        openCountDelta += 1;
      }
      return {
        ...prev,
        openDealCount: prev.openDealCount !== undefined ? Math.max(0, prev.openDealCount + openCountDelta) : undefined,
        rottingCount: prev.rottingCount !== undefined ? Math.max(0, prev.rottingCount - (wasRotting ? 1 : 0)) : undefined,
        totalsByCurrency: nextTotalsByCurrency,
        openTotalsByCurrency: nextOpenTotals,
      };
    });

    if (initialBoard.source === 'live') {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => refreshBoardData(), 400);
    }
  };

  const handleLoadMoreStage = async (col: StageColumn) => {
    const stageSlug = String(col.stage.slug ?? '');
    if (!stageSlug || !col.nextCursor || loadingStages[stageSlug]) return;
    setLoadingStages((prev) => ({ ...prev, [stageSlug]: true }));
    try {
      const pipelineSlug = String(initialBoard.pipeline.slug ?? '');
      const qs = new URLSearchParams({
        cursor: col.nextCursor,
        limit: '25',
        sort: boardSort,
      });
      if (owner) qs.set('owner_id', owner);
      if (debouncedSearchQuery.trim()) qs.set('q', debouncedSearchQuery.trim());
      if (rottingOnly) qs.set('rotting_only', 'true');
      const res = await fetch(
        `/api/crm/pipelines/${encodeURIComponent(pipelineSlug)}/stages/${encodeURIComponent(stageSlug)}/deals?${qs.toString()}`,
      );
      if (!res.ok) return;
      const json = (await res.json()) as {
        ok?: boolean;
        deals?: Array<Record<string, unknown>>;
        next_cursor?: string | null;
        has_more?: boolean;
      };
      if (!json.ok || !Array.isArray(json.deals)) return;
      setColumns((prev) =>
        prev.map((c) => {
          if (String(c.stage.slug) !== stageSlug) return c;
          const seen = new Set(c.deals.map((d) => String(d.id)));
          const appended = json.deals!.filter((d) => !seen.has(String(d.id)));
          return {
            ...c,
            deals: [...c.deals, ...appended],
            nextCursor: json.next_cursor ?? null,
            hasMore: Boolean(json.has_more),
          };
        }),
      );
    } catch {
      // keep existing deals intact on transient network failure
    } finally {
      setLoadingStages((prev) => ({ ...prev, [stageSlug]: false }));
    }
  };

  const seedRemediationDefaults = (
    deal: Record<string, unknown>,
    violations?: Array<{ code: string; field: string | null; message: string }>,
  ) => {
    const defaults: Record<string, string> = {};
    for (const v of violations ?? []) {
      if (!v.field) continue;
      if (v.field === 'close_date') {
        const existing = deal.close_date ? String(deal.close_date).slice(0, 10) : '';
        defaults[v.field] = existing || new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      } else if (v.field === 'amount_cents') {
        const cents = Number(deal.amount_cents ?? 0);
        const dealCcy = typeof deal.currency === 'string' && deal.currency.trim() ? deal.currency.trim() : undefined;
        defaults[v.field] = cents > 0 ? minorUnitsToMajorString(cents, dealCcy) : '';
      } else if (v.field === 'probability_bps') {
        const bps = Number(deal.probability_bps ?? 0);
        defaults[v.field] = bps > 0 ? String(Math.round(bps / 100)) : '';
      } else {
        defaults[v.field] = deal[v.field] ? String(deal[v.field]) : '';
      }
    }
    setRemediateValues(defaults);
  };

  const moveDealStage = async (
    deal: Record<string, unknown>,
    targetStageSlug: string,
    extraPatch: Record<string, unknown> = {},
  ) => {
    const dealId = String(deal.id);
    if (String(deal.stage_slug) === targetStageSlug && Object.keys(extraPatch).length === 0) return;
    setBusyDealId(dealId);
    if (Object.keys(extraPatch).length === 0) {
      setFeedback(null);
    }

    try {
      const res = await fetch(`/api/crm/objects/deal/records/${encodeURIComponent(dealId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...extraPatch, stage_slug: targetStageSlug }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        record?: Record<string, unknown>;
        error?: {
          code?: string;
          message?: string;
          details?: { violations?: Array<{ code: string; field: string | null; message: string }> };
        };
      };

      if (!res.ok || !json.ok || !json.record || json.record.stage_slug !== targetStageSlug) {
        setSelectedDealId(null);
        const violations = json.error?.details?.violations;
        const mergedDeal = { ...deal, ...extraPatch };
        setFeedback({
          kind: ['APPROVAL_REQUIRED', 'WARRANT_REQUIRED'].includes(json.error?.code ?? '') ? 'approval_required' : 'gate_failed',
          dealId,
          dealTitle: String(deal.title),
          deal: mergedDeal,
          targetStageSlug,
          targetStage: stageNameOf(targetStageSlug),
          message: res.status === 403 && !['APPROVAL_REQUIRED','WARRANT_REQUIRED'].includes(json.error?.code ?? '')
            ? 'You don’t have access to change this stage.'
            : json.error?.message?.replace(/warrants?/gi, 'approval') ?? 'The stage change was not confirmed.',
          violations,
        });
        seedRemediationDefaults(mergedDeal, violations);
        return;
      }

      setSelectedDealId(null);
      setFeedback(null);
      setRemediateValues({});
      applyOptimisticStageMove(deal, targetStageSlug, { ...extraPatch, ...(json.record ?? {}) });
      const outcome = resolveClosedDealOutcome(json.record);
      if (outcome) {
        setOutcomePrompt({
          dealId,
          dealTitle: [deal.company_name, deal.title ?? 'Deal'].filter(Boolean).join(', '),
          defaultOutcome: outcome,
          existingCustomFields: ((json.record?.custom_fields ?? deal.custom_fields) as Record<string, unknown> | undefined) ?? undefined,
        });
      }
    } catch {
      setFeedback({ kind:'gate_failed', dealId, dealTitle:String(deal.title), deal, targetStageSlug,
        targetStage:stageNameOf(targetStageSlug), message:'Could not confirm this change. Check the deal before retrying.' });
    } finally {
      setBusyDealId(null);
    }
  };

  const handleInlineRemediate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedback) return;
    const missingFields = Array.from(
      new Set((feedback.violations ?? []).map((v) => v.field).filter((f): f is string => Boolean(f))),
    );
    const patch: Record<string, unknown> = {};
    const dealCcy =
      typeof feedback.deal.currency === 'string' && feedback.deal.currency.trim()
        ? feedback.deal.currency.trim()
        : undefined;
    for (const field of missingFields) {
      const raw = (remediateValues[field] ?? '').trim();
      if (!raw) continue;
      if (field === 'amount_cents') {
        const money = parseMoneyToCents(raw, dealCcy);
        if (money.ok) patch.amount_cents = money.cents;
      } else if (field === 'probability_bps') {
        const pct = Number(raw);
        if (!Number.isNaN(pct)) patch.probability_bps = Math.round(pct * 100);
      } else {
        patch[field] = raw;
      }
    }
    setRemediating(true);
    try {
      await moveDealStage(feedback.deal, feedback.targetStageSlug, patch);
    } finally {
      setRemediating(false);
    }
  };

  const handleSimulateMove = async () => {
    if (!feedback || simulating) return;
    setSimulating(true);
    try {
      const patch: Record<string, unknown> = {};
      const dealCcy =
        typeof feedback.deal.currency === 'string' && feedback.deal.currency.trim()
          ? feedback.deal.currency.trim()
          : undefined;
      for (const [field, raw] of Object.entries(remediateValues)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (field === 'amount_cents') {
          const money = parseMoneyToCents(trimmed, dealCcy);
          if (money.ok) patch.amount_cents = money.cents;
        } else if (field === 'probability_bps') {
          const p = Number(trimmed);
          if (!Number.isNaN(p)) patch.probability_bps = Math.round(p * 100);
        } else {
          patch[field] = trimmed;
        }
      }
      const res = await fetch('/api/crm/agents/simulate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'stage_move',
          deal_id: feedback.dealId,
          target_stage: feedback.targetStageSlug,
          patch,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; simulation?: SimulationSummary };
      if (res.ok && json.ok && json.simulation) {
        setFeedback((prev) => (prev ? { ...prev, simulation: json.simulation } : null));
      }
    } finally {
      setSimulating(false);
    }
  };

  const handleRequestStageApproval = async () => {
    if (!feedback || requestingApproval) return;
    setRequestingApproval(true);
    try {
      const res = await fetch(
        `/api/crm/deals/${encodeURIComponent(feedback.dealId)}/request-stage-approval`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target_stage: feedback.targetStageSlug }),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        status?: string;
        actionId?: string;
        approvalUrl?: string;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !(json.status === 'pending_approval' ||
        (json.status === 'approved' && json.record?.stage_slug === feedback.targetStageSlug))) {
        setFeedback((prev) =>
          prev
            ? {
                ...prev,
                approvalRequest: {
                  status: 'error',
                  message: json.error?.message ?? `Approval request failed (${res.status})`,
                },
              }
            : null,
        );
        return;
      }
      if (json.status === 'approved') {
        applyOptimisticStageMove(feedback.deal, feedback.targetStageSlug, json.record ?? {});
        setFeedback(null);
        return;
      }
      setFeedback((prev) =>
        prev
          ? {
              ...prev,
              approvalRequest: {
                status: 'pending_approval',
                actionId: json.actionId,
                approvalUrl: json.approvalUrl,
              },
            }
          : null,
      );
    } catch {
      setFeedback((prev) =>
        prev
          ? {
              ...prev,
              approvalRequest: {
                status: 'error',
                message: 'Could not reach Archway CRM API to request approval.',
              },
            }
          : null,
      );
    } finally {
      setRequestingApproval(false);
    }
  };

  const allDeals = useMemo(() => columns.flatMap((c) => c.deals), [columns]);
  const ownerNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const deal of allDeals) {
      if (typeof deal.owner_id !== 'string' || !deal.owner_id) continue;
      const label = recordOwnerLabel(deal.owner_id, deal.owner_name);
      if (label !== 'Assigned owner' && label !== 'Unassigned') names.set(deal.owner_id, label);
    }
    for (const ownerId of availableOwners) {
      if (!ownerId || names.has(ownerId)) continue;
      const label = recordOwnerLabel(ownerId, undefined);
      names.set(ownerId, label === 'Assigned owner' || label === 'Unassigned' ? ownerId : label);
    }
    return names;
  }, [allDeals, availableOwners]);
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const hasOwnerFilter = Boolean(owner && (ownerNames.has(owner) || allDeals.some((deal) => deal.owner_id === owner)));
  const hasBoardFilters = Boolean(normalizedSearch || rottingOnly || hasOwnerFilter);
  const useLocalFiltering = !isPaginatedServerBoard || searchQuery !== debouncedSearchQuery;
  const useServerTotals = Boolean(boardTotals?.openTotalsByCurrency) && !(useLocalFiltering && hasBoardFilters);
  const rottingCount = useMemo(() => {
    if (!useLocalFiltering && boardTotals?.rottingCount !== undefined) {
      return boardTotals.rottingCount;
    }
    if (!hasBoardFilters && boardTotals?.rottingCount !== undefined) {
      return boardTotals.rottingCount;
    }
    return allDeals.filter((d) => Boolean(d.is_rotting)).length;
  }, [allDeals, boardTotals?.rottingCount, hasBoardFilters, useLocalFiltering]);
  const visibleColumns = useMemo(() => {
    if (!useLocalFiltering || !hasBoardFilters) return columns;
    const filterByOwner = Boolean(owner && (ownerNames.has(owner) || allDeals.some((deal) => deal.owner_id === owner)));
    if (!filterByOwner && !normalizedSearch && !rottingOnly) return columns;
    return columns.map((column) => {
      const deals = column.deals.filter((deal) => {
        if (filterByOwner && deal.owner_id !== owner) return false;
        if (rottingOnly && !deal.is_rotting) return false;
        if (normalizedSearch) {
          const title = String(deal.title ?? '').toLowerCase();
          const company = String(deal.company_name ?? '').toLowerCase();
          if (!title.includes(normalizedSearch) && !company.includes(normalizedSearch)) return false;
        }
        return true;
      });
      return { ...column, deals, dealCount: deals.length, hasMore: false, nextCursor: null };
    });
  }, [allDeals, columns, hasBoardFilters, normalizedSearch, owner, ownerNames, rottingOnly, useLocalFiltering]);
  const visibleDealCount = useMemo(
    () => visibleColumns.reduce((sum, col) => sum + col.deals.length, 0),
    [visibleColumns],
  );
  const dealIds = useMemo(() => visibleColumns.flatMap(column => column.deals.map(deal => String(deal.id))), [visibleColumns]);
  const selectedDeal = allDeals.find((d) => String(d.id) === selectedDealId) ?? null;
  const activeSelectedDealId = selectedDeal ? String(selectedDeal.id) : null;
  const activeKbdDealId = kbdDealId && dealIds.includes(kbdDealId) ? kbdDealId : null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (builderOpen || createDealOpen || menuOpen || hasOpenModalDialog() || document.querySelector('.crm-record-form, .crm-deal-menu[data-state="open"]')) return;

      if (isTypingTarget(e.target)) return;

      const key = e.key;
      const lower = key.toLowerCase();

      if (key === '1') {
        if (e.repeat) return;
        e.preventDefault();
        setSelectedDealId(null);
        setViewMode('board');
        return;
      }
      if (key === '2') {
        if (e.repeat) return;
        e.preventDefault();
        if (activeKbdDealId) setSelectedDealId(activeKbdDealId);
        setViewMode('list');
        return;
      }
      if (key === '3') {
        if (e.repeat) return;
        e.preventDefault();
        setViewMode('forecast');
        return;
      }
      if (lower === 'c') {
        if (e.repeat) return;
        e.preventDefault();
        setCreateTargetStage(null);
        setCreateDealOpen(true);
        return;
      }

      if (viewMode !== 'board' && viewMode !== 'list') return;

      if (lower === 'j' || lower === 'k') {
        if (dealIds.length === 0) return;
        e.preventDefault();
        const dir = lower === 'j' ? 1 : -1;
        const currentId = viewMode === 'list' ? (activeKbdDealId ?? activeSelectedDealId) : activeKbdDealId;
        const currentIdx = currentId ? dealIds.indexOf(currentId) : -1;
        const nextIdx =
          currentIdx < 0
            ? dir > 0
              ? 0
              : dealIds.length - 1
            : Math.max(0, Math.min(dealIds.length - 1, currentIdx + dir));
        const nextId = dealIds[nextIdx];
        if (!nextId) return;
        if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
          document.activeElement.blur();
        }
        setKbdDealId(nextId);
        if (viewMode === 'list') {
          setSelectedDealId(nextId);
        }
        return;
      }

      if ((key === '[' || key === ']') && !e.repeat) {
        const activeId = viewMode === 'list' ? (activeKbdDealId ?? activeSelectedDealId) : activeKbdDealId;
        if (!activeId) return;
        const dealObj = allDeals.find((d) => String(d.id) === activeId);
        if (!dealObj || busyDealId === activeId) return;
        const currentStageSlug = String(dealObj.stage_slug ?? '');
        const stageIdx = stageList.findIndex((s) => s.slug === currentStageSlug);
        if (stageIdx < 0) return;
        const targetStage = stageList[key === ']' ? stageIdx + 1 : stageIdx - 1];
        if (!targetStage) return;
        e.preventDefault();
        void moveDealStage(dealObj, targetStage.slug);
        return;
      }

      if (key === 'Enter') {
        if (e.repeat) return;
        if (e.target instanceof Element && e.target.closest('a, button, [role="button"], [role="menuitem"], [role="tab"]')) return;
        const activeId = viewMode === 'list' ? (activeKbdDealId ?? activeSelectedDealId) : activeKbdDealId;
        if (!activeId) return;
        e.preventDefault();
        router.push(`/records/deal/${encodeURIComponent(activeId)}`);
        return;
      }

      if (key === 'Escape' && activeKbdDealId) {
        setKbdDealId(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeKbdDealId,
    activeSelectedDealId,
    allDeals,
    builderOpen,
    busyDealId,
    createDealOpen,
    dealIds,
    menuOpen,
    router,
    stageList,
    viewMode,
  ]);

  useEffect(() => {
    if (!activeKbdDealId || (viewMode !== 'board' && viewMode !== 'list')) return;
    document
      .querySelector('[data-kbd-active="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }, [activeKbdDealId, viewMode]);

  const handleStageChange = (deal: Record<string, unknown>, nextSlug: string) => {
    void moveDealStage(deal, nextSlug);
  };
  const ownerOptions = [...ownerNames]
    .map(([value,label]) => ({value,label})).sort((a,b) => a.label.localeCompare(b.label));
  const openDeals = visibleColumns.flatMap(column => column.deals)
    .filter(deal => deal.status === 'open');
  const metricOpenCount = useServerTotals && boardTotals?.openDealCount !== undefined
    ? boardTotals.openDealCount
    : openDeals.length;
  const metricOpenAmount = useServerTotals
    ? formatTotalsByCurrency(boardTotals?.openTotalsByCurrency, 'rawCents')
    : pipelineSum(openDeals, 'amount_cents');
  const metricWeightedAmount = useServerTotals
    ? formatTotalsByCurrency(boardTotals?.openTotalsByCurrency, 'weightedCents')
    : pipelineSum(openDeals, 'weighted_cents');
  const listRows = visibleColumns.flatMap<PipelineListRow>(column => column.deals.length ? [
    ...(outcomePrompt ? [] : [{ kind: 'stage' as const, column }]),
    ...column.deals.map(deal => ({ kind: 'deal' as const, column, deal })),
  ] : []);
  const followingQuarter = nextQuarter(forecastQuarter);
  const closingNextQuarter = followingQuarter ? openDeals.filter(deal =>
    typeof deal.close_date === 'string' &&
    deal.close_date >= followingQuarter.start && deal.close_date < followingQuarter.end,
  ).sort((a,b) => String(a.close_date).localeCompare(String(b.close_date))) : [];
  const pipelineName = String(initialBoard.pipeline.name);
  const forecastOwnerId = ownerNames.has(owner) ? owner : '';
  const reps = forecast?.reps.filter(rep => !forecastOwnerId || rep.owner_id === forecastOwnerId) ?? [];

  const pipelineMenu = (
          <div className="crm-menu-anchor" ref={menuRef}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              style={{ padding: '0.25rem 0.4375rem' }}
              aria-label="More pipeline actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={15} />
            </button>
            {menuOpen && (
              <div className="crm-menu-popover" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="crm-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setBuilderView('create');
                    setBuilderOpen(true);
                  }}
                >
                  <Plus size={13} /> New pipeline
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="crm-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    dispatchRevenueAgentAsk({
                      question: 'Which deals are most likely to slip this month?',
                      routeContext: '/pipeline',
                    });
                  }}
                >
                  <MessageSquare size={13} /> Ask Assistant about slipping deals
                </button>
                <Link href="/reports?tab=attribution" role="menuitem" className="crm-menu-item"
                  onClick={() => setMenuOpen(false)}>View attribution in Reports</Link>
                <div className="crm-menu-divider" role="separator" />
                <Link
                  href="/directory/deal"
                  role="menuitem"
                  className="crm-menu-item"
                  onClick={() => setMenuOpen(false)}
                >
                  <ArrowUpRight size={13} /> View all in Directory
                </Link>
                {allDeals.length > 0 && (viewMode === 'board' || viewMode === 'list') && (
                  <Disclosure summary="Keyboard shortcuts">
                    <div className="crm-runs">
                      <span>J / K · Select deal</span>
                      <span>[ / ] · Move stage</span>
                      <span>Enter · Open</span>
                      <span>1 / 2 / 3 · Change view</span>
                      <span>C · New deal</span>
                    </div>
                  </Disclosure>
                )}
              </div>
            )}
          </div>
  );
  return (
    <div className="crm-page crm-page-wide">
      <PageActions titleBadge={ownerOptions.length > 0 && <CrmSelect ariaLabel="Owner" prefix="Owner" size="sm" className={selectedDeal || createDealOpen || viewMode === 'forecast' ? "crm-filter-select crm-preview-owner" : "crm-filter-select crm-board-owner"}
        value={ownerNames.has(owner) ? owner : ''} options={[{value:'',label:'Everyone'}, ...ownerOptions]}
        onChange={value => {setOwner(value); setSelectedDealId(null);}}/>}>
        {viewMode === 'forecast' && pipelineMenu}
        {(builderOpen || selectedDeal || viewMode === 'forecast') && <Button size="sm" variant="secondary" onClick={() => {
          router.push(`/pipeline/stages?pipeline=${encodeURIComponent(String(initialBoard.pipeline.slug))}`);
        }}>Edit stages</Button>}
        <Button variant={cardMenuId || builderOpen || createDealOpen || selectedDeal || outcomePrompt || feedback ? 'secondary' : 'ink'} onClick={() => { setSelectedDealId(null); setCreateTargetStage(null); setCreateDealOpen(true); }}>New deal</Button>
      </PageActions>
      {(!selectedDeal || outcomePrompt) && <MetricStrip className="crm-pipeline-totals" data-outcome={Boolean(outcomePrompt)} data-forecast={viewMode === 'forecast'} label="Pipeline totals" items={[
        {label:'Open deals',value:metricOpenAmount, delta: metricOpenCount + (metricOpenCount === 1 ? ' deal' : ' deals')},
        {label:'Expected',value:metricWeightedAmount,
          delta:'Each deal times its chance to win'},
      ]} />}
      <div className="crm-pipeline-toolbar">
        <Tabs value={viewMode} onValueChange={value => {
          if (value === 'list' && activeKbdDealId) setSelectedDealId(activeKbdDealId);
          if (value !== 'list') setSelectedDealId(null);
          setViewMode(value as typeof viewMode);
        }}>
          <TabsList variant="page" aria-label="Pipeline view mode">
            <TabsTrigger value="board">Board</TabsTrigger>
            <TabsTrigger value="list">List</TabsTrigger>
            <TabsTrigger value="forecast">Forecast</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="crm-pipeline-toolbar-right" hidden={Boolean(selectedDeal || feedback)}>
          {initialBoard.source === 'live' &&
              (stream.connected ? (
                <span
                  className="crm-live-dot"
                  title="Live updates connected"
                  aria-label="Live updates connected"
                />
              ) : (
                <span
                  className="crm-pill crm-pill-warn"
                  style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                  title="Reconnecting to live updates"
                >
                  <span className="crm-live-dot crm-live-dot-warn" aria-hidden="true" />
                  Reconnecting
                </span>
              ))}
          {viewMode !== 'forecast' && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <Search size={13} aria-hidden="true" style={{ position: 'absolute', left: '0.5rem', color: 'var(--ds-muted)', pointerEvents: 'none' }} />
                <input
                  type="search"
                  aria-label="Filter deals"
                  className="crm-input"
                  placeholder="Filter deals or companies..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    minHeight: 'var(--crm-ctrl-sm)',
                    paddingLeft: '1.625rem',
                    paddingRight: searchQuery ? '1.5rem' : '0.5rem',
                    width: '13rem',
                    fontSize: '0.8125rem',
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear deal search"
                    onClick={() => setSearchQuery('')}
                    style={{
                      position: 'absolute',
                      right: '0.3125rem',
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--ds-muted)',
                      cursor: 'pointer',
                      padding: '0.125rem',
                      display: 'inline-flex',
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="crm-chip-toggle"
                aria-pressed={rottingOnly}
                data-active={rottingOnly ? 'true' : undefined}
                onClick={() => setRottingOnly((prev) => !prev)}
              >
                Rotting only{rottingCount > 0 ? ` (${rottingCount})` : ''}
              </button>
            </div>
          )}
          {viewMode !== 'forecast' && <CrmSelect ariaLabel="Select pipeline" prefix="Pipeline"
            className="crm-filter-select" size="sm" value={String(initialBoard.pipeline.slug)}
            options={pipelineOptions} onChange={val => router.push(`/pipeline?pipeline=${encodeURIComponent(val)}`)}
          />}
          {!builderOpen && !selectedDeal && viewMode !== 'forecast' && <Button size="sm" variant="secondary" onClick={() => {
            router.push(`/pipeline/stages?pipeline=${encodeURIComponent(String(initialBoard.pipeline.slug))}`);
          }}>Edit stages</Button>}

          {viewMode !== 'forecast' && pipelineMenu}

        </div>
      </div>

      {stream.lastToast && (
        <div className="crm-redirect-banner" role="status">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Radio size={14} style={{ color: 'var(--ds-info)' }} />
            <span>{stream.lastToast}</span>
          </span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={stream.clearToast}>
            Dismiss
          </button>
        </div>
      )}

      {/* Structured Stage remediation callout or Action Ledger approval prompt */}
      {feedback && (() => {
        const missingFields = Array.from(
          new Set((feedback.violations ?? []).map((v) => v.field).filter((f): f is string => Boolean(f))),
        );
        const hasViolations = Boolean(feedback.violations && feedback.violations.length > 0);
        const amount = feedback.deal.amount_cents != null && feedback.deal.currency
          ? formatCurrencyCents(Number(feedback.deal.amount_cents), String(feedback.deal.currency)) : 'Not known';
        const purchaseOrder = remediateValues.purchase_order_number ?? feedback.deal.purchase_order_number;
        const canRepair = feedback.kind === 'gate_failed' && missingFields.length > 0;
        const elevateDealLink = feedback.kind === 'gate_failed' && !canRepair;
        const destination = columns.find(col => col.stage.slug === feedback.targetStageSlug);
        const gate = destination?.stage.stage_gate_json as {required_fields?: string[]} | undefined;
        const original = allDeals.find(deal => String(deal.id) === feedback.dealId);
        const complete = gate?.required_fields?.filter(field =>
          original && !missingFields.includes(field) && isDealFieldSatisfied(original, field));
        const close = () => { if (!remediating && !requestingApproval) setFeedback(null); };
        return (
          <SidePanel title={feedback.kind === 'approval_required' ? `Preview move to ${feedback.targetStage}` : `Move ${feedback.deal.company_name || feedback.dealTitle} to ${feedback.targetStage}`}
            onClose={close} footer={<div className="crm-panel-buttons">
                {feedback.kind === 'approval_required' && (
                  feedback.approvalRequest?.approvalUrl ? (
                    <a
                      href={feedback.approvalRequest.approvalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                    >
                      Approve in Action Ledger
                      <ExternalLink size={12} />
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      disabled={requestingApproval}
                      onClick={handleRequestStageApproval}
                    >
                      {requestingApproval ? 'Requesting approval...' : 'Request approval'}
                    </button>
                  )
                )}
              {canRepair && <button type="submit" form="stage-repair" className="crm-btn crm-btn-primary" disabled={remediating}>
                {remediating ? 'Saving…' : `Save and move to ${feedback.targetStage}`}
              </button>}
              <Button variant="secondary" disabled={remediating || requestingApproval} onClick={close}>Cancel</Button>
            </div>}>
          <div className="crm-runs crm-stage-feedback">
            <dl className="crm-plain-facts">
              <dt>Deal</dt><dd>
                {feedback.simulation && feedback.deal.company_name ? String(feedback.deal.company_name) + ' · ' : ''}
                {feedback.dealTitle}
                {!feedback.simulation && <> · {amount}</>}
              </dd>
              {feedback.simulation && <><dt>Amount</dt><dd>{amount}</dd></>}
              {feedback.simulation && <>
                <dt>Expected before move</dt><dd>{feedback.simulation.impact.weighted_before_cents != null && feedback.simulation.impact.currency
                  ? formatCurrencyCents(feedback.simulation.impact.weighted_before_cents, feedback.simulation.impact.currency) : 'Not known'}</dd>
                <dt>Expected at {feedback.targetStage}</dt><dd>{feedback.simulation.impact.weighted_after_cents != null && feedback.simulation.impact.currency
                  ? formatCurrencyCents(feedback.simulation.impact.weighted_after_cents, feedback.simulation.impact.currency) : 'Not known'}</dd>
                {typeof purchaseOrder === 'string' && purchaseOrder.trim() && <>
                  <dt>Purchase order</dt><dd>{purchaseOrder}</dd>
                </>}
              </>}
              {!feedback.simulation && <>
                <dt>From</dt><dd>{stageNameOf(String(feedback.deal.stage_slug ?? ''))}</dd>
                <dt>To</dt><dd>{feedback.targetStage}</dd>
              </>}
            </dl>
            <Notice title={feedback.kind === 'approval_required' ? 'Approval needed.' : 'Move blocked.'}>
              <span className="crm-stage-reason">{hasViolations ? feedback.violations!.map(v => stageRule(sentenceCase(v.message))).join(' ') : feedback.message}</span>
            </Notice>
            {feedback.simulation && (
              <div className="crm-runs">
                <span className="crm-help">The deal stays in {stageNameOf(String(feedback.deal.stage_slug))} while the request waits.</span>
                {feedback.simulation.ledger_verdict.verdict !== 'require_approval' &&
                  <span>Decision · {sentenceCase(formatHumanLabel(feedback.simulation.ledger_verdict.verdict).toLowerCase())}</span>}
                <div className="crm-automation"><strong>Automation</strong><span>{feedback.simulation.downstream_flows.length > 0
                  ? feedback.simulation.downstream_flows.join(', ')
                  : 'None reported'}</span></div>
              </div>
            )}

            {feedback.approvalRequest?.status === 'pending_approval' && (
              <div style={{ fontSize: '0.8125rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <span>Approval requested in Action Ledger. Check the deal after the decision.</span>
              </div>
            )}
            {feedback.approvalRequest?.status === 'error' && (
              <div style={{ fontSize: '0.8125rem', color: 'var(--ds-danger)', fontWeight: 500 }}>
                {feedback.approvalRequest.message}
              </div>
            )}

            {canRepair && (
              <form id="stage-repair" className="crm-runs" onSubmit={handleInlineRemediate}>
                {missingFields.map((field) => {
                  const meta = fieldInputMeta(field);
                  const inputId = `gate-remediate-${feedback.dealId}-${field}`;
                  return (
                    <div
                      key={field}
                      className="crm-form-field"
                      style={{ minWidth: '11rem', flex: '0 1 13rem' }}
                    >
                      <label htmlFor={inputId} className="crm-form-label" style={{ color: 'var(--ds-foreground)', fontSize: '.8125rem' }}>
                        {meta.label}
                      </label>
                      {meta.type === 'date' ? <WorkDateInput id={inputId} className="crm-input" required
                        value={remediateValues[field] ?? ''} onChange={event => setRemediateValues({...remediateValues, [field]:event.target.value})}/>
                        : <input
                        id={inputId}
                        className={`crm-input${meta.type === 'currency' || meta.type === 'percent' ? ' crm-num' : ''}`}
                        style={{ fontSize: '.875rem', backgroundColor: 'var(--ds-card)' }}
                        type={meta.type === 'currency' || meta.type === 'percent' ? 'number' : 'text'}
                        min={meta.type === 'currency' || meta.type === 'percent' ? 0 : undefined}
                        max={meta.type === 'percent' ? 100 : undefined}
                        step={meta.type === 'currency' ? '100' : '1'}
                        required
                        placeholder={meta.placeholder}
                        value={remediateValues[field] ?? ''}
                        onChange={(e) =>
                          setRemediateValues((prev) => ({
                            ...prev,
                            [field]: e.target.value,
                          }))
                        }
                      />}
                    </div>
                  );
                })}
              </form>
            )}
            {canRepair && complete?.map(field => <label key={field} className="crm-panel-buttons">
              <input className="crm-condition" type="checkbox" checked disabled /> {fieldInputMeta(field).label}
            </label>)}
            <div className="crm-panel-buttons">
                {elevateDealLink && (
                  <Link
                    href={`/records/deal/${encodeURIComponent(feedback.dealId)}`}
                    className="crm-btn crm-btn-sm crm-btn-primary"
                  >
                    Open deal
                  </Link>
                )}
                {!feedback.simulation && <button
                  type="button"
                  className="crm-btn" style={{width:"100%"}}
                  disabled={simulating}
                  onClick={handleSimulateMove}
                  title="Zero-write dry-run simulation of stage requirements, forecast delta, and Action Ledger policy"
                >

                  {simulating ? 'Simulating...' : 'Preview move'}
                </button>}
            </div>
            {feedback.approvalRequest?.actionId && <Disclosure summary="For developers">
              {feedback.simulation && <pre>{JSON.stringify(feedback.simulation, null, 2)}</pre>}
              {feedback.approvalRequest?.actionId}
            </Disclosure>}
          </div>
          </SidePanel>
        );
      })()}

      {viewMode !== 'forecast' && allDeals.length === 0 && !hasBoardFilters && !loadingBoard && (boardTotals?.dealCount ?? 0) === 0 ? (
        <div className="crm-runs">
          <EmptyState icon={<TrendingUp />} title={`Start your ${String(initialBoard.pipeline.name)} pipeline`}
            description={`${columns.length} stages are configured and ready.`} />
          <div className="crm-panel-buttons">
            <Link href="/directory/deal" className="crm-btn">
              Browse Deals
            </Link>
            <Link href="/directory/company" className="crm-btn">
              Import CSV with dedupe
            </Link>
          </div>
        </div>
      ) : viewMode !== 'forecast' && visibleDealCount === 0 && hasBoardFilters && !loadingBoard ? (
        <div className="crm-runs">
          <EmptyState
            icon={<Search />}
            title="No deals match these filters"
            description="Adjust your search, owner filter, or rotting toggle to see deals on this board."
          />
          <div className="crm-panel-buttons">
            <Button
              variant="secondary"
              onClick={() => {
                setSearchQuery('');
                setRottingOnly(false);
                setOwner('');
              }}
            >
              Clear filters
            </Button>
          </div>
        </div>
      ) : viewMode === 'board' ? (
        <div className="crm-board" data-preview={Boolean(selectedDeal)} data-compact={Boolean(selectedDeal || feedback)}>
          {visibleColumns.map((col) => {
            const st = col.stage;
            if (!draggingDealId && !col.deals.length && (st.stage_category === 'won' || st.stage_category === 'lost')) return null;
            const rottingDays = st.rotting_days ? Number(st.rotting_days) : null;
            const stageSlug = String(st.slug);
            const stageCategory = String(st.stage_category ?? 'open');
            const probPct = stageCategory === 'lost' ? 0 : percentFromBps(Number(st.probability_bps ?? 0));
            const isDropTarget = dragOverStage === stageSlug && draggingDealId !== null;
            return (
              <div
                key={stageSlug}
                className="crm-stage-col"
                data-drop-target={isDropTarget ? 'true' : undefined}
                onDragOver={(e) => {
                  if (!draggingDealId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverStage !== stageSlug) setDragOverStage(stageSlug);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dragOverStage === stageSlug) {
                    setDragOverStage(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const droppedId = e.dataTransfer.getData('text/plain') || draggingDealId;
                  setDragOverStage(null);
                  setDraggingDealId(null);
                  if (!droppedId) return;
                  const dealObj = allDeals.find((d) => String(d.id) === droppedId);
                  if (dealObj && String(dealObj.stage_slug) !== stageSlug) {
                    void moveDealStage(dealObj, stageSlug);
                  }
                }}
              >
                <div className="crm-stage-head">

                  <div className="crm-stage-line">
                    <strong title={String(st.name)}>{String(st.name)} <span className="crm-muted">{col.dealCount}</span></strong>
                    <span>
                      {col.totalsByCurrency && !(useLocalFiltering && hasBoardFilters)
                        ? formatTotalsByCurrency(col.totalsByCurrency, 'rawCents')
                        : pipelineSum(col.deals, 'amount_cents')}
                    </span>
                  </div>
                  <div className="crm-stage-line crm-muted">
                    <span>{probPct}% chance to win</span>
                      <button
                        type="button"
                        className="crm-stage-add crm-btn crm-btn-ghost crm-btn-sm"
                        style={{
                          padding: 0,
                          minHeight: '1.375rem',
                          width: '1.375rem',
                          color: 'var(--ds-dim)',
                          flexShrink: 0,
                        }}
                        aria-label={`Add deal to ${String(st.name)}`}
                        title={`Add deal to ${String(st.name)}`}
                        onClick={() => {
                          setCreateTargetStage(stageSlug);
                          setCreateDealOpen(true);
                        }}
                      >
                        <Plus size={13} />
                      </button>
                  </div>
                </div>

                {col.deals.length === 0 ? (
                  <div className="crm-stage-empty">
                    <span className="crm-muted" style={{ fontSize: '0.75rem', fontWeight: 500 }}>
                      {isDropTarget ? 'Drop here' : 'No deals'}
                    </span>
                  </div>
                ) : (
                  col.deals.map((deal) => {
                    const dealId = String(deal.id);
                    const highlight =
                      feedback?.dealId === dealId
                        ? feedback.kind === 'approval_required'
                          ? 'warn'
                          : 'danger'
                        : undefined;
                    const companyName = deal.company_name ? String(deal.company_name).trim() : '';
                    const amountCents = Number(deal.amount_cents ?? 0);
                    const hasAmount = deal.amount_cents != null && Number.isFinite(amountCents);
                    const closeDate = deal.close_date ? String(deal.close_date) : null;
                    const ownerLabel = recordOwnerLabel(deal.owner_id, deal.owner_name);

                    return (
                      <article
                        key={dealId}
                        className="crm-deal-card"
                        data-selected={selectedDealId === dealId}
                        data-highlight={highlight ?? (deal.is_rotting ? 'danger' : undefined)}
                        data-kbd-active={activeKbdDealId === dealId ? 'true' : undefined}
                        data-dragging={draggingDealId === dealId ? 'true' : undefined}
                        draggable={busyDealId !== dealId}
                        onClick={event => {
                          if ((event.target as HTMLElement).closest('.crm-deal-menu,[aria-haspopup="dialog"]')) return;
                          setKbdDealId(dealId);
                          if (!(event.target as HTMLElement).closest('a,button,input,[role=combobox],.crm-deal-menu')) setSelectedDealId(dealId);
                        }}
                        onDragStart={(e) => {
                          setDraggingDealId(dealId);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', dealId);
                        }}
                        onDragEnd={() => {
                          setDraggingDealId(null);
                          setDragOverStage(null);
                        }}
                      >

                        <div className="crm-stage-line crm-card-heading">
                          <button className="crm-card-title crm-name-line" title={companyName || String(deal.title)} onClick={() => setSelectedDealId(dealId)}
                            aria-label={`Preview ${String(deal.title)}`}>{companyName || String(deal.title)}</button>
                          <Popover open={cardMenuId === dealId} onOpenChange={open => setCardMenuId(open ? dealId : null)}>
                            <PopoverTrigger asChild>
                              <Button variant="ghost" size="sm" aria-label={`Actions for ${String(deal.title)}`}>
                                <MoreHorizontal size={15} aria-hidden />
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent align="end" className="crm-view-options crm-deal-menu">
                              <Link href={`/records/deal/${encodeURIComponent(dealId)}`}>Open {companyName || String(deal.title)}</Link>
                              {stageList.filter(stage => stage.slug !== stageSlug).map(stage =>
                                <Button key={stage.slug} variant="ghost" disabled={busyDealId === dealId}
                                  onClick={() => {
                                    setCardMenuId(null);
                                    handleStageChange(deal, stage.slug);
                                  }}>Move to {stage.name}</Button>)}
                              {Boolean(deal.is_rotting) && <StaleDealRescueButton dealId={dealId} dealTitle={String(deal.title)} label="Draft a follow-up" compact />}
                            </PopoverContent>
                          </Popover>
                        </div>
                        {companyName && <span className="crm-muted crm-name-line" title={String(deal.title)}>{String(deal.title)}</span>}
                        <div className="crm-stage-line">
                          <strong>{hasAmount ? formatCurrencyCents(amountCents, String(deal.currency ?? '')) : 'No amount'}</strong>
                          <span>{closeDate ? 'Closes ' + formatShortDate(closeDate) : 'No close date'}</span>
                        </div>
                        <span className="crm-name-line" title={nextStep(deal)}>{nextStep(deal)}{nextStepDue(deal) !== '—' && <span className="crm-dim">, due {nextStepDue(deal)}</span>}</span>
                        <div className="crm-stage-line">
                          <span style={deal.is_rotting ? {color:'var(--ds-danger)', fontWeight:500} : undefined}>
                            {stageAge(deal, '', rottingDays, 'limit')}
                          </span>
                          <Initials name={ownerLabel}/>
                        </div>
                      </article>
                    );
                  })
                )}
                {col.hasMore && col.nextCursor && (
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm crm-stage-load-more"
                    style={{ width: '100%', justifyContent: 'center', marginTop: '0.25rem' }}
                    disabled={Boolean(loadingStages[stageSlug])}
                    onClick={() => void handleLoadMoreStage(col)}
                  >
                    {loadingStages[stageSlug]
                      ? 'Loading…'
                      : `Load more (${Math.max(0, col.dealCount - col.deals.length)} remaining)`}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : viewMode === 'forecast' ? (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <div className="crm-section-head">
            <div className="crm-panel-buttons">
            <CrmSelect
              ariaLabel="Select fiscal quarter" className="crm-quarter"
              size="sm"
              align="right"
              value={forecastQuarter}
              prefix="Quarter" options={forecastQuarterOptions}
              style={{ minWidth: '7.25rem' }}
              onChange={setForecastQuarter}
            />
            <CrmSelect ariaLabel="Select pipeline" size="sm" value={String(initialBoard.pipeline.slug)}
              options={pipelineOptions.map(option => ({...option, label: 'Pipeline · ' + option.label}))}
              onChange={value => router.push(`/pipeline?pipeline=${encodeURIComponent(value)}`)}/>
            </div>
            <span className="crm-dim" style={{fontSize:13}}>Commit is what the owner expects to close. Best case adds what could still close.</span>
          </div>
          {loadingForecast ? <>
            <MetricStrip label="Quarter totals" items={['Won', 'Commit', 'Best case', 'Expected'].map(label => ({label, value:'···'}))}/>
            <DataTable<never> label="Forecast by owner" rows={[]} rowId={() => ''} state="loading" loadingRows={5}
              columns={['Owner', 'Deals closing', 'Target', 'Won', 'Commit', 'Best case', 'Won and commit, of target'].map(label =>
                ({id:label, label, cell:() => null}))}/>
          </> : !forecast ? <div className="crm-subtle-banner">
            <span role="alert">{forecastError}</span>
            <Button variant="secondary" size="sm" onClick={() => setForecastAttempt(attempt => attempt + 1)}>Try again</Button>
          </div> : (
            <>
              {openDeals.filter(deal => deal.amount_cents != null && String(deal.currency ?? '').trim() === '').map(deal =>
                <p key={String(deal.id)}>Board deal · {String(deal.title)} · {formatCurrencyCents(Number(deal.amount_cents), '')}</p>)}
              {!!forecast.missing_fx_pairs?.length && <p role="alert">Incomplete forecast. Missing exchange rates for {forecast.missing_fx_pairs.join(', ')}.</p>}
              <span className="crm-dim">Forecast by owner · All pipelines · {forecast.currency}</span>
              <DataTable label="Forecast by owner" compactColumns={['owner','won','commit','best']} rows={reps} rowId={row => row.owner_id}
                totals={forecastOwnerId ? undefined : {scope:'all', cells:{
                  count:reps.every(rep => Number.isFinite(rep.deal_count)) ? reps.reduce((sum, rep) => sum + rep.deal_count, 0) : '—',
                  quota:forecast.totals.quota_cents > 0 ? formatCurrencyCents(forecast.totals.quota_cents, forecast.currency) : 'No target set',
                  won:formatCurrencyCents(forecast.totals.closed_won_cents, forecast.currency),
                  commit:formatCurrencyCents(forecast.totals.commit_cents, forecast.currency),
                  best:formatCurrencyCents(forecast.totals.best_case_cents, forecast.currency),
                  share:forecastShare(forecast.totals),
                }}}
                columns={[
                  {id:'owner', label:'Owner', phone:'primary', cell:row => forecastOwner(recordOwnerLabel(row.owner_id, row.owner_name || ownerNames.get(row.owner_id)))},
                  {id:'count', label:'Deals closing', align:'right', phone:'extra', cell:row => row.deal_count ?? '—'},
                  {id:'quota', label:'Target', phone:'extra', align:'right', cell:row => formatCurrencyCents(row.quota_cents, forecast.currency)},
                  {id:'won', label:'Won', phone:'extra', align:'right', cell:row => formatCurrencyCents(row.closed_won_cents, forecast.currency)},
                  {id:'commit', label:'Commit', phone:'extra', align:'right', cell:row => formatCurrencyCents(row.commit_cents, forecast.currency)},
                  {id:'best', label:'Best case', phone:'extra', align:'right', cell:row => formatCurrencyCents(row.best_case_cents, forecast.currency)},
                  {id:'share', label:'Won and commit, of target', phone:'state', width:'22%', cell:forecastShare},
                ]}/>
              {forecast.totals.manager_commit_cents != null && <span className="crm-dim">
                Manager forecast {formatCurrencyCents(forecast.totals.manager_commit_cents, forecast.currency)}
              </span>}
              {followingQuarter && <Card aria-label={`Closing in ${followingQuarter.label}`}>
                <CardHeader className="flex-row flex-wrap items-center justify-between">
                  <CardTitle>Closing in {followingQuarter.label}</CardTitle>
                  <span className="crm-dim">{pipelineName} · {closingNextQuarter.length} {closingNextQuarter.length === 1 ? 'deal' : 'deals'}
                    {closingNextQuarter.length > 0 && <>, {pipelineSum(closingNextQuarter, 'amount_cents')}, expected {pipelineSum(closingNextQuarter, 'weighted_cents')}</>}
                  </span>
                </CardHeader>
                <DataTable label="Deals closing next quarter" compactColumns={['title','stage','closes','amount']} rows={closingNextQuarter} rowId={row => String(row.id)}
                  rowHref={row => `/records/deal/${encodeURIComponent(String(row.id))}`}
                  LinkComponent={Link}
                  columns={[
                    {id:'title', label:'Deal', width:'36%', phone:'primary', cell:row => String(row.title)},
                    {id:'stage', label:'Stage', phone:'secondary', cell:row => stageNameOf(String(row.stage_slug))},
                    {id:'closes', label:'Closes', phone:'extra', cell:row => formatShortDate(String(row.close_date))},
                    {id:'owner', label:'Owner', phone:'extra', cell:row => forecastOwner(recordOwnerLabel(row.owner_id, row.owner_name))},
                    {id:'amount', label:'Amount', phone:'value', align:'right', cell:row => row.amount_cents == null ? '—' : formatCurrencyCents(Number(row.amount_cents), String(row.currency ?? ''))},
                    {id:'expected', label:'Expected', phone:'extra', align:'right', cell:row => row.amount_cents == null || row.weighted_cents == null ? '—' : formatCurrencyCents(Number(row.weighted_cents), String(row.currency ?? ''))},
                  ]}/>
              </Card>}
            </>
          )}
        </div>
      ) : (
        <DataTable label="Pipeline deals" compactColumns={['title', outcomePrompt ? 'stage' : 'days', 'owner', 'amount']} rows={listRows}
          rowId={row => row.kind === 'stage' ? 'stage-' + String(row.column.stage.slug) : String(row.deal.id)}
          columns={[
            {id:'title', label:'Deal', phone:'primary', width:outcomePrompt ? '38%' : '28%', cell:row => {
              if (row.kind === 'stage') return <><strong className="crm-stage-total">{String(row.column.stage.name)}</strong> <span className="crm-help">
                {row.column.stage.probability_bps == null ? 'Chance unavailable' : percentFromBps(Number(row.column.stage.probability_bps)) + '% chance to win'}</span></>;
              const id = String(row.deal.id);
              const title = String(row.deal.title);
              const name = String(row.deal.company_name || title);
              return <button className="crm-card-title crm-table-name" title={name} aria-label={`Preview ${title}`}
                data-kbd-active={activeKbdDealId === id ? 'true' : undefined}
                onClick={() => {setSelectedDealId(id); setKbdDealId(id);}}>
                <span>{name}</span>
              </button>;
            }, detail: row => row.kind === 'stage'
              ? ''
              : <>
                  {row.deal.company_name ? String(row.deal.title) : ''}
                  {outcomePrompt && Boolean(row.deal.is_rotting) && <span className="crm-stage-late">
                    {stageAge(row.deal, '', row.column.stage.rotting_days, 'limit')}
                  </span>}
                </>},
            ...(outcomePrompt ? [{
              id:'stage', label:'Stage', phone:'secondary' as const,
              cell:(row: PipelineListRow) => String(row.column.stage.name),
            }] : []),
            {id:'next', label:'Next step', phone:'extra', cell:row => row.kind === 'deal' &&
              <span className="crm-name-line" title={nextStep(row.deal)}>{nextStep(row.deal)}</span>},
            {id:'due', label:'Due', phone:'extra', cell:row => row.kind === 'deal' && nextStepDue(row.deal)},
            {id:'days', label:'In this stage', phone:'extra', cell:row => row.kind === 'deal' &&
              <span style={row.deal.is_rotting ? { color: 'var(--ds-danger)' } : undefined}>
                {stageAge(row.deal, '', row.column.stage.rotting_days, 'limit')}
              </span>},
            {id:'date', label:'Closes', phone:'extra', cell:row => row.kind === 'deal' &&
              formatShortDate(row.deal.close_date ? String(row.deal.close_date) : null)},
            {id:'owner', label:'Owner', phone:'extra', cell:row => row.kind === 'deal' &&
              <><Initials name={recordOwnerLabel(row.deal.owner_id, row.deal.owner_name)}/>{recordOwnerLabel(row.deal.owner_id, row.deal.owner_name)}</>},
            {id:'amount', label:'Amount', phone:'value', align:'right', cell:row => row.kind === 'stage'
              ? <strong className="crm-stage-total">{row.column.totalsByCurrency && !(useLocalFiltering && hasBoardFilters)
                  ? formatTotalsByCurrency(row.column.totalsByCurrency, 'rawCents')
                  : pipelineSum(row.column.deals, 'amount_cents')}</strong>
              : row.deal.amount_cents == null ? 'No amount'
              : formatCurrencyCents(Number(row.deal.amount_cents), String(row.deal.currency ?? ''))},
          ]}/>
      )}

      {selectedDeal && !outcomePrompt && !createDealOpen && viewMode !== 'forecast' && (() => {
            const dealId = String(selectedDeal.id);
            const dealTitle = String(selectedDeal.title ?? 'Untitled deal');
            const companyName = selectedDeal.company_name ? String(selectedDeal.company_name).trim() : 'Unlinked company';
            const stageSlug = String(selectedDeal.stage_slug ?? '');
            const currentColIdx = columns.findIndex((c) => String(c.stage.slug) === stageSlug);
            const currentCol = columns[currentColIdx];
            const wonStage = columns.find(col => col.stage.stage_category === 'won' || col.stage.slug === 'closed_won')?.stage;
            const stageCategory = String(currentCol?.stage.stage_category ?? 'open');
            const probability = selectedDeal.probability_bps ?? currentCol?.stage.probability_bps;
            const probBps = Number(probability);
            const probPct = stageCategory === 'lost' ? 0 : percentFromBps(probBps);
            const currency = String(selectedDeal.currency ?? '');
            const amountCents = Number(selectedDeal.amount_cents ?? 0);
            const weightedCents = Number(selectedDeal.weighted_cents ?? Math.round((amountCents * probBps) / 10000));
            const closeDate = selectedDeal.close_date ? String(selectedDeal.close_date) : null;
            const daysInStage = Number(selectedDeal.days_in_stage ?? 0);
            const rottingSla = currentCol?.stage.rotting_days ? Number(currentCol.stage.rotting_days) : null;
            const isRotting = typeof selectedDeal.is_rotting === 'boolean' ? selectedDeal.is_rotting
              : (stageCategory === 'open' && selectedDeal.status === 'open' && rottingSla !== null && daysInStage >= rottingSla);
            const ownerLabel = recordOwnerLabel(selectedDeal.owner_id, selectedDeal.owner_name);
            const linkedCount = Number(selectedDeal.linked_count ?? 0);
            const health = computeDealHealthScore({
              title:dealTitle, stageSlug, status:String(selectedDeal.status ?? 'open'), amountCents,
              closeDate, daysInStage, rottingDays:rottingSla ?? 14, isRotting, committeeCount:linkedCount,
            });
            const stageName = stageNameOf(stageSlug);

            const nextStage = currentCol && columns[currentColIdx + 1]?.stage;
            const amountText = selectedDeal.amount_cents == null ? 'No amount' : formatCurrencyCents(amountCents, currency);
            return (
              <SidePanel title={[selectedDeal.company_name, dealTitle].filter(Boolean).join(', ')} recordKey={dealId} onClose={() => setSelectedDealId(null)}
                footer={<div className="crm-panel-buttons">
                  <Link href={`/records/deal/${encodeURIComponent(dealId)}`} className="crm-btn crm-btn-primary crm-preview-open">Open deal</Link>
                  <DealOutcomeButton deal={selectedDeal} onOpen={outcome => setOutcomePrompt({
                    dealId, dealTitle: [selectedDeal.company_name, dealTitle].filter(Boolean).join(', '),
                    amount: amountText, defaultOutcome: outcome,
                    existingCustomFields: selectedDeal.custom_fields as Record<string, unknown> | undefined,
                  })}/>
                  <Button variant="secondary" onClick={() => dispatchRevenueAgentAsk({
                    question:`Review ${dealTitle} and suggest the next step.`, routeContext:'/pipeline',
                    recordObjectSlug:'deal',recordId:dealId,recordTitle:dealTitle,
                  })}>Ask</Button>
                </div>}>
                <div className="crm-list-controls crm-deal-preview">
                  <strong>{amountText}</strong>
                  <span className="crm-help">Expected {selectedDeal.amount_cents == null || (probability == null && selectedDeal.weighted_cents == null) ? 'unavailable' : formatCurrencyCents(weightedCents, currency)}, {probability == null ? 'chance unavailable' : probPct + '% chance to win'}</span>
                  <span style={{color:isRotting ? 'var(--ds-danger)' : undefined}}>
                    {isRotting && '● '}{stageAge(selectedDeal, stageName, rottingSla, 'limit')}
                    {!isRotting && rottingSla != null && ` · limit ${rottingSla} days`}
                  </span>
                  <dl className="crm-plain-facts crm-bordered">
                    <dt>Owner</dt><dd>{ownerLabel}</dd>
                    <dt>Closes</dt><dd>{closeDate ? formatShortDate(closeDate) : 'No date set'}</dd>
                    <dt>Contact</dt><dd><DealContacts key={dealId} id={dealId}/></dd>
                    <dt>Next step</dt><dd>{nextStep(selectedDeal)}</dd>
                    <dt>Last contact</dt><dd>{selectedDeal.last_contacted_at ? formatShortDate(String(selectedDeal.last_contacted_at)) : 'Not known'}</dd>
                  </dl>
                  <Card>
                    <CardHeader><CardTitle>Before it can be won</CardTitle></CardHeader>
                    <CardContent><StageChecklist stage={wonStage} deal={selectedDeal}/></CardContent>
                  </Card>
                  <Disclosure summary="More">
                    <p>Deal health · {health.label} · {health.topCue.replaceAll('SLA', 'limit')}</p>
                    {nextStage && nextStage !== wonStage && <>
                      <h4>Before it can move to {String(nextStage.name)}</h4>
                      <StageChecklist stage={nextStage} deal={selectedDeal}/>
                    </>}
                    <CrmSelect ariaLabel={`Change stage for ${dealTitle}`} value={stageSlug} options={stageSelectOptions}
                      disabled={busyDealId === dealId} onChange={val => handleStageChange(selectedDeal,val)} />
                    {isRotting && <StaleDealRescueButton dealId={dealId} dealTitle={dealTitle} compact />}
                  </Disclosure>
                </div>
              </SidePanel>
            );
          })()}

      <CreateRecordDialog
        open={createDealOpen}
        initialObjectSlug="deal"
        ownerOptions={ownerOptions}
        defaultPipelineSlug={String(initialBoard.pipeline.slug)}
        pipelineStages={dialogStageList}
        onClose={() => {
          setCreateDealOpen(false);
          setCreateTargetStage(null);
        }}
        onCreated={(slug, rec) => {
          if (slug !== "deal") return;
          const targetStage = String(rec.stage_slug ?? stageList[0]?.slug ?? 'qualification');
          const targetMeta = stageList.find((s) => s.slug === targetStage);
          const createdAmountVisible = hasKnownDealAmount(rec);
          const amt = createdAmountVisible ? Number(rec.amount_cents) : 0;
          const prob =
            targetMeta?.stageCategory === 'lost'
              ? 0
              : targetMeta?.stageCategory === 'won'
                ? 10000
                : Number(rec.probability_bps ?? targetMeta?.probabilityBps ?? 2500);
          const weighted =
            targetMeta?.stageCategory === 'lost'
              ? 0
              : targetMeta?.stageCategory === 'won'
                ? amt
                : Math.round((amt * prob) / 10000);
          const isOpen =
            targetMeta?.stageCategory !== 'won' &&
            targetMeta?.stageCategory !== 'lost' &&
            String(rec.status ?? 'open') === 'open';
          setColumns((prev) =>
            prev.map((col) => {
              if (String(col.stage.slug) !== targetStage) return col;
              const nextDeals = [{ ...rec, probability_bps: prob, weighted_cents: weighted }, ...col.deals];
              const nextTotalsByCurrency = adjustCurrencyTotals(
                col.totalsByCurrency,
                rec.currency,
                1,
                amt,
                weighted,
                0,
                createdAmountVisible,
              );
              return {
                ...col,
                deals: nextDeals,
                dealCount: col.dealCount + 1,
                ...(nextTotalsByCurrency !== undefined ? { totalsByCurrency: nextTotalsByCurrency } : {}),
              };
            }),
          );
          setBoardTotals((prev) => {
            if (!prev) return prev;
            const nextTotalsByCurrency = adjustCurrencyTotals(
              prev.totalsByCurrency,
              rec.currency,
              1,
              amt,
              weighted,
              0,
              createdAmountVisible,
            );
            const nextOpenTotals = isOpen
              ? adjustCurrencyTotals(
                  prev.openTotalsByCurrency,
                  rec.currency,
                  1,
                  amt,
                  weighted,
                  0,
                  createdAmountVisible,
                )
              : prev.openTotalsByCurrency;
            return {
              ...prev,
              dealCount: prev.dealCount + 1,
              openDealCount:
                prev.openDealCount !== undefined ? prev.openDealCount + (isOpen ? 1 : 0) : undefined,
              totalsByCurrency: nextTotalsByCurrency,
              openTotalsByCurrency: nextOpenTotals,
            };
          });
          refreshBoardData();
        }}
      />

      {builderOpen && (
        <PipelineBuilderDrawer
          mode="drawer"
          open={builderOpen}
          initialPipelineSlug={String(initialBoard.pipeline.slug)}
          initialView={builderView}
          onClose={() => setBuilderOpen(false)}
          onChanged={(nextSlug) => {
            if (nextSlug && nextSlug !== String(initialBoard.pipeline.slug)) {
              router.push(`/pipeline?pipeline=${encodeURIComponent(nextSlug)}`);
            } else {
              refreshBoardData();
            }
          }}
        />
      )}

      {outcomePrompt && (
        <DealOutcomeDialog
          open={Boolean(outcomePrompt)}
          dealId={outcomePrompt.dealId}
          dealTitle={outcomePrompt.dealTitle}
          amount={outcomePrompt.amount}
          defaultOutcome={outcomePrompt.defaultOutcome}
          existingCustomFields={outcomePrompt.existingCustomFields}
          onClose={() => setOutcomePrompt(null)}
          onRecorded={() => {
            setOutcomePrompt(null);
            refreshBoardData();
          }}
        />
      )}
    </div>
  );
}
