'use client';

import { ownerDisplay } from '@/lib/owner-display';
import { ToastProvider, useToast } from '@archwayai/ui/ui';
import { CustomValueInput } from './CustomValueInput';

import { Notice } from './Notice';
import { BuyerLinkAccess, buyerLinkExpiry, buyerRoomChanges } from './BuyerLinkAccess';
import { Disclosure } from '@archwayai/ui/ui';
import { useConfirmationKey } from './SettingsReview';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { saveReply } from '@/lib/save-reply';
import { DirectoryAccess } from './TitleTools';
import { EditRecordDialog } from './EditRecordDialog';
import { RelationshipHealthCard } from './RelationshipHealthCard';
import { PageActions } from '@archwayai/ui/frame';
import { Button, Checkbox, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, EmptyState, SidePanel, FilterChips, Popover, PopoverTrigger, PopoverContent } from '@archwayai/ui/ui';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { BookUser, LockKeyhole, TriangleAlert, Archive, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, Filter, GitMerge, ListPlus, PanelRightOpen, Pencil, Search, Send, Share2, Gauge, UserCheck, X } from 'lucide-react';
import { minorUnitsToMajorString, slugify, type FilterChip, type FilterNode } from '@archwayai/crm-contracts';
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
  outcomeReview,
  enrollmentReview,
  isInlineEditableField,
  parseInlineFieldValue,
  parseMoneyToCents,
  type CadenceSkipReason,
} from '@/lib/directory-inline-csv';
import { computeDealHealthScore } from '@/lib/deal-health';
import {
  computeCompanyImpliedMrrCents,
  computeCompanyRenewalBadge,
  computeDealWeightedCents,
  summariesByCurrency,
  nextInlineEditableField,
} from '@/lib/directory-rollups';
import {
  countMotionLaneBuckets,
  filterRecordsByMotionLane,
  resolveRecordMotionLane,
  resolveRecordOriginBucket,
  type DirectoryMotionLaneFilter,
} from '@/lib/directory-motion-lanes';
import {
  knownCents, pipelineSum, percentFromBps, formatCurrencyCents,
  formatHumanLabel,
  formatShortDate,
  formatWorkDate,
  recordDisplayTitle,
  recordOwnerLabel,
} from '@/lib/format';
import {
  applyColumnOrder,
  buildViewColumnsPayload,
  clampColumnWidth,
  extractSavedViewColumnLayout,
  hasOpenModalDialog,
  isTypingTarget,
  readColumnLayout,
  reorderKeys,
  shouldIgnoreDirectoryShortcutTarget,
  writeColumnLayout,
  type SavedViewColumnsConfig,
} from '@/lib/power-user';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { AiReasoningCell, deriveAccountGrade, type PastelTone } from './AiReasoningCell';
import { ApolloProspectModal } from './ApolloProspectModal';
import { AutoCaptureQueueCard } from './AutoCaptureQueueCard';
import { CreateRecordDialog } from './CreateRecordDialog';
import { CsvImportWizardDialog } from './CsvImportWizardDialog';
import { applyMergedConfigPack, mergeListIntoPack } from '@/lib/config-pack-merge';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { DirectoryCalendarView } from './DirectoryCalendarView';
import { recordActivitySummary } from './RecordEvents';
import { suggestedFilters } from './DirectoryFilterBuilder';
import { DirectoryFilterBuilder } from './DirectoryFilterBuilder';
import { DuplicateMergeDialog } from './DuplicateMergeDialog';
import { ListAttributeEditorDrawer } from './ListAttributeEditorDrawer';
import { ListEntriesGrid, type HydratedListGridEntry } from './ListEntriesGrid';
import { MergeHistoryDrawer, executeUndoMerge } from './MergeHistoryDrawer';
import type { ListAttributeDefinition } from '@archwayai/crm-contracts';

