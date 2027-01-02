'use client';

import { useDirectoryAccess } from './TitleTools';

import { TriangleAlert, Upload } from 'lucide-react';
import { DirectoryTask } from './DirectoryTask';
import { MigrationStudioDialog } from './MigrationStudioDialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Popover, PopoverTrigger, PopoverContent, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, SelectField, type SelectFieldOption, Steps } from '@archwayai/ui/ui';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

import {
  autoMapCsvHeaders,
  buildMigrationRequestPayload,
  computeCsvOperationFingerprint,
  computeCsvTextSha256,
  CSV_IMPORT_SOURCES,
  detectDroppedEmailIdentityColumns,
  findMatchingIncompleteImport,
  formatCurrencyTotals,
  getCsvImportSource,
  getSampleCsvForImport,
  MULTI_COLUMN_CSV_TARGETS,
  normalizeCellValue,
  parseMigrationDryRunPlan,
  readPersistedCsvImportOperations,
  removePersistedCsvImportOperation,
  shouldBlockNewCreateOnlyImport,
  upsertPersistedCsvImportOperation,
  failureFile,
  formatMigrateImportSummary,
  getCsvTargetFields,
  getUniqueCustomFields,
  resolveCsvUniqueField,
  resolveEmittedCsvColumn,
  type CsvCustomFieldMeta,
  type GenericDealImportMode,
  type ImportFailure,
  type IncompleteImportManifestSummary,
  type MigrationDryRunPlan,
  type PersistedCsvImportOperation,
  buildNormalizedCsv,
  extractGtmRouterRows,
  parsePreviewCsv,
  SAMPLE_LINKEDIN_AUDIENCE_CSV,
  type CsvImportSource,
} from '@/lib/csv-import';
import { normalizeIsoCurrency, type MigrationDateFormat, type MigrationNumberFormat } from '@archwayai/crm-contracts';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';

const SOURCE_OPTIONS: readonly SelectFieldOption[] = CSV_IMPORT_SOURCES.map((src) => ({
  value: src.id,
  label: src.label,
}));

const NUMBER_FORMAT_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'auto', label: 'Auto (warn on ambiguous)' },
  { value: 'us', label: 'US (1,234.56)' },
  { value: 'eu', label: 'EU (1.234,56)' },
];

const DATE_FORMAT_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'auto', label: 'Auto (ISO + unambiguous; flag ambiguous)' },
  { value: 'iso', label: 'ISO (YYYY-MM-DD)' },
  { value: 'mdy', label: 'US (MM/DD/YYYY)' },
  { value: 'dmy', label: 'EU / UK (DD/MM/YYYY)' },
];

const DEAL_IMPORT_MODE_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'none', label: 'Create new deals (allow duplicate names)' },
  { value: 'external_id', label: 'Update by external ID / Record ID' },
];

const BATCH_ORIGIN_BUCKET_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'linkedin_post_engager', label: 'LinkedIn Post Engager' },
  { value: 'linkedin_profile_viewer', label: 'LinkedIn Profile Viewer' },
  { value: 'linkedin_connection', label: 'LinkedIn New Connection' },
  { value: 'linkedin_dm', label: 'LinkedIn Inbound DM' },
  { value: 'linkedin_company_page', label: 'LinkedIn Company Page' },
  { value: 'newsletter_sub', label: 'Newsletter signup' },
  { value: 'demo_or_early_access', label: 'Demo or early access request' },
  { value: 'website_form', label: 'Website Lead Form / Webinar' },
  { value: 'referral', label: 'Referral / Partner List' },
  { value: 'cold_outbound', label: 'Outbound Sequence List' },
];

