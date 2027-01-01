'use client';

import { useDirectoryAccess } from './TitleTools';

import { TriangleAlert, Upload } from 'lucide-react';
import { DirectoryTask } from './DirectoryTask';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Popover, PopoverTrigger, PopoverContent, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, SelectField, type SelectFieldOption, Steps } from '@archwayai/ui/ui';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

import {
  autoMapCsvHeaders,
  CSV_IMPORT_SOURCES,
  getCsvImportSource,
  getSampleCsvForImport,
  normalizeCellValue,
  failureFile,
  formatMigrateImportSummary,
  getCsvTargetFields,
  getUniqueCustomFields,
  resolveCsvUniqueField,
  type CsvCustomFieldMeta,
  type ImportFailure,
  buildNormalizedCsv,
  extractGtmRouterRows,
  parsePreviewCsv,
  SAMPLE_LINKEDIN_AUDIENCE_CSV,
  type CsvImportSource,
} from '@/lib/csv-import';
import { formatHumanLabel } from '@/lib/format';

const SOURCE_OPTIONS: readonly SelectFieldOption[] = CSV_IMPORT_SOURCES.map((src) => ({
  value: src.id,
  label: src.label,
}));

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
  onClose,
  onImported,
}: {
  open: boolean;
  objectSlug: string;
  objectLabel?: string;
  customFields?: CsvCustomFieldMeta[];
  onClose: () => void;
  onImported: (summary: string) => void;
}) {
  const access = useDirectoryAccess();
  const [fileName, setFileName] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [source, setSource] = useState<CsvImportSource>('generic');
  const [importMode, setImportMode] = useState<'standard' | 'gtm_router'>('standard');
  const [originBucket, setOriginBucket] = useState('');
  const [csvRaw, setCsvRaw] = useState('');
  const [customMapping, setCustomMapping] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  const isStandardObject = objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal';
  const uniqueFields = useMemo(() => getUniqueCustomFields(customFields), [customFields]);
  const [selectedUniqueField, setSelectedUniqueField] = useState<string>(() => uniqueFields[0]?.slug ?? '');
  useEffect(() => {
    if (isStandardObject) return;
    setSelectedUniqueField((prev) =>
      uniqueFields.some((f) => f.slug === prev) ? prev : (uniqueFields[0]?.slug ?? ''),
    );
  }, [isStandardObject, uniqueFields]);

  const dedupKey = resolveCsvUniqueField(objectSlug, customFields, selectedUniqueField);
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
      ...targetFields.map((f) => ({ value: f.slug, label: objectSlug === 'company'
        ? ({name:'Company name',domain_norm:'Website',owner_id:'Owner',arr_cents:'Yearly revenue',lifecycle_stage:'Lifecycle'} as Record<string,string>)[f.slug] ?? f.label
        : f.label })),
    ],
    [targetFields, objectSlug],
  );

  const parsed = useMemo(() => parsePreviewCsv(csvRaw), [csvRaw]);
  const selectedSourceDef = useMemo(() => getCsvImportSource(source), [source]);
  const effectiveMapping = useMemo(() => {
    const auto = autoMapCsvHeaders(parsed.headers, objectSlug, customFields, source);
    return { ...auto, ...customMapping };
  }, [customFields, customMapping, objectSlug, parsed.headers, source]);

  const normalized = useMemo(
    () => buildNormalizedCsv(parsed, effectiveMapping, dedupKey ?? ''),
    [dedupKey, effectiveMapping, parsed],
  );
  const gtmBatch = useMemo(
    () =>
      objectSlug === 'person' && importMode === 'gtm_router'
        ? extractGtmRouterRows(parsed, effectiveMapping, originBucket, 100)
        : null,
    [effectiveMapping, importMode, objectSlug, originBucket, parsed],
  );

  const [step, setStep] = useState(1);
  const [result, setResult] = useState('');
  const [failures, setFailures] = useState<ImportFailure[]>([]);
  const submitted = useRef(false);
  useDraftNavigation(open && !!csvRaw && !result);
  if (!open) return null;

  const close = () => {
    if (importing) return;
    if (!result && csvRaw) {setDiscardOpen(true); return;}
    onClose();
  };
  const keyName =
    objectSlug === 'company'
      ? 'domain'
      : objectSlug === 'person'
        ? 'email'
        : objectSlug === 'deal'
          ? 'title'
          : (uniqueFields.find((f) => f.slug === dedupKey)?.label ?? dedupKey ?? 'unique field');
  const preset = isStandardObject && !gtmBatch && selectedSourceDef.usesIncumbentMigrator;
  const keyIndex = dedupKey ? parsed.headers.findIndex(header => effectiveMapping[header] === dedupKey) : -1;
  const skipped: ImportFailure[] = [];
  const submittedRows: number[] = [];
  const seen = new Set<string>();
  if (!preset) parsed.rows.forEach((row, index) => {
    const key = dedupKey && keyIndex >= 0 ? normalizeCellValue(dedupKey, row[keyIndex] ?? '').toLowerCase() : '';
    const reason = !key || (gtmBatch && !key.includes('@')) ? 'Missing or invalid ' + keyName :
      gtmBatch && seen.has(key) ? 'Duplicate email' :
      gtmBatch && submittedRows.length >= 100 ? 'Beyond the first 100 contacts' : '';
    if (reason) skipped.push({ row: index + 1, reason });
    else { seen.add(key); submittedRows.push(index + 1); }
  });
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
    setFailures([...skipped, ...failed]);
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

  const handleImport = async () => {
    if (!access.canWrite() || submitted.current || !count || missingCustomUniqueField || !dedupKey) return;
    submitted.current = true;
    const failed: ImportFailure[] = [];
    if (objectSlug === 'person' && importMode === 'gtm_router') {
      const batchRows = gtmBatch?.rows ?? [];
      if (batchRows.length === 0) {
        setErrorMsg('Map a work email column and add at least one valid address before routing leads.');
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
          } else {
            failed.push({ row: submittedRows[index]!, reason: res ? 'Request failed (' + res.status + ')' : 'No confirmation' });
          }
        }
        finish(`Routed ${routed} of ${batchRows.length}. Personal follow-up ${highCount}, review ${midCount}, nurture ${lowCount}. Promoted ${promotedCount}. Drafts queued ${draftsQueued}.`, failed);
      } catch {
        setErrorMsg('Routing unconfirmed. Check People before starting another import.');
      } finally {
        setImporting(false);
      }
      return;
    }

    if (!count) {
      setErrorMsg(`No valid rows with a mapped "${keyName}" column found to import.`);
      return;
    }
    setImporting(true);
    setErrorMsg(null);
    try {
      let res: Response;
      if (preset) {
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

      if (res.status === 401) {
        submitted.current = false;
        setErrorMsg('Sign in required to import records. Sign in and try again.');
        return;
      }

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !json?.ok) {
        if (res.status >= 400 && res.status < 500) submitted.current = false;
        const apiError = (json?.error as { message?: string } | undefined)?.message;
        setErrorMsg(apiError ?? `Import request failed (${res.status}). Check records before trying again.`);
        return;
      }
      if (preset) {
        const summary = formatMigrateImportSummary(json.imported, objectSlug, parsed.rows.length, json.warnings);
        if (!summary) throw new Error();
        finish(summary);
      } else {
        if (typeof json.processedRows !== 'number' || typeof json.failedRows !== 'number') throw new Error();
        for (const [index, , reason] of parsePreviewCsv(String(json.errorCsv ?? '')).rows) {
          failed.push({ row: submittedRows[Number(index) - 1] ?? Number(index), reason: reason || 'Rejected' });
        }
        const rejected = json.failedRows + skipped.length;
        finish(`${json.processedRows} ${json.processedRows === 1 ? objectSlug : plural} imported.` +
          (rejected ? ` ${rejected} ${rejected === 1 ? 'row needs' : 'rows need'} changes.` : ''), failed);
      }
    } catch {
      setErrorMsg('Import unconfirmed. Check records before starting another import.');
    } finally {
      setImporting(false);
    }
  };

  const issues = result ? failures : skipped;
  const reasons = new Map(skipped.map(issue => [issue.row, issue.reason]));
  const nameColumn = parsed.headers.findIndex(header => effectiveMapping[header] === (objectSlug === 'deal'
    ? 'title' : objectSlug === 'person' ? 'first_name' : 'name'));
  const lastNameColumn = objectSlug === 'person'
    ? parsed.headers.findIndex(header => effectiveMapping[header] === 'last_name') : -1;
  const ambiguous = !preset && (new Set(normalized.mappedColumns).size !== normalized.mappedColumns.length ||
    new Set(parsed.headers).size !== parsed.headers.length);
  const missingMappedKey = !preset && !gtmBatch && keyIndex === -1;
  const nextDisabled =
    missingCustomUniqueField ||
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
        {errorMsg && <p role="alert">{errorMsg}</p>}
        {step === 1 && <>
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
            <span>Rows in the file<strong>{parsed.rows.length}</strong>{fileName}</span>
            <span>New {plural}<strong>—</strong></span>
            <span>Already here, will update<strong>—</strong></span>
            <span>Cannot be read<strong>{preset ? '—' : skipped.length}</strong>{skipped[0]?.reason}</span>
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
            {gtmBatch && <p>Routing scores, assigns and can schedule follow-up.</p>}
          </div>}
          {preset ? (
            <p>
              <strong>{selectedSourceDef.label}:</strong> {selectedSourceDef.description} The importer matches existing records automatically and preserves unrecognized columns in custom fields.
            </p>
          ) : (
            <p>Matching {keyName} values can update existing records. Mapped fields can replace saved values.
              {gtmBatch ? ' Only the first 100 different contacts are routed. Their source is saved once. This can queue drafts.' :
                normalized.duplicateKeyCount ? ' Repeated keys in this file: ' + normalized.duplicateKeyCount + '.' : ''}</p>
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

              <div className="crm-table-wrap">
                <table className="crm-table crm-csv-map">
                  <thead><tr><th scope="col">Column in your file</th><th scope="col">First row</th><th scope="col">Goes to</th></tr></thead>
                  <tbody>{parsed.headers.map((header, index) => {
                    const chosen = effectiveMapping[header];
                    const duplicate = chosen && parsed.headers.some((other, position) => position !== index && effectiveMapping[other] === chosen);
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

          {step === 3 && !preset && <>
            <div className="crm-table-wrap">
              <table className="crm-table crm-import-check">
                <thead><tr><th>Row</th><th>{objectSlug === 'company' ? 'Company' : objectSlug === 'person' ? 'Person' : objectSlug === 'deal' ? 'Deal' : formatHumanLabel(objectSlug)}</th>
                  {(objectSlug === 'company' || objectSlug === 'person') && <th>{objectSlug === 'company' ? 'Website' : 'Email'}</th>}<th>Result</th></tr></thead>
                <tbody>{parsed.rows.map((row, index) => {
                  const reason = reasons.get(index + 1);
                  return <tr key={index}><td>{index + 1}</td>
                    <td><Popover>
                      <PopoverTrigger asChild>
                        <button type="button" className="text-left hover:underline" title="Review mapped fields">
                          {[row[nameColumn], row[lastNameColumn]].filter(Boolean).join(' ') || '—'}
                        </button>
                      </PopoverTrigger>
                      <PopoverContent className="crm-view-options">
                      <dl>{parsed.headers.map((header, column) => {
                        const field = effectiveMapping[header];
                        return field && <div key={header}>
                          <dt>{targetFieldOptions.find(option => option.value === field)?.label ?? header}</dt>
                          <dd>{normalizeCellValue(field, row[column] ?? '') || '—'}</dd>
                        </div>;
                      })}</dl>
                    </PopoverContent>
                    </Popover></td>
                    {(objectSlug === 'company' || objectSlug === 'person') && <td>{row[keyIndex] || '—'}</td>}
                    <td><span className="crm-state" data-tone={reason ? "warn" : "ok"}>{reason ?? 'Ready'}</span></td></tr>;
                })}</tbody>
              </table>
              <p className="crm-dim" style={{padding:16}}>{parsed.rows.length} rows in the file · {count} ready · {skipped.length} need changes</p>
            </div>
          </>}
        </>}
        {(result || issues.length > 0) && <>
          <div className="crm-subtle-banner crm-sample-note crm-import-result">
            <TriangleAlert size={16} aria-hidden/>
            <span role="status">{result ? <><strong>{result.split('.')[0]}.</strong>{result.slice(result.indexOf('.') + 1)}</> : `${issues.length} rows need changes.`}</span>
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
                const source = parsed.rows[row - 1];
                const label = [source?.[nameColumn], source?.[lastNameColumn]].filter(Boolean).join(' ');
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
            setFailures([]); setResult(''); setErrorMsg(null);
          }}>Import another file</Button>}
          {step === 1 && next}
          {!submitted.current && step === 3 && <>{back}
            <Button variant="ink" disabled={access.paused || !count || ambiguous || missingCustomUniqueField || missingMappedKey} onClick={handleImport}>{gtmBatch ? `Route ${count} ${count === 1 ? 'lead' : 'leads'}` : `Import ${count} ${count === 1 ? 'row' : 'rows'}`}</Button>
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
              <dt>Rows checked</dt><dd>{parsed.rows.length}</dd>
            </dl>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setDiscardOpen(false)}>Keep editing</Button>
              <Button variant="ink" onClick={onClose}>Discard import</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
    </DirectoryTask>
  );
}