interface CuratedListEntry {
  entry_id?: string;
  record_id: string;
  label: string;
  sublabel?: string;
  type?: string;
  owner?: string;
  warmth?: number;
  arr_cents?: number;
  values?: Record<string, unknown>;
  score?: number | null;
  tier?: string | null;
  touch_count?: number;
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
  response_rate_bps?: number | null;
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
  columns_config_json?: SavedViewColumnsConfig | null;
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

function EntityAvatar({
  label,
  round = false,
  size = 'sm',
}: {
  label: string;
  round?: boolean;
  size?: 'sm' | 'md';
}) {
  return (
    <span
      className="crm-brand-avatar"
      aria-hidden="true"
      style={{
        backgroundColor: "var(--ds-subtle)",
        color: "var(--ds-foreground)",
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

function Teammate({ row }: { row: Record<string, unknown> }) {
  const name = recordOwnerLabel(row.owner_id, row.owner_name);
  if (name === 'Unassigned' || name === 'Assigned owner') return <span className="crm-dim">{name}</span>;
  return <span className="crm-owner"><EntityAvatar label={name} round/>{name}</span>;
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

type EnrollmentPreview = ReturnType<typeof enrollmentReview> & {
  sequence_slug: string;
  template_id: string;
  template_revision: string;
  template_name: string;
};

interface SequenceTemplateOption {
  id: string;
  template_revision: string;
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
  { value: 'withdrawn', label: 'Opted out' },
];

const BULK_DEAL_STATUS_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'open', label: 'Open' },
  { value: 'won', label: 'Won' },
  { value: 'lost', label: 'Lost' },
];

const QUICK_EDIT_BOOLEAN_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'Unset' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

const FALLBACK_DEAL_STAGE_SLUGS = [
  'qualification',
  'discovery',
  'proposal',
  'negotiation',
  'closed_won',
  'closed_lost',
] as const;

interface QuickEditDraft {
  owner_id: string;
  name: string;
  domain_norm: string;
  industry: string;
  lifecycle_stage: string;
  arr: string;
  first_name: string;
  last_name: string;
  title: string;
  primary_email_norm: string;
  consent_state: string;
  deal_title: string;
  stage_slug: string;
  status: string;
  amount: string;
  close_date: string;
  display_name: string;
  customValues: Record<string, string>;
}

function centsToDollarInput(raw: unknown, currency?: string): string {
  if (raw === null || raw === undefined || raw === '') return '';
  const num = Number(raw);
  if (!Number.isFinite(num)) return '';
  return minorUnitsToMajorString(num, currency);
}

function rowCurrencyOf(row: Record<string, unknown> | null | undefined): string | undefined {
  const raw = row?.currency;
  return typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase() : undefined;
}

function inferDirectoryFilterCurrency(
  rows: ReadonlyArray<Record<string, unknown>>,
  pipelines?: ReadonlyArray<{ slug?: string; currency?: string }>,
): string | undefined {
  const rowCurrencies = new Set<string>();
  for (const row of rows) {
    const ccy = rowCurrencyOf(row);
    if (ccy) rowCurrencies.add(ccy);
  }
  if (rowCurrencies.size === 1) {
    return [...rowCurrencies][0];
  }
  const pipelineCurrencies = new Set<string>();
  for (const p of pipelines ?? []) {
    if (typeof p.currency === 'string' && p.currency.trim()) {
      pipelineCurrencies.add(p.currency.trim().toUpperCase());
    }
  }
  if (pipelineCurrencies.size === 1) {
    return [...pipelineCurrencies][0];
  }
  return undefined;
}

function toDateInputValue(raw: unknown): string {
  if (!raw) return '';
  const str = String(raw);
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function withCurrentSelectOption(
  options: readonly CrmSelectOption[],
  currentVal: string,
  currentLabel?: string,
): CrmSelectOption[] {
  if (!currentVal || options.some((o) => o.value === currentVal)) {
    return [...options];
  }
  return [{ value: currentVal, label: currentLabel ?? formatHumanLabel(currentVal) }, ...options];
}

function resolveCustomSelectOptions(
  field: Record<string, unknown>,
  rows: ReadonlyArray<Record<string, unknown>>,
  currentVal: string,
): CrmSelectOption[] {
  const seen = new Map<string, string>();
  const addRaw = (item: unknown) => {
    if (typeof item === 'string' && item.trim()) {
      const val = item.trim();
      if (!seen.has(val)) seen.set(val, formatHumanLabel(val));
    } else if (item && typeof item === 'object') {
      const obj = item as { value?: unknown; label?: unknown };
      const val = String(obj.value ?? '').trim();
      if (val && !seen.has(val)) {
        seen.set(val, obj.label ? String(obj.label) : formatHumanLabel(val));
      }
    }
  };
  if (Array.isArray(field.options)) {
    for (const opt of field.options) addRaw(opt);
  }
  const configOpts = (field.config_json as { options?: unknown } | null | undefined)?.options;
  if (Array.isArray(configOpts)) {
    for (const opt of configOpts) addRaw(opt);
  }
  const slug = String(field.slug ?? '');
  if (slug) {
    for (const r of rows) {
      const vals = (r.values_json as Record<string, unknown> | undefined) ?? {};
      const observed = vals[slug];
      if (typeof observed === 'string' && observed.trim()) {
        addRaw(observed);
      }
    }
  }
  if (currentVal.trim()) addRaw(currentVal);
  if (seen.size === 0) return [];
  return [
    { value: '', label: 'Unset' },
    ...[...seen.entries()].map(([value, label]) => ({ value, label })),
  ];
}

const dealEditFields = ['deal_title', 'status', 'stage_slug', 'amount', 'close_date', 'owner_id'] as const;
const personEditFields = ['first_name', 'last_name', 'title', 'primary_email_norm', 'consent_state', 'owner_id'] as const;

function buildQuickEditDraft(
  row: Record<string, unknown>,
  customFields: ReadonlyArray<Record<string, unknown>>,
): QuickEditDraft {
  const rowCurrency = rowCurrencyOf(row);
  const rawVals = (row.values_json as Record<string, unknown> | undefined) ?? {};
  const customValues: Record<string, string> = {};
  for (const f of customFields) {
    const fSlug = String(f.slug);
    const val = rawVals[fSlug];
    if (val === null || val === undefined) {
      customValues[fSlug] = '';
    } else if (f.field_type === 'money') {
      customValues[fSlug] = centsToDollarInput(val, rowCurrency);
    } else if (f.field_type === 'date') {
      customValues[fSlug] = toDateInputValue(val);
    } else if (f.field_type === 'boolean') {
      customValues[fSlug] = val === true ? 'true' : val === false ? 'false' : '';
    } else {
      customValues[fSlug] = String(val);
    }
  }
  return {
    owner_id: row.owner_id ? String(row.owner_id) : '',
    name: row.name ? String(row.name) : '',
    domain_norm: row.domain_norm ? String(row.domain_norm) : '',
    industry: row.industry ? String(row.industry) : '',
    lifecycle_stage: row.lifecycle_stage ? String(row.lifecycle_stage) : 'prospect',
    arr: centsToDollarInput(row.arr_cents, rowCurrency),
    first_name: row.first_name ? String(row.first_name) : '',
    last_name: row.last_name ? String(row.last_name) : '',
    title: row.title ? String(row.title) : '',
    primary_email_norm: row.primary_email_norm ? String(row.primary_email_norm) : '',
    consent_state: row.consent_state ? String(row.consent_state) : 'unknown',
    deal_title: row.title ? String(row.title) : '',
    stage_slug: row.stage_slug ? String(row.stage_slug) : '',
    status: row.status ? String(row.status) : 'open',
    amount: centsToDollarInput(row.amount_cents, rowCurrency),
    close_date: toDateInputValue(row.close_date),
    display_name: row.display_name ? String(row.display_name) : row.name ? String(row.name) : '',
    customValues,
  };
}

function recordLimit(viewMode: ViewMode, groupBy: string): number {
  return viewMode === 'calendar' || groupBy ? SUMMARY_LIMIT : TABLE_LIMIT;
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

function LatestActivity({slug, id, edit, health, children, compact, company, onCompany}: {
  company: Record<string, unknown> | null;
  compact?: boolean;
  onCompany: (record: Record<string, unknown>) => void;
  children: ReactNode;
  slug: string; id: string; edit?: () => void; health?: () => void;
}) {

  const [menuOpen, setMenuOpen] = useState(false);
  const [peers, setPeers] = useState<{href:string; label:string}[] | null>(null);
  const [entries, setEntries] = useState<{text:string; date:string}[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setFailed(false);
    const controller = new AbortController();
    fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}/context`,
      {signal: controller.signal, cache: 'no-store'})
      .then(async response => {
        const result = await response.json();
        if (!response.ok || !result.ok || !Array.isArray(result.activities)) throw new Error();
        if (slug === 'company' && result.record?.id !== id) throw new Error();
        if (compact && !controller.signal.aborted && result.record?.id === id && Array.isArray(result.links)) {
          setPeers(result.links.flatMap((link: Record<string, unknown>) => {
            const source = link.source_record_id === id && link.source_object_slug === slug;
            if (!source && (link.target_record_id !== id || link.target_object_slug !== slug)) return [];
            const type = source ? link.target_object_slug : link.source_object_slug;
            const peer = source ? link.target_record_id : link.source_record_id;
            if (typeof type !== 'string' || !type || typeof peer !== 'string' || !peer) return [];
            return [{href: '/records/' + encodeURIComponent(type) + '/' + encodeURIComponent(peer),
              label: formatHumanLabel(type) + ' · ' + peer}];
          }));
        }
        if (!controller.signal.aborted && slug === 'company') {
          onCompany(result.record);
        }
        if (!controller.signal.aborted) setEntries(result.activities.slice(0, 3).map(
          (item: Record<string, unknown>) => ({
            text: recordActivitySummary(item.summary) || formatHumanLabel(String(item.kind || 'Activity')),
            date: item.occurred_at ? formatWorkDate(item.occurred_at) : '',
          })));
      })
      .catch(() => {if (!controller.signal.aborted) setFailed(true);});
    return () => controller.abort();
  }, [slug, id, onCompany, attempt, compact]);
  return <section aria-label="Latest activity">
    <div className="crm-section-head">
      {compact && !entries?.length ? <span/> : <h3>Latest</h3>}
      {!compact && <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger asChild><Button variant="ghost" aria-label={`More ${slug} actions`}>…</Button></PopoverTrigger>
        <PopoverContent className="crm-view-options">
          {slug === 'company' && <Button variant="secondary" size="sm" onClick={() => { setMenuOpen(false); edit?.(); }}>Edit owner</Button>}
          {company && health && <>
            <Button variant="secondary" size="sm" onClick={health}>Relationship health</Button>
            <dl className="crm-plain-facts">
              <dt>Yearly revenue</dt><dd>{company.arr_cents == null || !company.currency ? 'Not known' : formatCurrencyCents(Number(company.arr_cents), String(company.currency))}</dd>
              <dt>Tracked since</dt><dd>{company.created_at ? formatShortDate(String(company.created_at)) : 'Not known'}</dd>
            </dl>
          </>}
          {children}
        </PopoverContent>
      </Popover>}
    </div>
    {compact && peers && <section className="crm-setting-stack">
      <h3>Related records</h3>
      {peers.length ? peers.map(({href,label},i) =>
        <Link key={href+i} href={href} style={{overflowWrap:'anywhere'}}>{label}</Link>) : <p>No linked records.</p>}
    </section>}
    {compact && children}
    {failed ? <Notice error title="Could not load recent activity." action={
      <Button variant="secondary" size="sm" onClick={() => setAttempt(n => n + 1)}>Try again</Button>
    }>
      {slug === 'company' && 'Edit needs the full company details. These could not be loaded.'}
    </Notice> : !entries ? 'Loading…' :
      entries.length ? entries.map(({text,date}, i) => <p key={i}>{text}{date && `, ${date}`}</p>) : compact ? null : 'No recent activity.'}
  </section>;
}

function retryTime(header?: string | null) {
  const value = header?.trim() || '60';
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value) * 1000)) return Date.now() + Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date : Date.now() + 60_000;
}

const deniedRecords = 'You don’t have access to these records.';
type DirectoryRetry = { initialFilterAst: FilterNode | null; initialSort: unknown; initialQuery: string };

type QueryChange =
  | { kind: 'search' | 'clear' | 'clearSearch' | 'more' | 'calendar' }
  | { kind: 'group'; field: string }
  | { kind: 'rules'; rules: FilterRuleSet }
  | { kind: 'view'; view: SavedViewRow };

type RemovedDraft = 'unsaved' | 'saving' | null;

const KERNEL_SORTABLE_FIELDS_BY_OBJECT: Readonly<Record<string, ReadonlySet<string>>> = {
  company: new Set([
    'id', 'name', 'domain_norm', 'industry', 'arr_cents', 'currency',
    'owner_id', 'lifecycle_stage', 'created_at', 'updated_at',
  ]),
  person: new Set([
    'id', 'first_name', 'last_name', 'primary_email_norm', 'title',
    'owner_id', 'relationship_score', 'last_contacted_at', 'created_at', 'updated_at',
  ]),
  deal: new Set([
    'id', 'title', 'pipeline_slug', 'stage_slug', 'status', 'amount_cents',
    'currency', 'probability_bps', 'close_date', 'owner_id', 'stage_entered_at',
    'created_at', 'updated_at',
  ]),
};

const CLIENT_ONLY_EXPORT_COLUMNS = new Set([
  'ai_score',
  'deal_health',
  'open_deal_cents',
  'purchases_12m_cents',
  'renewal_window',
  'company_name',
]);

export function parseExportFilename(contentDisposition: string | null, fallbackSlug: string): string {
  if (contentDisposition) {
    const quoted = contentDisposition.match(/filename="([^"]+)"/i);
    if (quoted?.[1]) return quoted[1].replace(/[/\\]/g, '');
    const bare = contentDisposition.match(/filename=([^;\s]+)/i);
    if (bare?.[1]) return bare[1].replace(/["'/\\]/g, '');
  }
  return `${fallbackSlug}-export.csv`;
}

export interface DirectoryExportRequestPayload {
  filter: FilterNode | null;
  sort: { field: string; dir: 'asc' | 'desc' } | null;
  columns: Array<{ key: string; label: string; money?: boolean }>;
  bom: true;
}

export function buildDirectoryExportRequest(opts: {
  objectSlug: string;
  filterAst: FilterNode | null;
  category?: string;
  owner?: string;
  sortField: string | null;
  sortDir: 'asc' | 'desc';
  lastSort?: unknown;
  visibleColumns: ReadonlyArray<{ key: string; label: string; money?: boolean }>;
  customFields?: ReadonlyArray<Record<string, unknown>>;
}): DirectoryExportRequestPayload {
  const filterParts: FilterNode[] = [];
  if (opts.filterAst) filterParts.push(opts.filterAst);
  if (opts.category) {
    if (opts.objectSlug === 'company') {
      filterParts.push({ op: 'eq', field: 'lifecycle_stage', value: opts.category });
    } else if (opts.objectSlug === 'deal') {
      filterParts.push({ op: 'eq', field: 'status', value: opts.category });
    }
  }
  if (opts.owner) {
    filterParts.push({ op: 'eq', field: 'owner_id', value: opts.owner });
  }
  const filter: FilterNode | null =
    filterParts.length === 0
      ? null
      : filterParts.length === 1
        ? filterParts[0]!
        : { op: 'and', children: filterParts };

  const resolveSortableField = (rawField: string | null | undefined): string | null => {
    if (!rawField) return null;
    const standardSet = KERNEL_SORTABLE_FIELDS_BY_OBJECT[opts.objectSlug];
    if (standardSet) {
      if (opts.objectSlug === 'person' && rawField === 'name') return 'first_name';
      return standardSet.has(rawField) ? rawField : null;
    }
    if (rawField === 'id' || rawField === 'display_name' || rawField === 'owner_id' || rawField === 'created_at' || rawField === 'updated_at') {
      return rawField;
    }
    if (rawField === 'name') return 'display_name';
    const customSlug = rawField.startsWith('custom:') ? rawField.slice(7) : rawField;
    const customField = (opts.customFields ?? []).find((f) => String(f.slug ?? '') === customSlug);
    return customField && customField.is_indexed ? customSlug : null;
  };

  let sort: { field: string; dir: 'asc' | 'desc' } | null = null;
  const activeSortField = resolveSortableField(opts.sortField);
  if (activeSortField) {
    sort = { field: activeSortField, dir: opts.sortDir };
  } else if (opts.lastSort && typeof opts.lastSort === 'object') {
    const ls = opts.lastSort as { field?: unknown; dir?: unknown };
    const fallbackSortField = resolveSortableField(typeof ls.field === 'string' ? ls.field : null);
    if (fallbackSortField) {
      sort = { field: fallbackSortField, dir: ls.dir === 'asc' ? 'asc' : 'desc' };
    }
  }

  const columns = opts.visibleColumns
    .filter((col) => {
      if (CLIENT_ONLY_EXPORT_COLUMNS.has(col.key)) return false;
      if (opts.objectSlug === 'company' && col.key === 'last_contacted_at') return false;
      return true;
    })
    .map((col) => ({
      key: col.key,
      label: col.label,
      ...(col.money ? { money: true } : {}),
    }));

  return {
    filter,
    sort,
    columns: columns.length > 0 ? columns : [{ key: 'name', label: 'Name' }],
    bom: true,
  };
}

type DirectoryProps = Omit<React.ComponentProps<typeof Directory>, 'onDenied' | 'onDraftRemoved'>;

export function classifyBulkBuyerRoomOutcome(input: {
  ok: boolean;
  portalUrl?: unknown;
  errorCode?: unknown;
  errorMessage?: unknown;
}): { url: string | null; reason?: string } {
  if (input.ok && typeof input.portalUrl === 'string' && URL.canParse(input.portalUrl)) {
    const parsed = new URL(input.portalUrl);
    if (parsed.protocol === 'https:') {
      return { url: parsed.href };
    }
  }
  const code = typeof input.errorCode === 'string' ? input.errorCode : '';
  if (code === 'QUOTE_REQUIRED_FOR_BUYER_ROOM') {
    return { url: null, reason: 'Needs a draft quote first (skipped — deal unchanged).' };
  }
  if (code === 'DEAL_ALREADY_CLOSED') {
    return { url: null, reason: 'Deal is already closed (skipped).' };
  }
  if (typeof input.errorMessage === 'string' && input.errorMessage.trim()) {
    return { url: null, reason: input.errorMessage.trim() };
  }
  return { url: null, reason: 'Could not create. Check the record before trying again.' };
}

export interface RecentMergeBannerState {
  mergeId: string;
  busy: boolean;
  error: string | null;
  conflict: boolean;
}

export function consumeAddColumnQueryAction(input: {
  activeSlug: string;
  activeListSlug: string | null;
  queryString: string;
  lastConsumedKey: string | null;
}): { shouldOpen: boolean; nextConsumedKey: string | null; replaceHref: string | null } {
  const sp = new URLSearchParams(input.queryString);
  if (sp.get('action') !== 'add_column') {
    return { shouldOpen: false, nextConsumedKey: null, replaceHref: null };
  }
  if (input.activeSlug !== 'lists' || !input.activeListSlug) {
    return { shouldOpen: false, nextConsumedKey: input.lastConsumedKey, replaceHref: null };
  }
  const key = `${input.activeListSlug}:add_column`;
  if (input.lastConsumedKey === key) {
    return { shouldOpen: false, nextConsumedKey: key, replaceHref: null };
  }
  sp.delete('action');
  const nextQuery = sp.toString();
  return {
    shouldOpen: true,
    nextConsumedKey: key,
    replaceHref: nextQuery ? `/directory/lists?${nextQuery}` : '/directory/lists',
  };
}

export function RecentMergeUndoBanner({
  banner,
  onUndo,
  onOpenHistory,
  onDismiss,
}: {
  banner: RecentMergeBannerState;
  onUndo: () => void;
  onOpenHistory: () => void;
  onDismiss: () => void;
}) {
  const hasError = Boolean(banner.error);
  return (
    <div
      className={hasError ? 'crm-gate-callout' : 'crm-subtle-banner'}
      role={hasError ? 'alert' : 'status'}
      style={{
        ...(hasError
          ? {}
          : {
              backgroundColor: 'var(--ds-success-soft)',
              color: 'var(--ds-success)',
            }),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.75rem',
        flexWrap: 'wrap',
        marginBottom: '0.75rem',
      }}
    >
      <span>
        {hasError ? banner.error : 'Merged — Undo available.'}
      </span>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
        <Button
          type="button"
          size="sm"
          variant={banner.conflict ? 'danger' : 'secondary'}
          disabled={banner.busy}
          onClick={onUndo}
        >
          {banner.busy
            ? 'Undoing…'
            : banner.conflict
              ? 'Force undo'
              : 'Undo merge'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onOpenHistory}>
          Merge history
        </Button>
        <Button type="button" size="sm" variant="ghost" aria-label="Dismiss merge undo banner" onClick={onDismiss}>
          <X size={13} />
        </Button>
      </div>
    </div>
  );
}

export function DirectoryView(props: DirectoryProps) {
  const object = props.objects.find(item => item.slug === props.activeSlug);
  const fields = Array.isArray(object?.fields) ? object.fields.map(field => field.slug).sort() : [];
  // A missing live policy pauses the current session. Only a known change replaces it.
  const access = props.policyKey === null && props.dataSource === 'live'
    ? null : JSON.stringify([props.policyKey, props.canCreate]);
  const [lastAccess, setLastAccess] = useState(access);
  if (access !== null && access !== lastAccess) setLastAccess(access);
  const [removed, setRemoved] = useState<RemovedDraft>(null);
  return <>
    {removed && <div className="crm-subtle-banner" role="status">
      This record is no longer available. {removed === 'saving'
        ? 'We couldn’t confirm whether your last save succeeded.'
        : 'Your unsaved changes were removed.'}
      <Button variant="ghost" size="sm" onClick={() => setRemoved(null)}>Dismiss</Button>
    </div>}
    <DirectorySession onDraftRemoved={setRemoved} key={JSON.stringify([
      props.activeSlug, object?.id, fields, props.initialQuery, props.dataSource, access ?? lastAccess,
      props.initialReadError === deniedRecords,
    ])} {...props} />
  </>;
}

function DirectorySession(props: DirectoryProps & {onDraftRemoved: (removed: RemovedDraft) => void}) {
  const [retry, setRetry] = useState<{ query: DirectoryRetry; attempt: number; snapshot: DirectoryProps["initialRows"] } | null>(null);
  // Remount on denial so pending edits, selections and late responses belong to the old list.
  const denied = retry?.snapshot === props.initialRows || props.initialReadError === deniedRecords;
  const safeRows = useMemo(() => denied ? [] : props.initialRows, [denied, props.initialRows]);
  return <ToastProvider key={props.activeSlug + ':' + (retry?.attempt ?? 0)}>
      <Directory {...props} {...retry?.query}
        onDenied={query => setRetry(previous => ({query, snapshot: props.initialRows, attempt: (previous?.attempt ?? 0) + 1}))}
        initialRows={safeRows}
        initialReadError={denied ? deniedRecords : props.initialReadError} />
  </ToastProvider>;
}

function Directory({
  onDenied,
  onDraftRemoved,
  activeSlug,
  objects,
  lists,
  initialViews = [],
  initialPipelines,
  initialRows,
  initialQuery,
  initialFilterAst,
  initialSort = null,
  initialHasMore = false,
  initialNextCursor = null,
  canCreate = true,
  policyKey,
  initialReadError = '',
  initialRetryAfter,
  dataSource,
  portalsBaseUrl = 'http://127.0.0.1:4321',
}: {
  activeSlug: string;
  objects: Array<Record<string, unknown>>;
  lists: Array<Record<string, unknown>>;
  initialViews?: Array<Record<string, unknown>>;
  initialPipelines?: Array<{ slug?: string; currency?: string; stages?: Array<{ slug: string; rotting_days?: number | null }> }>;
  initialRows: Array<Record<string, unknown>>;
  initialQuery: string;
  initialChips: FilterChip[];
  initialFilterAst: FilterNode | null;
  initialSort?: unknown;
  initialHasMore?: boolean;
  initialNextCursor?: unknown;
  canCreate?: boolean;
  policyKey?: string | null;
  initialReadError?: string;
  initialRetryAfter?: string | null;
  dataSource: 'live' | 'preview';
  portalsBaseUrl?: string;
  onDraftRemoved: (removed: RemovedDraft) => void;
  onDenied: (retry: DirectoryRetry) => void;
}) {
  const router = useRouter();
  const quickEditId = useId();
  const toast = useToast();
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

  const filterCurrency = useMemo(
    () => inferDirectoryFilterCurrency(initialRows, initialPipelines),
    [initialRows, initialPipelines],
  );
  const [queryText, setQueryText] = useState(initialQuery);
  const searchInput = useRef<HTMLInputElement>(null);
  const [ruleSet, setRuleSet] = useState<FilterRuleSet>(() => parseFilterAstToRules(initialFilterAst, filterFields, filterCurrency));
  const [searchBase, setSearchBase] = useState<{ rules: FilterRuleSet; sort: unknown; viewSlug: string | null } | null>(
    initialQuery ? { rules: { combinator: 'and', rules: [] }, sort: null, viewSlug: null } : null,
  );
  const filterAst = useMemo(() => buildFilterAstFromRules(ruleSet, filterFields, filterCurrency), [ruleSet, filterFields, filterCurrency]);
  const [expandedDay, setExpandedDay] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [groupBy, setGroupBy] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(initialHasMore);
  const [nextCursor, setNextCursor] = useState<unknown>(initialNextCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [listsState, setListsState] = useState(lists);
  useEffect(() => {
    setListsState(lists);
  }, [lists]);
  const [createListOpen, setCreateListOpen] = useState(false);
  const [listAttrEditorOpen, setListAttrEditorOpen] = useState(false);
  const [mergeHistoryOpen, setMergeHistoryOpen] = useState(false);
  const [recentMergeBanner, setRecentMergeBanner] = useState<RecentMergeBannerState | null>(null);
  const consumedAddColumnActionRef = useRef<string | null>(null);
  const [newListName, setNewListName] = useState('');
  const [newListTarget, setNewListTarget] = useState('company');
  const [creatingList, setCreatingList] = useState(false);
  const [createListError, setCreateListError] = useState('');
  const querySeq = useRef(0);
  const searchSeq = useRef<number | null>(null);
  const lastSort = useRef<unknown>(initialSort);
  type Rows = typeof initialRows;
  // Preview supplies the full dataset even for a filtered first render.
  const [sampleRows, setSampleRows] = useState<Rows | null>(
    initialReadError || initialRetryAfter || (initialFilterAst && dataSource !== 'preview') ? null : initialRows,
  );
  const [rows, setVisibleRows] = useState<Rows>(() =>
    dataSource === 'preview' && initialFilterAst
      ? initialRows.filter((row) => evaluateRecordAgainstAst(row, initialFilterAst))
      : initialRows,
  );
  // Apply local edits, creates and removals to both views of the loaded records.
  const setRows = (update: (previous: Rows) => Rows) => {
    setVisibleRows(update);
    setSampleRows(previous => previous && update(previous));
  };
  const [showAst, setShowAst] = useState(false);
  const [readError, setReadError] = useState(initialReadError);
  const accessDenied = readError === deniedRecords;
  const [listRefused, setListRefused] = useState(accessDenied);
  const paused = policyKey === null && dataSource === 'live';
  const allowNew = canCreate && !listRefused && !paused;
  // A bulk loop or deferred callback may outlive the render that started it.
  const writesEnabled = useRef(false);
  useLayoutEffect(() => {
    writesEnabled.current = !paused && !listRefused;
    return () => { writesEnabled.current = false; };
  }, [paused, listRefused]);
  const canWrite = useCallback(() => writesEnabled.current, []);
  const write = (url: string, init: RequestInit) => canWrite()
    ? fetch(url, init)
    : Promise.reject(new Error('Directory access unavailable'));
  const [throttled, setThrottled] = useState<'records' | 'search' | null>(initialRetryAfter ? 'records' : null);
  const [retryAt, setRetryAt] = useState(() => initialRetryAfter ? retryTime(initialRetryAfter) : 0);
  useEffect(() => {
    if (!retryAt) return;
    let timer: number;
    const check = () => {
      const remaining = retryAt - Date.now();
      if (remaining <= 0) setRetryAt(0);
      else timer = window.setTimeout(check, Math.min(remaining, 60_000));
    };
    check();
    return () => window.clearTimeout(timer);
  }, [retryAt]);
  const [pendingQuery, setPendingQuery] = useState<QueryChange | null>(null);
  const queryDialogKey = useConfirmationKey(pendingQuery !== null);
  const [changingQuery, setChangingQuery] = useState(false);
  const [loading, setLoading] = useState(false);
  const lastLimit = useRef(TABLE_LIMIT);
  const params = useSearchParams();
  const task = params.get('task');
  const previousTask = useRef(task);
  useEffect(() => {
    const previous = previousTask.current;
    previousTask.current = task;
    if (!previous || task) return;
    const id = previous === 'import' ? 'import-records' : 'record-views';
    const frame = requestAnimationFrame(() => document.getElementById(id)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [task]);
  const csvOpen = task === 'import' && activeSlug !== 'lists';
  const dupOpen = task === 'duplicates' && (activeSlug === 'company' || activeSlug === 'person');
  const newRecordButton = useRef<HTMLButtonElement>(null);
  const apolloButtonRef = useRef<HTMLButtonElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [apolloOpen, setApolloOpen] = useState(false);

  const [captureOpen, setCaptureOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<{ slug: string; id: string; label: string } | null>(null);
  const [intakeLink, setIntakeLink] = useState<{ url: string; copied: boolean } | null>(null);
  const [mintingIntake, setMintingIntake] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkOwner, setBulkOwner] = useState('');
  const [companyOwner, setCompanyOwner] = useState<string | null>('');
  const [ownerMenu, setOwnerMenu] = useState(false);
  const [customOwner, setCustomOwner] = useState(false);
  const [bulkStatusVal, setBulkStatusVal] = useState('');
  const [bulkListSlug, setBulkListSlug] = useState(params.get('addTo') ?? '');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [archiveReview, setArchiveReview] = useState<Array<{id: string; title: string}> | null>(null);
  const [ownerFailure, setOwnerFailure] = useState<{id:string; message:string} | null>(null);
  const [companyChange, setCompanyChange] = useState<'owner' | 'type' | 'enrich' | null>(null);
  const [patchResults, setPatchResults] = useState<Array<{title:string; result:string}>>([]);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [bulkReview, setBulkReview] = useState<{
    title: string;
    description: string;
    confirm: string;
    field?: 'consent_state' | 'status';
    sequence?: boolean;
    automaticTemplate?: boolean;
    enrollmentSelection?: string[];
    draftIndex?: number;
    list?: boolean;
    entries: Array<{id: string; title: string; company?: string; detail?: string}>;
    submit?: () => Promise<void>;
  } | null>(null);
  const [bulkRooms, setBulkRooms] = useState<Array<{id: string; title: string; url: string | null; reason?: string; expiry?: string | null}>>([]);
  const selectedListSlug = params.get('list') ?? '';

  const [cadenceName, setCadenceName] = useState('');
  const [cadenceRuns, setCadenceRuns] = useState<CadenceRun[]>([]);
  const [sequenceTemplates, setSequenceTemplates] = useState<SequenceTemplateOption[]>([]);
  const [sequenceSlug, setSequenceSlug] = useState('');
  const [mailboxes, setMailboxes] = useState<MailboxOption[]>([]);
  const [reviewSender, setReviewSender] = useState('');
  const [plan, setPlan] = useState<{key:string; review?:EnrollmentPreview; error?:string} | null>(null);
  const reviewEntries = bulkReview?.sequence ? bulkReview.entries : undefined;
  const planKey = JSON.stringify([sequenceSlug, reviewSender, reviewEntries]);
  const currentPlan = plan?.key === planKey ? plan : null;
  const enrollment = currentPlan?.review;
  // Only the exact preview checked by the user can start automatic email. Changing the
  // sequence or sender, refreshing eligibility, or opening a new panel replaces that preview.
  const automaticPreview = bulkReview?.sequence ? enrollment : bulkReview?.automaticTemplate ? bulkReview : null;
  const [confirmedPreview, setConfirmedPreview] = useState<typeof automaticPreview>(null);
  const automaticConfirmed = !!automaticPreview && automaticPreview === confirmedPreview;
  const needsConfirmation = (bulkReview?.sequence || bulkReview?.automaticTemplate) && !automaticConfirmed;
  useEffect(() => {
    if (!reviewEntries || !sequenceSlug || reviewSender === 'choose') return;
    const controller = new AbortController();
    setPlan(null);
    fetch('/api/crm/cadences/preview-batch', {
      method:'POST', signal:controller.signal, headers:{'content-type':'application/json'},
      body:JSON.stringify({sequence_slug:sequenceSlug, person_ids:reviewEntries.map(row => row.id),
        mailbox_ids:reviewSender ? [reviewSender] : undefined}),
    }).then(async response => {
      const data = await response.json();
      if (!response.ok || !data.ok || !Array.isArray(data.assigned) || !Array.isArray(data.skipped) ||
          !data.template_id || !data.template_revision || !data.template_name) {
        throw new Error(data.error?.message || 'Could not verify enrollment eligibility.');
      }
      const omitted = reviewEntries.filter(entry => entry.detail).map(entry => ({person_id:entry.id, reason:entry.detail!}));
      const review = {
        ...enrollmentReview(reviewEntries, data.assigned, [...data.skipped, ...omitted]),
        sequence_slug: sequenceSlug,
        template_id: data.template_id,
        template_revision: data.template_revision,
        template_name: data.template_name,
      };
      if (!controller.signal.aborted) setPlan({key:planKey,review});
    }).catch(error => {
      if (!controller.signal.aborted) setPlan({key:planKey,error:error.message});
    });
    return () => controller.abort();
  }, [planKey, reviewEntries, sequenceSlug, reviewSender]);
  const [mailboxId, setMailboxId] = useState('');
  const canEnroll = activeSlug === 'person' && selectedIds.length > 0;

  const [removeView, setRemoveView] = useState<SavedViewRow | null>(null);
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
  const [motionLaneFilter, setMotionLaneFilter] = useState<DirectoryMotionLaneFilter>(() => {
    const lane = params.get('lane');
    return lane === 'HIGH' || lane === 'MID' || lane === 'LOW' || lane === 'PROMOTED' ? lane : 'all';
  });
  const activeView = savedViews.find(view => view.slug === activeViewSlug);
  const [savingViewOpen, setSavingViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState('');
  const [savingViewBusy, setSavingViewBusy] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);

  useEffect(() => {
    if (activeSlug !== 'deal') return;
    if (Array.isArray(initialPipelines)) return;
    const controller = new AbortController();
    fetch('/api/crm/metadata', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((meta: { pipelines?: Array<{ slug?: string; stages?: Array<{ slug: string; rotting_days?: number | null }> }> } | null) => {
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

  const rawColumns = useMemo<ColumnDef[]>(() => {
    if (activeSlug === 'deal') {
      return [
        { key: 'title', label: 'Deal', locked: true },
        { key: 'stage_slug', label: 'Stage' },
        { key: 'deal_health', label: 'Health' },
        { key: 'close_date', label: 'Closes' },
        { key: 'owner_id', label: 'Owner' },
        { key: 'amount_cents', label: 'Amount', align: 'right' },
        { key: 'ai_score', label: 'Score' },
        { key: 'status', label: 'Status' },
        { key: 'weighted_cents', label: 'Weighted', align: 'right' },
      ];
    }
    if (activeSlug === 'company') {
      return [
        { key: 'name', label: 'Company', locked: true },
        { key: 'lifecycle_stage', label: 'Type' },
        { key: 'last_contacted_at', label: 'Last contact' },
        { key: 'owner_id', label: 'Owner' },
        { key: 'open_deal_cents', label: 'Open deals', align: 'right' },
        { key: 'purchases_12m_cents', label: 'Last 12 months', align: 'right' },
        { key: 'domain_norm', label: 'Domain' },
        { key: 'industry', label: 'Industry' },
        { key: 'renewal_window', label: 'Renewal date' },
        { key: 'ai_score', label: 'Score' },
        { key: 'arr_cents', label: 'Yearly revenue', align: 'right' },
        { key: 'implied_mrr_cents', label: 'Monthly estimate', align: 'right' },
      ];
    }
    if (activeSlug === 'person') {
      return [
        { key: 'name', label: 'Person', locked: true },
        { key: 'company_name', label: 'Company' },
        { key: 'primary_email_norm', label: 'Email' },
        { key: 'consent_state', label: 'May we email?' },
        { key: 'owner_id', label: 'Owner' },
        { key: 'last_contacted_at', label: 'Last contact', align: 'right' },
        { key: 'title', label: 'Job title' },
        { key: 'relationship_score', label: 'Score' },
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
      { key: 'owner_id', label: 'Owner' },
    ];
  }, [activeSlug, customFields]);

  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [hiddenCols, setHiddenCols] = useState<string[]>([]);
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const [pinnedCols] = useState<string[]>(['title', 'name']);
  const [draggingColKey, setDraggingColKey] = useState<string | null>(null);
  const [dropColKey, setDropColKey] = useState<string | null>(null);
  const [resizingCol, setResizingCol] = useState<string | null>(null);
  const [colsOpen, setColsOpen] = useState(false);
  const [sortField, setSortField] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [focusedRowIdx, setFocusedRowIdx] = useState<number>(-1);
  const [previewCompany, setPreviewCompany] = useState<Record<string, unknown> | null>(null);
  const [companyEdit, setCompanyEdit] = useState<Record<string, unknown> | null>(null);
  const [healthRecord, setHealthRecord] = useState<{id:string; title:string; owner:string} | null>(null);
  const [previewRecordId, setPreviewRecordId] = useState<string | null>(null);
  useEffect(() => { setPreviewCompany(null); }, [previewRecordId]);
  const [manualCustomOwner, setManualCustomOwner] = useState(false);
  const [openAfterEdit, setOpenAfterEdit] = useState(false);
  const [previewEditMode, setPreviewEditMode] = useState(false);
  const [editStart, setEditStart] = useState<QuickEditDraft | null>(null);
  const [previewDraft, setPreviewDraft] = useState<QuickEditDraft | null>(null);
  const [previewSaving, setPreviewSaving] = useState(false);
  const [previewEditError, setPreviewEditError] = useState<string | null>(null);
  const [editingCell, setEditingCellState] = useState<EditingCell | null>(null);
  // Handlers read this ref, so a blur that follows Enter or Escape finds the editor already closed.
  const editingRef = useRef<EditingCell | null>(null);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const layoutRef = useRef<{ order: string[]; widths: Record<string, number>; hidden: string[] }>({
    order: columnOrder,
    widths: colWidths,
    hidden: hiddenCols,
  });
  layoutRef.current = { order: columnOrder, widths: colWidths, hidden: hiddenCols };

  const setEditingCell = (cell: EditingCell | null) => {
    editingRef.current = cell;
    setEditingCellState(cell);
  };

  const allColumns = useMemo<ColumnDef[]>(
    () => applyColumnOrder(rawColumns, columnOrder),
    [rawColumns, columnOrder],
  );

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!activeSlug || activeSlug === 'lists') {
      layoutRef.current = { order: [], widths: {}, hidden: [] };
      setColumnOrder([]);
      setColWidths({});
      setHiddenCols([]);
      return;
    }
    const saved = readColumnLayout(activeSlug);
    const hidden = activeSlug === 'company'
      ? ['arr_cents', 'ai_score', 'domain_norm', 'industry', 'implied_mrr_cents', 'renewal_window']
      : activeSlug === 'person'
        ? ['relationship_score', 'title']
        : activeSlug === 'deal' ? ['ai_score', 'status', 'weighted_cents'] : [];
    const next = saved ?? { order: [], widths: {}, hidden };
    layoutRef.current = next;
    setColumnOrder(next.order);
    setColWidths(next.widths);
    setHiddenCols(next.hidden);
  }, [activeSlug]);

  const commitColumnLayout = useCallback(
    (next: { order?: string[]; widths?: Record<string, number>; hidden?: string[] }) => {
      const merged = {
        order: next.order ?? layoutRef.current.order,
        widths: next.widths ?? layoutRef.current.widths,
        hidden: next.hidden ?? layoutRef.current.hidden,
      };
      layoutRef.current = merged;
      if (next.order !== undefined) setColumnOrder(merged.order);
      if (next.widths !== undefined) setColWidths(merged.widths);
      if (next.hidden !== undefined) setHiddenCols(merged.hidden);
      if (activeSlug && activeSlug !== 'lists') {
        const isEmpty =
          merged.order.length === 0 &&
          Object.keys(merged.widths).length === 0 &&
          merged.hidden.length === 0;
        writeColumnLayout(activeSlug, isEmpty ? null : merged);
      }
    },
    [activeSlug],
  );

  const persistViewColumns = async (targetViewSlug?: string) => {
    const viewSlug = targetViewSlug ?? activeViewSlug;
    if (!viewSlug) return;
    const payload = buildViewColumnsPayload(rawColumns, layoutRef.current, pinnedCols);
    const res = await write(`/api/crm/views/${encodeURIComponent(viewSlug)}/columns`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => null);
    const reply = await saveReply(res);
    if (!reply?.columns_config) return setBulkNotice('Column changes were not saved to the shared view.');
    {
      setSavedViews((prev) =>
        prev.map((v) => (v.slug === viewSlug ? { ...v, columns_config_json: reply.columns_config as typeof payload } : v)),
      );
    }
  };

  const resetColumnLayout = () => {
    layoutRef.current = { order: [], widths: {}, hidden: [] };
    setColumnOrder([]);
    setColWidths({});
    setHiddenCols([]);
    setDraggingColKey(null);
    setDropColKey(null);
    if (activeSlug && activeSlug !== 'lists') {
      writeColumnLayout(activeSlug, null);
    }
    void persistViewColumns();
  };

  const moveColumn = (key: string, delta: number) => {
    const movableKeys = allColumns.filter((c) => !c.locked).map((c) => c.key);
    const idx = movableKeys.indexOf(key);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= movableKeys.length) return;
    const nextOrder = reorderKeys(movableKeys, key, movableKeys[targetIdx]!);
    commitColumnLayout({ order: nextOrder });
    void persistViewColumns();
  };

  const resetColumnWidth = (key: string) => {
    if (!(key in layoutRef.current.widths)) return;
    const nextWidths = { ...layoutRef.current.widths };
    delete nextWidths[key];
    commitColumnLayout({ widths: nextWidths });
    void persistViewColumns();
  };

  const startResizeColumn = (key: string, e: ReactPointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    resizeCleanupRef.current?.();
    const th = e.currentTarget.closest('th');
    const initialWidth = layoutRef.current.widths[key] ?? (th ? th.getBoundingClientRect().width : 160);
    const startX = e.clientX;
    let latestWidth = clampColumnWidth(initialWidth);
    setResizingCol(key);

    const onPointerMove = (ev: PointerEvent) => {
      latestWidth = clampColumnWidth(initialWidth + (ev.clientX - startX));
      const nextWidths = { ...layoutRef.current.widths, [key]: latestWidth };
      layoutRef.current = { ...layoutRef.current, widths: nextWidths };
      setColWidths(nextWidths);
    };

    const finish = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      resizeCleanupRef.current = null;
      setResizingCol(null);
      const nextWidths = { ...layoutRef.current.widths, [key]: latestWidth };
      commitColumnLayout({ widths: nextWidths });
      void persistViewColumns();
    };

    resizeCleanupRef.current = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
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
      const targetRowId = nextCell.parentElement?.dataset.recordId;
      if (targetRowId) {
        const nextRowIdx = sortedRows.findIndex((r) => String(r.id) === targetRowId);
        if (nextRowIdx >= 0) setFocusedRowIdx(nextRowIdx);
      }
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
    }
  };

  const visibleColumns = useMemo(
    () => allColumns.filter((c) => c.locked || !hiddenCols.includes(c.key)),
    [allColumns, hiddenCols],
  );

  const isColVisible = (key: string) => !hiddenCols.includes(key);

  const toggleColumn = (key: string) => {
    const cur = layoutRef.current.hidden;
    const nextHidden = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
    commitColumnLayout({ hidden: nextHidden });
    void persistViewColumns();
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

  const motionLaneCounts = useMemo(
    () => (activeSlug === 'person' || activeSlug === 'company' ? countMotionLaneBuckets(rows) : null),
    [activeSlug, rows],
  );

  const [category, setCategory] = useState(params.get('category') ?? (activeSlug === 'deal' && !initialFilterAst ? 'open' : ''));
  const [owner, setOwner] = useState(params.get('owner') ?? '');
  const categoryField = activeSlug === 'company' ? 'lifecycle_stage' : activeSlug === 'person' ? 'consent_state' : 'status';
  const categoryOrder = activeSlug === 'company' ? ['customer', 'prospect', 'churned']
    : activeSlug === 'person' ? ['granted', 'unknown', 'withdrawn'] : ['open', 'won', 'lost'];
  const categoryCounts = new Map<string, number>();
  for (const row of rows) {
    const value = row[categoryField];
    if (typeof value === 'string' && value) categoryCounts.set(value, (categoryCounts.get(value) ?? 0) + 1);
  }
  const categories = [...new Set([...categoryOrder, ...categoryCounts.keys()])]
    .filter(value => activeSlug === "person" || activeSlug === "deal" || categoryCounts.has(value) || value === category);
  const filterLabels: Record<string, string> = {
    customer: 'Customers', prospect: 'Prospects', churned: 'Former',
    granted: 'Allows email', unknown: 'Not asked', withdrawn: 'Opted out',
  };
  const { ownerNames, ownerOptions } = useMemo(() => {
    const ownerNames = new Map<string, string>();
    for (const row of rows) {
      const { label } = ownerDisplay(row);
      if (label !== 'Assigned owner' && label !== 'Unassigned') ownerNames.set(String(row.owner_id), label);
    }
    // A name must identify one owner before it can be selected for assignment.
    const counts = new Map<string, number>();
    for (const name of ownerNames.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
    const ownerOptions = [...ownerNames].filter(([, name]) => counts.get(name) === 1 && !ownerNames.has(name))
      .map(([value, label]) => ({ value, label }));
    return { ownerNames, ownerOptions };
  }, [rows]);
  const ownerIdFromEntry = (text: string) => ownerOptions.find(option => option.label === text)?.value ?? text;
  const mergeRecordFields = (row: Record<string, unknown>, changes: Record<string, unknown>) => {
    const next = { ...row, ...changes };
    if (next.owner_id !== row.owner_id && !('owner_name' in changes)) {
      next.owner_name = ownerNames.get(String(next.owner_id)) ?? null;
    }
    return next;
  };
  const sortedRows = useMemo(() => {
    const scoped = rows.filter(row => (!category || row[categoryField] === category) && (!owner || row.owner_id === owner));
    const laneScoped =
      activeSlug === 'person' || activeSlug === 'company'
        ? filterRecordsByMotionLane(scoped, motionLaneFilter)
        : scoped;
    if (!sortField) return laneScoped;
    const copy = [...laneScoped];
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
  }, [activeSlug, motionLaneFilter, rows, sortDir, sortField, category, categoryField, owner]);

  const effectiveFocusedIdx =
    focusedRowIdx >= 0 && sortedRows.length > 0 ? Math.min(focusedRowIdx, sortedRows.length - 1) : -1;
  const focusedRow = effectiveFocusedIdx >= 0 ? sortedRows[effectiveFocusedIdx]! : null;
  const focusedRecordId = focusedRow ? String(focusedRow.id) : null;

  const totals = useMemo(() => summariesByCurrency(activeSlug, sortedRows), [activeSlug, sortedRows]);
  const excludedDeals = sortedRows.length - totals.reduce((count, group) => count + group.count, 0);
  const selectedRows = sortedRows.filter(row => selectedIds.includes(String(row.id)));
  const previewSelectedRows = (limit = selectedRows.length) => selectedRows.slice(0, limit).map(row => ({
    id: String(row.id), title: recordDisplayTitle(activeSlug, row),
  }));
  const grid = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useEffect(() => {
    const element = grid.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setGridWidth(entry!.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [activeSlug, viewMode, sortedRows.length, readError]);

  const companyPanel = activeSlug === 'company' && !!(previewRecordId || companyEdit || healthRecord || createOpen);
  const fitted = !!gridWidth && (gridWidth < 760 || companyPanel || !!bulkReview || !!previewRecordId || createOpen || captureOpen);
  let available = gridWidth - 40 - (isCustom ? 112 : 0);
  const stacked = !isCustom && gridWidth > 0 && gridWidth < 540;
  const tableColumns = fitted && !stacked ? visibleColumns.filter(col => {
    if (companyPanel && ['last_contacted_at','open_deal_cents'].includes(col.key)) return false;
    available -= colWidths[col.key] ?? (col.locked ? 275 : col.key === 'primary_email_norm' ? 260 : 150);
    return col.locked || available >= 0;
  }) : visibleColumns;

  const previewIndex = useMemo(
    () => (previewRecordId ? sortedRows.findIndex((r) => String(r.id) === previewRecordId) : -1),
    [previewRecordId, sortedRows],
  );
  // Local filters can hide an edit. Only the current query can supply its record.
  const previewRow = previewIndex >= 0 ? sortedRows[previewIndex]! :
    previewEditMode ? rows.find(row => String(row.id) === previewRecordId) ?? null : null;
  const previewGrade = useMemo(
    () => (previewRow ? deriveAccountGrade(previewRow, activeSlug) : null),
    [previewRow, activeSlug],
  );

  // Keep an explicit opt-out even if a refresh briefly agrees with it.
  const [pendingOptOut, setPendingOptOut] = useState(false);
  const consentConflict = activeSlug === 'person' && previewDraft?.consent_state === '';
  useLayoutEffect(() => {
    if (!previewRow || !editStart || !previewDraft || (activeSlug !== 'person' && activeSlug !== 'deal')) return;
    const current = buildQuickEditDraft(previewRow, customFields);
    const next = { ...previewDraft };
    let changed = false;
    for (const field of activeSlug === 'person' ? personEditFields : dealEditFields) {
      if (current[field] === editStart[field]) continue;
      changed = true;
      if (field === 'consent_state' && pendingOptOut) continue;
      if (previewDraft[field] === editStart[field]) next[field] = current[field];
      else if (field === 'consent_state' && previewDraft[field] !== current[field]) next[field] = '';
    }
    if (changed) {
      setEditStart(current);
      setPreviewDraft(next);
    }
  }, [activeSlug, previewRow, customFields, editStart, previewDraft, pendingOptOut]);

  const draftChanged = previewEditMode && (pendingOptOut ||
    (!!previewDraft && JSON.stringify(previewDraft) !== JSON.stringify(editStart)));
  useDraftNavigation(draftChanged, previewSaving);
  // A scope change or denial replaces the directory. Only a notice survives it.
  const draftState: RemovedDraft = previewSaving ? 'saving' : draftChanged ? 'unsaved' : null;
  const lastDraft = useRef(draftState);
  useLayoutEffect(() => { lastDraft.current = draftState; }, [draftState]);
  useLayoutEffect(() => () => {
    ++querySeq.current;
    if (lastDraft.current) onDraftRemoved(lastDraft.current);
  }, [onDraftRemoved]);
  const editVersion = useRef(0);
  useLayoutEffect(() => () => { ++editVersion.current; }, [previewRecordId, previewEditMode]);
  const mayDiscard = () => !previewSaving && (!draftChanged || window.confirm('Discard your unsaved changes?'));
  const exitPreviewEdit = () => {
    setPendingQuery(null);
    setPreviewSaving(false);
    setPreviewEditMode(false);
    setPendingOptOut(false);
    setPreviewEditError(null);
    setPreviewDraft(null);
    setEditStart(null);
  };

  useLayoutEffect(() => {
    if (!previewRecordId || previewRow) return;
    if (draftState) onDraftRemoved(draftState);
    if (previewEditMode && dataSource === 'live') setSampleRows(previous => previous?.filter(row => String(row.id) !== previewRecordId) ?? null);
    setPreviewRecordId(null);
    exitPreviewEdit();
  }, [previewRecordId, previewRow, previewEditMode, draftState, dataSource, onDraftRemoved]);

  const openPreviewEdit = (row: Record<string, unknown>) => {
    if (changingQuery) return;
    onDraftRemoved(null);
    setOpenAfterEdit(false);
    setManualCustomOwner(false);
    const draft = buildQuickEditDraft(row, customFields);
    setPendingOptOut(false);
    setEditStart(draft);
    setPreviewDraft(draft);
    setPreviewEditError(null);
    setPreviewEditMode(true);
  };

  const closePreview = () => {
    if (!mayDiscard()) return;
    setPreviewRecordId(null);
    exitPreviewEdit();
  };

  const handlePreviewEditSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (paused || loading || consentConflict || previewSaving || !previewRow || !previewDraft || !editStart) return;
    setPreviewEditError(null);
    const pId = String(previewRow.id);
    let patch: Record<string, unknown> = {};

    if (activeSlug === 'company') {
      if (previewDraft.owner_id.trim() !== editStart.owner_id.trim()) {
        patch.owner_id = previewDraft.owner_id.trim() || null;
      }
    } else if (activeSlug === 'person') {
      if (
        !previewDraft.first_name.trim() &&
        !previewDraft.last_name.trim() &&
        !previewDraft.primary_email_norm.trim()
      ) {
        setPreviewEditError('Provide a first name, last name, or work email.');
        return;
      }
      for (const field of personEditFields) {
        const value = previewDraft[field].trim();
        if (value !== editStart[field].trim()) patch[field] = value || (field === 'consent_state' ? 'unknown' : null);
      }
    } else if (activeSlug === 'deal') {
      if (!previewDraft.deal_title.trim()) {
        setPreviewEditError('Deal title is required.');
        return;
      }
      const previewCurrency = rowCurrencyOf(previewRow);
      for (const field of dealEditFields) {
        const value = previewDraft[field].trim();
        if (value === editStart[field].trim()) continue;
        if (field === 'amount') {
          const parsed = parseMoneyToCents(value || '0', previewCurrency);
          if (!parsed.ok) {
            setPreviewEditError(parsed.error);
            return;
          }
          if (parsed.cents !== Number(previewRow.amount_cents ?? 0)) patch.amount_cents = parsed.cents;
        } else if (field === 'deal_title') patch.title = value;
        else if (field !== 'stage_slug' || value) patch[field] = value || null;
      }
    } else {
      if (!previewDraft.display_name.trim()) {
        setPreviewEditError('Name is required.');
        return;
      }
      const previewCurrency = rowCurrencyOf(previewRow);
      const nextVals: Record<string, unknown> = {};
      for (const f of customFields) {
        const fSlug = String(f.slug);
        const fType = String(f.field_type ?? 'text');
        const rawVal = (previewDraft.customValues[fSlug] ?? '').trim();
        if (!rawVal) {
          nextVals[fSlug] = null;
        } else if (fType === 'money') {
          const parsed = parseMoneyToCents(rawVal, previewCurrency);
          if (!parsed.ok) {
            setPreviewEditError(`${String(f.label ?? fSlug)}: ${parsed.error}`);
            return;
          }
          nextVals[fSlug] = parsed.cents;
        } else if (fType === 'number') {
          const num = Number(rawVal);
          if (!Number.isFinite(num)) {
            setPreviewEditError(`${String(f.label ?? fSlug)} must be a valid number.`);
            return;
          }
          nextVals[fSlug] = num;
        } else if (fType === 'boolean') {
          nextVals[fSlug] = rawVal === 'true';
        } else {
          nextVals[fSlug] = rawVal;
        }
      }
      patch = {
        display_name: previewDraft.display_name.trim(),
        ...(previewDraft.owner_id.trim() !== editStart.owner_id.trim() && { owner_id: previewDraft.owner_id.trim() || null }),
        values_json: nextVals,
      };
    }

    if (!Object.keys(patch).length) {
      exitPreviewEdit();
      return;
    }
    const version = editVersion.current;
    setPreviewSaving(true);
    try {
      const res = await write(
        `/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(pId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        record?: Record<string, unknown>;
        error?: {
          message?: string;
          details?: { violations?: Array<{ message?: string }> };
        };
      } | null;
      if (version !== editVersion.current) return;
      if (!res.ok || !json?.ok || !json.record) {
        const violationMsg = json?.error?.details?.violations
          ?.map((v) => v.message)
          .filter(Boolean)
          .join('; ');
        setPreviewEditError(
          json?.error?.message || violationMsg || `Could not save changes (${res.status}).`,
        );
        return;
      }
      if (json.record.id != null && String(json.record.id) !== pId) {
        setPreviewEditError('The saved record could not be verified. Check the record before trying again.');
        return;
      }
      const updatedRecord = mergeRecordFields(previewRow, json.record);
      setRows((prev) => prev.map((r) => (String(r.id) === pId ? updatedRecord : r)));
      exitPreviewEdit();
      setBulkNotice(`Updated ${recordDisplayTitle(activeSlug, updatedRecord)}.`);
      if (isCustom && openAfterEdit && String(json.record.id) === pId) {
        router.push('/records/' + encodeURIComponent(activeSlug) + '/' + encodeURIComponent(pId));
      }
    } catch {
      if (version === editVersion.current) setPreviewEditError('Network error saving changes.');
    } finally {
      if (version === editVersion.current) setPreviewSaving(false);
    }
  };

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
    () => listsState.filter((l) => String(l.target_object_slug ?? '') === activeSlug),
    [listsState, activeSlug],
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
    const order = activeGroupField.key === 'lifecycle_stage' ? ['customer', 'prospect', 'churned'] : activeGroupField.options ?? [];
    const rank = (value: string) => {
      if (!value) return order.length + 1;
      const known = order.indexOf(value);
      return known === -1 ? order.length : known;
    };
    return [...byValue]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([value, groupRows]) => ({
        value,
        label: activeGroupField.key === 'owner_id'
          ? ownerDisplay(groupRows[0] ?? {}).label
          : !value
            ? `No ${activeGroupField.label.toLowerCase()}`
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

  const refuseQuery = (filter: FilterNode | null, sort: unknown) => {
    setListRefused(true);
    setVisibleRows([]);
    setSampleRows(null);
    setReadError(deniedRecords);
    onDenied({ initialFilterAst: filter, initialSort: sort, initialQuery: queryText });
  };

  const finishQuery = () => {
    setLoading(false);
    setChangingQuery(false);
  };

  const runQuery = async (
    nextFilter: FilterNode | null,
    { sort = null, limit = recordLimit(viewMode, groupBy), keepSelection = false }: { sort?: unknown; limit?: number; keepSelection?: boolean } = {},
    seq = ++querySeq.current,
  ) => {
    if (!listRefused) setReadError('');
    lastSort.current = sort;
    lastLimit.current = limit;
    if (retryAt) {
      finishQuery();
      setThrottled('records');
      return;
    }
    setThrottled(null);
    setLoading(true);
    if (!keepSelection) {
      setSelectedIds([]);
      setArchiveReview(null);
    }
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: nextFilter, sort, limit }),
      });
      if (seq !== querySeq.current) return;
      if (res.status === 401 || res.status === 403) return refuseQuery(nextFilter, sort);
      if (res.status === 404 || res.status === 410) {
        setVisibleRows([]);
        setSampleRows(null);
        setNextCursor(null);
        setTruncated(false);
        setReadError('Could not load these records.');
        return;
      }
      const json = (await res.json()) as {
        ok?: boolean;
        previewMode?: boolean;
        rows?: Array<Record<string, unknown>>;
        nextCursor?: unknown;
        error?: { code?: string; message?: string };
      };
      if (seq !== querySeq.current) return;
      if (res.status === 429 || json.error?.code === 'RATE_LIMIT_EXCEEDED') {
        setThrottled('records');
        setRetryAt(retryTime(res.headers.get('Retry-After')));
        return;
      }
      if (!res.ok || !json.ok || !Array.isArray(json.rows)) {
        setReadError('Could not load these records.');
        return;
      }
      setListRefused(false);
      setReadError('');
      // The preview route ignores `in` and strict date ranges, so apply kernel semantics to its full demo set here.
      const preview = json.previewMode && dataSource === 'preview' ? sampleRows : null;
      if (!nextFilter) setSampleRows(preview ?? json.rows);
      setVisibleRows(preview && nextFilter
        ? preview.filter(row => evaluateRecordAgainstAst(row, nextFilter))
        : preview ?? json.rows);
      setNextCursor(json.nextCursor ?? null);
      setTruncated(Boolean(json.nextCursor));
    } catch {
      if (seq === querySeq.current) setReadError('Could not load these records.');
    } finally {
      if (seq === querySeq.current) finishQuery();
    }
  };

  const loadMoreRows = async () => {
    if (loadingMore || loading || nextCursor == null || retryAt) return;
    const seq = querySeq.current;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filter: filterAst,
          sort: lastSort.current,
          cursor: nextCursor,
          limit: TABLE_LIMIT,
        }),
      });
      if (seq !== querySeq.current) return;
      if (res.status === 401 || res.status === 403) return refuseQuery(filterAst, lastSort.current);
      if (res.status === 404 || res.status === 410) {
        setNextCursor(null);
        setTruncated(false);
        setBulkNotice('Could not load more records.');
        return;
      }
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        rows?: Array<Record<string, unknown>>;
        nextCursor?: unknown;
        error?: { code?: string; message?: string };
      } | null;
      if (seq !== querySeq.current) return;
      if (res.status === 429 || json?.error?.code === 'RATE_LIMIT_EXCEEDED') {
        setThrottled('records');
        setRetryAt(retryTime(res.headers.get('Retry-After')));
        return;
      }
      if (!res.ok || !json?.ok || !Array.isArray(json.rows)) {
        setBulkNotice(json?.error?.message ?? 'Could not load more records.');
        return;
      }
      const incoming = json.rows;
      const appendUnique = (prev: Rows) => {
        const seen = new Set(prev.map((row) => String(row.id)));
        const additions = incoming.filter((row) => !seen.has(String(row.id)));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      };
      setVisibleRows(appendUnique);
      if (!filterAst) {
        setSampleRows((prev) => (prev ? appendUnique(prev) : prev));
      }
      setNextCursor(json.nextCursor ?? null);
      setTruncated(Boolean(json.nextCursor));
    } catch {
      if (seq === querySeq.current) setBulkNotice('Could not load more records.');
    } finally {
      if (seq === querySeq.current) setLoadingMore(false);
    }
  };

  // A server snapshot refreshes the current query without replacing the editor or its session.
  const previousRows = useRef(initialRows);
  useLayoutEffect(() => {
    if (previousRows.current === initialRows || activeSlug === 'lists') return;
    previousRows.current = initialRows;
    // The text parser and its record query share one sequence number.
    if (searchSeq.current === querySeq.current) {
      if (dataSource === 'live' && !initialFilterAst && !initialReadError && !initialRetryAfter) setSampleRows(initialRows);
      return;
    }
    if (initialRetryAfter || initialReadError) {
      ++querySeq.current;
      finishQuery();
      if (initialRetryAfter) {
        setThrottled('records');
        setRetryAt(retryTime(initialRetryAfter));
      } else if (!listRefused) setReadError(initialReadError);
      return;
    }
    if (dataSource === 'live' && !initialFilterAst) setSampleRows(initialRows);
    void runQuery(filterAst, { sort: lastSort.current, limit: lastLimit.current, keepSelection: true });
  }, [initialRows]);

  useEffect(() => {
    setActionsOpen(false);
    setPreviewRecordId(null);
    setPreviewEditMode(false);
    setPreviewDraft(null);
    setEditStart(null);
    setPreviewEditError(null);
    setFocusedRowIdx(-1);
    setDraggingColKey(null);
    setDropColKey(null);
    setResizingCol(null);
  }, [activeSlug]);

  const kbdHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {});
  kbdHandlerRef.current = (event: KeyboardEvent) => {
    if (listRefused || healthRecord || companyEdit || activeSlug === 'lists' || document.querySelector('.crm-record-form')) return;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (hasOpenModalDialog() || csvOpen || dupOpen || createOpen || apolloOpen || editingCell || actionsOpen) return;

    if (event.key === 'Escape') {
      if (previewEditMode) {
        event.preventDefault();
        if (mayDiscard()) exitPreviewEdit();
        return;
      }
      if (previewRecordId) {
        event.preventDefault();
        closePreview();
        return;
      }
      if (!isTypingTarget(event.target) && effectiveFocusedIdx >= 0) {
        setFocusedRowIdx(-1);
      }
      return;
    }

    if (isTypingTarget(event.target)) return;
    if (document.querySelector('.crm-chord-toast')) return;

    const key = event.key.toLowerCase();
    const interactiveTarget = shouldIgnoreDirectoryShortcutTarget(event.target);

    if (event.key === '/' && !event.shiftKey) {
      if (previewEditMode || interactiveTarget) return;
      event.preventDefault();
      searchInput.current?.focus();
      return;
    }

    if (key === 'c') {
      if (previewEditMode || interactiveTarget || !allowNew) return;
      event.preventDefault();
      closePreview();
      setCreateOpen(true);
      return;
    }

    if (viewMode !== 'table' || sortedRows.length === 0) return;

    if (key === 'x') {
      if (previewEditMode || interactiveTarget || !focusedRow) return;
      event.preventDefault();
      toggleSelectRow(String(focusedRow.id));
      return;
    }

    if (key === 'j' || key === 'k' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!mayDiscard()) return;
      event.preventDefault();
      const stepDown = key === 'j' || event.key === 'ArrowDown';
      const nextIdx =
        stepDown
          ? effectiveFocusedIdx < 0
            ? 0
            : Math.min(sortedRows.length - 1, effectiveFocusedIdx + 1)
          : effectiveFocusedIdx <= 0
            ? 0
            : effectiveFocusedIdx - 1;
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement.tagName !== 'TABLE'
      ) {
        document.activeElement.blur();
      }
      setFocusedRowIdx(nextIdx);
      const nextRow = sortedRows[nextIdx];
      if (nextRow) {
        const nextId = String(nextRow.id);
        if (previewRecordId !== null) {
          setPreviewRecordId(nextId);
          exitPreviewEdit();
        }
        window.requestAnimationFrame(() => {
          const escaped =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(nextId) : nextId;
          document
            .querySelector<HTMLTableRowElement>(`tr[data-record-id="${escaped}"]`)
            ?.scrollIntoView({ block: 'nearest' });
        });
      }
      return;
    }

    if (key === 'o') {
      if (previewEditMode || !focusedRow) return;
      event.preventDefault();
      router.push(
        `/records/${encodeURIComponent(activeSlug)}/${encodeURIComponent(String(focusedRow.id))}`,
      );
      return;
    }

    if (event.key === 'Enter') {
      if (previewEditMode || !focusedRow || interactiveTarget) return;
      event.preventDefault();
      if (!paused && !changingQuery) {
        setPreviewRecordId(String(focusedRow.id));
        openPreviewEdit(focusedRow);
      } else {
        router.push(
          `/records/${encodeURIComponent(activeSlug)}/${encodeURIComponent(String(focusedRow.id))}`,
        );
      }
      return;
    }

    if (key === 'p') {
      event.preventDefault();
      const targetIdx = effectiveFocusedIdx >= 0 ? effectiveFocusedIdx : 0;
      const targetRow = sortedRows[targetIdx];
      if (!targetRow) return;
      const targetId = String(targetRow.id);
      if (previewRecordId === targetId) {
        closePreview();
      } else if (mayDiscard()) {
        setFocusedRowIdx(targetIdx);
        setPreviewRecordId(targetId);
        exitPreviewEdit();
      }
      return;
    }

    if (key === 'e' && !changingQuery) {
      event.preventDefault();
      if (previewRow) {
        if (previewEditMode) {
          if (mayDiscard()) exitPreviewEdit();
        } else {
          openPreviewEdit(previewRow);
        }
        return;
      }
      const targetIdx = effectiveFocusedIdx >= 0 ? effectiveFocusedIdx : 0;
      const targetRow = sortedRows[targetIdx];
      if (!targetRow) return;
      setFocusedRowIdx(targetIdx);
      setPreviewRecordId(String(targetRow.id));
      openPreviewEdit(targetRow);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => kbdHandlerRef.current(event);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Only user changes replace the query. Refreshes keep the current editor.
  const changeQuery = (change: QueryChange, discard = false) => {
    if (retryAt || previewSaving) return;
    if (draftChanged && !discard) {
      setPendingQuery(change);
      return;
    }
    if (previewEditMode) {
      setPreviewRecordId(null);
      exitPreviewEdit();
    }
    setChangingQuery(true);
    setRulesOpen(false);
    setActionsOpen(false);
    switch (change.kind) {
      case 'search': return void handleNlSubmit();
      case 'rules': return void applyRuleSet(change.rules);
      case 'view': return void applySavedView(change.view);
      case 'clearSearch': return void clearSearch();
      case 'clear': return void clearAllFilters();
      case 'more': return void runQuery(filterAst, {
        sort:lastSort.current, limit:Math.min(lastLimit.current + TABLE_LIMIT, SUMMARY_LIMIT), keepSelection:true,
      });
      case 'calendar':
        showCalendar();
        break;
      case 'group':
        groupRowsBy(change.field);
        break;
    }
    void runQuery(filterAst, {sort:lastSort.current, limit:SUMMARY_LIMIT});
  };

  const applyRuleSet = async (next: FilterRuleSet) => {
    setActiveViewSlug(null);
    setSearchBase(null);
    setQueryText('');
    setRuleSet(next);
    if (next.rules.length === 0) {
      setShowAst(false);
    }
    await runQuery(buildFilterAstFromRules(next, filterFields, filterCurrency));
  };

  const needsSummary = truncated && rows.length < SUMMARY_LIMIT;
  const showCalendar = () => {
    setExpandedDay(null);
    setViewMode('calendar');
    setSelectedIds([]);
    setArchiveReview(null);
  };

  const changeViewMode = (next: ViewMode) => {
    if (next === 'calendar') return needsSummary ? changeQuery({kind:'calendar'}) : showCalendar();
    setExpandedDay(null);
    setViewMode(next);
  };

  const groupRowsBy = (next: string) => {
    setGroupBy(next);
    setCollapsedGroups([]);
  };
  const changeGroupBy = (field: string) => {
    if (field && needsSummary) changeQuery({kind:'group', field});
    else groupRowsBy(field);
  };

  const toggleGroup = (value: string) => {
    setCollapsedGroups((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));
  };

  const handleNlSubmit = async () => {
    const seq = ++querySeq.current;
    searchSeq.current = seq;
    setThrottled(null);
    setActiveViewSlug(null);
    setLoading(true);
    try {
      const res = await fetch('/api/crm/nl-filter', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object_slug: activeSlug, query: queryText }),
      });
      if (seq !== querySeq.current) return;
      if (res.status === 401 || res.status === 403) return refuseQuery(filterAst, lastSort.current);
      if (res.status === 429) {
        setThrottled('search');
        setRetryAt(retryTime(res.headers.get('Retry-After')));
        return;
      }
      const json = (await res.json()) as { ok?: boolean; filter?: FilterNode | null; sort?: unknown };
      if (seq !== querySeq.current) return;
      if (res.ok && json.ok) {
        const next = parseFilterAstToRules(json.filter, filterFields, filterCurrency);
        if (activeSlug === 'deal' && next.rules.some(rule => rule.kind === 'condition' && rule.field === 'status')) setCategory('');
        setSearchBase(searchBase ?? { rules: ruleSet, sort: lastSort.current, viewSlug: activeViewSlug });
        setRuleSet(next);
        await runQuery(buildFilterAstFromRules(next, filterFields, filterCurrency), { sort: json.sort }, seq);
      } else {
        setReadError('Could not apply this filter.');
      }
    } catch {
      if (seq === querySeq.current) setReadError('Could not apply this filter.');
    } finally {
      if (seq === querySeq.current) finishQuery();
      if (searchSeq.current === seq) searchSeq.current = null;
    }
  };

  const clearAllFilters = async () => {
    setActiveViewSlug(null);
    setCategory('');
    setOwner('');
    setMotionLaneFilter('all');
    setRuleSet({ combinator: 'and', rules: [] });
    setSearchBase(null);
    setQueryText('');
    setShowAst(false);
    await runQuery(null);
  };

  const clearSearch = async () => {
    if (!searchBase) return finishQuery();
    setQueryText('');
    setActiveViewSlug(searchBase.viewSlug);
    setRuleSet(searchBase.rules);
    setSearchBase(null);
    if (searchBase.rules.rules.length === 0) setShowAst(false);
    await runQuery(buildFilterAstFromRules(searchBase.rules, filterFields, filterCurrency), { sort: searchBase.sort });
    searchInput.current?.focus();
  };

  const applySavedView = async (view: SavedViewRow) => {
    setActiveViewSlug(view.slug);
    if (activeSlug === 'deal') setCategory('');
    setSearchBase(null);
    const nextRules = parseFilterAstToRules(view.filter_ast_json, filterFields, filterCurrency);
    setRuleSet(nextRules);
    if (nextRules.rules.length === 0) setShowAst(false);
    setQueryText(view.sort_json?.query ?? '');

    const savedColumns = view.sort_json?.columns ?? [];
    const columnKeys = savedColumns.filter((c) => !c.startsWith(GROUP_TOKEN));
    const savedColumnLayout = extractSavedViewColumnLayout(view.columns_config_json, rawColumns);
    if (savedColumnLayout) {
      commitColumnLayout(savedColumnLayout);
    } else if (columnKeys.length > 0) {
      const visibleSet = new Set(columnKeys);
      const lockedSet = new Set(rawColumns.filter((c) => c.locked).map((c) => c.key));
      const nextOrder = columnKeys.filter((k) => !lockedSet.has(k));
      const nextHidden = rawColumns.filter((c) => !c.locked && !visibleSet.has(c.key)).map((c) => c.key);
      commitColumnLayout({ order: nextOrder, widths: {}, hidden: nextHidden });
    } else {
      commitColumnLayout({ order: [], widths: {}, hidden: [] });
    }

    const savedGroup = savedColumns.find((c) => c.startsWith(GROUP_TOKEN))?.slice(GROUP_TOKEN.length);
    const nextGroupBy = groupFields.find((f) => f.key === savedGroup)?.key ?? '';
    const nextViewMode = view.view_type === 'calendar' ? 'calendar' : 'table';
    setGroupBy(nextGroupBy);
    setCollapsedGroups([]);
    setExpandedDay(null);
    setViewMode(nextViewMode);

    if (view.sort_json?.field) {
      setSortField(view.sort_json.field);
      setSortDir(view.sort_json.direction === 'desc' ? 'desc' : 'asc');
    } else {
      setSortField(null);
    }
    await runQuery(buildFilterAstFromRules(nextRules, filterFields, filterCurrency), {
      limit: recordLimit(nextViewMode, nextGroupBy),
    });
  };

  const handleSaveCurrentView = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(newViewName, { prefix: 'v', maxLength: 62 });
    if (!newViewName.trim() || slug.length < 2) return;
    setSavingViewBusy(true);
    setBulkNotice(null);
    try {
      const columnsConfigPayload = buildViewColumnsPayload(rawColumns, layoutRef.current, pinnedCols);
      const res = await write('/api/crm/views', {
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
          columns_config: columnsConfigPayload,
          visibility: 'private',
        }),
      });
      const json = (await res.json()) as { ok?: boolean; view?: SavedViewRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.view) {
        setBulkNotice(json.error?.message ?? `Could not save view (${res.status}).`);
        return;
      }
      if (json.view.visibility !== 'private') {
        setBulkNotice('Private visibility could not be confirmed. Check this view before sharing.');
        return;
      }
      const savedViewWithCols: SavedViewRow = {
        ...json.view,
        columns_config_json: json.view.columns_config_json ?? columnsConfigPayload,
      };
      setSavedViews((prev) => [savedViewWithCols, ...prev.filter((v) => v.slug !== savedViewWithCols.slug)]);
      setActiveViewSlug(savedViewWithCols.slug);
      setNewViewName('');
      setSavingViewOpen(false);
      setBulkNotice(dataSource === 'preview' ? 'Sample view created on this page.' : `Saved view "${savedViewWithCols.name}".`);
    } catch {
      setBulkNotice('Could not save this view.');
    } finally {
      setSavingViewBusy(false);
    }
  };

  const viewWithoutEditor = useRef<string | null>(null);
  useLayoutEffect(() => {
    viewWithoutEditor.current = previewEditMode ? null : activeViewSlug;
  }, [activeViewSlug, previewEditMode]);
  const handleDeleteView = async (slug: string) => {
    if (activeViewSlug === slug && (retryAt || previewSaving || !mayDiscard())) return;
    if (activeViewSlug === slug && previewEditMode) exitPreviewEdit();
    const seq = querySeq.current;
    setRemoveView(null);
    setActionsOpen(false);
    const res = await write(`/api/crm/views/${encodeURIComponent(slug)}`, { method: 'DELETE' }).catch(() => null);
    if (!(await saveReply(res))) return setBulkNotice('Could not delete the view.');
    {
      setSavedViews((prev) => prev.filter((v) => v.slug !== slug));
      if (activeViewSlug === slug && viewWithoutEditor.current === slug && seq === querySeq.current) {
        setGroupBy('');
        setExpandedDay(null);
        setViewMode('table');
        setSortField(null);
        changeQuery({kind:'clear'}, true);
      }
    }
  };

  const triggerCsvDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleExportRowsCsv = (targetRows: readonly Record<string, unknown>[], mode: 'loaded' | 'selected') => {
    if (targetRows.length === 0) return;
    setExportError(null);
    const exportRows = visibleColumns.some((c) => c.key === 'ai_score')
      ? targetRows.map((row) => ({
          ...row,
          ai_score: deriveAccountGrade(row, activeSlug).pillLabel,
        }))
      : targetRows;
    const csvContent = buildFilteredDirectoryCsv(activeSlug, exportRows, visibleColumns, { bom: true });
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    triggerCsvDownload(blob, `archway-crm-${activeSlug}-${mode}-${new Date().toISOString().slice(0, 10)}.csv`);
    const scopeWord = mode === 'selected' ? 'selected' : 'loaded';
    setBulkNotice(
      `Exported ${targetRows.length} ${scopeWord} ${activeSlug} record${targetRows.length === 1 ? '' : 's'} to CSV.${
        mode === 'loaded' && truncated
          ? ' Use "Export all matching (CSV)" to export every matching record.'
          : ''
      }`,
    );
  };

  const handleExportAllMatchingCsv = async () => {
    if (exportingCsv) return;
    setExportingCsv(true);
    setExportError(null);
    setBulkNotice(null);
    try {
      const payload = buildDirectoryExportRequest({
        objectSlug: activeSlug,
        filterAst,
        category,
        owner,
        sortField,
        sortDir,
        lastSort: lastSort.current,
        visibleColumns,
        customFields,
      });
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/export.csv`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        if (res.status === 401) {
          setExportError('Sign in required to export records.');
          return;
        }
        if (res.status === 429) {
          setExportError('Too many export requests. Wait a moment and try again.');
          return;
        }
        const errJson = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setExportError(
          errJson?.error?.message ??
            (res.status === 403
              ? 'Your role policy does not allow exporting these records.'
              : `Could not export records (${res.status}).`),
        );
        return;
      }
      const csvBlob = await res.blob();
      const filename = parseExportFilename(res.headers.get('content-disposition'), activeSlug);
      triggerCsvDownload(csvBlob, filename);
      const exportTruncated = res.headers.get('x-export-truncated') === 'true';
      const parsedCount = Number(res.headers.get('x-export-row-count') ?? '');
      const hasCount = Number.isFinite(parsedCount) && parsedCount >= 0;
      const countText = hasCount
        ? `${parsedCount} matching ${activeSlug} record${parsedCount === 1 ? '' : 's'}`
        : `all matching ${activeSlug} records`;
      const clientFilterNote =
        motionLaneFilter !== 'all' || (activeSlug === 'person' && Boolean(category))
          ? ' Server export applies query filters, owner, and visible columns.'
          : '';
      setBulkNotice(
        exportTruncated
          ? `Exported ${countText} to CSV. Export reached the row limit and was truncated; narrow your filters to export the rest.${clientFilterNote}`
          : `Exported ${countText} to CSV.${clientFilterNote}`,
      );
    } catch {
      setExportError('Network error exporting CSV. Please try again.');
    } finally {
      setExportingCsv(false);
    }
  };

  const closeChange = () => {
    if (bulkBusy) return;
    if (companyChange && patchResults.length) setSelectedIds([]);
    setCompanyChange(null);
    setCompanyOwner('');
    setCustomOwner(false);
    setPatchResults([]);
    setBulkOwner('');
    setBulkStatusVal('');
  };

  const saveInlinePatch = async (
    recordId: string,
    patch: Record<string, unknown>,
    revert: (row: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const undo = (message: string) => {
      setRows((prev) => prev.map((r) => (String(r.id) === recordId ? revert(r) : r)));
      if ('owner_id' in patch) setOwnerFailure({id:recordId, message});
      else setBulkNotice(message);
    };
    try {
      const res = await write(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(recordId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const errJson = await res.json().catch(() => null);
      if (!res.ok || !errJson?.ok || errJson.record?.id !== recordId) {
        undo(errJson?.error?.message ?? `Inline update rejected (${res.status}).`);
      } else {
        const row = rows.find(item => item.id === recordId);
        if (row) toast({title: recordDisplayTitle(activeSlug, {...row, ...errJson.record}) + ' is saved', tone:'ink'});
      }
    } catch {
      undo('Network error saving inline edit.');
    }
  };

  const commitInlineEdit = (overrideVal?: string) => {
    const cell = editingRef.current;
    if (!cell || !writesEnabled.current) return;
    setEditingCell(null);
    const { recordId, field } = cell;
    const input = (overrideVal ?? cell.value).trim();
    if (input === cell.initial.trim()) return;
    const rawVal = field === 'owner_id' && !cell.isCustom
      ? ownerIdFromEntry(input)
      : input;
    const row = rows.find((r) => String(r.id) === recordId);
    // Saving an unchanged deal would still run its stage gate and add an audit event.
    if (!row || rawVal === cell.initial.trim()) return;

    let patch: Record<string, unknown>;
    const rowCurrency = rowCurrencyOf(row);
    if (cell.isCustom) {
      let value: unknown = rawVal;
      if (customFields.find((f) => String(f.slug) === field)?.field_type === 'money') {
        const money = parseMoneyToCents(rawVal, rowCurrency);
        if (!money.ok) {
          setBulkNotice(money.error);
          return;
        }
        value = money.cents;
      }
      patch = { values_json: { [field]: value } };
    } else if (isInlineEditableField(activeSlug, field)) {
      const parsed = parseInlineFieldValue(field, rawVal, rowCurrency);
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
        : mergeRecordFields(target, { [field]: value });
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
      const res = await write('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'lead_form', slug: 'lead-intake', expires_in_hours: 720 }),
      });
      const json = (await res.json()) as { ok?: boolean; portal_url?: string; portal_path?: string };
      if (!res.ok || !json.ok || (!json.portal_url && !json.portal_path)) return setBulkNotice('Could not create an intake link.');
      const url = json.portal_url ?? `${portalsBaseUrl.replace(/\/+$/, '')}${json.portal_path}`;
      let copied = false;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        copied = false;
      }
      setIntakeLink({ url, copied });
    } catch {
      setBulkNotice('Could not create an intake link.');
    } finally {
      setMintingIntake(false);
    }
  };

  const singular = activeSlug === 'person' ? 'person' : String(activeObject?.singular_name ?? formatHumanLabel(activeSlug)).toLowerCase();
  const plural = activeSlug === 'person' ? 'People' : String(activeObject?.plural_name ?? formatHumanLabel(activeSlug));
  const activeList = listsState.find((l) => String(l.slug) === selectedListSlug) ?? null;
  const listTargetOptions = useMemo<CrmSelectOption[]>(() => {
    const base: CrmSelectOption[] = [
      { value: 'company', label: 'Companies' },
      { value: 'person', label: 'People' },
      { value: 'deal', label: 'Deals' },
    ];
    const custom = objects
      .filter((o) => String(o.kind ?? '') === 'custom' && o.slug)
      .map((o) => ({
        value: String(o.slug),
        label: String(o.plural_name ?? formatHumanLabel(String(o.slug))),
      }));
    return [...base, ...custom];
  }, [objects]);

  const handleCreateList = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creatingList || paused) return;
    const trimmedName = newListName.trim();
    const listSlug = slugify(trimmedName, { prefix: 'list', maxLength: 62 });
    if (!trimmedName || listSlug.length < 2) {
      setCreateListError('Enter a name for the list.');
      return;
    }
    if (listsState.some((l) => String(l.slug) === listSlug)) {
      setCreateListError('A list with this name already exists. Choose another name.');
      return;
    }
    setCreatingList(true);
    setCreateListError('');
    try {
      const result = await applyMergedConfigPack({
        mutate: (currentPack) =>
          mergeListIntoPack(currentPack, {
            slug: listSlug,
            name: trimmedName,
            target_object: newListTarget,
          }),
        writeFetch: write,
      });
      if (!result.ok) {
        setCreateListError(result.error);
        return;
      }
      setListsState((prev) => [
        ...prev,
        {
          slug: listSlug,
          name: trimmedName,
          target_object_slug: newListTarget,
          entry_count: 0,
          entries: [],
        },
      ]);
      setCreateListOpen(false);
      setNewListName('');
      setBulkNotice(`Created list "${trimmedName}".`);
      if (!result.previewMode) router.refresh();
    } catch {
      setCreateListError('Could not confirm list creation. Refresh before trying again.');
    } finally {
      setCreatingList(false);
    }
  };
  const activeListTarget = String(activeList?.target_object_slug ?? 'company');
  const activeListSchema = useMemo<ListAttributeDefinition[]>(() => {
    const raw = activeList?.attributes_schema ?? activeList?.attributes_schema_json;
    return Array.isArray(raw) ? (raw as ListAttributeDefinition[]) : [];
  }, [activeList]);
  useEffect(() => {
    const outcome = consumeAddColumnQueryAction({
      activeSlug,
      activeListSlug: activeList ? selectedListSlug : null,
      queryString: params.toString(),
      lastConsumedKey: consumedAddColumnActionRef.current,
    });
    consumedAddColumnActionRef.current = outcome.nextConsumedKey;
    if (outcome.shouldOpen) {
      setListAttrEditorOpen(true);
      if (outcome.replaceHref) {
        router.replace(outcome.replaceHref, { scroll: false });
      }
    }
  }, [activeSlug, activeList, selectedListSlug, params, router]);
  const [members, setMembers] = useState<CuratedListEntry[] | string | null>(null);
  useEffect(() => {
    setRemoval(null);
    setMembers(null);
    if (!activeList || dataSource === 'preview') return;
    const controller = new AbortController();
    async function loadMembers() {
      try {
        const res = await fetch(`/api/crm/lists/${encodeURIComponent(selectedListSlug)}/entries`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (controller.signal.aborted) return;
        if (res.status === 401 || res.status === 403) {
          setMembers('You don’t have access to this list.');
          return;
        }
        const body = await res.json();
        if (!res.ok || !body.ok || !Array.isArray(body.entries)) {
          throw new Error(body?.error?.message ?? `Failed to load list entries (HTTP ${res.status}).`);
        }
        if (body.list && typeof body.list === 'object') {
          setListsState((prev) =>
            prev.map((l) => (String(l.slug) === selectedListSlug ? { ...l, ...body.list } : l)),
          );
        }
        if (!controller.signal.aborted) setMembers(body.entries.map((row: Record<string, unknown>) => ({
          entry_id: row.entry_id ? String(row.entry_id) : undefined,
          record_id: String(row.record_id),
          label: recordDisplayTitle(activeListTarget, row),
          sublabel: row.domain_norm ? String(row.domain_norm) : row.primary_email_norm ? String(row.primary_email_norm) : undefined,
          type: row.lifecycle_stage ? formatHumanLabel(String(row.lifecycle_stage)) : undefined,
          owner: row.owner_id || row.owner_name ? recordOwnerLabel(row.owner_id, row.owner_name) : undefined,
          arr_cents: row.arr_cents != null ? Number(row.arr_cents) : undefined,
          values:
            row.entry_values_json && typeof row.entry_values_json === 'object' && !Array.isArray(row.entry_values_json)
              ? (row.entry_values_json as Record<string, unknown>)
              : {},
          score: row.score != null ? Number(row.score) : row.relationship_score != null ? Number(row.relationship_score) : null,
          tier: row.tier ? String(row.tier) : row.relationship_tier ? String(row.relationship_tier) : null,
          touch_count: row.touch_count != null ? Number(row.touch_count) : 0,
          last_inbound_at: row.last_inbound_at ? String(row.last_inbound_at) : null,
          last_outbound_at: row.last_outbound_at ? String(row.last_outbound_at) : null,
          response_rate_bps: row.response_rate_bps != null ? Number(row.response_rate_bps) : null,
        })));
      } catch (err) {
        if (!controller.signal.aborted) {
          setMembers(err instanceof Error && err.message ? err.message : 'Could not load this list.');
        }
      }
    }
    void loadMembers();
    return () => controller.abort();
  }, [activeList, activeListTarget, selectedListSlug, dataSource]);
  const [removedSamples, setRemovedSamples] = useState<Record<string,string[]>>({});
  const [removal, setRemoval] = useState<CuratedListEntry | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  async function removeEntry(entry: CuratedListEntry) {
    if (removing || !Array.isArray(members) && dataSource !== 'preview') return;
    setRemoving(true);
    setRemoveError('');
    try {
      if (dataSource === 'preview') {
        setRemovedSamples(old => ({...old, [selectedListSlug]: [...(old[selectedListSlug] ?? []), entry.record_id]}));
      } else {
        const response = await write('/api/crm/lists/' + encodeURIComponent(selectedListSlug) +
          '/entries/' + encodeURIComponent(entry.record_id), {method:'DELETE'});
        if (response.status === 403 || response.status === 401) {
          setRemoveError('You don’t have permission to edit this list.');
          return;
        }
        const result = await response.json();
        if (!response.ok || !result.ok || result.removed !== true) throw new Error();
        setMembers(old => old === members && Array.isArray(old) ? old.filter(row => row.record_id !== entry.record_id) : old);
      }
      setRemoval(null);
    } catch {
      setRemoveError('Could not remove this record from the list. Check the list before trying again.');
    } finally {
      setRemoving(false);
    }
  }
  const activeListEntries = dataSource === 'preview'
    ? ((activeList?.entries as CuratedListEntry[] | undefined) ?? []).filter(row => !removedSamples[selectedListSlug]?.includes(row.record_id))
    : members;
  const activeListColumns = Array.isArray(activeListEntries)
    ? [...new Set(activeListEntries.flatMap(row => Object.keys(row.values ?? {})))]
    : [];
  const listKind = (target: string) => String(objects.find(object => object.slug === target)?.plural_name ??
    ({company:'Companies',person:'People',deal:'Deals'} as Record<string,string>)[target] ?? formatHumanLabel(target));
  const allVisibleIds = (
    recordGroups?.filter((g) => !collapsedGroups.includes(g.value)).flatMap((g) => g.rows) ?? sortedRows
  ).map((r) => String(r.id));
  const visibleIds = new Set(allVisibleIds);
  const archiveTargets = selectedRows.filter(row => visibleIds.has(String(row.id))).map(row => ({
    id: String(row.id), title: recordDisplayTitle(activeSlug, row),
  }));
  const archiveMatches = archiveReview !== null && archiveReview.length === archiveTargets.length &&
    archiveReview.every(({id, title}, index) => id === archiveTargets[index]?.id && title === archiveTargets[index]?.title);
  if (archiveReview && (!archiveMatches || paused || readError || throttled)) setArchiveReview(null);
  if (selectedIds.some(id => !visibleIds.has(id))) setSelectedIds(selectedIds.filter(id => visibleIds.has(id)));
  // Compare the whole selection, including people beyond the first 50 in a batch preview.
  // A refresh can prune the last person and unmount the panel without closing it.
  const capturedSelection = bulkReview?.enrollmentSelection;
  const selectionChanged = !!capturedSelection && (
    !selectedIds.length || capturedSelection.length !== selectedIds.length ||
    capturedSelection.length !== selectedRows.length ||
    capturedSelection.some((id, index) => !visibleIds.has(id) || id !== String(selectedRows[index]?.id))
  );
  if (selectionChanged) {
    setBulkReview(null);
    setConfirmedPreview(null);
    setPlan(null);
  }
  const enrollmentBlocked = !!capturedSelection && (selectionChanged || loading || !!readError || !!throttled);
  const allSelected = allVisibleIds.length > 0 && allVisibleIds.every((id) => selectedIds.includes(id));

  const toggleSelectAll = () => {
    setArchiveReview(null);
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(allVisibleIds);
    }
  };

  const toggleSelectRow = (id: string) => {
    setArchiveReview(null);
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const runBulkPatch = async (patch: Record<string, unknown>, label: string, ids = selectedIds) => {
    if (ids.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    const confirmed = new Map<string, Record<string, unknown>>();
    let updated = 0;
    let failed = 0;
    try {
      for (const id of ids) {
        const res = await write(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        }).catch(() => null);
        const saved = (await saveReply(res))?.record as Record<string, unknown> | undefined;
        if (saved && saved.id === id) {
          confirmed.set(id, saved);
          updated += 1;
        } else {
          failed += 1;
        }
      }
      if (updated > 0) {
        setRows((prev) =>
          prev.map((r) => (confirmed.get(String(r.id)) ?? r)),
        );
      }
      setBulkNotice(
        `${label}: updated ${updated} record${updated === 1 ? '' : 's'}${failed > 0 ? ` (${failed} not confirmed)` : ''}.`,
      );
      setPatchResults(ids.map(id => {
        const row = rows.find(item => item.id === id);
        const saved = confirmed.get(id);
        return {title:row ? recordDisplayTitle(activeSlug, row) : id, result: !saved ? 'Update not confirmed' : 'Updated' + ('consent_state' in patch ? ' · ' + String(saved.consent_state ?? 'Status unavailable') : '')};
      }));
      if (!companyChange) setSelectedIds([]);
      if (!companyChange) setBulkOwner('');
      if (!companyChange) setBulkStatusVal('');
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
      for (const id of companyChange ? selectedRows.map(row => String(row.id)) : selectedIds) {
        const row = rows.find((r) => String(r.id) === id);
        const body =
          activeSlug === 'company'
            ? { domain: row?.domain_norm ? String(row.domain_norm) : undefined, apply_fields: true }
            : { email: row?.primary_email_norm ? String(row.primary_email_norm) : undefined, apply_fields: true };
        const res = await write(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}/enrich`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).catch(() => null);
        if (res && res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean; enrichment?: { industry?: string; title?: string };
          } | null;
          if (json?.ok && json.enrichment) {
            enriched += 1;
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
            return patch ? mergeRecordFields(r, patch) : r;
          }),
        );
      }
      setPatchResults(selectedRows.map(row => ({title:recordDisplayTitle(activeSlug, row),
        result:updates.has(String(row.id)) ? 'Enriched' : 'No update confirmed'})));
      setBulkNotice(`Enriched ${enriched} ${activeSlug} record${enriched === 1 ? '' : 's'}.`);
      if (!companyChange) setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const bulkDraftText = (title: string) =>
    `Hi there,\n\nReaching out directly with a quick note tailored to ${title}. Happy to share a 1:1 buyer brief or jump on a 15-minute walkthrough if helpful.\n\nBest,\nYour Archway Team`;

  const runBulkQueueTodayDrafts = async () => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let queued = 0;
    try {
      const targetRows = selectedRows.slice(0, 10);
      for (const row of targetRows) {
        const id = String(row.id);
        const title = recordDisplayTitle(activeSlug, row);
        const lane = resolveRecordMotionLane(row);
        const origin = resolveRecordOriginBucket(row);
        const res = await write('/api/crm/agent-proposals', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'reply_response',
            intent: 'directory_bulk_outreach',
            risk: 'low',
            confidence_bps: lane === 'HIGH' ? 9000 : 8200,
            object_slug: activeSlug,
            record_id: id,
            ...(activeSlug === 'person' ? { person_id: id } : {}),
            headline: `Follow up (${lane} lane): ${title}`,
            rationale: `Queued from /directory/${activeSlug} bulk action.${origin ? ` Immutable origin bucket: ${origin}.` : ''}`,
            draft_reply_subject: `Quick follow-up - ${title}`,
            draft_reply_text: bulkDraftText(title),
            payload: { motion_lane: lane, origin_bucket: origin ?? 'other' },
          }),
        }).catch(() => null);
        if ((await saveReply(res))?.proposal) queued += 1;
      }
      setBulkNotice(
        queued > 0
          ? `Queued ${queued} drafts for review in Today. ${targetRows.length - queued} could not be confirmed.`
          : 'Could not queue Today drafts right now.',
      );
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkEnrollMultiInbox = async (preview: EnrollmentPreview, skipped: number) => {
    const { ids, sequence_slug, template_id, template_revision, template_name } = preview;
    if (preview !== confirmedPreview || ids.length === 0 || activeSlug !== 'person') return;
    setBulkBusy(true);
    setBulkNotice(null);
    try {
      const res = await write('/api/crm/cadences/enroll-batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sequence_slug,
          template_id,
          template_revision,
          person_ids: ids,
          mailbox_ids: reviewSender ? [reviewSender] : undefined,
        }),
      }).catch(() => null);
      const json = (await res?.json().catch(() => null)) as {
        ok?: boolean;
        enrolled_count?: number;
        skipped_count?: number;
        mailbox_summary?: Array<{ assigned_now?: number }>;
        error?: { message?: string };
      } | null;
      if (!res?.ok || !json?.ok || !Number.isInteger(json.enrolled_count) || !Number.isInteger(json.skipped_count)) {
        setBulkNotice(json?.error?.message ?? 'Could not confirm these enrollments. Check Sequences before trying again.');
        return;
      }
      const usedInboxes = json.mailbox_summary?.filter((m) => Number(m.assigned_now ?? 0) > 0).length;
      setBulkNotice(
        `Enrolled ${json.enrolled_count} contacts in ${template_name}. ${skipped + json.skipped_count!} skipped. ${ids.length - json.enrolled_count! - json.skipped_count!} failed.${usedInboxes == null ? '' : ` ${usedInboxes} sender mailboxes used.`}`,
      );
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkCreateAbmRooms = async () => {
    if (selectedIds.length === 0 || (activeSlug !== 'company' && activeSlug !== 'deal')) return;
    setBulkBusy(true);
    setBulkNotice(null);
    setBulkRooms([]);
    const results: typeof bulkRooms = [];
    const rowById = new Map(selectedRows.map((row) => [String(row.id), row]));
    try {
      for (const {id, title} of previewSelectedRows(5)) {
        const row = rowById.get(id);
        if (activeSlug === 'deal') {
          const dealStatus = String(row?.status ?? 'open').toLowerCase();
          if (dealStatus === 'won' || dealStatus === 'lost') {
            results.push({ id, title, url: null, reason: 'Deal is already closed (skipped).' });
            continue;
          }
        }
        const res = await write('/api/crm/abm/rooms', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(activeSlug === 'company' ? { company_id: id } : { deal_id: id }),
            headline: `Executive Buyer Room for ${title}`,
            welcome_note: `Prepared directly for ${title}. Review pricing, milestones, and next steps below.`,
          }),
        }).catch(() => null);
        const json = (await res?.json().catch(() => null)) as {
          ok?: boolean;
          portal_url?: unknown;
          portal?: unknown;
          error?: { code?: unknown; message?: unknown };
        } | null;
        const outcome = classifyBulkBuyerRoomOutcome({
          ok: Boolean(res?.ok && json?.ok),
          portalUrl: json?.portal_url,
          errorCode: json?.error?.code,
          errorMessage: json?.error?.message,
        });
        const portal = json?.portal;
        const expires = portal && typeof portal === 'object' && 'expires_at' in portal ? portal.expires_at : null;
        const expiry = typeof expires === 'string' ? buyerLinkExpiry(expires) : null;
        results.push({ id, title, url: outcome.url, reason: outcome.reason, expiry });
      }
      setBulkRooms(results);
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const targetList = eligibleListOptions.find(option => option.value === bulkListSlug) ?? eligibleListOptions[0];
  const runBulkAddToList = async (entries: Array<{id: string; title: string}>) => {
    if (!targetList || !entries.length) return;
    setBulkBusy(true);
    setBulkNotice(null);
    const failed: typeof entries = [];
    let skipped = 0;
    try {
      for (const entry of entries) {
        const res = await write(`/api/crm/lists/${encodeURIComponent(targetList.value)}/entries`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ record_id: entry.id, add_only: true }),
        }).catch(() => null);
        const result = await saveReply(res);
        if (result?.skipped === true) skipped++;
        else if (!result?.entry) failed.push(entry);
      }
      const added = entries.length - failed.length - skipped;
      setBulkNotice(`Added ${added} of ${entries.length} to ${targetList.label}.` +
        (skipped ? ` Skipped ${skipped} already on the list.` : '') +
        (failed.length ? ' Could not confirm: ' + failed.map(entry => entry.title).join(', ') : ''));
      setSelectedIds(failed.map(entry => entry.id));
    } finally {
      setBulkBusy(false);
    }
  };

  const sequenceTemplate = sequenceTemplates.find((t) => t.slug === sequenceSlug);
  const cadenceSlug = sequenceTemplate?.slug ?? slugify(cadenceName, { prefix: 'v', maxLength: 62 });
  const cadenceTemplate = cadenceRuns.find((r) => r.cadence_slug === cadenceSlug && r.steps_json?.length);
  const cadenceSteps = toBulkCadenceSteps(cadenceTemplate?.steps_json ?? DEFAULT_CADENCE_STEPS);

  const runBulkEnroll = async (ids: string[], senderId: string) => {
    if (ids.length === 0 || cadenceSlug.length < 2) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let enrolled = 0;
    let failed = 0;
    let firstError = '';
    const skipped = new Map<keyof typeof SKIP_LABELS, number>();
    const skip = (reason: keyof typeof SKIP_LABELS) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    try {
      const { active, runs } = await loadCadenceOptions();
      const mailbox = active.find((m) => m.id === senderId);
      if (!mailbox) {
        setBulkNotice('No active mailbox is available. Connect or resume a rep mailbox, then enroll again.');
        return;
      }
      const alreadyActive = new Set(
        runs.filter((r) => r.cadence_slug === cadenceSlug && (r.status === 'active' || r.status === 'paused')).map((r) => String(r.person_id)),
      );
      for (const id of ids) {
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
        const res = await write('/api/crm/cadences/enroll', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cadence_slug: cadenceSlug,
            mailbox_id: mailbox.id,
            person_id: id,
            ...(sequenceTemplate ? {
              sequence_slug: sequenceTemplate.slug,
              template_id: sequenceTemplate.id,
              template_revision: sequenceTemplate.template_revision,
            } : { steps: cadenceSteps }),
          }),
        }).catch(() => null);
        if ((await saveReply(res))?.run) {
          enrolled += 1;
        } else {
          failed += 1;
          const errJson = (res?.bodyUsed ? null : await res?.json().catch(() => null)) as { error?: { message?: string } } | null | undefined;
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
    if (!archiveMatches || !archiveReview.length || loading || bulkBusy || paused) return;
    setBulkBusy(true);
    setBulkNotice(null);
    const archivedIds: string[] = [];
    let failed = 0;
    try {
      for (const {id} of archiveReview) {
        const res = await write(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        }).catch(() => null);
        if (await saveReply(res)) {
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
      setArchiveReview(null);
    } finally {
      setBulkBusy(false);
    }
  };

  const renderRecordRow = (row: Record<string, unknown>) => {
    const id = String(row.id);
    if (ownerFailure?.id !== id) return recordRow(row);
    return <Fragment key={id}>
      <tr><td colSpan={tableColumns.length + (isCustom ? 2 : 1)}>
        <Notice title="Owner was not changed." error warning>{ownerFailure.message}</Notice>
      </td></tr>
      {recordRow(row)}
      <tr><td colSpan={tableColumns.length + (isCustom ? 2 : 1)}>
        <Button size="sm" variant="secondary" style={{width:'100%'}} onClick={() => {
          setOwnerFailure(null);
          const initial = String(row.owner_id ?? '');
          setEditingCell({recordId:id, field:'owner_id', initial, value:initial});
        }}>Try again</Button>
      </td></tr>
    </Fragment>;
  };

  const recordRow = (row: Record<string, unknown>) => {
    const id = String(row.id);
    const href = `/records/${activeSlug}/${id}`;
    const isChecked = selectedIds.includes(id);
    const isPreviewed = previewRecordId === id;
    const isFocused = focusedRecordId === id;
    const rowHighlightStyle = editingCell?.recordId === id || (isPreviewed && !isFocused)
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
        className={isCustom ? "crm-btn crm-btn-sm" : "crm-btn crm-btn-ghost crm-btn-sm"}
        aria-label={`Quick preview ${titleLabel}`}
        aria-pressed={isPreviewed}
        title="Quick preview (P)"
        style={isCustom ? undefined : {
          minHeight: '1.5rem',
          padding: '0.125rem 0.375rem',
          color: isPreviewed ? 'var(--ds-brand)' : 'var(--ds-dim)',
          backgroundColor: isPreviewed ? 'color-mix(in srgb, var(--ds-brand) 12%, var(--ds-card))' : undefined,
          flexShrink: 0,
        }}
        onClick={(e) => {
          e.stopPropagation();
          const idx = sortedRows.findIndex((r) => String(r.id) === id);
          if (idx >= 0) setFocusedRowIdx(idx);
          if (previewRecordId === id) {
            closePreview();
          } else if (mayDiscard()) {
            setPreviewRecordId(id);
            exitPreviewEdit();
          }
        }}
      >
        {['company','person','deal'].includes(activeSlug) ? <PanelRightOpen size={13} aria-hidden="true" /> : 'Quick look'}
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
          <span className={field === 'owner_id' ? 'crm-owner-editor' : undefined}>
          <input
            list={field === 'owner_id' ? 'crm-owner-options' : undefined}
            aria-label={`Edit ${field}`}
            className="crm-input"
            type={opts.type === 'date' ? 'date' : 'text'}
            inputMode={opts.type === 'money' ? 'decimal' : undefined}
            style={{
              minHeight: '2.25rem',
              width: opts.type === 'money' ? '6.75rem' : opts.type === 'date' ? '8.75rem' : '8.5rem',
              fontSize: '0.875rem',
              padding: '0.1875rem 0.4375rem',
            }}
            value={field === 'owner_id' && editingCell.value === editingCell.initial
              ? editingCell.initial ? ownerDisplay(row).label : ''
              : editingCell.value}
            autoFocus
            onChange={(e) => setEditingCell({ ...editingCell, value: e.target.value })}
            onBlur={() => commitInlineEdit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitInlineEdit();
              } else if (e.key === 'Tab' && !opts.isCustomField) {
                const nextField = nextInlineEditableField(activeSlug, field, e.shiftKey ? -1 : 1);
                if (nextField) {
                  e.preventDefault();
                  commitInlineEdit();
                  const nextRaw = row[nextField];
                  const nextRowCurrency = rowCurrencyOf(row);
                  const nextInit =
                    nextField === 'amount_cents' || nextField === 'arr_cents'
                      ? nextRaw != null && nextRaw !== ''
                        ? minorUnitsToMajorString(Number(nextRaw), nextRowCurrency)
                        : ''
                      : nextField === 'close_date'
                        ? nextRaw
                          ? String(nextRaw).slice(0, 10)
                          : ''
                        : nextRaw
                          ? String(nextRaw)
                          : '';
                  setEditingCell({ recordId: id, field: nextField, value: nextInit, initial: nextInit });
                }
              } else if (e.key === 'Escape') {
                setEditingCell(null);
              }
            }}
          />
          {field === 'owner_id' && <ChevronDown size={14} aria-hidden/>}
          </span>
        );
      }
      return (
        <>
        <button
          type="button"
          className={`crm-inline-trigger group ${opts.className ?? ''}`}
          title="Click to edit inline"
          data-inline-edit
          onClick={() => {
            const initial = opts.initial ?? (display === '-' ? '' : display);
            setEditingCell({ recordId: id, field, value: initial, initial, isCustom: opts.isCustomField });
          }}
        >
          {opts.displayNode ?? display}
          {pencil}
        </button>
        </>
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
            <span >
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
      const amountCents = knownCents(row.amount_cents) ? Number(row.amount_cents) : null;
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      const renderDealCell = (col: ColumnDef): ReactNode => {
        switch (col.key) {
          case 'title':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0, flex: 1 }}>
                    <Link href={href} className="crm-table-name" title={dealTitle}>
                      {Boolean(row.company_name) && <span>{String(row.company_name)}</span>}
                      <span className={row.company_name ? 'crm-muted' : undefined}>{dealTitle}</span>
                    </Link>
                  </span>
                  {renderQuickPreviewTrigger(dealTitle)}
                </div>
              </td>
            );
          case 'stage_slug':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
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
                        <span>
                          {formatHumanLabel(stageSlug)}
                        </span>
                      ),
                    })}
              </td>
            );
          case 'ai_score':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <AiReasoningCell row={row} objectSlug="deal" recordHref={href} mode="grade" />
              </td>
            );
          case 'status':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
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
            );
          case 'amount_cents':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-num" style={{ textAlign: 'right', fontWeight: 400, whiteSpace: 'nowrap' }}>
                {renderInlineText(
                  'amount_cents',
                  amountCents == null ? 'No amount' : formatCurrencyCents(amountCents, String(row.currency ?? '')),
                  { type: 'money', className: 'crm-edit-amount', initial: amountCents == null ? '' : minorUnitsToMajorString(amountCents, rowCurrencyOf(row)) },
                )}
              </td>
            );
          case 'weighted_cents': {
            const weighted = computeDealWeightedCents(row);
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {amountCents == null ? 'No amount' : formatCurrencyCents(weighted, String(row.currency ?? ''))}
              </td>
            );
          }
          case 'deal_health': {
            const health = computeDealHealthScore({
              title: typeof row.title === 'string' ? row.title : undefined,
              status: typeof row.status === 'string' ? row.status : 'open',
              stageSlug: typeof row.stage_slug === 'string' ? row.stage_slug : '',
              daysInStage: typeof row.days_in_stage === 'number' ? row.days_in_stage : undefined,
              isRotting: typeof row.is_rotting === 'boolean' ? row.is_rotting : undefined,
              rottingDays: row.rotting_days == null ? undefined : Number(row.rotting_days),
              committeeCount: typeof row.linked_count === 'number' ? row.linked_count : undefined,
              amountCents: typeof row.amount_cents === 'number' ? row.amount_cents : undefined,
              closeDate: typeof row.close_date === 'string' ? row.close_date : null,
            });
            const stalled = row.is_rotting === true;
            const days = typeof row.days_in_stage === 'number' ? Math.floor(row.days_in_stage) : null;
            const stage = initialPipelines?.find(p => p.slug === row.pipeline_slug)?.stages?.find(s => s.slug === stageSlug);
            const limit = Number(row.rotting_days ?? stage?.rotting_days);
            const label = stalled && days !== null
              ? days + ' days' + (limit > 0 ? ', limit ' + limit : ' in stage')
              : stalled ? 'Overdue' : health.band === 'healthy' ? 'On track' : health.label.charAt(0) + health.label.slice(1).toLowerCase();
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <span className="crm-state" data-tone={stalled || health.band === 'at_risk' ? 'bad' : health.band === 'watch' ? 'warn' : 'ok'}
                  title={health.label + ' (' + health.score + ') · ' + health.topCue}>
                  {label}
                </span>
                {(!stalled || days === null) && Number.isFinite(limit) && limit > 0 &&
                  <small className="crm-dim block">Limit {limit} {limit === 1 ? 'day' : 'days'}</small>}
              </td>
            );
          }
          case 'close_date':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} style={{ whiteSpace: 'nowrap' }}>
                {renderInlineText(
                  'close_date',
                  formatShortDate(row.close_date ? String(row.close_date) : null),
                  { type: 'date', initial: row.close_date ? String(row.close_date).slice(0, 10) : '' },
                )}
              </td>
            );
          case 'owner_id':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                {renderInlineText('owner_id', ownerDisplay(row).label, {
                  initial: ownerId,
                  displayNode: <Teammate row={row} />,
                })}
              </td>
            );
          default:
            return <td data-field={col.locked ? undefined : col.label} key={col.key}>-</td>;
        }
      };
      return (
        <tr key={id} data-record-id={id} data-kbd-active={isFocused ? 'true' : undefined} style={rowHighlightStyle}>
          <td>
            <Checkbox
              aria-label={`Select ${dealTitle}`}
              checked={isChecked}
              onCheckedChange={() => toggleSelectRow(id)}
            />
          </td>
          {tableColumns.map(renderDealCell)}
        </tr>
      );
    }

    if (activeSlug === 'company') {
      const companyName = String(row.name ?? 'Untitled Company');
      const lifecycle = String(row.lifecycle_stage ?? 'prospect');
      const industry = String(row.industry ?? '').trim();
      const arrCents = Number(row.arr_cents ?? 0);
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      const renderCompanyCell = (col: ColumnDef): ReactNode => {
        switch (col.key) {
          case 'name':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-company-name">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                    <EntityAvatar label={companyName} />
                    <Link href={href} className="crm-table-name" title={companyName}>
                      <span>{companyName}</span>
                    </Link>
                  </span>
                  {renderQuickPreviewTrigger(companyName)}
                </div>
              </td>
            );
          case 'last_contacted_at':
            return <td data-field={col.locked ? undefined : col.label} key={col.key}>{row.last_contacted_at ? formatWorkDate(row.last_contacted_at) : '—'}</td>;
          case 'open_deal_cents':
          case 'purchases_12m_cents':
            return <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-num crm-align-end">{row[col.key] == null
              ? '—' : formatCurrencyCents(Number(row[col.key]), String(row.currency ?? ''))}</td>;
          case 'ai_score':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <AiReasoningCell row={row} objectSlug="company" recordHref={href} mode="grade" />
              </td>
            );
          case 'domain_norm': {
            const domainVal = String(row.domain_norm ?? '').trim();
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-muted">
                {renderInlineText('domain_norm', domainVal || '-', { initial: domainVal })}
              </td>
            );
          }
          case 'industry':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                {renderInlineText('industry', industry || '-', {
                  initial: industry,
                  displayNode: industry ? (
                    <span >
                      {industry}
                    </span>
                  ) : (
                    <span className="crm-dim">-</span>
                  ),
                })}
              </td>
            );
          case 'arr_cents':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
                {renderInlineText(
                  'arr_cents',
                  row.arr_cents != null ? formatCurrencyCents(arrCents, String(row.currency ?? '')) : '-',
                  { type: 'money', initial: row.arr_cents != null ? minorUnitsToMajorString(arrCents, rowCurrencyOf(row)) : '' },
                )}
              </td>
            );
          case 'implied_mrr_cents': {
            const mrr = computeCompanyImpliedMrrCents(row);
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {mrr > 0 ? `${formatCurrencyCents(mrr, String(row.currency ?? ''))}/mo` : '-'}
              </td>
            );
          }
          case 'renewal_window': {
            const badge = computeCompanyRenewalBadge(row);
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                {badge ? (
                  <span >
                    {badge.label}
                  </span>
                ) : (
                  <span className="crm-dim">-</span>
                )}
              </td>
            );
          }
          case 'lifecycle_stage':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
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
            );
          case 'owner_id':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                {renderInlineText('owner_id', ownerDisplay(row).label, {
                  initial: ownerId,
                  displayNode: <Teammate row={row} />,
                })}
              </td>
            );
          default:
            return <td data-field={col.locked ? undefined : col.label} key={col.key}>-</td>;
        }
      };
      return (
        <tr key={id} data-record-id={id} data-kbd-active={isFocused ? 'true' : undefined} style={rowHighlightStyle}>
          <td>
            <Checkbox
              aria-label={`Select ${companyName}`}
              checked={isChecked}
              onCheckedChange={() => toggleSelectRow(id)}
            />
          </td>
          {tableColumns.map(renderCompanyCell)}
        </tr>
      );
    }

    if (activeSlug === 'person') {
      const personName = recordDisplayTitle('person', row);
      const consent = String(row.consent_state ?? '');
      const companyName = typeof row.company_name === 'string' && row.company_name.trim() ? row.company_name : null;
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      const renderPersonCell = (col: ColumnDef): ReactNode => {
        switch (col.key) {
          case 'name':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                    <EntityAvatar label={personName} round />
                    <Link href={href} className="crm-table-name" title={personName}>
                      <span>{personName}</span>
                      {typeof row.title === 'string' && row.title && <small>{row.title}</small>}
                    </Link>
                  </span>
                  {renderQuickPreviewTrigger(personName)}
                </div>
              </td>
            );
          case 'relationship_score':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <AiReasoningCell row={row} objectSlug="person" recordHref={href} mode="score" />
              </td>
            );
          case 'company_name':
            return <td data-field={col.locked ? undefined : col.label} key={col.key}>{
              row.company_id ? <Link href={`/records/company/${encodeURIComponent(String(row.company_id))}`}>
                {companyName ?? 'Linked company'}
              </Link> : companyName ?? 'Unavailable'
            }</td>;
          case 'title':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} className="crm-muted">
                {renderInlineText('title', String(row.title ?? '-'))}
              </td>
            );
          case 'primary_email_norm':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key} >
                {String(row.primary_email_norm ?? '-')}
              </td>
            );
          case 'consent_state':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                <span className="crm-state" data-tone={consent === 'granted' ? 'ok' : consent === 'unknown' ? 'warn' : 'neutral'}>{
                  consent === 'granted' ? 'Allowed' : consent === 'withdrawn' ? 'Opted out' :
                    consent === 'unknown' ? 'Not asked' : consent ? formatHumanLabel(consent) : '—'
                }</span>
              </td>
            );
          case 'last_contacted_at':
            return <td data-field={col.locked ? undefined : col.label} key={col.key} style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
              {row.last_contacted_at ? formatShortDate(String(row.last_contacted_at)) : '—'}
            </td>;
          case 'owner_id':
            return (
              <td data-field={col.locked ? undefined : col.label} key={col.key}>
                {renderInlineText('owner_id', ownerDisplay(row).label, {
                  initial: ownerId,
                  displayNode: <Teammate row={row} />,
                })}
              </td>
            );
          default:
            return <td data-field={col.locked ? undefined : col.label} key={col.key}>-</td>;
        }
      };
      return (
        <tr key={id} data-record-id={id} data-kbd-active={isFocused ? 'true' : undefined} style={rowHighlightStyle}>
          <td>
            <Checkbox
              aria-label={`Select ${personName}`}
              checked={isChecked}
              onCheckedChange={() => toggleSelectRow(id)}
            />
          </td>
          {tableColumns.map(renderPersonCell)}
        </tr>
      );
    }

    const customTitle = recordDisplayTitle(activeSlug, row);
    const ownerId = row.owner_id ? String(row.owner_id) : '';
    const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
    const renderCustomCell = (col: ColumnDef): ReactNode => {
      if (col.key === 'name') {
        return (
          <td key={col.key}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>

                <Link href={href} className="crm-table-name" title={customTitle}>
                  <span>{customTitle}</span>
                </Link>
              </span>
            </div>
          </td>
        );
      }
      if (col.key === 'owner_id') {
        return (
          <td key={col.key}>
            {renderInlineText('owner_id', ownerDisplay(row).label, {
              initial: ownerId,
              displayNode: <Teammate row={row} />,
            })}
          </td>
        );
      }
      if (col.key.startsWith('custom:')) {
        const fSlug = col.key.slice(7);
        const f = customFields.find((cf) => String(cf.slug) === fSlug);
        const v = vals[fSlug];
        const isMoney = f?.field_type === 'money';
        const isNumber = f?.field_type === 'number';
        const isDate = f?.field_type === 'date' || f?.field_type === 'timestamptz';
        const isSelect = f?.field_type === 'select';
        const formatted =
          isMoney && typeof v === 'number'
            ? formatCurrencyCents(v, rowCurrencyOf(row))
            : v !== undefined && v !== null
              ? isSelect
                ? formatHumanLabel(String(v))
                : String(v)
              : '-';
        return (
          <td
            key={col.key}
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
              type: isMoney ? 'money' : f?.field_type === 'date' ? 'date' : 'text',
              initial: isMoney && typeof v === 'number' ? minorUnitsToMajorString(v, rowCurrencyOf(row)) : v ? String(v) : '',
              isCustomField: true,
            })}
          </td>
        );
      }
      return <td key={col.key}>-</td>;
    };
    return (
      <tr key={id} data-record-id={id} data-kbd-active={isFocused ? 'true' : undefined} style={rowHighlightStyle}>
        <td>
          <Checkbox
            aria-label={`Select ${customTitle}`}
            checked={isChecked}
            onCheckedChange={() => toggleSelectRow(id)}
          />
        </td>
        {tableColumns.map(renderCustomCell)}
        {isCustom && <td>{renderQuickPreviewTrigger(customTitle)}</td>}
      </tr>
    );
  };

  const renderSortHeader = (col: ColumnDef) => {
    const active = sortField === col.key;
    const isPinned = Boolean(col.locked || pinnedCols.includes(col.key));
    const widthPx = fitted
      ? (col.locked ? undefined : colWidths[col.key] ?? (col.key === 'primary_email_norm' ? 260 : 150))
      : colWidths[col.key] ?? (col.locked ? (activeSlug === 'company' ? 345 : 280) : undefined);
    return (
      <th
        key={col.key}
        className="crm-th-interactive"
        draggable={!col.locked && !resizingCol}
        data-col-drop={dropColKey === col.key ? 'true' : undefined}
        onDragStart={(e) => {
          if (col.locked || resizingCol) {
            e.preventDefault();
            return;
          }
          setDraggingColKey(col.key);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', col.key);
        }}
        onDragOver={(e) => {
          if (col.locked || !draggingColKey || draggingColKey === col.key) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (dropColKey !== col.key) setDropColKey(col.key);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropColKey === col.key) {
            setDropColKey(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          const fromKey = draggingColKey || e.dataTransfer.getData('text/plain');
          setDraggingColKey(null);
          setDropColKey(null);
          if (!fromKey || col.locked || fromKey === col.key) return;
          const movableKeys = allColumns.filter((c) => !c.locked).map((c) => c.key);
          const nextOrder = reorderKeys(movableKeys, fromKey, col.key);
          commitColumnLayout({ order: nextOrder });
          void persistViewColumns();
        }}
        onDragEnd={() => {
          setDraggingColKey(null);
          setDropColKey(null);
        }}
        style={{
          ...(col.align === 'right' ? { textAlign: 'right' } : {}),
          width: widthPx ? `${widthPx}px` : undefined,
          minWidth: widthPx ? `${widthPx}px` : undefined,
          ...(isPinned ? { position: 'sticky', left: 0, backgroundColor: 'var(--ds-card)', zIndex: 2 } : {}),
          ...(draggingColKey === col.key ? { opacity: 0.55 } : {}),
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', maxWidth: '100%' }}>
          <button
            type="button"
            className="crm-sort-btn"
            title={!col.locked ? 'Click to sort · Drag header to reorder' : 'Click to sort'}
            onClick={() => toggleSort(col.key)}
          >
            <span>{col.label}</span>
            {active && <span className="crm-mono" style={{ fontSize: '0.6875rem' }}>{sortDir === 'asc' ? '▲' : '▼'}</span>}
          </button>
        </div>
        <span
          className="crm-col-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${col.label} column`}
          title="Drag to resize · Double-click to reset width"
          data-resizing={resizingCol === col.key ? 'true' : undefined}
          onPointerDown={(e) => startResizeColumn(col.key, e)}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            resetColumnWidth(col.key);
          }}
          onClick={(e) => e.stopPropagation()}
        />
      </th>
    );
  };
  function showTask(next: 'import' | 'duplicates' | null) {
    const url = new URL(location.href);
    if (next) {
      for (const [key,value] of Object.entries({ q:queryText, owner, category, lane:motionLaneFilter === 'all' ? '' : motionLaneFilter })) {
        if (value) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
      history.replaceState(null, '', url);
      url.searchParams.set('task', next);
      history.pushState(null, '', url);
    } else {
      url.searchParams.delete('task');
      history.replaceState(null, '', url);

    }
  }

  if (listRefused) return <section role="alert">
    <PageActions title={plural}><Link className="crm-btn" href="/today">Go to Today</Link></PageActions>
    <EmptyState icon={<LockKeyhole/>} title="You do not have access to this page"
      description={[deniedRecords, 'Ask your administrator for access.', !accessDenied && readError, throttled && 'CRM is receiving too many requests. Wait before refreshing.'].filter(Boolean).join(' ')} primaryLabel="Try again"
      onPrimary={() => void runQuery(filterAst, {sort:lastSort.current, limit:lastLimit.current})}/>
  </section>;

  const recovery = paused && <div role="alert" className="crm-subtle-banner">
    Could not check permissions. Saving is paused.
    <Button type="button" variant="secondary" onClick={() => router.refresh()}>Check permissions</Button>
  </div>;
  const access = { paused, canWrite, recovery };
  if (csvOpen || dupOpen) return <DirectoryAccess.Provider value={access}><div className="crm-page crm-import-page">
    {csvOpen && (
      <CsvImportWizardDialog
        objectSlug={activeSlug}
        objectLabel={plural}
        customFields={customFields.map((f) => ({
          slug: String(f.slug),
          label: String(f.label ?? f.slug),
          is_unique: Boolean(f.is_unique),
          is_required: Boolean(f.is_required),
        }))}
        open={csvOpen}
        onClose={() => showTask(null)}
        onImported={(summary) => {
          setBulkNotice(summary);
          void runQuery(filterAst);
        }}
      />
    )}

    <DuplicateMergeDialog
      open={dupOpen}
      objectSlug={activeSlug}
      onClose={() => showTask(null)}
      onOpenHistory={() => {
        showTask(null);
        setMergeHistoryOpen(true);
      }}
      onMerged={(winnerId, loserId, winningFields, mergeId) => {
        setRows((prev) =>
          prev
            .filter((r) => String(r.id) !== loserId)
            .map((r) => (String(r.id) === winnerId ? { ...r, ...winningFields } : r)),
        );
        if (mergeId) {
          setRecentMergeBanner({ mergeId, busy: false, error: null, conflict: false });
        }
        setBulkNotice('Merged two records into one.');
      }}
      onUndone={() => {
        setRecentMergeBanner(null);
        void runQuery(filterAst);
      }}
    />
  </div></DirectoryAccess.Provider>;
  const compactTools = companyPanel && gridWidth >= 540;
  const ownerFilter = ownerOptions.length > 0 && <CrmSelect size="sm" ariaLabel="Owner on this page" prefix="Owner" value={owner}
                options={[{value:'',label:'Everyone'}, ...ownerOptions]}
                onChange={value => {setOwner(value); setSelectedIds([]);}} />;
  const directoryActions = <>
    {activeSlug === 'company' && <div className="crm-company-phone-controls">
      <Button variant="ghost" aria-controls="crm-directory-tools"
        onClick={() => {setMoreOpen(false); requestAnimationFrame(() => searchInput.current?.focus());}}>Filter and view</Button>
      <Button variant="ghost" onClick={() => {setMoreOpen(false); showTask('import');}}>Import</Button>
      <Button variant="ghost" disabled={paused} onClick={() => {setMoreOpen(false); setApolloOpen(true);}}>Find prospects (Apollo)</Button>
      <Button variant="ghost" disabled={exportingCsv || (!sortedRows.length && !truncated)} onClick={() => {setMoreOpen(false); void handleExportAllMatchingCsv();}}>Export all matching (CSV)</Button>
      <Button variant="ghost" disabled={exportingCsv || !sortedRows.length} onClick={() => {setMoreOpen(false); handleExportRowsCsv(sortedRows, 'loaded');}}>Export loaded rows ({sortedRows.length})</Button>
      {selectedRows.length > 0 && <Button variant="ghost" disabled={exportingCsv} onClick={() => {setMoreOpen(false); handleExportRowsCsv(selectedRows, 'selected');}}>Export selected ({selectedRows.length})</Button>}
    </div>}
    {isCustom && !owner && ownerFilter}
    {isCustom && viewMode === 'table' && <Button variant="ghost" onClick={() => {
      setMoreOpen(false);
      changeViewMode('calendar');
    }}>Calendar</Button>}
    {(activeSlug === 'company' || activeSlug === 'person') && <Button variant="ghost" onClick={() => {
      setMoreOpen(false);
      showTask('duplicates');
    }}><GitMerge size={13} aria-hidden/> Duplicates</Button>}
    {(activeSlug === 'company' || activeSlug === 'person') && <Button variant="ghost" onClick={() => {
      setMoreOpen(false);
      setMergeHistoryOpen(true);
    }}>Merge History / Undo</Button>}
    <Button variant="ghost" disabled={paused || mintingIntake} onClick={() => {
      setMoreOpen(false);
      void handleShareIntakeLink();
    }}><Share2 size={13} aria-hidden/> {mintingIntake ? 'Creating Intake Link...' : 'Share Intake Link'}</Button>
    {(activeSlug === 'company' || activeSlug === 'person') && <Button variant="ghost" onClick={() => {
      setMoreOpen(false);
      setCaptureOpen(true);
    }}>Review suggested contacts</Button>}
  </>;
  const inlineBulkActions = bulkReview?.field === 'status' || bulkReview?.list;
  const bulkActions = bulkReview && <div className="crm-panel-buttons">
    <Button variant="ink" disabled={paused || bulkBusy || enrollmentBlocked || needsConfirmation || !bulkReview.entries.length || (bulkReview.sequence && (!enrollment?.ids.length || !sequenceTemplate)) || (bulkReview.list && (!targetList || selectedIds.length !== bulkReview.entries.length))} onClick={() => {
      if (enrollmentBlocked || needsConfirmation) return;
      const {submit} = bulkReview;
      setBulkReview(null);
      if (bulkReview.sequence && enrollment && sequenceTemplate) {
        void runBulkEnrollMultiInbox(enrollment, selectedIds.length - enrollment.ids.length);
      } else if (bulkReview.field) {
        void runBulkPatch({[bulkReview.field]:bulkStatusVal}, bulkReview.confirm, bulkReview.entries.map(entry => entry.id));
      } else if (bulkReview.list) void runBulkAddToList(bulkReview.entries);
      else void submit?.();
    }}>{bulkReview.sequence ? enrollment?.confirm ?? "Enroll" : bulkReview.field ? 'Update ' + bulkReview.entries.length + (bulkReview.field === 'status'
      ? bulkReview.entries.length === 1 ? ' deal' : ' deals'
      : bulkReview.entries.length === 1 ? ' person' : ' people') : bulkReview.confirm}</Button>
    <Button variant="secondary" onClick={() => setBulkReview(null)}>Cancel</Button>
  </div>;
  return (
    <DirectoryAccess.Provider value={access}>
    {recovery}
    <div className="crm-page crm-page-wide" data-directory={activeSlug} data-custom={isCustom || undefined}>
      {activeSlug !== 'lists' && (
        <PageActions title={plural}>
          {!(isCustom && previewRow && !previewEditMode) && <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <PopoverTrigger asChild><Button variant="ghost" size="sm" aria-label="More">…</Button></PopoverTrigger>
            <PopoverContent className="crm-view-options">{directoryActions}</PopoverContent>
          </Popover>}
          <Button id="import-records" className={activeSlug === 'company' ? 'crm-directory-desktop-action' : undefined}
            variant="secondary" onClick={() => showTask('import')}>Import</Button>
          {(activeSlug === 'person' || activeSlug === 'company') && (
            <Button
              id="apollo-prospect-search"
              ref={apolloButtonRef}
              className={activeSlug === 'company' ? 'crm-directory-desktop-action' : undefined}
              variant="secondary"
              disabled={paused}
              onClick={() => setApolloOpen(true)}
            >
              Find prospects (Apollo)
            </Button>
          )}
          <Popover open={exportOpen} onOpenChange={setExportOpen}>
            <PopoverTrigger asChild>
              <Button
                className={activeSlug === 'company' ? 'crm-directory-desktop-action' : undefined}
                variant="secondary"
                disabled={exportingCsv || (!sortedRows.length && !truncated)}
              >
                {exportingCsv ? 'Exporting…' : 'Export'}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="crm-view-options">
              <div role="menu" aria-label="Export options" style={{ display: 'grid', gap: '0.25rem', minWidth: '14rem' }}>
                <Button
                  variant="ghost"
                  role="menuitem"
                  disabled={exportingCsv}
                  onClick={() => {
                    setExportOpen(false);
                    void handleExportAllMatchingCsv();
                  }}
                >
                  Export all matching (CSV)
                </Button>
                <Button
                  variant="ghost"
                  role="menuitem"
                  disabled={exportingCsv || !sortedRows.length}
                  onClick={() => {
                    setExportOpen(false);
                    handleExportRowsCsv(sortedRows, 'loaded');
                  }}
                >
                  Export loaded rows ({sortedRows.length})
                </Button>
                {selectedRows.length > 0 && (
                  <Button
                    variant="ghost"
                    role="menuitem"
                    disabled={exportingCsv}
                    onClick={() => {
                      setExportOpen(false);
                      handleExportRowsCsv(selectedRows, 'selected');
                    }}
                  >
                    Export selected ({selectedRows.length})
                  </Button>
                )}
              </div>
            </PopoverContent>
          </Popover>
          {allowNew && <Button ref={newRecordButton} variant={createOpen || previewRecordId || rulesOpen || colsOpen || actionsOpen || selectedIds.length > 0 || (viewMode === 'calendar' && expandedDay) ? 'secondary' : 'ink'} onClick={() => setCreateOpen(true)}>New {singular}</Button>}
        </PageActions>
      )}
      <Dialog key={queryDialogKey} open={!!pendingQuery} onOpenChange={open => {if (!open) setPendingQuery(null);}}>
        {pendingQuery && <DialogContent>
          <DialogTitle>Discard your unsaved changes?</DialogTitle>
          <DialogDescription>Changing the results will close the editor.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setPendingQuery(null)}>Stay</Button>
            <Button variant="danger" onClick={() => changeQuery(pendingQuery, true)}>Discard</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
      <Dialog open={!!removeView} onOpenChange={open => {if (!open) setRemoveView(null);}}>
        {removeView && <DialogContent>
          {recovery}
          <DialogTitle>Remove {removeView.name}?</DialogTitle>
          <dl className="crm-plain-facts crm-remove-view"><dt>Return to</dt><dd>{removeView.slug === activeViewSlug ? `All ${plural.toLowerCase()}` : 'Current view'}</dd>
            <dt>Records</dt><dd>{rows.length} loaded, all kept</dd></dl>
          <DialogDescription className="crm-help">Removing the saved view keeps the records.</DialogDescription>
          <DialogFooter style={{justifyContent:"flex-start"}}>
            <Button variant="secondary" onClick={() => setRemoveView(null)}>Cancel</Button>
            <Button variant="danger" disabled={paused} onClick={() => void handleDeleteView(removeView.slug)}>Remove view</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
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
            <strong>Lead Intake Portal {intakeLink.copied ? '(copied to clipboard)' : '(ready to share)'}</strong>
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
            {dataSource === 'preview' ? 'Sample created for this page' : 'Created'} <strong>{createdBanner.label}</strong>.{' '}
            {dataSource === 'live' && <Link
              href={`/records/${createdBanner.slug}/${createdBanner.id}`}
              style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}
            >
              Open record
            </Link>}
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


      {recentMergeBanner && activeSlug !== 'lists' && (
        <RecentMergeUndoBanner
          banner={recentMergeBanner}
          onOpenHistory={() => setMergeHistoryOpen(true)}
          onDismiss={() => setRecentMergeBanner(null)}
          onUndo={async () => {
            const mergeId = recentMergeBanner.mergeId;
            const force = recentMergeBanner.conflict;
            setRecentMergeBanner((prev) => (prev ? { ...prev, busy: true, error: null } : null));
            const out = await executeUndoMerge(mergeId, { force });
            if (out.conflict) {
              setRecentMergeBanner({
                mergeId,
                busy: false,
                conflict: true,
                error:
                  out.error ??
                  'Winner modified after merge. Click Force undo to restore both records (suppressions preserved).',
              });
              return;
            }
            if (!out.ok) {
              setRecentMergeBanner({
                mergeId,
                busy: false,
                conflict: false,
                error: out.error ?? 'Could not undo merge.',
              });
              return;
            }
            setRecentMergeBanner(null);
            setBulkNotice('Merge undone and both records restored.');
            void runQuery(filterAst);
          }}
        />
      )}

      <MergeHistoryDrawer
        open={mergeHistoryOpen}
        objectSlug={activeSlug !== 'lists' ? activeSlug : undefined}
        disabled={paused}
        onClose={() => setMergeHistoryOpen(false)}
        onUndone={() => {
          setRecentMergeBanner(null);
          setBulkNotice('Merge undone and both records restored.');
          void runQuery(filterAst);
        }}
      />

      {activeSlug === 'lists' ? (
        <>
          {!activeList && (
            <PageActions title="Lists">
              <Button
                variant="ink"
                disabled={paused}
                onClick={() => {
                  setCreateListError('');
                  setNewListName('');
                  setNewListTarget('company');
                  setCreateListOpen(true);
                }}
              >
                Create list
              </Button>
            </PageActions>
          )}
          <Dialog open={createListOpen} onOpenChange={(open) => { if (!open && !creatingList) setCreateListOpen(false); }}>
            <DialogContent>
              {recovery}
              <DialogTitle>Create list</DialogTitle>
              <DialogDescription>Group companies, people, or deals into a curated list with shared tracking.</DialogDescription>
              <form onSubmit={handleCreateList} style={{ display: 'grid', gap: '0.75rem', marginTop: '0.5rem' }}>
                {createListError && <p role="alert">{createListError}</p>}
                <div className="crm-form-field">
                  <label htmlFor="crm-create-list-name" className="crm-form-label">List name</label>
                  <input
                    id="crm-create-list-name"
                    className="crm-input"
                    required
                    autoFocus
                    placeholder="e.g. Q2 SaaS Prospects"
                    value={newListName}
                    onChange={(e) => setNewListName(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="crm-create-list-target" className="crm-form-label">Record type</label>
                  <CrmSelect
                    id="crm-create-list-target"
                    ariaLabel="Record type"
                    value={newListTarget}
                    options={listTargetOptions}
                    onChange={setNewListTarget}
                    style={{ width: '100%' }}
                  />
                </div>
                <DialogFooter>
                  <Button type="button" variant="secondary" disabled={creatingList} onClick={() => setCreateListOpen(false)}>Cancel</Button>
                  <Button type="submit" variant="ink" disabled={paused || creatingList || !newListName.trim()}>
                    {creatingList ? 'Creating…' : 'Create list'}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
          {listsState.length === 0 ? (
            <EmptyState icon={<ListPlus/>} title="No lists yet" description="Create a curated list to organize accounts, contacts, or deals."
              primaryHref="/directory/company" primaryLabel="Browse companies"/>
          ) : !activeList ? (
            <DataTable label="Lists" compactColumns={['list','count']} rows={listsState} rowId={row => String(row.slug)}
              onOpen={row => { setMembers(null); router.push('/directory/lists?list=' + encodeURIComponent(String(row.slug))); }}
              rowLabel={row => String(row.name)}
              columns={[
                {id:'list', label:'List', width:'44%', phone:'primary', cell:row => String(row.name),
                  detail:row => row.description ? String(row.description) : Array.isArray(row.columns) && row.columns.length
                    ? 'Own columns: ' + row.columns.join(', ') : null},
                {id:'type', label:'Holds', phone:'secondary', cell:row => listKind(String(row.target_object_slug))},
                {id:'count', label:'Records', phone:'value', align:'right', cell:row => String(row.entry_count ?? '—')},
                {id:'creator', label:'Made by', cell:row => row.created_by_name ? String(row.created_by_name) : '—'},
                {id:'changed', label:'Changed', align:'right', cell:row => row.updated_at ? formatShortDate(String(row.updated_at)) : '—'},
              ]}/>
          ) : (
          <div className="crm-list-controls">
            <PageActions title={String(activeList.name)} back={{label:'Lists',href:'/directory/lists'}}>
              <Button variant="secondary" disabled={paused} onClick={() => setListAttrEditorOpen(true)}>
                + Add column
              </Button>
              <Button variant="secondary" onClick={() => router.push('/directory/' + encodeURIComponent(activeListTarget) +
                '?addTo=' + encodeURIComponent(selectedListSlug))}>Add records</Button>
            </PageActions>
            {Array.isArray(activeListEntries) && activeListEntries.length > 0 && <p className="crm-dim">
              {activeListEntries.length} {activeListEntries.length === 1 ? formatHumanLabel(activeListTarget).toLowerCase() : listKind(activeListTarget).toLowerCase()}.
              {activeListColumns.length > 0 && ' ' + new Intl.ListFormat('en').format(activeListColumns.map(name => '“' + name + '”')) +
                (activeListColumns.length === 1 ? ' belongs' : ' belong') + ' to this list only.'}
            </p>}
            <ListAttributeEditorDrawer
              open={listAttrEditorOpen}
              listSlug={selectedListSlug}
              listName={String(activeList.name)}
              initialDescription={activeList.description ? String(activeList.description) : ''}
              initialAttributes={activeListSchema}
              disabled={paused}
              onClose={() => setListAttrEditorOpen(false)}
              onSaved={(updatedList) => {
                setListsState((prev) =>
                  prev.map((l) => (String(l.slug) === selectedListSlug ? { ...l, ...updatedList } : l)),
                );
                setBulkNotice(`Updated columns for "${String(activeList.name)}".`);
              }}
            />
            <Dialog open={!!removal} onOpenChange={open => {if (!open && !removing) setRemoval(null);}}>
              {removal && <DialogContent>
                {recovery}
                <DialogTitle>Remove {removal.label} from {String(activeList.name)}?</DialogTitle>
                <DialogDescription>The record stays in CRM. Its values for this list will be lost.
                  {dataSource === 'preview' && ' This changes the sample only for this visit.'}</DialogDescription>
                {removeError && <p role="alert">{removeError}</p>}
                <DialogFooter>
                  <Button variant="secondary" disabled={removing} onClick={() => setRemoval(null)}>Cancel</Button>
                  <Button variant="danger" disabled={paused || removing} onClick={() => void removeEntry(removal)}>Remove from list</Button>
                </DialogFooter>
              </DialogContent>}
            </Dialog>
            <ListEntriesGrid
              listSlug={selectedListSlug}
              listName={String(activeList.name)}
              targetObjectSlug={activeListTarget}
              attributesSchema={
                activeListSchema.length > 0
                  ? activeListSchema
                  : activeListColumns.map((key) => ({
                      slug: key,
                      label: key.includes('_') ? formatHumanLabel(key) : key,
                      type: 'text',
                      required: false,
                    }))
              }
              entries={
                Array.isArray(activeListEntries)
                  ? activeListEntries.map((row): HydratedListGridEntry => ({
                      entry_id: row.entry_id,
                      record_id: row.record_id,
                      label: row.label,
                      sublabel: row.sublabel ?? null,
                      type: row.type ?? null,
                      owner: row.owner ?? null,
                      arr_cents: row.arr_cents ?? null,
                      values: row.values ?? {},
                      score: row.score ?? row.warmth ?? null,
                      tier: row.tier ?? null,
                      touch_count: row.touch_count ?? 0,
                      last_inbound_at: row.last_inbound_at ?? null,
                      last_outbound_at: row.last_outbound_at ?? null,
                      response_rate_bps: row.response_rate_bps ?? null,
                    }))
                  : []
              }
              loading={activeListEntries === null}
              loadError={typeof activeListEntries === 'string' ? activeListEntries : null}
              disabled={paused}
              onAddColumn={() => setListAttrEditorOpen(true)}
              onOpenRecord={(recordId) =>
                router.push(`/records/${encodeURIComponent(activeListTarget)}/${encodeURIComponent(recordId)}`)
              }
              onRemoveEntry={(entry) => {
                setRemoveError('');
                setRemoval({
                  record_id: entry.record_id,
                  label: entry.label,
                  sublabel: entry.sublabel ?? undefined,
                  values: entry.values,
                });
              }}
              onEntryUpdated={(recordId, nextValues) => {
                setMembers((prev) =>
                  Array.isArray(prev)
                    ? prev.map((row) =>
                        row.record_id === recordId ? { ...row, values: nextValues } : row,
                      )
                    : prev,
                );
              }}
            />
          </div>
          )}
        </>
      ) : (
        <>
          <section style={readError && !rulesOpen ? {display:"none"} : undefined} className="crm-list-controls" aria-label="Filter and saved views">
            <div className="crm-list-tools" id="crm-directory-tools">
              {(!isCustom || categories.length > 0) && <FilterChips label="Filter loaded records" value={category} options={[
                ...(activeSlug === 'deal' ? [] : [{value:'', label:'All', count:rows.length}]),
                ...categories.map(value => ({value, label:filterLabels[value] ?? formatHumanLabel(value), count:categoryCounts.get(value) ?? 0})),
              ]} onValueChange={value => {setCategory(value); setSelectedIds([]);}} />}
              {!compactTools && (activeSlug !== 'deal' || viewMode === 'table') && <Popover open={actionsOpen} onOpenChange={setActionsOpen}>
                <PopoverTrigger asChild><Button id="record-views" variant="secondary" aria-label="Views"><span className="crm-select-prefix">View</span> <span>{savedViews.find(item => item.slug === activeViewSlug)?.name ?? 'All'}</span> <ChevronDown size={12}/></Button></PopoverTrigger>
                <PopoverContent align="start" className="crm-view-options crm-saved-views" data-saving={savingViewOpen}>
                <Button variant="ghost" className="crm-view-choice" onClick={() => changeQuery({kind:"clear"})}>
                  All {plural.toLowerCase()}{!activeView && <Check size={13}/>}
                </Button>
                {savedViews.map(view => <Button key={view.slug} variant="ghost" className="crm-view-choice"
                  aria-pressed={view.slug === activeViewSlug} onClick={() => changeQuery({kind:"view", view})}>
                  {view.name}{view.slug === activeViewSlug && <Check size={13}/>}
                </Button>)}
                {motionLaneCounts && (
                  <Popover>
                    <PopoverTrigger asChild><Button variant="ghost" className="crm-view-choice" aria-label="Lead score">
                      Lead score <span className="crm-dim">{motionLaneFilter === 'all' ? 'High, Medium, Low' : formatHumanLabel(motionLaneFilter)}</span>
                    </Button></PopoverTrigger>
                    <PopoverContent className="crm-view-options">
                    {(
                      [
                        { id: 'HIGH', label: `Manual (${motionLaneCounts.HIGH})` },
                        { id: 'MID', label: `Assisted (${motionLaneCounts.MID})` },
                        { id: 'LOW', label: `Nurture (${motionLaneCounts.LOW})` },
                        { id: 'PROMOTED', label: `Promoted (${motionLaneCounts.PROMOTED})` },
                      ] as const
                    ).map((laneOpt) => {
                      const active = motionLaneFilter === laneOpt.id;
                      return (
                        <button
                          key={laneOpt.id}
                          type="button"
                          className="crm-chip-toggle"
                          data-active={active ? 'true' : undefined}
                          aria-pressed={active}
                          onClick={() => {
                            setActiveViewSlug(null);
                            setSelectedIds([]);
                            setMotionLaneFilter((prev) => (prev === laneOpt.id ? 'all' : laneOpt.id));
                          }}
                        >
                          {laneOpt.label}
                        </button>
                      );
                    })}
                    </PopoverContent>
                  </Popover>
                )}
                {savingViewOpen ? (
                  <form onSubmit={handleSaveCurrentView} className="crm-runs crm-save-view">
                    <strong>Save a private view</strong>
                    <span>{plural} {queryText}</span>
                    {ruleSet.rules.length > 0 && <div>
                      <span>{ruleSet.combinator === 'or' ? 'Any of these' : 'All of these'}</span>
                      <ul>{suggestedFilters(ruleSet, filterFields, filterCurrency).map((label, index) => <li key={index}>{label}</li>)}</ul>
                    </div>}
                    <label className="crm-form-field">Name
                    <input
                      aria-label="New saved view name"
                      className="crm-input"
                      style={{ width: '100%' }}
                      placeholder="View name..."
                      value={newViewName}
                      onChange={(e) => setNewViewName(e.target.value)}
                      autoFocus
                    />
                    </label>
                    <dl className="crm-plain-facts"><dt>Show as</dt><dd>{formatHumanLabel(viewMode)}</dd>
                      <dt>Columns</dt><dd>{visibleColumns.map(column => column.label).join(', ')}</dd>
                      <dt>Visible to</dt><dd>Only you</dd></dl>
                    <div className="crm-panel-buttons"><button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={savingViewBusy || !newViewName.trim()}>
                      Save view
                    </button>
                    <button type="button" className="crm-btn crm-btn-sm" onClick={() => setSavingViewOpen(false)}>
                      Cancel
                    </button></div>
                  </form>
                ) : (
                  <div className="crm-runs crm-view-form">
                    <label className="crm-form-field">Save these filters as
                      <input className="crm-input" placeholder="Name of the view" value={newViewName}
                        onChange={event => setNewViewName(event.target.value)}/>
                    </label>
                    <div className="crm-section-head">
                      <Button variant="secondary" size="sm" onClick={() => setSavingViewOpen(true)}>Save view</Button>
                      {activeView && <Button variant="ghost" size="sm" aria-label={'Delete view ' + activeView.name}
                        onClick={() => setRemoveView(activeView)}>Delete this view</Button>}
                    </div>
                    {viewMode === 'table' && groupFields.length > 0 && (
                      <CrmSelect prefix="Group by" ariaLabel="Group by" size="sm" value={groupBy}
                        options={groupByOptions.map(option => option.value ? option : {...option, label:'No grouping'})}
                        onChange={changeGroupBy}/>
                    )}
                  </div>
                )}
                </PopoverContent>
              </Popover>}
              {!compactTools && viewMode === 'table' && <Popover open={colsOpen} onOpenChange={setColsOpen}>
                <PopoverTrigger asChild>
                  <Button variant="secondary">Columns</Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="crm-view-options crm-column-options">
                  <div className="crm-section-head">
                    <h2>Columns</h2>
                  </div>
                  <p className="crm-muted">
                    Drag to move. Drag a table edge to resize.
                    {activeViewSlug && ' Changes apply to the current saved view.'}
                  </p>
                  {allColumns.map(col => {
                    const movable = allColumns.filter(column => !column.locked);
                    const index = movable.findIndex(column => column.key === col.key);
                    return <div key={col.key} className="crm-column-option" draggable={!col.locked}
                      onDragStart={event => event.dataTransfer.setData('application/x-crm-column',col.key)}
                      onDragOver={event => { if (!col.locked) event.preventDefault(); }}
                      onDrop={event => {
                        event.preventDefault();
                        const key = event.dataTransfer.getData('application/x-crm-column');
                        const from = movable.findIndex(column => column.key === key);
                        if (from >= 0 && index >= 0 && index !== from) moveColumn(key, index - from);
                      }}>
                      <label>
                        <Checkbox disabled={col.locked}
                          checked={col.locked || isColVisible(col.key)} onCheckedChange={() => toggleColumn(col.key)} />
                        {col.label}
                      </label>
                    </div>;
                  })}
                  <div className="crm-section-head">
                    <Button variant="secondary" size="sm" onClick={() => {
                      commitColumnLayout({widths:{}});
                      void persistViewColumns();
                    }}>Reset widths</Button>
                    <CrmSelect prefix="Group" ariaLabel="Group columns by" size="sm" value={groupBy} options={groupByOptions.map(option => option.value ? option : {...option, label:'No grouping'})} onChange={changeGroupBy}/>
                  </div>
                  <Disclosure summary="More">
                    <Button variant="ghost" size="sm" onClick={resetColumnLayout}>Reset widths and order</Button>
                    <p className="crm-muted">Use the arrow controls to move columns without dragging.</p>
                    {allColumns.filter(col => !col.locked).map((col, index, movable) => <div className="crm-section-head" key={col.key}>
                      <span>{col.label}</span>
                      <div className="crm-panel-buttons">
                        <Button variant="ghost" size="sm" disabled={!index} aria-label={`Move ${col.label} column left`} onClick={() => moveColumn(col.key, -1)}><ChevronLeft size={14}/></Button>
                        <Button variant="ghost" size="sm" disabled={index === movable.length - 1} aria-label={`Move ${col.label} column right`} onClick={() => moveColumn(col.key, 1)}><ChevronRight size={14}/></Button>
                      </div>
                    </div>)}
                  </Disclosure>
                </PopoverContent>
              </Popover>}
              {!compactTools && (!isCustom || viewMode === 'calendar') && <Button variant="secondary" onClick={() => changeViewMode(viewMode === 'table' ? 'calendar' : 'table')}>
                <span className="crm-select-prefix">Show as</span> {viewMode === 'calendar' ? 'Calendar' : 'Table'} <ChevronDown size={12}/>
              </Button>}
              {(!isCustom || owner) && ownerFilter}
              <form className="crm-list-search" onSubmit={event => {event.preventDefault(); changeQuery({kind:'search'});}}>
                <input ref={searchInput} className="crm-input" type="search" value={queryText} onChange={e => setQueryText(e.target.value)}
                  placeholder={`Find a ${singular}`} aria-label={`Find a ${singular}`} />
                <button type="submit" className="crm-btn crm-btn-ghost" aria-label="Search records" disabled={loading}><Search size={14}/></button>
              </form>
              <Popover open={rulesOpen} onOpenChange={setRulesOpen}>
                <PopoverTrigger asChild>
                  <Button variant="secondary"><Filter size={13} /> Filter {ruleSet.rules.length || ''}</Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="crm-view-options crm-filter-options">
                  {rulesOpen && <DirectoryFilterBuilder
                    fields={filterFields}
                    ruleSet={ruleSet}
                    sampleRows={sampleRows}
                    recordLabel={plural.toLowerCase()}
                    currency={filterCurrency}
                    onChange={rules => changeQuery({kind:'rules', rules})}
                  />}
            {ruleSet.rules.length > 0 && !loading && !!sortedRows.length && viewMode === "table" && <Disclosure className="crm-receipt" open={showAst} onToggle={event => setShowAst(event.currentTarget.open)} summary="For developers">
              <pre className="crm-mono">{JSON.stringify(filterAst, null, 2)}</pre>
            </Disclosure>}
                  {readError && <p role="alert">{readError}</p>}
                </PopoverContent>
              </Popover>
            </div>

            {searchBase && !loading && !readError && sortedRows.length > 0 && ruleSet.rules.length > 0 && <div className="crm-panel-buttons">
              <span className="crm-help">Suggested filters</span>
              {suggestedFilters(ruleSet, filterFields, filterCurrency).map((label, index) => <span key={index} className="crm-pill crm-suggested">{label}</span>)}
              <Button style={{marginInlineStart:'auto'}} variant="secondary" onClick={() => setRulesOpen(true)}>Edit filters</Button>
              <Button variant="secondary" disabled={loading} onClick={() => changeQuery({kind:'rules', rules:ruleSet})}>Apply filters</Button>
            </div>}
          </section>

          {recordGroups && <Notice title={`Showing loaded ${plural.toLowerCase()}.`}
            action={<Button variant="secondary" disabled={exportingCsv || (!sortedRows.length && !truncated)} onClick={() => void handleExportAllMatchingCsv()}>{exportingCsv ? 'Exporting…' : 'Export all matching (CSV)'}</Button>}>
            Groups summarize the {sortedRows.length} shown of {rows.length} loaded rows. Use Export all matching to download every matching record.
          </Notice>}
          {exportError && (
            <div className="crm-subtle-banner crm-read-notice" role="alert">
              <TriangleAlert size={15} color="var(--ds-warning)" aria-hidden="true" />
              <span>{exportError}</span>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setExportError(null)} aria-label="Dismiss export error">
                <X size={13} />
              </button>
            </div>
          )}
          {bulkNotice && (
            <div className="crm-subtle-banner" role="status">
              <span>{bulkNotice}</span>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setBulkNotice(null)} aria-label="Dismiss bulk status">
                <X size={13} />
              </button>
            </div>
          )}
          {(companyChange || patchResults.length > 0) && <SidePanel
            title={companyChange ? `Change ${selectedRows.length} ${selectedRows.length === 1 ? 'company' : 'companies'}` : 'Update results'}
            onClose={closeChange} footer={<div className="crm-panel-buttons">
              {companyChange && <Button variant={patchResults.length ? 'secondary' : 'ink'} disabled={paused || bulkBusy || patchResults.length > 0 || !selectedRows.length ||
                (companyChange === 'owner' ? companyOwner?.trim() === '' : companyChange === 'type' && !bulkStatusVal)}
                onClick={() => {
                  const ids = selectedRows.map(row => String(row.id));
                  if (companyChange === 'enrich') void runBulkEnrich();
                  else if (companyChange === 'owner') void runBulkPatch({owner_id:companyOwner?.trim() ?? null}, companyOwner === null ? 'Remove owner' : 'Assign owner', ids);
                  else void runBulkPatch({lifecycle_stage:bulkStatusVal}, 'Lifecycle update', ids);
                }}>Apply to {selectedRows.length} {selectedRows.length === 1 ? 'company' : 'companies'}</Button>}
              <Button variant="secondary" disabled={bulkBusy} onClick={closeChange}>Cancel</Button>
            </div>}>
            {recovery}
            {companyChange && <>
              <dl className="crm-plain-facts crm-selection-facts"><dt>Selected</dt><dd>{selectedRows.length} {selectedRows.length === 1 ? 'company' : 'companies'}</dd>
                <dt>Scope</dt><dd>Selected visible rows</dd></dl>
              <label className="crm-form-field"><span className="crm-form-label">What to change</span>
                <CrmSelect ariaLabel="What to change" value={companyChange} disabled={bulkBusy || patchResults.length > 0}
                  options={[{value:'owner',label:'Owner'},{value:'type',label:'Type'},{value:'enrich',label:'Fill in company details'}]}
                  onChange={value => setCompanyChange(value as typeof companyChange)} />
              </label>
              {companyChange === 'owner' && <label className="crm-form-field"><span className="crm-bulk-owner-label">Owner</span>
                <CrmSelect ariaLabel="Owner for selected records" disabled={bulkBusy || patchResults.length > 0}
                  value={customOwner ? 'custom' : companyOwner === null ? 'none' : companyOwner ? 'id:' + companyOwner : ''}
                  options={[...ownerOptions.map(({value,label}) => ({value:'id:' + value, label})),
                    {value:'none',label:'No owner'}, {value:'custom',label:'Other owner…'}]}
                  onChange={value => {
                    setCustomOwner(value === 'custom');
                    setCompanyOwner(value === 'none' ? null : value === 'custom' ? '' : value.slice(3));
                  }} placeholder="Choose an owner"/>
              </label>}
              {companyChange === 'owner' && customOwner && <input className="crm-input" aria-label="Owner identifier"
                disabled={bulkBusy || patchResults.length > 0} value={companyOwner ?? ''} onChange={event => setCompanyOwner(event.target.value)} />}
              {companyChange !== 'type' && <Button variant="secondary" disabled={bulkBusy || patchResults.length > 0} onClick={() => setCompanyChange('type')}>Change type</Button>}
              {companyChange === 'type' && <CrmSelect ariaLabel="Bulk lifecycle stage" value={bulkStatusVal}
                disabled={bulkBusy || patchResults.length > 0} options={BULK_LIFECYCLE_OPTIONS} onChange={setBulkStatusVal}/>}
              {companyChange !== 'enrich' && <Button variant="secondary" disabled={bulkBusy || patchResults.length > 0} onClick={() => setCompanyChange('enrich')}>Fill in company details</Button>}
            </>}
            {patchResults.length > 0 && <>

              <div className="crm-work-table"><table className="crm-table"><thead><tr><th>{formatHumanLabel(activeSlug)}</th><th>Result</th></tr></thead>
                <tbody>{patchResults.map(({title,result}, index) => <tr key={index}><td>{title}</td><td><span className={result === 'Updated' ? 'crm-result-ok' : 'crm-result-error'}>{result}</span></td></tr>)}</tbody>
              </table></div>
            </>}
          </SidePanel>}
          {bulkRooms.length > 0 && <SidePanel title="Create buyer room links" onClose={() => setBulkRooms([])}
            footer={<div className="crm-panel-buttons">
              {bulkRooms.find((r) => r.url)?.url && <a className="crm-btn" href={bulkRooms.find((r) => r.url)!.url!} target="_blank" rel="noreferrer">Open first room</a>}
              <Button variant="secondary" onClick={() => setBulkRooms([])}>Done</Button>
            </div>}>
            {recovery}
            {bulkRooms.some(room => room.url) && <Notice warning title="Share each link only with the intended buyer.">
              <BuyerLinkAccess bulk />
            </Notice>}
            <p>CRM issues links for up to the first 5 selected {activeSlug === 'company' ? 'companies' : 'deals'} with an eligible open quote. Records without a draft quote are skipped without modifying deal values.</p>
            <div className="crm-work-table"><table className="crm-table" aria-label="Room results" style={{overflowWrap:'anywhere'}}>
              <thead><tr><th scope="col">{activeSlug === 'company' ? 'Company' : 'Deal'}</th><th scope="col">Result</th></tr></thead>
              <tbody>{bulkRooms.map(({id, title, url, reason, expiry}) => <tr key={id}>
                <td>{title}{url && <p className="crm-help">{expiry ? 'Expires ' + expiry : 'Expiry date unavailable'}</p>}</td>
                <td style={{width:'55%'}}>{url ? (
                  <span className="crm-panel-buttons">
                    <Button variant="secondary" size="sm" onClick={() => void navigator.clipboard.writeText(url)
                      .then(() => setBulkNotice(`Copied the buyer room link for ${title}.`))
                      .catch(() => setBulkNotice(`Could not copy the link for ${title}. You can still open it.`))}>Copy link</Button>
                    <a className="crm-btn crm-btn-sm" href={url} target="_blank" rel="noreferrer">Open</a>
                  </span>
                ) : <span className="crm-result-error">{reason ?? 'Could not create. Check the record before trying again.'}</span>}</td>
              </tr>)}</tbody>
            </table></div>
          </SidePanel>}

          {selectedIds.length > 0 && (
            <div className="crm-bulk-bar" role="region" aria-label="Bulk record actions">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <span>{selectedRows.length} selected{selectedRows.length !== selectedIds.length
                  ? ` · ${selectedIds.length - selectedRows.length} outside this view` : ''}</span>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  disabled={bulkBusy}
                  onClick={() => {
                    setSelectedIds([]);
                    setArchiveReview(null);
                  }}
                >
                  Clear
                </button>
              </div>

              <div className="crm-panel-buttons" aria-label="Actions for selected records">
                {activeSlug === 'company' ?
                  <Popover open={ownerMenu} onOpenChange={setOwnerMenu}>
                    <PopoverTrigger asChild><Button variant="secondary" size="sm" disabled={bulkBusy}>Owner <ChevronDown size={12}/></Button></PopoverTrigger>
                    <PopoverContent align="start" className="crm-view-options crm-deal-menu">
                      {[...ownerOptions, {value:null, label:'No owner'}].map(({value,label}) =>
                        <Button key={value ?? 'no-owner'} variant="ghost" onClick={() => {
                          setOwnerMenu(false);
                          setCompanyOwner(value);
                          setCustomOwner(false);
                          setCompanyChange('owner');
                        }}>{label}</Button>)}
                      {!ownerOptions.length && <Button variant="ghost" onClick={() => {
                        setOwnerMenu(false);
                        setCustomOwner(true);
                        setCompanyChange('owner');
                      }}>Other owner…</Button>}
                    </PopoverContent>
                  </Popover> :
                <Popover>
                  <PopoverTrigger asChild><Button variant="secondary" size="sm" disabled={bulkBusy}>Owner</Button></PopoverTrigger>
                  <PopoverContent align="end" className="crm-view-options">
                    {ownerOptions.length > 0 && <CrmSelect ariaLabel="Owner for selected records" size="sm"
                      value={bulkOwner} options={ownerOptions}
                      onChange={setBulkOwner} placeholder="Choose an owner"/>}
                <form
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!bulkOwner.trim()) return;
                    void runBulkPatch({ owner_id: bulkOwner.trim() }, 'Assign owner');
                  }}
                >
                  <Disclosure summary="For developers">
                  <input
                    className="crm-input"
                    style={{ minHeight: 'var(--crm-ctrl-sm)', width: '8.5rem', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                    placeholder="Account identifier"
                    aria-label="Owner identifier"
                    value={bulkOwner}
                    onChange={(e) => setBulkOwner(e.target.value)}
                  />
                  </Disclosure>
                  <button type="submit" className="crm-btn crm-btn-sm" disabled={paused || bulkBusy || !bulkOwner.trim()}>
                    <UserCheck size={12} /> Assign
                  </button>
                </form>
                  </PopoverContent>
                </Popover>}
                {activeSlug === 'company' && <Button variant="secondary" size="sm" disabled={bulkBusy} onClick={() => setCompanyChange('type')}>Lifecycle</Button>}
                {eligibleLists.length > 0 && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy} onClick={() => setBulkReview({
                      title: `Add ${selectedIds.length} ${selectedIds.length === 1 ? singular : plural.toLowerCase()} to a list`,
                      description: '', list: true,
                      confirm: 'Add to list', entries: previewSelectedRows().map((entry, index) => ({...entry, company: String(selectedRows[index]?.company_name ?? '—')})),
                    })}>
                      Add to list
                    </button>
                  </div>
                )}

                {(activeSlug === 'company' || activeSlug === 'deal') && (
                  <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy || !selectedRows.length} onClick={() => setBulkReview({
                    title: 'Create buyer room links?',
                    description: `Create rooms for up to five selected records with an existing open quote. Records without a quote or already closed are skipped without changing deal values. ${buyerRoomChanges} Anyone with a link can read the quote and may be able to view shared files, sign and pay.`,
                    confirm: 'Create links',
                    entries: previewSelectedRows(5),
                    submit: runBulkCreateAbmRooms,
                  })}>
                    Create buyer rooms
                  </button>
                )}
                {(activeSlug === 'company' || activeSlug === 'person') &&
                  <Button variant="secondary" size="sm" disabled={paused || bulkBusy} onClick={() => activeSlug === 'company' ? setCompanyChange('enrich') : void runBulkEnrich()}>Fill missing details</Button>}
                {activeSlug === 'person' && (
                  <button type="button" className="crm-btn crm-btn-sm"
                    disabled={bulkBusy || !selectedRows.length || !sequenceTemplates.length} onClick={() => {
                      setReviewSender('');
                      setPlan(null);
                      setBulkReview({
                        title: 'Enroll selected people', sequence:true,
                        enrollmentSelection: selectedRows.map(row => String(row.id)),
                        description: '', confirm: 'Enroll',
                        entries: previewSelectedRows(50).map((entry,index) => {
                          const person = selectedRows[index]!;
                          const reason = person.consent_state != null && cadenceSkipReason(person);
                          return {...entry, detail:reason ? SKIP_LABELS[reason] : undefined};
                        }),
                      });
                    }}>
                    Add to sequence
                  </button>
                )}

                <Popover>
                  <PopoverTrigger asChild><Button variant="secondary" size="sm" disabled={bulkBusy}>More</Button></PopoverTrigger>
                  <PopoverContent align="end" className="crm-view-options crm-bulk-options">


                {(activeSlug === 'company' || activeSlug === 'person') && (
                  <>
                    <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy || !selectedRows.length} onClick={() => setBulkReview({
                      title: 'Queue reply drafts', draftIndex: 0,
                      description: 'Drafts wait for approval in Today. CRM uses up to the first 10 selected, loaded rows.',
                      confirm: `Queue ${Math.min(10, selectedRows.length)} ${selectedRows.length === 1 ? 'draft' : 'drafts'}`,
                      entries: previewSelectedRows(10).map((row, index) => ({...row, company: String(selectedRows[index]?.company_name ?? (activeSlug === 'company' ? row.title : 'Unavailable')), detail: bulkDraftText(row.title)})),
                      submit: runBulkQueueTodayDrafts,
                    })}>
                      Queue drafts
                    </button>
                  </>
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
                      onClick={() => setBulkReview({
                        title: 'Change email consent', field: 'consent_state',
                        description: `Set consent to ${formatHumanLabel(bulkStatusVal)}. Email still depends on consent, suppression, and mailbox checks.`,
                        confirm: 'Update consent',
                        entries: previewSelectedRows(),
                        submit: () => runBulkPatch({consent_state:bulkStatusVal}, 'Consent update', selectedRows.map(row => String(row.id))),
                      })}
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
                      const sender = mailboxId ? mailboxes.find(box => box.id === mailboxId) : mailboxes[0];
                      if (!sender) {
                        setBulkNotice('Select an active sending mailbox before starting a sequence.');
                        return;
                      }
                      setBulkReview({
                        title: sequenceTemplate ? 'Start this sequence?' : 'Enroll on hold?',
                        automaticTemplate: !!sequenceTemplate,
                        enrollmentSelection: selectedRows.map(row => String(row.id)),
                        description: sequenceTemplate
                          ? `${sequenceTemplate.name} will use ${sender.email_address} for eligible people. The first email may send immediately.`
                          : `All steps from ${sender.email_address} will stay on hold. Each email needs separate authorization outside this screen.`,
                        confirm: sequenceTemplate ? 'Start sequence' : 'Enroll on hold',
                        entries: previewSelectedRows(),
                        submit: () => runBulkEnroll(selectedRows.map(row => String(row.id)), sender.id),
                      });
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
                        stays on hold until separately authorized outside this screen.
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
                      onClick={() => setBulkReview({
                        ...outcomeReview(sortedRows.map(row => ({id:String(row.id), title:recordDisplayTitle(activeSlug, row)})), selectedIds),
                        field: 'status',
                        description: 'The pipeline stage stays the same.',
                        confirm: 'Change outcome',
                      })}
                    >
                      Apply
                    </button>
                  </div>
                )}

                  </PopoverContent>
                </Popover>
                <Button variant="secondary" size="sm" disabled={bulkBusy || exportingCsv || !selectedRows.length}
                  onClick={() => handleExportRowsCsv(selectedRows, 'selected')}>
                  Export selected ({selectedRows.length})
                </Button>
                <Button variant="secondary" size="sm" disabled={bulkBusy || loading || paused || Boolean(readError || throttled) || !archiveTargets.length}
                  onClick={() => setArchiveReview(archiveTargets)}>
                  Archive
                </Button>
              </div>
              {bulkReview && <SidePanel title={bulkReview.title} onClose={() => {if (!bulkBusy) setBulkReview(null);}}
                footer={inlineBulkActions ? undefined : bulkActions}>
                  {recovery}
                  {bulkReview.list ? <>
                    {selectedIds.length !== bulkReview.entries.length && <Notice title="Some selected records are outside this view.">Clear the selection and select visible records before adding them.</Notice>}
                    <div className="crm-work-table"><table className="crm-table">
                      <thead><tr><th>Selected {singular.toLowerCase()}</th>{activeSlug !== 'company' && <th>Company</th>}</tr></thead>
                      <tbody>{bulkReview.entries.map(entry => <tr key={entry.id}>
                        <td>{entry.title}</td>{activeSlug !== 'company' && <td>{entry.company}</td>}
                      </tr>)}</tbody>
                    </table></div>
                    <span className="crm-form-label crm-list-label">List</span>
                    <CrmSelect ariaLabel="List" value={targetList?.value ?? ''} options={eligibleListOptions} onChange={setBulkListSlug}/>
                  </> : bulkReview.sequence ? <>
                    <dl className="crm-plain-facts">
                      <dt>Selected</dt><dd>{bulkReview.entries.map(entry => entry.title).join(', ')}</dd>
                      <dt>Sequence</dt><dd>{enrollment?.template_name ?? sequenceTemplate?.name ?? 'Not chosen'}</dd>
                      <dt>Mailbox</dt><dd>{reviewSender ? mailboxOptions.find(option => option.value === reviewSender)?.label || 'Not chosen' : 'Available mailboxes'}</dd>
                    </dl>
                    <Notice title="Starting a sequence can send email."/>
                    <p className="crm-muted">The first email may send immediately to up to 50 eligible people. You cannot review individual emails here.</p>
                    <div className="crm-form-field"><span>Send from</span>
                    <CrmSelect ariaLabel="Send from" value={reviewSender ? 'one' : 'many'}
                      options={[{value:'many', label:'Use available mailboxes'}, {value:'one',label:'One mailbox'}]}
                      onChange={mode => setReviewSender(mode === 'one' ? 'choose' : '')}/></div>
                    <div className="crm-form-field"><span>Choose sequence</span>
                    <CrmSelect ariaLabel="Choose sequence" value={sequenceSlug} options={sequenceTemplateOptions.slice(1)} onChange={setSequenceSlug}/></div>
                    {reviewSender && <>
                      <div className="crm-form-field"><span>Choose mailbox</span>
                      <CrmSelect ariaLabel="Choose mailbox" value={reviewSender}
                        options={[{value:'choose',label:'Choose mailbox'}, ...mailboxOptions]} onChange={setReviewSender}/></div>
                      {!mailboxOptions.length && <p>No active mailbox is available.</p>}
                    </>}
                    {currentPlan?.error ? <p role="alert">{currentPlan.error}</p> : sequenceTemplate && !enrollment && reviewSender !== 'choose' ?
                      <p role="status">Checking eligibility…</p> : null}
                    {selectedIds.length > bulkReview.entries.length && <p>{selectedIds.length - bulkReview.entries.length} outside this batch will be skipped.</p>}
                    {!!enrollment?.skipped.length && <div role="status">
                      <strong>{enrollment.skipped.length} skipped</strong>
                      <ul>{enrollment.skipped.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
                    </div>}
                  </> : bulkReview.field ? <>
                    {bulkReview.field === 'consent_state' ? <dl className="crm-plain-facts">
                      <dt>Selected</dt><dd>{bulkReview.entries.length} {bulkReview.entries.length === 1 ? 'person' : 'people'}</dd>
                      <dt>People</dt><dd>{bulkReview.entries.map(entry => entry.title).join(', ')}</dd>
                    </dl> : <div className="crm-work-table"><table className="crm-table">
                      <thead><tr><th>Selected deal</th><th>Outcome now</th></tr></thead>
                      <tbody>{bulkReview.entries.map(entry => {
                        const row = selectedRows.find(item => item.id === entry.id);
                        const value = row?.[bulkReview.field!];
                        return <tr key={entry.id}><td>{entry.title}</td><td>{value ? formatHumanLabel(String(value)) : '—'}</td></tr>;
                      })}</tbody>
                    </table></div>}
                    <span className={bulkReview.field === 'consent_state' ? 'crm-form-label' : undefined}>{bulkReview.field === 'status' ? 'Outcome' : 'Email consent'}</span>
                    <CrmSelect ariaLabel={bulkReview.field === 'status' ? 'New outcome' : 'New consent'}
                      options={bulkReview.field === 'status' ? BULK_DEAL_STATUS_OPTIONS : BULK_CONSENT_OPTIONS}
                      value={bulkStatusVal} onChange={setBulkStatusVal}/>
                     {bulkReview.field === 'status' ? <p>The pipeline stage stays the same.</p> :
                      <Notice title={bulkStatusVal === 'withdrawn' ? 'This stops future sequence email.' : 'This changes email consent.'}>
                        Applies to everyone selected. Suppression and mailbox checks still apply.
                      </Notice>}
                    {bulkReview.field === 'consent_state' && <p className="crm-help">Review any failed updates before sending to these contacts.</p>}
                  </> : bulkReview.draftIndex !== undefined ? <>
                    <Notice title="Drafts wait for approval in Today."/>
                    <p className="crm-muted" style={{fontSize:13}}>CRM uses up to the first 10 selected, loaded rows.</p>
                  </> : <p>{bulkReview.description}</p>}
                  {bulkReview.draftIndex !== undefined ? <>
                    <div className="crm-work-table"><table className="crm-table"><thead><tr><th>Buyer</th><th>Company</th></tr></thead>
                      <tbody>{bulkReview.entries.map((entry, index) => <tr key={entry.id}>
                        <td><button type="button" className="crm-draft-buyer" aria-pressed={bulkReview.draftIndex === index}
                          aria-label={'Preview draft for ' + entry.title} onClick={() => setBulkReview({...bulkReview, draftIndex:index})}>
                          {activeSlug === 'company' ? 'Company record' : entry.title}
                        </button></td><td>{entry.company}</td>
                      </tr>)}</tbody>
                    </table></div>
                    <div aria-live="polite">
                      <span className="crm-form-label">Example draft · {bulkReview.entries[bulkReview.draftIndex]?.title}</span>
                      <p className="crm-bulk-draft">{bulkReview.entries[bulkReview.draftIndex]?.detail}</p>
                    </div>
                  </> : bulkReview.field || bulkReview.list || bulkReview.sequence ? null : <ul className="crm-bulk-review-list">{bulkReview.entries.map(entry => <li key={entry.id}>
                    <strong>{entry.title}</strong>
                    {entry.detail && <p className="crm-bulk-draft">{entry.detail}</p>}
                  </li>)}</ul>}
                  {(bulkReview.sequence || bulkReview.automaticTemplate) && (
                    <label className="crm-checkbox-label">
                      <Checkbox
                        disabled={bulkBusy || (bulkReview.sequence && !enrollment?.ids.length)}
                        checked={automaticConfirmed}
                        onCheckedChange={checked => setConfirmedPreview(checked === true ? automaticPreview : null)}
                      />
                      Send this sequence automatically without asking me to approve each email.
                    </label>
                  )}
                  {inlineBulkActions && bulkActions}
              </SidePanel>}
              {archiveMatches && <Dialog open onOpenChange={open => {if (!open && !bulkBusy) setArchiveReview(null);}}>
                <DialogContent>
                  <DialogTitle>Archive {archiveReview.length === 1
                    ? archiveReview[0]!.title : archiveReview.length + ' ' + plural.toLowerCase()}?</DialogTitle>
                  <DialogDescription>{archiveReview.length === 1
                    ? 'It leaves active lists, pipeline and search. Its history is kept, and you can bring it back from Archived.'
                    : <>{archiveReview.map(row => row.title).join(', ')} will move to Archived. Their history is kept. You can restore them in CRM settings.</>}</DialogDescription>
                  <DialogFooter>
                    <Button variant="secondary" disabled={bulkBusy} onClick={() => setArchiveReview(null)}>Cancel</Button>
                    <Button variant="ink" disabled={bulkBusy || loading} onClick={runBulkArchive}>{bulkBusy ? 'Archiving…' : archiveReview.length === 1 ? 'Archive' : `Archive ${archiveReview.length} ${plural.toLowerCase()}`}</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>}
            </div>
          )}

          {throttled && (
            <div className="crm-subtle-banner crm-read-notice" role="alert">
              <TriangleAlert size={15} color="var(--ds-warning)" aria-hidden="true" />
              <span><strong>CRM is receiving too many requests.</strong> Wait a moment before refreshing this list.{rows.length > 0 && ' Showing previous results.'}</span>
              <Button variant="secondary" disabled={Boolean(retryAt) || loading}
                onClick={() => throttled === 'search' ? changeQuery({kind:'search'}) :
                  void runQuery(filterAst, { sort: lastSort.current, limit: lastLimit.current })}>
                Refresh
              </Button>
            </div>
          )}
          {throttled && !rows.length ? null : readError ? (
            <EmptyState icon={<TriangleAlert/>} title={readError === 'Could not load these records.' ? plural + ' did not load' : readError}
              description={<span className="crm-record-message">Your records are safe. We could not reach CRM just now.</span>} primaryLabel="Try again" onPrimary={() => void runQuery(filterAst, {sort: lastSort.current, limit: lastLimit.current})} />
          ) : !loading && sortedRows.length === 0 ? (
            searchBase ?
              <EmptyState icon={<Search aria-hidden="true" />} title={activeSlug === 'company' ? 'No company matches' : 'No matching records'}
                description={<span className="crm-record-message">Check the spelling, or remove a filter.</span>} secondaryLabel="Clear search" onSecondary={() => changeQuery({kind:'clearSearch'})}
                primaryLabel={searchBase.rules.rules.length || category || owner || motionLaneFilter !== 'all' ? 'Clear filters' : undefined}
                onPrimary={() => changeQuery({kind:'clear'})} /> :
            ruleSet.rules.length || activeViewSlug || category || owner || queryText || motionLaneFilter !== 'all' ?
              <EmptyState title="No matching records" primaryLabel="Clear filters" onPrimary={() => changeQuery({kind:'clear'})} /> :
              <EmptyState icon={activeSlug === "company" ? <BookUser/> : undefined} title={`Add your first ${plural.toLowerCase()}`} description="Bring them from a file or add them one by one."
                primaryLabel={allowNew ? `New ${singular}` : undefined} onPrimary={allowNew ? () => setCreateOpen(true) : undefined} secondaryLabel="Import a file" onSecondary={() => showTask('import')} />
          ) : viewMode === 'calendar' ? (
            <DirectoryCalendarView
              expandedDay={expandedDay}
              setExpandedDay={setExpandedDay}
              objectSlug={activeSlug}
              rows={sortedRows}
              dateFields={calendarFields}
              loading={loading}
              truncated={truncated}
            />
          ) : (
            <div ref={grid} className="crm-table-bleed" data-fitted={fitted} data-stacked={stacked}>
              <datalist id="crm-owner-options">{ownerOptions.map(({value,label}) =>
                <option key={value} value={label}/>)}</datalist>
              <table
                className="crm-table"
                aria-busy={loading || undefined}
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
                    <th className="crm-select-all" style={{ width: '2.25rem' }}>
                      <Checkbox
                        aria-label={`Select all ${activeSlug}`}
                        checked={allSelected}
                        disabled={loading}
                        onCheckedChange={toggleSelectAll}
                      />
                    </th>
                    {tableColumns.map(renderSortHeader)}
                    {isCustom && <th aria-label="Quick look"/>}
                  </tr>
                </thead>
                {!loading && recordGroups ? (
                  recordGroups.map((group) => {
                    const collapsed = collapsedGroups.includes(group.value);
                    return (
                      <tbody key={group.value} className="crm-group">
                        <tr className="crm-group-row">
                          <td colSpan={tableColumns.length + (isCustom ? 2 : 1)}>
                            <button
                              type="button"
                              className="crm-group-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => toggleGroup(group.value)}
                            >
                              {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                              <span className="crm-group-name">{groupBy === 'owner_id' ? recordOwnerLabel(group.value, group.rows[0]?.owner_name) : groupBy === 'lifecycle_stage' ? filterLabels[group.value] ?? group.label : group.label} · {group.rows.length} shown</span>
                              {activeSlug === 'deal' && (
                                <span className="crm-group-total crm-num">{pipelineSum(group.rows, 'amount_cents')}</span>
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
                      ? Array.from({length:9}, (_, index) => index).map((idx) => (
                          <tr key={`skel-${idx}`} aria-hidden="true">
                            <td colSpan={tableColumns.length + (isCustom ? 2 : 1)}>
                              <div className="crm-directory-loading">
                                <span/><span style={{width: `${50 + (idx * 17) % 50}%`}}/><span/><span/>
                              </div>
                            </td>
                          </tr>
                        ))
                      : sortedRows.map(renderRecordRow)}
                  </tbody>
                )}
              </table>
              <div className="crm-table-footer">
                <span role={loading ? 'status' : undefined}>{loading ? '' : activeSlug === 'company' ? `1 to ${sortedRows.length} of ${rows.length} loaded · Filters use loaded companies` : `${sortedRows.length} shown, ${rows.length} loaded`}</span>
                {!loading && activeSlug === 'deal' && <>
                  {excludedDeals > 0 && <span>{excludedDeals} excluded from totals (missing amount or currency)</span>}
                  {totals.map(total => {
                    const money = (value: number) => formatCurrencyCents(value, total.currency);
                    return <span key={total.currency} title={total.currency + ' · Average ' + money(total.avgAmountCents)}>
                      {total.count} {total.count === 1 ? 'deal' : 'deals'}, {money(total.totalAmountCents)}, expected {money(total.weightedPipelineCents)}
                    </span>;
                  })}
                </>}
                {!loading && (nextCursor != null || (truncated && lastLimit.current < SUMMARY_LIMIT)) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={loadingMore}
                    onClick={() => (nextCursor != null ? void loadMoreRows() : changeQuery({ kind: 'more' }))}
                  >
                    {loadingMore ? 'Loading more…' : 'Load more'}
                  </Button>
                )}
              </div>
            </div>
          )}

          {editingCell?.field === 'owner_id' && <div className="crm-owner-hint">
            <span>Editing the owner of {recordDisplayTitle(activeSlug, rows.find(row => String(row.id) === editingCell.recordId) ?? {})}</span>
            <span>Enter to save · Esc to cancel</span>
          </div>}
          {!readError && (activeSlug === 'company' || activeSlug === 'person') && (
            <AutoCaptureQueueCard compact directory open={captureOpen} onOpenChange={setCaptureOpen} onAccepted={() => void runQuery(filterAst)} />
          )}

          {healthRecord && <SidePanel title={healthRecord.title} onClose={() => setHealthRecord(null)}
            footer={<Button variant="secondary" onClick={() => setHealthRecord(null)}>Close</Button>}>
            {recovery}
            <RelationshipHealthCard objectSlug="company" recordId={healthRecord.id} owner={healthRecord.owner}/>
            <Link className="crm-btn" style={{width:'100%'}} href={'/records/company/' + encodeURIComponent(healthRecord.id)}>Open record</Link>
          </SidePanel>}
          {companyEdit && activeObject && <EditRecordDialog open slug="company" objectMeta={activeObject}
            record={companyEdit} ownerOptions={ownerOptions}
            onClose={() => setCompanyEdit(null)}
            onSaved={record => setRows(previous => previous.map(row => row.id === record.id ? mergeRecordFields(row, record) : row))}/>}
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
            const previewOwner = previewDraft?.owner_id;
            const previewOwnerLabel = previewOwner && previewOwner === editStart?.owner_id
              ? ownerDisplay(previewRow).label : 'Assigned owner';
            const previewOwnerEntry = previewOwner && previewOwner === editStart?.owner_id
              ? previewOwnerLabel : ownerNames.get(previewOwner ?? '') ?? previewOwner ?? '';
            const customVals = (previewRow.values_json as Record<string, unknown> | undefined) ?? {};
            const previewDealStageSlugs =
              pipelineStages[String(previewRow.pipeline_slug ?? '')] ??
              (stageSlugs.length > 0 ? stageSlugs : [...FALLBACK_DEAL_STAGE_SLUGS]);
            const previewDealStageOptions = withCurrentSelectOption(
              previewDealStageSlugs.map((slug) => ({ value: slug, label: formatHumanLabel(slug) })),
              previewDraft?.stage_slug ?? String(previewRow.stage_slug ?? ''),
            );

            const askButton = (
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      onClick={() => {
                        closePreview();
                        dispatchRevenueAgentAsk({
                          question: `Summarize ${pTitle}, key risks, and recommended next step.`,
                          routeContext: `/directory/${activeSlug}`,
                          recordObjectSlug: activeSlug,
                          recordId: pId,
                          recordTitle: pTitle,
                        });
                      }}
                    >
                      <span>Ask</span>
                    </button>
            );
            return (
              <SidePanel title={isCustom && previewEditMode ? 'Edit ' + pTitle : pTitle} recordKey={pId}
                onClose={() => {if (!previewSaving) closePreview();}} footer={previewEditMode ? undefined :
                <div className="crm-panel-buttons">
                    {!isCustom &&
                    <Link href={pHref} className="crm-btn crm-btn-primary crm-btn-sm" style={{ flex: 1 }}>
                      <span>{activeSlug === 'company' ? 'Open company' : 'Open record'}</span>
                    </Link>}
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      aria-pressed={previewEditMode}
                      disabled={previewSaving || changingQuery || (activeSlug === 'company' && previewCompany?.id !== pId)}
                      title={activeSlug === 'company' ? 'Edit company details' : 'Edit (E)'}
                      style={
                        previewEditMode
                          ? {
                              borderColor: 'color-mix(in srgb, var(--ds-brand) 42%, transparent)',
                              backgroundColor: 'color-mix(in srgb, var(--ds-brand) 10%, var(--ds-card))',
                              color: 'var(--ds-brand)',
                            }
                          : undefined
                      }
                      onClick={() => {
                        if (previewEditMode) {
                          if (mayDiscard()) exitPreviewEdit();
                        } else {
                          if (activeSlug === 'company') {
                            if (previewCompany?.id !== pId || !mayDiscard()) return;
                            setPreviewRecordId(null);
                            setCompanyEdit(previewCompany);
                          } else openPreviewEdit(previewRow);
                        }
                      }}
                    >
                      <span>{previewEditMode ? 'Discard' : 'Edit'}</span>
                    </button>
                    {isCustom ? <Button variant="secondary" onClick={closePreview}>Close</Button> : askButton}
                </div>
              }>
                {recovery}
                <div className="crm-list-controls">
                  {previewIndex < 0 && <p role="status">This record no longer matches the current filters.</p>}
                  {!isCustom && previewIndex >= 0 && <><div className="crm-panel-buttons">
                    <span className="crm-muted" style={{marginRight:'auto'}}>{previewIndex + 1} of {sortedRows.length}</span>

                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={previewSaving || !hasPrev}
                        aria-label="Previous record"
                        title="Previous record (K)"
                        onClick={() => {
                          if (hasPrev && mayDiscard()) {
                            const prevIdx = previewIndex - 1;
                            setFocusedRowIdx(prevIdx);
                            setPreviewRecordId(String(sortedRows[prevIdx]!.id));
                            exitPreviewEdit();
                          }
                        }}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={previewSaving || !hasNext}
                        aria-label="Next record"
                        title="Next record (J)"
                        onClick={() => {
                          if (hasNext && mayDiscard()) {
                            const nextIdx = previewIndex + 1;
                            setFocusedRowIdx(nextIdx);
                            setPreviewRecordId(String(sortedRows[nextIdx]!.id));
                            exitPreviewEdit();
                          }
                        }}
                      >
                        Next
                      </button>
                  </div>
                  <span className="crm-muted">{pSubtitle}</span></>
                    }
                    <section
                      aria-label={previewEditMode ? 'Quick edit record properties' : 'Key record properties'}
                      style={{ display: 'grid', gap: '0.625rem' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <h3 style={{ margin: 0, fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-muted)' }}>
                          {previewEditMode && !isCustom ? `Edit ${pTitle}` : null}
                        </h3>
                        {previewEditMode && !isCustom && (
                          <span className="crm-dim">Changes save directly to record</span>
                        )}
                      </div>

                      {previewEditMode && previewDraft ? (
                        <form className={isCustom ? "crm-record-form" : "crm-form-panel"} inert={!isCustom && previewSaving} onSubmit={handlePreviewEditSave}>
                          {previewEditError && (
                            <div className="crm-gate-callout" role="alert">
                              {previewEditError}
                            </div>
                          )}

                          {activeSlug === 'company' && (
                            <>
                              <dl className="crm-plain-facts">
                                <dt>Company</dt><dd>{pTitle}</dd>
                                <dt>Type</dt><dd>{previewRow.lifecycle_stage ? formatHumanLabel(String(previewRow.lifecycle_stage)) : 'Not known'}</dd>
                              </dl>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-co-owner`} className="crm-form-label">
                                  Owner
                                </label>
                                <CrmSelect id={`${quickEditId}-co-owner`} ariaLabel="Owner"
                                  options={withCurrentSelectOption([{value:'', label:'No owner'}, ...ownerOptions], previewDraft.owner_id, previewOwnerLabel)}
                                  value={previewDraft.owner_id}
                                  onChange={value => setPreviewDraft(d => d ? {...d, owner_id:value} : d)}/>
                                <Disclosure summary="For developers">
                                  <input className="crm-input" aria-label="Owner identifier" value={previewDraft.owner_id}
                                    onChange={e => { const value = e.target.value; setPreviewDraft(d => d ? {...d, owner_id:value} : d); }}/>
                                </Disclosure>
                              </div>
                            </>
                          )}

                          {activeSlug === 'person' && (
                            <>
                              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.625rem' }}>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-p-first`} className="crm-form-label">
                                    First name
                                  </label>
                                  <input
                                    id={`${quickEditId}-p-first`}
                                    autoFocus
                                    className="crm-input"
                                    value={previewDraft.first_name}
                                    onChange={(e) =>
                                      setPreviewDraft((d) => (d ? { ...d, first_name: e.target.value } : d))
                                    }
                                  />
                                </div>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-p-last`} className="crm-form-label">
                                    Last name
                                  </label>
                                  <input
                                    id={`${quickEditId}-p-last`}
                                    className="crm-input"
                                    value={previewDraft.last_name}
                                    onChange={(e) =>
                                      setPreviewDraft((d) => (d ? { ...d, last_name: e.target.value } : d))
                                    }
                                  />
                                </div>
                              </div>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-p-title`} className="crm-form-label">
                                  Title
                                </label>
                                <input
                                  id={`${quickEditId}-p-title`}
                                  className="crm-input"
                                  placeholder="VP of Operations"
                                  value={previewDraft.title}
                                  onChange={(e) =>
                                    setPreviewDraft((d) => (d ? { ...d, title: e.target.value } : d))
                                  }
                                />
                              </div>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-p-email`} className="crm-form-label">
                                  Work email
                                </label>
                                <input
                                  id={`${quickEditId}-p-email`}
                                  type="email"
                                  className="crm-input crm-mono"
                                  placeholder="name@example.com"
                                  value={previewDraft.primary_email_norm}
                                  onChange={(e) =>
                                    setPreviewDraft((d) =>
                                      d ? { ...d, primary_email_norm: e.target.value } : d,
                                    )
                                  }
                                />
                              </div>
                              <div style={{ display: 'grid', alignItems: 'start', gridTemplateColumns: '1fr 1fr', gap: '0.625rem' }}>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-p-consent`} className="crm-form-label">
                                    Consent
                                  </label>
                                  <CrmSelect
                                    id={`${quickEditId}-p-consent`}
                                    ariaLabel="Consent"
                                    size="sm"
                                    value={previewDraft.consent_state}
                                    placeholder="Choose consent"
                                    options={consentConflict ? BULK_CONSENT_OPTIONS : withCurrentSelectOption(
                                      BULK_CONSENT_OPTIONS,
                                      previewDraft.consent_state,
                                    )}
                                    onChange={(val) => {
                                      setPendingOptOut(val === 'withdrawn');
                                      setPreviewDraft((d) => (d ? { ...d, consent_state: val } : d));
                                    }}
                                  />
                                  {consentConflict && <p role="alert">
                                    Consent changed elsewhere to {BULK_CONSENT_OPTIONS.find(option => option.value === editStart?.consent_state)?.label ?? editStart?.consent_state}. Choose consent again before saving.
                                  </p>}
                                </div>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-p-owner`} className="crm-form-label">
                                    Owner
                                  </label>
                                  <input
                                    id={`${quickEditId}-p-owner`}
                                    className="crm-input"
                                    placeholder="Unassigned"
                                    list="crm-owner-options"
                                    value={previewOwnerEntry}
                                    onChange={event => {
                                      const owner_id = ownerIdFromEntry(event.target.value);
                                      setPreviewDraft(d => d ? { ...d, owner_id } : d);
                                    }}
                                  />
                                </div>
                              </div>
                            </>
                          )}

                          {activeSlug === 'deal' && (
                            <>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-d-title`} className="crm-form-label">
                                  Title
                                </label>
                                <input
                                  id={`${quickEditId}-d-title`}
                                  required
                                  autoFocus
                                  className="crm-input"
                                  value={previewDraft.deal_title}
                                  onChange={(e) =>
                                    setPreviewDraft((d) => (d ? { ...d, deal_title: e.target.value } : d))
                                  }
                                />
                              </div>
                              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.625rem' }}>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-d-stage`} className="crm-form-label">
                                    Stage
                                  </label>
                                  <CrmSelect
                                    id={`${quickEditId}-d-stage`}
                                    ariaLabel="Stage"
                                    size="sm"
                                    value={previewDraft.stage_slug}
                                    options={previewDealStageOptions}
                                    onChange={(val) =>
                                      setPreviewDraft((d) => (d ? { ...d, stage_slug: val } : d))
                                    }
                                  />
                                </div>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-d-status`} className="crm-form-label">
                                    Status
                                  </label>
                                  <CrmSelect
                                    id={`${quickEditId}-d-status`}
                                    ariaLabel="Status"
                                    size="sm"
                                    value={previewDraft.status}
                                    options={withCurrentSelectOption(
                                      BULK_DEAL_STATUS_OPTIONS,
                                      previewDraft.status,
                                    )}
                                    onChange={(val) =>
                                      setPreviewDraft((d) => (d ? { ...d, status: val } : d))
                                    }
                                  />
                                </div>
                              </div>
                              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.625rem' }}>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-d-amount`} className="crm-form-label">
                                    Amount ({String(previewRow.currency ?? '') || 'currency not set'})
                                  </label>
                                  <input
                                    id={`${quickEditId}-d-amount`}
                                    type="text"
                                    inputMode="decimal"
                                    className="crm-input crm-num"
                                    placeholder="48000"
                                    value={previewDraft.amount}
                                    onChange={(e) =>
                                      setPreviewDraft((d) => (d ? { ...d, amount: e.target.value } : d))
                                    }
                                  />
                                </div>
                                <div className="crm-form-field">
                                  <label htmlFor={`${quickEditId}-d-close`} className="crm-form-label">
                                    Close date
                                  </label>
                                  <input
                                    id={`${quickEditId}-d-close`}
                                    type="date"
                                    className="crm-input crm-num"
                                    value={previewDraft.close_date}
                                    onChange={(e) =>
                                      setPreviewDraft((d) => (d ? { ...d, close_date: e.target.value } : d))
                                    }
                                  />
                                </div>
                              </div>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-d-owner`} className="crm-form-label">
                                  Owner
                                </label>
                                <input
                                  id={`${quickEditId}-d-owner`}
                                  className="crm-input"
                                  placeholder="Unassigned"
                                  list="crm-owner-options"
                                  value={previewOwnerEntry}
                                  onChange={event => {
                                    const owner_id = ownerIdFromEntry(event.target.value);
                                    setPreviewDraft(d => d ? { ...d, owner_id } : d);
                                  }}
                                />
                              </div>
                            </>
                          )}

                          {isCustom && (
                            <>
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-x-name`} className="crm-form-label">
                                  Name
                                </label>
                                <input
                                  id={`${quickEditId}-x-name`}
                                  required
                                  autoFocus
                                  className="crm-input"
                                  value={previewDraft.display_name}
                                  onChange={(e) =>
                                    setPreviewDraft((d) => (d ? { ...d, display_name: e.target.value } : d))
                                  }
                                />
                              </div>
                              {customFields.map((f) => {
                                const fSlug = String(f.slug);
                                const fLabel = String(f.label ?? fSlug);
                                const fType = String(f.field_type ?? 'text');
                                const val = previewDraft.customValues[fSlug] ?? '';
                                const inputId = `${quickEditId}-x-${fSlug}`;
                                const setCustomVal = (nextVal: string) =>
                                  setPreviewDraft((d) =>
                                    d
                                      ? {
                                          ...d,
                                          customValues: { ...d.customValues, [fSlug]: nextVal },
                                        }
                                      : d,
                                  );

                                if (fType === 'select') {
                                  const opts = resolveCustomSelectOptions(f, rows, val);
                                  if (opts.length > 0) {
                                    return (
                                      <div key={fSlug} className="crm-form-field">
                                        <label htmlFor={inputId} className="crm-form-label">
                                          {fLabel}
                                        </label>
                                        <CrmSelect
                                          id={inputId}
                                          ariaLabel={fLabel}
                                          value={val}
                                          options={opts}
                                          onChange={setCustomVal}
                                        />
                                      </div>
                                    );
                                  }
                                }

                                if (fType === 'boolean') {
                                  return (
                                    <div key={fSlug} className="crm-form-field">
                                      <label htmlFor={inputId} className="crm-form-label">
                                        {fLabel}
                                      </label>
                                      <CrmSelect
                                        id={inputId}
                                        ariaLabel={fLabel}
                                        value={val}
                                        options={QUICK_EDIT_BOOLEAN_OPTIONS}
                                        onChange={setCustomVal}
                                      />
                                    </div>
                                  );
                                }

                                return (
                                  <div key={fSlug} className="crm-form-field">
                                    <label htmlFor={inputId} className="crm-form-label">
                                      {fLabel}
                                      {fType === 'money' ? ' (USD)' : ''}
                                    </label>
                                    {fType === 'money' || fType === 'date' ? (
                                      <CustomValueInput id={inputId} kind={fType} value={val} onChange={setCustomVal} />
                                    ) : <input
                                      id={inputId}
                                      type={
                                        fType === 'number'
                                            ? 'number'
                                            : fType === 'email'
                                              ? 'email'
                                              : 'text'
                                      }
                                      step={fType === 'number' ? 'any' : undefined}
                                      className={`crm-input ${fType === 'number' ? 'crm-num' : ''}`}
                                      value={val}
                                      onChange={(e) => setCustomVal(e.target.value)}
                                    />}
                                  </div>
                                );
                              })}
                              <div className="crm-form-field">
                                <label htmlFor={`${quickEditId}-x-owner`} className="crm-form-label">
                                  Owner
                                </label>
                                <CrmSelect id={`${quickEditId}-x-owner`} ariaLabel="Owner"
                                  options={[...withCurrentSelectOption([{value:'', label:'Unassigned'}, ...ownerOptions], previewDraft.owner_id, previewOwnerLabel),
                                    {value:'__manual__',label:'Enter owner ID'}]}
                                  value={manualCustomOwner ? '__manual__' : previewDraft.owner_id}
                                  onChange={value => {
                                    setManualCustomOwner(value === '__manual__');
                                    if (value !== '__manual__') setPreviewDraft(d => d ? {...d, owner_id:value} : d);
                                  }}/>
                                {manualCustomOwner && <input className="crm-input" aria-label="Owner identifier"
                                  value={previewDraft.owner_id} onChange={event => {
                                    const value = event.target.value;
                                    setPreviewDraft(d => d ? {...d,owner_id:value} : d);
                                  }}/>}
                                <label className="crm-checkbox-label">
                                  <Checkbox checked={openAfterEdit} onCheckedChange={event => setOpenAfterEdit(event === true)}/>
                                  Open after saving
                                </label>
                              </div>
                            </>
                          )}

                          <div className="crm-panel-buttons">
                            <Button type="submit" variant="ink" disabled={paused || loading || consentConflict || previewSaving}>{previewSaving ? 'Saving…' : 'Save'}</Button>
                            <Button type="button" variant="secondary" disabled={previewSaving} onClick={() => {if (mayDiscard()) exitPreviewEdit();}}>
                              {isCustom ? 'Cancel' : 'Discard'}
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <dl className={isCustom ? 'crm-plain-facts' : activeSlug === 'company' ? 'crm-plain-facts crm-bordered' : 'crm-dl'}>
                        {activeSlug === 'company' && (
                          <>
                            <dt>Type</dt><dd>{previewRow.lifecycle_stage ? formatHumanLabel(String(previewRow.lifecycle_stage)) : 'Not known'}</dd>
                            <dt>Owner</dt><dd>{recordOwnerLabel(previewRow.owner_id, previewRow.owner_name)}</dd>
                            <dt>Bought, 12 months</dt><dd>{previewRow.purchases_12m_cents == null || !previewRow.currency ? 'Not known' : formatCurrencyCents(Number(previewRow.purchases_12m_cents), String(previewRow.currency))}</dd>
                            <dt>Open deals</dt><dd>{previewRow.open_deal_cents == null || !previewRow.currency ? 'Not known' : formatCurrencyCents(Number(previewRow.open_deal_cents), String(previewRow.currency))}</dd>
                            <dt>Last contact</dt><dd>{previewRow.last_contacted_at ? formatWorkDate(previewRow.last_contacted_at) : 'Not known'}</dd>
                            <dt>Industry</dt><dd>{String(previewRow.industry || 'Not known')}</dd>
                          </>
                        )}

                        {activeSlug === 'person' && (
                          <>
                            <dt>Title</dt>
                            <dd>{String(previewRow.title ?? '-')}</dd>
                            <dt>Email</dt>
                            <dd className="crm-mono crm-dl-nowrap">{String(previewRow.primary_email_norm ?? '-')}</dd>
                            <dt>Warmth</dt>
                            <dd className="crm-num">
                                {Number(previewRow.relationship_score ?? previewGrade.score)}/100 · {previewGrade.warmth}
                            </dd>
                            <dt>Consent</dt>
                            <dd>
                                {formatHumanLabel(String(previewRow.consent_state ?? 'unknown'))}
                            </dd>
                            <dt>Connected to</dt>
                            <dd>
                              <Teammate row={previewRow} />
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
                                {formatHumanLabel(String(previewRow.stage_slug ?? ''))}
                            </dd>
                            <dt>Status</dt>
                            <dd>
                                {formatHumanLabel(String(previewRow.status ?? 'open'))}
                            </dd>
                            <dt>Amount</dt>
                            <dd className="crm-num" style={{ fontWeight: 600 }}>
                              {previewRow.amount_cents == null ? 'No amount' : formatCurrencyCents(
                                Number(previewRow.amount_cents),
                                String(previewRow.currency ?? ''),
                              )}
                            </dd>
                            {Boolean(previewRow.probability_bps) && (
                              <>
                                <dt>Win prob.</dt>
                                <dd className="crm-num">
                                  {percentFromBps(Number(previewRow.probability_bps))}%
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
                                    {String(previewRow.days_in_stage)}d{previewRow.is_rotting ? ' · at risk' : ''}
                                </dd>
                              </>
                            )}
                            <dt>Owner</dt>
                            <dd>
                              <Teammate row={previewRow} />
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
                                  ? formatCurrencyCents(v, rowCurrencyOf(previewRow))
                                  : v !== undefined && v !== null
                                    ? isSelect
                                      ? formatHumanLabel(String(v))
                                      : f.field_type === 'date'
                                        ? formatShortDate(String(v))
                                        : String(v)
                                    : '-';
                              return (
                                <div key={fSlug} style={{ display: 'contents' }}>
                                  <dt>{String(f.label ?? fSlug)}</dt>
                                  <dd className={isMoney || f.field_type === 'date' ? 'crm-num' : ''}>
                                    {text}
                                  </dd>
                                </div>
                              );
                            })}
                            <dt>Owner</dt>
                            <dd>
                              <Teammate row={previewRow} />
                            </dd>
                          </>
                        )}
                      </dl>
                      )}
                    </section>

                    {isCustom && !previewEditMode && <Link className="crm-btn" href={pHref}>Open record</Link>}
                    {!(isCustom && previewEditMode) && <>
                    <LatestActivity compact={isCustom} key={pId} id={pId} slug={activeSlug}
                      company={previewCompany?.id === pId ? previewCompany : null} onCompany={setPreviewCompany} edit={() => openPreviewEdit(previewRow)}
                      health={() => {if (mayDiscard()) {setPreviewRecordId(null); exitPreviewEdit(); setHealthRecord({id:pId,title:pTitle,owner:recordOwnerLabel(previewRow.owner_id,previewRow.owner_name)});}}}>
                    <Disclosure summary={isCustom ? 'More' : 'Sources and score'}>
                    {isCustom && <div className="crm-panel-buttons">{directoryActions}{askButton}</div>}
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
                          <Gauge size={13} aria-hidden="true" style={{ color: 'var(--ds-info)' }} />
                          Fit &amp; Momentum
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                          <span className="crm-num" style={{ fontWeight: 600 }}>
                            Grade {previewGrade.grade} · {previewGrade.score}/100
                          </span>
                          <span className="crm-num">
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
                            <span className="crm-num" style={{ fontSize: '0.6875rem' }}>
                              {factor.value}
                            </span>
                          </div>
                        ))}
                      </div>
                    </section>
                    </Disclosure>
                    </LatestActivity>
                    </>}
                </div>
              </SidePanel>
            );
          })()}



          <CreateRecordDialog
            open={createOpen}
            initialObjectSlug={activeSlug} ownerOptions={ownerOptions} allowSwitchObject={!isCustom}
            customOptions={field => resolveCustomSelectOptions(field, rows, '').filter(option => option.value)}
            objects={objects}
            onClose={() => {
              setCreateOpen(false);
              requestAnimationFrame(() => newRecordButton.current?.focus());
            }}
            onCreated={(createdSlug, rec) => {
              const label = recordDisplayTitle(createdSlug, rec);
              if (rec.id) {
                setCreatedBanner({ slug: createdSlug, id: String(rec.id), label });
              }
              if (createdSlug === activeSlug) {
                const prepend = (prev: Rows) => [rec, ...prev.filter(row => String(row.id) !== String(rec.id))];
                setSampleRows(previous => previous && prepend(previous));
                if (!filterAst || evaluateRecordAgainstAst(rec, filterAst)) setVisibleRows(prepend);
              }
            }}
          />

          {(activeSlug === 'person' || activeSlug === 'company') && (
            <ApolloProspectModal
              open={apolloOpen}
              activeSlug={activeSlug}
              existingRecords={rows}
              onClose={() => {
                setApolloOpen(false);
                requestAnimationFrame(() => apolloButtonRef.current?.focus());
              }}
              onCompleted={(summary) => {
                setBulkNotice(summary);
                void runQuery(filterAst);
                router.refresh();
              }}
            />
          )}
        </>
      )}
    </div>
    </DirectoryAccess.Provider>
  );
}
