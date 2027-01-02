'use client';

import { useCallback, useEffect, useState } from 'react';
import { History, RotateCcw, ShieldCheck, Trash2, TriangleAlert, Upload } from 'lucide-react';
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
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS,
  formatCanonicalMoney,
  isValidIsoCurrency,
  splitCsvIntoChunks,
  type MigrationDateFormat,
  type MigrationNumberFormat,
  type MigrationV2ChunkEntityType,
  type MigrationV2DedupeStrategy,
  type MigrationV2Source,
} from '@archwayai/crm-contracts';
import { computeCsvTextSha256 } from '@/lib/csv-import';

const STUDIO_SOURCE_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'hubspot', label: 'HubSpot Export (Companies, Contacts, Deals, Engagements)' },
  { value: 'salesforce', label: 'Salesforce Export (Accounts, Contacts, Opportunities, Tasks/Events)' },
  { value: 'folk', label: 'Folk Export (Companies, People, Deals, Interactions, Groups)' },
  { value: 'attio', label: 'Attio Export (Companies, People, Deals, Notes, Lists)' },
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

const DEDUPE_STRATEGY_OPTIONS: readonly SelectFieldOption[] = [
  { value: 'update', label: 'Update matches (mark identical rows unchanged)' },
  { value: 'skip', label: 'Skip duplicates (leave existing records untouched; still enforce opt-out consent)' },
  { value: 'fail', label: 'Fail on duplicates (block commit when conflicts exist)' },
];

const DEFAULT_CHUNK_ROWS = DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS;
const DEFAULT_CHUNK_BYTES = DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES;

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

export interface StudioEntityCountsRow {
  source_rows: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  rejected: number;
  orphaned: number;
  suppressed?: number;
  unaccounted?: number;
  balanced: boolean;
}

export interface StudioDedupeConflict {
  entity_type: string;
  source_row_number?: number | null;
  source_external_id?: string | null;
  match_key?: string | null;
  existing_record_id?: string | null;
  reason: string;
  message?: string;
}

export interface StudioPlanPayload {
  job_id: string;
  status: string;
  plan_sha256: string;
  staged_chunks: number;
  dedupe_strategy?: MigrationV2DedupeStrategy;
  has_blocking_conflicts?: boolean;
  would_create: Record<string, number>;
  would_update: Record<string, number>;
  would_unchanged?: Record<string, number>;
  would_skip?: Record<string, number>;
  would_reject?: Record<string, number>;
  totals_by_entity?: Record<string, StudioEntityCountsRow>;
  lists_to_create?: number;
  list_entries_to_create?: number;
  total_deal_amount_by_currency?: Record<string, number>;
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
  dedupe_conflicts?: StudioDedupeConflict[];
  suppressed_contacts: number;
  suppressed_emails?: string[];
  warnings: string[];
}

export interface StudioReconciliationPayload {
  job_id: string;
  source: string;
  status: string;
  balanced: boolean;
  clean?: boolean;
  file_hashes: Record<string, { chunk_count?: number; total_rows?: number; combined_sha256?: string } | unknown>;
  before_totals: Record<string, unknown>;
  after_totals: Record<string, unknown>;
  deltas: Record<string, number>;
  deal_pipeline_totals?: {
    before: Record<string, Record<string, number>>;
    after: Record<string, Record<string, number>>;
    delta: Record<string, Record<string, number>>;
  };
  totals_by_entity: Record<string, StudioEntityCountsRow>;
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

export interface StudioRollbackConflict {
  item_id?: string;
  entity_type: string;
  record_id: string;
  reason: string;
  dependent_table?: string | null;
  dependent_count?: number | null;
}

export interface StudioRollbackResult {
  job_id: string;
  status: string;
  dry_run: boolean;
  reverted_created: number;
  reverted_updated: number;
  skipped_modified: number;
  preserved_suppressions_count: number;
  conflicts: StudioRollbackConflict[];
  skipped_conflicts?: StudioRollbackConflict[];
}

export interface StudioHistoryJob {
  id: string;
  source: string;
  status: string;
  created_at: string;
  completed_at?: string | null;
  rolled_back_at?: string | null;
}

interface UploadProgressState {
  phase: string;
  uploadedChunks: number;
  totalChunks: number;
  currentEntity: string;
}

export function formatCurrencyCentsMap(totals: Record<string, number> | undefined): string[] {
  if (!totals) return [];
  return Object.entries(totals)
    .filter(([, minorUnits]) => typeof minorUnits === 'number' && Number.isFinite(minorUnits))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, minorUnits]) => {
      const code = currency.trim().toUpperCase();
      if (isValidIsoCurrency(code)) {
        return formatCanonicalMoney(minorUnits, code, { symbol: false, includeCode: true });
      }
      return `${code} ${formatCanonicalMoney(minorUnits, undefined, { symbol: false, includeCode: false })}`;
    });
}

