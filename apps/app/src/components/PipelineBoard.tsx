'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Building2,
  Calendar,
  Check,
  Clock,
  DollarSign,
  ExternalLink,
  FlaskConical,
  GripVertical,
  Kanban,
  List,
  Lock,
  MoreHorizontal,
  Plus,
  Radio,
  Settings2,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  User,
  Users,
  X,
} from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { computeDealHealthScore } from '@/lib/deal-health';
import { hasOpenModalDialog, isTypingTarget } from '@/lib/power-user';
import { useCrmStream } from '@/lib/use-crm-stream';
import { CreateRecordDialog } from './CreateRecordDialog';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { DealOutcomeDialog } from './DealOutcomeDialog';
import { StaleDealRescueButton } from './DealDeskAutopilotControls';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';

const PipelineBuilderDrawer = dynamic(
  () => import('./PipelineBuilderDrawer').then((m) => m.PipelineBuilderDrawer),
  { ssr: false },
);

interface StageColumn {
  stage: Record<string, unknown>;
  dealCount: number;
  rawCents: number;
  weightedCents: number;
  deals: Array<Record<string, unknown>>;
}

interface BoardData {
  source: 'live' | 'preview';
  pipeline: Record<string, unknown>;
  availablePipelines: Array<{ slug: string; name: string; is_default: boolean }>;
  totals: { dealCount: number; rawCents: number; weightedCents: number; currency: string };
  columns: StageColumn[];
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

function StageProgressRing({
  probabilityBps,
  stageCategory,
}: {
  probabilityBps: number;
  stageCategory: string;
}) {
  if (stageCategory === 'won') {
    return (
      <svg
        width={14}
        height={14}
        viewBox="0 0 16 16"
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      >
        <circle cx="8" cy="8" r="6.5" fill="var(--ds-success)" />
        <path
          d="M5.1 8.2 7 10.1 11 6.1"
          fill="none"
          stroke="#ffffff"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (stageCategory === 'lost') {
    return (
      <svg
        width={14}
        height={14}
        viewBox="0 0 16 16"
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      >
        <circle cx="8" cy="8" r="6" fill="none" stroke="var(--ds-dim)" strokeWidth="1.4" />
        <line
          x1="4.6"
          y1="11.4"
          x2="11.4"
          y2="4.6"
          stroke="var(--ds-dim)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  const pct = Math.max(0, Math.min(100, Math.round(probabilityBps / 100)));
  if (pct === 0) {
    return (
      <svg
        width={14}
        height={14}
        viewBox="0 0 16 16"
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      >
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="var(--ds-dim)"
          strokeWidth="1.4"
          strokeDasharray="2 2"
        />
      </svg>
    );
  }

  if (pct >= 100) {
    return (
      <svg
        width={14}
        height={14}
        viewBox="0 0 16 16"
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      >
        <circle cx="8" cy="8" r="6" fill="none" stroke="var(--ds-success)" strokeWidth="1.35" />
        <circle cx="8" cy="8" r="4.3" fill="var(--ds-success)" />
      </svg>
    );
  }

  const angle = (pct / 100) * Math.PI * 2 - Math.PI / 2;
  const r = 4.3;
  const x = 8 + r * Math.cos(angle);
  const y = 8 + r * Math.sin(angle);
  const largeArc = pct > 50 ? 1 : 0;
  const piePath = `M 8 8 L 8 ${(8 - r).toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x.toFixed(2)} ${y.toFixed(2)} Z`;

  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="color-mix(in srgb, var(--ds-success) 45%, var(--ds-line-strong))"
        strokeWidth="1.35"
      />
      <path d={piePath} fill="var(--ds-success)" />
    </svg>
  );
}

function DealStageSelect({
  dealTitle,
  stageSlug,
  stages,
  disabled,
  onChange,
}: {
  dealTitle: string;
  stageSlug: string;
  stages: Array<{ slug: string; name: string }>;
  disabled: boolean;
  onChange: (nextSlug: string) => void;
}) {
  const options = useMemo<CrmSelectOption[]>(
    () => stages.map((s) => ({ value: s.slug, label: s.name })),
    [stages],
  );

  return (
    <CrmSelect
      ariaLabel={`Move ${dealTitle} stage`}
      size="xs"
      variant="pill"
      stopPropagation
      disabled={disabled}
      value={stageSlug}
      options={options}
      style={{ width: '100%' }}
      onChange={onChange}
    />
  );
}

const FORECAST_QUARTERS = ['2026-Q4', '2027-Q1', '2027-Q2', '2027-Q3', '2027-Q4'] as const;

type PastelTone = 'emerald' | 'blue' | 'amber' | 'rose' | 'purple' | 'slate';

const BRAND_AVATAR_SWATCHES: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: 'color-mix(in srgb, var(--ds-info) 16%, var(--ds-card))', fg: 'var(--ds-info)' },
  { bg: 'color-mix(in srgb, var(--ds-success) 16%, var(--ds-card))', fg: 'var(--ds-success)' },
  { bg: 'color-mix(in srgb, var(--ds-warning) 18%, var(--ds-card))', fg: 'var(--ds-warning)' },
  { bg: 'color-mix(in srgb, #7c3aed 16%, var(--ds-card))', fg: '#7c3aed' },
  { bg: 'color-mix(in srgb, var(--ds-danger) 15%, var(--ds-card))', fg: 'var(--ds-danger)' },
  { bg: 'var(--ds-subtle)', fg: 'var(--ds-foreground)' },
];

function brandAvatarMeta(seed: string): { monogram: string; bg: string; fg: string } {
  const cleaned = seed.trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  const monogram =
    words.length >= 2
      ? `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase()
      : (cleaned.slice(0, 2) || 'DL').toUpperCase();
  let hash = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    hash = (hash * 31 + cleaned.charCodeAt(i)) >>> 0;
  }
  const swatch = BRAND_AVATAR_SWATCHES[hash % BRAND_AVATAR_SWATCHES.length]!;
  return { monogram, bg: swatch.bg, fg: swatch.fg };
}

function stagePastelTone(stageCategory: string, probabilityBps: number): PastelTone {
  if (stageCategory === 'won') return 'emerald';
  if (stageCategory === 'lost') return 'slate';
  if (probabilityBps >= 7500) return 'amber';
  if (probabilityBps >= 5000) return 'purple';
  if (probabilityBps >= 2500) return 'blue';
  return 'slate';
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
  return { label: formatHumanLabel(field), type: 'text', placeholder: `Enter ${formatHumanLabel(field).toLowerCase()}` };
}

interface ForecastPayload {
  fiscal_quarter: string;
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

interface AttributionChannel {
  channel: string;
  touch_count: number;
  deal_count: number;
  closed_won_credit_cents: number;
  open_pipeline_credit_cents: number;
}

export function PipelineBoard({ initialBoard }: { initialBoard: BoardData }) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<'board' | 'list' | 'forecast'>('board');
  const [selectedDealId, setSelectedDealId] = useState<string | null>(() => {
    const first = initialBoard.columns.flatMap((c) => c.deals)[0];
    return first ? String(first.id) : null;
  });
  const [kbdDealId, setKbdDealId] = useState<string | null>(null);
  const [forecastQuarter, setForecastQuarter] = useState<string>(() => {
    const now = new Date();
    const q = Math.floor(now.getUTCMonth() / 3) + 1;
    return `${now.getUTCFullYear()}-Q${q}`;
  });
  const [forecast, setForecast] = useState<ForecastPayload | null>(null);
  const [attribution, setAttribution] = useState<AttributionChannel[]>([]);
  const [loadingForecast, setLoadingForecast] = useState(false);
  const [columns, setColumns] = useState<StageColumn[]>(initialBoard.columns);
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
    defaultOutcome: 'won' | 'lost';
    existingCustomFields?: Record<string, unknown>;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setColumns(initialBoard.columns);
  }, [initialBoard.columns]);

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
    Promise.all([
      fetch(`/api/crm/forecast?quarter=${encodeURIComponent(forecastQuarter)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch('/api/crm/analytics/attribution').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([fJson, aJson]) => {
      if (cancelled) return;
      if (fJson?.ok && fJson.forecast) {
        setForecast(fJson.forecast as ForecastPayload);
      }
      if (aJson?.ok && Array.isArray(aJson.attribution?.by_channel)) {
        setAttribution(aJson.attribution.by_channel as AttributionChannel[]);
      }
      setLoadingForecast(false);
    });
    return () => {
      cancelled = true;
    };
  }, [viewMode, forecastQuarter]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  const stream = useCrmStream({
    enabled: initialBoard.source === 'live',
    onEvent: () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => router.refresh(), 300);
    },
  });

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
    const quarters: string[] = [...FORECAST_QUARTERS];
    if (forecastQuarter && !quarters.includes(forecastQuarter)) {
      quarters.unshift(forecastQuarter);
    }
    return quarters.map((q) => ({ value: q, label: q }));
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
    const targetMeta = stageList.find((s) => s.slug === targetStageSlug);
    const mergedAmount =
      extraPatch.amount_cents !== undefined ? Number(extraPatch.amount_cents) : Number(deal.amount_cents ?? 0);
    let mergedProb: number;
    let weightedCents: number;
    if (targetMeta?.stageCategory === 'lost') {
      mergedProb = 0;
      weightedCents = 0;
    } else if (targetMeta?.stageCategory === 'won') {
      mergedProb = 10000;
      weightedCents = mergedAmount;
    } else {
      mergedProb =
        extraPatch.probability_bps !== undefined
          ? Number(extraPatch.probability_bps)
          : targetMeta?.probabilityBps ?? Number(deal.probability_bps ?? 0);
      weightedCents = Math.round((mergedAmount * mergedProb) / 10000);
    }
    const updatedDeal: Record<string, unknown> = {
      ...deal,
      ...extraPatch,
      stage_slug: targetStageSlug,
      probability_bps: mergedProb,
      days_in_stage: 0,
      is_rotting: false,
      weighted_cents: weightedCents,
    };

    setColumns((prev) =>
      prev.map((col) => {
        const stSlug = String(col.stage.slug);
        const filtered = col.deals.filter((d) => String(d.id) !== dealId);
        const nextDeals = stSlug === targetStageSlug ? [updatedDeal, ...filtered] : filtered;
        return {
          ...col,
          dealCount: nextDeals.length,
          rawCents: nextDeals.reduce((sum, d) => sum + Number(d.amount_cents ?? 0), 0),
          weightedCents: nextDeals.reduce((sum, d) => sum + Number(d.weighted_cents ?? 0), 0),
          deals: nextDeals,
        };
      }),
    );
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
        defaults[v.field] = cents > 0 ? String(Math.round(cents / 100)) : '';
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

      if (!res.ok || !json.ok) {
        const violations = json.error?.details?.violations;
        const mergedDeal = { ...deal, ...extraPatch };
        setFeedback({
          kind: res.status === 403 ? 'approval_required' : 'gate_failed',
          dealId,
          dealTitle: String(deal.title),
          deal: mergedDeal,
          targetStageSlug,
          targetStage: stageNameOf(targetStageSlug),
          message: json.error?.message ?? `Stage transition blocked (${res.status})`,
          violations,
        });
        seedRemediationDefaults(mergedDeal, violations);
        return;
      }

      setFeedback(null);
      setRemediateValues({});
      applyOptimisticStageMove(deal, targetStageSlug, { ...extraPatch, ...(json.record ?? {}) });
      const targetMeta = stageList.find((s) => s.slug === targetStageSlug);
      const isWon = targetMeta?.stageCategory === 'won' || targetStageSlug === 'closed_won';
      const isLost =
        !isWon &&
        (targetMeta?.stageCategory === 'lost' ||
          targetStageSlug === 'closed_lost' ||
          targetStageSlug === 'declined');
      if (isWon || isLost) {
        setOutcomePrompt({
          dealId,
          dealTitle: String(deal.title ?? 'Deal'),
          defaultOutcome: isWon ? 'won' : 'lost',
          existingCustomFields: ((json.record?.custom_fields ?? deal.custom_fields) as Record<string, unknown> | undefined) ?? undefined,
        });
      }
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
    for (const field of missingFields) {
      const raw = (remediateValues[field] ?? '').trim();
      if (!raw) continue;
      if (field === 'amount_cents') {
        const dollars = Number(raw);
        if (!Number.isNaN(dollars)) patch.amount_cents = Math.round(dollars * 100);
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
      for (const [field, raw] of Object.entries(remediateValues)) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (field === 'amount_cents') {
          const d = Number(trimmed);
          if (!Number.isNaN(d)) patch.amount_cents = Math.round(d * 100);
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
      if (!res.ok || !json.ok) {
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
  const dealIds = useMemo(() => allDeals.map((d) => String(d.id)), [allDeals]);
  const selectedDeal = allDeals.find((d) => String(d.id) === selectedDealId) ?? allDeals[0] ?? null;
  const activeSelectedDealId = selectedDeal ? String(selectedDeal.id) : null;
  const activeKbdDealId = kbdDealId && dealIds.includes(kbdDealId) ? kbdDealId : null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (builderOpen || createDealOpen || menuOpen || hasOpenModalDialog()) return;

      const targetEl = e.target instanceof Element ? e.target : null;
      const targetTag = targetEl?.tagName.toUpperCase() ?? '';
      const inSplitList = Boolean(targetEl?.closest('.crm-pipeline-split-list'));
      const bypassListboxGuard =
        inSplitList && targetTag !== 'INPUT' && targetTag !== 'TEXTAREA' && targetTag !== 'SELECT';
      if (!bypassListboxGuard && isTypingTarget(e.target)) return;

      const key = e.key;
      const lower = key.toLowerCase();

      if (key === '1') {
        if (e.repeat) return;
        e.preventDefault();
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

      if (key === 'Enter') {
        if (e.repeat) return;
        const isInteractiveOutsideList =
          !inSplitList && Boolean(targetEl?.closest('a, button, [role="button"], [role="menuitem"], [role="tab"]'));
        if (isInteractiveOutsideList) return;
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
    builderOpen,
    createDealOpen,
    dealIds,
    menuOpen,
    router,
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
  const nonLostColumns = columns.filter((col) => String(col.stage.stage_category ?? 'open') !== 'lost');
  const liveRawCents = nonLostColumns.reduce((sum, col) => sum + col.rawCents, 0);
  const liveWeightedCents = nonLostColumns.reduce((sum, col) => sum + col.weightedCents, 0);

  return (
    <div className="crm-page crm-page-wide">
      {/* Single-row pipeline toolbar */}
      <div className="crm-pipeline-toolbar">
        <div className="crm-pipeline-toolbar-left">
          <CrmSelect
            ariaLabel="Select pipeline"
            size="sm"
            value={String(initialBoard.pipeline.slug)}
            options={pipelineOptions}
            style={{ fontSize: '0.8125rem', fontWeight: 600, minWidth: '10.5rem' }}
            onChange={(val) => router.push(`/pipeline?pipeline=${encodeURIComponent(val)}`)}
          />

          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              setBuilderView('customize');
              setBuilderOpen(true);
            }}
          >
            <Settings2 size={13} /> Manage
          </button>

          <span className="crm-toolbar-divider" aria-hidden="true" />

          <div className="crm-pipeline-metrics">
            <span className="crm-pipeline-metric">
              <span>Open</span>
              <strong className="crm-num">
                {formatCurrencyCents(liveRawCents, initialBoard.totals.currency)}
              </strong>
            </span>
            <span className="crm-pipeline-metric">
              <span>Weighted</span>
              <strong className="crm-num">
                {formatCurrencyCents(liveWeightedCents, initialBoard.totals.currency)}
              </strong>
            </span>
            <span className="crm-pipeline-metric crm-mono" style={{ fontSize: '0.75rem' }}>
              {allDeals.length} {allDeals.length === 1 ? 'deal' : 'deals'}
            </span>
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
          </div>
        </div>

        <div className="crm-pipeline-toolbar-right">
          <div className="crm-tabs" role="tablist" aria-label="Pipeline view mode">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'board'}
              className="crm-tab"
              data-active={viewMode === 'board'}
              onClick={() => setViewMode('board')}
            >
              <Kanban size={13} />
              Board
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              className="crm-tab"
              data-active={viewMode === 'list'}
              onClick={() => {
                if (activeKbdDealId) setSelectedDealId(activeKbdDealId);
                setViewMode('list');
              }}
            >
              <List size={13} />
              List
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'forecast'}
              className="crm-tab"
              data-active={viewMode === 'forecast'}
              onClick={() => setViewMode('forecast')}
            >
              <BarChart3 size={13} />
              Forecast
            </button>
          </div>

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
                  <Sparkles size={13} /> Ask Agent about slipping deals
                </button>
                <div className="crm-menu-divider" role="separator" />
                <Link
                  href="/directory/deal"
                  role="menuitem"
                  className="crm-menu-item"
                  onClick={() => setMenuOpen(false)}
                >
                  <ArrowUpRight size={13} /> View all in Directory
                </Link>
              </div>
            )}
          </div>

          <button
            type="button"
            className="crm-btn crm-btn-primary crm-btn-sm"
            onClick={() => {
              setCreateTargetStage(null);
              setCreateDealOpen(true);
            }}
          >
            <Plus size={13} /> New Deal
          </button>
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

      {/* Structured Stage-Gate remediation callout or Action Ledger approval prompt */}
      {feedback && (() => {
        const missingFields = Array.from(
          new Set((feedback.violations ?? []).map((v) => v.field).filter((f): f is string => Boolean(f))),
        );
        const hasViolations = Boolean(feedback.violations && feedback.violations.length > 0);
        const elevateDealLink = feedback.kind === 'gate_failed' && missingFields.length === 0;
        return (
          <div className={feedback.kind === 'approval_required' ? 'crm-approval-callout' : 'crm-gate-callout'} role="alert">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                <strong
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.375rem',
                    color: feedback.kind === 'approval_required' ? 'var(--ds-warning)' : 'var(--ds-danger)',
                  }}
                >
                  {feedback.kind === 'approval_required' ? <Lock size={14} /> : <AlertTriangle size={14} />}
                  <span>
                    {feedback.kind === 'approval_required' ? 'Approval required' : 'Stage-Gate blocked'}
                  </span>
                </strong>
                <span className="crm-gate-route">
                  {feedback.dealTitle} → {feedback.targetStage}
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                {feedback.kind === 'approval_required' ? (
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
                      {requestingApproval ? 'Requesting warrant...' : 'Request Action Ledger approval'}
                    </button>
                  )
                ) : (
                  <Link
                    href={`/records/deal/${encodeURIComponent(feedback.dealId)}`}
                    className={`crm-btn crm-btn-sm ${elevateDealLink ? 'crm-btn-primary' : ''}`}
                  >
                    Open Deal 360 →
                  </Link>
                )}
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={simulating}
                  onClick={handleSimulateMove}
                  title="Zero-write dry-run simulation of stage gate, forecast delta, and Action Ledger policy"
                >
                  <FlaskConical size={12} />
                  {simulating ? 'Simulating...' : 'Simulate impact'}
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  style={{ padding: '0.25rem' }}
                  aria-label="Dismiss"
                  onClick={() => setFeedback(null)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            {!hasViolations && (
              <div style={{ fontSize: '0.8125rem' }}>{feedback.message}</div>
            )}

            {hasViolations && (
              <ul className="crm-gate-violations">
                {feedback.violations!.map((v, i) => (
                  <li key={i}>{sentenceCase(v.message)}</li>
                ))}
              </ul>
            )}

            {feedback.simulation && (
              <div
                style={{
                  padding: '0.5rem 0.75rem',
                  borderRadius: 'var(--ds-radius-sm)',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '0.625rem',
                  fontSize: '0.75rem',
                }}
              >
                <span className="crm-pill crm-pill-agent crm-mono">Zero-Write Dry-Run</span>
                <span className="crm-num">
                  Weighted Δ:{' '}
                  <strong>
                    {(feedback.simulation.impact.weighted_delta_cents ?? 0) >= 0 ? '+' : ''}
                    {formatCurrencyCents(
                      feedback.simulation.impact.weighted_delta_cents ?? 0,
                      feedback.simulation.impact.currency ?? 'USD',
                    )}
                  </strong>
                </span>
                <span className="crm-pill crm-mono">
                  Ledger: {feedback.simulation.ledger_verdict.verdict} ({feedback.simulation.ledger_verdict.source})
                </span>
                <span className="crm-dim crm-mono">
                  Flows: {feedback.simulation.downstream_flows.join(', ')}
                </span>
                <span className="crm-dim crm-mono" style={{ marginLeft: 'auto' }}>
                  {feedback.simulation.simulation_digest.slice(0, 20)}…
                </span>
              </div>
            )}

            {feedback.approvalRequest?.status === 'pending_approval' && (
              <div style={{ fontSize: '0.8125rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <span className="crm-pill crm-pill-warn crm-mono">
                  Action {feedback.approvalRequest.actionId ?? 'pending'}
                </span>
                <span>Warrant queued in Action Ledger. Once approved, this deal moves automatically.</span>
              </div>
            )}
            {feedback.approvalRequest?.status === 'error' && (
              <div style={{ fontSize: '0.8125rem', color: 'var(--ds-danger)', fontWeight: 500 }}>
                {feedback.approvalRequest.message}
              </div>
            )}

            {/* 3-Second Inline Stage-Gate Remediation Drawer */}
            {feedback.kind === 'gate_failed' && missingFields.length > 0 && (
              <form
                onSubmit={handleInlineRemediate}
                style={{
                  marginTop: '0.375rem',
                  paddingTop: '0.625rem',
                  borderTop: '1px solid color-mix(in srgb, var(--ds-danger) 20%, transparent)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'flex-end',
                  gap: '0.625rem',
                }}
              >
                {missingFields.map((field) => {
                  const meta = fieldInputMeta(field);
                  const inputId = `gate-remediate-${feedback.dealId}-${field}`;
                  return (
                    <div
                      key={field}
                      className="crm-form-field"
                      style={{ minWidth: '11rem', flex: '0 1 13rem' }}
                    >
                      <label htmlFor={inputId} className="crm-form-label" style={{ color: 'var(--ds-foreground)' }}>
                        {meta.label}
                      </label>
                      <input
                        id={inputId}
                        className={`crm-input${meta.type === 'date' || meta.type === 'currency' || meta.type === 'percent' ? ' crm-num' : ''}`}
                        style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.8125rem', backgroundColor: 'var(--ds-card)' }}
                        type={meta.type === 'date' ? 'date' : meta.type === 'currency' || meta.type === 'percent' ? 'number' : 'text'}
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
                      />
                    </div>
                  );
                })}
                <button
                  type="submit"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  disabled={remediating}
                >
                  <Check size={13} />
                  {remediating ? 'Saving & advancing...' : `Save & move to ${feedback.targetStage}`}
                </button>
              </form>
            )}
          </div>
        );
      })()}

      {allDeals.length === 0 ? (
        <div className="crm-empty-card">
          <div className="crm-empty-icon" aria-hidden="true">
            <TrendingUp size={20} />
          </div>
          <h2 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 600 }}>
            Start your {String(initialBoard.pipeline.name)} pipeline
          </h2>
          <p className="crm-muted" style={{ margin: 0, maxWidth: '28rem' }}>
            {columns.length} GitOps stages with integer-cents probability forecasting and Stage-Gate Blueprints are
            configured and ready.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.375rem' }}>
            <Link href="/directory/deal" className="crm-btn crm-btn-primary">
              Browse Deals
            </Link>
            <Link href="/directory/company" className="crm-btn">
              Import CSV with dedupe
            </Link>
          </div>
        </div>
      ) : viewMode === 'board' ? (
        <div className="crm-board">
          {columns.map((col) => {
            const st = col.stage;
            const gate = (st.stage_gate_json ?? {}) as {
              required_fields?: string[];
              required_link_roles?: string[];
              requires_approval?: boolean;
            };
            const hasGate =
              Boolean(gate.requires_approval) ||
              (gate.required_fields?.length ?? 0) > 0 ||
              (gate.required_link_roles?.length ?? 0) > 0;
            const rottingDays = st.rotting_days ? Number(st.rotting_days) : null;
            const stageSlug = String(st.slug);
            const stageCategory = String(st.stage_category ?? 'open');
            const probPct = stageCategory === 'lost' ? 0 : Math.round(Number(st.probability_bps ?? 0) / 100);
            const slaSuffix = rottingDays !== null ? ` · ${rottingDays}d SLA` : '';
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
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0, flex: 1 }}>
                      <StageProgressRing
                        probabilityBps={Number(st.probability_bps ?? 0)}
                        stageCategory={stageCategory}
                      />
                      <span
                        title={String(st.name)}
                        style={{
                          fontWeight: 600,
                          fontSize: '0.8125rem',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          minWidth: 0,
                        }}
                      >
                        {String(st.name)}
                      </span>
                      <span
                        className="crm-dim crm-num"
                        style={{
                          fontSize: '0.6875rem',
                          fontWeight: 500,
                          padding: '0.0625rem 0.375rem',
                          borderRadius: 'var(--ds-radius-pill)',
                          backgroundColor: 'var(--ds-subtle)',
                          flexShrink: 0,
                        }}
                      >
                        {col.dealCount}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem', flexShrink: 0 }}>
                      {hasGate && (
                        <span
                          className={`crm-pill ${gate.requires_approval ? 'crm-pill-warn' : ''}`}
                          style={{ fontSize: '0.625rem', padding: '0.0625rem 0.375rem', gap: '0.25rem' }}
                          title={
                            gate.requires_approval
                              ? 'Stage requires Action Ledger approval warrant'
                              : 'Stage-Gate Blueprint active'
                          }
                        >
                          {gate.requires_approval ? <Lock size={9} /> : <ShieldCheck size={9} />}
                          {gate.requires_approval ? 'Approval' : 'Gate'}
                        </span>
                      )}
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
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
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem', minWidth: 0 }}>
                    <span
                      className="crm-num"
                      style={{
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        color: stageCategory === 'lost' ? 'var(--ds-muted)' : 'var(--ds-foreground)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {formatCurrencyCents(col.rawCents, initialBoard.totals.currency)}
                    </span>
                    <span
                      className="crm-dim crm-num"
                      style={{
                        fontSize: '0.6875rem',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {stageCategory === 'lost'
                        ? `0%${slaSuffix}`
                        : col.dealCount > 0
                          ? `Wt ${formatCurrencyCents(col.weightedCents, initialBoard.totals.currency)} · ${probPct}%${slaSuffix}`
                          : `${probPct}%${slaSuffix}`}
                    </span>
                  </div>
                </div>

                {col.deals.length === 0 ? (
                  <div className="crm-stage-empty">
                    <span className="crm-muted" style={{ fontSize: '0.75rem', fontWeight: 500 }}>
                      {isDropTarget ? 'Drop here' : 'No deals'}
                    </span>
                    {gate.requires_approval && (
                      <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                        Requires approval
                      </span>
                    )}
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
                    const hasAmount =
                      deal.amount_cents !== null && deal.amount_cents !== undefined && amountCents > 0;
                    const closeDate = deal.close_date ? String(deal.close_date) : null;
                    const ownerLabel = deal.owner_id ? String(deal.owner_id).trim() : 'Unassigned';
                    const daysInStage = Number(deal.days_in_stage ?? 0);
                    const linkedCount = Number(deal.linked_count ?? 0);
                    const health = computeDealHealthScore({
                      title: String(deal.title ?? ''),
                      stageSlug: String(deal.stage_slug ?? col.stage.slug ?? ''),
                      status: String(deal.status ?? 'open'),
                      amountCents,
                      closeDate: closeDate ? String(closeDate) : null,
                      daysInStage,
                      rottingDays: Number(col.stage.rotting_days ?? 14),
                      isRotting: Boolean(deal.is_rotting),
                      committeeCount: linkedCount,
                    });
                    return (
                      <article
                        key={dealId}
                        className="crm-deal-card"
                        data-highlight={highlight}
                        data-kbd-active={activeKbdDealId === dealId ? 'true' : undefined}
                        data-dragging={draggingDealId === dealId ? 'true' : undefined}
                        draggable={busyDealId !== dealId}
                        onClick={() => setKbdDealId(dealId)}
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
                        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.375rem', minWidth: 0 }}>
                          <Link
                            href={`/records/deal/${dealId}`}
                            style={{
                              fontWeight: 600,
                              fontSize: '0.8125rem',
                              lineHeight: 1.35,
                              color: 'var(--ds-foreground)',
                              textDecoration: 'none',
                              overflowWrap: 'anywhere',
                              minWidth: 0,
                            }}
                          >
                            {String(deal.title)}
                          </Link>
                          <span
                            className="crm-dim"
                            aria-hidden="true"
                            title="Drag card onto another stage column"
                            style={{ flexShrink: 0, paddingTop: '0.125rem', opacity: 0.45 }}
                          >
                            <GripVertical size={13} />
                          </span>
                        </div>

                        <div style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', minWidth: 0 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '0.375rem',
                              color: companyName ? 'var(--ds-muted)' : 'var(--ds-dim)',
                              minWidth: 0,
                            }}
                          >
                            <Building2 size={12} style={{ flexShrink: 0, color: 'var(--ds-dim)' }} />
                            <span
                              style={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                minWidth: 0,
                              }}
                              title={companyName || undefined}
                            >
                              {companyName || 'No company'}
                            </span>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                            <DollarSign size={12} style={{ flexShrink: 0, color: 'var(--ds-dim)' }} />
                            {hasAmount ? (
                              <span
                                className="crm-num"
                                style={{ fontWeight: 600, fontSize: '0.8125rem', color: 'var(--ds-foreground)' }}
                              >
                                {formatCurrencyCents(amountCents, String(deal.currency ?? 'USD'))}
                              </span>
                            ) : (
                              <span className="crm-dim">No amount</span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                            <Calendar size={12} style={{ flexShrink: 0, color: 'var(--ds-dim)' }} />
                            {closeDate ? (
                              <span className="crm-num" style={{ color: 'var(--ds-muted)' }}>
                                {formatShortDate(closeDate)}
                              </span>
                            ) : (
                              <span className="crm-dim">No close date</span>
                            )}
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              gap: '0.375rem 0.625rem',
                              paddingTop: '0.125rem',
                              color: 'var(--ds-dim)',
                              fontSize: '0.6875rem',
                              minWidth: 0,
                            }}
                          >
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.25rem',
                                maxWidth: '8rem',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              title={ownerLabel}
                            >
                              <User size={11} style={{ flexShrink: 0 }} />
                              {ownerLabel}
                            </span>

                            {Boolean(deal.is_rotting) ? (
                              <span
                                className="crm-pill crm-pill-danger crm-mono"
                                style={{ fontSize: '0.6875rem', padding: '0 0.375rem', gap: '0.25rem' }}
                              >
                                <Clock size={10} />
                                {daysInStage}d rotting
                              </span>
                            ) : (
                              <span className="crm-mono" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                                <Clock size={11} />
                                {daysInStage}d
                              </span>
                            )}

                            {linkedCount > 0 && (
                              <span
                                className="crm-mono"
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                                title={`${linkedCount} buying committee ${linkedCount === 1 ? 'contact' : 'contacts'}`}
                              >
                                <Users size={11} />
                                {linkedCount}
                              </span>
                            )}

                            <span
                              className={`crm-pill crm-mono ${
                                health.band === 'healthy'
                                  ? 'crm-pill-ok'
                                  : health.band === 'watch'
                                    ? 'crm-pill-warn'
                                    : 'crm-pill-danger'
                              }`}
                              style={{ fontSize: '0.6875rem', padding: '0 0.375rem', marginLeft: 'auto' }}
                              title={`Deal Health ${health.score}/100 (${health.label}): ${health.topCue}`}
                            >
                              {health.score}
                            </span>
                          </div>
                        </div>

                        {Boolean(deal.is_rotting) && (
                          <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                            <StaleDealRescueButton
                              dealId={dealId}
                              dealTitle={String(deal.title)}
                              compact
                            />
                          </div>
                        )}

                        <DealStageSelect
                          dealTitle={String(deal.title)}
                          stageSlug={String(deal.stage_slug)}
                          stages={stageList}
                          disabled={busyDealId === dealId}
                          onChange={(nextSlug) => void moveDealStage(deal, nextSlug)}
                        />
                      </article>
                    );
                  })
                )}
              </div>
            );
          })}
        </div>
      ) : viewMode === 'forecast' ? (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
              Quarterly Commit, Best Case, Rep Quota Attainment &amp; Multi-Touch Attribution
            </span>
            <CrmSelect
              ariaLabel="Select fiscal quarter"
              size="sm"
              mono
              align="right"
              value={forecastQuarter}
              options={forecastQuarterOptions}
              style={{ minWidth: '7.25rem' }}
              onChange={setForecastQuarter}
            />
          </div>
          {loadingForecast && !forecast ? (
            <div className="crm-card" style={{ padding: '1.5rem', textAlign: 'center' }}>
              <span className="crm-muted">Loading quarterly forecast, quotas, and attribution...</span>
            </div>
          ) : (
            <>
              <div className="crm-kpi-strip">
                <div className="crm-kpi-card">
                  <div className="crm-kpi-label">Closed Won ({forecast?.fiscal_quarter ?? 'Current Quarter'})</div>
                  <div className="crm-kpi-value">
                    {formatCurrencyCents(forecast?.totals.closed_won_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-kpi-sub crm-num">
                    {forecast?.totals.attainment_bps !== null && forecast?.totals.attainment_bps !== undefined
                      ? `${(forecast.totals.attainment_bps / 100).toFixed(1)}% of team quota`
                      : 'No team quota set for this quarter'}
                  </div>
                </div>
                <div className="crm-kpi-card">
                  <div className="crm-kpi-label">Commit Forecast</div>
                  <div className="crm-kpi-value">
                    {formatCurrencyCents(forecast?.totals.commit_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-kpi-sub crm-num">
                    Manager call: {formatCurrencyCents(forecast?.totals.manager_commit_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                </div>
                <div className="crm-kpi-card">
                  <div className="crm-kpi-label">Best Case</div>
                  <div className="crm-kpi-value">
                    {formatCurrencyCents(forecast?.totals.best_case_cents ?? 0, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-kpi-sub">
                    Mid-to-late probability deals
                  </div>
                </div>
                <div className="crm-kpi-card">
                  <div className="crm-kpi-label">Open Pipeline (Weighted)</div>
                  <div className="crm-kpi-value">
                    {formatCurrencyCents(forecast?.totals.weighted_pipeline_cents ?? liveWeightedCents, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                  <div className="crm-kpi-sub crm-num">
                    Raw: {formatCurrencyCents(forecast?.totals.pipeline_cents ?? liveRawCents, forecast?.currency ?? initialBoard.totals.currency)}
                  </div>
                </div>
              </div>

              <div className="crm-table-wrap">
                <table className="crm-table">
                  <thead>
                    <tr>
                      <th>Owner</th>
                      <th style={{ textAlign: 'right' }}>Deals</th>
                      <th style={{ textAlign: 'right' }}>Quota</th>
                      <th style={{ textAlign: 'right' }}>Closed Won</th>
                      <th style={{ textAlign: 'right' }}>Commit</th>
                      <th style={{ textAlign: 'right' }}>Best Case</th>
                      <th style={{ textAlign: 'right' }}>Commit Attainment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(forecast?.reps ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="crm-muted" style={{ textAlign: 'center', padding: '1rem' }}>
                          No forecast rows in this quarter yet.
                        </td>
                      </tr>
                    ) : (
                      (forecast?.reps ?? []).map((rep) => (
                        <tr key={rep.owner_id}>
                          <td style={{ fontWeight: 600 }}>{rep.owner_id}</td>
                          <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{rep.deal_count}</td>
                          <td className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {formatCurrencyCents(rep.quota_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
                            {formatCurrencyCents(rep.closed_won_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {formatCurrencyCents(rep.commit_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {formatCurrencyCents(rep.best_case_cents, forecast?.currency ?? 'USD')}
                          </td>
                          <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {rep.commit_attainment_bps !== null ? (
                              <span
                                className={`crm-pill crm-num ${
                                  rep.commit_attainment_bps >= 10000
                                    ? 'crm-pill-ok'
                                    : rep.commit_attainment_bps < 7000
                                      ? 'crm-pill-warn'
                                      : ''
                                }`}
                              >
                                {(rep.commit_attainment_bps / 100).toFixed(1)}%
                              </span>
                            ) : (
                              <span className="crm-dim">—</span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {attribution.length > 0 && (
                <div className="crm-card" style={{ padding: '1rem' }}>
                  <div className="crm-kpi-label" style={{ marginBottom: '0.625rem' }}>
                    Multi-Touch Channel Revenue Attribution
                  </div>
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    {attribution.map((row) => (
                      <div
                        key={row.channel}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem 0.75rem',
                          fontSize: '0.8125rem',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>
                          {formatHumanLabel(row.channel)}{' '}
                          <span className="crm-dim crm-num" style={{ fontWeight: 400 }}>
                            ({row.deal_count} deals · {row.touch_count} touches)
                          </span>
                        </span>
                        <span className="crm-num" style={{ whiteSpace: 'nowrap' }}>
                          Won <strong>{formatCurrencyCents(row.closed_won_credit_cents, forecast?.currency ?? 'USD')}</strong> · Pipeline{' '}
                          {formatCurrencyCents(row.open_pipeline_credit_cents, forecast?.currency ?? 'USD')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="crm-pipeline-split">
          <div className="crm-pipeline-split-list" role="listbox" aria-label="Pipeline deals">
            {allDeals.map((deal) => {
              const dealId = String(deal.id);
              const dealTitle = String(deal.title ?? 'Untitled deal');
              const companyName = deal.company_name ? String(deal.company_name).trim() : 'No company';
              const stageSlug = String(deal.stage_slug ?? '');
              const stageMeta = stageList.find((s) => s.slug === stageSlug);
              const stageCategory = stageMeta?.stageCategory ?? 'open';
              const probBps = Number(deal.probability_bps ?? stageMeta?.probabilityBps ?? 0);
              const tone = stagePastelTone(stageCategory, probBps);
              const avatar = brandAvatarMeta(companyName !== 'No company' ? companyName : dealTitle);
              const amountCents = Number(deal.amount_cents ?? 0);
              const daysInStage = Number(deal.days_in_stage ?? 0);
              const isRotting = Boolean(deal.is_rotting);
              const isSelected = activeSelectedDealId === dealId;

              return (
                <button
                  key={dealId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className="crm-pipeline-split-row"
                  data-selected={isSelected ? 'true' : undefined}
                  data-kbd-active={activeKbdDealId === dealId ? 'true' : undefined}
                  onClick={() => {
                    setSelectedDealId(dealId);
                    setKbdDealId(dealId);
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0, flex: 1 }}>
                    <span
                      className="crm-brand-avatar"
                      style={{ backgroundColor: avatar.bg, color: avatar.fg }}
                      aria-hidden="true"
                    >
                      {avatar.monogram}
                    </span>
                    <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          fontWeight: 600,
                          fontSize: '0.8125rem',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {dealTitle}
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                        <span
                          className="crm-pastel-tag"
                          data-tone={tone}
                          style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                        >
                          {stageNameOf(stageSlug)}
                        </span>
                        <span
                          className="crm-dim"
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            minWidth: 0,
                          }}
                        >
                          {companyName}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'grid', justifyItems: 'end', gap: '0.25rem', flexShrink: 0 }}>
                    <span className="crm-num" style={{ fontWeight: 600, fontSize: '0.8125rem' }}>
                      {formatCurrencyCents(amountCents, String(deal.currency ?? initialBoard.totals.currency))}
                    </span>
                    {isRotting ? (
                      <span
                        className="crm-pastel-tag crm-mono"
                        data-tone="rose"
                        style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                      >
                        Rotting · {daysInStage}d
                      </span>
                    ) : stageCategory === 'lost' ? (
                      <span
                        className="crm-pastel-tag"
                        data-tone="slate"
                        style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                      >
                        Closed lost
                      </span>
                    ) : (
                      <span
                        className="crm-pastel-tag"
                        data-tone="emerald"
                        style={{ fontSize: '0.6875rem', padding: '0.0625rem 0.4375rem' }}
                        title="Healthy deal momentum inside stage SLA"
                      >
                        ⚡ {stageCategory === 'won' ? 'Won' : 'Moving'}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {selectedDeal && (() => {
            const dealId = String(selectedDeal.id);
            const dealTitle = String(selectedDeal.title ?? 'Untitled deal');
            const companyName = selectedDeal.company_name ? String(selectedDeal.company_name).trim() : 'Unlinked company';
            const stageSlug = String(selectedDeal.stage_slug ?? '');
            const currentColIdx = columns.findIndex((c) => String(c.stage.slug) === stageSlug);
            const currentCol = currentColIdx >= 0 ? columns[currentColIdx] : columns[0];
            const nextCol =
              currentColIdx >= 0 && currentColIdx + 1 < columns.length
                ? columns[currentColIdx + 1]
                : currentCol;
            const stageCategory = String(currentCol?.stage.stage_category ?? 'open');
            const probBps = Number(selectedDeal.probability_bps ?? currentCol?.stage.probability_bps ?? 0);
            const probPct = stageCategory === 'lost' ? 0 : Math.round(probBps / 100);
            const currency = String(selectedDeal.currency ?? initialBoard.totals.currency);
            const amountCents = Number(selectedDeal.amount_cents ?? 0);
            const weightedCents = Number(selectedDeal.weighted_cents ?? Math.round((amountCents * probBps) / 10000));
            const closeDate = selectedDeal.close_date ? String(selectedDeal.close_date) : null;
            const daysInStage = Number(selectedDeal.days_in_stage ?? 0);
            const rottingSla = currentCol?.stage.rotting_days ? Number(currentCol.stage.rotting_days) : null;
            const isRotting = Boolean(selectedDeal.is_rotting);
            const ownerLabel = selectedDeal.owner_id ? String(selectedDeal.owner_id).trim() : 'unassigned';
            const linkedCount = Number(selectedDeal.linked_count ?? 0);
            const avatar = brandAvatarMeta(companyName !== 'Unlinked company' ? companyName : dealTitle);
            const stageName = stageNameOf(stageSlug);

            const targetStageObj = nextCol?.stage ?? currentCol?.stage;
            const targetStageName = targetStageObj ? String(targetStageObj.name) : stageName;
            const isNextDifferent = Boolean(targetStageObj && String(targetStageObj.slug) !== stageSlug);
            const targetGate = ((targetStageObj?.stage_gate_json ?? {}) as {
              required_fields?: string[];
              required_link_roles?: string[];
              rules?: Array<{ id?: string; field?: string; message?: string }>;
              requires_approval?: boolean;
            });
            const reqFields = targetGate.required_fields ?? [];
            const reqRoles = targetGate.required_link_roles ?? [];
            const gateRules = targetGate.rules ?? [];
            const requiresApproval = Boolean(targetGate.requires_approval);
            const hasGateRules = reqFields.length > 0 || reqRoles.length > 0 || gateRules.length > 0 || requiresApproval;

            const amountText = formatCurrencyCents(amountCents, currency);
            const stakeholderPhrase =
              linkedCount === 0
                ? 'no linked buying committee stakeholders yet'
                : `${linkedCount} linked buying committee ${linkedCount === 1 ? 'stakeholder' : 'stakeholders'}`;
            const closePhrase = closeDate
              ? `Target close is ${formatShortDate(closeDate)}`
              : 'No target close date is set yet';
            const slaPhrase = isRotting
              ? `At ${daysInStage} days in ${stageName}${rottingSla ? ` (past the ${rottingSla}-day stage SLA)` : ''}, this deal is flagged as rotting and needs immediate re-engagement.`
              : `Momentum is healthy at ${daysInStage} ${daysInStage === 1 ? 'day' : 'days'} in ${stageName}${rottingSla ? ` (inside the ${rottingSla}-day SLA)` : ''}.`;
            const narrativeSummary = `${dealTitle} (${amountText}) with ${companyName} is currently in ${stageName} (${probPct}% probability), owned by ${ownerLabel} with ${stakeholderPhrase}. ${closePhrase}. ${slaPhrase}`;

            return (
              <section className="crm-pipeline-split-detail" aria-label={`Overview for ${dealTitle}`}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
                  <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0, flex: '1 1 16rem' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                      <span className="crm-kpi-label" style={{ textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                        Overview
                      </span>
                      {isRotting ? (
                        <span className="crm-pastel-tag crm-mono" data-tone="rose">
                          Rotting · {daysInStage}d{rottingSla ? ` / ${rottingSla}d SLA` : ''}
                        </span>
                      ) : (
                        <span className="crm-pastel-tag" data-tone="emerald">
                          ⚡ Healthy momentum
                        </span>
                      )}
                    </div>
                    <h2 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 600, letterSpacing: '-0.015em', overflowWrap: 'anywhere' }}>
                      {dealTitle}
                    </h2>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8125rem', color: 'var(--ds-muted)' }}>
                      <span
                        className="crm-brand-avatar"
                        style={{ backgroundColor: avatar.bg, color: avatar.fg }}
                        aria-hidden="true"
                      >
                        {avatar.monogram}
                      </span>
                      <span>{companyName}</span>
                      <span className="crm-dim">·</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <User size={12} aria-hidden="true" /> {ownerLabel}
                      </span>
                      <span className="crm-dim">·</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <Users size={12} aria-hidden="true" /> {linkedCount} {linkedCount === 1 ? 'stakeholder' : 'stakeholders'}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                    <CrmSelect
                      ariaLabel={`Change stage for ${dealTitle}`}
                      size="sm"
                      align="right"
                      disabled={busyDealId === dealId}
                      value={stageSlug}
                      options={stageSelectOptions}
                      style={{ fontWeight: 500, minWidth: '9.5rem' }}
                      onChange={(val) => handleStageChange(selectedDeal, val)}
                    />
                    <Link href={`/records/deal/${encodeURIComponent(dealId)}`} className="crm-btn crm-btn-sm">
                      Open Deal 360 →
                    </Link>
                  </div>
                </div>

                {/* Clean 3-stat strip */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(9rem, 1fr))',
                    gap: '0.75rem',
                    paddingBlock: '0.875rem',
                    borderTop: '1px solid var(--ds-line)',
                    borderBottom: '1px solid var(--ds-line)',
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.1875rem' }}>
                    <span className="crm-kpi-label">Amount</span>
                    <span className="crm-num" style={{ fontSize: '1.125rem', fontWeight: 600 }}>
                      {amountText}
                    </span>
                    <span className="crm-dim">{currency} gross value</span>
                  </div>
                  <div style={{ display: 'grid', gap: '0.1875rem' }}>
                    <span className="crm-kpi-label">Weighted ({probPct}%)</span>
                    <span className="crm-num" style={{ fontSize: '1.125rem', fontWeight: 600 }}>
                      {formatCurrencyCents(weightedCents, currency)}
                    </span>
                    <span className="crm-dim">{stageName} probability</span>
                  </div>
                  <div style={{ display: 'grid', gap: '0.1875rem' }}>
                    <span className="crm-kpi-label">Close date &amp; Days in stage</span>
                    <span className="crm-num" style={{ fontSize: '1.125rem', fontWeight: 600 }}>
                      {closeDate ? formatShortDate(closeDate) : 'Unset'}
                    </span>
                    <span className="crm-dim crm-mono">
                      {daysInStage}d in stage{rottingSla ? ` · ${rottingSla}d SLA` : ''}
                    </span>
                  </div>
                </div>

                {/* Narrative Summary */}
                <div style={{ display: 'grid', gap: '0.375rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.8125rem', fontWeight: 600 }}>Summary</h3>
                  <p style={{ margin: 0, fontSize: '0.875rem', lineHeight: 1.55, color: 'var(--ds-foreground)' }}>
                    {narrativeSummary}
                  </p>
                </div>

                {/* Stage-Gate Readiness */}
                <div
                  style={{
                    display: 'grid',
                    gap: '0.625rem',
                    paddingTop: '0.875rem',
                    borderTop: '1px solid var(--ds-line)',
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                      {requiresApproval ? (
                        <Lock size={14} style={{ color: 'var(--ds-warning)' }} aria-hidden="true" />
                      ) : (
                        <ShieldCheck size={14} style={{ color: 'var(--ds-success)' }} aria-hidden="true" />
                      )}
                      <h3 style={{ margin: 0, fontSize: '0.8125rem', fontWeight: 600 }}>
                        Stage-Gate Readiness {isNextDifferent ? `for ${targetStageName}` : `(${targetStageName})`}
                      </h3>
                    </div>
                    <span className="crm-pastel-tag" data-tone={requiresApproval ? 'amber' : 'emerald'}>
                      {requiresApproval ? 'Action Ledger approval required' : 'Auto-eligible entry'}
                    </span>
                  </div>

                  {!hasGateRules ? (
                    <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                      No extra entry restrictions configured for {targetStageName}. Ready to advance when confirmed.
                    </p>
                  ) : (
                    <div style={{ display: 'grid', gap: '0.375rem', fontSize: '0.8125rem' }}>
                      {reqFields.map((field) => {
                        const ok = isDealFieldSatisfied(selectedDeal, field);
                        const label = field === 'amount_cents' ? 'Deal amount' : formatHumanLabel(field);
                        return (
                          <div key={field} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                            <span>Required field: <strong>{label}</strong></span>
                            <span className="crm-pastel-tag" data-tone={ok ? 'emerald' : 'rose'}>
                              {ok ? 'Ready' : 'Missing'}
                            </span>
                          </div>
                        );
                      })}
                      {reqRoles.map((role) => {
                        const ok = linkedCount > 0;
                        return (
                          <div key={role} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                            <span>Required stakeholder role: <strong>{formatHumanLabel(role)}</strong></span>
                            <span className="crm-pastel-tag" data-tone={ok ? 'blue' : 'amber'}>
                              {ok ? `${linkedCount} linked` : 'Needs link'}
                            </span>
                          </div>
                        );
                      })}
                      {gateRules.map((rule, idx) => (
                        <div key={rule.id ?? idx} className="crm-muted" style={{ fontSize: '0.75rem' }}>
                          Rule: {rule.message ?? formatHumanLabel(rule.id ?? 'gate_rule')}
                        </div>
                      ))}
                      {requiresApproval && (
                        <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                          Entering {targetStageName} triggers an audited Action Ledger approval warrant before advancing.
                        </div>
                      )}
                    </div>
                  )}

                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', marginTop: '0.25rem' }}>
                    <button
                      type="button"
                      className="crm-btn crm-btn-primary crm-btn-sm"
                      onClick={() =>
                        dispatchRevenueAgentAsk({
                          question: `Review deal "${dealTitle}" (${amountText}, ${stageName}) for stage-gate readiness, risks, and the highest-leverage next step.`,
                          routeContext: '/pipeline',
                          recordObjectSlug: 'deal',
                          recordId: dealId,
                          recordTitle: dealTitle,
                        })
                      }
                    >
                      <Sparkles size={13} aria-hidden="true" /> Ask Agent
                    </button>
                    {isRotting && (
                      <StaleDealRescueButton
                        dealId={dealId}
                        dealTitle={dealTitle}
                        compact
                      />
                    )}
                    <Link href={`/records/deal/${encodeURIComponent(dealId)}`} className="crm-btn crm-btn-ghost crm-btn-sm">
                      Inspect timeline →
                    </Link>
                  </div>
                </div>
              </section>
            );
          })()}
        </div>
      )}

      {allDeals.length > 0 && (viewMode === 'board' || viewMode === 'list') && (
        <div
          className="crm-dim crm-kbd-hint-bar"
          aria-label="Keyboard shortcuts"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '0.5rem 0.75rem',
            paddingTop: '0.25rem',
            fontSize: '0.75rem',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem' }}>
            <span className="crm-kbd-pair">
              <kbd className="crm-kbd">J</kbd>
              <kbd className="crm-kbd">K</kbd>
            </span>
            <span>move</span>
          </span>
          <span aria-hidden="true">·</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem' }}>
            <kbd className="crm-kbd">Enter</kbd>
            <span>open</span>
          </span>
          <span aria-hidden="true">·</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem' }}>
            <span className="crm-kbd-pair">
              <kbd className="crm-kbd">1</kbd>
              <kbd className="crm-kbd">2</kbd>
              <kbd className="crm-kbd">3</kbd>
            </span>
            <span>view</span>
          </span>
          <span aria-hidden="true">·</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem' }}>
            <kbd className="crm-kbd">C</kbd>
            <span>new deal</span>
          </span>
        </div>
      )}

      <CreateRecordDialog
        open={createDealOpen}
        initialObjectSlug="deal"
        allowSwitchObject={false}
        defaultPipelineSlug={String(initialBoard.pipeline.slug)}
        pipelineStages={dialogStageList}
        onClose={() => {
          setCreateDealOpen(false);
          setCreateTargetStage(null);
        }}
        onCreated={(_slug, rec) => {
          const targetStage = String(rec.stage_slug ?? stageList[0]?.slug ?? 'qualification');
          const targetMeta = stageList.find((s) => s.slug === targetStage);
          const amt = Number(rec.amount_cents ?? 0);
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
          setColumns((prev) =>
            prev.map((col) => {
              if (String(col.stage.slug) !== targetStage) return col;
              const nextDeals = [{ ...rec, probability_bps: prob, weighted_cents: weighted }, ...col.deals];
              return {
                ...col,
                deals: nextDeals,
                dealCount: nextDeals.length,
                rawCents: col.rawCents + amt,
                weightedCents: col.weightedCents + weighted,
              };
            }),
          );
          router.refresh();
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
              router.refresh();
            }
          }}
        />
      )}

      {outcomePrompt && (
        <DealOutcomeDialog
          open={Boolean(outcomePrompt)}
          dealId={outcomePrompt.dealId}
          dealTitle={outcomePrompt.dealTitle}
          defaultOutcome={outcomePrompt.defaultOutcome}
          existingCustomFields={outcomePrompt.existingCustomFields}
          onClose={() => setOutcomePrompt(null)}
          onRecorded={() => {
            setOutcomePrompt(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
