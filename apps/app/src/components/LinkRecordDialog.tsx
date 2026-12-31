'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { Search } from 'lucide-react';
import { Initials } from './Initials';
import { RecordPanel } from './RecordPanel';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

interface LookupRow {
  id: string;
  label: string;
  sublabel?: string;
  lifecycle?: string;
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
      { mode: 'person_company', label: 'Company' },
      { mode: 'person_deal', label: 'Deal' },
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
  currentCompany,
  onCompanyUnlinked,
  onClose,
  onLinked,
}: {
  open: boolean;
  slug: string;
  recordId: string;
  recordTitle: string;
  currentCompany?: Record<string, unknown> | null;
  onCompanyUnlinked?: () => void;
  onClose: () => void;
  onLinked: (result: { kind: LinkMode; target: Record<string, unknown>; role?: string; linkId?: string }) => void;
}) {
  const router = useRouter();
  const fieldId = useId();
  const modes = defaultModesFor(slug);
  const [mode, setMode] = useState<LinkMode>(modes[0]!.mode);
  const [customTargetSlug, setCustomTargetSlug] = useState<'company' | 'person' | 'deal'>('company');
  const [search, setSearch] = useState('');
  const [targetId, setTargetId] = useState('');
  const [role, setRole] = useState('champion');
  const [options, setOptions] = useState<LookupRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reviewUnlink, setReviewUnlink] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(defaultModesFor(slug)[0]!.mode);
    setTargetId('');
    setRole('champion');
    setError(null);
  }, [open, slug]);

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
                label: name || String(r.primary_email_norm ?? 'Name unavailable'),
                sublabel: r.primary_email_norm ? String(r.primary_email_norm) : undefined,
                raw: r,
              };
            }
            if (querySlug === 'company') {
              return {
                id: String(r.id),
                label: String(r.name ?? r.domain_norm ?? 'Company name unavailable'),
                lifecycle: formatHumanLabel(String(r.lifecycle_stage ?? ''), '—'),
                sublabel: r.domain_norm ? String(r.domain_norm) : undefined,
                raw: r,
              };
            }
            return {
              id: String(r.id),
              label: String(r.title ?? 'Deal name unavailable'),
              sublabel: r.stage_slug ? formatHumanLabel(String(r.stage_slug)) : undefined,
              raw: r,
            };
          });
        setOptions(mapped);
        if (!json?.ok) setError('Could not load available records. Close and reopen this panel to try again.');
      })
      .catch(() => {
        if (!cancelled) {
          setOptions([]);
          setError('Could not load available records. Close and reopen this panel to try again.');
        }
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
        const json = (await res.json()) as {ok?: boolean; previewMode?: boolean; record?: {id?: string; company_id?: string}; error?: {message?: string}};
        if (!res.ok || !json.ok || json.record?.id !== recordId || json.record.company_id !== targetId) {
          setError(json.error?.message ?? 'Company change unconfirmed. Check the record before trying again.');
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

  const companyLabel = String(currentCompany?.name ?? 'Current company');
  const unlinkCompany = async () => {
    if (submitting || !currentCompany) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/crm/objects/person/records/${encodeURIComponent(recordId)}`, {
        method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({company_id:null}),
      });
      const json = await res.json();
      if (!res.ok || json.ok !== true || json.record?.id !== recordId || json.record.company_id !== null) {
        setError(json.error?.message ?? 'Could not confirm the company was unlinked.');
        return;
      }
      onCompanyUnlinked?.();
      onClose();
      if (!json.previewMode) router.refresh();
    } catch {
      setError('Could not confirm the company was unlinked. Check the person record before trying again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <RecordPanel title={`Link ${recordTitle}`} submit={mode === 'person_company' ? 'Link company' : 'Link record'}
      busy={submitting} blocked={loading || !targetId || (mode === 'person_company' && targetId === currentCompany?.id)}
      onSubmit={handleSubmit} onClose={onClose}>
            {modes.length > 1 && <label className="crm-form-field"><span className="crm-form-label">Record type</span>
              <CrmSelect ariaLabel="Record type" value={mode} disabled={submitting}
                options={modes.map(item => ({value:item.mode, label:item.label}))}
                onChange={value => {setMode(value as LinkMode); setError(null); setSearch(''); setTargetId('');}}/>
            </label>}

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
                {mode === 'person_company' ? 'Search' : 'Select ' + formatHumanLabel(querySlug)}
              </label>
              {mode === 'person_company' ? <>
                <div className="relative">
                  <Search size={14} aria-hidden="true" className="absolute top-1/2 left-2 -translate-y-1/2" />
                  <input id={`${fieldId}-target-record`} type="search" className="crm-input" style={{paddingLeft:'2rem'}} placeholder="Search companies"
                    value={search} disabled={submitting} onChange={e => {setSearch(e.target.value); setTargetId('');}}/>
                </div>
                <div className="crm-framed crm-link-results"><table className="crm-table"><thead><tr><th>Company</th><th style={{width:'38%'}}>Type</th></tr></thead>
                  <tbody>{options.filter(item => [item.label, item.sublabel].join(' ').toLowerCase().includes(search.trim().toLowerCase())).map(item =>
                    <tr key={item.id}>
                      <td><button type="button" className="crm-panel-buttons" aria-pressed={targetId === item.id}
                        disabled={submitting} onClick={() => setTargetId(item.id)}>
                        <Initials name={item.label}/>{item.label}{item.id === targetId && ' ✓'}
                      </button></td>
                      <td>{item.lifecycle || '—'}</td>
                    </tr>)}</tbody>
                </table></div>
              </> : (
              <CrmSelect
                id={`${fieldId}-target-record`}
                ariaLabel={`Select ${formatHumanLabel(querySlug)}`}
                disabled={submitting || loading || options.length === 0}
                value={targetId}
                options={targetSelectOptions}
                placeholder={`Choose a ${formatHumanLabel(querySlug).toLowerCase()}`}
                onChange={setTargetId}
                style={{ width: '100%' }}
              />
              )}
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
      {mode === 'person_company' && currentCompany && <>
        <dl className="crm-plain-facts crm-link-facts">
          <dt>Current company</dt><dd>{companyLabel}</dd>
          <dt>Relationship</dt><dd>Primary company</dd>
        </dl>
        <p className="crm-help">Choosing a different company replaces the primary company. Unlink removes the relationship and keeps both records.</p>
        <Button variant="secondary" disabled={submitting} onClick={() => setReviewUnlink(true)}>Unlink current company</Button>
      </>}
      <Dialog open={reviewUnlink} onOpenChange={setReviewUnlink}>
        <DialogContent>
          <DialogTitle>Unlink {companyLabel}?</DialogTitle>
          <DialogDescription>{recordTitle} and {companyLabel} will keep their own history.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setReviewUnlink(false)}>Cancel</Button>
            <Button variant="ink" disabled={submitting} onClick={() => {setReviewUnlink(false); void unlinkCompany();}}>Unlink company</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </RecordPanel>
  );
}