export function classifyRollbackConflicts(conflicts: readonly StudioRollbackConflict[]): {
  hasDependentWork: boolean;
  hasTimestampEdits: boolean;
  dependentTables: string[];
} {
  const dependentTables = new Set<string>();
  let hasTimestampEdits = false;
  for (const conflict of conflicts) {
    if (conflict.dependent_table) {
      dependentTables.add(conflict.dependent_table);
    } else if (conflict.reason === 'parent_of_protected_record') {
      dependentTables.add('protected_child');
    } else {
      hasTimestampEdits = true;
    }
  }
  return {
    hasDependentWork: dependentTables.size > 0,
    hasTimestampEdits,
    dependentTables: [...dependentTables].sort(),
  };
}

export function computeReconciliationClean(reconciliation: StudioReconciliationPayload): boolean {
  if (typeof reconciliation.clean === 'boolean') return reconciliation.clean;
  if (!reconciliation.balanced) return false;
  return Object.values(reconciliation.totals_by_entity ?? {}).every(
    (row) => (row.skipped ?? 0) === 0 && (row.rejected ?? 0) === 0 && (row.orphaned ?? 0) === 0,
  );
}

const PLAN_ENTITIES = ['company', 'person', 'deal', 'activity', 'task', 'list', 'list_entry', 'custom_field'] as const;

