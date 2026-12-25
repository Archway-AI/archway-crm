'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { Save, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

interface LookupOption {
  id: string;
  label: string;
  sublabel?: string;
}

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'];
const LIFECYCLE_OPTIONS = ['prospect', 'lead', 'opportunity', 'customer', 'partner', 'churned'];
const CONSENT_OPTIONS = ['unknown', 'granted', 'withdrawn'];
const DEAL_STATUS_OPTIONS = ['open', 'won', 'lost'];

const CURRENCY_SELECT_OPTIONS: readonly CrmSelectOption[] = CURRENCY_OPTIONS.map((ccy) => ({
  value: ccy,
  label: ccy,
}));

const LIFECYCLE_SELECT_OPTIONS: readonly CrmSelectOption[] = LIFECYCLE_OPTIONS.map((stage) => ({
  value: stage,
  label: formatHumanLabel(stage),
}));

const CONSENT_SELECT_OPTIONS: readonly CrmSelectOption[] = CONSENT_OPTIONS.map((c) => ({
  value: c,
  label: formatHumanLabel(c),
}));

const DEAL_STATUS_SELECT_OPTIONS: readonly CrmSelectOption[] = DEAL_STATUS_OPTIONS.map((st) => ({
  value: st,
  label: formatHumanLabel(st),
}));

