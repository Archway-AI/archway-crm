'use client';

import { useState } from 'react';
import { RotateCcw, ShieldCheck, TriangleAlert, Upload } from 'lucide-react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  SelectField,
  Steps,
  type SelectFieldOption,
} from '@archwayai/ui/ui';
import {
  splitCsvIntoChunks,
  type MigrationDateFormat,
  type MigrationNumberFormat,
  type MigrationV2ChunkEntityType,
  type MigrationV2Source,
} from '@archwayai/crm-contracts';
import { computeCsvTextSha256 } from '@/lib/csv-import';

const STUDIO_SOURCE_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'hubspot', label: 'HubSpot Export (Companies, Contacts, Deals, Engagements)' },
  { value: 'salesforce', label: 'Salesforce Export (Accounts, Contacts, Opportunities, Tasks/Events)' },
  { value: 'folk', label: 'Folk Export (Companies, People, Deals, Interactions)' },
  { value: 'attio', label: 'Attio Export (Companies, People, Deals, Notes)' },
  { value: 'apollo', label: 'Apollo Export (Accounts, Contacts, Deals, Activities)' },
  { value: 'generic', label: 'Generic Multi-Entity CSV' },
];

const NUMBER_FMT_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'auto', label: 'Auto (flag ambiguous separators)' },
  { value: 'us', label: 'US (1,234.56)' },
  { value: 'eu', label: 'EU (1.234,56)' },
];

const DATE_FMT_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'auto', label: 'Auto (ISO + unambiguous; flag ambiguous)' },
  { value: 'iso', label: 'ISO (YYYY-MM-DD)' },
  { value: 'mdy', label: 'US (MM/DD/YYYY)' },
  { value: 'dmy', label: 'EU / UK (DD/MM/YYYY)' },
];

const DEFAULT_CHUNK_ROWS = 500;

export interface KeyValueMappingRow {
  from: string;
  to: string;
}

export function mappingRowsToRecord(rows: readonly KeyValueMappingRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.from.trim();
    const v = row.to.trim();
    if (k && v) out[k] = v;
  }
  return out;
}

interface UploadProgressState {
  phase: string;
  uploadedChunks: number;
  totalChunks: number;
  currentEntity: string;
}

interface StudioPlanPayload {
  job_id: string;
  status: string;
  plan_sha256: string;
  staged_chunks: number;
  would_create: Record<string, number>;
  would_update: Record<string, number>;
  unmapped_owners: string[];
  unmapped_stages: string[];
  stage_distribution: Array<{
    source_stage: string;
    destination_pipeline: string;
    destination_stage: string | null;
    status: string;
    deal_count: number;
    amount_by_currency: Record<string, number>;
  }>;
  custom_fields_to_register: Array<{
    object_slug: string;
    slug: string;
    label: string;
    inferred_field_type: string;
    non_null_count: number;
    sample_values: string[];
  }>;
  orphaned_associations: Array<{
    entity_type: string;
    source_row_number?: number | null;
    source_external_id?: string | null;
    target_entity_type: string;
    target_ref: string;
    reason: string;
  }>;
  conflicts: Array<{
    object: string;
    reason: string;
    message?: string;
    source_row_number?: number;
  }>;
  suppressed_contacts: number;
  warnings: string[];
}

interface StudioReconciliationPayload {
  job_id: string;
  source: string;
  status: string;
  balanced: boolean;
  file_hashes: Record<string, { chunk_count?: number; total_rows?: number; combined_sha256?: string }>;
  before_totals: Record<string, unknown>;
  after_totals: Record<string, unknown>;
  deltas: Record<string, number>;
  deal_pipeline_totals?: {
    before: Record<string, Record<string, number>>;
    after: Record<string, Record<string, number>>;
    delta: Record<string, Record<string, number>>;
  };
  totals_by_entity: Record<
    string,
    {
      source_rows: number;
      created: number;
      updated: number;
      unchanged: number;
      skipped: number;
      rejected: number;
      orphaned: number;
      balanced: boolean;
    }
  >;
  withdrawn_addresses?: {
    before_suppressions: number;
    after_suppressions: number;
    newly_suppressed: number;
    suppressed_emails: string[];
  };
  orphaned_associations: Array<{
    entity_type: string;
    source_row_number?: number | null;
    source_external_id?: string | null;
    target_entity_type: string;
    target_ref: string;
    reason: string;
  }>;
  custom_fields_registered?: Array<{ object_slug: string; slug: string; label: string; field_type: string }>;
  warnings: string[];
}

