'use client';

import { useMemo, useRef, useState } from 'react';
import { FileSpreadsheet, Upload, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

interface PreviewRow {
  rowIndex: number;
  key: string | null;
  disposition: 'create' | 'update_exact' | 'possible_duplicate' | 'invalid';
  matchedLabel?: string;
  dedupeScoreBps?: number;
  reason?: string;
}

interface PreviewResponse {
  ok: boolean;
  dryRun: boolean;
  totalRows: number;
  creates: number;
  exactUpdates: number;
  possibleDuplicates: number;
  invalid: number;
  preview: PreviewRow[];
  job?: { id: string; status: string; processed_rows: number; failed_rows: number };
}

const SAMPLE_CSV_BY_OBJECT: Record<string, { uniqueField: string; csv: string }> = {
  company: {
    uniqueField: 'domain_norm',
    csv: [
      'Company Name,Domain,Industry,Annual Revenue',
      'Northstar Roasters,northstarroasters.com,Specialty Beverage,450000',
      'Blue Ridge Goods,blueridgegoods.co,Wholesale Retail,820000',
    ].join('\n'),
  },
  person: {
    uniqueField: 'primary_email_norm',
    csv: [
      'First Name,Last Name,Email,Title',
      'Jordan,Kim,jordan@blueridgegoods.co,Head of Merchandising',
      'Maya,Chen,maya@northstarroasters.com,VP of Wholesale Buying',
    ].join('\n'),
  },
};

export function CsvImportDialog({
  objectSlug,
  open,
  onClose,
  onImported,
}: {
  objectSlug: string;
  open: boolean;
  onClose: () => void;
  onImported?: () => void;
}) {
  const defaults = SAMPLE_CSV_BY_OBJECT[objectSlug] ?? SAMPLE_CSV_BY_OBJECT.company!;
  const fileRef = useRef<HTMLInputElement>(null);
  const [uniqueField, setUniqueField] = useState(defaults.uniqueField);
  const [csvText, setCsvText] = useState(defaults.csv);
  const [fileName, setFileName] = useState<string>('sample-import.csv');
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  const detectedHeaders = useMemo(() => {
    const firstLine = csvText.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
    return firstLine
      .split(',')
      .map((h) => h.trim().replace(/^"|"$/g, ''))
      .filter(Boolean);
  }, [csvText]);

  if (!open) return null;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const text = await file.text();
    setCsvText(text);
    setPreview(null);
    setError(null);
    setDoneMessage(null);
  };

  const runCsv = async (dryRun: boolean) => {
    setLoading(true);
    setError(null);
    setDoneMessage(null);
    try {
      const res = await fetch('/api/crm/bulk/csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: objectSlug,
          unique_field: uniqueField,
          csv_text: csvText,
          dry_run: dryRun,
        }),
      });
      const json = (await res.json()) as PreviewResponse & { error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setError(json.error?.message ?? `Import request failed (${res.status})`);
      } else if (dryRun) {
        setPreview(json);
      } else {
        setDoneMessage(
          `Imported ${json.job?.processed_rows ?? json.totalRows} row(s) (${json.job?.failed_rows ?? 0} failed).`,
        );
        onImported?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="CSV Bulk Import"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal crm-modal-lg">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '1.125rem 1.375rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>
              CSV Bulk Import · {formatHumanLabel(objectSlug)}
            </h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Rows are normalized and fuzzy-scored by <span className="crm-mono">crm-kernel</span> before any write.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div style={{ padding: '1rem 1.375rem', display: 'grid', gap: '0.875rem' }}>
          {/* File upload & column mapping summary */}
          <div className="crm-subtle-banner">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <FileSpreadsheet size={15} style={{ color: 'var(--ds-foreground)' }} />
              <strong style={{ color: 'var(--ds-foreground)' }}>{fileName}</strong>
              <span className="crm-dim crm-mono">Upsert key: {uniqueField}</span>
            </span>
            <div>
              <input
                ref={fileRef}
                type="file"
                accept=".csv,text/csv"
                style={{ display: 'none' }}
                onChange={handleFileChange}
              />
              <button type="button" className="crm-btn crm-btn-sm" onClick={() => fileRef.current?.click()}>
                Upload .csv file
              </button>
            </div>
          </div>

          {detectedHeaders.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              {detectedHeaders.map((col) => (
                <span key={col} className="crm-pill crm-mono" style={{ borderRadius: '6px' }}>
                  {col}
                </span>
              ))}
            </div>
          )}

          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
              Upsert unique field
              <input
                className="crm-input crm-mono"
                style={{ width: '100%', marginTop: '0.25rem' }}
                value={uniqueField}
                onChange={(e) => setUniqueField(e.target.value)}
              />
            </label>
            <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
              CSV payload
              <textarea
                className="crm-textarea crm-mono"
                style={{ width: '100%', marginTop: '0.25rem', minHeight: '6.5rem', fontSize: '0.8125rem' }}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
              />
            </label>
          </div>

          {error && <div className="crm-gate-callout">{error}</div>}
          {doneMessage && (
            <div
              className="crm-subtle-banner"
              style={{
                borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
                backgroundColor: 'var(--ds-success-soft)',
                color: 'var(--ds-success)',
              }}
            >
              {doneMessage}
            </div>
          )}

          {preview && (
            <div style={{ display: 'grid', gap: '0.625rem' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                <span className="crm-pill crm-pill-ok crm-mono">Create: {preview.creates}</span>
                <span className="crm-pill crm-pill-agent crm-mono">Exact update: {preview.exactUpdates}</span>
                <span className="crm-pill crm-pill-warn crm-mono">Possible duplicate: {preview.possibleDuplicates}</span>
                {preview.invalid > 0 && <span className="crm-pill crm-pill-danger crm-mono">Invalid: {preview.invalid}</span>}
              </div>
              <div className="crm-table-wrap" style={{ maxHeight: '14rem', overflowY: 'auto', boxShadow: 'none' }}>
                <table className="crm-table">
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>Normalized key</th>
                      <th>Disposition</th>
                      <th>crm-kernel score &amp; reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.preview.map((r) => (
                      <tr key={r.rowIndex}>
                        <td className="crm-mono crm-dim">{r.rowIndex + 1}</td>
                        <td className="crm-mono">{r.key ?? '—'}</td>
                        <td>
                          <span
                            className={`crm-pill crm-mono ${
                              r.disposition === 'create'
                                ? 'crm-pill-ok'
                                : r.disposition === 'update_exact'
                                  ? 'crm-pill-agent'
                                  : r.disposition === 'possible_duplicate'
                                    ? 'crm-pill-warn'
                                    : 'crm-pill-danger'
                            }`}
                          >
                            {r.disposition}
                          </span>
                        </td>
                        <td className="crm-muted">
                          {r.matchedLabel
                            ? `${r.matchedLabel} (${Math.round((r.dedupeScoreBps ?? 0) / 100)}%)`
                            : r.reason ?? 'New record'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="crm-cmd-footer" style={{ padding: '0.875rem 1.375rem' }}>
          <span>Possible duplicates and invalid rows are never overwritten automatically.</span>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="button" className="crm-btn" disabled={loading} onClick={() => runCsv(true)}>
              Preview dedupe
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-primary"
              disabled={loading}
              onClick={() => runCsv(false)}
            >
              <Upload size={14} />
              Run import
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
