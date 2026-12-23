'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Save, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

interface LookupOption {
  id: string;
  label: string;
  sublabel?: string;
}

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'];
const LIFECYCLE_OPTIONS = ['prospect', 'lead', 'opportunity', 'customer', 'partner', 'churned'];
const CONSENT_OPTIONS = ['unknown', 'granted', 'withdrawn'];
const DEAL_STATUS_OPTIONS = ['open', 'won', 'lost'];

function centsToInput(raw: unknown): string {
  if (raw === null || raw === undefined || raw === '') return '';
  const num = Number(raw);
  if (!Number.isFinite(num)) return '';
  return String(Math.round(num) / 100);
}

function parseCurrencyToCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

function toDateInput(raw: unknown): string {
  if (!raw) return '';
  const s = String(raw);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

export function EditRecordDialog({
  open,
  slug,
  objectMeta,
  record,
  onClose,
  onSaved,
}: {
  open: boolean;
  slug: string;
  objectMeta: Record<string, unknown>;
  record: Record<string, unknown>;
  onClose: () => void;
  onSaved: (updated: Record<string, unknown>) => void;
}) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [companies, setCompanies] = useState<LookupOption[]>([]);
  const [people, setPeople] = useState<LookupOption[]>([]);

  // Shared
  const [ownerId, setOwnerId] = useState('');

  // Person
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [consentState, setConsentState] = useState('unknown');
  const [personCompanyId, setPersonCompanyId] = useState('');

  // Company
  const [companyName, setCompanyName] = useState('');
  const [companyDomain, setCompanyDomain] = useState('');
  const [companyIndustry, setCompanyIndustry] = useState('');
  const [companyLifecycle, setCompanyLifecycle] = useState('prospect');
  const [companyArr, setCompanyArr] = useState('');
  const [companyCurrency, setCompanyCurrency] = useState('USD');

  // Deal
  const [dealTitle, setDealTitle] = useState('');
  const [dealAmount, setDealAmount] = useState('');
  const [dealCurrency, setDealCurrency] = useState('USD');
  const [dealCloseDate, setDealCloseDate] = useState('');
  const [dealStatus, setDealStatus] = useState('open');
  const [dealCompanyId, setDealCompanyId] = useState('');
  const [dealPersonId, setDealPersonId] = useState('');

  // Custom
  const [customDisplayName, setCustomDisplayName] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});

  const customFields = (objectMeta.fields as Array<{
    slug: string;
    label: string;
    field_type: string;
    options?: Array<{ value: string; label?: string } | string>;
  }> | undefined) ?? [];

  const singularLabel =
    slug === 'person'
      ? 'Contact'
      : slug === 'company'
        ? 'Company'
        : slug === 'deal'
          ? 'Deal'
          : String(objectMeta.singular_name ?? formatHumanLabel(slug));

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
    setOwnerId(record.owner_id ? String(record.owner_id) : '');

    setFirstName(record.first_name ? String(record.first_name) : '');
    setLastName(record.last_name ? String(record.last_name) : '');
    setEmail(record.primary_email_norm ? String(record.primary_email_norm) : '');
    setJobTitle(record.title ? String(record.title) : '');
    setConsentState(record.consent_state ? String(record.consent_state) : 'unknown');
    setPersonCompanyId(record.company_id ? String(record.company_id) : '');

    setCompanyName(record.name ? String(record.name) : '');
    setCompanyDomain(record.domain_norm ? String(record.domain_norm) : '');
    setCompanyIndustry(record.industry ? String(record.industry) : '');
    setCompanyLifecycle(record.lifecycle_stage ? String(record.lifecycle_stage) : 'prospect');
    setCompanyArr(centsToInput(record.arr_cents));
    setCompanyCurrency(record.currency ? String(record.currency) : 'USD');

    setDealTitle(record.title ? String(record.title) : '');
    setDealAmount(centsToInput(record.amount_cents));
    setDealCurrency(record.currency ? String(record.currency) : 'USD');
    setDealCloseDate(toDateInput(record.close_date));
    setDealStatus(record.status ? String(record.status) : 'open');
    setDealCompanyId(record.company_id ? String(record.company_id) : '');
    setDealPersonId(record.primary_person_id ? String(record.primary_person_id) : '');

    setCustomDisplayName(record.display_name ? String(record.display_name) : '');
    const rawCustom = (record.values_json as Record<string, unknown> | undefined) ?? {};
    const initialCustom: Record<string, string> = {};
    for (const f of customFields) {
      const val = rawCustom[f.slug];
      if (val === null || val === undefined) {
        initialCustom[f.slug] = '';
      } else if (f.field_type === 'money') {
        initialCustom[f.slug] = centsToInput(val);
      } else if (f.field_type === 'date') {
        initialCustom[f.slug] = toDateInput(val);
      } else {
        initialCustom[f.slug] = String(val);
      }
    }
    setCustomValues(initialCustom);
  }, [open, record, slug]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || (slug !== 'person' && slug !== 'deal')) return;
    let cancelled = false;
    Promise.all([
      fetch('/api/crm/objects/company/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: null, limit: 50 }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      slug === 'deal'
        ? fetch('/api/crm/objects/person/query', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ filter: null, limit: 50 }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null),
    ]).then(([compRes, peopleRes]) => {
      if (cancelled) return;
      if (compRes?.ok && Array.isArray(compRes.rows)) {
        setCompanies(
          (compRes.rows as Array<Record<string, unknown>>).map((c) => ({
            id: String(c.id),
            label: String(c.name ?? c.domain_norm ?? c.id),
            sublabel: c.domain_norm ? String(c.domain_norm) : undefined,
          })),
        );
      }
      if (peopleRes?.ok && Array.isArray(peopleRes.rows)) {
        setPeople(
          (peopleRes.rows as Array<Record<string, unknown>>).map((p) => {
            const full = `${String(p.first_name ?? '')} ${String(p.last_name ?? '')}`.trim();
            return {
              id: String(p.id),
              label: full || String(p.primary_email_norm ?? p.id),
              sublabel: p.primary_email_norm ? String(p.primary_email_norm) : undefined,
            };
          }),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, slug]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    let patch: Record<string, unknown> = {};

    if (slug === 'person') {
      if (!firstName.trim() && !lastName.trim() && !email.trim()) {
        setError('Provide at least a name or work email.');
        return;
      }
      patch = {
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        primary_email_norm: email.trim() || null,
        title: jobTitle.trim() || null,
        consent_state: consentState,
        company_id: personCompanyId || null,
        owner_id: ownerId.trim() || null,
      };
    } else if (slug === 'company') {
      if (!companyName.trim()) {
        setError('Company name is required.');
        return;
      }
      patch = {
        name: companyName.trim(),
        domain_norm: companyDomain.trim() || null,
        industry: companyIndustry.trim() || null,
        lifecycle_stage: companyLifecycle,
        arr_cents: parseCurrencyToCents(companyArr),
        currency: companyCurrency,
        owner_id: ownerId.trim() || null,
      };
    } else if (slug === 'deal') {
      if (!dealTitle.trim()) {
        setError('Deal title is required.');
        return;
      }
      patch = {
        title: dealTitle.trim(),
        amount_cents: parseCurrencyToCents(dealAmount) ?? 0,
        currency: dealCurrency,
        close_date: dealCloseDate || null,
        status: dealStatus,
        company_id: dealCompanyId || null,
        primary_person_id: dealPersonId || null,
        owner_id: ownerId.trim() || null,
      };
    } else {
      if (!customDisplayName.trim()) {
        setError('Display name is required.');
        return;
      }
      const nextVals: Record<string, unknown> = {};
      for (const f of customFields) {
        const rawVal = (customValues[f.slug] ?? '').trim();
        if (!rawVal) {
          nextVals[f.slug] = null;
        } else if (f.field_type === 'money') {
          nextVals[f.slug] = parseCurrencyToCents(rawVal);
        } else if (f.field_type === 'number') {
          const num = Number(rawVal);
          nextVals[f.slug] = Number.isFinite(num) ? num : null;
        } else if (f.field_type === 'boolean') {
          nextVals[f.slug] = rawVal === 'true';
        } else {
          nextVals[f.slug] = rawVal;
        }
      }
      patch = {
        display_name: customDisplayName.trim(),
        owner_id: ownerId.trim() || null,
        values_json: nextVals,
      };
    }

    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(String(record.id))}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        previewMode?: boolean;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.record) {
        setError(json.error?.message ?? `Failed to save changes (${res.status}).`);
        return;
      }
      onSaved(json.record);
      onClose();
      if (!json.previewMode) router.refresh();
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
      aria-label={`Edit ${singularLabel}`}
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
            <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>Edit {singularLabel}</h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Field changes append an immutable diff to the record audit history.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div style={{ padding: '1rem 1.375rem', display: 'grid', gap: '0.875rem' }}>
            {error && (
              <div className="crm-gate-callout" role="alert">
                {error}
              </div>
            )}

            {slug === 'person' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    First name
                    <input
                      autoFocus
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Last name
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Work email
                    <input
                      type="email"
                      className="crm-input crm-mono"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Job title
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={jobTitle}
                      onChange={(e) => setJobTitle(e.target.value)}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Company
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={personCompanyId}
                      onChange={(e) => setPersonCompanyId(e.target.value)}
                    >
                      <option value="">No company linked</option>
                      {companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                          {c.sublabel ? ` (${c.sublabel})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Email consent
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={consentState}
                      onChange={(e) => setConsentState(e.target.value)}
                    >
                      {CONSENT_OPTIONS.map((c) => (
                        <option key={c} value={c}>
                          {formatHumanLabel(c)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Owner
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            )}

            {slug === 'company' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Company name
                    <input
                      autoFocus
                      required
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Website domain
                    <input
                      className="crm-input crm-mono"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyDomain}
                      onChange={(e) => setCompanyDomain(e.target.value)}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Industry
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyIndustry}
                      onChange={(e) => setCompanyIndustry(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Lifecycle stage
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyLifecycle}
                      onChange={(e) => setCompanyLifecycle(e.target.value)}
                    >
                      {LIFECYCLE_OPTIONS.map((stage) => (
                        <option key={stage} value={stage}>
                          {formatHumanLabel(stage)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Owner
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Annual revenue / ARR
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyArr}
                      onChange={(e) => setCompanyArr(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Currency
                    <select
                      className="crm-select crm-mono"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={companyCurrency}
                      onChange={(e) => setCompanyCurrency(e.target.value)}
                    >
                      {CURRENCY_OPTIONS.map((ccy) => (
                        <option key={ccy} value={ccy}>
                          {ccy}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            )}

            {slug === 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                  Deal title
                  <input
                    autoFocus
                    required
                    className="crm-input"
                    style={{ width: '100%', marginTop: '0.25rem' }}
                    value={dealTitle}
                    onChange={(e) => setDealTitle(e.target.value)}
                  />
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Amount
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealAmount}
                      onChange={(e) => setDealAmount(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Currency
                    <select
                      className="crm-select crm-mono"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealCurrency}
                      onChange={(e) => setDealCurrency(e.target.value)}
                    >
                      {CURRENCY_OPTIONS.map((ccy) => (
                        <option key={ccy} value={ccy}>
                          {ccy}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Expected close date
                    <input
                      type="date"
                      className="crm-input crm-num"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealCloseDate}
                      onChange={(e) => setDealCloseDate(e.target.value)}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Status
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealStatus}
                      onChange={(e) => setDealStatus(e.target.value)}
                    >
                      {DEAL_STATUS_OPTIONS.map((st) => (
                        <option key={st} value={st}>
                          {formatHumanLabel(st)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Company
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealCompanyId}
                      onChange={(e) => setDealCompanyId(e.target.value)}
                    >
                      <option value="">No company linked</option>
                      {companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Primary contact
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealPersonId}
                      onChange={(e) => setDealPersonId(e.target.value)}
                    >
                      <option value="">No contact linked</option>
                      {people.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Owner
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Display name
                    <input
                      autoFocus
                      required
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={customDisplayName}
                      onChange={(e) => setCustomDisplayName(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Owner
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </label>
                </div>
                {customFields.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                    {customFields.map((field) => {
                      const val = customValues[field.slug] ?? '';
                      const setVal = (next: string) =>
                        setCustomValues((prev) => ({ ...prev, [field.slug]: next }));
                      return (
                        <label key={field.slug} style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                          {field.label}
                          {field.field_type === 'money' ? ' (USD)' : ''}
                          <input
                            type={field.field_type === 'date' ? 'date' : field.field_type === 'number' || field.field_type === 'money' ? 'number' : 'text'}
                            className={`crm-input ${field.field_type === 'money' || field.field_type === 'number' || field.field_type === 'date' ? 'crm-num' : ''}`}
                            style={{ width: '100%', marginTop: '0.25rem' }}
                            value={val}
                            onChange={(e) => setVal(e.target.value)}
                          />
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="crm-cmd-footer" style={{ padding: '0.875rem 1.375rem' }}>
            <span>Stage moves with approval gates stay governed on Pipeline.</span>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <button type="button" className="crm-btn" onClick={onClose} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" className="crm-btn crm-btn-primary" disabled={submitting}>
                <Save size={14} />
                {submitting ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
