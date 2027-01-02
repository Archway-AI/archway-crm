'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Coins,
  ExternalLink,
  Search,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import { normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Steps,
} from '@archwayai/ui/ui';
import { useDirectoryAccess } from './TitleTools';

export const APOLLO_SETUP_HREF = '/governance?section=mailboxes&view=Company%20details';

export const APOLLO_SENIORITY_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'founder', label: 'Founder' },
  { value: 'owner', label: 'Owner' },
  { value: 'c_suite', label: 'C-Suite' },
  { value: 'vp', label: 'VP' },
  { value: 'head', label: 'Head' },
  { value: 'director', label: 'Director' },
  { value: 'manager', label: 'Manager' },
  { value: 'senior', label: 'Senior' },
];

export const APOLLO_EMPLOYEE_BAND_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '1,10', label: '1-10' },
  { value: '11,50', label: '11-50' },
  { value: '51,200', label: '51-200' },
  { value: '201,500', label: '201-500' },
  { value: '501,1000', label: '501-1k' },
  { value: '1001,5000', label: '1k-5k' },
  { value: '5001,10000', label: '5k-10k' },
  { value: '10001,', label: '10k+' },
];

export interface ApolloSearchFilters {
  keywords: string;
  titles: string;
  domains: string;
  locations: string;
  seniorities: string[];
  employeeBands: string[];
}

export const EMPTY_APOLLO_FILTERS: ApolloSearchFilters = {
  keywords: '',
  titles: '',
  domains: '',
  locations: '',
  seniorities: [],
  employeeBands: [],
};

export interface ApolloProspectCompany {
  name: string | null;
  domain: string | null;
  industry: string | null;
  employee_count: number | null;
  employee_band: string | null;
  linkedin_url?: string | null;
  logo_url?: string | null;
}

export interface ApolloProspectItem {
  apollo_id: string | null;
  first_name: string | null;
  last_name: string | null;
  last_name_obfuscated: string | null;
  full_name: string | null;
  title: string | null;
  email: string | null;
  email_status: string | null;
  has_email: boolean;
  has_phone: boolean;
  enrichment_required: boolean;
  linkedin_url: string | null;
  hq_region: string | null;
  phone: string | null;
  company: ApolloProspectCompany | null;
}

export interface ApolloSearchPagination {
  page: number;
  per_page: number;
  total_entries: number;
  total_pages: number;
}

export interface ApolloImportSummary {
  companies: number;
  people: number;
  updated: number;
  enrichment_required: number;
  duplicates: number;
  suppressed: number;
  person_ids: string[];
}

export interface ApolloSearchResponse {
  ok: true;
  prospects: ApolloProspectItem[];
  pagination: ApolloSearchPagination;
  imported?: ApolloImportSummary;
  credits_estimated_to_enrich: number;
  previewMode?: boolean;
}

export interface ApolloCreditPreviewTarget {
  person_id: string;
  apollo_id: string | null;
  first_name: string | null;
  last_name: string | null;
  last_name_obfuscated: string | null;
  title: string | null;
  company_name: string | null;
  company_domain: string | null;
  has_email: boolean;
  has_phone: boolean;
  needs_email: boolean;
  needs_phone: boolean;
  estimated_credits: number;
}

export interface ApolloCreditPreviewResponse {
  ok: true;
  confirmation_required: true;
  estimated_credits: number;
  target_count: number;
  skipped_suppressed: number;
  skipped_already_enriched: number;
  unresolved_targets: number;
  targets: ApolloCreditPreviewTarget[];
  previewMode?: boolean;
}

export interface ApolloEnrichedPersonOutcome {
  person_id: string;
  apollo_id: string | null;
  status: string;
  email: string | null;
  phone: string | null;
  duplicate_person_id?: string | null;
}

export interface ApolloEnrichResponse {
  ok: true;
  confirmation_required: false;
  credits_estimated: number;
  credits_consumed?: number;
  enriched: number;
  updated: number;
  unresolved: number;
  duplicates: number;
  suppressed: number;
  duplicate_conflicts: Array<Record<string, unknown>>;
  people: ApolloEnrichedPersonOutcome[];
  previewMode?: boolean;
}

export type ApolloErrorState =
  | { kind: 'not_configured'; message: string }
  | {
      kind: 'partial_enrich';
      message: string;
      remainingPersonIds: string[];
      partial: ApolloEnrichResponse;
    }
  | { kind: 'error'; code?: string; message: string };

export type ApolloWorkflowStep = 'search' | 'confirm' | 'result';

export interface ExistingCrmMatch {
  kind: 'person' | 'company';
  recordId: string;
  label: string;
}

export function parseFilterList(raw: string, separator: RegExp = /[,\n]+/): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(separator)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export const APOLLO_MAX_SEARCH_PAGES = 100;

export interface ApolloPaginationState {
  currentPage: number;
  reachablePages: number;
  totalPages: number;
  totalEntries: number;
  perPage: number;
  maxReachableResults: number;
  isCapped: boolean;
  canPrev: boolean;
  canNext: boolean;
}

export function getApolloPaginationState(pagination: {
  page: number;
  per_page: number;
  total_entries: number;
  total_pages: number;
}): ApolloPaginationState {
  const perPage = Math.max(1, Math.round(pagination.per_page || 20));
  const totalPages = Math.max(1, Math.round(pagination.total_pages || 1));
  const reachablePages = Math.max(1, Math.min(totalPages, APOLLO_MAX_SEARCH_PAGES));
  const currentPage = Math.max(1, Math.min(reachablePages, Math.round(pagination.page || 1)));
  const totalEntries = Math.max(0, Math.round(pagination.total_entries || 0));
  const isCapped = totalPages > APOLLO_MAX_SEARCH_PAGES;
  return {
    currentPage,
    reachablePages,
    totalPages,
    totalEntries,
    perPage,
    maxReachableResults: reachablePages * perPage,
    isCapped,
    canPrev: currentPage > 1,
    canNext: currentPage < reachablePages,
  };
}

