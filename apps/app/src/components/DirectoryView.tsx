'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Archive,
  ArrowUpRight,
  Bookmark,
  Briefcase,
  Building2,
  Calendar,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Columns3,
  Copy,
  DollarSign,
  Download,
  ExternalLink,
  Filter,
  GitMerge,
  Globe,
  ListPlus,
  Mail,
  PanelRightOpen,
  Pencil,
  Plus,
  Search,
  Send,
  Share2,
  Sparkles,
  Table2,
  Tag,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import type { FilterChip, FilterNode } from '@archwayai/crm-contracts';
import {
  buildFilterAstFromRules,
  evaluateRecordAgainstAst,
  getFilterFields,
  parseFilterAstToRules,
  readRecordField,
  type FilterRuleSet,
} from '@/lib/directory-filter-ast';
import {
  buildFilteredDirectoryCsv,
  cadenceSkipReason,
  isInlineEditableField,
  parseInlineFieldValue,
  parseMoneyToCents,
  type CadenceSkipReason,
} from '@/lib/directory-inline-csv';
import {
  formatCurrencyCents,
  formatHumanLabel,
  formatShortDate,
  recordDisplayTitle,
} from '@/lib/format';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { AiReasoningCell, deriveAccountGrade, type PastelTone } from './AiReasoningCell';
import { AutoCaptureQueueCard } from './AutoCaptureQueueCard';
import { CreateRecordDialog } from './CreateRecordDialog';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { CsvImportDialog } from './CsvImportDialog';
import { DirectoryCalendarView } from './DirectoryCalendarView';
import { DirectoryFilterBuilder } from './DirectoryFilterBuilder';
import { DuplicateMergeDialog } from './DuplicateMergeDialog';

interface CuratedListEntry {
  record_id: string;
  label: string;
  sublabel?: string;
  warmth?: number;
  arr_cents?: number;
  values?: Record<string, string>;
}

interface SavedViewRow {
  id?: string;
  slug: string;
  name: string;
  object_slug: string;
  view_type?: string;
  filter_ast_json?: FilterNode | null;
  sort_json?: {
    field?: string;
    direction?: 'asc' | 'desc';
    columns?: string[];
    query?: string;
  } | null;
  visibility?: string;
}

interface ColumnDef {
  key: string;
  label: string;
  align?: 'left' | 'right';
  locked?: boolean;
  money?: boolean;
  fieldType?: string;
}

const AVATAR_PALETTE: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: 'color-mix(in srgb, var(--ds-info) 15%, var(--ds-card))', fg: 'var(--ds-info)' },
  { bg: 'color-mix(in srgb, var(--ds-success) 15%, var(--ds-card))', fg: 'var(--ds-success)' },
  { bg: 'color-mix(in srgb, #7c3aed 15%, var(--ds-card))', fg: '#7c3aed' },
  { bg: 'color-mix(in srgb, var(--ds-warning) 16%, var(--ds-card))', fg: 'var(--ds-warning)' },
  { bg: 'color-mix(in srgb, var(--ds-danger) 14%, var(--ds-card))', fg: 'var(--ds-danger)' },
  { bg: 'var(--ds-subtle)', fg: 'var(--ds-foreground)' },
];

const CATEGORICAL_TONES: readonly PastelTone[] = ['blue', 'purple', 'amber', 'emerald', 'rose', 'slate'];

function hashLabel(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function avatarColors(label: string): { bg: string; fg: string } {
  const key = label.trim().toLowerCase() || 'record';
  return AVATAR_PALETTE[hashLabel(key) % AVATAR_PALETTE.length]!;
}

function entityMonogram(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return '??';
  const tokens = cleaned.split(/[\s·/._-]+/).filter((t) => /[a-z0-9]/i.test(t));
  if (tokens.length === 0) return cleaned.slice(0, 2).toUpperCase();
  const first = tokens[0]!.replace(/[^a-z0-9]/gi, '');
  if (/^[A-Z]{2,3}$/.test(first)) return first.slice(0, 2);
  if (tokens.length >= 2) {
    const a = first.charAt(0);
    const b = tokens[1]!.replace(/[^a-z0-9]/gi, '').charAt(0);
    if (a && b) return `${a}${b}`.toUpperCase();
  }
  return first.slice(0, 2).toUpperCase() || '??';
}

function formatTeammateName(ownerId: string | null | undefined): string {
  const raw = String(ownerId ?? '').trim();
  if (!raw) return 'Unassigned';
  if (/^[a-z0-9.-]+$/i.test(raw)) {
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }
  return formatHumanLabel(raw);
}

function EntityAvatar({
  label,
  round = false,
  size = 'sm',
}: {
  label: string;
  round?: boolean;
  size?: 'sm' | 'md';
}) {
  const colors = avatarColors(label);
  return (
    <span
      className="crm-brand-avatar"
      aria-hidden="true"
      style={{
        backgroundColor: colors.bg,
        color: colors.fg,
        ...(round ? { borderRadius: '999px' } : {}),
        ...(size === 'md'
          ? {
              width: '2.125rem',
              height: '2.125rem',
              fontSize: '0.8125rem',
              borderRadius: round ? '999px' : '8px',
            }
          : {}),
      }}
    >
      {entityMonogram(label)}
    </span>
  );
}

function TeammatePill({ ownerId }: { ownerId: string | null | undefined }) {
  const raw = String(ownerId ?? '').trim();
  if (!raw) {
    return <span className="crm-dim">Unassigned</span>;
  }
  const name = formatTeammateName(raw);
  const colors = avatarColors(name);
  return (
    <span
      className="crm-pill"
      style={{
        padding: '0.125rem 0.5rem 0.125rem 0.1875rem',
        backgroundColor: 'var(--ds-subtle)',
        gap: '0.3125rem',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: '1.0625rem',
          height: '1.0625rem',
          borderRadius: '999px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '0.625rem',
          fontWeight: 700,
          backgroundColor: colors.bg,
          color: colors.fg,
          flexShrink: 0,
        }}
      >
        {name.slice(0, 1).toUpperCase()}
      </span>
      <span style={{ color: 'var(--ds-foreground)', fontWeight: 500 }}>{name}</span>
    </span>
  );
}

function lifecycleTone(stage: string): PastelTone {
  switch (stage.trim().toLowerCase()) {
    case 'customer':
      return 'emerald';
    case 'prospect':
      return 'blue';
    case 'partner':
      return 'purple';
    case 'churned':
      return 'rose';
    default:
      return 'slate';
  }
}

function dealStageTone(stage: string): PastelTone {
  switch (stage.trim().toLowerCase()) {
    case 'closed_won':
      return 'emerald';
    case 'negotiation':
      return 'amber';
    case 'proposal':
      return 'blue';
    case 'sample_review':
      return 'purple';
    case 'closed_lost':
      return 'rose';
    default:
      return 'slate';
  }
}

function dealStatusTone(status: string): PastelTone {
  switch (status.trim().toLowerCase()) {
    case 'won':
      return 'emerald';
    case 'open':
      return 'blue';
    case 'lost':
      return 'rose';
    default:
      return 'slate';
  }
}

function consentTone(consent: string): PastelTone {
  switch (consent.trim().toLowerCase()) {
    case 'granted':
      return 'emerald';
    case 'withdrawn':
    case 'revoked':
    case 'do_not_contact':
      return 'rose';
    default:
      return 'slate';
  }
}

function categoricalTone(raw: string): PastelTone {
  const key = raw.trim().toLowerCase();
  if (!key || key === '—') return 'slate';
  if (key.includes('beverage') || key.includes('food')) return 'amber';
  if (key.includes('retail') || key.includes('commerce') || key.includes('growth')) return 'blue';
  if (key.includes('hospitality') || key.includes('enterprise')) return 'purple';
  if (key.includes('active') || key.includes('health') || key.includes('tier 1')) return 'emerald';
  return CATEGORICAL_TONES[hashLabel(key) % CATEGORICAL_TONES.length]!;
}

function renderColumnIcon(objectSlug: string, key: string, fieldType?: string): ReactNode {
  const props = { size: 13, 'aria-hidden': true as const, style: { opacity: 0.72, flexShrink: 0 } };
  if (key === 'name') {
    return objectSlug === 'person' ? <UserCheck {...props} /> : <Building2 {...props} />;
  }
  if (key === 'title') return <Briefcase {...props} />;
  if (key === 'domain_norm') return <Globe {...props} />;
  if (key === 'industry' || key === 'status' || key === 'consent_state') return <Tag {...props} />;
  if (key === 'arr_cents' || key === 'amount_cents') return <DollarSign {...props} />;
  if (key === 'stage_slug' || key === 'lifecycle_stage' || key === 'relationship_score') {
    return <Activity {...props} />;
  }
  if (key === 'ai_score') return <Sparkles {...props} />;
  if (key === 'close_date') return <Calendar {...props} />;
  if (key === 'primary_email_norm') return <Mail {...props} />;
  if (key === 'owner_id') return <UserCheck {...props} />;
  if (key.startsWith('custom:')) {
    if (fieldType === 'money') return <DollarSign {...props} />;
    if (fieldType === 'date' || fieldType === 'timestamptz') return <Calendar {...props} />;
    if (fieldType === 'select') return <Tag {...props} />;
    if (fieldType === 'email') return <Mail {...props} />;
    if (fieldType === 'number') return <Activity {...props} />;
    return <Briefcase {...props} />;
  }
  return <Tag {...props} />;
}

function warmthBarSpec(score: number): { filled: number; tone: 'cold' | 'fading' | 'warm' | 'strong' } {
  if (score >= 80) return { filled: 4, tone: 'strong' };
  if (score >= 62) return { filled: 3, tone: 'warm' };
  if (score >= 42) return { filled: 2, tone: 'fading' };
  return { filled: 1, tone: 'cold' };
}

interface EditingCell {
  recordId: string;
  field: string;
  value: string;
  /** What the editor opened with. An unchanged value is not saved. */
  initial: string;
  isCustom?: boolean;
}

interface CadenceStep {
  delay_hours: number;
  subject: string;
  body_text: string;
  requires_approval: boolean;
}

interface CadenceRun {
  cadence_slug?: string;
  person_id?: string;
  status?: string;
  steps_json?: Array<Partial<CadenceStep>>;
}

interface SequenceTemplateOption {
  slug: string;
  name: string;
  status?: string;
  steps_json: Array<{ subject: string }>;
}

interface MailboxOption {
  id: string;
  email_address: string;
  status?: string;
}

type ViewMode = 'table' | 'calendar';

interface GroupField {
  key: string;
  label: string;
  humanize: boolean;
  options?: string[];
}

const TABLE_LIMIT = 50;
/** The kernel's MAX_LIMIT. Grouping and the calendar summarise rows, so they load as many as allowed. */
const SUMMARY_LIMIT = 200;

/**
 * Saved views keep the grouping as a `group:<field>` entry in `sort.columns`, because the API's
 * view schema strips any `sort` key it does not know.
 */
const GROUP_TOKEN = 'group:';

const GROUP_KEYS: Record<string, string[]> = {
  deal: ['stage_slug', 'status'],
  company: ['industry', 'lifecycle_stage'],
  person: ['consent_state', 'title'],
};

const BULK_LIFECYCLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'prospect', label: 'Prospect' },
  { value: 'customer', label: 'Customer' },
  { value: 'partner', label: 'Partner' },
  { value: 'churned', label: 'Churned' },
];

const BULK_CONSENT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'granted', label: 'Granted' },
  { value: 'unknown', label: 'Unknown' },
  { value: 'withdrawn', label: 'Withdrawn' },
];

const BULK_DEAL_STATUS_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'open', label: 'Open' },
  { value: 'won', label: 'Won' },
  { value: 'lost', label: 'Lost' },
];

function recordLimit(viewMode: ViewMode, groupBy: string): number {
  return viewMode === 'calendar' || groupBy ? SUMMARY_LIMIT : TABLE_LIMIT;
}

function formatDealTotal(rows: Array<Record<string, unknown>>): string {
  const byCurrency = new Map<string, number>();
  for (const row of rows) {
    const currency = String(row.currency ?? 'USD');
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + Number(row.amount_cents ?? 0));
  }
  return [...byCurrency].map(([currency, cents]) => formatCurrencyCents(cents, currency)).join(' + ');
}

function slugifyViewName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!cleaned) return '';
  return /^[a-z]/.test(cleaned) ? cleaned.slice(0, 62) : `v_${cleaned}`.slice(0, 62);
}

const DEFAULT_CADENCE_STEPS: Array<Partial<CadenceStep>> = [
  {
    delay_hours: 0,
    subject: 'Following up',
    body_text: 'Hi, I wanted to follow up and see whether now is a good time to talk. Reply here and I will work around your schedule.',
  },
];

const SKIP_LABELS: Record<CadenceSkipReason | 'already_enrolled', string> = {
  missing_email: 'missing email',
  consent_withdrawn: 'consent withdrawn',
  consent_unverified: 'consent could not be verified',
  already_enrolled: 'already in this cadence',
};

/**
 * Bulk steps always wait for approval. Steps reused from an earlier run may hold copy written for
 * one person, so nobody should receive them unreviewed.
 */
function toBulkCadenceSteps(steps: Array<Partial<CadenceStep>>): CadenceStep[] {
  return steps.slice(0, 12).map((step) => ({
    delay_hours: Math.max(0, Math.round(Number(step.delay_hours) || 0)),
    subject: String(step.subject ?? '').trim() || 'Following up',
    body_text: String(step.body_text ?? '').trim() || String(DEFAULT_CADENCE_STEPS[0]!.body_text),
    requires_approval: true,
  }));
}

