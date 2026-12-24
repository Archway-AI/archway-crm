'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { Link2, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

interface LookupRow {
  id: string;
  label: string;
  sublabel?: string;
  raw: Record<string, unknown>;
}

const COMMITTEE_ROLES = [
  'economic_buyer',
  'champion',
  'technical_evaluator',
  'procurement',
  'executive_sponsor',
  'blocker',
];

const CUSTOM_TARGET_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'company', label: 'Company' },
  { value: 'person', label: 'Contact' },
  { value: 'deal', label: 'Deal' },
];

const COMMITTEE_ROLE_OPTIONS: readonly CrmSelectOption[] = COMMITTEE_ROLES.map((r) => ({
  value: r,
  label: formatHumanLabel(r),
}));

type LinkMode =
  | 'deal_stakeholder'
  | 'person_company'
  | 'person_deal'
  | 'company_person'
  | 'company_deal'
  | 'custom_link';

function defaultModesFor(slug: string): Array<{ mode: LinkMode; label: string }> {
  if (slug === 'deal') return [{ mode: 'deal_stakeholder', label: 'Buying Committee Contact' }];
  if (slug === 'person') {
    return [
      { mode: 'person_deal', label: 'Link to Deal' },
      { mode: 'person_company', label: 'Set Company' },
    ];
  }
  if (slug === 'company') {
    return [
      { mode: 'company_person', label: 'Link Contact' },
      { mode: 'company_deal', label: 'Link Deal' },
    ];
  }
  return [{ mode: 'custom_link', label: 'Link Record' }];
}

