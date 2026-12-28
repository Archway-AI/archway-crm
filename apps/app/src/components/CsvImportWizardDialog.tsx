'use client';

import { useMemo, useRef, useState } from 'react';
import { Check, FileSpreadsheet, GitBranch, Upload, X } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  CSV_TARGET_FIELDS,
  extractGtmRouterRows,
  parsePreviewCsv,
  SAMPLE_CSV_BY_OBJECT,
  SAMPLE_LINKEDIN_AUDIENCE_CSV,
  type CsvImportSource,
} from '@/lib/csv-import';

const SOURCE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'generic', label: 'Generic / Clay / Apollo CSV (auto-map columns)' },
  { value: 'hubspot', label: 'HubSpot Export CSV' },
  { value: 'salesforce', label: 'Salesforce Export CSV' },
  { value: 'folk', label: 'Folk CRM Export CSV' },
];

const BATCH_ORIGIN_BUCKET_OPTIONS: readonly CrmSelectOption[] = [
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
  onClose,
  onImported,
}: {
  open: boolean;
  objectSlug: 'company' | 'person' | 'deal';
  onClose: () => void;
  onImported: (summary: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [source, setSource] = useState<CsvImportSource>('generic');
  const [importMode, setImportMode] = useState<'standard' | 'gtm_router'>('standard');
  const [originBucket, setOriginBucket] = useState<string>('linkedin_post_engager');
  const [csvRaw, setCsvRaw] = useState('');
  const [customMapping, setCustomMapping] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const dedupKey = objectSlug === 'company' ? 'domain_norm' : objectSlug === 'person' ? 'primary_email_norm' : 'title';
  const targetFields = CSV_TARGET_FIELDS[objectSlug];
  const targetFieldOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'Skip column' },
      ...targetFields.map((f) => ({ value: f.slug, label: f.label })),
    ],
    [targetFields],
  );

  const parsed = useMemo(() => parsePreviewCsv(csvRaw), [csvRaw]);
  const effectiveMapping = useMemo(() => {
    const auto = autoMapCsvHeaders(parsed.headers, objectSlug);
    return { ...auto, ...customMapping };
  }, [customMapping, objectSlug, parsed.headers]);

  const normalized = useMemo(
    () => buildNormalizedCsv(parsed, effectiveMapping, dedupKey),
    [dedupKey, effectiveMapping, parsed],
  );
  const gtmBatch = useMemo(
    () =>
      objectSlug === 'person' && importMode === 'gtm_router'
        ? extractGtmRouterRows(parsed, effectiveMapping, originBucket, 100)
        : null,
    [effectiveMapping, importMode, objectSlug, originBucket, parsed],
  );

  if (!open) return null;

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    setErrorMsg(null);
    const text = await file.text();
    setCsvRaw(text);
    setCustomMapping({});
  };

  const handleLoadSample = () => {
    setErrorMsg(null);
    setCsvRaw(
      objectSlug === 'person' && importMode === 'gtm_router'
        ? SAMPLE_LINKEDIN_AUDIENCE_CSV
        : SAMPLE_CSV_BY_OBJECT[objectSlug],
    );
    setCustomMapping({});
  };

  const handleImport = async () => {
    if (objectSlug === 'person' && importMode === 'gtm_router') {
      const batchRows = gtmBatch?.rows ?? [];
      if (batchRows.length === 0) {
        setErrorMsg('No valid rows with a mapped work email found for GTM Router routing.');
        return;
      }
      setImporting(true);
      setErrorMsg(null);
      let routed = 0;
      let highCount = 0;
      let midCount = 0;
      let lowCount = 0;
      let promotedCount = 0;
      let draftsQueued = 0;
      try {
        for (const payload of batchRows) {
          const res = await fetch('/api/crm/gtm/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => null);
          const json = res?.ok
            ? ((await res.json().catch(() => null)) as {
                ok?: boolean;
                proposal_queued?: boolean;
                router?: { motion_lane?: string; promoted?: boolean };
              } | null)
            : null;
          if (res?.ok && json?.ok) {
            routed += 1;
            const lane = json.router?.motion_lane ?? 'LOW';
            if (lane === 'HIGH') highCount += 1;
            else if (lane === 'MID') midCount += 1;
            else lowCount += 1;
            if (json.router?.promoted) promotedCount += 1;
            if (json.proposal_queued) draftsQueued += 1;
          }
        }
        onImported(
          `Routed ${routed} leads via GTM Router (origin=${originBucket}): ${highCount} HIGH, ${midCount} MID, ${lowCount} LOW${promotedCount > 0 ? `, ${promotedCount} promoted` : ''}${draftsQueued > 0 ? `, ${draftsQueued} Today drafts queued` : ''}.`,
        );
        onClose();
      } catch {
        setErrorMsg('Network error routing batch through GTM capture.');
      } finally {
        setImporting(false);
      }
      return;
    }

    if (normalized.validRowCount === 0) {
      setErrorMsg(`No valid rows with a mapped "${dedupKey}" column found to import.`);
      return;
    }
    setImporting(true);
    setErrorMsg(null);
    try {
      let res: Response;
      if (source !== 'generic') {
        const csvKey = objectSlug === 'company' ? 'companies_csv' : objectSlug === 'person' ? 'people_csv' : 'deals_csv';
        res = await fetch('/api/crm/import/migrate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source,
            [csvKey]: csvRaw,
          }),
        });
      } else {
        res = await fetch('/api/crm/bulk/csv/chunked', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            object_slug: objectSlug,
            unique_field: dedupKey,
            csv_text: normalized.csvText,
            chunk_size: 250,
          }),
        });
      }

      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        imported?: number;
        processed?: number;
        upserted?: number;
        summary?: { companies?: number; people?: number; deals?: number };
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.ok) {
        if (res.status === 503 || res.status === 401) {
          onImported(`Validated ${normalized.validRowCount} ${objectSlug} rows in preview mode. Connect live CRM API credentials to persist.`);
          onClose();
          return;
        }
        setErrorMsg(json?.error?.message ?? `Import failed (${res.status}).`);
        return;
      }

      const count =
        json.processed ??
        json.upserted ??
        json.imported ??
        json.summary?.companies ??
        json.summary?.people ??
        json.summary?.deals ??
        normalized.validRowCount;
      onImported(`Imported ${count} ${objectSlug} ${count === 1 ? 'record' : 'records'} via ${source.toUpperCase()} wizard (deduped on ${dedupKey}).`);
      onClose();
    } catch {
      setErrorMsg('Network error importing CSV records.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Import ${objectSlug} CSV`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="crm-modal-card"
        style={{
          width: 'min(94vw, 52rem)',
          maxHeight: '88vh',
          overflowY: 'auto',
          display: 'grid',
          gap: '0.875rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <FileSpreadsheet size={16} />
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              Quick-Import {objectSlug === 'company' ? 'Companies' : objectSlug === 'person' ? 'People' : 'Deals'} from CSV
            </h2>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onClose} aria-label="Close CSV import wizard">
            <X size={14} />
          </button>
        </div>

        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          Upload or paste exports from HubSpot, Salesforce, Folk, Apollo, or Clay. Columns auto-map with deduplication on{' '}
          <span className="crm-mono">{dedupKey}</span> before anything is saved.
        </p>

        {errorMsg && (
          <div className="crm-gate-callout" role="alert">
            {errorMsg}
          </div>
        )}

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
              Standard Bulk Upsert
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={importMode === 'gtm_router'}
              className="crm-chip-toggle"
              data-active={importMode === 'gtm_router' ? 'true' : undefined}
              onClick={() => setImportMode('gtm_router')}
            >
              <GitBranch size={12} /> GTM Router Batch (Lock Origin + 3-Lane Score)
            </button>
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))', gap: '0.625rem', alignItems: 'end' }}>
          {objectSlug === 'person' && importMode === 'gtm_router' ? (
            <div className="crm-form-field">
              <label htmlFor="csv-origin-bucket" className="crm-form-label">Immutable first-touch origin bucket</label>
              <CrmSelect
                id="csv-origin-bucket"
                ariaLabel="Immutable origin bucket"
                value={originBucket}
                options={BATCH_ORIGIN_BUCKET_OPTIONS}
                onChange={setOriginBucket}
              />
            </div>
          ) : (
            <div className="crm-form-field">
              <label htmlFor="csv-source" className="crm-form-label">Export source preset</label>
              <CrmSelect
                id="csv-source"
                ariaLabel="CSV export source"
                value={source}
                options={SOURCE_OPTIONS}
                onChange={(val) => setSource(val as CsvImportSource)}
              />
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => void handleFileChange(e.target.files?.[0] ?? null)}
            />
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => fileRef.current?.click()}>
              <Upload size={13} /> Choose .csv File
            </button>
            <button type="button" className="crm-btn crm-btn-sm" onClick={handleLoadSample}>
              Load Sample CSV
            </button>
          </div>
        </div>

        <div className="crm-form-field">
          <label htmlFor="csv-paste" className="crm-form-label">Paste CSV data</label>
          <textarea
            id="csv-paste"
            className="crm-input crm-mono"
            rows={5}
            placeholder={`Paste headers and rows here, or click "Load Sample CSV" above...`}
            value={csvRaw}
            onChange={(e) => {
              setCsvRaw(e.target.value);
              setCustomMapping({});
            }}
            style={{ fontSize: '0.75rem', lineHeight: 1.45, resize: 'vertical' }}
          />
        </div>

        {parsed.headers.length > 0 && (
          <div style={{ display: 'grid', gap: '0.75rem', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ fontSize: '0.8125rem' }}>Column Mapping &amp; Dry-Run Validation</strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <span className="crm-pill crm-pill-ok crm-num">{normalized.validRowCount} ready</span>
                {normalized.duplicateKeyCount > 0 && (
                  <span className="crm-pill crm-pill-warn crm-num">{normalized.duplicateKeyCount} duplicate keys (will upsert)</span>
                )}
                {normalized.missingDedupCount > 0 && (
                  <span className="crm-pill crm-pill-danger crm-num">{normalized.missingDedupCount} missing {dedupKey}</span>
                )}
              </div>
            </div>

            {source === 'generic' && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))', gap: '0.5rem' }}>
                {parsed.headers.map((header) => (
                  <div key={header} style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                    <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={header}>
                      {header}
                    </span>
                    <CrmSelect
                      ariaLabel={`Map column ${header}`}
                      size="sm"
                      value={effectiveMapping[header] ?? ''}
                      options={targetFieldOptions}
                      onChange={(val) => setCustomMapping((prev) => ({ ...prev, [header]: val }))}
                    />
                  </div>
                ))}
              </div>
            )}

            {normalized.previewRows.length > 0 && (
              <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
                <table className="crm-table">
                  <thead>
                    <tr>
                      {normalized.mappedColumns.map((col) => (
                        <th key={col} className="crm-mono">{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {normalized.previewRows.map((row, idx) => (
                      <tr key={idx}>
                        {normalized.mappedColumns.map((col) => (
                          <td key={col}>{row[col] || '—'}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', paddingTop: '0.25rem' }}>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
            Existing records matching <span className="crm-mono">{dedupKey}</span> update cleanly with full audit logs.
          </span>
          <div style={{ display: 'inline-flex', gap: '0.5rem' }}>
            <button type="button" className="crm-btn crm-btn-sm" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={
                importing ||
                (objectSlug === 'person' && importMode === 'gtm_router'
                  ? (gtmBatch?.rows.length ?? 0) === 0
                  : normalized.validRowCount === 0)
              }
              onClick={() => void handleImport()}
            >
              <Check size={13} />{' '}
              {importing
                ? importMode === 'gtm_router'
                  ? 'Routing...'
                  : 'Importing...'
                : objectSlug === 'person' && importMode === 'gtm_router'
                  ? `Route ${gtmBatch?.rows.length ?? 0} Leads via GTM Router`
                  : `Import ${normalized.validRowCount} Records`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