export function buildApolloSearchPayload(
  filters: ApolloSearchFilters,
  opts: {
    page?: number;
    perPage?: number;
    importToCrm?: boolean;
    selectedApolloIds?: string[];
  } = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    page: Math.max(1, Math.min(APOLLO_MAX_SEARCH_PAGES, Math.round(opts.page ?? 1))),
    per_page: Math.max(1, Math.min(50, Math.round(opts.perPage ?? 20))),
    import_to_crm: Boolean(opts.importToCrm),
  };

  const keywords = filters.keywords.trim();
  if (keywords) payload.q_keywords = keywords.slice(0, 200);

  const titles = parseFilterList(filters.titles).slice(0, 25);
  if (titles.length > 0) payload.person_titles = titles;

  const domains = parseFilterList(filters.domains)
    .map((d) => normalizeDomain(d) ?? d)
    .filter(Boolean)
    .slice(0, 50);
  if (domains.length > 0) payload.q_organization_domains = domains;

  const locations = parseFilterList(filters.locations, /[;\n]+/).slice(0, 25);
  if (locations.length > 0) payload.person_locations = locations;

  const seniorities = [...new Set(filters.seniorities.map((s) => s.trim()).filter(Boolean))].slice(0, 15);
  if (seniorities.length > 0) payload.person_seniorities = seniorities;

  const bands = [...new Set(filters.employeeBands.map((b) => b.trim()).filter(Boolean))].slice(0, 20);
  if (bands.length > 0) payload.organization_num_employees_ranges = bands;

  if (opts.importToCrm && opts.selectedApolloIds && opts.selectedApolloIds.length > 0) {
    payload.selected_apollo_ids = [...new Set(opts.selectedApolloIds.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      50,
    );
  }

  return payload;
}

export function formatProspectDisplayName(prospect: {
  first_name?: string | null;
  last_name?: string | null;
  last_name_obfuscated?: string | null;
  full_name?: string | null;
}): { name: string; isRedacted: boolean } {
  const first = (prospect.first_name ?? '').trim();
  const last = (prospect.last_name ?? '').trim();
  const obfuscated = (prospect.last_name_obfuscated ?? '').trim();
  if (first && last) {
    return { name: `${first} ${last}`, isRedacted: false };
  }
  if (first && obfuscated) {
    return { name: `${first} ${obfuscated}`, isRedacted: true };
  }
  if (prospect.full_name && prospect.full_name.trim()) {
    return {
      name: prospect.full_name.trim(),
      isRedacted: Boolean(!last && obfuscated),
    };
  }
  if (first) return { name: first, isRedacted: Boolean(obfuscated) };
  if (obfuscated) return { name: obfuscated, isRedacted: true };
  return { name: 'Unnamed prospect', isRedacted: false };
}