export function LinkRecordDialog({
  open,
  slug,
  recordId,
  recordTitle,
  onClose,
  onLinked,
}: {
  open: boolean;
  slug: string;
  recordId: string;
  recordTitle: string;
  onClose: () => void;
  onLinked: (result: { kind: LinkMode; target: Record<string, unknown>; role?: string; linkId?: string }) => void;
}) {
  const router = useRouter();
  const fieldId = useId();
  const modes = defaultModesFor(slug);
  const [mode, setMode] = useState<LinkMode>(modes[0]!.mode);
  const [customTargetSlug, setCustomTargetSlug] = useState<'company' | 'person' | 'deal'>('company');
  const [targetId, setTargetId] = useState('');
  const [role, setRole] = useState('champion');
  const [options, setOptions] = useState<LookupRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(defaultModesFor(slug)[0]!.mode);
    setTargetId('');
    setRole('champion');
    setError(null);
  }, [open, slug]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const querySlug =
    mode === 'deal_stakeholder' || mode === 'company_person'
      ? 'person'
      : mode === 'person_company'
        ? 'company'
        : mode === 'person_deal' || mode === 'company_deal'
          ? 'deal'
          : customTargetSlug;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setTargetId('');
    fetch(`/api/crm/objects/${encodeURIComponent(querySlug)}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filter: null, limit: 50 }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (cancelled) return;
        const rows = (json?.rows as Array<Record<string, unknown>> | undefined) ?? [];
        const mapped: LookupRow[] = rows
          .filter((r) => String(r.id) !== recordId)
          .map((r) => {
            if (querySlug === 'person') {
              const name = `${String(r.first_name ?? '')} ${String(r.last_name ?? '')}`.trim();
              return {
                id: String(r.id),
                label: name || String(r.primary_email_norm ?? r.id),
                sublabel: r.primary_email_norm ? String(r.primary_email_norm) : undefined,
                raw: r,
              };
            }
            if (querySlug === 'company') {
              return {
                id: String(r.id),
                label: String(r.name ?? r.domain_norm ?? r.id),
                sublabel: r.domain_norm ? String(r.domain_norm) : undefined,
                raw: r,
              };
            }
            return {
              id: String(r.id),
              label: String(r.title ?? r.id),
              sublabel: r.stage_slug ? formatHumanLabel(String(r.stage_slug)) : undefined,
              raw: r,
            };
          });
        setOptions(mapped);
        if (mapped.length > 0) setTargetId(mapped[0]!.id);
      })
      .catch(() => {
        if (!cancelled) setOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, querySlug, recordId]);

  const targetSelectOptions = useMemo<CrmSelectOption[]>(() => {
    if (loading) return [{ value: '', label: 'Loading records...' }];
    if (options.length === 0) return [{ value: '', label: `No available ${querySlug} records found` }];
    return options.map((opt) => ({
      value: opt.id,
      label: opt.sublabel ? `${opt.label} (${opt.sublabel})` : opt.label,
    }));
  }, [loading, options, querySlug]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetId) {
      setError(`Choose a ${querySlug} to link.`);
      return;
    }
    const chosen = options.find((o) => o.id === targetId);
    if (!chosen) return;

    setSubmitting(true);
    setError(null);
    let isPreview = false;
    try {
      if (mode === 'deal_stakeholder' || mode === 'person_deal') {
        const isDealSource = mode === 'deal_stakeholder';
        const res = await fetch('/api/crm/records/links', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            relation_slug: 'deal_stakeholder',
            source_object_slug: 'deal',
            source_record_id: isDealSource ? recordId : targetId,
            target_object_slug: 'person',
            target_record_id: isDealSource ? targetId : recordId,
            role,
          }),
        });
        const json = (await res.json()) as { ok?: boolean; previewMode?: boolean; link?: { id?: string }; error?: { message?: string } };
        if (!res.ok || !json.ok) {
          setError(json.error?.message ?? `Link failed (${res.status}).`);
          return;
        }
        isPreview = Boolean(json.previewMode);
        onLinked({ kind: mode, target: chosen.raw, role, linkId: json.link?.id ? String(json.link.id) : undefined });
      } else if (mode === 'person_company') {
        const res = await fetch(`/api/crm/objects/person/records/${encodeURIComponent(recordId)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ company_id: targetId }),
        });
        const json = (await res.json()) as { ok?: boolean; previewMode?: boolean; error?: { message?: string } };
        if (!res.ok || !json.ok) {
          setError(json.error?.message ?? `Could not set company (${res.status}).`);
          return;
        }
        isPreview = Boolean(json.previewMode);
        onLinked({ kind: mode, target: chosen.raw });
      } else if (mode === 'company_person' || mode === 'company_deal') {
        const targetObjSlug = mode === 'company_person' ? 'person' : 'deal';
        const res = await fetch(
          `/api/crm/objects/${targetObjSlug}/records/${encodeURIComponent(targetId)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ company_id: recordId }),
          },
        );
        const json = (await res.json()) as { ok?: boolean; previewMode?: boolean; error?: { message?: string } };
        if (!res.ok || !json.ok) {
          setError(json.error?.message ?? `Could not link ${targetObjSlug} (${res.status}).`);
          return;
        }
        isPreview = Boolean(json.previewMode);
        onLinked({ kind: mode, target: chosen.raw });
      } else {
        const res = await fetch('/api/crm/records/links', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            relation_slug: 'related_record',
            source_object_slug: slug,
            source_record_id: recordId,
            target_object_slug: customTargetSlug,
            target_record_id: targetId,
          }),
        });
        const json = (await res.json()) as { ok?: boolean; previewMode?: boolean; link?: { id?: string }; error?: { message?: string } };
        if (!res.ok || !json.ok) {
          setError(json.error?.message ?? `Link failed (${res.status}).`);
          return;
        }
        isPreview = Boolean(json.previewMode);
        onLinked({ kind: mode, target: chosen.raw, linkId: json.link?.id ? String(json.link.id) : undefined });
      }

      onClose();
      if (!isPreview) router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Link record"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1.125rem 1.375rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>Link Record</h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Associate another CRM record with <strong>{recordTitle}</strong>.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div style={{ padding: '1rem 1.375rem', display: 'grid', gap: '0.875rem' }}>
            {modes.length > 1 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                {modes.map((m) => (
                  <button
                    key={m.mode}
                    type="button"
                    className={`crm-btn crm-btn-sm ${mode === m.mode ? 'crm-btn-primary' : ''}`}
                    onClick={() => {
                      setMode(m.mode);
                      setError(null);
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}

            {mode === 'custom_link' && (
              <div className="crm-form-field">
                <label htmlFor={`${fieldId}-target-object`} className="crm-form-label">Target object</label>
                <CrmSelect
                  id={`${fieldId}-target-object`}
                  ariaLabel="Target object"
                  value={customTargetSlug}
                  options={CUSTOM_TARGET_OPTIONS}
                  onChange={(val) => setCustomTargetSlug(val as 'company' | 'person' | 'deal')}
                  style={{ width: '100%' }}
                />
              </div>
            )}

            {error && (
              <div className="crm-gate-callout" role="alert">
                {error}
              </div>
            )}

            <div className="crm-form-field">
              <label htmlFor={`${fieldId}-target-record`} className="crm-form-label">
                Select {formatHumanLabel(querySlug)}
              </label>
              <CrmSelect
                id={`${fieldId}-target-record`}
                ariaLabel={`Select ${formatHumanLabel(querySlug)}`}
                disabled={loading || options.length === 0}
                value={targetId}
                options={targetSelectOptions}
                onChange={setTargetId}
                style={{ width: '100%' }}
              />
            </div>

            {(mode === 'deal_stakeholder' || mode === 'person_deal') && (
              <div className="crm-form-field">
                <label htmlFor={`${fieldId}-committee-role`} className="crm-form-label">
                  Buying Committee role
                </label>
                <CrmSelect
                  id={`${fieldId}-committee-role`}
                  ariaLabel="Buying Committee role"
                  value={role}
                  options={COMMITTEE_ROLE_OPTIONS}
                  onChange={setRole}
                  style={{ width: '100%' }}
                />
              </div>
            )}
          </div>

          <div
            className="crm-cmd-footer"
            style={{ padding: '0.875rem 1.375rem', flexWrap: 'wrap', gap: '0.625rem' }}
          >
            <span>Tenant-scoped under Postgres 18 FORCE RLS.</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <button type="button" className="crm-btn" onClick={onClose} disabled={submitting}>
                Cancel
              </button>
              <button
                type="submit"
                className="crm-btn crm-btn-primary"
                disabled={submitting || loading || !targetId}
              >
                <Link2 size={14} />
                {submitting ? 'Linking...' : 'Link record'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