const BOOLEAN_SELECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'Unset' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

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
  const fieldId = useId();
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

  const personCompanySelectOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No company linked' },
      ...companies.map((c) => ({
        value: c.id,
        label: c.sublabel ? `${c.label} (${c.sublabel})` : c.label,
      })),
    ],
    [companies],
  );

  const dealCompanySelectOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No company linked' },
      ...companies.map((c) => ({
        value: c.id,
        label: c.label,
      })),
    ],
    [companies],
  );

  const dealPersonSelectOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No contact linked' },
      ...people.map((p) => ({
        value: p.id,
        label: p.label,
      })),
    ],
    [people],
  );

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
      <div
        className="crm-modal crm-modal-lg"
        style={{ maxHeight: '86vh', display: 'flex', flexDirection: 'column', minWidth: 0 }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1.125rem 1.375rem',
            borderBottom: '1px solid var(--ds-line)',
            flexShrink: 0,
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>Edit {singularLabel}</h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Field changes append an immutable diff to the record audit history.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}
        >
          <div
            style={{
              padding: '1rem 1.375rem',
              display: 'grid',
              gap: '0.875rem',
              overflowY: 'auto',
              minWidth: 0,
            }}
          >
            {error && (
              <div className="crm-gate-callout" role="alert">
                {error}
              </div>
            )}

            {slug === 'person' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-first-name`} className="crm-form-label">First name</label>
                    <input
                      id={`${fieldId}-first-name`}
                      autoFocus
                      className="crm-input"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-last-name`} className="crm-form-label">Last name</label>
                    <input
                      id={`${fieldId}-last-name`}
                      className="crm-input"
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-work-email`} className="crm-form-label">Work email</label>
                    <input
                      id={`${fieldId}-work-email`}
                      type="email"
                      className="crm-input crm-mono"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-job-title`} className="crm-form-label">Job title</label>
                    <input
                      id={`${fieldId}-job-title`}
                      className="crm-input"
                      value={jobTitle}
                      onChange={(e) => setJobTitle(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-person-company`} className="crm-form-label">Company</label>
                    <CrmSelect
                      id={`${fieldId}-person-company`}
                      ariaLabel="Company"
                      value={personCompanyId}
                      options={personCompanySelectOptions}
                      onChange={setPersonCompanyId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-person-consent`} className="crm-form-label">Email consent</label>
                    <CrmSelect
                      id={`${fieldId}-person-consent`}
                      ariaLabel="Email consent"
                      value={consentState}
                      options={CONSENT_SELECT_OPTIONS}
                      onChange={setConsentState}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-person-owner`} className="crm-form-label">Owner</label>
                    <input
                      id={`${fieldId}-person-owner`}
                      className="crm-input"
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}

            {slug === 'company' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-name`} className="crm-form-label">Company name</label>
                    <input
                      id={`${fieldId}-company-name`}
                      autoFocus
                      required
                      className="crm-input"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-domain`} className="crm-form-label">Website domain</label>
                    <input
                      id={`${fieldId}-company-domain`}
                      className="crm-input crm-mono"
                      value={companyDomain}
                      onChange={(e) => setCompanyDomain(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-industry`} className="crm-form-label">Industry</label>
                    <input
                      id={`${fieldId}-company-industry`}
                      className="crm-input"
                      value={companyIndustry}
                      onChange={(e) => setCompanyIndustry(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-lifecycle`} className="crm-form-label">Lifecycle stage</label>
                    <CrmSelect
                      id={`${fieldId}-company-lifecycle`}
                      ariaLabel="Lifecycle stage"
                      value={companyLifecycle}
                      options={LIFECYCLE_SELECT_OPTIONS}
                      onChange={setCompanyLifecycle}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-owner`} className="crm-form-label">Owner</label>
                    <input
                      id={`${fieldId}-company-owner`}
                      className="crm-input"
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-arr`} className="crm-form-label">Annual revenue / ARR</label>
                    <input
                      id={`${fieldId}-company-arr`}
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      value={companyArr}
                      onChange={(e) => setCompanyArr(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-company-currency`}
                      ariaLabel="Currency"
                      value={companyCurrency}
                      options={CURRENCY_SELECT_OPTIONS}
                      onChange={setCompanyCurrency}
                      mono
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>
              </div>
            )}

            {slug === 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-deal-title`} className="crm-form-label">Deal title</label>
                  <input
                    id={`${fieldId}-deal-title`}
                    autoFocus
                    required
                    className="crm-input"
                    value={dealTitle}
                    onChange={(e) => setDealTitle(e.target.value)}
                  />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-amount`} className="crm-form-label">Amount</label>
                    <input
                      id={`${fieldId}-deal-amount`}
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      value={dealAmount}
                      onChange={(e) => setDealAmount(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-deal-currency`}
                      ariaLabel="Currency"
                      value={dealCurrency}
                      options={CURRENCY_SELECT_OPTIONS}
                      onChange={setDealCurrency}
                      mono
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-close-date`} className="crm-form-label">Expected close date</label>
                    <input
                      id={`${fieldId}-deal-close-date`}
                      type="date"
                      className="crm-input crm-num"
                      value={dealCloseDate}
                      onChange={(e) => setDealCloseDate(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-status`} className="crm-form-label">Status</label>
                    <CrmSelect
                      id={`${fieldId}-deal-status`}
                      ariaLabel="Status"
                      value={dealStatus}
                      options={DEAL_STATUS_SELECT_OPTIONS}
                      onChange={setDealStatus}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-company`} className="crm-form-label">Company</label>
                    <CrmSelect
                      id={`${fieldId}-deal-company`}
                      ariaLabel="Company"
                      value={dealCompanyId}
                      options={dealCompanySelectOptions}
                      onChange={setDealCompanyId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-person`} className="crm-form-label">Primary contact</label>
                    <CrmSelect
                      id={`${fieldId}-deal-person`}
                      ariaLabel="Primary contact"
                      value={dealPersonId}
                      options={dealPersonSelectOptions}
                      onChange={setDealPersonId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-owner`} className="crm-form-label">Owner</label>
                    <input
                      id={`${fieldId}-deal-owner`}
                      className="crm-input"
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-custom-name`} className="crm-form-label">Display name</label>
                    <input
                      id={`${fieldId}-custom-name`}
                      autoFocus
                      required
                      className="crm-input"
                      value={customDisplayName}
                      onChange={(e) => setCustomDisplayName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-custom-owner`} className="crm-form-label">Owner</label>
                    <input
                      id={`${fieldId}-custom-owner`}
                      className="crm-input"
                      value={ownerId}
                      onChange={(e) => setOwnerId(e.target.value)}
                    />
                  </div>
                </div>
                {customFields.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                    {customFields.map((field) => {
                      const val = customValues[field.slug] ?? '';
                      const setVal = (next: string) =>
                        setCustomValues((prev) => ({ ...prev, [field.slug]: next }));
                      const inputId = `${fieldId}-custom-${field.slug}`;
                      if (field.field_type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
                        const fieldSelectOptions: CrmSelectOption[] = [
                          { value: '', label: `Select ${field.label.toLowerCase()}` },
                          ...field.options.map((opt) => {
                            const optVal = typeof opt === 'string' ? opt : opt.value;
                            const optLabel =
                              typeof opt === 'string'
                                ? formatHumanLabel(opt)
                                : (opt.label ?? formatHumanLabel(opt.value));
                            return { value: optVal, label: optLabel };
                          }),
                        ];
                        return (
                          <div key={field.slug} className="crm-form-field">
                            <label htmlFor={inputId} className="crm-form-label">{field.label}</label>
                            <CrmSelect
                              id={inputId}
                              ariaLabel={field.label}
                              value={val}
                              options={fieldSelectOptions}
                              onChange={setVal}
                              style={{ width: '100%' }}
                            />
                          </div>
                        );
                      }
                      if (field.field_type === 'boolean') {
                        return (
                          <div key={field.slug} className="crm-form-field">
                            <label htmlFor={inputId} className="crm-form-label">{field.label}</label>
                            <CrmSelect
                              id={inputId}
                              ariaLabel={field.label}
                              value={val}
                              options={BOOLEAN_SELECT_OPTIONS}
                              onChange={setVal}
                              style={{ width: '100%' }}
                            />
                          </div>
                        );
                      }
                      return (
                        <div key={field.slug} className="crm-form-field">
                          <label htmlFor={inputId} className="crm-form-label">
                            {field.label}
                            {field.field_type === 'money' ? ' (USD)' : ''}
                          </label>
                          <input
                            id={inputId}
                            type={field.field_type === 'date' ? 'date' : field.field_type === 'number' || field.field_type === 'money' ? 'number' : 'text'}
                            className={`crm-input ${field.field_type === 'money' || field.field_type === 'number' || field.field_type === 'date' ? 'crm-num' : ''}`}
                            value={val}
                            onChange={(e) => setVal(e.target.value)}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div
            className="crm-cmd-footer"
            style={{ padding: '0.875rem 1.375rem', flexWrap: 'wrap', gap: '0.625rem', flexShrink: 0 }}
          >
            <span>Stage moves with approval gates stay governed on Pipeline.</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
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
