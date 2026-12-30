'use client';

import { Disclosure } from '@archwayai/ui/ui';
import { Notice } from './Notice';
import { WorkDateInput } from './WorkDateInput';
import { RecordPanel } from './RecordPanel';
import { parseMoneyToCents } from '@/lib/directory-inline-csv';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { ownerChoices, ownerPatch, type OwnerEdit } from '@/lib/owner-display';
import { formatCurrencyCents, formatWorkDate, formatHumanLabel, recordOwnerLabel } from '@/lib/format';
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
  label: c === 'withdrawn' ? 'Opted out' : formatHumanLabel(c),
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
  ownerOptions = [],
}: {
  open: boolean;
  slug: string;
  objectMeta: Record<string, unknown>;
  record: Record<string, unknown>;
  onClose: () => void;
  ownerOptions?: CrmSelectOption[];
  onSaved: (updated: Record<string, unknown>) => void;
}) {
  const router = useRouter();
  const fieldId = useId();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [companies, setCompanies] = useState<LookupOption[]>([]);
  const [people, setPeople] = useState<LookupOption[]>([]);

  // Shared
  const [conflict, setConflict] = useState(false);
  const [currentDeal, setCurrentDeal] = useState<Record<string, unknown> | null>(null);
  const [ownerEdit, setOwnerEdit] = useState<OwnerEdit>({ mode: 'keep' });
  const [manualOwner, setManualOwner] = useState(false);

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
  const [editingAmount, setEditingAmount] = useState(false);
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
    setConflict(false);
    setCurrentDeal(null);
    setManualOwner(false);
    setOwnerEdit({ mode: 'keep' });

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

  const recordUrl = `/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(String(record.id))}`;
  const reloadDeal = async () => {
    setSubmitting(true);
    try {
      const response = await fetch(recordUrl, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !result.ok || result.record?.id !== record.id) {
        throw new Error('Could not verify the current deal.');
      }
      setCurrentDeal(result.record);
      setError(null);
    } catch {
      setError('Could not reload this deal. Your edits are still here.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (conflict || submitting) return;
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
        company_id: personCompanyId || null,
      };
      if (consentState !== (record.consent_state ?? 'unknown')) patch.consent_state = consentState;
    } else if (slug === 'company') {
      if (!companyName.trim()) {
        setError('Company name is required.');
        return;
      }
      const revenue = companyArr.trim() ? parseMoneyToCents(companyArr) : null;
      if (revenue && !revenue.ok) {
        setError(revenue.error);
        return;
      }
      patch = {
        name: companyName.trim(),
        domain_norm: companyDomain.trim() || null,
        industry: companyIndustry.trim() || null,
        lifecycle_stage: companyLifecycle,
        arr_cents: revenue?.cents ?? null,
        currency: companyCurrency,
      };
    } else if (slug === 'deal') {
      if (!dealTitle.trim()) {
        setError('Deal name is required.');
        return;
      }
      const amount = parseMoneyToCents(dealAmount.trim() || '0');
      if (!amount.ok) {
        setError(amount.error);
        return;
      }
      patch = {
        title: dealTitle.trim(),
        amount_cents: amount.cents,
        currency: dealCurrency,
        close_date: dealCloseDate || null,
        status: dealStatus,
        company_id: dealCompanyId || null,
        primary_person_id: dealPersonId || null,
      };
    } else {
      if (!customDisplayName.trim()) {
        setError('Name is required.');
        return;
      }
      const nextVals: Record<string, unknown> = {};
      for (const f of customFields) {
        const rawVal = (customValues[f.slug] ?? '').trim();
        if (!rawVal) {
          nextVals[f.slug] = null;
        } else if (f.field_type === 'money') {
          const money = parseMoneyToCents(rawVal);
          if (!money.ok) {
            setError(money.error);
            return;
          }
          nextVals[f.slug] = money.cents;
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
        values_json: nextVals,
      };
    }

    try {
      Object.assign(patch, ownerPatch(ownerEdit));
      setSubmitting(true);
      const res = await fetch(
        recordUrl,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      if (slug === 'deal' && (res.status === 409 || res.status === 412)) setConflict(true);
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
      if (json.record.id !== record.id) {
        setError('Save unconfirmed. The response did not identify this record.');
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

  const displayName = slug === 'person' ? [record.first_name, record.last_name].filter(Boolean).join(' ')
    : record.name || record.title || record.display_name;
  const selectedOwner = ownerEdit.mode !== 'replace' ? ownerEdit.mode
    : manualOwner ? 'replace' : 'owner:' + ownerEdit.id;
  const ownerField = <>
    <label htmlFor={fieldId + '-owner'} className="crm-form-label">Owner</label>
    <CrmSelect
      id={fieldId + '-owner'}
      ariaLabel="Owner"
      value={selectedOwner}
      options={[
        ...ownerChoices(record),
        ...ownerOptions.filter(option => option.value && option.value !== record.owner_id)
          .map(option => ({ ...option, value: 'owner:' + option.value })),
      ]}
      onChange={value => {
        setManualOwner(value === 'replace');
        if (value === 'keep' || value === 'clear') setOwnerEdit({ mode: value });
        else if (value === 'replace') setOwnerEdit({ mode: 'replace', id: '' });
        else if (value.startsWith('owner:')) setOwnerEdit({ mode: 'replace', id: value.slice(6) });
      }}
    />
    {manualOwner && ownerEdit.mode === 'replace' && <>
      <label htmlFor={fieldId + '-new-owner'} className="crm-form-label">New owner ID</label>
      <input id={fieldId + '-new-owner'} className="crm-input" value={ownerEdit.id} required autoComplete="off"
        onChange={e => setOwnerEdit({ mode: 'replace', id: e.target.value })}/>
    </>}
  </>;

  return (
    <RecordPanel editing={!conflict} title={`Edit ${displayName || singularLabel.toLowerCase()}`} submit="Save" busy={submitting} blocked={conflict}
      subtitle={slug === 'company' ? 'Each change is kept in the history of this company.' : undefined}
      submitVariant={conflict ? 'secondary' : 'ink'}
      footerControl={conflict && <button className="crm-btn crm-btn-primary crm-reload-deal" type="button" disabled={submitting} onClick={reloadDeal}>Reload deal</button>} onClose={onClose} onSubmit={handleSubmit}>
          <div
            style={{

              display: 'grid',
              gap: '0.875rem',

              minWidth: 0,
            }}
          >
            {conflict && <div className="crm-runs" role="status">
              <Notice title="The deal changed."/>
              <p className="crm-help">Your edits are still here. {currentDeal
                ? 'Compare them with the current values. Reopen the deal to edit the latest version.'
                : 'Reload the deal before saving again.'}</p>

              {currentDeal && <>
                <strong>Current values</strong>
                <dl className="crm-plain-facts">
                  <dt>Deal name</dt><dd>{String(currentDeal.title ?? 'Not known')}</dd>
                  <dt>Amount</dt><dd>{currentDeal.amount_cents == null ? 'Not known' : formatCurrencyCents(Number(currentDeal.amount_cents), String(currentDeal.currency ?? ''))}</dd>
                  <dt>Expected close</dt><dd>{currentDeal.close_date ? formatWorkDate(currentDeal.close_date) : 'Not known'}</dd>
                  <dt>Owner</dt><dd>{recordOwnerLabel(currentDeal.owner_id, currentDeal.owner_name)}</dd>
                  <dt>Outcome</dt><dd>{formatHumanLabel(String(currentDeal.status ?? ''),'Not known')}</dd>
                </dl>
              </>}
            </div>}
            {error && error !== (conflict ? 'The deal changed.' : '') && (
              <div className="crm-gate-callout" role="alert">
                {error}
              </div>
            )}

            {slug === 'person' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: '0.75rem' }}>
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
                <div className="crm-runs">
                  <div className="crm-form-field" style={{gridColumn:"1 / -1"}}>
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
                </div>
                <div className="crm-runs">
                  <div className="crm-form-field">
                    {ownerField}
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
                    <small>Opting out stops sequence and marketing email to this person. Consent alone does not override other sending restrictions.</small>
                  </div>
                </div>
              </div>
            )}

            {slug === 'company' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field" style={{gridColumn:"1 / -1"}}>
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
                    <label htmlFor={`${fieldId}-company-domain`} className="crm-form-label">Website</label>
                    <input
                      id={`${fieldId}-company-domain`}
                      className="crm-input crm-mono"
                      value={companyDomain}
                      onChange={(e) => setCompanyDomain(e.target.value)}
                    />
                  </div>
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
                    <label htmlFor={`${fieldId}-company-lifecycle`} className="crm-form-label">Lifecycle</label>
                    <CrmSelect
                      id={`${fieldId}-company-lifecycle`}
                      ariaLabel="Lifecycle"
                      value={companyLifecycle}
                      options={LIFECYCLE_SELECT_OPTIONS}
                      onChange={setCompanyLifecycle}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    {ownerField}
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-arr`} className="crm-form-label">Yearly revenue</label>
                    <input
                      id={`${fieldId}-company-arr`}
                      type="number"
                      min="0"
                      step="0.01"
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
                  <label htmlFor={`${fieldId}-deal-title`} className="crm-form-label">Deal name</label>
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
                      type={editingAmount ? 'number' : 'text'}
                      min="0"
                      step="0.01"
                      className="crm-input crm-num crm-deal-amount"
                      onFocus={() => setEditingAmount(true)} onBlur={() => setEditingAmount(false)}
                      value={editingAmount || !dealAmount ? dealAmount : formatCurrencyCents(Math.round(Number(dealAmount)*100), dealCurrency)}
                      onChange={(e) => setDealAmount(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-deal-currency`}
                      ariaLabel="Currency"
                      value={dealCurrency}
                      options={CURRENCY_OPTIONS.map(value => ({value, label:value === 'USD' ? 'US dollar' : new Intl.DisplayNames('en', {type:'currency'}).of(value) ?? value}))}
                      onChange={setDealCurrency}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field" style={{gridColumn:"1 / -1"}}>
                    <label htmlFor={`${fieldId}-deal-close-date`} className="crm-form-label">Expected close</label>
                    <WorkDateInput
                      id={`${fieldId}-deal-close-date`}
                      className="crm-input crm-num"
                      value={dealCloseDate}
                      onChange={(e) => setDealCloseDate(e.target.value)}
                    />
                  </div>
                </div>
                <div className="crm-runs">
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-person`} className="crm-form-label">Contact</label>
                    <CrmSelect
                      id={`${fieldId}-deal-person`}
                      ariaLabel="Contact"
                      value={dealPersonId}
                      options={dealPersonSelectOptions}
                      onChange={setDealPersonId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-status`} className="crm-form-label">Outcome</label>
                    <CrmSelect
                      id={`${fieldId}-deal-status`}
                      ariaLabel="Outcome"
                      value={dealStatus}
                      options={DEAL_STATUS_SELECT_OPTIONS}
                      onChange={setDealStatus}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    {ownerField}
                  </div>
                  <Disclosure summary="More" openOnError>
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
                  </Disclosure>
                </div>
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div className="crm-runs">
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-custom-name`} className="crm-form-label">Name</label>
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
                    {ownerField}
                  </div>
                </div>
                {customFields.length > 0 && (
                  <div className="crm-runs">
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
                              className="crm-custom-field"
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
                              className="crm-custom-field"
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
                            min={field.field_type === 'money' ? '0' : undefined}
                            step={field.field_type === 'money' ? '0.01' : undefined}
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

        {conflict && <div><span className="crm-latest-change">Latest change</span><p className="crm-help">This deal was edited since you opened it.</p></div>}
        {slug === 'deal' && <p className="crm-help">To move the deal to another stage, open Pipeline. Some moves require approval.</p>}
    </RecordPanel>
  );
}