export function CsvImportWizardDialog({
  open,
  objectSlug,
  objectLabel,
  customFields,
  initialCsvRaw,
  initialStep,
  initialCustomMapping,
  initialDealImportMode,
  initialImportMode,
  initialDateFormat,
  initialIncompleteManifests,
  initialPersistedOperations,
  onClose,
  onImported,
}: {
  open: boolean;
  objectSlug: string;
  objectLabel?: string;
  customFields?: CsvCustomFieldMeta[];
  initialCsvRaw?: string;
  initialStep?: 1 | 2 | 3;
  initialCustomMapping?: Record<string, string>;
  initialDealImportMode?: GenericDealImportMode;
  initialImportMode?: 'standard' | 'gtm_router';
  initialDateFormat?: MigrationDateFormat;
  initialIncompleteManifests?: IncompleteImportManifestSummary[];
  initialPersistedOperations?: PersistedCsvImportOperation[];
  onClose: () => void;
  onImported: (summary: string) => void;
}) {
  const access = useDirectoryAccess();
  const [fileName, setFileName] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [source, setSource] = useState<CsvImportSource>('generic');
  const [importMode, setImportMode] = useState<'standard' | 'gtm_router'>(() =>
    objectSlug === 'person' && initialImportMode === 'gtm_router' ? 'gtm_router' : 'standard',
  );
  const [dealImportMode, setDealImportMode] = useState<GenericDealImportMode>(() => initialDealImportMode ?? 'none');
  const [numberFormat, setNumberFormat] = useState<MigrationNumberFormat>('auto');
  const [dateFormat, setDateFormat] = useState<MigrationDateFormat>(() => initialDateFormat ?? 'auto');
  const [originBucket, setOriginBucket] = useState('');
  const [csvRaw, setCsvRaw] = useState(() => initialCsvRaw ?? '');
  const [customMapping, setCustomMapping] = useState<Record<string, string>>(() => initialCustomMapping ?? {});
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [dryRunPlan, setDryRunPlan] = useState<MigrationDryRunPlan | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [dryRunNonce, setDryRunNonce] = useState(0);
  const [planConfirmed, setPlanConfirmed] = useState(false);
  const [droppedEmailColsConfirmed, setDroppedEmailColsConfirmed] = useState(false);
  const [reconciliationReport, setReconciliationReport] = useState<Record<string, unknown> | null>(null);
  const [serverIncompleteManifests, setServerIncompleteManifests] = useState<IncompleteImportManifestSummary[]>(
    () => initialIncompleteManifests ?? [],
  );
  const [localPendingOps, setLocalPendingOps] = useState<PersistedCsvImportOperation[]>(
    () => initialPersistedOperations ?? readPersistedCsvImportOperations(),
  );
  const [dismissedRecoveryKey, setDismissedRecoveryKey] = useState<string | null>(null);
  const [createOnlyDuplicateConfirmed, setCreateOnlyDuplicateConfirmed] = useState(false);
  const [manifestRefreshNonce, setManifestRefreshNonce] = useState(0);
  const [studioOpen, setStudioOpen] = useState(false);

  const isStandardObject = objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal';
  const uniqueFields = useMemo(() => getUniqueCustomFields(customFields), [customFields]);
  const [selectedUniqueField, setSelectedUniqueField] = useState<string>(() => uniqueFields[0]?.slug ?? '');
  useEffect(() => {
    if (isStandardObject) return;
    setSelectedUniqueField((prev) =>
      uniqueFields.some((f) => f.slug === prev) ? prev : (uniqueFields[0]?.slug ?? ''),
    );
  }, [isStandardObject, uniqueFields]);

  const dedupKey = resolveCsvUniqueField(
    objectSlug,
    customFields,
    objectSlug === 'deal' ? dealImportMode : selectedUniqueField,
  );
  const missingCustomUniqueField = !isStandardObject && !dedupKey;
  const uniqueFieldOptions = useMemo<CrmSelectOption[]>(
    () =>
      uniqueFields.map((f) => ({
        value: f.slug,
        label: f.label && f.label !== f.slug ? `${f.label} (${f.slug})` : f.slug,
      })),
    [uniqueFields],
  );
  const targetFields = useMemo(
    () => getCsvTargetFields(objectSlug, customFields, dedupKey ?? undefined),
    [customFields, dedupKey, objectSlug],
  );
  const targetFieldOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: '__skip', label: 'Skip this column' },
      ...targetFields.map((f) => ({
        value: f.slug,
        label:
          objectSlug === 'company'
            ? ({
                name: 'Company name',
                domain_norm: 'Website',
                owner_id: 'Owner',
                arr_cents: 'Customer ARR',
                annual_revenue_cents: 'Annual revenue (profile)',
                estimated_arr_cents: 'Estimated ARR (profile)',
                lifecycle_stage: 'Lifecycle',
              } as Record<string, string>)[f.slug] ?? f.label
            : f.label,
      })),
    ],
    [targetFields, objectSlug],
  );

  const parsed = useMemo(() => parsePreviewCsv(csvRaw), [csvRaw]);
  const rowWidthErrors = parsed.rowWidthErrors ?? [];
  const selectedSourceDef = useMemo(() => getCsvImportSource(source), [source]);
  const effectiveMapping = useMemo(() => {
    const auto = autoMapCsvHeaders(parsed.headers, objectSlug, customFields, source);
    return { ...auto, ...customMapping };
  }, [customFields, customMapping, objectSlug, parsed.headers, source]);

  const normalized = useMemo(
    () =>
      buildNormalizedCsv(parsed, effectiveMapping, dedupKey ?? '', {
        numberFormat,
        dateFormat,
        requiredField: objectSlug === 'deal' && dedupKey === 'none' ? 'title' : undefined,
      }),
    [dateFormat, dedupKey, effectiveMapping, numberFormat, objectSlug, parsed],
  );
  const normalizedFileSha256 = useMemo(
    () => (normalized.csvText && normalized.validRowCount > 0 ? computeCsvTextSha256(normalized.csvText) : null),
    [normalized.csvText, normalized.validRowCount],
  );
  const operationFingerprint = useMemo(
    () =>
      normalized.csvText && normalized.validRowCount > 0 && dedupKey
        ? computeCsvOperationFingerprint({
            objectSlug,
            uniqueField: dedupKey,
            csvText: normalized.csvText,
            mapping: effectiveMapping,
          })
        : null,
    [dedupKey, effectiveMapping, normalized.csvText, normalized.validRowCount, objectSlug],
  );
  const gtmBatch = useMemo(
    () =>
      objectSlug === 'person' && importMode === 'gtm_router'
        ? extractGtmRouterRows(parsed, effectiveMapping, originBucket, 100)
        : null,
    [effectiveMapping, importMode, objectSlug, originBucket, parsed],
  );

  const [step, setStep] = useState<number>(() => initialStep ?? 1);
  const [result, setResult] = useState('');
  const [failures, setFailures] = useState<ImportFailure[]>([]);
  const submitted = useRef(false);
  const inFlight = useRef(false);
  const preset = isStandardObject && !gtmBatch && selectedSourceDef.usesIncumbentMigrator;
  const droppedEmailColumns = useMemo(
    () => (!preset ? detectDroppedEmailIdentityColumns(parsed, effectiveMapping, objectSlug, { importMode }) : []),
    [effectiveMapping, importMode, objectSlug, parsed, preset],
  );
  const droppedEmailColumnsKey = droppedEmailColumns.map((c) => `${c.header}:${c.identityCount}`).join('|');
  const requiresDroppedEmailAck = !preset && droppedEmailColumns.length > 0;

  const matchedIncompleteRaw = useMemo(
    () =>
      !preset && !gtmBatch
        ? findMatchingIncompleteImport({
            objectSlug,
            uniqueField: dedupKey,
            fileSha256: normalizedFileSha256,
            operationFingerprint,
            localOps: localPendingOps,
            serverManifests: serverIncompleteManifests,
          })
        : null,
    [
      dedupKey,
      gtmBatch,
      localPendingOps,
      normalizedFileSha256,
      objectSlug,
      operationFingerprint,
      preset,
      serverIncompleteManifests,
    ],
  );
  const activeIncompleteImport =
    matchedIncompleteRaw && dismissedRecoveryKey !== matchedIncompleteRaw.key ? matchedIncompleteRaw : null;
  const startAnotherBlocked = shouldBlockNewCreateOnlyImport(
    activeIncompleteImport,
    dedupKey,
    createOnlyDuplicateConfirmed,
  );

  useEffect(() => {
    setDryRunPlan(null);
    setDryRunError(null);
    setPlanConfirmed(false);
    setReconciliationReport(null);
  }, [csvRaw, dateFormat, numberFormat, objectSlug, source]);

  useEffect(() => {
    setDismissedRecoveryKey(null);
    setCreateOnlyDuplicateConfirmed(false);
  }, [normalizedFileSha256, dedupKey, objectSlug]);

  useEffect(() => {
    if (!open || preset || gtmBatch || result) return;
    if (!initialPersistedOperations) {
      setLocalPendingOps(readPersistedCsvImportOperations());
    }
    let cancelled = false;
    const qs = new URLSearchParams({ object_slug: objectSlug });
    if (dedupKey) qs.set('unique_field', dedupKey);
    if (normalizedFileSha256) qs.set('file_sha256', normalizedFileSha256);
    void (async () => {
      try {
        const res = await fetch(`/api/crm/bulk/csv/manifests?${qs.toString()}`, { cache: 'no-store' });
        if (cancelled || !res.ok) return;
        const json = (await res.json().catch(() => null)) as { ok?: boolean; manifests?: IncompleteImportManifestSummary[] } | null;
        if (!cancelled && json?.ok && Array.isArray(json.manifests)) {
          setServerIncompleteManifests(json.manifests);
        }
      } catch {
        // Offline or preview fallback; localStorage persisted operations still surface recovery UI
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dedupKey, gtmBatch, initialPersistedOperations, manifestRefreshNonce, normalizedFileSha256, objectSlug, open, preset, result]);

  useEffect(() => {
    setDroppedEmailColsConfirmed(false);
  }, [csvRaw, droppedEmailColumnsKey, objectSlug, source]);

  useEffect(() => {
    if (!open || !preset || step !== 3 || result || !csvRaw.trim()) return;
    if (objectSlug !== 'company' && objectSlug !== 'person' && objectSlug !== 'deal') return;
    if (source === 'generic') return;

    let cancelled = false;
    setDryRunLoading(true);
    setDryRunError(null);
    setPlanConfirmed(false);

    const payload = buildMigrationRequestPayload({
      source,
      objectSlug,
      csvRaw,
      dryRun: true,
      numberFormat,
      dateFormat,
    });

    void (async () => {
      try {
        const res = await fetch('/api/crm/import/migrate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (cancelled) return;
        if (res.status === 401) {
          setDryRunPlan(null);
          setDryRunError('Sign in required to preview migration plan. Sign in and try again.');
          return;
        }
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !json?.ok) {
          const apiError = (json?.error as { message?: string } | undefined)?.message;
          setDryRunPlan(null);
          setDryRunError(apiError ?? `Migration dry-run preview failed (${res.status}).`);
          return;
        }
        const plan = parseMigrationDryRunPlan(json, source);
        if (!plan) {
          setDryRunPlan(null);
          setDryRunError('Unexpected response from migration dry-run preview.');
          return;
        }
        setDryRunPlan(plan);
      } catch {
        if (!cancelled) {
          setDryRunPlan(null);
          setDryRunError('Could not load server migration preview. Check connection and retry.');
        }
      } finally {
        if (!cancelled) setDryRunLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [csvRaw, dateFormat, dryRunNonce, numberFormat, objectSlug, open, preset, result, source, step]);

  useDraftNavigation(open && !!csvRaw && !result);
  if (!open) return null;

  const close = () => {
    if (importing) return;
    if (!result && csvRaw) {setDiscardOpen(true); return;}
    onClose();
  };
  const isDealCreateOnly = objectSlug === 'deal' && !preset && dedupKey === 'none';
  const requiredRowField = isDealCreateOnly ? 'title' : dedupKey;
  const keyName =
    objectSlug === 'company'
      ? 'domain'
      : objectSlug === 'person'
        ? 'email'
        : objectSlug === 'deal'
          ? isDealCreateOnly
            ? 'deal name'
            : 'external ID'
          : (uniqueFields.find((f) => f.slug === dedupKey)?.label ?? dedupKey ?? 'unique field');
  const keyIndex = requiredRowField
    ? parsed.headers.findIndex((header) => effectiveMapping[header] === requiredRowField)
    : -1;
  const cellsBySourceRow = new Map<number, string[]>();
  parsed.rows.forEach((row, index) => {
    const sourceRow = parsed.rowSourceNumbers?.[index] ?? index + 1;
    cellsBySourceRow.set(sourceRow, row);
  });
  for (const w of parsed.widthErrorEntries ?? []) {
    cellsBySourceRow.set(w.row, w.cells);
  }

  // Single unified row-validation source of truth:
  // - Generic mode uses `normalized.rejectedRows` & `normalized.submittedSourceRows` directly
  //   so invalid amounts, invalid/conflicting currencies, missing keys, and malformed width rows
  //   are NEVER shown as "Ready" and ALWAYS retain their exact 1-based physical source row number.
  // - GTM router mode validates emails, dedupes, and enforces the 100-contact cap with physical row numbers.
  // - Preset mode forwards raw CSV to server dry-run / migration and tracks client-detected width errors.
  const skipped: ImportFailure[] = [];
  const submittedRows: number[] = [];
  if (gtmBatch) {
    for (const w of parsed.widthErrorEntries ?? []) {
      skipped.push({ row: w.row, reason: w.reason });
    }
    const seen = new Set<string>();
    parsed.rows.forEach((row, index) => {
      const sourceRow = parsed.rowSourceNumbers?.[index] ?? index + 1;
      const keyHeader = keyIndex >= 0 ? parsed.headers[keyIndex] : undefined;
      const key = requiredRowField && keyIndex >= 0
        ? normalizeCellValue(requiredRowField, row[keyIndex] ?? '', keyHeader).toLowerCase()
        : '';
      const reason = !key || !key.includes('@') ? 'Missing or invalid ' + keyName :
        seen.has(key) ? 'Duplicate email' :
        submittedRows.length >= 100 ? 'Beyond the first 100 contacts' : '';
      if (reason) skipped.push({ row: sourceRow, reason });
      else { seen.add(key); submittedRows.push(sourceRow); }
    });
    skipped.sort((a, b) => a.row - b.row);
  } else if (!preset) {
    skipped.push(...normalized.rejectedRows);
    submittedRows.push(...normalized.submittedSourceRows);
  } else {
    for (const w of parsed.widthErrorEntries ?? []) {
      skipped.push({ row: w.row, reason: w.reason });
    }
  }
  const totalSourceRows = parsed.totalSourceRows ?? (parsed.rows.length + rowWidthErrors.length);
  const count = gtmBatch?.rows.length ?? (preset ? parsed.rows.length : normalized.validRowCount);
  const plural =
    objectSlug === 'company'
      ? 'companies'
      : objectSlug === 'person'
        ? 'people'
        : objectSlug === 'deal'
          ? 'deals'
          : (objectLabel?.toLowerCase() ?? formatHumanLabel(objectSlug).toLowerCase() + 's');
  const finish = (summary: string, failed: ImportFailure[] = []) => {
    setResult(summary);
    const mergedFailures = [...skipped, ...failed].sort((a, b) => a.row - b.row);
    setFailures(mergedFailures);
    onImported(summary);
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    setErrorMsg(null);
    const text = await file.text();
    setFileName(file.name);
    setCsvRaw(text);
    setCustomMapping({});
  };

  const handleLoadSample = () => {
    setFileName(source === 'generic' ? 'Sample CSV' : `${selectedSourceDef.label} (sample)`);
    setErrorMsg(null);
    if (importMode === 'gtm_router') setOriginBucket('linkedin_post_engager');
    const standardSample =
      objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal'
        ? getSampleCsvForImport(objectSlug, source)
        : dedupKey && dedupKey !== 'name'
          ? `name,${dedupKey}\nSample ${formatHumanLabel(objectSlug)} 1,${objectSlug.toUpperCase()}-001\nSample ${formatHumanLabel(objectSlug)} 2,${objectSlug.toUpperCase()}-002`
          : `name\nSample ${formatHumanLabel(objectSlug)} 1\nSample ${formatHumanLabel(objectSlug)} 2`;
    setCsvRaw(
      objectSlug === 'person' && importMode === 'gtm_router'
        ? SAMPLE_LINKEDIN_AUDIENCE_CSV
        : standardSample,
    );
    setCustomMapping({});
  };

  const handleImport = async (opts?: { resumeManifestId?: string | null; forceNewManifest?: boolean }) => {
    const isExplicitRecovery = Boolean(opts?.resumeManifestId || opts?.forceNewManifest);
    if (!access.canWrite() || inFlight.current || importing || !count || missingCustomUniqueField || !dedupKey) return;
    if (submitted.current && !isExplicitRecovery) return;
    if (requiresDroppedEmailAck && !droppedEmailColsConfirmed) {
      setErrorMsg('Acknowledge skipped email identity columns before proceeding with import.');
      return;
    }
    const resumeManifestId = opts?.forceNewManifest ? null : (opts?.resumeManifestId ?? null);
    if (!preset && !gtmBatch && !resumeManifestId && activeIncompleteImport && !opts?.forceNewManifest) {
      if (dedupKey === 'none') {
        setErrorMsg('Resume the interrupted create-only import or explicitly confirm duplicate creation risk before starting another import.');
        return;
      }
    }
    if (objectSlug === 'person' && importMode === 'gtm_router') {
      const batchRows = gtmBatch?.rows ?? [];
      if (batchRows.length === 0) {
        setErrorMsg('Map a work email column and add at least one valid address before routing leads.');
        return;
      }
      submitted.current = true;
      inFlight.current = true;
      const failed: ImportFailure[] = [];
      setImporting(true);
      setErrorMsg(null);
      let routed = 0;
      let highCount = 0;
      let midCount = 0;
      let lowCount = 0;
      let promotedCount = 0;
      let draftsQueued = 0;
      let suppressedCount = 0;
      try {
        for (const [index, payload] of batchRows.entries()) {
          if (!access.canWrite()) {
            failed.push({ row: submittedRows[index]!, reason: 'Permissions unavailable' });
            continue;
          }
          const res = await fetch('/api/crm/gtm/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => null);
          if (res?.status === 401) {
            submitted.current = false;
            setErrorMsg('Sign in required to route leads. Sign in and try again.');
            return;
          }
          const json = res?.ok
            ? ((await res.json().catch(() => null)) as {
                ok?: boolean;
                proposal_queued?: boolean;
                consent_state?: string | null;
                suppressed_contacts?: number;
                router?: { motion_lane?: string; promoted?: boolean };
              } | null)
            : null;
          if (res?.ok && json?.ok) {
            routed += 1;
            const lane = json.router?.motion_lane;
            if (lane === 'HIGH') highCount += 1;
            else if (lane === 'MID') midCount += 1;
            else lowCount += 1;
            if (json.router?.promoted) promotedCount += 1;
            if (json.proposal_queued) draftsQueued += 1;
            if (json.consent_state === 'withdrawn' || (json.suppressed_contacts ?? 0) > 0) {
              suppressedCount += 1;
            }
          } else {
            failed.push({ row: submittedRows[index]!, reason: res ? 'Request failed (' + res.status + ')' : 'No confirmation' });
          }
        }
        const suppressedNote = suppressedCount > 0 ? ` Suppressed (opt-out) ${suppressedCount}.` : '';
        finish(`Routed ${routed} of ${batchRows.length}. Personal follow-up ${highCount}, review ${midCount}, nurture ${lowCount}. Promoted ${promotedCount}. Drafts queued ${draftsQueued}.${suppressedNote}`, failed);
      } catch {
        setErrorMsg('Routing unconfirmed. Check People before starting another import.');
      } finally {
        inFlight.current = false;
        setImporting(false);
      }
      return;
    }

    if (!count) {
      setErrorMsg(`No valid rows with a mapped "${keyName}" column found to import.`);
      return;
    }
    if (preset) {
      if (source === 'generic' || (objectSlug !== 'company' && objectSlug !== 'person' && objectSlug !== 'deal')) {
        setErrorMsg('Invalid migration preset configuration.');
        return;
      }
      if (!dryRunPlan || !planConfirmed) {
        setErrorMsg('Review and confirm the server migration dry-run plan before applying.');
        return;
      }
    }
    submitted.current = true;
    inFlight.current = true;
    const failed: ImportFailure[] = [];
    setImporting(true);
    setErrorMsg(null);
    try {
      let res: Response;
      if (preset) {
        const payload = buildMigrationRequestPayload({
          source: source as Exclude<CsvImportSource, 'generic'>,
          objectSlug: objectSlug as 'company' | 'person' | 'deal',
          csvRaw,
          dryRun: false,
          numberFormat,
          dateFormat,
        });
        res = await fetch('/api/crm/import/migrate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        const chunkSize = 250;
        const fileSha256 = normalizedFileSha256 ?? computeCsvTextSha256(normalized.csvText);
        const fingerprint =
          operationFingerprint ??
          computeCsvOperationFingerprint({
            objectSlug,
            uniqueField: dedupKey,
            csvText: normalized.csvText,
            mapping: effectiveMapping,
          });
        const pendingOp: PersistedCsvImportOperation = {
          operationFingerprint: fingerprint,
          fileSha256,
          manifestId: resumeManifestId,
          objectSlug,
          uniqueField: dedupKey,
          totalRows: count,
          chunkSize,
          ...(fileName ? { fileName } : {}),
          startedAt: new Date().toISOString(),
          status: 'running',
          committedChunks: activeIncompleteImport?.committedChunks ?? [],
          totalChunks: Math.ceil(count / chunkSize),
        };
        setLocalPendingOps(upsertPersistedCsvImportOperation(pendingOp));

        res = await fetch('/api/crm/bulk/csv/chunked', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            object_slug: objectSlug,
            unique_field: dedupKey,
            csv_text: normalized.csvText,
            chunk_size: chunkSize,
            file_sha256: fileSha256,
            ...(resumeManifestId ? { manifest_id: resumeManifestId, resume: true } : {}),
          }),
        });
      }

      if (res.status === 401) {
        submitted.current = false;
        setErrorMsg('Sign in required to import records. Sign in and try again.');
        return;
      }

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !json?.ok) {
        if (res.status >= 400 && res.status < 500) {
          submitted.current = false;
          if (!preset) {
            setLocalPendingOps(
              removePersistedCsvImportOperation({
                operationFingerprint,
                manifestId: resumeManifestId,
                fileSha256: normalizedFileSha256,
                objectSlug,
                uniqueField: dedupKey,
              }),
            );
            setManifestRefreshNonce((n) => n + 1);
          }
        } else if (!preset) {
          setDismissedRecoveryKey(null);
          setCreateOnlyDuplicateConfirmed(false);
          setManifestRefreshNonce((n) => n + 1);
        }
        const apiError = (json?.error as { message?: string } | undefined)?.message;
        setErrorMsg(apiError ?? `Import request failed (${res.status}). Check records before trying again.`);
        return;
      }
      if (preset) {
        setReconciliationReport(json);
        const summary = formatMigrateImportSummary(json.imported, objectSlug, parsed.rows.length, json.warnings);
        if (!summary) throw new Error();
        finish(summary);
      } else {
        if (typeof json.processedRows !== 'number' || typeof json.failedRows !== 'number') throw new Error();
        const returnedManifestId = typeof json.manifestId === 'string' && json.manifestId ? json.manifestId : resumeManifestId;
        const returnedStatus = typeof json.status === 'string' ? json.status : 'completed';
        const rec =
          json.reconciliation && typeof json.reconciliation === 'object' && !Array.isArray(json.reconciliation)
            ? (json.reconciliation as { unconfirmed?: number; balanced?: boolean })
            : null;
        const isFullyConfirmed =
          returnedStatus === 'completed' &&
          (rec === null || (Number(rec.unconfirmed ?? 0) === 0 && rec.balanced !== false));

        if (isFullyConfirmed) {
          setLocalPendingOps(
            removePersistedCsvImportOperation({
              operationFingerprint,
              manifestId: returnedManifestId,
              fileSha256: normalizedFileSha256,
              objectSlug,
              uniqueField: dedupKey,
            }),
          );
          setServerIncompleteManifests((prev) => prev.filter((m) => m.id !== returnedManifestId));
        } else if (normalizedFileSha256 && operationFingerprint) {
          setLocalPendingOps(
            upsertPersistedCsvImportOperation({
              operationFingerprint,
              fileSha256: normalizedFileSha256,
              manifestId: returnedManifestId,
              objectSlug,
              uniqueField: dedupKey,
              totalRows: count,
              chunkSize: 250,
              ...(fileName ? { fileName } : {}),
              startedAt: new Date().toISOString(),
              status: 'partial',
              committedChunks: activeIncompleteImport?.committedChunks ?? [],
              totalChunks: Math.ceil(count / 250),
            }),
          );
          setManifestRefreshNonce((n) => n + 1);
        }

        if (Array.isArray(json.errors) && json.errors.length > 0) {
          for (const rawErr of json.errors as Array<Record<string, unknown>>) {
            const idx = Number(rawErr.sourceRowNumber ?? rawErr.row ?? rawErr.sourceRow ?? 0);
            const reason = String(rawErr.message ?? rawErr.error ?? 'Rejected');
            failed.push({ row: submittedRows[idx - 1] ?? idx, reason: reason || 'Rejected' });
          }
        } else {
          for (const [index, , reason] of parsePreviewCsv(String(json.errorCsv ?? '')).rows) {
            failed.push({ row: submittedRows[Number(index) - 1] ?? Number(index), reason: reason || 'Rejected' });
          }
        }
        setReconciliationReport(json);
        const rejected = json.failedRows + skipped.length;
        finish(`${json.processedRows} ${json.processedRows === 1 ? objectSlug : plural} imported.` +
          (rejected ? ` ${rejected} ${rejected === 1 ? 'row needs' : 'rows need'} changes.` : ''), failed);
      }
    } catch {
      if (!preset) {
        setDismissedRecoveryKey(null);
        setCreateOnlyDuplicateConfirmed(false);
        setManifestRefreshNonce((n) => n + 1);
      }
      setErrorMsg('Import unconfirmed. Resume the interrupted import below or check records before starting another import.');
    } finally {
      inFlight.current = false;
      setImporting(false);
    }
  };

  const issues = result ? failures : skipped;
  const reasons = new Map(skipped.map(issue => [issue.row, issue.reason]));
  const nameColumn = parsed.headers.findIndex(header => effectiveMapping[header] === (objectSlug === 'deal'
    ? 'title' : objectSlug === 'person' ? 'first_name' : 'name'));
  const lastNameColumn = objectSlug === 'person'
    ? parsed.headers.findIndex(header => effectiveMapping[header] === 'last_name') : -1;
  const singleColumnMappedTargets = parsed.headers
    .map((header) => effectiveMapping[header] ?? '')
    .filter((target) => target.length > 0 && !MULTI_COLUMN_CSV_TARGETS.has(target));
  const ambiguous = !preset && (
    new Set(singleColumnMappedTargets).size !== singleColumnMappedTargets.length ||
    new Set(parsed.headers).size !== parsed.headers.length
  );
  const missingMappedKey = !preset && !gtmBatch && keyIndex === -1;
  const presetPrimaryKey = objectSlug === 'company' ? 'companies' : objectSlug === 'person' ? 'people' : 'deals';
  const presetWouldCreate = dryRunPlan?.wouldCreate[presetPrimaryKey] ?? 0;
  const presetWouldUpdate = dryRunPlan?.wouldUpdate[presetPrimaryKey] ?? 0;
  const presetSkippedRows = dryRunPlan
    ? Math.max(0, parsed.rows.length - (presetWouldCreate + presetWouldUpdate))
    : 0;
  const presetCurrencyTotals = dryRunPlan ? formatCurrencyTotals(dryRunPlan.totalDealAmountByCurrency) : [];
  const activeSuppressedCount = gtmBatch ? gtmBatch.suppressedContacts : normalized.suppressedCount;
  const nextDisabled =
    missingCustomUniqueField ||
    Boolean(parsed.parseError) ||
    !parsed.rows.length ||
    (gtmBatch !== null && !originBucket) ||
    (step === 2 && (!count || ambiguous || missingMappedKey));
  const back = <Button variant="secondary" onClick={() => setStep(step - 1)}>Back</Button>;
  const next = <Button variant="ink" disabled={nextDisabled} onClick={() => setStep(step + 1)}>Next</Button>;
  const cancel = <Button variant="secondary" disabled={importing} onClick={close}>
    {result ? 'Back to ' + plural : submitted.current ? 'Close' : 'Cancel'}
  </Button>;
  return (
    <DirectoryTask objectSlug={objectSlug} title={'Import ' + plural} busy={importing} onClose={close}
      menu={step === 2 && cancel}
      actions={step === 2 && <>{back}{next}</>}>
        <Steps items={['File', 'Columns', 'Check']} current={step} />
        {!result && !preset && !gtmBatch && activeIncompleteImport && (
          <div className="crm-subtle-banner crm-sample-note" role="region" aria-label="Interrupted import recovery">
            <TriangleAlert size={16} aria-hidden />
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <div>
                <strong>Interrupted {plural} import detected</strong>
                {activeIncompleteImport.manifestId ? ` (manifest ${activeIncompleteImport.manifestId})` : ''}:{' '}
                {activeIncompleteImport.committedChunks.length} of {Math.max(1, activeIncompleteImport.totalChunks)}{' '}
                {activeIncompleteImport.totalChunks === 1 ? 'chunk' : 'chunks'} committed
                {activeIncompleteImport.totalRows > 0 ? ` across ${activeIncompleteImport.totalRows} rows` : ''}{' '}
                ({activeIncompleteImport.status}).
                {activeIncompleteImport.uniqueField === 'none'
                  ? ' This is a create-only import without a unique match key; starting a new import without resuming can duplicate already-committed records.'
                  : ''}
              </div>
              {!activeIncompleteImport.exactFileMatch && (
                <small>
                  Re-select or paste the same CSV file to verify its SHA-256 fingerprint and resume without duplicating committed chunks.
                </small>
              )}
              {activeIncompleteImport.uniqueField === 'none' && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    aria-label="Confirm duplicate creation risk for create-only import"
                    checked={createOnlyDuplicateConfirmed}
                    disabled={importing}
                    onChange={(e) => setCreateOnlyDuplicateConfirmed(e.target.checked)}
                  />
                  <span>
                    I understand starting another create-only import may duplicate records already committed in the interrupted import.
                  </span>
                </label>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                <Button
                  variant="ink"
                  disabled={
                    importing ||
                    !activeIncompleteImport.exactFileMatch ||
                    !activeIncompleteImport.manifestId ||
                    !count ||
                    ambiguous ||
                    missingMappedKey ||
                    (requiresDroppedEmailAck && !droppedEmailColsConfirmed)
                  }
                  onClick={() => void handleImport({ resumeManifestId: activeIncompleteImport.manifestId })}
                >
                  Resume existing import
                </Button>
                <Button
                  variant="secondary"
                  disabled={importing || startAnotherBlocked}
                  onClick={() => {
                    submitted.current = false;
                    setDismissedRecoveryKey(activeIncompleteImport.key);
                    setErrorMsg(null);
                  }}
                >
                  Start another import
                </Button>
              </div>
            </div>
          </div>
        )}
        {errorMsg && <p role="alert">{errorMsg}</p>}
        {parsed.parseError && <p role="alert">{parsed.parseError}</p>}
        {rowWidthErrors.length > 0 && (
          <div className="crm-subtle-banner crm-sample-note" role="alert" aria-label="Malformed CSV rows">
            <TriangleAlert size={16} aria-hidden />
            <div>
              <strong>
                {rowWidthErrors.length} malformed {rowWidthErrors.length === 1 ? 'row has' : 'rows have'} an inconsistent column count and {rowWidthErrors.length === 1 ? 'was' : 'were'} skipped:
              </strong>
              <ul>
                {rowWidthErrors.slice(0, 10).map((err, index) => (
                  <li key={index}>{err}</li>
                ))}
                {rowWidthErrors.length > 10 && (
                  <li>…and {rowWidthErrors.length - 10} more malformed rows.</li>
                )}
              </ul>
            </div>
          </div>
        )}
        {step === 1 && <>
        <div className="crm-subtle-banner crm-sample-note" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <span>
            <strong>Migrating a full CRM (HubSpot, Salesforce, Folk, Attio)?</strong> Upload Companies, People, Deals, and Activities together with SHA-256 reconciliation and 1-click rollback.
          </span>
          <Button variant="secondary" type="button" onClick={() => setStudioOpen(true)}>
            Open Migration Studio
          </Button>
        </div>
        {objectSlug === 'person' && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }} role="tablist" aria-label="Import pipeline mode">
            <button
              type="button"
              role="tab"
              aria-selected={importMode === 'standard'}
              className="crm-chip-toggle"
              data-active={importMode === 'standard' ? 'true' : undefined}
              onClick={() => setImportMode('standard')}
            >
              Import people
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={importMode === 'gtm_router'}
              className="crm-chip-toggle"
              data-active={importMode === 'gtm_router' ? 'true' : undefined}
              onClick={() => setImportMode('gtm_router')}
            >
               Route leads
            </button>
          </div>
        )}

        <div style={{ display: 'grid', gap: '0.625rem', alignItems: 'end' }}>
          {objectSlug === 'person' && importMode === 'gtm_router' ? (
            <div className="crm-form-field">
              <label htmlFor="csv-origin-bucket" className="crm-form-label">Where the leads came from</label>
              <SelectField
                id="csv-origin-bucket"
                aria-label="Original source"
                value={originBucket}
                options={BATCH_ORIGIN_BUCKET_OPTIONS}
                    placeholder="Choose a source"
                onValueChange={setOriginBucket}
              />
            </div>
          ) : isStandardObject ? (
            <>
              <div className="crm-form-field">
                <label htmlFor="csv-source" className="crm-form-label">Where the file comes from</label>
                <SelectField
                  id="csv-source"
                  aria-label="CSV export source"
                  value={source}
                  options={SOURCE_OPTIONS}
                  onValueChange={(val) => setSource(val as CsvImportSource)}
                />
                <small>{selectedSourceDef.exportHint}</small>
              </div>
              {objectSlug === 'deal' && !preset && (
                <div className="crm-form-field">
                  <label htmlFor="csv-deal-mode" className="crm-form-label">How to match deals</label>
                  <SelectField
                    id="csv-deal-mode"
                    aria-label="How to match deals"
                    value={dealImportMode}
                    options={DEAL_IMPORT_MODE_OPTIONS}
                    onValueChange={(val) => setDealImportMode(val === 'external_id' ? 'external_id' : 'none')}
                  />
                  <small>
                    {dealImportMode === 'external_id'
                      ? 'Rows with an External ID / Record ID update matching deals and create new ones when unmatched.'
                      : 'Creates a new deal for each row. Duplicate deal names are never silently merged.'}
                  </small>
                </div>
              )}
              {preset && (
                <div className="crm-form-field">
                  <label htmlFor="csv-number-format" className="crm-form-label">Number format</label>
                  <SelectField
                    id="csv-number-format"
                    aria-label="Number format"
                    value={numberFormat}
                    options={NUMBER_FORMAT_OPTIONS}
                    onValueChange={(val) => setNumberFormat(val as MigrationNumberFormat)}
                  />
                  <small>Select US or EU if amounts use 3-digit separators like 1.234 or 1,234.</small>
                </div>
              )}
              {objectSlug === 'deal' && (
                <div className="crm-form-field">
                  <label htmlFor="csv-date-format" className="crm-form-label">Close date format</label>
                  <SelectField
                    id="csv-date-format"
                    aria-label="Close date format"
                    value={dateFormat}
                    options={DATE_FORMAT_OPTIONS}
                    onValueChange={(val) => setDateFormat(val as MigrationDateFormat)}
                  />
                  <small>Auto parses ISO and unambiguous dates (e.g. 12/31/2024) and flags ambiguous dates like 04/05/2024.</small>
                </div>
              )}
            </>
          ) : missingCustomUniqueField ? (
            <div className="crm-gate-callout" role="alert">
              CSV import for {plural} requires a unique field to match records. Add a unique field in Studio (Settings → Fields and objects) before importing.
            </div>
          ) : (
            <div className="crm-form-field">
              <label htmlFor="csv-unique-field" className="crm-form-label">Unique field for matching</label>
              <CrmSelect
                id="csv-unique-field"
                ariaLabel="Unique field for matching"
                value={dedupKey ?? ''}
                options={uniqueFieldOptions}
                onChange={setSelectedUniqueField}
              />
              <small>Rows with the same value in this unique field update existing {plural} instead of creating duplicates.</small>
            </div>
          )}
          <div className="crm-csv-drop" onDragOver={event => event.preventDefault()} onDrop={event => {
            event.preventDefault();
            void handleFileChange(event.dataTransfer.files[0] ?? null);
          }}>
            <Upload aria-hidden="true" size={18}/><strong>{fileName || 'Drop a CSV file here'}</strong>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => void handleFileChange(e.target.files?.[0] ?? null)}
            />
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => fileRef.current?.click()}>
               Choose file
            </button>
            <button type="button" className="crm-btn crm-btn-sm crm-btn-ghost" onClick={handleLoadSample}>
              Use a sample file
            </button>
          </div>
        </div>

        <div className="crm-form-field">
          <label htmlFor="csv-paste" className="crm-form-label">Or paste the rows</label>
          <textarea
            id="csv-paste"
            className="crm-input crm-mono"
            rows={4}
            placeholder={objectSlug === 'company' ? 'name,domain,industry,owner' : 'Paste headers and rows here'}
            value={csvRaw}
            onChange={(e) => {
              setFileName('Pasted rows');
              setCsvRaw(e.target.value);
              setCustomMapping({});
            }}
            style={{ lineHeight: 1.45, resize: 'vertical' }}
          />
        </div>

          {objectSlug === 'company' && !preset && <p>A company with the same website is updated, not added twice.</p>}
        </>}
        {step > 1 && !result && <>
          {step === 2 && <div className="crm-figures">
            <span>Rows in the file<strong>{totalSourceRows}</strong>{fileName}</span>
            <span>New {plural}<strong>—</strong></span>
            <span>Already here, will update<strong>—</strong></span>
            <span>Cannot be read<strong>{skipped.length || '—'}</strong>{skipped[0]?.reason}</span>
          </div>}
          {step === 3 && !preset && <div className="crm-import-context">
            <div className="crm-form-field">
              <label className="crm-form-label" htmlFor="review-mode">Import as</label>
              <SelectField id="review-mode" aria-label="Import as" value={importMode}
                disabled={importing || objectSlug !== 'person'}
                options={[{value:'standard',label:plural[0]!.toUpperCase() + plural.slice(1)},
                  ...(objectSlug === 'person' ? [{value:'gtm_router',label:'Incoming leads'}] : [])]}
                onValueChange={value => {
                  setImportMode(value === 'gtm_router' ? 'gtm_router' : 'standard');
                  setStep(value === 'gtm_router' && !originBucket ? 1 : 2);
                }}/>
            </div>
            <div className="crm-form-field">
              <label className="crm-form-label" htmlFor="review-source">Source</label>
              <SelectField id="review-source" aria-label="Source" disabled={importing}
                value={gtmBatch ? originBucket : source}
                options={gtmBatch ? BATCH_ORIGIN_BUCKET_OPTIONS : SOURCE_OPTIONS}
                onValueChange={value => {
                  if (gtmBatch) setOriginBucket(value);
                  else setSource(value as CsvImportSource);
                  setStep(2);
                }}/>
            </div>
            {objectSlug === 'deal' && (
              <div className="crm-form-field">
                <label className="crm-form-label" htmlFor="review-date-format">Close date format</label>
                <SelectField
                  id="review-date-format"
                  aria-label="Close date format"
                  disabled={importing}
                  value={dateFormat}
                  options={DATE_FORMAT_OPTIONS}
                  onValueChange={(val) => setDateFormat(val as MigrationDateFormat)}
                />
              </div>
            )}
            {gtmBatch && (
              <p>
                Routing scores, assigns and can schedule follow-up.
                {gtmBatch.suppressedContacts > 0
                  ? ` ${gtmBatch.suppressedContacts} opted-out ${gtmBatch.suppressedContacts === 1 ? 'contact' : 'contacts'} will be saved as withdrawn with outreach suppressed.`
                  : ''}
              </p>
            )}
          </div>}
          {preset ? (
            <p>
              <strong>{selectedSourceDef.label}:</strong> {selectedSourceDef.description} The server runs a read-only dry-run plan before applying changes and preserves unrecognized columns in custom fields.
            </p>
          ) : isDealCreateOnly ? (
            <p>Every valid row creates a new deal. Two deals can share the same name. Switch to Update by external ID if your file includes Record IDs.</p>
          ) : (
            <p>Matching {keyName} values can update existing records. Omitted fields keep their saved values.
              {gtmBatch ? ' Only the first 100 different contacts are routed. Their source is saved once. This can queue drafts.' :
                normalized.duplicateKeyCount ? ' Repeated keys in this file: ' + normalized.duplicateKeyCount + '.' : ''}</p>
          )}
          {step === 3 && preset && (
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              <div className="crm-import-context">
                <div className="crm-form-field">
                  <label className="crm-form-label" htmlFor="review-number-format">Number format</label>
                  <SelectField
                    id="review-number-format"
                    aria-label="Number format"
                    disabled={importing || dryRunLoading}
                    value={numberFormat}
                    options={NUMBER_FORMAT_OPTIONS}
                    onValueChange={(val) => setNumberFormat(val as MigrationNumberFormat)}
                  />
                </div>
                {objectSlug === 'deal' && (
                  <div className="crm-form-field">
                    <label className="crm-form-label" htmlFor="review-date-format">Close date format</label>
                    <SelectField
                      id="review-date-format"
                      aria-label="Close date format"
                      disabled={importing || dryRunLoading}
                      value={dateFormat}
                      options={DATE_FORMAT_OPTIONS}
                      onValueChange={(val) => setDateFormat(val as MigrationDateFormat)}
                    />
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'end' }}>
                  <Button
                    variant="secondary"
                    disabled={importing || dryRunLoading}
                    onClick={() => setDryRunNonce((n) => n + 1)}
                  >
                    {dryRunLoading ? 'Previewing…' : 'Refresh preview'}
                  </Button>
                </div>
              </div>
              {dryRunLoading && <p role="status">Running server dry-run preview…</p>}
              {dryRunError && <p role="alert">{dryRunError}</p>}
              {dryRunPlan && (
                <>
                  <div className="crm-figures" aria-label="Server migration dry-run plan">
                    <span>Will create<strong>{presetWouldCreate}</strong>{plural}</span>
                    <span>Will update<strong>{presetWouldUpdate}</strong>{plural}</span>
                    <span>Skipped / conflicts<strong>{Math.max(dryRunPlan.conflicts.length, presetSkippedRows)}</strong>{dryRunPlan.conflicts.length ? `${dryRunPlan.conflicts.length} conflict(s)` : undefined}</span>
                    <span>Suppressed contacts<strong>{dryRunPlan.suppressedContacts}</strong>{dryRunPlan.suppressedContacts > 0 ? 'Opt-out enforced' : 'None'}</span>
                  </div>
                  {presetCurrencyTotals.length > 0 && (
                    <p>
                      <strong>Deal monetary totals:</strong> {presetCurrencyTotals.join(' · ')}
                    </p>
                  )}
                  {dryRunPlan.wonRevenueByQuarter && Object.keys(dryRunPlan.wonRevenueByQuarter).length > 0 && (
                    <div className="crm-table-wrap">
                      <table className="crm-table" aria-label="Historical won revenue by quarter">
                        <thead>
                          <tr>
                            <th scope="col">Quarter</th>
                            <th scope="col">Won revenue</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(dryRunPlan.wonRevenueByQuarter).map(([quarter, ccyMap]) => (
                            <tr key={quarter}>
                              <td>{quarter === 'unattributed' ? 'Unattributed (missing close date)' : quarter}</td>
                              <td>{formatCurrencyTotals(ccyMap).join(' · ') || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {dryRunPlan.stageDistribution && dryRunPlan.stageDistribution.length > 0 && (
                    <div className="crm-table-wrap">
                      <table className="crm-table" aria-label="Deal stage mapping preview">
                        <thead>
                          <tr>
                            <th scope="col">Source stage</th>
                            <th scope="col">Destination stage</th>
                            <th scope="col">Status</th>
                            <th scope="col">Deals</th>
                            <th scope="col">Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dryRunPlan.stageDistribution.map((entry, idx) => (
                            <tr key={`${entry.source_stage}-${idx}`}>
                              <td>{entry.source_stage || '—'}</td>
                              <td>{entry.destination_stage ?? 'Requires explicit stage mapping'}</td>
                              <td>{entry.status}</td>
                              <td>{entry.deal_count}</td>
                              <td>{formatCurrencyTotals(entry.amount_by_currency).join(' · ') || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {dryRunPlan.conflicts.length > 0 && (
                    <div className="crm-table-wrap">
                      <table className="crm-table" aria-label="Migration conflicts">
                        <thead>
                          <tr>
                            <th scope="col">Object</th>
                            <th scope="col">Reason</th>
                            <th scope="col">Incoming</th>
                            <th scope="col">Existing IDs</th>
                            <th scope="col">Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dryRunPlan.conflicts.map((conflict, index) => (
                            <tr key={`${conflict.object}-${conflict.reason}-${index}`}>
                              <td>{conflict.object}</td>
                              <td>
                                <div>{conflict.code ?? conflict.reason}</div>
                                {conflict.message && <small className="crm-dim">{conflict.message}</small>}
                              </td>
                              <td>
                                {[
                                  conflict.incoming_name,
                                  conflict.incoming_title,
                                  conflict.incoming_email,
                                  conflict.incoming_domain,
                                  conflict.incoming_external_id ? `ID ${conflict.incoming_external_id}` : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ') || '—'}
                              </td>
                              <td>{conflict.existing_external_ids.join(', ') || '—'}</td>
                              <td>{conflict.action}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {dryRunPlan.warnings.length > 0 && (
                    <div className="crm-subtle-banner crm-sample-note" role="status">
                      <TriangleAlert size={16} aria-hidden />
                      <div>
                        <strong>Server warnings ({dryRunPlan.warnings.length}):</strong>
                        <ul>
                          {dryRunPlan.warnings.map((warning, index) => (
                            <li key={index}>{warning}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={planConfirmed}
                      disabled={importing || dryRunLoading}
                      onChange={(e) => setPlanConfirmed(e.target.checked)}
                    />
                    <span>I reviewed this server dry-run plan and confirm applying these changes.</span>
                  </label>
                </>
              )}
            </div>
          )}
          {step === 2 && preset && parsed.headers.length > 0 && (
            <div className="crm-table-wrap">
              <table className="crm-table crm-csv-map" aria-label="Recognized preset columns">
                <thead>
                  <tr>
                    <th scope="col">Column in your file</th>
                    <th scope="col">First row</th>
                    <th scope="col">Matched field</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.headers.map((header, index) => {
                    const matched = effectiveMapping[header];
                    const matchedLabel = matched
                      ? (targetFieldOptions.find((o) => o.value === matched)?.label ?? matched)
                      : 'Preserved by preset importer';
                    return (
                      <tr key={`${header}-${index}`}>
                        <td>{header}</td>
                        <td>{parsed.rows[0]?.[index] || '—'}</td>
                        <td>{matchedLabel}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {ambiguous && <p role="alert">Use different column names and map each field once.</p>}
          {step === 2 && missingMappedKey && (
            <p role="alert">Map a CSV column to {keyName} before continuing.</p>
          )}
          {step === 2 && !preset && <>
              {requiresDroppedEmailAck && (
                <div className="crm-subtle-banner crm-sample-note" role="alert" aria-label="Skipped email identity columns warning">
                  <TriangleAlert size={16} aria-hidden />
                  <div>
                    {gtmBatch ? (
                      <>
                        <strong>
                          Incoming lead routing omits secondary/skipped email {droppedEmailColumns.length === 1 ? 'column' : 'columns'}:{' '}
                          {droppedEmailColumns.map((c) => `"${c.header}"`).join(', ')}.
                        </strong>{' '}
                        GTM capture only sends the primary work email column; switch to standard People import to preserve all secondary email identities and opt-out suppressions.
                      </>
                    ) : (
                      <>
                        <strong>
                          Identity-bearing email {droppedEmailColumns.length === 1 ? 'column' : 'columns'} mapped to skip:{' '}
                          {droppedEmailColumns.map((c) => `"${c.header}"`).join(', ')}.
                        </strong>{' '}
                        Map additional email columns to &ldquo;Additional Emails (secondary identities)&rdquo; to preserve all contact identities and opt-out suppressions.
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="crm-table-wrap">
                <table className="crm-table crm-csv-map">
                  <thead><tr><th scope="col">Column in your file</th><th scope="col">First row</th><th scope="col">Goes to</th></tr></thead>
                  <tbody>{parsed.headers.map((header, index) => {
                    const chosen = effectiveMapping[header];
                    const duplicate =
                      chosen &&
                      !MULTI_COLUMN_CSV_TARGETS.has(chosen) &&
                      parsed.headers.some((other, position) => position !== index && effectiveMapping[other] === chosen);
                    return <tr key={`${header}-${index}`}>
                      <td>{header}</td>
                      <td>{parsed.rows[0]?.[index] || '—'}</td>
                      <td>
                        <div style={{width:'fit-content', maxWidth:'100%'}}><SelectField aria-label={`Map column ${header}`} value={chosen || '__skip'} options={targetFieldOptions}
                          onValueChange={value => setCustomMapping(prev => ({...prev, [header]:value === '__skip' ? '' : value}))}/></div>
                        {duplicate && <p role="alert">This field is mapped more than once.</p>}
                      </td>
                    </tr>;
                  })}</tbody>
                </table>
              </div>
          </>}

          {step === 3 && !preset && (() => {
            const currencyColumnIndex = parsed.headers.findIndex((h) => effectiveMapping[h] === 'currency');
            const totalDroppedIdentities = droppedEmailColumns.reduce((sum, c) => sum + c.identityCount, 0);
            const showDealAmountCol =
              objectSlug === 'deal' &&
              (normalized.mappedColumns.includes('amount') || normalized.mappedColumns.includes('amount_cents'));
            const parseRowEmailList = (rawJson: string | undefined): string[] => {
              if (!rawJson) return [];
              try {
                const parsedEmails: unknown = JSON.parse(rawJson);
                return Array.isArray(parsedEmails) ? parsedEmails.map(String) : [];
              } catch {
                return [];
              }
            };
            return <>
            {objectSlug === 'person' && !gtmBatch && (
              <div className="crm-figures" aria-label="Detected email identities and suppressions">
                <span>
                  Email identities
                  <strong>{normalized.totalEmailIdentityCount}</strong>
                  {normalized.primaryEmailIdentityCount} primary, {normalized.additionalEmailIdentityCount} additional
                </span>
                <span>
                  Suppressed (opt-out)
                  <strong>{normalized.suppressedCount}</strong>
                  {normalized.suppressedCount > 0
                    ? `${normalized.suppressedEmailIdentityCount} ${normalized.suppressedEmailIdentityCount === 1 ? 'identity' : 'identities'} blocked`
                    : 'None'}
                </span>
              </div>
            )}
            {requiresDroppedEmailAck && (
              <div className="crm-subtle-banner crm-sample-note" role="alert" aria-label="Dropped email identities confirmation">
                <TriangleAlert size={16} aria-hidden />
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  <div>
                    <strong>
                      {gtmBatch
                        ? `Warning: incoming lead routing omits secondary/skipped email ${droppedEmailColumns.length === 1 ? 'column' : 'columns'} ${droppedEmailColumns.map((c) => `"${c.header}"`).join(', ')}`
                        : `Warning: skipping identity-bearing email ${droppedEmailColumns.length === 1 ? 'column' : 'columns'} ${droppedEmailColumns.map((c) => `"${c.header}"`).join(', ')}`}
                    </strong>{' '}
                    {totalDroppedIdentities > 0
                      ? `will discard ${totalDroppedIdentities} email ${totalDroppedIdentities === 1 ? 'address' : 'addresses'} and exclude them from suppression matching.`
                      : 'will exclude any addresses in those columns from import and suppression matching.'}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      aria-label="Acknowledge skipped email identity columns"
                      checked={droppedEmailColsConfirmed}
                      disabled={importing}
                      onChange={(e) => setDroppedEmailColsConfirmed(e.target.checked)}
                    />
                    <span>
                      I understand that {gtmBatch ? 'omitting' : 'skipping'} {droppedEmailColumns.map((c) => `"${c.header}"`).join(', ')} drops those email identities and confirm proceeding.
                    </span>
                  </label>
                </div>
              </div>
            )}
            {(objectSlug === 'deal' || objectSlug === 'company') && normalized.hasCurrencyOmittedMoneyRows && (
              <div className="crm-subtle-banner crm-sample-note" role="status" aria-label="Currency preservation notice">
                <TriangleAlert size={16} aria-hidden />
                <span>
                  {dedupKey === 'external_id' || objectSlug === 'company'
                    ? 'Currency is omitted on monetary rows. Raw amounts are sent as entered so existing records preserve their saved currency on update, and new records use the workspace default currency.'
                    : 'Currency is omitted on monetary rows. Raw amounts are sent as entered and scaled using the workspace default currency.'}
                </span>
              </div>
            )}
            <div className="crm-table-wrap">
              <table className="crm-table crm-import-check">
                <thead><tr><th>Row</th><th>{objectSlug === 'company' ? 'Company' : objectSlug === 'person' ? 'Person' : objectSlug === 'deal' ? 'Deal' : formatHumanLabel(objectSlug)}</th>
                  {(objectSlug === 'company' || objectSlug === 'person') && <th>{objectSlug === 'company' ? 'Website' : 'Email'}</th>}
                  {showDealAmountCol && <th>Amount</th>}
                  <th>Result</th></tr></thead>
                <tbody>{parsed.rows.map((row, index) => {
                  const sourceRow = parsed.rowSourceNumbers?.[index] ?? index + 1;
                  const reason = reasons.get(sourceRow);
                  const normRow = normalized.normalizedRowsBySourceRow[sourceRow];
                  const rawRowCurrency = currencyColumnIndex >= 0 ? (row[currencyColumnIndex] ?? '').trim() : '';
                  const checkedRowCurrency = rawRowCurrency ? normalizeIsoCurrency(rawRowCurrency) : null;
                  const explicitCurrency = checkedRowCurrency?.ok ? checkedRowCurrency.currency : undefined;
                  const rowEmails = parseRowEmailList(normRow?.emails_json);
                  const extraEmailCount = Math.max(0, rowEmails.length - 1);
                  const dealRowCurrency = normRow?.currency ?? '';
                  const dealAmountDisplay = normRow?.amount
                    ? dealRowCurrency
                      ? `${dealRowCurrency} ${normRow.amount}`
                      : dedupKey === 'external_id'
                        ? `${normRow.amount} (existing currency preserved)`
                        : normRow.amount
                    : normRow?.amount_cents
                      ? (() => {
                          const parsedMinor = Number(normRow.amount_cents);
                          if (dealRowCurrency && Number.isFinite(parsedMinor)) {
                            return formatCurrencyCents(parsedMinor, dealRowCurrency);
                          }
                          return dedupKey === 'external_id'
                            ? `${normRow.amount_cents} minor units (existing currency preserved)`
                            : `${normRow.amount_cents} minor units`;
                        })()
                      : '—';
                  return <tr key={sourceRow}><td>{sourceRow}</td>
                    <td><Popover>
                      <PopoverTrigger asChild>
                        <button type="button" className="text-left hover:underline" title="Review mapped fields">
                          {[row[nameColumn], row[lastNameColumn]].filter(Boolean).join(' ') || '—'}
                        </button>
                      </PopoverTrigger>
                      <PopoverContent className="crm-view-options">
                      <dl>{normRow
                        ? normalized.mappedColumns.map((col) => (
                          <div key={col}>
                            <dt>{col}</dt>
                            <dd>{normRow[col] || '—'}</dd>
                          </div>
                        ))
                        : parsed.headers.map((header, column) => {
                          const field = effectiveMapping[header];
                          const emitted = field ? resolveEmittedCsvColumn(field, header) : '';
                          return field && <div key={header}>
                            <dt>{targetFieldOptions.find(option => option.value === field)?.label ?? emitted}</dt>
                            <dd>{normalizeCellValue(field, row[column] ?? '', header, { numberFormat, explicitCurrency }) || '—'}</dd>
                          </div>;
                        })}</dl>
                    </PopoverContent>
                    </Popover></td>
                    {(objectSlug === 'company' || objectSlug === 'person') && (
                      <td>
                        {objectSlug === 'person'
                          ? <>
                              {normRow?.primary_email_norm || row[keyIndex] || '—'}
                              {extraEmailCount > 0 ? ` (+${extraEmailCount} additional)` : ''}
                            </>
                          : (normRow?.domain_norm || row[keyIndex] || '—')}
                      </td>
                    )}
                    {showDealAmountCol && <td>{dealAmountDisplay}</td>}
                    <td><span className="crm-state" data-tone={reason ? "warn" : "ok"}>{reason ?? 'Ready'}</span></td></tr>;
                })}</tbody>
              </table>
              <p className="crm-dim" style={{padding:16}}>
                {totalSourceRows} rows in the file · {count} ready · {skipped.length} need changes
                {rowWidthErrors.length > 0 ? ` (${rowWidthErrors.length} malformed column width)` : ''}
                {objectSlug === 'person' && !gtmBatch && normalized.totalEmailIdentityCount > 0
                  ? ` · ${normalized.totalEmailIdentityCount} email ${normalized.totalEmailIdentityCount === 1 ? 'identity' : 'identities'} (${normalized.primaryEmailIdentityCount} primary, ${normalized.additionalEmailIdentityCount} additional)`
                  : ''}
                {activeSuppressedCount > 0 ? ` · ${activeSuppressedCount} suppressed (opt-out)` : ''}
              </p>
            </div>
          </>;
          })()}
        </>}
        {(result || issues.length > 0) && <>
          <div className="crm-subtle-banner crm-sample-note crm-import-result">
            <TriangleAlert size={16} aria-hidden/>
            <span role="status">{result ? <><strong>{result.split('.')[0]}.</strong>{result.slice(result.indexOf('.') + 1)}</> : `${issues.length} rows need changes.`}</span>
            {reconciliationReport && (
              <a
                className="crm-btn crm-btn-sm"
                download={`migration-reconciliation-${String(reconciliationReport.import_batch_id ?? source)}.json`}
                href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(reconciliationReport, null, 2))}
              >
                Download reconciliation report
              </a>
            )}
            {issues.length > 0 && <a className="crm-btn crm-btn-sm" download="rows-to-check.csv"
              href={'data:text/csv;charset=utf-8,' + encodeURIComponent(failureFile(parsed, issues))}>
              {result ? 'Download failed rows' : 'Download rows to check'}
            </a>}
          </div>
          {issues.length > 0 && <div className="crm-table-wrap">
            <table className="crm-table" aria-label="Rows to check">
              <thead><tr><th scope="col">Row</th><th scope="col">{objectSlug === 'company' ? 'Company' : objectSlug === 'person' ? 'Person' : objectSlug === 'deal' ? 'Deal' : formatHumanLabel(objectSlug)}</th>
                <th scope="col">Reason</th></tr></thead>
              <tbody>{issues.map(({row, reason}, index) => {
                const sourceRowCells = cellsBySourceRow.get(row);
                const label = [sourceRowCells?.[nameColumn], sourceRowCells?.[lastNameColumn]].filter(Boolean).join(' ');
                return <tr key={index}><td>{row}</td><td>{label || 'Name unavailable'}</td><td>{reason}</td></tr>;
              })}</tbody>
            </table>
          </div>}
        </>}
        <div className="crm-panel-buttons">
          {result && cancel}
          {result && <Button variant="secondary" onClick={() => {
            submitted.current = false;
            setStep(1); setFileName(''); setCsvRaw(''); setCustomMapping({});
            setDryRunPlan(null); setDryRunError(null); setPlanConfirmed(false); setReconciliationReport(null);
            setFailures([]); setResult(''); setErrorMsg(null);
          }}>Import another file</Button>}
          {step === 1 && next}
          {!submitted.current && step === 3 && <>{back}
            <Button
              variant="ink"
              disabled={
                access.paused ||
                !count ||
                ambiguous ||
                missingCustomUniqueField ||
                missingMappedKey ||
                (requiresDroppedEmailAck && !droppedEmailColsConfirmed) ||
                (!preset && !gtmBatch && Boolean(activeIncompleteImport && dedupKey === 'none')) ||
                (preset && (dryRunLoading || !dryRunPlan || !planConfirmed))
              }
              onClick={() => void handleImport({ forceNewManifest: Boolean(dismissedRecoveryKey) })}
            >
              {gtmBatch
                ? `Route ${count} ${count === 1 ? 'lead' : 'leads'}`
                : preset
                  ? 'Confirm & apply migration'
                  : `Import ${count} ${count === 1 ? 'row' : 'rows'}`}
            </Button>
          </>}
          {!result && step !== 2 && cancel}
          {importing && <span role="status">Importing…</span>}
        </div>
        <Dialog open={discardOpen} onOpenChange={setDiscardOpen}>
          <DialogContent onEscapeKeyDown={event => event.stopPropagation()}>
            {access.recovery}
            <DialogTitle>Discard this import?</DialogTitle>
            <DialogDescription>The file and column choices will be lost. No new records will be imported.</DialogDescription>
            <dl className="crm-plain-facts">
              <dt>File</dt><dd>{fileName || 'Pasted rows'}</dd>
              <dt>Rows checked</dt><dd>{totalSourceRows}</dd>
            </dl>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setDiscardOpen(false)}>Keep editing</Button>
              <Button variant="ink" onClick={onClose}>Discard import</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <MigrationStudioDialog
          open={studioOpen}
          onClose={() => setStudioOpen(false)}
          onCompleted={(summary) => {
            setStudioOpen(false);
            onImported(summary);
          }}
        />
    </DirectoryTask>
  );
}