export function MigrationDryRunSummary({ plan }: { plan: StudioPlanPayload }) {
  const currencyLines = formatCurrencyCentsMap(plan.total_deal_amount_by_currency);
  const dedupeConflicts = plan.dedupe_conflicts ?? [];
  const suppressedEmails = plan.suppressed_emails ?? [];
  const listsToCreate = plan.lists_to_create ?? plan.would_create.list ?? 0;
  const listEntriesToCreate = plan.list_entries_to_create ?? plan.would_create.list_entry ?? 0;

  return (
    <div style={{ display: 'grid', gap: '0.9rem' }}>
      <div className="crm-subtle-banner">
        <span>
          <strong>Dry-Run Plan Ready</strong> · {plan.staged_chunks} verified chunk(s) · Dedupe strategy:{' '}
          <code>{plan.dedupe_strategy ?? 'update'}</code> · Plan SHA-256:{' '}
          <code>{plan.plan_sha256.slice(0, 16)}…</code>
        </span>
      </div>

      {plan.has_blocking_conflicts && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--crm-danger, #b91c1c)' }}>
          <TriangleAlert size={16} aria-hidden />
          <span>
            {dedupeConflicts.length > 0 ? (
              <>
                <strong>Commit blocked by duplicate conflicts.</strong> Dedupe strategy is set to <code>fail</code> and{' '}
                {dedupeConflicts.length} conflicting row(s) matched existing records. Resolve duplicates or switch dedupe strategy to <code>update</code> or <code>skip</code>.
              </>
            ) : (
              <>
                <strong>Commit blocked by import conflicts.</strong> {plan.conflicts.length} blocking conflict(s) (such as repeated list memberships targeting the same record) must be resolved before committing.
              </>
            )}
          </span>
        </div>
      )}

      <div className="crm-table-wrap">
        <table className="crm-table" aria-label="Dry-run entity counts">
          <thead>
            <tr>
              <th scope="col">Entity</th>
              <th scope="col">Would create</th>
              <th scope="col">Would update</th>
              <th scope="col">Unchanged</th>
              <th scope="col">Skipped</th>
              <th scope="col">Rejected</th>
              <th scope="col">Orphaned</th>
            </tr>
          </thead>
          <tbody>
            {PLAN_ENTITIES.map((et) => {
              const row = plan.totals_by_entity?.[et];
              const wouldCreate = row ? row.created : (plan.would_create[et] ?? 0);
              const wouldUpdate = row ? row.updated : (plan.would_update[et] ?? 0);
              const unchanged = row ? row.unchanged : (plan.would_unchanged?.[et] ?? 0);
              const skipped = row ? row.skipped : (plan.would_skip?.[et] ?? 0);
              const rejected = row ? row.rejected : (plan.would_reject?.[et] ?? 0);
              const orphaned = row ? row.orphaned : 0;
              return (
                <tr key={et}>
                  <td>{et}</td>
                  <td>{wouldCreate}</td>
                  <td>{wouldUpdate}</td>
                  <td>{unchanged}</td>
                  <td>{skipped}</td>
                  <td>{rejected}</td>
                  <td>{orphaned}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(15rem, 1fr))', gap: '0.75rem' }}>
        <div className="crm-subtle-banner" role="status" aria-label="Dry-run suppression summary">
          <ShieldCheck size={16} aria-hidden />
          <span>
            <strong>Suppressions detected: {plan.suppressed_contacts}</strong>
            {suppressedEmails.length > 0 && (
              <>
                {' '}
                ({suppressedEmails.slice(0, 5).join(', ')}
                {suppressedEmails.length > 5 ? ` +${suppressedEmails.length - 5} more` : ''})
              </>
            )}
          </span>
        </div>

        {(listsToCreate > 0 || listEntriesToCreate > 0) && (
          <div className="crm-subtle-banner" role="status" aria-label="Planned list summary">
            <span>
              <strong>Planned lists:</strong> {listsToCreate} list(s), {listEntriesToCreate} list membership(s)
            </span>
          </div>
        )}

        {currencyLines.length > 0 && (
          <div className="crm-subtle-banner" role="status" aria-label="Planned deal currency totals">
            <span>
              <strong>Deal totals:</strong> {currencyLines.join(' · ')}
            </span>
          </div>
        )}
      </div>

      {dedupeConflicts.length > 0 && (
        <div className="crm-table-wrap">
          <p style={{ padding: '0.5rem 0.75rem', fontWeight: 600 }}>
            Dedupe conflicts ({dedupeConflicts.length})
          </p>
          <table className="crm-table" aria-label="Dedupe conflicts">
            <thead>
              <tr>
                <th scope="col">Entity</th>
                <th scope="col">Row</th>
                <th scope="col">Match Key</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {dedupeConflicts.slice(0, 25).map((dc, idx) => (
                <tr key={idx}>
                  <td>{dc.entity_type}</td>
                  <td>{dc.source_row_number ?? '-'}</td>
                  <td>{dc.match_key ?? dc.source_external_id ?? '-'}</td>
                  <td>{dc.message ?? dc.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {plan.conflicts.length > 0 && (
        <div className="crm-table-wrap">
          <p style={{ padding: '0.5rem 0.75rem', fontWeight: 600 }}>
            Import conflicts ({plan.conflicts.length})
          </p>
          <table className="crm-table" aria-label="Import conflicts">
            <thead>
              <tr>
                <th scope="col">Object</th>
                <th scope="col">Row</th>
                <th scope="col">Reason</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {plan.conflicts.slice(0, 25).map((c, idx) => (
                <tr key={idx}>
                  <td>{c.object}</td>
                  <td>{c.source_row_number ?? '-'}</td>
                  <td>{c.reason}</td>
                  <td>{c.message ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {plan.unmapped_owners.length > 0 && (
        <div className="crm-subtle-banner">
          <TriangleAlert size={16} aria-hidden />
          <span>Unmapped owners ({plan.unmapped_owners.length}): {plan.unmapped_owners.join(', ')}</span>
        </div>
      )}

      {plan.unmapped_stages.length > 0 && (
        <div className="crm-subtle-banner">
          <TriangleAlert size={16} aria-hidden />
          <span>Unmapped stages ({plan.unmapped_stages.length}): {plan.unmapped_stages.join(', ')}</span>
        </div>
      )}

      {plan.warnings.length > 0 && (
        <div className="crm-subtle-banner" role="note" aria-label="Dry-run warnings">
          <TriangleAlert size={16} aria-hidden />
          <div>
            <strong>Warnings ({plan.warnings.length})</strong>
            <ul style={{ margin: '0.25rem 0 0 1.25rem' }}>
              {plan.warnings.slice(0, 15).map((warning, idx) => (
                <li key={idx}>{warning}</li>
              ))}
            </ul>
          </div>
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
                  <td>{o.source_row_number ?? '-'}</td>
                  <td>{o.source_external_id ?? '-'}</td>
                  <td>{o.target_entity_type}: {o.target_ref}</td>
                  <td>{o.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function MigrationReconciliationPanel({
  reconciliation,
  rollbackResult,
  rollbackConflict,
  purgeNotice,
  busy,
  onOpenRollbackConfirm,
  onResolveRollbackConflict,
  onPurgeStaged,
}: {
  reconciliation: StudioReconciliationPayload;
  rollbackResult: StudioRollbackResult | null;
  rollbackConflict: {
    message: string;
    modifiedRecordIds: string[];
    conflicts: StudioRollbackConflict[];
  } | null;
  purgeNotice: string | null;
  busy: boolean;
  onOpenRollbackConfirm: () => void;
  onResolveRollbackConflict: (opts: { force?: boolean; skipModified?: boolean }) => void;
  onPurgeStaged: () => void;
}) {
  const effectiveStatus = rollbackResult ? rollbackResult.status : reconciliation.status;
  const isClean = computeReconciliationClean(reconciliation);
  const canRollback =
    !rollbackResult &&
    effectiveStatus !== 'rolled_back' &&
    effectiveStatus !== 'partially_rolled_back' &&
    (effectiveStatus === 'completed' || effectiveStatus === 'partial');
  const conflictClassification = rollbackConflict
    ? classifyRollbackConflicts(rollbackConflict.conflicts)
    : null;
  const skippedConflicts = rollbackResult?.skipped_conflicts ?? [];
  const verifiedFileHashEntries = Object.entries(reconciliation.file_hashes ?? {}).filter(
    (entry): entry is [string, { chunk_count?: number; total_rows?: number; combined_sha256: string }] => {
      const val = entry[1];
      return (
        typeof val === 'object' &&
        val !== null &&
        !Array.isArray(val) &&
        typeof (val as { combined_sha256?: unknown }).combined_sha256 === 'string' &&
        (val as { combined_sha256: string }).combined_sha256.length > 0
      );
    },
  );

  return (
    <div style={{ display: 'grid', gap: '0.9rem' }}>
      <div className="crm-subtle-banner" role="status" aria-label="Reconciliation summary">
        <span>
          <strong>Accounting: {reconciliation.balanced ? 'Balanced' : 'Unbalanced'}</strong> ·{' '}
          <strong>Outcome: {isClean ? 'Clean' : 'Needs Review (Skipped, Rejected, or Orphaned Rows)'}</strong> · Job{' '}
          <code>{reconciliation.job_id}</code> · Status: <strong>{effectiveStatus}</strong>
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
          download={`migration-${reconciliation.job_id}-reconciliation.csv`}
        >
          Download Row-Level Reconciliation CSV
        </a>
        <Button variant="secondary" disabled={busy} onClick={onPurgeStaged}>
          <Trash2 size={14} aria-hidden /> Purge Staged CSVs
        </Button>
        {canRollback && (
          <Button variant="secondary" disabled={busy} onClick={onOpenRollbackConfirm}>
            <RotateCcw size={14} aria-hidden /> 1-Click Rollback
          </Button>
        )}
      </div>

      {purgeNotice && (
        <div className="crm-subtle-banner" role="status">
          <ShieldCheck size={16} aria-hidden />
          <span>{purgeNotice}</span>
        </div>
      )}

      <div className="crm-table-wrap">
        <table className="crm-table" aria-label="Before and after reconciliation">
          <thead>
            <tr>
              <th scope="col">Entity</th>
              <th scope="col">Source</th>
              <th scope="col">Created</th>
              <th scope="col">Updated</th>
              <th scope="col">Unchanged</th>
              <th scope="col">Skipped</th>
              <th scope="col">Rejected</th>
              <th scope="col">Orphaned</th>
              <th scope="col">Unaccounted</th>
            </tr>
          </thead>
          <tbody>
            {PLAN_ENTITIES.map((et) => {
              const row = reconciliation.totals_by_entity[et];
              if (!row) return null;
              return (
                <tr key={et}>
                  <td>{et}</td>
                  <td>{row.source_rows}</td>
                  <td>{row.created}</td>
                  <td>{row.updated}</td>
                  <td>{row.unchanged ?? 0}</td>
                  <td>{row.skipped}</td>
                  <td>{row.rejected}</td>
                  <td>{row.orphaned}</td>
                  <td>{row.unaccounted ?? 0}</td>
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
            Withdrawn suppressions: before {reconciliation.withdrawn_addresses.before_suppressions} to after{' '}
            {reconciliation.withdrawn_addresses.after_suppressions} (+
            {reconciliation.withdrawn_addresses.newly_suppressed} newly suppressed).
          </span>
        </div>
      )}

      {verifiedFileHashEntries.length > 0 && (
        <div style={{ fontSize: '0.82rem' }}>
          <strong>Verified SHA-256 File Digests</strong>
          <ul>
            {verifiedFileHashEntries.map(([entity, info]) => (
              <li key={entity}>
                <code>{entity}</code>: <code>{info.combined_sha256}</code> ({info.chunk_count ?? 0} chunk(s),{' '}
                {info.total_rows ?? 0} rows)
              </li>
            ))}
          </ul>
        </div>
      )}

      {rollbackConflict && conflictClassification && (
        <div className="crm-subtle-banner" role="alert" style={{ display: 'grid', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <TriangleAlert size={16} aria-hidden />
            <strong>
              Rollback conflict detected ({rollbackConflict.conflicts.length || rollbackConflict.modifiedRecordIds.length}{' '}
              protected record(s))
            </strong>
          </div>
          <p>{rollbackConflict.message}</p>
          <ul>
            {rollbackConflict.conflicts.slice(0, 15).map((c, idx) => (
              <li key={c.item_id ?? `${c.entity_type}:${c.record_id}:${idx}`}>
                <code>{c.entity_type}:{c.record_id}</code> ({c.reason}
                {c.dependent_table ? `, dependent work in ${c.dependent_table}: ${c.dependent_count ?? 1}` : ''})
              </li>
            ))}
          </ul>
          {conflictClassification.hasDependentWork && (
            <p style={{ fontSize: '0.85rem' }}>
              Imported records with post-migration dependent work cannot be force-deleted. Roll back unmodified records only to preserve dependent quotes, tasks, activities, and subscriptions.
            </p>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            <Button
              variant="ink"
              disabled={busy}
              onClick={() => onResolveRollbackConflict({ skipModified: true })}
            >
              Roll back unmodified records only (preserve dependent work)
            </Button>
            {!conflictClassification.hasDependentWork && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => onResolveRollbackConflict({ force: true })}
              >
                Force rollback (override post-import timestamp edits)
              </Button>
            )}
          </div>
        </div>
      )}

      {rollbackResult && (
        <div className="crm-subtle-banner" role="status" style={{ display: 'grid', gap: '0.35rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <ShieldCheck size={16} aria-hidden />
            <span>
              <strong>
                {rollbackResult.status === 'partially_rolled_back'
                  ? 'Partial rollback complete.'
                  : 'Rollback complete.'}
              </strong>{' '}
              Reverted {rollbackResult.reverted_created} created and {rollbackResult.reverted_updated} updated record(s); preserved{' '}
              {rollbackResult.skipped_modified} modified or dependent record(s).{' '}
              <strong>{rollbackResult.preserved_suppressions_count} email suppression(s) preserved intact.</strong>
            </span>
          </div>
          {skippedConflicts.length > 0 && (
            <ul style={{ margin: '0.25rem 0 0 1.25rem', fontSize: '0.85rem' }}>
              {skippedConflicts.slice(0, 15).map((c, idx) => (
                <li key={c.item_id ?? `${c.entity_type}:${c.record_id}:${idx}`}>
                  Preserved <code>{c.entity_type}:{c.record_id}</code> ({c.reason}
                  {c.dependent_table ? `, ${c.dependent_table}: ${c.dependent_count ?? 1}` : ''})
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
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
  const [viewMode, setViewMode] = useState<'wizard' | 'history'>('wizard');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [source, setSource] = useState<MigrationV2Source>('hubspot');
  const [numberFormat, setNumberFormat] = useState<MigrationNumberFormat>('auto');
  const [dateFormat, setDateFormat] = useState<MigrationDateFormat>('auto');
  const [timezone, setTimezone] = useState('');
  const [targetListName, setTargetListName] = useState('');
  const [listFilename, setListFilename] = useState('');
  const [dedupeStrategy, setDedupeStrategy] = useState<MigrationV2DedupeStrategy>('update');
  const [preserveCustomSchema, setPreserveCustomSchema] = useState(true);
  const [confirmAmbiguousMatches, setConfirmAmbiguousMatches] = useState(false);

  const [companiesCsv, setCompaniesCsv] = useState('');
  const [peopleCsv, setPeopleCsv] = useState('');
  const [dealsCsv, setDealsCsv] = useState('');
  const [activitiesCsv, setActivitiesCsv] = useState('');
  const [listsCsv, setListsCsv] = useState('');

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
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null);

  const [historyJobs, setHistoryJobs] = useState<StudioHistoryJob[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [rollbackConflict, setRollbackConflict] = useState<{
    message: string;
    modifiedRecordIds: string[];
    conflicts: StudioRollbackConflict[];
  } | null>(null);
  const [rollbackResult, setRollbackResult] = useState<StudioRollbackResult | null>(null);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await fetch('/api/crm/migrations/jobs?limit=20', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        jobs?: StudioHistoryJob[];
      } | null;
      if (res.ok && json?.ok && Array.isArray(json.jobs)) {
        setHistoryJobs(json.jobs);
      }
    } catch {
      // History loading stays non-blocking so operators can still start a new migration.
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadHistory();
    }
  }, [open, loadHistory]);

  const hasAnyCsv = Boolean(
    companiesCsv.trim() ||
      peopleCsv.trim() ||
      dealsCsv.trim() ||
      activitiesCsv.trim() ||
      listsCsv.trim(),
  );

  const handleFilePick = (
    file: File | null | undefined,
    setter: (val: string) => void,
    onFilename?: (name: string) => void,
  ) => {
    if (!file) return;
    if (onFilename && file.name) onFilename(file.name);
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
    setPurgeNotice(null);

    try {
      const allPayloads: Array<{ entityType: MigrationV2ChunkEntityType; label: string; csv: string }> = [
        { entityType: 'company', label: 'Companies', csv: companiesCsv },
        { entityType: 'person', label: 'People', csv: peopleCsv },
        { entityType: 'deal', label: 'Deals', csv: dealsCsv },
        { entityType: 'activity', label: 'Activities & Tasks', csv: activitiesCsv },
        { entityType: 'list', label: 'Lists', csv: listsCsv },
      ];
      const entityPayloads = allPayloads.filter((e) => e.csv.trim().length > 0);

      const stagedBatches = entityPayloads.map((e) => ({
        ...e,
        chunks: splitCsvIntoChunks(e.csv, {
          maxRowsPerChunk: DEFAULT_CHUNK_ROWS,
          maxBytesPerChunk: DEFAULT_CHUNK_BYTES,
        }),
      }));
      const totalChunks = stagedBatches.reduce((sum, b) => sum + b.chunks.length, 0);

      const trimmedTimezone = timezone.trim();
      const trimmedTargetListName = targetListName.trim();
      const trimmedListFilename = listsCsv.trim() ? listFilename.trim() : '';
      const createOptions: Record<string, unknown> = {
        number_format: numberFormat,
        date_format: dateFormat,
        dedupe_strategy: dedupeStrategy,
        confirm_ambiguous_matches: confirmAmbiguousMatches,
        preserve_custom_schema: preserveCustomSchema,
        create_missing_custom_fields: preserveCustomSchema,
        owner_map: mappingRowsToRecord(ownerMapRows),
        pipeline_map: mappingRowsToRecord(pipelineMapRows),
        stage_map: mappingRowsToRecord(stageMapRows),
        ...(trimmedTimezone ? { timezone: trimmedTimezone } : {}),
        ...(trimmedTargetListName ? { target_list_name: trimmedTargetListName } : {}),
        ...(trimmedListFilename ? { list_filename: trimmedListFilename } : {}),
      };

      setProgress({ phase: 'Creating migration job…', uploadedChunks: 0, totalChunks, currentEntity: '' });
      const createRes = await fetch('/api/crm/migrations/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source,
          options: createOptions,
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
        const expectedRows = batch.chunks.reduce((sum, c) => sum + c.rowCount, 0);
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
              total_chunks: batch.chunks.length,
              expected_rows: expectedRows,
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
      const planBody: Record<string, unknown> = {
        dedupe_strategy: dedupeStrategy,
        ...(trimmedTimezone ? { timezone: trimmedTimezone } : {}),
        ...(trimmedTargetListName ? { target_list_name: trimmedTargetListName } : {}),
        ...(trimmedListFilename ? { list_filename: trimmedListFilename } : {}),
      };
      const planRes = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(createdJobId)}/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(planBody),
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
      void loadHistory();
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
    setPurgeNotice(null);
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
      void loadHistory();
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

  const handleInspectHistoryJob = async (targetJobId: string) => {
    setBusy(true);
    setErrorMsg(null);
    setRollbackConflict(null);
    setRollbackResult(null);
    setPurgeNotice(null);
    try {
      const res = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(targetJobId)}/reconciliation`, {
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        reconciliation?: StudioReconciliationPayload;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.reconciliation) {
        setErrorMsg(json?.error?.message ?? `Failed to load reconciliation (${res.status}).`);
        return;
      }
      setJobId(targetJobId);
      setReconciliation(json.reconciliation);
      setViewMode('wizard');
      setStep(3);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load migration job.');
    } finally {
      setBusy(false);
    }
  };

  const handlePurgeStaged = async (targetJobId?: string) => {
    const id = targetJobId ?? jobId;
    if (!id) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/migrations/jobs/${encodeURIComponent(id)}/staged-payloads`, {
        method: 'DELETE',
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        purge?: { purged_chunks?: number; total_chunks?: number };
        purged_chunks?: number;
        total_chunks?: number;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Failed to purge staged payloads (${res.status}).`);
        return;
      }
      const purgedCount = json.purge?.purged_chunks ?? json.purged_chunks ?? 0;
      setPurgeNotice(
        `Staged CSV payloads purged for job ${id.slice(0, 8)} (${purgedCount} chunk(s) cleared; reconciliation audit retained).`,
      );
      void loadHistory();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to purge staged CSV payloads.');
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (opts: { force?: boolean; skipModified?: boolean } = {}) => {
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
          skip_modified: Boolean(opts.skipModified),
          force_skip_modified: Boolean(opts.skipModified),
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
          message: json.error.message ?? 'Records were modified or have dependent work created after import.',
          modifiedRecordIds: json.error.details?.modified_record_ids ?? [],
          conflicts: json.error.details?.conflicts ?? [],
        });
        setRollbackConfirmOpen(false);
        return;
      }

      if (!res.ok || !json?.ok || !json.rollback) {
        setErrorMsg(json?.error?.message ?? `Rollback failed (${res.status}).`);
        return;
      }
      setRollbackResult(json.rollback);
      setRollbackConfirmOpen(false);
      void loadHistory();
      onCompleted?.(
        `Migration ${jobId.slice(0, 8)} ${json.rollback.status} (reverted ${json.rollback.reverted_created} created, ${json.rollback.reverted_updated} updated; ${json.rollback.preserved_suppressions_count} suppressions preserved).`,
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
      <DialogContent style={{ maxWidth: '60rem', maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.75rem' }}>
          <div>
            <DialogTitle>Migration Studio Multi-Entity Importer</DialogTitle>
            <DialogDescription>
              Upload Companies, People, Deals, Activities, and Lists with SHA-256 chunk verification, dry-run conflict review, explicit row accounting, staged payload purge, and consent-preserving rollback.
            </DialogDescription>
          </div>
          <div style={{ display: 'flex', gap: '0.35rem', flexShrink: 0 }}>
            <Button
              variant={viewMode === 'wizard' ? 'ink' : 'secondary'}
              type="button"
              disabled={busy}
              onClick={() => setViewMode('wizard')}
            >
              Import Wizard
            </Button>
            <Button
              variant={viewMode === 'history' ? 'ink' : 'secondary'}
              type="button"
              disabled={busy}
              onClick={() => {
                setViewMode('history');
                void loadHistory();
              }}
            >
              <History size={14} aria-hidden /> History ({historyJobs.length})
            </Button>
          </div>
        </div>

        {viewMode === 'wizard' && (
          <Steps items={['1. Upload & Map', '2. Dry-Run & Conflicts', '3. Reconciliation & Rollback']} current={step} />
        )}

        <div className="crm-subtle-banner" role="note" aria-label="Consent and dry-run staging disclosure">
          <ShieldCheck size={16} aria-hidden />
          <span>
            <strong>Consent withdrawals are preserved.</strong> Dry runs leave CRM business records untouched while staging uploaded CSV chunks and plan metadata in PostgreSQL until purged with Purge Staged CSVs.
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

        {viewMode === 'history' && (
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {purgeNotice && (
              <div className="crm-subtle-banner" role="status">
                <ShieldCheck size={16} aria-hidden />
                <span>{purgeNotice}</span>
              </div>
            )}
            {historyLoading && <p role="status">Loading migration history…</p>}
            {!historyLoading && historyJobs.length === 0 && (
              <p>No migration jobs recorded for this workspace yet.</p>
            )}
            {historyJobs.length > 0 && (
              <div className="crm-table-wrap">
                <table className="crm-table" aria-label="Migration job history">
                  <thead>
                    <tr>
                      <th scope="col">Job</th>
                      <th scope="col">Source</th>
                      <th scope="col">Status</th>
                      <th scope="col">Created</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyJobs.map((job) => (
                      <tr key={job.id}>
                        <td><code>{job.id.slice(0, 8)}</code></td>
                        <td>{job.source}</td>
                        <td><strong>{job.status}</strong></td>
                        <td>{job.created_at}</td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleInspectHistoryJob(job.id)}
                            >
                              Inspect Reconciliation
                            </Button>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handlePurgeStaged(job.id)}
                            >
                              Purge Staged CSVs
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {viewMode === 'wizard' && step === 1 && (
          <div style={{ display: 'grid', gap: '0.9rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))', gap: '0.75rem' }}>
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
                <label htmlFor="studio-dedupe-strategy" className="crm-form-label">Dedupe strategy</label>
                <SelectField
                  id="studio-dedupe-strategy"
                  aria-label="Dedupe strategy"
                  value={dedupeStrategy}
                  options={DEDUPE_STRATEGY_OPTIONS}
                  onValueChange={(v) => setDedupeStrategy(v as MigrationV2DedupeStrategy)}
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
              <div className="crm-form-field">
                <label htmlFor="studio-timezone" className="crm-form-label">Timezone (IANA)</label>
                <input
                  id="studio-timezone"
                  type="text"
                  className="crm-input"
                  aria-label="Timezone (IANA)"
                  placeholder="e.g. America/New_York or UTC"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="studio-target-list-name" className="crm-form-label">Target list name</label>
                <input
                  id="studio-target-list-name"
                  type="text"
                  className="crm-input"
                  aria-label="Target list name"
                  placeholder="e.g. Enterprise Pipeline (Attio / standalone list)"
                  value={targetListName}
                  onChange={(e) => setTargetListName(e.target.value)}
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
                { id: 'lists', label: 'Curated Lists / Memberships CSV', value: listsCsv, setter: setListsCsv },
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
                        onChange={(e) =>
                          handleFilePick(
                            e.target.files?.[0],
                            slot.setter,
                            slot.id === 'lists' ? setListFilename : undefined,
                          )
                        }
                      />
                    </label>
                  </div>
                  <textarea
                    id={`studio-${slot.id}`}
                    rows={4}
                    className="crm-input"
                    placeholder={`Paste or upload ${slot.label}…`}
                    value={slot.value}
                    onChange={(e) => {
                      slot.setter(e.target.value);
                      if (slot.id === 'lists') {
                        setListFilename('');
                      }
                    }}
                  />
                </div>
              ))}
            </div>

            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {renderMappingEditor('Owner mapping (vendor owner to Archway actor ID)', 'e.g. hs_owner_1', 'e.g. alice_ae', ownerMapRows, setOwnerMapRows)}
              {renderMappingEditor('Pipeline mapping (vendor pipeline to Archway slug)', 'e.g. Legacy Enterprise', 'e.g. enterprise', pipelineMapRows, setPipelineMapRows)}
              {renderMappingEditor('Stage mapping (vendor stage to Archway stage slug)', 'e.g. Contract Sent', 'e.g. negotiation', stageMapRows, setStageMapRows)}
            </div>
          </div>
        )}

        {viewMode === 'wizard' && step === 2 && plan && (
          <div style={{ display: 'grid', gap: '0.9rem' }}>
            <MigrationDryRunSummary plan={plan} />

            {!plan.has_blocking_conflicts && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={planConfirmed}
                  onChange={(e) => setPlanConfirmed(e.target.checked)}
                />
                <span>I have reviewed the dry-run counts, conflicts, orphaned associations, and suppressions and am ready to commit.</span>
              </label>
            )}
          </div>
        )}

        {viewMode === 'wizard' && step === 3 && reconciliation && (
          <MigrationReconciliationPanel
            reconciliation={reconciliation}
            rollbackResult={rollbackResult}
            rollbackConflict={rollbackConflict}
            purgeNotice={purgeNotice}
            busy={busy}
            onOpenRollbackConfirm={() => setRollbackConfirmOpen(true)}
            onResolveRollbackConflict={(opts) => void handleRollback(opts)}
            onPurgeStaged={() => void handlePurgeStaged()}
          />
        )}

        <DialogFooter>
          {viewMode === 'history' && (
            <Button variant="ink" disabled={busy} onClick={onClose}>Close</Button>
          )}
          {viewMode === 'wizard' && step === 1 && (
            <>
              <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button variant="ink" disabled={busy || !hasAnyCsv} onClick={() => void handleStageAndPlan()}>
                {busy ? 'Uploading & Planning…' : 'Upload Chunks & Run Dry-Run Plan'}
              </Button>
            </>
          )}
          {viewMode === 'wizard' && step === 2 && (
            <>
              <Button variant="secondary" disabled={busy} onClick={() => setStep(1)}>Back to Upload & Map</Button>
              <Button variant="secondary" disabled={busy} onClick={() => void handlePurgeStaged()}>
                Purge Staged CSVs
              </Button>
              <Button
                variant="ink"
                disabled={busy || !planConfirmed || Boolean(plan?.has_blocking_conflicts)}
                onClick={() => void handleCommit()}
              >
                {busy ? 'Committing…' : 'Commit Migration'}
              </Button>
            </>
          )}
          {viewMode === 'wizard' && step === 3 && (
            <Button variant="ink" disabled={busy} onClick={onClose}>Done</Button>
          )}
        </DialogFooter>

        <Dialog open={rollbackConfirmOpen} onOpenChange={setRollbackConfirmOpen}>
          <DialogContent>
            <DialogTitle>Roll back this migration?</DialogTitle>
            <DialogDescription>
              Reverses unmodified created records and restores updated records to their pre-import snapshots in reverse dependency order. Post-migration dependent work and consent withdrawals are protected.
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