export function DirectoryView({
  activeSlug,
  objects,
  lists,
  initialViews = [],
  initialPipelines,
  initialRows,
  initialQuery,
  initialFilterAst,
  dataSource,
  portalsBaseUrl = 'https://portals.crm.archwayai.com',
}: {
  activeSlug: string;
  objects: Array<Record<string, unknown>>;
  lists: Array<Record<string, unknown>>;
  initialViews?: Array<Record<string, unknown>>;
  initialPipelines?: Array<{ slug?: string; stages?: Array<{ slug: string }> }>;
  initialRows: Array<Record<string, unknown>>;
  initialQuery: string;
  initialChips: FilterChip[];
  initialFilterAst: FilterNode | null;
  dataSource: 'live' | 'preview';
  portalsBaseUrl?: string;
}) {
  const activeObject = objects.find((o) => String(o.slug) === activeSlug);
  const isCustom = String(activeObject?.kind ?? '') === 'custom';
  const customFields = useMemo(
    () => (activeObject?.fields as Array<Record<string, unknown>> | undefined) ?? [],
    [activeObject],
  );
  const [pipelineStages, setPipelineStages] = useState<Record<string, string[]>>(() =>
    Array.isArray(initialPipelines)
      ? Object.fromEntries(
          initialPipelines.map((p) => [String(p.slug ?? ''), (p.stages ?? []).map((s) => s.slug)]),
        )
      : {},
  );
  const stageSlugs = useMemo(() => [...new Set(Object.values(pipelineStages).flat())], [pipelineStages]);
  const filterFields = useMemo(
    () =>
      getFilterFields(activeSlug, customFields).map((f) =>
        f.key === 'stage_slug' && stageSlugs.length > 0 ? { ...f, options: stageSlugs } : f,
      ),
    [activeSlug, customFields, stageSlugs],
  );

  const [queryText, setQueryText] = useState(initialQuery);
  const [ruleSet, setRuleSet] = useState<FilterRuleSet>(() => parseFilterAstToRules(initialFilterAst, filterFields));
  const filterAst = useMemo(() => buildFilterAstFromRules(ruleSet, filterFields), [ruleSet, filterFields]);
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [groupBy, setGroupBy] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(initialRows.length >= TABLE_LIMIT);
  const querySeq = useRef(0);
  const lastSort = useRef<unknown>(null);
  const [rows, setRows] = useState<Array<Record<string, unknown>>>(initialRows);
  const [showAst, setShowAst] = useState(false);
  const [loading, setLoading] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [dupOpen, setDupOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [createdBanner, setCreatedBanner] = useState<{ slug: string; id: string; label: string } | null>(null);
  const [intakeLink, setIntakeLink] = useState<{ url: string; copied: boolean } | null>(null);
  const [mintingIntake, setMintingIntake] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkOwner, setBulkOwner] = useState('');
  const [bulkStatusVal, setBulkStatusVal] = useState('');
  const [bulkListSlug, setBulkListSlug] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirmArchive, setBulkConfirmArchive] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [selectedListSlug, setSelectedListSlug] = useState<string>(
    lists[0] ? String(lists[0].slug) : '',
  );

  const [cadenceName, setCadenceName] = useState('');
  const [cadenceRuns, setCadenceRuns] = useState<CadenceRun[]>([]);
  const [sequenceTemplates, setSequenceTemplates] = useState<SequenceTemplateOption[]>([]);
  const [sequenceSlug, setSequenceSlug] = useState('');
  const [mailboxes, setMailboxes] = useState<MailboxOption[]>([]);
  const [mailboxId, setMailboxId] = useState('');
  const canEnroll = activeSlug === 'person' && selectedIds.length > 0;

  const [savedViews, setSavedViews] = useState<SavedViewRow[]>(
    () =>
      initialViews
        .filter((v) => String(v.object_slug ?? '') === activeSlug)
        .map((v) => ({
          id: v.id ? String(v.id) : undefined,
          slug: String(v.slug ?? ''),
          name: String(v.name ?? ''),
          object_slug: String(v.object_slug ?? activeSlug),
          view_type: v.view_type ? String(v.view_type) : 'table',
          filter_ast_json: (v.filter_ast_json as FilterNode | null | undefined) ?? null,
          sort_json: (v.sort_json as SavedViewRow['sort_json']) ?? null,
          visibility: v.visibility ? String(v.visibility) : 'workspace',
        })),
  );
  const [activeViewSlug, setActiveViewSlug] = useState<string | null>(null);
  const [savingViewOpen, setSavingViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState('');
  const [savingViewBusy, setSavingViewBusy] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(() => Boolean(initialFilterAst));

  useEffect(() => {
    if (activeSlug !== 'deal') return;
    if (Array.isArray(initialPipelines)) return;
    const controller = new AbortController();
    fetch('/api/crm/metadata', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((meta: { pipelines?: Array<{ slug?: string; stages?: Array<{ slug: string }> }> } | null) => {
        setPipelineStages(
          Object.fromEntries((meta?.pipelines ?? []).map((p) => [String(p.slug ?? ''), (p.stages ?? []).map((s) => s.slug)])),
        );
      })
      .catch(() => null);
    return () => controller.abort();
  }, [activeSlug, initialPipelines]);

  const loadCadenceOptions = async (signal?: AbortSignal) => {
    const load = async (path: string): Promise<Record<string, unknown> | null> => {
      const res = await fetch(path, { signal }).catch(() => null);
      return res?.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    };
    const [mailboxJson, cadenceJson, templateJson] = await Promise.all([
      load('/api/crm/mailboxes'),
      load('/api/crm/cadences'),
      load('/api/crm/sequence-templates'),
    ]);
    const active = Array.isArray(mailboxJson?.mailboxes)
      ? (mailboxJson.mailboxes as MailboxOption[]).filter((m) => m.status === 'active')
      : [];
    const runs = Array.isArray(cadenceJson?.runs) ? (cadenceJson.runs as CadenceRun[]) : [];
    if (!signal?.aborted) {
      setMailboxes(active);
      setCadenceRuns(runs);
      if (Array.isArray(templateJson?.templates)) {
        setSequenceTemplates(
          (templateJson.templates as SequenceTemplateOption[]).filter((t) => (t.status ?? 'active') === 'active'),
        );
      }
    }
    return { active, runs };
  };

  useEffect(() => {
    if (!canEnroll) return;
    const controller = new AbortController();
    void loadCadenceOptions(controller.signal);
    return () => controller.abort();
  }, [canEnroll]);

  const allColumns = useMemo<ColumnDef[]>(() => {
    if (activeSlug === 'deal') {
      return [
        { key: 'title', label: 'Deal', locked: true },
        { key: 'stage_slug', label: 'Stage' },
        { key: 'ai_score', label: 'Score' },
        { key: 'status', label: 'Status' },
        { key: 'amount_cents', label: 'Amount', align: 'right' },
        { key: 'close_date', label: 'Close date', align: 'right' },
        { key: 'owner_id', label: 'Owner', align: 'right' },
      ];
    }
    if (activeSlug === 'company') {
      return [
        { key: 'name', label: 'Company', locked: true },
        { key: 'ai_score', label: 'Score' },
        { key: 'domain_norm', label: 'Domain' },
        { key: 'industry', label: 'Industry' },
        { key: 'arr_cents', label: 'ARR', align: 'right' },
        { key: 'lifecycle_stage', label: 'Lifecycle' },
        { key: 'owner_id', label: 'Connected to', align: 'right' },
      ];
    }
    if (activeSlug === 'person') {
      return [
        { key: 'name', label: 'Person', locked: true },
        { key: 'relationship_score', label: 'Score' },
        { key: 'title', label: 'Title' },
        { key: 'primary_email_norm', label: 'Email' },
        { key: 'consent_state', label: 'Consent' },
        { key: 'owner_id', label: 'Connected to', align: 'right' },
      ];
    }
    return [
      { key: 'name', label: 'Record', locked: true },
      ...customFields.slice(0, 6).map((f) => ({
        key: `custom:${String(f.slug)}`,
        label: String(f.label ?? f.slug),
        align: (f.field_type === 'money' || f.field_type === 'number' ? 'right' : 'left') as 'left' | 'right',
        money: f.field_type === 'money',
        fieldType: String(f.field_type ?? 'text'),
      })),
      { key: 'owner_id', label: 'Owner', align: 'right' },
    ];
  }, [activeSlug, customFields]);

  const [hiddenCols, setHiddenCols] = useState<string[]>([]);
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const [pinnedCols, setPinnedCols] = useState<string[]>(['title', 'name']);
  const [colsOpen, setColsOpen] = useState(false);
  const [sortField, setSortField] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [previewRecordId, setPreviewRecordId] = useState<string | null>(null);
  const [editingCell, setEditingCellState] = useState<EditingCell | null>(null);
  // Handlers read this ref, so a blur that follows Enter or Escape finds the editor already closed.
  const editingRef = useRef<EditingCell | null>(null);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const setEditingCell = (cell: EditingCell | null) => {
    editingRef.current = cell;
    setEditingCellState(cell);
  };

  const startResizeColumn = (key: string, startX: number, initialWidth: number) => {
    const onMove = (ev: MouseEvent) => {
      const nextWidth = Math.max(96, Math.min(520, initialWidth + (ev.clientX - startX)));
      setColWidths((prev) => ({ ...prev, [key]: nextWidth }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const persistViewColumns = async () => {
    if (!activeViewSlug) return;
    await fetch(`/api/crm/views/${encodeURIComponent(activeViewSlug)}/columns`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        columns: allColumns.map((c) => ({
          key: c.key,
          label: c.label,
          visible: c.locked || !hiddenCols.includes(c.key),
          width: colWidths[c.key],
          pinned: Boolean(c.locked || pinnedCols.includes(c.key)),
        })),
      }),
    }).catch(() => null);
  };

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLTableElement>) => {
    const target = e.target as HTMLElement;
    if (
      target.tagName === 'INPUT' ||
      target.tagName === 'SELECT' ||
      target.tagName === 'TEXTAREA' ||
      target.closest('[role="combobox"]')
    ) {
      return;
    }
    const cell = target.closest('td, th') as HTMLTableCellElement | null;
    const row = cell?.parentElement as HTMLTableRowElement | null;
    if (!cell || !row) return;
    const colIdx = cell.cellIndex;
    const tbody = row.parentElement;
    if (!tbody) return;
    const allRows = Array.from(tbody.querySelectorAll('tr'));
    const rowIdx = allRows.indexOf(row);
    const focusCell = (nextCell: HTMLTableCellElement | undefined) => {
      if (!nextCell) return;
      const focusable = nextCell.querySelector<HTMLElement>('a, button, input') ?? nextCell;
      focusable.tabIndex = focusable.tabIndex < 0 ? 0 : focusable.tabIndex;
      focusable.focus();
    };
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusCell(row.cells[colIdx + 1]);
    } else if (e.key === 'ArrowLeft' && colIdx > 0) {
      e.preventDefault();
      focusCell(row.cells[colIdx - 1]);
    } else if (e.key === 'ArrowDown' && rowIdx >= 0 && rowIdx + 1 < allRows.length) {
      e.preventDefault();
      focusCell(allRows[rowIdx + 1]?.cells[colIdx]);
    } else if (e.key === 'ArrowUp' && rowIdx > 0) {
      e.preventDefault();
      focusCell(allRows[rowIdx - 1]?.cells[colIdx]);
    } else if (e.key === 'Enter' && target.tagName !== 'A' && target.tagName !== 'BUTTON') {
      const editBtn = cell.querySelector<HTMLButtonElement>('[data-inline-edit]');
      if (editBtn) {
        e.preventDefault();
        editBtn.click();
      }
    } else if ((e.key === 'p' || e.key === 'P') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const recordId = row.dataset.recordId;
      if (recordId) {
        e.preventDefault();
        setPreviewRecordId((cur) => (cur === recordId ? null : recordId));
      }
    }
  };

  const visibleColumns = useMemo(
    () => allColumns.filter((c) => c.locked || !hiddenCols.includes(c.key)),
    [allColumns, hiddenCols],
  );

  const isColVisible = (key: string) => !hiddenCols.includes(key);

  const toggleColumn = (key: string) => {
    setHiddenCols((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const toggleSort = (key: string) => {
    if (sortField === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(key);
      setSortDir(
        key === 'amount_cents' || key === 'arr_cents' || key === 'relationship_score' || key === 'ai_score'
          ? 'desc'
          : 'asc',
      );
    }
  };

  const sortedRows = useMemo(() => {
    if (!sortField) return rows;
    const copy = [...rows];
    const readSortVal = (row: Record<string, unknown>): string | number => {
      if (sortField === 'ai_score') {
        return deriveAccountGrade(row, activeSlug).score;
      }
      if (sortField === 'name' && activeSlug === 'person') {
        return recordDisplayTitle('person', row).toLowerCase();
      }
      if (sortField.startsWith('custom:')) {
        const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
        const v = vals[sortField.slice(7)];
        return typeof v === 'number' ? v : String(v ?? '').toLowerCase();
      }
      const v = row[sortField];
      if (typeof v === 'number') return v;
      if (sortField === 'amount_cents' || sortField === 'arr_cents' || sortField === 'relationship_score') {
        return Number(v ?? 0);
      }
      return String(v ?? '').toLowerCase();
    };
    copy.sort((a, b) => {
      const av = readSortVal(a);
      const bv = readSortVal(b);
      if (typeof av === 'number' && typeof bv === 'number') {
        return sortDir === 'asc' ? av - bv : bv - av;
      }
      const cmp = String(av).localeCompare(String(bv));
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return copy;
  }, [activeSlug, rows, sortDir, sortField]);

  const previewIndex = useMemo(
    () => (previewRecordId ? sortedRows.findIndex((r) => String(r.id) === previewRecordId) : -1),
    [previewRecordId, sortedRows],
  );
  const previewRow = previewIndex >= 0 ? sortedRows[previewIndex]! : null;
  const previewGrade = useMemo(
    () => (previewRow ? deriveAccountGrade(previewRow, activeSlug) : null),
    [previewRow, activeSlug],
  );

  const groupFields = useMemo<GroupField[]>(() => {
    const standard = ['owner_id', ...(GROUP_KEYS[activeSlug] ?? [])].map((key) => {
      const field = filterFields.find((f) => f.key === key);
      return {
        key,
        label: allColumns.find((c) => c.key === key)?.label ?? key,
        humanize: field?.type === 'select' || key === 'consent_state',
        options: field?.options,
      };
    });
    const custom = customFields
      .filter((f) => f.field_type === 'select' || f.field_type === 'text')
      .map((f) => ({
        key: String(f.slug),
        label: String(f.label ?? f.slug),
        humanize: f.field_type === 'select',
        options: filterFields.find((field) => field.key === String(f.slug))?.options,
      }));
    return [...standard, ...custom];
  }, [activeSlug, allColumns, customFields, filterFields]);

  const activeGroupField = viewMode === 'table' ? groupFields.find((f) => f.key === groupBy) : undefined;

  const groupByOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'None' },
      ...groupFields.map((f) => ({ value: f.key, label: f.label })),
    ],
    [groupFields],
  );

  const sequenceTemplateOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'Saved sequence (optional)' },
      ...sequenceTemplates.map((t) => ({
        value: t.slug,
        label: t.name,
        hint: `${t.steps_json.length} step${t.steps_json.length === 1 ? '' : 's'}`,
      })),
    ],
    [sequenceTemplates],
  );

  const mailboxOptions = useMemo<CrmSelectOption[]>(
    () => mailboxes.map((m) => ({ value: m.id, label: m.email_address })),
    [mailboxes],
  );

  const eligibleLists = useMemo(
    () => lists.filter((l) => String(l.target_object_slug ?? '') === activeSlug),
    [lists, activeSlug],
  );

  const eligibleListOptions = useMemo<CrmSelectOption[]>(
    () => eligibleLists.map((l) => ({ value: String(l.slug), label: String(l.name) })),
    [eligibleLists],
  );

  const recordGroups = useMemo(() => {
    if (!activeGroupField) return null;
    const byValue = new Map<string, Array<Record<string, unknown>>>();
    for (const row of sortedRows) {
      const value = String(readRecordField(row, activeGroupField.key) ?? '');
      byValue.set(value, [...(byValue.get(value) ?? []), row]);
    }
    const order = activeGroupField.options ?? [];
    const rank = (value: string) => {
      if (!value) return order.length + 1;
      const known = order.indexOf(value);
      return known === -1 ? order.length : known;
    };
    return [...byValue]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([value, groupRows]) => ({
        value,
        label: !value
          ? activeGroupField.key === 'owner_id'
            ? 'Unassigned'
            : `No ${activeGroupField.label.toLowerCase()}`
          : activeGroupField.humanize
            ? formatHumanLabel(value)
            : value,
        rows: groupRows,
      }));
  }, [activeGroupField, sortedRows]);

  const calendarFields = useMemo(() => {
    const dated = filterFields.filter((f) => f.type === 'date' || f.type === 'timestamptz');
    const isFallback = (key: string) => key === 'updated_at' || key === 'created_at';
    return [...dated.filter((f) => !isFallback(f.key)), ...dated.filter((f) => isFallback(f.key))];
  }, [filterFields]);

  const runQuery = async (
    nextFilter: FilterNode | null,
    { sort = null, limit = recordLimit(viewMode, groupBy) }: { sort?: unknown; limit?: number } = {},
  ) => {
    const seq = ++querySeq.current;
    lastSort.current = sort;
    setLoading(true);
    setSelectedIds([]);
    setBulkConfirmArchive(false);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: nextFilter, sort, limit }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        previewMode?: boolean;
        rows?: Array<Record<string, unknown>>;
        nextCursor?: unknown;
        error?: { message?: string };
      };
      if (seq !== querySeq.current) return;
      if (!res.ok || !json.ok || !Array.isArray(json.rows)) {
        setBulkNotice(json.error?.message ?? `Could not run this filter (${res.status}).`);
        return;
      }
      // The preview route ignores `in` and strict date ranges, so apply kernel semantics to its full demo set here.
      const isPreview = json.previewMode && dataSource === 'preview';
      setRows(
        isPreview && nextFilter ? initialRows.filter((r) => evaluateRecordAgainstAst(r, nextFilter)) : json.rows,
      );
      setTruncated(Boolean(json.nextCursor));
    } catch {
      if (seq === querySeq.current) setBulkNotice('Network error running this filter.');
    } finally {
      if (seq === querySeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    setActionsOpen(false);
    setPreviewRecordId(null);
  }, [activeSlug]);

  useEffect(() => {
    if (!previewRecordId) return;
    const handlePreviewKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPreviewRecordId(null);
      }
    };
    document.addEventListener('keydown', handlePreviewKeyDown);
    return () => document.removeEventListener('keydown', handlePreviewKeyDown);
  }, [previewRecordId]);

  useEffect(() => {
    if (!actionsOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (actionsMenuRef.current && !actionsMenuRef.current.contains(event.target as Node)) {
        setActionsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActionsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [actionsOpen]);

  const applyRuleSet = async (next: FilterRuleSet) => {
    const onlyCombinatorChanged = next.rules === ruleSet.rules;
    setActiveViewSlug(null);
    setRuleSet(next);
    if (next.rules.length === 0) {
      setQueryText('');
      setShowAst(false);
    }
    if (onlyCombinatorChanged && next.rules.length < 2) return;
    await runQuery(buildFilterAstFromRules(next, filterFields));
  };

  const loadSummaryRows = () => {
    if (truncated && rows.length < SUMMARY_LIMIT) {
      void runQuery(filterAst, { sort: lastSort.current, limit: SUMMARY_LIMIT });
    }
  };

  const changeViewMode = (next: ViewMode) => {
    setViewMode(next);
    if (next === 'calendar') {
      setSelectedIds([]);
      setBulkConfirmArchive(false);
      loadSummaryRows();
    }
  };

  const changeGroupBy = (next: string) => {
    setGroupBy(next);
    setCollapsedGroups([]);
    if (next) loadSummaryRows();
  };

  const toggleGroup = (value: string) => {
    setCollapsedGroups((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));
  };

  const handleNlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActiveViewSlug(null);
    setLoading(true);
    try {
      const res = await fetch('/api/crm/nl-filter', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object_slug: activeSlug, query: queryText }),
      });
      const json = (await res.json()) as { ok?: boolean; filter?: FilterNode | null; sort?: unknown };
      if (res.ok && json.ok) {
        const next = parseFilterAstToRules(json.filter, filterFields);
        setRuleSet(next);
        await runQuery(buildFilterAstFromRules(next, filterFields), { sort: json.sort });
      }
    } finally {
      setLoading(false);
    }
  };

  const clearAllFilters = async () => {
    setActiveViewSlug(null);
    setRuleSet({ combinator: 'and', rules: [] });
    setQueryText('');
    setShowAst(false);
    await runQuery(null);
  };

  const applySavedView = async (view: SavedViewRow) => {
    setActiveViewSlug(view.slug);
    const nextRules = parseFilterAstToRules(view.filter_ast_json, filterFields);
    setRuleSet(nextRules);
    if (nextRules.rules.length === 0) setShowAst(false);
    setQueryText(view.sort_json?.query ?? '');

    const savedColumns = view.sort_json?.columns ?? [];
    const columnKeys = savedColumns.filter((c) => !c.startsWith(GROUP_TOKEN));
    if (columnKeys.length > 0) {
      const visibleSet = new Set(columnKeys);
      setHiddenCols(allColumns.filter((c) => !c.locked && !visibleSet.has(c.key)).map((c) => c.key));
    } else {
      setHiddenCols([]);
    }

    const savedGroup = savedColumns.find((c) => c.startsWith(GROUP_TOKEN))?.slice(GROUP_TOKEN.length);
    const nextGroupBy = groupFields.find((f) => f.key === savedGroup)?.key ?? '';
    const nextViewMode = view.view_type === 'calendar' ? 'calendar' : 'table';
    setGroupBy(nextGroupBy);
    setCollapsedGroups([]);
    setViewMode(nextViewMode);

    if (view.sort_json?.field) {
      setSortField(view.sort_json.field);
      setSortDir(view.sort_json.direction === 'desc' ? 'desc' : 'asc');
    } else {
      setSortField(null);
    }
    await runQuery(buildFilterAstFromRules(nextRules, filterFields), {
      limit: recordLimit(nextViewMode, nextGroupBy),
    });
  };

  const handleSaveCurrentView = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugifyViewName(newViewName);
    if (!newViewName.trim() || slug.length < 2) return;
    setSavingViewBusy(true);
    setBulkNotice(null);
    try {
      const res = await fetch('/api/crm/views', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          name: newViewName.trim(),
          object_slug: activeSlug,
          view_type: viewMode,
          filter_ast: filterAst,
          sort: {
            ...(sortField ? { field: sortField, direction: sortDir } : {}),
            columns: [...visibleColumns.map((c) => c.key), ...(groupBy ? [`${GROUP_TOKEN}${groupBy}`] : [])],
            ...(queryText.trim() ? { query: queryText.trim() } : {}),
          },
          visibility: 'workspace',
        }),
      });
      const json = (await res.json()) as { ok?: boolean; view?: SavedViewRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.view) {
        setBulkNotice(json.error?.message ?? `Could not save view (${res.status}).`);
        return;
      }
      setSavedViews((prev) => [json.view!, ...prev.filter((v) => v.slug !== json.view!.slug)]);
      setActiveViewSlug(json.view.slug);
      setNewViewName('');
      setSavingViewOpen(false);
      setBulkNotice(`Saved view "${json.view.name}".`);
    } finally {
      setSavingViewBusy(false);
    }
  };

  const handleDeleteView = async (slug: string) => {
    const res = await fetch(`/api/crm/views/${encodeURIComponent(slug)}`, { method: 'DELETE' }).catch(() => null);
    if (res && res.ok) {
      setSavedViews((prev) => prev.filter((v) => v.slug !== slug));
      if (activeViewSlug === slug) {
        setActiveViewSlug(null);
      }
    }
  };

  const handleExportCsv = () => {
    const exportRows = visibleColumns.some((c) => c.key === 'ai_score')
      ? sortedRows.map((row) => ({
          ...row,
          ai_score: deriveAccountGrade(row, activeSlug).pillLabel,
        }))
      : sortedRows;
    const csvContent = buildFilteredDirectoryCsv(activeSlug, exportRows, visibleColumns, { bom: true });
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `archway-crm-${activeSlug}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setBulkNotice(
      `Exported ${sortedRows.length} ${activeSlug} record${sortedRows.length === 1 ? '' : 's'} to CSV.${
        truncated ? ' More records match this filter, and only the loaded rows were exported.' : ''
      }`,
    );
  };

  const saveInlinePatch = async (
    recordId: string,
    patch: Record<string, unknown>,
    revert: (row: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const undo = (message: string) => {
      setRows((prev) => prev.map((r) => (String(r.id) === recordId ? revert(r) : r)));
      setBulkNotice(message);
    };
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(recordId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        undo(errJson?.error?.message ?? `Inline update rejected (${res.status}).`);
      }
    } catch {
      undo('Network error saving inline edit.');
    }
  };

  const commitInlineEdit = (overrideVal?: string) => {
    const cell = editingRef.current;
    if (!cell) return;
    setEditingCell(null);
    const { recordId, field } = cell;
    const rawVal = (overrideVal ?? cell.value).trim();
    const row = rows.find((r) => String(r.id) === recordId);
    // Saving an unchanged deal would still run its stage gate and add an audit event.
    if (!row || rawVal === cell.initial.trim()) return;

    let patch: Record<string, unknown>;
    if (cell.isCustom) {
      let value: unknown = rawVal;
      if (customFields.find((f) => String(f.slug) === field)?.field_type === 'money') {
        const money = parseMoneyToCents(rawVal);
        if (!money.ok) {
          setBulkNotice(money.error);
          return;
        }
        value = money.cents;
      }
      patch = { values_json: { [field]: value } };
    } else if (isInlineEditableField(activeSlug, field)) {
      const parsed = parseInlineFieldValue(field, rawVal);
      if (!parsed.ok) {
        setBulkNotice(parsed.error);
        return;
      }
      patch = parsed.patch;
    } else {
      patch = { [field]: rawVal || null };
    }

    // Write and revert only this cell, so edits to other cells survive a rejected save.
    const withCell = (target: Record<string, unknown>, value: unknown): Record<string, unknown> =>
      cell.isCustom
        ? { ...target, values_json: { ...((target.values_json as Record<string, unknown> | undefined) ?? {}), [field]: value } }
        : { ...target, [field]: value };
    const read = (source: Record<string, unknown>): unknown =>
      cell.isCustom ? (source.values_json as Record<string, unknown> | undefined)?.[field] : source[field];
    const nextValue = read(patch);
    const previousValue = read(row);

    setRows((prev) => prev.map((r) => (String(r.id) === recordId ? withCell(r, nextValue) : r)));
    // The server rewrites the whole record on each PATCH, so saves run one at a time.
    saveQueue.current = saveQueue.current.then(() =>
      saveInlinePatch(recordId, patch, (r) => (read(r) === nextValue ? withCell(r, previousValue) : r)),
    );
  };

  const handleShareIntakeLink = async () => {
    setMintingIntake(true);
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'lead_form', slug: 'wholesale-intake', expires_in_hours: 720 }),
      });
      const json = (await res.json()) as { ok?: boolean; portal_url?: string; portal_path?: string };
      if (!res.ok || !json.ok || (!json.portal_url && !json.portal_path)) return;
      const url = json.portal_url ?? `${portalsBaseUrl.replace(/\/+$/, '')}${json.portal_path}`;
      let copied = false;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        copied = false;
      }
      setIntakeLink({ url, copied });
    } finally {
      setMintingIntake(false);
    }
  };

  const navTabs = [
    { slug: 'deal', label: 'Deals' },
    { slug: 'company', label: 'Companies' },
    { slug: 'person', label: 'People' },
    { slug: 'lists', label: `Lists · ${lists.length}` },
    ...objects
      .filter((o) => o.kind === 'custom')
      .map((o) => ({ slug: String(o.slug), label: String(o.plural_name) })),
  ];

  const placeholderBySlug: Record<string, string> = {
    deal: 'Ask naturally: e.g. "open deals > $25k in proposal closing this quarter"',
    company: 'Ask naturally: e.g. "customer companies arr>$500k" or "industry:Retail"',
    person: 'Ask naturally: e.g. "warm intros warmest" or "email:@northstarroasters.com"',
  };

  const activeList = lists.find((l) => String(l.slug) === selectedListSlug) ?? lists[0] ?? null;
  const activeListColumns = (activeList?.columns as string[] | undefined) ?? [];
  const activeListEntries = (activeList?.entries as CuratedListEntry[] | undefined) ?? [];
  const activeListTarget = activeList ? String(activeList.target_object_slug ?? 'company') : 'company';
  const allVisibleIds = (
    recordGroups?.filter((g) => !collapsedGroups.includes(g.value)).flatMap((g) => g.rows) ?? sortedRows
  ).map((r) => String(r.id));
  const allSelected = allVisibleIds.length > 0 && allVisibleIds.every((id) => selectedIds.includes(id));

  const toggleSelectAll = () => {
    setBulkConfirmArchive(false);
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(allVisibleIds);
    }
  };

  const toggleSelectRow = (id: string) => {
    setBulkConfirmArchive(false);
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const runBulkPatch = async (patch: Record<string, unknown>, label: string) => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let updated = 0;
    let failed = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        }).catch(() => null);
        if (res && res.ok) {
          updated += 1;
        } else {
          failed += 1;
        }
      }
      if (updated > 0) {
        setRows((prev) =>
          prev.map((r) => (selectedIds.includes(String(r.id)) ? { ...r, ...patch } : r)),
        );
      }
      setBulkNotice(
        `${label}: updated ${updated} record${updated === 1 ? '' : 's'}${failed > 0 ? ` (${failed} blocked)` : ''}.`,
      );
      setSelectedIds([]);
      setBulkOwner('');
      setBulkStatusVal('');
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkEnrich = async () => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let enriched = 0;
    const updates = new Map<string, Record<string, unknown>>();
    try {
      for (const id of selectedIds) {
        const row = rows.find((r) => String(r.id) === id);
        const body =
          activeSlug === 'company'
            ? { domain: row?.domain_norm ? String(row.domain_norm) : undefined, apply_fields: true }
            : { email: row?.primary_email_norm ? String(row.primary_email_norm) : undefined, apply_fields: true };
        const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}/enrich`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).catch(() => null);
        if (res && res.ok) {
          enriched += 1;
          const json = (await res.json().catch(() => null)) as {
            enrichment?: { industry?: string; title?: string };
          } | null;
          if (json?.enrichment) {
            const patch: Record<string, unknown> = {};
            if (activeSlug === 'company' && json.enrichment.industry) patch.industry = json.enrichment.industry;
            if (activeSlug === 'person' && json.enrichment.title) patch.title = json.enrichment.title;
            if (Object.keys(patch).length > 0) updates.set(id, patch);
          }
        }
      }
      if (updates.size > 0) {
        setRows((prev) =>
          prev.map((r) => {
            const patch = updates.get(String(r.id));
            return patch ? { ...r, ...patch } : r;
          }),
        );
      }
      setBulkNotice(`Enriched ${enriched} ${activeSlug} record${enriched === 1 ? '' : 's'}.`);
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkAddToList = async () => {
    const targetList = bulkListSlug || (eligibleLists[0] ? String(eligibleLists[0].slug) : '');
    if (!targetList || selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let added = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/lists/${encodeURIComponent(targetList)}/entries`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ record_id: id, values: {} }),
        }).catch(() => null);
        if (res && res.ok) added += 1;
      }
      setBulkNotice(`Added ${added} record${added === 1 ? '' : 's'} to list ${targetList}.`);
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const sequenceTemplate = sequenceTemplates.find((t) => t.slug === sequenceSlug);
  // Template slugs may contain hyphens but cadence slugs may not, so both sources are normalized.
  const cadenceSlug = slugifyViewName(sequenceTemplate?.slug ?? cadenceName);
  const cadenceTemplate = cadenceRuns.find((r) => r.cadence_slug === cadenceSlug && r.steps_json?.length);
  const cadenceSteps = toBulkCadenceSteps(cadenceTemplate?.steps_json ?? DEFAULT_CADENCE_STEPS);

  const runBulkEnroll = async () => {
    if (selectedIds.length === 0 || cadenceSlug.length < 2) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let enrolled = 0;
    let failed = 0;
    let firstError = '';
    const skipped = new Map<keyof typeof SKIP_LABELS, number>();
    const skip = (reason: keyof typeof SKIP_LABELS) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    try {
      const { active, runs } = await loadCadenceOptions();
      const mailbox = active.find((m) => m.id === mailboxId) ?? (mailboxId ? undefined : active[0]);
      if (!mailbox) {
        setBulkNotice('No active mailbox is available. Connect or resume a rep mailbox, then enroll again.');
        return;
      }
      const alreadyActive = new Set(
        runs.filter((r) => r.cadence_slug === cadenceSlug && (r.status === 'active' || r.status === 'paused')).map((r) => String(r.person_id)),
      );
      for (const id of selectedIds) {
        if (alreadyActive.has(id)) {
          skip('already_enrolled');
          continue;
        }
        // Live query rows leave out consent_state, so read it from the full record.
        const recordRes = await fetch(`/api/crm/objects/person/records/${encodeURIComponent(id)}`).catch(() => null);
        const recordJson = recordRes?.ok
          ? ((await recordRes.json().catch(() => null)) as { record?: Record<string, unknown> } | null)
          : null;
        const demoRow = dataSource === 'preview' ? rows.find((r) => String(r.id) === id) : undefined;
        const reason = cadenceSkipReason(recordJson?.record ?? demoRow ?? {});
        if (reason) {
          skip(recordJson?.record || demoRow ? reason : 'consent_unverified');
          continue;
        }
        const res = await fetch('/api/crm/cadences/enroll', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cadence_slug: cadenceSlug,
            mailbox_id: mailbox.id,
            person_id: id,
            // The API expands `sequence_slug` itself and rejects a request that also sends steps.
            ...(sequenceTemplate ? { sequence_slug: sequenceTemplate.slug } : { steps: cadenceSteps }),
          }),
        }).catch(() => null);
        if (res?.ok) {
          enrolled += 1;
        } else {
          failed += 1;
          const errJson = (await res?.json().catch(() => null)) as { error?: { message?: string } } | null | undefined;
          firstError ||= errJson?.error?.message ?? (res ? `Enrollment rejected (${res.status}).` : 'Network error.');
        }
      }
      const skippedTotal = [...skipped.values()].reduce((sum, count) => sum + count, 0);
      setBulkNotice(
        [
          `Enrolled ${enrolled} ${enrolled === 1 ? 'person' : 'people'} in "${cadenceSlug}" from ${mailbox.email_address}.`,
          skippedTotal > 0
            ? `Skipped ${skippedTotal}: ${[...skipped].map(([reason, count]) => `${count} ${SKIP_LABELS[reason]}`).join(', ')}.`
            : '',
          failed > 0 ? `${failed} failed: ${firstError}` : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
      setSelectedIds([]);
      setCadenceName('');
      setSequenceSlug('');
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkArchive = async () => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    const archivedIds: string[] = [];
    let failed = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        }).catch(() => null);
        if (res && res.ok) {
          archivedIds.push(id);
        } else {
          failed += 1;
        }
      }
      if (archivedIds.length > 0) {
        setRows((prev) => prev.filter((r) => !archivedIds.includes(String(r.id))));
      }
      setBulkNotice(
        `Archived ${archivedIds.length} record${archivedIds.length === 1 ? '' : 's'}${failed > 0 ? ` (${failed} failed)` : ''}.`,
      );
      setSelectedIds([]);
      setBulkConfirmArchive(false);
    } finally {
      setBulkBusy(false);
    }
  };

  const renderRecordRow = (row: Record<string, unknown>) => {
    const id = String(row.id);
    const href = `/records/${activeSlug}/${id}`;
    const isChecked = selectedIds.includes(id);
    const isPreviewed = previewRecordId === id;
    const rowHighlightStyle = isPreviewed
      ? { backgroundColor: 'color-mix(in srgb, var(--ds-brand) 7%, var(--ds-card))' }
      : undefined;

    const pencil = (
      <Pencil
        size={11}
        aria-hidden="true"
        className="shrink-0 opacity-0 group-hover:opacity-70 group-focus-visible:opacity-70"
      />
    );

    const renderQuickPreviewTrigger = (titleLabel: string) => (
      <button
        type="button"
        className="crm-btn crm-btn-ghost crm-btn-sm"
        aria-label={`Quick preview ${titleLabel}`}
        aria-pressed={isPreviewed}
        title="Quick preview (P)"
        style={{
          minHeight: '1.5rem',
          padding: '0.125rem 0.375rem',
          color: isPreviewed ? 'var(--ds-brand)' : 'var(--ds-dim)',
          backgroundColor: isPreviewed ? 'color-mix(in srgb, var(--ds-brand) 12%, var(--ds-card))' : undefined,
          flexShrink: 0,
        }}
        onClick={(e) => {
          e.stopPropagation();
          setPreviewRecordId((cur) => (cur === id ? null : id));
        }}
      >
        <PanelRightOpen size={13} aria-hidden="true" />
      </button>
    );

    const renderInlineText = (
      field: string,
      display: string,
      opts: {
        type?: 'text' | 'money' | 'date';
        initial?: string;
        isCustomField?: boolean;
        className?: string;
        displayNode?: ReactNode;
      } = {},
    ) => {
      const isEditing =
        editingCell?.recordId === id && editingCell.field === field;
      if (isEditing) {
        return (
          <input
            aria-label={`Edit ${field}`}
            className="crm-input"
            type={opts.type === 'date' ? 'date' : 'text'}
            inputMode={opts.type === 'money' ? 'decimal' : undefined}
            style={{
              minHeight: '1.75rem',
              width: opts.type === 'money' ? '6.75rem' : opts.type === 'date' ? '8.75rem' : '8.5rem',
              fontSize: '0.75rem',
              padding: '0.1875rem 0.4375rem',
            }}
            value={editingCell.value}
            autoFocus
            onChange={(e) => setEditingCell({ ...editingCell, value: e.target.value })}
            onBlur={() => commitInlineEdit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitInlineEdit();
              } else if (e.key === 'Escape') {
                setEditingCell(null);
              }
            }}
          />
        );
      }
      return (
        <button
          type="button"
          className={`crm-inline-trigger group ${opts.className ?? ''}`}
          title="Click to edit inline"
          data-inline-edit
          onClick={() => {
            const initial = opts.initial ?? (display === '—' ? '' : display);
            setEditingCell({ recordId: id, field, value: initial, initial, isCustom: opts.isCustomField });
          }}
        >
          {opts.displayNode ?? display}
          {pencil}
        </button>
      );
    };

    const renderInlineSelect = (
      field: string,
      currentVal: string,
      options: Array<{ value: string; label: string }>,
      badge?: { tone?: PastelTone; pillClass?: string },
    ) => {
      const isEditing = editingCell?.recordId === id && editingCell.field === field;
      if (isEditing) {
        const selectOptions: CrmSelectOption[] = options.some((o) => o.value === currentVal)
          ? options
          : [{ value: currentVal, label: formatHumanLabel(currentVal) }, ...options];
        return (
          <CrmSelect
            ariaLabel={`Edit ${field}`}
            size="xs"
            defaultOpen
            stopPropagation
            value={editingCell.value}
            options={selectOptions}
            style={{ minWidth: '6.5rem' }}
            onChange={(val) => commitInlineEdit(val)}
            onOpenChange={(open) => {
              if (!open) setEditingCell(null);
            }}
          />
        );
      }
      return (
        <button
          type="button"
          className="crm-inline-trigger group"
          title="Click to edit inline"
          data-inline-edit
          onClick={() => setEditingCell({ recordId: id, field, value: currentVal, initial: currentVal })}
        >
          {badge?.tone ? (
            <span className="crm-pastel-tag" data-tone={badge.tone}>
              {formatHumanLabel(currentVal)}
            </span>
          ) : (
            <span className={badge?.pillClass ?? 'crm-muted'}>{formatHumanLabel(currentVal)}</span>
          )}
          {pencil}
        </button>
      );
    };

    if (activeSlug === 'deal') {
      const dealTitle = String(row.title ?? 'Untitled Deal');
      const stageSlug = String(row.stage_slug ?? '');
      const stageOptions = pipelineStages[String(row.pipeline_slug ?? '')] ?? stageSlugs;
      const status = String(row.status ?? 'open');
      const amountCents = Number(row.amount_cents ?? 0);
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      return (
        <tr key={id} data-record-id={id} style={rowHighlightStyle}>
          <td>
            <input
              type="checkbox"
              aria-label={`Select ${dealTitle}`}
              checked={isChecked}
              onChange={() => toggleSelectRow(id)}
            />
          </td>
          <td>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                <EntityAvatar label={dealTitle} />
                <Link href={href} style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--ds-foreground)' }}>
                  {dealTitle}
                </Link>
                {Boolean(row.is_rotting) && (
                  <span className="crm-pastel-tag crm-mono" data-tone="rose" style={{ fontSize: '0.6875rem' }}>
                    {String(row.days_in_stage)}d
                  </span>
                )}
              </span>
              {renderQuickPreviewTrigger(dealTitle)}
            </div>
          </td>
          {isColVisible('stage_slug') && (
            <td>
              {stageOptions.length > 0
                ? renderInlineSelect(
                    'stage_slug',
                    stageSlug,
                    stageOptions.map((slug) => ({ value: slug, label: formatHumanLabel(slug) })),
                    { tone: dealStageTone(stageSlug) },
                  )
                : renderInlineText('stage_slug', formatHumanLabel(stageSlug), {
                    initial: stageSlug,
                    displayNode: (
                      <span className="crm-pastel-tag" data-tone={dealStageTone(stageSlug)}>
                        {formatHumanLabel(stageSlug)}
                      </span>
                    ),
                  })}
            </td>
          )}
          {isColVisible('ai_score') && (
            <td>
              <AiReasoningCell row={row} objectSlug="deal" recordHref={href} mode="grade" />
            </td>
          )}
          {isColVisible('status') && (
            <td>
              {renderInlineSelect(
                'status',
                status,
                [
                  { value: 'open', label: 'Open' },
                  { value: 'won', label: 'Won' },
                  { value: 'lost', label: 'Lost' },
                ],
                { tone: dealStatusTone(status) },
              )}
            </td>
          )}
          {isColVisible('amount_cents') && (
            <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
              {renderInlineText(
                'amount_cents',
                formatCurrencyCents(amountCents, String(row.currency ?? 'USD')),
                { type: 'money', initial: (amountCents / 100).toFixed(2) },
              )}
            </td>
          )}
          {isColVisible('close_date') && (
            <td className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
              {renderInlineText(
                'close_date',
                formatShortDate(row.close_date ? String(row.close_date) : null),
                { type: 'date', initial: row.close_date ? String(row.close_date).slice(0, 10) : '' },
              )}
            </td>
          )}
          {isColVisible('owner_id') && (
            <td style={{ textAlign: 'right' }}>
              {renderInlineText('owner_id', ownerId || '—', {
                initial: ownerId,
                displayNode: <TeammatePill ownerId={ownerId} />,
              })}
            </td>
          )}
        </tr>
      );
    }

    if (activeSlug === 'company') {
      const companyName = String(row.name ?? 'Untitled Company');
      const lifecycle = String(row.lifecycle_stage ?? 'prospect');
      const industry = String(row.industry ?? '').trim();
      const arrCents = Number(row.arr_cents ?? 0);
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      return (
        <tr key={id} data-record-id={id} style={rowHighlightStyle}>
          <td>
            <input
              type="checkbox"
              aria-label={`Select ${companyName}`}
              checked={isChecked}
              onChange={() => toggleSelectRow(id)}
            />
          </td>
          <td>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                <EntityAvatar label={companyName} />
                <Link href={href} style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--ds-foreground)' }}>
                  {companyName}
                </Link>
              </span>
              {renderQuickPreviewTrigger(companyName)}
            </div>
          </td>
          {isColVisible('ai_score') && (
            <td>
              <AiReasoningCell row={row} objectSlug="company" recordHref={href} mode="grade" />
            </td>
          )}
          {isColVisible('domain_norm') && (
            <td className="crm-mono crm-muted">{String(row.domain_norm ?? '—')}</td>
          )}
          {isColVisible('industry') && (
            <td>
              {renderInlineText('industry', industry || '—', {
                initial: industry,
                displayNode: industry ? (
                  <span className="crm-pastel-tag" data-tone={categoricalTone(industry)}>
                    {industry}
                  </span>
                ) : (
                  <span className="crm-dim">—</span>
                ),
              })}
            </td>
          )}
          {isColVisible('arr_cents') && (
            <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
              {renderInlineText(
                'arr_cents',
                row.arr_cents ? formatCurrencyCents(arrCents, String(row.currency ?? 'USD')) : '—',
                { type: 'money', initial: row.arr_cents ? (arrCents / 100).toFixed(2) : '' },
              )}
            </td>
          )}
          {isColVisible('lifecycle_stage') && (
            <td>
              {renderInlineSelect(
                'lifecycle_stage',
                lifecycle,
                [
                  { value: 'prospect', label: 'Prospect' },
                  { value: 'customer', label: 'Customer' },
                  { value: 'partner', label: 'Partner' },
                  { value: 'churned', label: 'Churned' },
                ],
                { tone: lifecycleTone(lifecycle) },
              )}
            </td>
          )}
          {isColVisible('owner_id') && (
            <td style={{ textAlign: 'right' }}>
              {renderInlineText('owner_id', ownerId || '—', {
                initial: ownerId,
                displayNode: <TeammatePill ownerId={ownerId} />,
              })}
            </td>
          )}
        </tr>
      );
    }

    if (activeSlug === 'person') {
      const personName = recordDisplayTitle('person', row);
      const consent = String(row.consent_state ?? 'unknown');
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      return (
        <tr key={id} data-record-id={id} style={rowHighlightStyle}>
          <td>
            <input
              type="checkbox"
              aria-label={`Select ${personName}`}
              checked={isChecked}
              onChange={() => toggleSelectRow(id)}
            />
          </td>
          <td>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                <EntityAvatar label={personName} round />
                <Link href={href} style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--ds-foreground)' }}>
                  {personName}
                </Link>
              </span>
              {renderQuickPreviewTrigger(personName)}
            </div>
          </td>
          {isColVisible('relationship_score') && (
            <td>
              <AiReasoningCell row={row} objectSlug="person" recordHref={href} mode="score" />
            </td>
          )}
          {isColVisible('title') && (
            <td className="crm-muted">
              {renderInlineText('title', String(row.title ?? '—'))}
            </td>
          )}
          {isColVisible('primary_email_norm') && (
            <td className="crm-mono">{String(row.primary_email_norm ?? '—')}</td>
          )}
          {isColVisible('consent_state') && (
            <td>
              {renderInlineSelect(
                'consent_state',
                consent,
                [
                  { value: 'granted', label: 'Granted' },
                  { value: 'unknown', label: 'Unknown' },
                  { value: 'withdrawn', label: 'Withdrawn' },
                ],
                { tone: consentTone(consent) },
              )}
            </td>
          )}
          {isColVisible('owner_id') && (
            <td style={{ textAlign: 'right' }}>
              {renderInlineText('owner_id', ownerId || '—', {
                initial: ownerId,
                displayNode: <TeammatePill ownerId={ownerId} />,
              })}
            </td>
          )}
        </tr>
      );
    }

    const customTitle = recordDisplayTitle(activeSlug, row);
    const ownerId = row.owner_id ? String(row.owner_id) : '';
    const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
    return (
      <tr key={id} data-record-id={id} style={rowHighlightStyle}>
        <td>
          <input
            type="checkbox"
            aria-label={`Select ${customTitle}`}
            checked={isChecked}
            onChange={() => toggleSelectRow(id)}
          />
        </td>
        <td>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
              <EntityAvatar label={customTitle} />
              <Link href={href} style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--ds-foreground)' }}>
                {customTitle}
              </Link>
            </span>
            {renderQuickPreviewTrigger(customTitle)}
          </div>
        </td>
        {customFields.slice(0, 6).map((f) => {
          const fSlug = String(f.slug);
          if (!isColVisible(`custom:${fSlug}`)) return null;
          const v = vals[fSlug];
          const isMoney = f.field_type === 'money';
          const isNumber = f.field_type === 'number';
          const isDate = f.field_type === 'date' || f.field_type === 'timestamptz';
          const isSelect = f.field_type === 'select';
          const formatted =
            isMoney && typeof v === 'number'
              ? formatCurrencyCents(v)
              : v !== undefined && v !== null
                ? isSelect
                  ? formatHumanLabel(String(v))
                  : String(v)
                : '—';
          return (
            <td
              key={fSlug}
              className={isMoney || isNumber || isDate ? 'crm-num' : ''}
              style={
                isMoney
                  ? { textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }
                  : isNumber
                    ? { textAlign: 'right', whiteSpace: 'nowrap' }
                    : isDate
                      ? { whiteSpace: 'nowrap' }
                      : undefined
              }
            >
              {renderInlineText(fSlug, formatted, {
                type: isMoney ? 'money' : f.field_type === 'date' ? 'date' : 'text',
                initial: isMoney && typeof v === 'number' ? (v / 100).toFixed(2) : v ? String(v) : '',
                isCustomField: true,
                displayNode:
                  isSelect && v !== undefined && v !== null ? (
                    <span className="crm-pastel-tag" data-tone={categoricalTone(String(v))}>
                      {formatted}
                    </span>
                  ) : undefined,
              })}
            </td>
          );
        })}
        {isColVisible('owner_id') && (
          <td style={{ textAlign: 'right' }}>
            {renderInlineText('owner_id', ownerId || '—', {
              initial: ownerId,
              displayNode: <TeammatePill ownerId={ownerId} />,
            })}
          </td>
        )}
      </tr>
    );
  };

  const renderSortHeader = (col: ColumnDef) => {
    const active = sortField === col.key;
    const isPinned = Boolean(col.locked || pinnedCols.includes(col.key));
    const widthPx = colWidths[col.key];
    return (
      <th
        key={col.key}
        style={{
          ...(col.align === 'right' ? { textAlign: 'right' } : {}),
          ...(widthPx ? { width: `${widthPx}px`, minWidth: `${widthPx}px` } : {}),
          ...(isPinned ? { position: 'sticky', left: 0, backgroundColor: 'var(--ds-card)', zIndex: 2 } : {}),
          position: isPinned ? 'sticky' : 'relative',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', maxWidth: '100%' }}>
          <button type="button" className="crm-sort-btn" onClick={() => toggleSort(col.key)}>
            <span className="crm-col-head-icon">
              {renderColumnIcon(activeSlug, col.key, col.fieldType)}
              <span>{col.label}</span>
            </span>
            {active && <span className="crm-mono" style={{ fontSize: '0.6875rem' }}>{sortDir === 'asc' ? '▲' : '▼'}</span>}
          </button>
          <span
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize ${col.label} column`}
            title="Drag to resize column"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const th = (e.currentTarget as HTMLElement).closest('th');
              startResizeColumn(col.key, e.clientX, th ? th.getBoundingClientRect().width : 160);
            }}
            onMouseUp={() => void persistViewColumns()}
            style={{
              position: 'absolute',
              right: 0,
              top: '20%',
              bottom: '20%',
              width: '5px',
              cursor: 'col-resize',
              opacity: 0.35,
              borderRight: '1px solid var(--ds-line)',
            }}
          />
        </div>
      </th>
    );
  };

  return (
    <div className="crm-page crm-page-wide">
      <div className="crm-underline-bar">
        <div className="crm-underline-tabs" role="tablist" aria-label="CRM Directory Objects">
          {navTabs.map((t) => (
            <Link
              key={t.slug}
              href={`/directory/${t.slug}`}
              className="crm-underline-tab"
              data-active={activeSlug === t.slug}
            >
              {t.label}
            </Link>
          ))}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', paddingBottom: '0.5rem' }}>
          {activeSlug !== 'lists' && (
            <>
              <div className="crm-tabs" role="group" aria-label="Directory view mode">
                {([
                  ['table', 'Table', Table2],
                  ['calendar', 'Calendar', CalendarDays],
                ] as const).map(([mode, label, Icon]) => (
                  <button
                    key={mode}
                    type="button"
                    className="crm-tab"
                    data-active={viewMode === mode}
                    aria-pressed={viewMode === mode}
                    onClick={() => changeViewMode(mode)}
                  >
                    <Icon size={13} aria-hidden="true" />
                    {label}
                  </button>
                ))}
              </div>
              <div className="crm-menu-anchor" ref={actionsMenuRef}>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  aria-haspopup="menu"
                  aria-expanded={actionsOpen}
                  onClick={() => setActionsOpen((open) => !open)}
                >
                  Actions
                  <ChevronDown size={13} aria-hidden="true" />
                </button>
                {actionsOpen && (
                  <div className="crm-menu-popover" role="menu" aria-label="Directory actions">
                    <button
                      type="button"
                      role="menuitem"
                      className="crm-menu-item"
                      onClick={() => {
                        setActionsOpen(false);
                        setCsvOpen(true);
                      }}
                    >
                      <Upload size={13} aria-hidden="true" />
                      <span>Import CSV</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="crm-menu-item"
                      disabled={sortedRows.length === 0}
                      onClick={() => {
                        setActionsOpen(false);
                        handleExportCsv();
                      }}
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>Export CSV ({sortedRows.length})</span>
                    </button>
                    {(activeSlug === 'company' || activeSlug === 'person') && (
                      <>
                        <div className="crm-menu-divider" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          className="crm-menu-item"
                          onClick={() => {
                            setActionsOpen(false);
                            setDupOpen(true);
                          }}
                        >
                          <GitMerge size={13} aria-hidden="true" />
                          <span>Duplicates</span>
                        </button>
                      </>
                    )}
                    <div className="crm-menu-divider" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="crm-menu-item"
                      disabled={mintingIntake}
                      onClick={() => {
                        setActionsOpen(false);
                        void handleShareIntakeLink();
                      }}
                    >
                      <Share2 size={13} aria-hidden="true" />
                      <span>{mintingIntake ? 'Creating Intake Link...' : 'Share Intake Link'}</span>
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={13} /> New{' '}
                {activeSlug === 'person'
                  ? 'Contact'
                  : activeSlug === 'company'
                    ? 'Company'
                    : activeSlug === 'deal'
                      ? 'Deal'
                      : String(activeObject?.singular_name ?? formatHumanLabel(activeSlug))}
              </button>
            </>
          )}
          <span className="crm-pill" style={{ backgroundColor: 'var(--ds-card)' }}>
            <span className={`crm-live-dot ${dataSource === 'live' ? '' : 'crm-live-dot-warn'}`} aria-hidden="true" />
            {dataSource === 'live' ? 'Live' : 'Preview'}
          </span>
        </div>
      </div>

      {intakeLink && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
            backgroundColor: 'var(--ds-success-soft)',
            color: 'var(--ds-success)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <strong>Wholesale Intake Portal {intakeLink.copied ? '(copied to clipboard)' : '(ready to share)'}</strong>
            <span className="crm-mono" style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
              {intakeLink.url}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(intakeLink.url);
                  setIntakeLink({ ...intakeLink, copied: true });
                } catch {}
              }}
            >
              {intakeLink.copied ? <Check size={12} /> : <Copy size={12} />}
              {intakeLink.copied ? 'Copied' : 'Copy'}
            </button>
            <a
              href={intakeLink.url}
              target="_blank"
              rel="noreferrer"
              className="crm-btn crm-btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <ExternalLink size={12} /> Open
            </a>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              onClick={() => setIntakeLink(null)}
              aria-label="Dismiss intake link"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {createdBanner && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
            backgroundColor: 'var(--ds-success-soft)',
            color: 'var(--ds-success)',
          }}
        >
          <span>
            Created <strong>{createdBanner.label}</strong>.{' '}
            <Link
              href={`/records/${createdBanner.slug}/${createdBanner.id}`}
              style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}
            >
              Open Record 360
            </Link>
          </span>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={() => setCreatedBanner(null)}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {(activeSlug === 'person' || activeSlug === 'company') && (
        <AutoCaptureQueueCard compact onAccepted={() => void runQuery(filterAst)} />
      )}

      {activeSlug === 'lists' ? (
        lists.length === 0 ? (
          <div className="crm-empty-card">
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>No curated lists yet</h2>
            <p className="crm-muted" style={{ margin: 0, maxWidth: '28rem' }}>
              Create a curated list or sync a segment from Connections to organize accounts and contacts.
            </p>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: '0.875rem' }}>
            <div className="crm-section-head">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                {lists.map((l) => {
                  const lSlug = String(l.slug);
                  const isActive = lSlug === String(activeList?.slug ?? '');
                  return (
                    <button
                      key={lSlug}
                      type="button"
                      className="crm-chip-toggle"
                      data-active={isActive ? 'true' : undefined}
                      aria-pressed={isActive}
                      onClick={() => setSelectedListSlug(lSlug)}
                    >
                      <span>{String(l.name)}</span>
                      <span className="crm-mono" style={isActive ? undefined : { opacity: 0.78 }}>
                        {String(l.entry_count ?? 0)}
                      </span>
                    </button>
                  );
                })}
              </div>
              <span className="crm-dim">Custom list columns scoped to this list only</span>
            </div>

            {activeList && activeListEntries.length > 0 ? (
              <div className="crm-table-bleed">
                <table className="crm-table">
                  <thead>
                    <tr>
                      <th>
                        <span className="crm-col-head-icon">
                          {renderColumnIcon(activeListTarget, 'name')}
                          <span>{formatHumanLabel(activeListTarget)}</span>
                        </span>
                      </th>
                      {activeListColumns.map((col) => (
                        <th key={col} style={{ color: 'var(--ds-info)' }}>
                          <span className="crm-col-head-icon">
                            <Tag size={13} aria-hidden="true" style={{ opacity: 0.8, flexShrink: 0 }} />
                            <span>{col} ✦</span>
                          </span>
                        </th>
                      ))}
                      <th>
                        <span className="crm-col-head-icon">
                          <Activity size={13} aria-hidden="true" style={{ opacity: 0.72, flexShrink: 0 }} />
                          <span>Score</span>
                        </span>
                      </th>
                      {activeListTarget === 'company' && (
                        <th style={{ textAlign: 'right' }}>
                          <span className="crm-col-head-icon">
                            <DollarSign size={13} aria-hidden="true" style={{ opacity: 0.72, flexShrink: 0 }} />
                            <span>ARR</span>
                          </span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {activeListEntries.map((entry) => (
                      <tr key={entry.record_id}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                            <EntityAvatar label={entry.label} round={activeListTarget === 'person'} />
                            <div style={{ minWidth: 0 }}>
                              <Link
                                href={`/records/${activeListTarget}/${entry.record_id}`}
                                style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--ds-foreground)' }}
                              >
                                {entry.label}
                              </Link>
                              {entry.sublabel && <div className="crm-dim crm-mono">{entry.sublabel}</div>}
                            </div>
                          </div>
                        </td>
                        {activeListColumns.map((col) => {
                          const val = entry.values?.[col] ?? '—';
                          return (
                            <td key={col}>
                              <span className="crm-pastel-tag" data-tone={categoricalTone(val)}>
                                {val}
                              </span>
                            </td>
                          );
                        })}
                        <td>
                          {entry.warmth !== undefined ? (
                            <AiReasoningCell
                              row={{
                                id: entry.record_id,
                                name: entry.label,
                                domain_norm: activeListTarget === 'company' ? entry.sublabel : undefined,
                                primary_email_norm: activeListTarget === 'person' ? entry.sublabel : undefined,
                                relationship_score: entry.warmth,
                                arr_cents: entry.arr_cents,
                              }}
                              objectSlug="person"
                              recordHref={`/records/${activeListTarget}/${entry.record_id}`}
                              mode="score"
                            />
                          ) : (
                            <span className="crm-dim">—</span>
                          )}
                        </td>
                        {activeListTarget === 'company' && (
                          <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
                            {entry.arr_cents ? formatCurrencyCents(entry.arr_cents) : <span className="crm-dim">—</span>}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="crm-table-footer">
                  <span className="crm-mono">
                    {activeListEntries.length} records in {String(activeList.name)}
                  </span>
                  <Link
                    href={`/directory/${activeListTarget}`}
                    style={{ color: 'var(--ds-foreground)', fontWeight: 500, textDecoration: 'none' }}
                  >
                    Browse all {activeListTarget === 'company' ? 'Companies' : activeListTarget === 'person' ? 'People' : `${activeListTarget}s`} →
                  </Link>
                </div>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(18rem, 1fr))', gap: '1rem' }}>
                {lists.map((l) => (
                  <div key={String(l.slug)} className="crm-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{String(l.name)}</strong>
                      <span className="crm-pill crm-mono">{String(l.entry_count ?? 0)}</span>
                    </div>
                    <div className="crm-dim">
                      Slug: <span className="crm-mono">{String(l.slug)}</span> · Target:{' '}
                      <span className="crm-mono">{String(l.target_object_slug)}</span>
                    </div>
                    <div>
                      <Link href={`/directory/${String(l.target_object_slug)}`} className="crm-btn crm-btn-sm">
                        Open {formatHumanLabel(String(l.target_object_slug))} →
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      ) : (
        <>
          <section className="crm-card" aria-label="Natural language filter and saved views">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <button
                  type="button"
                  className="crm-chip-toggle"
                  data-active={activeViewSlug === null ? 'true' : undefined}
                  aria-pressed={activeViewSlug === null}
                  onClick={() => void clearAllFilters()}
                >
                  All {activeSlug === 'company' ? 'Companies' : activeSlug === 'person' ? 'People' : activeSlug === 'deal' ? 'Deals' : formatHumanLabel(activeSlug)}
                </button>
                {savedViews.map((v) => {
                  const isActive = activeViewSlug === v.slug;
                  return (
                    <span
                      key={v.slug}
                      className="crm-chip-toggle"
                      data-active={isActive ? 'true' : undefined}
                    >
                      <button
                        type="button"
                        aria-pressed={isActive}
                        style={{
                          all: 'unset',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.3125rem',
                        }}
                        onClick={() => void applySavedView(v)}
                      >
                        <Bookmark size={11} />
                        {v.name}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete view ${v.name}`}
                        style={{
                          all: 'unset',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          opacity: 0.72,
                        }}
                        onClick={() => void handleDeleteView(v.slug)}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  );
                })}
                {savingViewOpen ? (
                  <form onSubmit={handleSaveCurrentView} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <input
                      aria-label="New saved view name"
                      className="crm-input"
                      style={{ minHeight: 'var(--crm-ctrl-sm)', width: '10.5rem', fontSize: '0.75rem' }}
                      placeholder="View name..."
                      value={newViewName}
                      onChange={(e) => setNewViewName(e.target.value)}
                      autoFocus
                    />
                    <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={savingViewBusy || !newViewName.trim()}>
                      Save
                    </button>
                    <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setSavingViewOpen(false)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    onClick={() => setSavingViewOpen(true)}
                  >
                    <Plus size={12} /> Save View
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                {viewMode === 'table' && (
                  <div className="crm-group-picker">
                    <span className="crm-form-label">Group by</span>
                    <CrmSelect
                      ariaLabel="Group by"
                      size="sm"
                      align="right"
                      value={groupBy}
                      options={groupByOptions}
                      style={{ minWidth: '7.5rem' }}
                      onChange={changeGroupBy}
                    />
                  </div>
                )}
                <button
                  type="button"
                  className="crm-chip-toggle"
                  data-active={rulesOpen || ruleSet.rules.length > 0 ? 'true' : undefined}
                  aria-expanded={rulesOpen || ruleSet.rules.length > 0}
                  onClick={() => setRulesOpen((v) => !v)}
                >
                  <Filter size={12} />
                  {ruleSet.rules.length > 0 ? `Rules (${ruleSet.rules.length})` : 'Filter rules'}
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  aria-expanded={colsOpen}
                  onClick={() => setColsOpen((v) => !v)}
                >
                  <Columns3 size={13} /> Columns ({visibleColumns.length}/{allColumns.length})
                </button>
              </div>
            </div>

            {colsOpen && (
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '0.5rem',
                  padding: '0.5rem 0.625rem',
                  borderRadius: '6px',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-subtle)',
                  fontSize: '0.75rem',
                }}
              >
                <span className="crm-dim">Visible columns</span>
                {allColumns.map((col) => (
                  <label
                    key={col.key}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.3125rem',
                      cursor: col.locked ? 'not-allowed' : 'pointer',
                      opacity: col.locked ? 0.6 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      disabled={col.locked}
                      checked={col.locked || isColVisible(col.key)}
                      onChange={() => toggleColumn(col.key)}
                    />
                    {col.label}
                  </label>
                ))}
              </div>
            )}

            <form onSubmit={handleNlSubmit} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
              <div
                style={{
                  flex: 1,
                  minWidth: '16rem',
                  minHeight: 'var(--crm-ctrl-sm)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  padding: '0 0.75rem',
                  border: '1px solid var(--crm-line-control)',
                  borderRadius: 'var(--ds-radius-sm)',
                  backgroundColor: 'var(--ds-ground)',
                }}
              >
                <Sparkles size={14} style={{ color: 'var(--ds-info)', flexShrink: 0 }} />
                <input
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  placeholder={placeholderBySlug[activeSlug] ?? `Filter ${activeSlug} (e.g. tier:enterprise)`}
                  style={{
                    width: '100%',
                    minHeight: 'calc(var(--crm-ctrl-sm) - 2px)',
                    border: 0,
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--ds-foreground)',
                    fontSize: '0.8125rem',
                  }}
                />
              </div>
              <button type="submit" className="crm-btn crm-btn-sm" disabled={loading}>
                <Search size={14} /> Filter
              </button>
            </form>

            {(rulesOpen || ruleSet.rules.length > 0) && (
              <DirectoryFilterBuilder
                fields={filterFields}
                ruleSet={ruleSet}
                sampleRows={initialRows}
                onChange={(next) => void applyRuleSet(next)}
              />
            )}

            {ruleSet.rules.length > 0 && (
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                <div>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm crm-dim"
                    onClick={() => setShowAst((v) => !v)}
                    aria-expanded={showAst}
                  >
                    <Code2 size={12} aria-hidden="true" />
                    {showAst ? 'Hide filter query' : 'Inspect filter query'}
                  </button>
                </div>
                {showAst && (
                  <pre
                    className="crm-mono"
                    style={{
                      margin: 0,
                      padding: '0.75rem',
                      borderRadius: '6px',
                      backgroundColor: 'var(--ds-subtle)',
                      fontSize: '0.75rem',
                      overflowX: 'auto',
                    }}
                  >
                    {JSON.stringify(filterAst, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </section>

          {bulkNotice && (
            <div className="crm-subtle-banner" role="status">
              <span>{bulkNotice}</span>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setBulkNotice(null)} aria-label="Dismiss bulk status">
                <X size={13} />
              </button>
            </div>
          )}

          {selectedIds.length > 0 && (
            <div className="crm-bulk-bar" role="region" aria-label="Bulk record actions">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <strong className="crm-mono">{selectedIds.length} selected</strong>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  onClick={() => {
                    setSelectedIds([]);
                    setBulkConfirmArchive(false);
                  }}
                >
                  Clear
                </button>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <form
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!bulkOwner.trim()) return;
                    void runBulkPatch({ owner_id: bulkOwner.trim() }, 'Assign owner');
                  }}
                >
                  <input
                    className="crm-input"
                    style={{ minHeight: 'var(--crm-ctrl-sm)', width: '8.5rem', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                    placeholder="Owner ID..."
                    value={bulkOwner}
                    onChange={(e) => setBulkOwner(e.target.value)}
                  />
                  <button type="submit" className="crm-btn crm-btn-sm" disabled={bulkBusy || !bulkOwner.trim()}>
                    <UserCheck size={12} /> Assign
                  </button>
                </form>

                {(activeSlug === 'company' || activeSlug === 'person') && (
                  <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy} onClick={runBulkEnrich}>
                    <Sparkles size={12} /> Enrich Selected
                  </button>
                )}

                {activeSlug === 'company' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <CrmSelect
                      ariaLabel="Bulk lifecycle stage"
                      size="sm"
                      placeholder="Lifecycle..."
                      value={bulkStatusVal}
                      options={BULK_LIFECYCLE_OPTIONS}
                      style={{ minWidth: '8.25rem' }}
                      onChange={setBulkStatusVal}
                    />
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ lifecycle_stage: bulkStatusVal }, 'Lifecycle update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {activeSlug === 'person' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <CrmSelect
                      ariaLabel="Bulk consent state"
                      size="sm"
                      placeholder="Consent..."
                      value={bulkStatusVal}
                      options={BULK_CONSENT_OPTIONS}
                      style={{ minWidth: '8rem' }}
                      onChange={setBulkStatusVal}
                    />
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ consent_state: bulkStatusVal }, 'Consent update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {activeSlug === 'person' && (
                  <form
                    style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem' }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runBulkEnroll();
                    }}
                  >
                    {sequenceTemplates.length > 0 && (
                      <CrmSelect
                        ariaLabel="Saved sequence template"
                        size="sm"
                        value={sequenceTemplate?.slug ?? ''}
                        options={sequenceTemplateOptions}
                        style={{ minWidth: '11.5rem', maxWidth: '15rem' }}
                        onChange={setSequenceSlug}
                      />
                    )}
                    {!sequenceTemplate && (
                      <input
                        aria-label="Cadence name"
                        className="crm-input"
                        style={{ minHeight: 'var(--crm-ctrl-sm)', width: '10.5rem', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                        placeholder="Cadence name..."
                        list="crm-bulk-cadences"
                        value={cadenceName}
                        onChange={(e) => setCadenceName(e.target.value)}
                      />
                    )}
                    <datalist id="crm-bulk-cadences">
                      {[...new Set(cadenceRuns.map((r) => r.cadence_slug).filter(Boolean))].map((slug) => (
                        <option key={slug} value={slug} />
                      ))}
                    </datalist>
                    {mailboxes.length > 1 && (
                      <CrmSelect
                        ariaLabel="Send from mailbox"
                        size="sm"
                        value={mailboxId || mailboxes[0]!.id}
                        options={mailboxOptions}
                        style={{ minWidth: '11rem', maxWidth: '15rem' }}
                        onChange={setMailboxId}
                      />
                    )}
                    <button type="submit" className="crm-btn crm-btn-sm" disabled={bulkBusy || cadenceSlug.length < 2}>
                      <Send size={12} /> Enroll in Cadence
                    </button>
                    {sequenceTemplate && (
                      <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                        First &ldquo;{sequenceTemplate.steps_json[0]?.subject}&rdquo;. Steps send on schedule without
                        waiting for approval.
                      </span>
                    )}
                    {!sequenceTemplate && cadenceSlug.length >= 2 && (
                      <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                        {cadenceTemplate ? 'Reuses' : 'New cadence:'} {cadenceSteps.length} step
                        {cadenceSteps.length === 1 ? '' : 's'}, first &ldquo;{cadenceSteps[0]!.subject}&rdquo;. Every send
                        waits for approval.
                      </span>
                    )}
                  </form>
                )}

                {activeSlug === 'deal' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <CrmSelect
                      ariaLabel="Bulk deal status"
                      size="sm"
                      placeholder="Status..."
                      value={bulkStatusVal}
                      options={BULK_DEAL_STATUS_OPTIONS}
                      style={{ minWidth: '7.25rem' }}
                      onChange={setBulkStatusVal}
                    />
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ status: bulkStatusVal }, 'Status update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {eligibleLists.length > 0 && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <CrmSelect
                      ariaLabel="Target curated list"
                      size="sm"
                      value={bulkListSlug || String(eligibleLists[0]!.slug)}
                      options={eligibleListOptions}
                      style={{ minWidth: '10rem', maxWidth: '15rem' }}
                      onChange={setBulkListSlug}
                    />
                    <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy} onClick={runBulkAddToList}>
                      <ListPlus size={12} /> Add to List
                    </button>
                  </div>
                )}

                {bulkConfirmArchive ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <button
                      type="button"
                      className="crm-btn crm-btn-danger crm-btn-sm"
                      disabled={bulkBusy}
                      onClick={runBulkArchive}
                    >
                      Confirm Archive ({selectedIds.length})
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      onClick={() => setBulkConfirmArchive(false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    style={{ color: 'var(--ds-danger)' }}
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirmArchive(true)}
                  >
                    <Archive size={12} /> Archive
                  </button>
                )}
              </div>
            </div>
          )}

          {!loading && sortedRows.length === 0 ? (
            <div className="crm-empty-card">
              <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
                No matching {activeSlug === 'company' ? 'companies' : activeSlug === 'person' ? 'people' : `${activeSlug}s`}
              </h2>
              <p className="crm-muted" style={{ margin: 0 }}>
                Remove a filter chip above, clear all filters, or import records from a CSV.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem' }}>
                {(ruleSet.rules.length > 0 || activeViewSlug) && (
                  <button type="button" className="crm-btn crm-btn-primary" onClick={clearAllFilters}>
                    Clear filters
                  </button>
                )}
                <button type="button" className="crm-btn" onClick={() => setCsvOpen(true)}>
                  <Upload size={14} /> Import CSV
                </button>
              </div>
            </div>
          ) : viewMode === 'calendar' ? (
            <DirectoryCalendarView
              objectSlug={activeSlug}
              rows={rows}
              dateFields={calendarFields}
              loading={loading}
              truncated={truncated}
            />
          ) : (
            <div className="crm-table-bleed">
              <table
                className="crm-table"
                onKeyDown={handleGridKeyDown}
                onDoubleClick={(e) => {
                  // The trigger covers only the text, so a double-click on cell padding opens it too.
                  const target = e.target as HTMLElement;
                  if (target.closest('a, button, input, select')) return;
                  target.closest('td')?.querySelector<HTMLButtonElement>('[data-inline-edit]')?.click();
                }}
              >
                <thead>
                  <tr>
                    <th style={{ width: '2.25rem' }}>
                      <input
                        type="checkbox"
                        aria-label={`Select all ${activeSlug}`}
                        checked={allSelected}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    {visibleColumns.map(renderSortHeader)}
                  </tr>
                </thead>
                {!loading && recordGroups ? (
                  recordGroups.map((group) => {
                    const collapsed = collapsedGroups.includes(group.value);
                    return (
                      <tbody key={group.value} className="crm-group">
                        <tr className="crm-group-row">
                          <td colSpan={visibleColumns.length + 1}>
                            <button
                              type="button"
                              className="crm-group-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => toggleGroup(group.value)}
                            >
                              {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                              <span className="crm-group-name">{group.label}</span>
                              <span className="crm-pill crm-num">{group.rows.length}</span>
                              {activeSlug === 'deal' && (
                                <span className="crm-group-total crm-num">{formatDealTotal(group.rows)}</span>
                              )}
                            </button>
                          </td>
                        </tr>
                        {!collapsed && group.rows.map(renderRecordRow)}
                      </tbody>
                    );
                  })
                ) : (
                  <tbody>
                    {loading
                      ? [0, 1, 2].map((idx) => (
                          <tr key={`skel-${idx}`} aria-hidden="true">
                            <td />
                            {visibleColumns.map((col) => (
                              <td key={col.key}>
                                <div
                                  className="crm-skeleton-bar"
                                  style={{
                                    width: col.locked ? '11rem' : '5.5rem',
                                    marginLeft: col.align === 'right' ? 'auto' : undefined,
                                  }}
                                />
                              </td>
                            ))}
                          </tr>
                        ))
                      : sortedRows.map(renderRecordRow)}
                  </tbody>
                )}
              </table>
              <div className="crm-table-footer">
                <span className="crm-mono">
                  {loading
                    ? 'Loading records...'
                    : truncated
                      ? `Showing the first ${sortedRows.length} records${recordGroups ? ' (group totals reflect loaded rows)' : ''}`
                      : `Showing 1–${sortedRows.length} of ${sortedRows.length} ${sortedRows.length === 1 ? 'record' : 'records'}`}
                </span>
                <span>Click a cell to edit inline · Click preview icon or press P for quick drawer</span>
              </div>
            </div>
          )}

          {previewRow && previewGrade && (() => {
            const pId = String(previewRow.id);
            const pTitle = recordDisplayTitle(activeSlug, previewRow);
            const pHref = `/records/${activeSlug}/${pId}`;
            const pWarmth = warmthBarSpec(previewGrade.score);
            const pSubtitle =
              activeSlug === 'company'
                ? String(previewRow.domain_norm ?? previewRow.industry ?? 'Company account')
                : activeSlug === 'person'
                  ? String(previewRow.title ?? previewRow.primary_email_norm ?? 'Contact record')
                  : activeSlug === 'deal'
                    ? String(previewRow.company_name ?? formatHumanLabel(String(previewRow.stage_slug ?? 'deal')))
                    : formatHumanLabel(activeSlug);
            const hasPrev = previewIndex > 0;
            const hasNext = previewIndex >= 0 && previewIndex + 1 < sortedRows.length;
            const customVals = (previewRow.values_json as Record<string, unknown> | undefined) ?? {};

            return (
              <div
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 58,
                  backgroundColor: 'var(--crm-scrim)',
                  display: 'flex',
                  justifyContent: 'flex-end',
                }}
                onClick={(e) => {
                  if (e.target === e.currentTarget) setPreviewRecordId(null);
                }}
              >
                <aside
                  role="dialog"
                  aria-modal="true"
                  aria-label={`Quick preview: ${pTitle}`}
                  style={{
                    width: 'min(26rem, 92vw)',
                    height: '100%',
                    backgroundColor: 'var(--ds-card)',
                    borderLeft: '1px solid var(--crm-line-control)',
                    boxShadow: 'var(--ds-shadow-float)',
                    display: 'flex',
                    flexDirection: 'column',
                    minWidth: 0,
                  }}
                >
                  {/* Drawer header */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      padding: '1rem 1.125rem',
                      borderBottom: '1px solid var(--ds-line)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6875rem', minWidth: 0 }}>
                      <EntityAvatar label={pTitle} round={activeSlug === 'person'} size="md" />
                      <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
                        <h2
                          style={{
                            margin: 0,
                            fontSize: '0.9375rem',
                            fontWeight: 600,
                            lineHeight: 1.25,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {pTitle}
                        </h2>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                          <span className="crm-pastel-tag" data-tone="slate" style={{ fontSize: '0.6875rem' }}>
                            {formatHumanLabel(activeSlug)}
                          </span>
                          <span
                            className="crm-dim"
                            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            {pSubtitle}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.125rem', flexShrink: 0 }}>
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        style={{ minHeight: '1.75rem', padding: '0.125rem 0.25rem' }}
                        disabled={!hasPrev}
                        aria-label="Previous record"
                        title="Previous record"
                        onClick={() => {
                          if (hasPrev) setPreviewRecordId(String(sortedRows[previewIndex - 1]!.id));
                        }}
                      >
                        <ChevronLeft size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        style={{ minHeight: '1.75rem', padding: '0.125rem 0.25rem' }}
                        disabled={!hasNext}
                        aria-label="Next record"
                        title="Next record"
                        onClick={() => {
                          if (hasNext) setPreviewRecordId(String(sortedRows[previewIndex + 1]!.id));
                        }}
                      >
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        style={{ minHeight: '1.75rem', padding: '0.125rem 0.3125rem' }}
                        aria-label="Close quick preview"
                        onClick={() => setPreviewRecordId(null)}
                      >
                        <X size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* Quick action strip */}
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: '0.5rem',
                      padding: '0.75rem 1.125rem',
                      borderBottom: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-subtle)',
                    }}
                  >
                    <Link href={pHref} className="crm-btn crm-btn-primary crm-btn-sm" style={{ flex: 1 }}>
                      <span>Open full Record 360</span>
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </Link>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      onClick={() => {
                        setPreviewRecordId(null);
                        dispatchRevenueAgentAsk({
                          question: `Summarize ${pTitle}, key risks, and recommended next step.`,
                          routeContext: `/directory/${activeSlug}`,
                          recordObjectSlug: activeSlug,
                          recordId: pId,
                          recordTitle: pTitle,
                        });
                      }}
                    >
                      <Sparkles size={13} aria-hidden="true" style={{ color: 'var(--ds-info)' }} />
                      <span>Ask Revenue Agent</span>
                    </button>
                  </div>

                  {/* Scrollable details */}
                  <div
                    style={{
                      flex: 1,
                      overflowY: 'auto',
                      padding: '1rem 1.125rem',
                      display: 'grid',
                      gap: '1rem',
                      alignContent: 'start',
                    }}
                  >
                    {/* AI Fit & Reasoning summary */}
                    <section
                      aria-label="AI score and reasoning"
                      style={{
                        display: 'grid',
                        gap: '0.625rem',
                        padding: '0.875rem',
                        border: '1px solid var(--ds-line)',
                        borderRadius: 'var(--ds-radius-md)',
                        backgroundColor: 'var(--ds-subtle)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.375rem',
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            color: 'var(--ds-foreground)',
                          }}
                        >
                          <Sparkles size={13} aria-hidden="true" style={{ color: 'var(--ds-info)' }} />
                          Fit &amp; Momentum
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                          <span className="crm-pastel-tag crm-num" data-tone={previewGrade.tone} style={{ fontWeight: 600 }}>
                            Grade {previewGrade.grade} · {previewGrade.score}/100
                          </span>
                          <span className="crm-pastel-tag" data-tone={previewGrade.tone}>
                            {previewGrade.warmth}
                          </span>
                        </div>
                      </div>

                      <div className="crm-warmth-track" aria-hidden="true">
                        {[0, 1, 2, 3].map((idx) => (
                          <span
                            key={idx}
                            className="crm-warmth-seg"
                            data-tone={idx < pWarmth.filled ? pWarmth.tone : undefined}
                          />
                        ))}
                      </div>

                      <p style={{ margin: 0, fontSize: '0.8125rem', lineHeight: 1.45, color: 'var(--ds-foreground)' }}>
                        {previewGrade.summary}
                      </p>

                      <div style={{ display: 'grid', gap: '0.3125rem' }}>
                        {previewGrade.factors.map((factor) => (
                          <div
                            key={factor.label}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                              fontSize: '0.75rem',
                            }}
                          >
                            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                              {factor.label}
                            </span>
                            <span className="crm-pastel-tag crm-num" data-tone={factor.tone} style={{ fontSize: '0.6875rem' }}>
                              {factor.value}
                            </span>
                          </div>
                        ))}
                      </div>
                    </section>

                    {/* Key properties */}
                    <section aria-label="Key record properties" style={{ display: 'grid', gap: '0.625rem' }}>
                      <h3 style={{ margin: 0, fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>
                        Key properties
                      </h3>
                      <dl className="crm-dl">
                        {activeSlug === 'company' && (
                          <>
                            <dt>Domain</dt>
                            <dd className="crm-mono">{String(previewRow.domain_norm ?? '—')}</dd>
                            <dt>Industry</dt>
                            <dd>
                              {previewRow.industry ? (
                                <span className="crm-pastel-tag" data-tone={categoricalTone(String(previewRow.industry))}>
                                  {String(previewRow.industry)}
                                </span>
                              ) : (
                                '—'
                              )}
                            </dd>
                            <dt>ARR</dt>
                            <dd className="crm-num" style={{ fontWeight: 600 }}>
                              {previewRow.arr_cents
                                ? formatCurrencyCents(Number(previewRow.arr_cents), String(previewRow.currency ?? 'USD'))
                                : '—'}
                            </dd>
                            <dt>Lifecycle</dt>
                            <dd>
                              <span
                                className="crm-pastel-tag"
                                data-tone={lifecycleTone(String(previewRow.lifecycle_stage ?? 'prospect'))}
                              >
                                {formatHumanLabel(String(previewRow.lifecycle_stage ?? 'prospect'))}
                              </span>
                            </dd>
                            <dt>Connected to</dt>
                            <dd>
                              <TeammatePill ownerId={previewRow.owner_id ? String(previewRow.owner_id) : null} />
                            </dd>
                            {Boolean(previewRow.created_at) && (
                              <>
                                <dt>Tracked since</dt>
                                <dd className="crm-num crm-muted">{formatShortDate(String(previewRow.created_at))}</dd>
                              </>
                            )}
                          </>
                        )}

                        {activeSlug === 'person' && (
                          <>
                            <dt>Title</dt>
                            <dd>{String(previewRow.title ?? '—')}</dd>
                            <dt>Email</dt>
                            <dd className="crm-mono crm-dl-nowrap">{String(previewRow.primary_email_norm ?? '—')}</dd>
                            <dt>Warmth</dt>
                            <dd className="crm-num">
                              <span className="crm-pastel-tag" data-tone={previewGrade.tone}>
                                {Number(previewRow.relationship_score ?? previewGrade.score)}/100 · {previewGrade.warmth}
                              </span>
                            </dd>
                            <dt>Consent</dt>
                            <dd>
                              <span
                                className="crm-pastel-tag"
                                data-tone={consentTone(String(previewRow.consent_state ?? 'unknown'))}
                              >
                                {formatHumanLabel(String(previewRow.consent_state ?? 'unknown'))}
                              </span>
                            </dd>
                            <dt>Connected to</dt>
                            <dd>
                              <TeammatePill ownerId={previewRow.owner_id ? String(previewRow.owner_id) : null} />
                            </dd>
                            {Boolean(previewRow.last_contacted_at) && (
                              <>
                                <dt>Last touch</dt>
                                <dd className="crm-num crm-muted">
                                  {formatShortDate(String(previewRow.last_contacted_at))}
                                </dd>
                              </>
                            )}
                          </>
                        )}

                        {activeSlug === 'deal' && (
                          <>
                            {Boolean(previewRow.company_name) && (
                              <>
                                <dt>Account</dt>
                                <dd>{String(previewRow.company_name)}</dd>
                              </>
                            )}
                            <dt>Stage</dt>
                            <dd>
                              <span
                                className="crm-pastel-tag"
                                data-tone={dealStageTone(String(previewRow.stage_slug ?? ''))}
                              >
                                {formatHumanLabel(String(previewRow.stage_slug ?? ''))}
                              </span>
                            </dd>
                            <dt>Status</dt>
                            <dd>
                              <span
                                className="crm-pastel-tag"
                                data-tone={dealStatusTone(String(previewRow.status ?? 'open'))}
                              >
                                {formatHumanLabel(String(previewRow.status ?? 'open'))}
                              </span>
                            </dd>
                            <dt>Amount</dt>
                            <dd className="crm-num" style={{ fontWeight: 600 }}>
                              {formatCurrencyCents(
                                Number(previewRow.amount_cents ?? 0),
                                String(previewRow.currency ?? 'USD'),
                              )}
                            </dd>
                            {Boolean(previewRow.probability_bps) && (
                              <>
                                <dt>Win prob.</dt>
                                <dd className="crm-num">
                                  {Math.round(Number(previewRow.probability_bps) / 100)}%
                                </dd>
                              </>
                            )}
                            <dt>Close date</dt>
                            <dd className="crm-num">
                              {formatShortDate(previewRow.close_date ? String(previewRow.close_date) : null)}
                            </dd>
                            {previewRow.days_in_stage !== undefined && previewRow.days_in_stage !== null && (
                              <>
                                <dt>Stage age</dt>
                                <dd className="crm-num">
                                  <span
                                    className="crm-pastel-tag"
                                    data-tone={previewRow.is_rotting ? 'rose' : 'slate'}
                                  >
                                    {String(previewRow.days_in_stage)}d{previewRow.is_rotting ? ' · at risk' : ''}
                                  </span>
                                </dd>
                              </>
                            )}
                            <dt>Owner</dt>
                            <dd>
                              <TeammatePill ownerId={previewRow.owner_id ? String(previewRow.owner_id) : null} />
                            </dd>
                          </>
                        )}

                        {isCustom && (
                          <>
                            {customFields.map((f) => {
                              const fSlug = String(f.slug);
                              const v = customVals[fSlug];
                              const isMoney = f.field_type === 'money';
                              const isSelect = f.field_type === 'select';
                              const text =
                                isMoney && typeof v === 'number'
                                  ? formatCurrencyCents(v)
                                  : v !== undefined && v !== null
                                    ? isSelect
                                      ? formatHumanLabel(String(v))
                                      : f.field_type === 'date'
                                        ? formatShortDate(String(v))
                                        : String(v)
                                    : '—';
                              return (
                                <div key={fSlug} style={{ display: 'contents' }}>
                                  <dt>{String(f.label ?? fSlug)}</dt>
                                  <dd className={isMoney || f.field_type === 'date' ? 'crm-num' : ''}>
                                    {isSelect && v !== undefined && v !== null ? (
                                      <span className="crm-pastel-tag" data-tone={categoricalTone(String(v))}>
                                        {text}
                                      </span>
                                    ) : (
                                      text
                                    )}
                                  </dd>
                                </div>
                              );
                            })}
                            <dt>Owner</dt>
                            <dd>
                              <TeammatePill ownerId={previewRow.owner_id ? String(previewRow.owner_id) : null} />
                            </dd>
                          </>
                        )}
                      </dl>
                    </section>

                    {/* Cited sources */}
                    <section aria-label="Grounded sources" style={{ display: 'grid', gap: '0.5rem' }}>
                      <h3 style={{ margin: 0, fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>
                        Grounded sources ({previewGrade.sources.length})
                      </h3>
                      <div style={{ display: 'grid', gap: '0.375rem' }}>
                        {previewGrade.sources.map((src) => (
                          <div
                            key={src.id}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                              padding: '0.4375rem 0.625rem',
                              border: '1px solid var(--ds-line)',
                              borderRadius: 'var(--ds-radius-sm)',
                              backgroundColor: 'var(--ds-card)',
                              fontSize: '0.75rem',
                            }}
                          >
                            <div style={{ display: 'grid', gap: '0.0625rem', minWidth: 0 }}>
                              <span style={{ fontWeight: 500, color: 'var(--ds-foreground)' }}>{src.label}</span>
                              <span
                                className="crm-dim"
                                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                              >
                                {src.meta}
                              </span>
                            </div>
                            {src.href && src.external && (
                              <a
                                href={src.href}
                                target="_blank"
                                rel="noreferrer"
                                className="crm-dim"
                                aria-label={`Open ${src.label}`}
                                style={{ flexShrink: 0 }}
                              >
                                <ExternalLink size={12} aria-hidden="true" />
                              </a>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  </div>

                  {/* Drawer footer */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      padding: '0.625rem 1.125rem',
                      borderTop: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-subtle)',
                      fontSize: '0.75rem',
                      color: 'var(--ds-dim)',
                    }}
                  >
                    <span className="crm-mono">
                      {previewIndex + 1} / {sortedRows.length} · {pId.slice(0, 8)}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                      <span className="crm-kbd">Esc</span>
                      <span>to close</span>
                    </span>
                  </div>
                </aside>
              </div>
            );
          })()}

          <CsvImportDialog
            objectSlug={activeSlug}
            open={csvOpen}
            onClose={() => setCsvOpen(false)}
            onImported={() => runQuery(filterAst)}
          />

          <DuplicateMergeDialog
            open={dupOpen}
            objectSlug={activeSlug}
            onClose={() => setDupOpen(false)}
            onMerged={(winnerId, loserId, winningFields) => {
              setRows((prev) =>
                prev
                  .filter((r) => String(r.id) !== loserId)
                  .map((r) => (String(r.id) === winnerId ? { ...r, ...winningFields } : r)),
              );
              setBulkNotice(`Merged duplicate record into winner ${winnerId.slice(0, 8)}.`);
            }}
          />

          <CreateRecordDialog
            open={createOpen}
            initialObjectSlug={activeSlug}
            objects={objects}
            onClose={() => setCreateOpen(false)}
            onCreated={(createdSlug, rec) => {
              const label = recordDisplayTitle(createdSlug, rec);
              if (rec.id) {
                setCreatedBanner({ slug: createdSlug, id: String(rec.id), label });
              }
              if (createdSlug === activeSlug) {
                setRows((prev) => [rec, ...prev.filter((r) => String(r.id) !== String(rec.id))]);
                void runQuery(filterAst);
              }
            }}
          />
        </>
      )}
    </div>
  );
}