function readApolloExternalId(row: Record<string, unknown>): string | null {
  const cf = row.custom_fields;
  if (!cf || typeof cf !== 'object') return null;
  const refs = (cf as Record<string, unknown>).external_refs;
  if (!refs || typeof refs !== 'object') return null;
  const id = (refs as Record<string, unknown>).apollo_id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

export function matchExistingCrmRecord(
  prospect: ApolloProspectItem,
  existingRecords: ReadonlyArray<Record<string, unknown>>,
  activeSlug: 'person' | 'company',
): ExistingCrmMatch | null {
  const prospectEmail = prospect.email ? normalizeEmail(prospect.email) : null;
  const prospectDomain = prospect.company?.domain ? normalizeDomain(prospect.company.domain) : null;
  const prospectApolloId = prospect.apollo_id?.trim() || null;

  for (const row of existingRecords) {
    const id = typeof row.id === 'string' ? row.id : '';
    if (!id) continue;

    if (activeSlug === 'person') {
      const rowApolloId = readApolloExternalId(row);
      if (prospectApolloId && rowApolloId && rowApolloId === prospectApolloId) {
        const label =
          [row.first_name, row.last_name].filter(Boolean).join(' ').trim() ||
          String(row.primary_email_norm ?? 'Existing contact');
        return { kind: 'person', recordId: id, label };
      }
      const rowEmail = typeof row.primary_email_norm === 'string' ? normalizeEmail(row.primary_email_norm) : null;
      if (prospectEmail && rowEmail && prospectEmail === rowEmail) {
        const label =
          [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || rowEmail;
        return { kind: 'person', recordId: id, label };
      }
    } else if (activeSlug === 'company') {
      const rowDomain = typeof row.domain_norm === 'string' ? normalizeDomain(row.domain_norm) : null;
      if (prospectDomain && rowDomain && prospectDomain === rowDomain) {
        return {
          kind: 'company',
          recordId: id,
          label: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : rowDomain,
        };
      }
    }
  }
  return null;
}

export function parseApolloApiError(status: number, body: unknown): ApolloErrorState {
  const errObj =
    body && typeof body === 'object' && 'error' in body && body.error && typeof body.error === 'object'
      ? (body.error as Record<string, unknown>)
      : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const message =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : `Apollo request failed (HTTP ${status}).`;

  if (status === 422 && (code === 'APOLLO_NOT_CONFIGURED' || message.includes('APOLLO_NOT_CONFIGURED'))) {
    return { kind: 'not_configured', message };
  }

  const details =
    errObj?.details && typeof errObj.details === 'object'
      ? (errObj.details as Record<string, unknown>)
      : null;
  if (details?.partial === true && Array.isArray(details.remaining_person_ids)) {
    const remainingPersonIds = details.remaining_person_ids.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    );
    return {
      kind: 'partial_enrich',
      message,
      remainingPersonIds,
      partial: {
        ok: true,
        confirmation_required: false,
        credits_estimated: Number(details.credits_estimated ?? 0),
        ...(typeof details.credits_consumed === 'number' ? { credits_consumed: details.credits_consumed } : {}),
        enriched: Number(details.enriched ?? 0),
        updated: Number(details.updated ?? 0),
        unresolved: Number(details.unresolved ?? 0),
        duplicates: Number(details.duplicates ?? 0),
        suppressed: Number(details.suppressed ?? 0),
        duplicate_conflicts: Array.isArray(details.duplicate_conflicts)
          ? (details.duplicate_conflicts as Array<Record<string, unknown>>)
          : [],
        people: Array.isArray(details.people) ? (details.people as ApolloEnrichedPersonOutcome[]) : [],
      },
    };
  }

  return { kind: 'error', code, message };
}

export function summarizeApolloEnrichResult(result: ApolloEnrichResponse): string {
  const parts = [
    `${result.enriched} enriched`,
    `${result.updated} updated`,
    `${result.unresolved} unresolved`,
    `${result.duplicates} duplicate${result.duplicates === 1 ? '' : 's'}`,
    `${result.suppressed} suppressed`,
  ];
  return `Apollo enrichment complete: ${parts.join(', ')}.`;
}

export function summarizeApolloPartialEnrichResult(
  result: ApolloEnrichResponse,
  remainingCount: number,
): string {
  const parts = [
    `${result.enriched} enriched`,
    `${result.updated} updated`,
    `${result.unresolved} unresolved`,
    `${result.duplicates} duplicate${result.duplicates === 1 ? '' : 's'}`,
    `${result.suppressed} suppressed`,
  ];
  return `Apollo enrichment partially completed (${parts.join(', ')}; ${remainingCount} remaining to retry).`;
}

export function summarizeApolloImportResult(
  imported: ApolloImportSummary | null | undefined,
): string | null {
  if (!imported) return null;
  if (imported.people <= 0 && imported.companies <= 0 && imported.updated <= 0) {
    return null;
  }
  const parts: string[] = [];
  if (imported.people > 0) {
    parts.push(`${imported.people} new contact${imported.people === 1 ? '' : 's'}`);
  }
  if (imported.companies > 0) {
    parts.push(`${imported.companies} compan${imported.companies === 1 ? 'y' : 'ies'}`);
  }
  if (imported.updated > 0) {
    parts.push(`${imported.updated} updated`);
  }
  return `Imported from Apollo (0 credits spent): ${parts.join(', ')}.`;
}

function mergeApolloEnrichResponses(
  prev: ApolloEnrichResponse | null,
  next: ApolloEnrichResponse,
): ApolloEnrichResponse {
  if (!prev) return next;
  const peopleById = new Map<string, ApolloEnrichedPersonOutcome>();
  for (const person of prev.people) {
    peopleById.set(person.person_id, person);
  }
  for (const person of next.people) {
    peopleById.set(person.person_id, person);
  }
  const hasConsumed = prev.credits_consumed !== undefined || next.credits_consumed !== undefined;
  return {
    ok: true,
    confirmation_required: false,
    credits_estimated: prev.credits_estimated,
    ...(hasConsumed ? { credits_consumed: (prev.credits_consumed ?? 0) + (next.credits_consumed ?? 0) } : {}),
    enriched: prev.enriched + next.enriched,
    updated: prev.updated + next.updated,
    unresolved: prev.unresolved + next.unresolved,
    duplicates: prev.duplicates + next.duplicates,
    suppressed: prev.suppressed + next.suppressed,
    duplicate_conflicts: [...prev.duplicate_conflicts, ...next.duplicate_conflicts],
    people: [...peopleById.values()],
    ...(prev.previewMode !== undefined || next.previewMode !== undefined
      ? { previewMode: prev.previewMode ?? next.previewMode }
      : {}),
  };
}

export interface ApolloEnrichOutcomeTransition {
  step: ApolloWorkflowStep;
  enrichResult: ApolloEnrichResponse | null;
  errorState: ApolloErrorState | null;
  completedSummary: string | null;
}

export function resolveApolloEnrichOutcome(
  prev: {
    step: ApolloWorkflowStep;
    enrichResult: ApolloEnrichResponse | null;
    errorState: ApolloErrorState | null;
  },
  outcome:
    | { ok: true; data: ApolloCreditPreviewResponse | ApolloEnrichResponse }
    | { ok: false; error: ApolloErrorState },
  retryPersonIds?: readonly string[],
): ApolloEnrichOutcomeTransition {
  const normalizedRetryIds = (retryPersonIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const isRetry = normalizedRetryIds.length > 0;

  if (outcome.ok) {
    if (outcome.data.confirmation_required) {
      return {
        step: 'confirm',
        enrichResult: prev.enrichResult,
        errorState: null,
        completedSummary: null,
      };
    }
    const merged = isRetry ? mergeApolloEnrichResponses(prev.enrichResult, outcome.data) : outcome.data;
    return {
      step: 'result',
      enrichResult: merged,
      errorState: null,
      completedSummary: summarizeApolloEnrichResult(merged),
    };
  }

  if (outcome.error.kind === 'partial_enrich') {
    const mergedPartial = isRetry
      ? mergeApolloEnrichResponses(prev.enrichResult, outcome.error.partial)
      : outcome.error.partial;
    const remainingPersonIds = outcome.error.remainingPersonIds;
    return {
      step: 'result',
      enrichResult: mergedPartial,
      errorState: {
        kind: 'partial_enrich',
        message: outcome.error.message,
        remainingPersonIds,
        partial: mergedPartial,
      },
      completedSummary: summarizeApolloPartialEnrichResult(mergedPartial, remainingPersonIds.length),
    };
  }

  if (isRetry && outcome.error.kind !== 'not_configured') {
    const preservedPartial: ApolloEnrichResponse =
      prev.enrichResult ??
      (prev.errorState?.kind === 'partial_enrich'
        ? prev.errorState.partial
        : {
            ok: true,
            confirmation_required: false,
            credits_estimated: normalizedRetryIds.length,
            enriched: 0,
            updated: 0,
            unresolved: 0,
            duplicates: 0,
            suppressed: 0,
            duplicate_conflicts: [],
            people: [],
          });
    return {
      step: 'result',
      enrichResult: preservedPartial,
      errorState: {
        kind: 'partial_enrich',
        message: outcome.error.message,
        remainingPersonIds: normalizedRetryIds,
        partial: preservedPartial,
      },
      completedSummary: null,
    };
  }

  return {
    step: prev.step,
    enrichResult: prev.enrichResult,
    errorState: outcome.error,
    completedSummary: null,
  };
}

export async function runApolloSearchRequest(
  filters: ApolloSearchFilters,
  opts: {
    page?: number;
    perPage?: number;
    importToCrm?: boolean;
    selectedApolloIds?: string[];
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ ok: true; data: ApolloSearchResponse } | { ok: false; error: ApolloErrorState }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await fetchFn('/api/crm/enrichment/apollo/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildApolloSearchPayload(filters, opts)),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
    return { ok: false, error: parseApolloApiError(res.status, body) };
  }
  return { ok: true, data: body as ApolloSearchResponse };
}

export async function runApolloEnrichRequest(
  input: {
    apolloIds?: string[];
    personIds?: string[];
    revealPersonalEmails?: boolean;
    confirmCreditSpend: boolean;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<
  | { ok: true; data: ApolloCreditPreviewResponse | ApolloEnrichResponse }
  | { ok: false; error: ApolloErrorState }
> {
  const payload: Record<string, unknown> = {
    reveal_personal_emails: Boolean(input.revealPersonalEmails),
    reveal_phone_number: false,
    confirm_credit_spend: input.confirmCreditSpend,
  };
  if (input.personIds && input.personIds.length > 0) {
    payload.person_ids = [...new Set(input.personIds)].slice(0, 50);
  } else if (input.apolloIds && input.apolloIds.length > 0) {
    payload.apollo_ids = [...new Set(input.apolloIds)].slice(0, 50);
  }

  const res = await fetchImpl('/api/crm/enrichment/apollo/enrich', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
    return { ok: false, error: parseApolloApiError(res.status, body) };
  }
  return { ok: true, data: body as ApolloCreditPreviewResponse | ApolloEnrichResponse };
}

export interface ApolloProspectWorkflowInitialState {
  step?: ApolloWorkflowStep;
  filters?: Partial<ApolloSearchFilters>;
  searchResult?: ApolloSearchResponse | null;
  selectedApolloIds?: string[];
  importSummary?: ApolloImportSummary | null;
  creditPreview?: ApolloCreditPreviewResponse | null;
  enrichResult?: ApolloEnrichResponse | null;
  errorState?: ApolloErrorState | null;
}

export interface ApolloProspectWorkflowProps {
  activeSlug: 'person' | 'company';
  existingRecords?: ReadonlyArray<Record<string, unknown>>;
  onClose: () => void;
  onCompleted?: (summary: string) => void;
  registerFlushPendingImport?: (flush: (() => void) | null) => void;
  initialState?: ApolloProspectWorkflowInitialState;
  fetchImpl?: typeof fetch;
}

function outcomeTone(status: string): 'ok' | 'warn' | 'err' | 'idle' | 'info' {
  switch (status) {
    case 'enriched':
    case 'updated':
      return 'ok';
    case 'duplicate':
      return 'warn';
    case 'suppressed':
      return 'info';
    case 'unresolved':
      return 'idle';
    default:
      return 'idle';
  }
}

export function ApolloProspectWorkflow({
  activeSlug,
  existingRecords = [],
  onClose,
  onCompleted,
  registerFlushPendingImport,
  initialState,
  fetchImpl,
}: ApolloProspectWorkflowProps) {
  const router = useRouter();
  const access = useDirectoryAccess();
  const idPrefix = useId();

  const [step, setStep] = useState<ApolloWorkflowStep>(initialState?.step ?? 'search');
  const [phase, setPhase] = useState<'idle' | 'searching' | 'previewing' | 'enriching'>('idle');
  const [filters, setFilters] = useState<ApolloSearchFilters>({
    ...EMPTY_APOLLO_FILTERS,
    ...initialState?.filters,
  });
  const [lastSearchedFilters, setLastSearchedFilters] = useState<ApolloSearchFilters>({
    ...EMPTY_APOLLO_FILTERS,
    ...initialState?.filters,
  });
  const [searchResult, setSearchResult] = useState<ApolloSearchResponse | null>(
    initialState?.searchResult ?? null,
  );
  const [selectedApolloIds, setSelectedApolloIds] = useState<string[]>(
    initialState?.selectedApolloIds ?? [],
  );
  const [importSummary, setImportSummary] = useState<ApolloImportSummary | null>(
    initialState?.importSummary ?? null,
  );
  const [creditPreview, setCreditPreview] = useState<ApolloCreditPreviewResponse | null>(
    initialState?.creditPreview ?? null,
  );
  const [enrichResult, setEnrichResult] = useState<ApolloEnrichResponse | null>(
    initialState?.enrichResult ?? null,
  );
  const [revealPersonalEmails, setRevealPersonalEmails] = useState(false);
  const [errorState, setErrorState] = useState<ApolloErrorState | null>(
    initialState?.errorState ?? null,
  );
  const pendingImportNoticeRef = useRef<string | null>(
    initialState?.step === 'result' ? null : summarizeApolloImportResult(initialState?.importSummary),
  );

  const flushPendingImport = useCallback(() => {
    const notice = pendingImportNoticeRef.current;
    if (!notice) return;
    pendingImportNoticeRef.current = null;
    onCompleted?.(notice);
    router.refresh();
  }, [onCompleted, router]);

  useEffect(() => {
    if (!registerFlushPendingImport) return;
    registerFlushPendingImport(flushPendingImport);
    return () => registerFlushPendingImport(null);
  }, [flushPendingImport, registerFlushPendingImport]);

  const handleClose = useCallback(() => {
    flushPendingImport();
    onClose();
  }, [flushPendingImport, onClose]);

  const busy = phase !== 'idle';

  const selectableApolloIds = useMemo(
    () =>
      (searchResult?.prospects ?? [])
        .map((p) => p.apollo_id)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    [searchResult],
  );

  const selectedSet = useMemo(() => new Set(selectedApolloIds), [selectedApolloIds]);

  const toggleChip = (field: 'seniorities' | 'employeeBands', value: string) => {
    setFilters((prev) => {
      const current = prev[field];
      const next = current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value];
      return { ...prev, [field]: next };
    });
  };

  const toggleProspect = (apolloId: string) => {
    setSelectedApolloIds((prev) =>
      prev.includes(apolloId) ? prev.filter((id) => id !== apolloId) : [...prev, apolloId],
    );
  };

  const executeSearch = useCallback(
    async (page = 1) => {
      const clampedPage = Math.max(1, Math.min(APOLLO_MAX_SEARCH_PAGES, Math.round(page)));
      flushPendingImport();
      setPhase('searching');
      setErrorState(null);
      try {
        const res = await runApolloSearchRequest(filters, {
          page: clampedPage,
          perPage: 20,
          importToCrm: false,
          fetchImpl,
        });
        if (!res.ok) {
          setErrorState(res.error);
          return;
        }
        setSearchResult(res.data);
        setLastSearchedFilters(filters);
        setSelectedApolloIds([]);
        setImportSummary(null);
        setCreditPreview(null);
        setEnrichResult(null);
        setStep('search');
      } catch (err) {
        setErrorState({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Network error searching Apollo.',
        });
      } finally {
        setPhase('idle');
      }
    },
    [fetchImpl, filters, flushPendingImport],
  );

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    void executeSearch(1);
  };

  const handleImportAndPreview = async () => {
    if (!access.canWrite() || selectedApolloIds.length === 0) return;
    setPhase('previewing');
    setErrorState(null);
    try {
      const importRes = await runApolloSearchRequest(lastSearchedFilters, {
        page: searchResult?.pagination.page ?? 1,
        perPage: searchResult?.pagination.per_page ?? 20,
        importToCrm: true,
        selectedApolloIds,
        fetchImpl,
      });
      if (!importRes.ok) {
        setErrorState(importRes.error);
        return;
      }
      setSearchResult(importRes.data);
      const imported = importRes.data.imported ?? null;
      setImportSummary(imported);
      const importedNotice = summarizeApolloImportResult(imported);
      if (importedNotice) {
        pendingImportNoticeRef.current = importedNotice;
      }

      const previewRes = await runApolloEnrichRequest(
        {
          apolloIds: selectedApolloIds,
          revealPersonalEmails,
          confirmCreditSpend: false,
        },
        fetchImpl,
      );
      if (!previewRes.ok) {
        setErrorState(previewRes.error);
        return;
      }
      if (previewRes.data.confirmation_required) {
        setCreditPreview(previewRes.data);
        setStep('confirm');
      } else {
        setEnrichResult(previewRes.data);
        setStep('result');
        pendingImportNoticeRef.current = null;
        const summary = summarizeApolloEnrichResult(previewRes.data);
        onCompleted?.(summary);
        router.refresh();
      }
    } catch (err) {
      setErrorState({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Network error previewing Apollo credits.',
      });
    } finally {
      setPhase('idle');
    }
  };

  const handleConfirmEnrich = async (retryPersonIds?: string[]) => {
    if (!access.canWrite()) return;
    const isRetry = Boolean(retryPersonIds && retryPersonIds.length > 0);
    setPhase('enriching');
    if (!isRetry) {
      setErrorState(null);
    }
    const snapshot = { step, enrichResult, errorState };
    let outcome:
      | { ok: true; data: ApolloCreditPreviewResponse | ApolloEnrichResponse }
      | { ok: false; error: ApolloErrorState };
    try {
      outcome = await runApolloEnrichRequest(
        isRetry
          ? {
              personIds: retryPersonIds,
              revealPersonalEmails,
              confirmCreditSpend: true,
            }
          : {
              apolloIds: selectedApolloIds,
              revealPersonalEmails,
              confirmCreditSpend: true,
            },
        fetchImpl,
      );
    } catch (err) {
      outcome = {
        ok: false,
        error: {
          kind: 'error',
          message: err instanceof Error ? err.message : 'Network error running Apollo enrichment.',
        },
      };
    }

    try {
      const next = resolveApolloEnrichOutcome(snapshot, outcome, retryPersonIds);
      setStep(next.step);
      setEnrichResult(next.enrichResult);
      setErrorState(next.errorState);
      if (next.completedSummary) {
        pendingImportNoticeRef.current = null;
        onCompleted?.(next.completedSummary);
        router.refresh();
      }
    } finally {
      setPhase('idle');
    }
  };

  const currentStepNumber = step === 'search' ? 1 : step === 'confirm' ? 2 : 3;

  return (
    <div style={{ display: 'grid', gap: '1rem', minWidth: 0 }}>
      {access.recovery}

      <Steps
        current={currentStepNumber}
        items={[
          'Discover (0 credits)',
          'Credit preview',
          'Enriched & reconciled',
        ]}
      />

      {errorState?.kind === 'not_configured' && (
        <div
          role="alert"
          className="crm-gate-callout"
          style={{ display: 'grid', gap: '0.5rem' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600 }}>
            <AlertTriangle size={15} aria-hidden="true" />
            <span>Apollo is not configured for this workspace</span>
          </div>
          <p style={{ margin: 0, fontSize: '0.8125rem' }}>
            {errorState.message} Enable Apollo in Enrichment settings and set a credential reference
            such as <code>env:CRM_ENRICH_APOLLO_KEY</code> (or <code>connect:apollo/api</code>).
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            <Link href={APOLLO_SETUP_HREF} className="crm-btn crm-btn-sm" onClick={handleClose}>
              Configure Apollo enrichment
              <ExternalLink size={12} aria-hidden="true" />
            </Link>
          </div>
        </div>
      )}

      {errorState?.kind === 'error' && (
        <div role="alert" className="crm-gate-callout">
          <strong>Apollo request failed</strong>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.8125rem' }}>{errorState.message}</p>
        </div>
      )}

      {errorState?.kind === 'partial_enrich' && (
        <div role="alert" className="crm-gate-callout" style={{ display: 'grid', gap: '0.5rem' }}>
          <div>
            <strong>Enrichment partially completed</strong>
            <p style={{ margin: '0.25rem 0 0', fontSize: '0.8125rem' }}>{errorState.message}</p>
          </div>
          {errorState.remainingPersonIds.length > 0 && (
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || access.paused}
                onClick={() => void handleConfirmEnrich(errorState.remainingPersonIds)}
              >
                {phase === 'enriching'
                  ? `Retrying ${errorState.remainingPersonIds.length} contact${errorState.remainingPersonIds.length === 1 ? '' : 's'}…`
                  : `Retry remaining ${errorState.remainingPersonIds.length} contact${errorState.remainingPersonIds.length === 1 ? '' : 's'}`}
              </Button>
            </div>
          )}
        </div>
      )}

      {step === 'search' && (
        <>
          <form onSubmit={handleSearchSubmit} style={{ display: 'grid', gap: '0.75rem' }}>
            <div className="crm-form-grid">
              <label className="crm-form-field" htmlFor={`${idPrefix}-titles`}>
                <span className="crm-form-label">Job titles</span>
                <input
                  id={`${idPrefix}-titles`}
                  className="crm-input"
                  type="text"
                  placeholder="VP of Operations, Head of Sales"
                  value={filters.titles}
                  onChange={(e) => setFilters((prev) => ({ ...prev, titles: e.target.value }))}
                />
              </label>

              <label className="crm-form-field" htmlFor={`${idPrefix}-domains`}>
                <span className="crm-form-label">Company domains</span>
                <input
                  id={`${idPrefix}-domains`}
                  className="crm-input"
                  type="text"
                  placeholder="northstarroasters.example, pacificcraft.co"
                  value={filters.domains}
                  onChange={(e) => setFilters((prev) => ({ ...prev, domains: e.target.value }))}
                />
              </label>

              <label className="crm-form-field" htmlFor={`${idPrefix}-locations`}>
                <span className="crm-form-label">Locations (semicolon-separated)</span>
                <input
                  id={`${idPrefix}-locations`}
                  className="crm-input"
                  type="text"
                  placeholder="Seattle, WA; New York, NY"
                  value={filters.locations}
                  onChange={(e) => setFilters((prev) => ({ ...prev, locations: e.target.value }))}
                />
              </label>

              <label className="crm-form-field" htmlFor={`${idPrefix}-keywords`}>
                <span className="crm-form-label">Keywords</span>
                <input
                  id={`${idPrefix}-keywords`}
                  className="crm-input"
                  type="text"
                  placeholder="cold chain, specialty wholesale"
                  value={filters.keywords}
                  onChange={(e) => setFilters((prev) => ({ ...prev, keywords: e.target.value }))}
                />
              </label>
            </div>

            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <span className="crm-form-label">Seniority</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="group" aria-label="Seniority">
                {APOLLO_SENIORITY_OPTIONS.map((opt) => {
                  const active = filters.seniorities.includes(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className="crm-chip-toggle"
                      data-active={active ? 'true' : 'false'}
                      aria-pressed={active}
                      onClick={() => toggleChip('seniorities', opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <span className="crm-form-label">Company size (employees)</span>
              <div
                style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}
                role="group"
                aria-label="Company size"
              >
                {APOLLO_EMPLOYEE_BAND_OPTIONS.map((opt) => {
                  const active = filters.employeeBands.includes(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className="crm-chip-toggle"
                      data-active={active ? 'true' : 'false'}
                      aria-pressed={active}
                      onClick={() => toggleChip('employeeBands', opt.value)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
              <Button type="submit" variant="ink" disabled={busy}>
                <Search size={14} aria-hidden="true" />
                {phase === 'searching' ? 'Searching Apollo…' : 'Search Apollo (0 credits)'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setFilters(EMPTY_APOLLO_FILTERS);
                  setErrorState(null);
                }}
              >
                Reset filters
              </Button>
              <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                Discovery returns redacted names and availability flags with zero credit spend.
              </span>
            </div>
          </form>

          {searchResult && (
            <section aria-label="Apollo search results" style={{ display: 'grid', gap: '0.625rem' }}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                }}
              >
                <span style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                  Showing {searchResult.prospects.length} of {searchResult.pagination.total_entries} matching
                  prospect{searchResult.pagination.total_entries === 1 ? '' : 's'}
                  {searchResult.previewMode ? ' (preview mode)' : ''}
                </span>
                {selectableApolloIds.length > 0 && (
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setSelectedApolloIds(selectableApolloIds)}
                    >
                      Select all ({selectableApolloIds.length})
                    </Button>
                    {selectedApolloIds.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => setSelectedApolloIds([])}
                      >
                        Clear selection
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {searchResult.prospects.length === 0 ? (
                <div className="crm-subtle-banner" role="status">
                  No matching Apollo prospects found for those filters. Broaden your titles, domains, or location.
                </div>
              ) : (
                <div className="crm-table-wrap" style={{ maxHeight: '20rem', overflowY: 'auto' }}>
                  <table className="crm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '2.25rem' }}>
                          <span className="sr-only">Select</span>
                        </th>
                        <th>Prospect</th>
                        <th>Company &amp; region</th>
                        <th>Availability &amp; CRM match</th>
                      </tr>
                    </thead>
                    <tbody>
                      {searchResult.prospects.map((prospect, idx) => {
                        const apolloId = prospect.apollo_id;
                        const checked = Boolean(apolloId && selectedSet.has(apolloId));
                        const display = formatProspectDisplayName(prospect);
                        const crmMatch = matchExistingCrmRecord(prospect, existingRecords, activeSlug);
                        return (
                          <tr key={apolloId ?? `row-${idx}`}>
                            <td>
                              <Checkbox
                                checked={checked}
                                disabled={!apolloId || busy}
                                aria-label={`Select ${display.name}`}
                                onCheckedChange={() => {
                                  if (apolloId) toggleProspect(apolloId);
                                }}
                              />
                            </td>
                            <td>
                              <div style={{ display: 'grid', gap: '0.1875rem' }}>
                                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                                  <span style={{ fontWeight: 500 }}>{display.name}</span>
                                  {display.isRedacted && <Badge tone="idle">Redacted</Badge>}
                                </div>
                                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                                  {prospect.title ?? 'Title unavailable'}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div style={{ display: 'grid', gap: '0.1875rem' }}>
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                                  <Building2 size={12} aria-hidden="true" />
                                  {prospect.company?.name ?? prospect.company?.domain ?? 'Company unavailable'}
                                </span>
                                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                                  {[
                                    prospect.company?.domain,
                                    prospect.company?.employee_band,
                                    prospect.hq_region,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || 'Region unavailable'}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3125rem' }}>
                                <Badge tone={prospect.has_email ? 'ok' : 'idle'}>
                                  {prospect.has_email ? 'Has email' : 'No email'}
                                </Badge>
                                <Badge tone={prospect.enrichment_required ? 'warn' : 'ok'}>
                                  {prospect.enrichment_required ? 'Enrichment required' : 'Email ready'}
                                </Badge>
                                {crmMatch ? (
                                  <Link
                                    href={`/records/${crmMatch.kind}/${encodeURIComponent(crmMatch.recordId)}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    style={{ textDecoration: 'none' }}
                                  >
                                    <Badge tone="info">
                                      <UserCheck size={11} aria-hidden="true" /> In CRM
                                    </Badge>
                                  </Link>
                                ) : (
                                  <Badge tone="neutral">New</Badge>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {searchResult.pagination.total_pages > 1 && (() => {
                const pageState = getApolloPaginationState(searchResult.pagination);
                return (
                  <div style={{ display: 'grid', gap: '0.375rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy || !pageState.canPrev}
                        onClick={() => void executeSearch(pageState.currentPage - 1)}
                      >
                        Previous page
                      </Button>
                      <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                        Page {pageState.currentPage} of {pageState.reachablePages}
                        {pageState.isCapped
                          ? ` (Apollo ${APOLLO_MAX_SEARCH_PAGES}-page / ${pageState.maxReachableResults.toLocaleString()}-result cap)`
                          : ''}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy || !pageState.canNext}
                        onClick={() => void executeSearch(pageState.currentPage + 1)}
                      >
                        Next page
                      </Button>
                    </div>
                    {pageState.isCapped && (
                      <p className="crm-dim" role="note" style={{ margin: 0, fontSize: '0.75rem' }}>
                        Apollo search only returns up to {APOLLO_MAX_SEARCH_PAGES} pages ({pageState.maxReachableResults.toLocaleString()} results out of {pageState.totalEntries.toLocaleString()} matching prospects). Narrow your titles, domains, locations, seniority, or company size filters to reach more prospects.
                      </p>
                    )}
                  </div>
                );
              })()}

              <DialogFooter className="justify-between">
                <Button type="button" variant="secondary" disabled={busy} onClick={handleClose}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="ink"
                  disabled={busy || access.paused || selectedApolloIds.length === 0}
                  onClick={() => void handleImportAndPreview()}
                >
                  <Coins size={14} aria-hidden="true" />
                  {phase === 'previewing'
                    ? 'Importing & estimating credits…'
                    : `Review & estimate credits (${selectedApolloIds.length} selected)`}
                </Button>
              </DialogFooter>
            </section>
          )}
        </>
      )}

      {step === 'confirm' && creditPreview && (
        <section aria-label="Apollo credit confirmation" style={{ display: 'grid', gap: '0.875rem' }}>
          {importSummary && (
            <div className="crm-subtle-banner" role="status">
              Saved selection to CRM (0 Apollo credits spent): {importSummary.people} new contact
              {importSummary.people === 1 ? '' : 's'}, {importSummary.companies} compan
              {importSummary.companies === 1 ? 'y' : 'ies'}, {importSummary.duplicates} existing,{' '}
              {importSummary.suppressed} suppressed.
            </div>
          )}

          <div
            className="crm-card"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(8.5rem, 1fr))',
              gap: '0.75rem',
              padding: '0.875rem',
            }}
          >
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Estimated credits</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{creditPreview.estimated_credits}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Contacts to enrich</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{creditPreview.target_count}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Skipped (suppressed)</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{creditPreview.skipped_suppressed}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Already enriched</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{creditPreview.skipped_already_enriched}</div>
            </div>
            {creditPreview.unresolved_targets > 0 && (
              <div>
                <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Unmatched IDs</div>
                <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{creditPreview.unresolved_targets}</div>
              </div>
            )}
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
              fontSize: '0.8125rem',
              cursor: 'pointer',
            }}
          >
            <Checkbox
              checked={revealPersonalEmails}
              disabled={busy}
              onCheckedChange={(val) => setRevealPersonalEmails(val === true)}
            />
            <span>Include personal emails when a work email is unavailable</span>
          </label>

          {creditPreview.targets.length > 0 && (
            <div className="crm-table-wrap" style={{ maxHeight: '14rem', overflowY: 'auto' }}>
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>Contact</th>
                    <th>Company</th>
                    <th style={{ textAlign: 'right' }}>Est. credits</th>
                  </tr>
                </thead>
                <tbody>
                  {creditPreview.targets.map((target) => {
                    const display = formatProspectDisplayName(target);
                    return (
                      <tr key={target.person_id}>
                        <td>
                          <div style={{ fontWeight: 500 }}>{display.name}</div>
                          <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                            {target.title ?? 'Title unavailable'}
                          </div>
                        </td>
                        <td>
                          <div>{target.company_name ?? target.company_domain ?? '—'}</div>
                        </td>
                        <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                          {target.estimated_credits}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
            No Apollo credits have been spent yet. Confirming calls Apollo People Enrichment for{' '}
            {creditPreview.target_count} eligible contact{creditPreview.target_count === 1 ? '' : 's'}.
          </p>

          <DialogFooter className="justify-between">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                flushPendingImport();
                setErrorState(null);
                setStep('search');
              }}
            >
              Back to search
            </Button>
            {creditPreview.target_count === 0 ? (
              <Button
                type="button"
                variant="ink"
                onClick={() => {
                  pendingImportNoticeRef.current = null;
                  onCompleted?.('Imported Apollo selection; no credits needed for enrichment.');
                  router.refresh();
                  onClose();
                }}
              >
                Done (0 credits needed)
              </Button>
            ) : (
              <Button
                type="button"
                variant="ink"
                disabled={busy || access.paused}
                onClick={() => void handleConfirmEnrich()}
              >
                <Sparkles size={14} aria-hidden="true" />
                {phase === 'enriching'
                  ? 'Enriching via Apollo…'
                  : `Confirm & Enrich (${creditPreview.estimated_credits} credit${creditPreview.estimated_credits === 1 ? '' : 's'})`}
              </Button>
            )}
          </DialogFooter>
        </section>
      )}

      {step === 'result' && enrichResult && (
        <section aria-label="Apollo enrichment summary" style={{ display: 'grid', gap: '0.875rem' }}>
          {!errorState && (
            <div
              className="crm-subtle-banner"
              role="status"
              style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <CheckCircle2 size={14} aria-hidden="true" />
                {summarizeApolloEnrichResult(enrichResult)}
              </span>
            </div>
          )}

          <div
            className="crm-card"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(7.25rem, 1fr))',
              gap: '0.75rem',
              padding: '0.875rem',
            }}
          >
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Enriched</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{enrichResult.enriched}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Updated</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{enrichResult.updated}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Unresolved</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{enrichResult.unresolved}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Duplicates</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{enrichResult.duplicates}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>Suppressed</div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>{enrichResult.suppressed}</div>
            </div>
            <div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                {enrichResult.credits_consumed !== undefined ? 'Credits consumed' : 'Credits estimated'}
              </div>
              <div style={{ fontSize: '1.375rem', fontWeight: 600 }}>
                {enrichResult.credits_consumed ?? enrichResult.credits_estimated}
              </div>
            </div>
          </div>

          {enrichResult.people.length > 0 && (
            <div className="crm-table-wrap" style={{ maxHeight: '15rem', overflowY: 'auto' }}>
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>Contact</th>
                    <th>Email</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {enrichResult.people.map((person, idx) => (
                    <tr key={`${person.person_id}-${idx}`}>
                      <td>
                        <Link
                          href={`/records/person/${encodeURIComponent(person.person_id)}`}
                          onClick={handleClose}
                        >
                          {person.apollo_id ?? person.person_id}
                        </Link>
                      </td>
                      <td>
                        {person.email ? (
                          <code>{person.email}</code>
                        ) : (
                          <span className="crm-dim">No email returned</span>
                        )}
                      </td>
                      <td>
                        <Badge tone={outcomeTone(person.status)}>{person.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {enrichResult.duplicate_conflicts.length > 0 && (
            <div className="crm-subtle-banner" role="status">
              {enrichResult.duplicate_conflicts.length} enriched email
              {enrichResult.duplicate_conflicts.length === 1 ? '' : 's'} matched an existing contact in CRM
              and were preserved without overwriting.
            </div>
          )}

          <DialogFooter className="justify-between">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setStep('search');
                setSelectedApolloIds([]);
                setCreditPreview(null);
                setEnrichResult(null);
                setImportSummary(null);
                setErrorState(null);
              }}
            >
              Search more prospects
            </Button>
            <Button type="button" variant="ink" onClick={handleClose}>
              Done
            </Button>
          </DialogFooter>
        </section>
      )}
    </div>
  );
}

export function ApolloProspectModal({
  open,
  activeSlug,
  existingRecords = [],
  onClose,
  onCompleted,
}: {
  open: boolean;
  activeSlug: 'person' | 'company';
  existingRecords?: ReadonlyArray<Record<string, unknown>>;
  onClose: () => void;
  onCompleted?: (summary: string) => void;
}) {
  const flushPendingImportRef = useRef<(() => void) | null>(null);
  const registerFlushPendingImport = useCallback((fn: (() => void) | null) => {
    flushPendingImportRef.current = fn;
  }, []);
  const handleModalClose = useCallback(() => {
    flushPendingImportRef.current?.();
    onClose();
  }, [onClose]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleModalClose();
      }}
    >
      <DialogContent
        aria-label="Find prospects (Apollo)"
        style={{ maxWidth: 'min(54rem, 96vw)', maxHeight: '90vh', overflowY: 'auto' }}
      >
        <DialogHeader>
          <DialogTitle>Find prospects (Apollo)</DialogTitle>
          <DialogDescription>
            Zero-credit Apollo discovery with explicit credit confirmation before enrichment.
          </DialogDescription>
        </DialogHeader>
        {open && (
          <ApolloProspectWorkflow
            activeSlug={activeSlug}
            existingRecords={existingRecords}
            onClose={handleModalClose}
            onCompleted={onCompleted}
            registerFlushPendingImport={registerFlushPendingImport}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