interface StudioRollbackConflict {
  item_id: string;
  entity_type: string;
  record_id: string;
  reason: string;
}

interface StudioRollbackResult {
  job_id: string;
  status: string;
  dry_run: boolean;
  reverted_created: number;
  reverted_updated: number;
  skipped_modified: number;
  preserved_suppressions_count: number;
  conflicts: StudioRollbackConflict[];
}

export function MigrationStudioDialog({
  open,
  onClose,
  onCompleted,
}: {
  open: boolean;
  onClose: () => void;
  onCompleted?: (summary: string) => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [source, setSource] = useState<MigrationV2Source>('hubspot');
  const [numberFormat, setNumberFormat] = useState<MigrationNumberFormat>('auto');
  const [dateFormat, setDateFormat] = useState<MigrationDateFormat>('auto');
  const [preserveCustomSchema, setPreserveCustomSchema] = useState(true);
  const [confirmAmbiguousMatches, setConfirmAmbiguousMatches] = useState(false);

  const [companiesCsv, setCompaniesCsv] = useState('');
  const [peopleCsv, setPeopleCsv] = useState('');
  const [dealsCsv, setDealsCsv] = useState('');
  const [activitiesCsv, setActivitiesCsv] = useState('');

  const [ownerMapRows, setOwnerMapRows] = useState<KeyValueMappingRow[]>([]);
  const [pipelineMapRows, setPipelineMapRows] = useState<KeyValueMappingRow[]>([]);
  const [stageMapRows, setStageMapRows] = useState<KeyValueMappingRow[]>([]);

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<UploadProgressState | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [plan, setPlan] = useState<StudioPlanPayload | null>(null);
  const [planConfirmed, setPlanConfirmed] = useState(false);
  const [reconciliation, setReconciliation] = useState<StudioReconciliationPayload | null>(null);

  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [rollbackConflict, setRollbackConflict] = useState<{
    message: string;
    modifiedRecordIds: string[];
    conflicts: StudioRollbackConflict[];
  } | null>(null);
  const [rollbackResult, setRollbackResult] = useState<StudioRollbackResult | null>(null);

  const hasAnyCsv = Boolean(
    companiesCsv.trim() || peopleCsv.trim() || dealsCsv.trim() || activitiesCsv.trim(),
  );

  const handleFilePick = (
    file: File | null | undefined,
    setter: (val: string) => void,
  ) => {
    if (!file) return;
    void file.text().then((text) => setter(text));
  };

  const renderMappingEditor = (
    label: string,
    fromPlaceholder: string,
    toPlaceholder: string,
    rows: KeyValueMappingRow[],
    setRows: (next: KeyValueMappingRow[]) => void,
  ) => (
    <div className="crm-form-field" style={{ gap: '0.375rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="crm-form-label">{label}</span>
        <Button
          variant="secondary"
          type="button"
          onClick={() => setRows([...rows, { from: '', to: '' }])}
        >
          Add mapping
        </Button>
      </div>
      {rows.map((row, idx) => (
        <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: '0.375rem' }}>
          <input
            type="text"
            className="crm-input"
            aria-label={`${label} source ${idx + 1}`}
            placeholder={fromPlaceholder}
            value={row.from}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...row, from: e.target.value };
              setRows(next);
            }}
          />
          <input
            type="text"
            className="crm-input"
            aria-label={`${label} target ${idx + 1}`}
            placeholder={toPlaceholder}
            value={row.to}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...row, to: e.target.value };
              setRows(next);
            }}
          />
          <Button
            variant="secondary"
            type="button"
            onClick={() => setRows(rows.filter((_, i) => i !== idx))}
          >
            Remove
          </Button>
        </div>
      ))}
    </div>
  );

  const handleStageAndPlan = async () => {
    setBusy(true);
    setErrorMsg(null);
    setPlan(null);
    setPlanConfirmed(false);
    setReconciliation(null);
    setRollbackResult(null);
    setRollbackConflict(null);

    try {
      const allPayloads: Array<{ entityType: MigrationV2ChunkEntityType; label: string; csv: string }> = [
        { entityType: 'company', label: 'Companies', csv: companiesCsv },
        { entityType: 'person', label: 'People', csv: peopleCsv },
        { entityType: 'deal', label: 'Deals', csv: dealsCsv },
        { entityType: 'activity', label: 'Activities & Tasks', csv: activitiesCsv },
      ];
      const entityPayloads = allPayloads.filter((e) => e.csv.trim().length > 0);

      const stagedBatches = entityPayloads.map((e) => ({
        ...e,
        chunks: splitCsvIntoChunks(e.csv, DEFAULT_CHUNK_ROWS),
      }));
      const totalChunks = stagedBatches.reduce((sum, b) => sum + b.chunks.length, 0);

      setProgress({ phase: 'Creating migration job…', uploadedChunks: 0, totalChunks, currentEntity: '' });
      const createRes = await fetch('/api/crm/migrations/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source,
          options: {
            number_format: numberFormat,
            date_format: dateFormat,
            confirm_ambiguous_matches: confirmAmbiguousMatches,
            preserve_custom_schema: preserveCustomSchema,
            create_missing_custom_fields: preserveCustomSchema,
            owner_map: mappingRowsToRecord(ownerMapRows),
            pipeline_map: mappingRowsToRecord(pipelineMapRows),
            stage_map: mappingRowsToRecord(stageMapRows),
          },
        }),
      });
      const createJson = (await createRes.json().catch(() => null)) as {
        ok?: boolean;
        job?: { id: string };
        error?: { message?: string };
      } | null;
      if (!createRes.ok || !createJson?.ok || !createJson.job?.id) {
        setErrorMsg(createJson?.error?.message ?? `Failed to create migration job (${createRes.status}).`);
        return;
      }
      const createdJobId = createJson.job.id;
      setJobId(createdJobId);

      let uploadedChunks = 0;
      for (const batch of stagedBatches) {
        for (const chunk of batch.chunks) {
          setProgress({
            phase: `Uploading ${batch.label} chunk ${chunk.chunkIndex + 1}/${batch.chunks.length}…`,
            uploadedChunks,
            totalChunks,
            currentEntity: batch.label,
          });
          const fileSha256 = await computeCsvTextSha256(chunk.csvText);
          if (!fileSha256) {
            setErrorMsg('Browser crypto SHA-256 is unavailable in this context.');
            return;
          }
          const chunkRes = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(createdJobId)}/chunks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              entity_type: batch.entityType,
              chunk_index: chunk.chunkIndex,
              file_sha256: fileSha256,
              row_start: chunk.rowStart,
              row_count: chunk.rowCount,
              payload_csv: chunk.csvText,
            }),
          });
          const chunkJson = (await chunkRes.json().catch(() => null)) as {
            ok?: boolean;
            error?: { message?: string };
          } | null;
          if (!chunkRes.ok || !chunkJson?.ok) {
            setErrorMsg(chunkJson?.error?.message ?? `Failed to stage ${batch.label} chunk (${chunkRes.status}).`);
            return;
          }
          uploadedChunks += 1;
          setProgress({
            phase: `Uploaded ${uploadedChunks}/${totalChunks} chunks`,
            uploadedChunks,
            totalChunks,
            currentEntity: batch.label,
          });
        }
      }

      setProgress({ phase: 'Running dry-run plan & orphan analysis…', uploadedChunks, totalChunks, currentEntity: '' });
      const planRes = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(createdJobId)}/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const planJson = (await planRes.json().catch(() => null)) as {
        ok?: boolean;
        plan?: StudioPlanPayload;
        error?: { message?: string };
      } | null;
      if (!planRes.ok || !planJson?.ok || !planJson.plan) {
        setErrorMsg(planJson?.error?.message ?? `Failed to plan migration (${planRes.status}).`);
        return;
      }
      setPlan(planJson.plan);
      setStep(2);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to upload and plan migration.');
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!jobId || !plan) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const commitRes = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(jobId)}/commit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expected_plan_sha256: plan.plan_sha256 }),
      });
      const commitJson = (await commitRes.json().catch(() => null)) as {
        ok?: boolean;
        reconciliation?: StudioReconciliationPayload;
        error?: { message?: string };
      } | null;
      if (!commitRes.ok || !commitJson?.ok || !commitJson.reconciliation) {
        setErrorMsg(commitJson?.error?.message ?? `Failed to commit migration (${commitRes.status}).`);
        return;
      }
      setReconciliation(commitJson.reconciliation);
      setStep(3);
      const d = commitJson.reconciliation.deltas;
      onCompleted?.(
        `Migration ${jobId.slice(0, 8)} committed (+${d.companies ?? 0} companies, +${d.people ?? 0} people, +${d.deals ?? 0} deals, +${d.activities ?? 0} activities, +${d.tasks ?? 0} tasks).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to commit migration.');
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (opts: { force?: boolean; forceSkipModified?: boolean } = {}) => {
    if (!jobId) return;
    setBusy(true);
    setErrorMsg(null);
    setRollbackConflict(null);
    try {
      const res = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(jobId)}/rollback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          force: Boolean(opts.force),
          force_skip_modified: Boolean(opts.forceSkipModified),
          reason: 'Migration Studio 1-click rollback',
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        rollback?: StudioRollbackResult;
        error?: {
          code?: string;
          message?: string;
          details?: { modified_record_ids?: string[]; conflicts?: StudioRollbackConflict[] };
        };
      } | null;

      if (res.status === 409 && json?.error?.code === 'ROLLBACK_CONFLICT') {
        setRollbackConflict({
          message: json.error.message ?? 'Records were modified after import.',
          modifiedRecordIds: json.error.details?.modified_record_ids ?? [],
          conflicts: json.error.details?.conflicts ?? [],
        });
        return;
      }

      if (!res.ok || !json?.ok || !json.rollback) {
        setErrorMsg(json?.error?.message ?? `Rollback failed (${res.status}).`);
        return;
      }
      setRollbackResult(json.rollback);
      setRollbackConfirmOpen(false);
      onCompleted?.(
        `Migration ${jobId.slice(0, 8)} rolled back (reverted ${json.rollback.reverted_created} created, ${json.rollback.reverted_updated} updated; ${json.rollback.preserved_suppressions_count} suppressions preserved).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Rollback request failed.');
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const progressPct =
    progress && progress.totalChunks > 0
      ? Math.round((progress.uploadedChunks / progress.totalChunks) * 100)
      : 0;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !busy) onClose(); }}>
      <DialogContent style={{ maxWidth: '58rem', maxHeight: '90vh', overflowY: 'auto' }}>
        <DialogTitle>Migration Studio — Multi-Entity Incumbent Importer</DialogTitle>
        <DialogDescription>
          Upload Companies, People, Deals, and historical Activities/Tasks together with chunked SHA-256 verification, dry-run orphan review, before/after reconciliation, and 1-click consent-preserving rollback.
        </DialogDescription>

        <Steps items={['1. Upload & Map', '2. Dry-Run & Orphans', '3. Reconciliation & Rollback']} current={step} />

        <div className="crm-subtle-banner" role="note" aria-label="Consent compliance invariant">
          <ShieldCheck size={16} aria-hidden />
          <span>
            <strong>Consent withdrawals are preserved.</strong> Withdrawn email addresses and opt-out suppressions are enforced during import and never removed or weakened during rollback.
          </span>
        </div>

        {errorMsg && <p role="alert" style={{ color: 'var(--crm-danger, #b91c1c)' }}>{errorMsg}</p>}

        {progress && busy && (
          <div role="status" aria-label="Chunked upload progress" style={{ display: 'grid', gap: '0.35rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem' }}>
              <span>{progress.phase}</span>
              <span>
                {progress.uploadedChunks}/{progress.totalChunks} chunks ({progressPct}%)
              </span>
            </div>
            <div style={{ height: 8, background: 'var(--crm-border, #e5e7eb)', borderRadius: 4, overflow: 'hidden' }}>
              <div
                style={{
                  width: `${progressPct}%`,
                  height: '100%',
                  background: 'var(--crm-accent, #0f766e)',
                  transition: 'width 150ms ease',
                }}
              />
            </div>
          </div>
        )}

        {step === 1 && (
          <div style={{ display: 'grid', gap: '0.9rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))', gap: '0.75rem' }}>
              <div className="crm-form-field">
                <label htmlFor="studio-source" className="crm-form-label">Incumbent CRM source</label>
                <SelectField
                  id="studio-source"
                  aria-label="Incumbent CRM source"
                  value={source}
                  options={STUDIO_SOURCE_OPTIONS}
                  onValueChange={(v) => setSource(v as MigrationV2Source)}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="studio-number-format" className="crm-form-label">Number format</label>
                <SelectField
                  id="studio-number-format"
                  aria-label="Number format"
                  value={numberFormat}
                  options={NUMBER_FMT_OPTIONS}
                  onValueChange={(v) => setNumberFormat(v as MigrationNumberFormat)}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="studio-date-format" className="crm-form-label">Date format</label>
                <SelectField
                  id="studio-date-format"
                  aria-label="Date format"
                  value={dateFormat}
                  options={DATE_FMT_OPTIONS}
                  onValueChange={(v) => setDateFormat(v as MigrationDateFormat)}
                />
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.25rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={preserveCustomSchema}
                  onChange={(e) => setPreserveCustomSchema(e.target.checked)}
                />
                <span>Preserve custom schema (auto-register inferred custom properties)</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={confirmAmbiguousMatches}
                  onChange={(e) => setConfirmAmbiguousMatches(e.target.checked)}
                />
                <span>Confirm ambiguous unkeyed matches</span>
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(22rem, 1fr))', gap: '0.75rem' }}>
              {[
                { id: 'companies', label: 'Companies CSV', value: companiesCsv, setter: setCompaniesCsv },
                { id: 'people', label: 'People / Contacts CSV', value: peopleCsv, setter: setPeopleCsv },
                { id: 'deals', label: 'Deals / Opportunities CSV', value: dealsCsv, setter: setDealsCsv },
                { id: 'activities', label: 'Activities / Engagements / Tasks CSV', value: activitiesCsv, setter: setActivitiesCsv },
              ].map((slot) => (
                <div key={slot.id} className="crm-form-field" style={{ border: '1px solid var(--crm-border, #e5e7eb)', padding: '0.75rem', borderRadius: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label htmlFor={`studio-${slot.id}`} className="crm-form-label">{slot.label}</label>
                    <label className="crm-btn crm-btn-sm" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                      <Upload size={14} aria-hidden />
                      <span>Upload CSV</span>
                      <input
                        type="file"
                        accept=".csv,text/csv"
                        style={{ display: 'none' }}
                        onChange={(e) => handleFilePick(e.target.files?.[0], slot.setter)}
                      />
                    </label>
                  </div>
                  <textarea
                    id={`studio-${slot.id}`}
                    rows={4}
                    className="crm-input"
                    placeholder={`Paste or upload ${slot.label}…`}
                    value={slot.value}
                    onChange={(e) => slot.setter(e.target.value)}
                  />
                </div>
              ))}
            </div>

            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {renderMappingEditor('Owner mapping (vendor owner → Archway actor ID)', 'e.g. hs_owner_1', 'e.g. alice_ae', ownerMapRows, setOwnerMapRows)}
              {renderMappingEditor('Pipeline mapping (vendor pipeline → Archway slug)', 'e.g. Legacy Enterprise', 'e.g. enterprise', pipelineMapRows, setPipelineMapRows)}
              {renderMappingEditor('Stage mapping (vendor stage → Archway stage slug)', 'e.g. Contract Sent', 'e.g. negotiation', stageMapRows, setStageMapRows)}
            </div>
          </div>
        )}

        {step === 2 && plan && (
          <div style={{ display: 'grid', gap: '0.9rem' }}>
            <div className="crm-subtle-banner">
              <span>
                <strong>Dry-Run Plan Ready</strong> · {plan.staged_chunks} verified chunk(s) · Plan SHA-256:{' '}
                <code>{plan.plan_sha256.slice(0, 16)}…</code>
              </span>
            </div>

            <div className="crm-table-wrap">
              <table className="crm-table" aria-label="Dry-run entity counts">
                <thead>
                  <tr>
                    <th scope="col">Entity</th>
                    <th scope="col">Would create</th>
                    <th scope="col">Would update</th>
                  </tr>
                </thead>
                <tbody>
                  {(['company', 'person', 'deal', 'activity', 'task', 'list', 'custom_field'] as const).map((et) => (
                    <tr key={et}>
                      <td>{et}</td>
                      <td>{plan.would_create[et] ?? 0}</td>
                      <td>{plan.would_update[et] ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {plan.unmapped_owners.length > 0 && (
              <div className="crm-subtle-banner">
                <TriangleAlert size={16} aria-hidden />
                <span>Unmapped owners ({plan.unmapped_owners.length}): {plan.unmapped_owners.join(', ')}</span>
              </div>
            )}

            {plan.custom_fields_to_register.length > 0 && (
              <div>
                <strong>Custom fields to register ({plan.custom_fields_to_register.length})</strong>
                <ul>
                  {plan.custom_fields_to_register.map((cf) => (
                    <li key={`${cf.object_slug}:${cf.slug}`}>
                      <code>{cf.object_slug}.{cf.slug}</code> ({cf.inferred_field_type}, {cf.non_null_count} values)
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {plan.orphaned_associations.length > 0 && (
              <div className="crm-table-wrap">
                <p style={{ padding: '0.5rem 0.75rem', fontWeight: 600 }}>
                  Orphaned associations ({plan.orphaned_associations.length} rows will be quarantined for CSV export)
                </p>
                <table className="crm-table" aria-label="Orphaned associations">
                  <thead>
                    <tr>
                      <th scope="col">Entity</th>
                      <th scope="col">Row</th>
                      <th scope="col">External ID</th>
                      <th scope="col">Unresolved Target</th>
                      <th scope="col">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.orphaned_associations.slice(0, 25).map((o, idx) => (
                      <tr key={idx}>
                        <td>{o.entity_type}</td>
                        <td>{o.source_row_number ?? '—'}</td>
                        <td>{o.source_external_id ?? '—'}</td>
                        <td>{o.target_entity_type}: {o.target_ref}</td>
                        <td>{o.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={planConfirmed}
                onChange={(e) => setPlanConfirmed(e.target.checked)}
              />
              <span>I have reviewed the dry-run counts, orphaned associations, and suppressions and am ready to commit.</span>
            </label>
          </div>
        )}

        {step === 3 && reconciliation && (
          <div style={{ display: 'grid', gap: '0.9rem' }}>
            <div className="crm-subtle-banner">
              <span>
                <strong>Reconciliation {reconciliation.balanced ? 'Balanced' : 'Review Required'}</strong> · Job{' '}
                <code>{reconciliation.job_id}</code> · Status: <strong>{rollbackResult ? 'rolled_back' : reconciliation.status}</strong>
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              <a
                className="crm-btn crm-btn-sm"
                download={`migration-reconciliation-${reconciliation.job_id}.json`}
                href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(reconciliation, null, 2))}
              >
                Download Reconciliation JSON
              </a>
              <a
                className="crm-btn crm-btn-sm"
                href={`/api/crm/migrations/jobs/${encodeURIComponent(reconciliation.job_id)}/reconciliation?format=csv`}
                download={`migration-${reconciliation.job_id}-unresolved.csv`}
              >
                Download Unresolved / Orphans CSV
              </a>
              {!rollbackResult && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setRollbackConfirmOpen(true)}
                >
                  <RotateCcw size={14} aria-hidden /> 1-Click Rollback
                </Button>
              )}
            </div>

            <div className="crm-table-wrap">
              <table className="crm-table" aria-label="Before and after reconciliation">
                <thead>
                  <tr>
                    <th scope="col">Entity</th>
                    <th scope="col">Source</th>
                    <th scope="col">Created</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Skipped</th>
                    <th scope="col">Rejected</th>
                    <th scope="col">Orphaned</th>
                  </tr>
                </thead>
                <tbody>
                  {(['company', 'person', 'deal', 'activity', 'task', 'list', 'custom_field'] as const).map((et) => {
                    const row = reconciliation.totals_by_entity[et];
                    if (!row) return null;
                    return (
                      <tr key={et}>
                        <td>{et}</td>
                        <td>{row.source_rows}</td>
                        <td>{row.created}</td>
                        <td>{row.updated}</td>
                        <td>{row.skipped}</td>
                        <td>{row.rejected}</td>
                        <td>{row.orphaned}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {reconciliation.withdrawn_addresses && (
              <div className="crm-subtle-banner">
                <ShieldCheck size={16} aria-hidden />
                <span>
                  Withdrawn suppressions: before {reconciliation.withdrawn_addresses.before_suppressions} → after{' '}
                  {reconciliation.withdrawn_addresses.after_suppressions} (+
                  {reconciliation.withdrawn_addresses.newly_suppressed} newly suppressed).
                </span>
              </div>
            )}

            {Object.keys(reconciliation.file_hashes ?? {}).length > 0 && (
              <div style={{ fontSize: '0.82rem' }}>
                <strong>Verified SHA-256 File Digests</strong>
                <ul>
                  {Object.entries(reconciliation.file_hashes).map(([entity, info]) => (
                    <li key={entity}>
                      <code>{entity}</code>: <code>{info.combined_sha256 ?? '—'}</code> ({info.chunk_count ?? 0} chunk(s),{' '}
                      {info.total_rows ?? 0} rows)
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {rollbackConflict && (
              <div className="crm-subtle-banner" role="alert" style={{ display: 'grid', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <TriangleAlert size={16} aria-hidden />
                  <strong>Post-import edit conflict detected ({rollbackConflict.modifiedRecordIds.length} record(s))</strong>
                </div>
                <p>{rollbackConflict.message}</p>
                <ul>
                  {rollbackConflict.conflicts.slice(0, 10).map((c) => (
                    <li key={c.item_id}>
                      <code>{c.entity_type}:{c.record_id}</code> — {c.reason}
                    </li>
                  ))}
                </ul>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <Button variant="secondary" disabled={busy} onClick={() => void handleRollback({ forceSkipModified: true })}>
                    Roll back unmodified records only
                  </Button>
                  <Button variant="ink" disabled={busy} onClick={() => void handleRollback({ force: true })}>
                    Force rollback (override post-import edits)
                  </Button>
                </div>
              </div>
            )}

            {rollbackResult && (
              <div className="crm-subtle-banner" role="status">
                <ShieldCheck size={16} aria-hidden />
                <span>
                  <strong>Rollback complete.</strong> Reverted {rollbackResult.reverted_created} created and{' '}
                  {rollbackResult.reverted_updated} updated record(s); skipped {rollbackResult.skipped_modified}.{' '}
                  <strong>{rollbackResult.preserved_suppressions_count} email suppression(s) preserved intact.</strong>
                </span>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {step === 1 && (
            <>
              <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button variant="ink" disabled={busy || !hasAnyCsv} onClick={() => void handleStageAndPlan()}>
                {busy ? 'Uploading & Planning…' : 'Upload Chunks & Run Dry-Run Plan'}
              </Button>
            </>
          )}
          {step === 2 && (
            <>
              <Button variant="secondary" disabled={busy} onClick={() => setStep(1)}>Back to Upload & Map</Button>
              <Button variant="ink" disabled={busy || !planConfirmed} onClick={() => void handleCommit()}>
                {busy ? 'Committing…' : 'Commit Migration'}
              </Button>
            </>
          )}
          {step === 3 && (
            <Button variant="ink" disabled={busy} onClick={onClose}>Done</Button>
          )}
        </DialogFooter>

        <Dialog open={rollbackConfirmOpen} onOpenChange={setRollbackConfirmOpen}>
          <DialogContent>
            <DialogTitle>Roll back this migration?</DialogTitle>
            <DialogDescription>
              Reverses created records and restores updated records to their pre-import snapshots in reverse dependency order. Consent withdrawals are preserved and never weakened.
            </DialogDescription>
            <DialogFooter>
              <Button variant="secondary" disabled={busy} onClick={() => setRollbackConfirmOpen(false)}>Cancel</Button>
              <Button variant="ink" disabled={busy} onClick={() => void handleRollback()}>
                {busy ? 'Rolling back…' : 'Confirm Rollback'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}
