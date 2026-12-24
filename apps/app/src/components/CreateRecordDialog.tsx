'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useState } from 'react';
import { Building2, Handshake, Layers, Plus, UserPlus, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface ObjectMetaSummary {
  slug: string;
  singular_name?: string;
  plural_name?: string;
  kind?: string;
  fields?: Array<{
    slug: string;
    label: string;
    field_type: string;
    is_required?: boolean;
    options?: Array<{ value: string; label?: string } | string>;
  }>;
}

export interface PipelineOption {
  slug: string;
  name: string;
  stages?: Array<{ slug: string; name: string; probability_bps?: number; is_closed?: boolean }>;
}

interface LookupOption {
  id: string;
  label: string;
  sublabel?: string;
}

const STANDARD_TABS: Array<{ slug: string; label: string; singular: string }> = [
  { slug: 'person', label: 'Contact', singular: 'Contact' },
  { slug: 'company', label: 'Company', singular: 'Company' },
  { slug: 'deal', label: 'Deal', singular: 'Deal' },
];

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'];
const LIFECYCLE_OPTIONS = ['prospect', 'lead', 'opportunity', 'customer', 'partner'];

const CURRENCY_SELECT_OPTIONS: readonly CrmSelectOption[] = CURRENCY_OPTIONS.map((ccy) => ({
  value: ccy,
  label: ccy,
}));

const LIFECYCLE_SELECT_OPTIONS: readonly CrmSelectOption[] = LIFECYCLE_OPTIONS.map((stage) => ({
  value: stage,
  label: formatHumanLabel(stage),
}));

const BOOLEAN_SELECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'Unset' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

function parseCurrencyToCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

export function CreateRecordDialog({
  open,
  initialObjectSlug = 'person',
  allowSwitchObject = true,
  defaultOpenRecord = false,
  objects: providedObjects,
  defaultPipelineSlug,
  pipelineStages,
  onClose,
  onCreated,
}: {
  open: boolean;
  initialObjectSlug?: string;
  allowSwitchObject?: boolean;
  defaultOpenRecord?: boolean;
  objects?: Array<Record<string, unknown>>;
  defaultPipelineSlug?: string;
  pipelineStages?: Array<{ slug: string; name: string; probabilityBps?: number }>;
  onClose: () => void;
  onCreated?: (slug: string, record: Record<string, unknown>) => void;
}) {
  const router = useRouter();
  const fieldId = useId();
  const [slug, setSlug] = useState(initialObjectSlug === 'lists' ? 'person' : initialObjectSlug);
  const [openAfterCreate, setOpenAfterCreate] = useState(defaultOpenRecord);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Loaded metadata + lookup options
  const [metaObjects, setMetaObjects] = useState<ObjectMetaSummary[]>([]);
  const [pipelines, setPipelines] = useState<PipelineOption[]>([]);
  const [companies, setCompanies] = useState<LookupOption[]>([]);
  const [people, setPeople] = useState<LookupOption[]>([]);

  // Contact (person) fields
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [personCompanyId, setPersonCompanyId] = useState('');

  // Company fields
  const [companyName, setCompanyName] = useState('');
  const [companyDomain, setCompanyDomain] = useState('');
  const [companyIndustry, setCompanyIndustry] = useState('');
  const [companyLifecycle, setCompanyLifecycle] = useState('prospect');
  const [companyArr, setCompanyArr] = useState('');
  const [companyCurrency, setCompanyCurrency] = useState('USD');

  // Deal fields
  const [dealTitle, setDealTitle] = useState('');
  const [dealPipeline, setDealPipeline] = useState(defaultPipelineSlug ?? '');
  const [dealStage, setDealStage] = useState('');
  const [dealAmount, setDealAmount] = useState('');
  const [dealCurrency, setDealCurrency] = useState('USD');
  const [dealCloseDate, setDealCloseDate] = useState('');
  const [dealCompanyId, setDealCompanyId] = useState('');
  const [dealPersonId, setDealPersonId] = useState('');

  // Custom object fields
  const [customDisplayName, setCustomDisplayName] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    const normalized = initialObjectSlug === 'lists' ? 'person' : initialObjectSlug;
    setSlug(normalized);
    setOpenAfterCreate(defaultOpenRecord);
    setError(null);
    setSubmitting(false);

    setFirstName('');
    setLastName('');
    setEmail('');
    setJobTitle('');
    setPersonCompanyId('');

    setCompanyName('');
    setCompanyDomain('');
    setCompanyIndustry('');
    setCompanyLifecycle('prospect');
    setCompanyArr('');
    setCompanyCurrency('USD');

    setDealTitle('');
    setDealPipeline(defaultPipelineSlug ?? '');
    setDealStage(pipelineStages?.[0]?.slug ?? '');
    setDealAmount('');
    setDealCurrency('USD');
    setDealCloseDate('');
    setDealCompanyId('');
    setDealPersonId('');

    setCustomDisplayName('');
    setCustomValues({});
  }, [open, initialObjectSlug, defaultOpenRecord, defaultPipelineSlug, pipelineStages]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    const loadLookups = async () => {
      const [metaRes, compRes, peopleRes] = await Promise.all([
        fetch('/api/crm/metadata').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/objects/company/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filter: null, limit: 50 }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/objects/person/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filter: null, limit: 50 }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);

      if (cancelled) return;

      if (metaRes?.ok) {
        if (Array.isArray(metaRes.objects)) {
          setMetaObjects(metaRes.objects as ObjectMetaSummary[]);
        }
        if (Array.isArray(metaRes.pipelines)) {
          const loadedPipelines = metaRes.pipelines as PipelineOption[];
          setPipelines(loadedPipelines);
          if (!defaultPipelineSlug && loadedPipelines.length > 0) {
            const preferred = loadedPipelines[0]!;
            setDealPipeline((cur) => cur || preferred.slug);
            const firstStage = preferred.stages?.[0]?.slug ?? 'qualification';
            setDealStage((cur) => cur || firstStage);
          }
        }
      }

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
    };

    void loadLookups();
    return () => {
      cancelled = true;
    };
  }, [open, defaultPipelineSlug]);

  const effectiveObjects = useMemo<ObjectMetaSummary[]>(() => {
    if (metaObjects.length > 0) return metaObjects;
    return (providedObjects ?? []) as unknown as ObjectMetaSummary[];
  }, [metaObjects, providedObjects]);

  const customObjectTabs = useMemo(
    () =>
      effectiveObjects
        .filter((o) => o.kind === 'custom')
        .map((o) => ({
          slug: String(o.slug),
          label: String(o.singular_name ?? formatHumanLabel(String(o.slug))),
          singular: String(o.singular_name ?? formatHumanLabel(String(o.slug))),
        })),
    [effectiveObjects],
  );

  const allTabs = useMemo(() => [...STANDARD_TABS, ...customObjectTabs], [customObjectTabs]);
  const activeTab = allTabs.find((t) => t.slug === slug) ?? {
    slug,
    label: formatHumanLabel(slug),
    singular: formatHumanLabel(slug),
  };

  const activeCustomObject = useMemo(
    () => effectiveObjects.find((o) => o.slug === slug && o.kind === 'custom') ?? null,
    [effectiveObjects, slug],
  );

  const activeStageOptions = useMemo(() => {
    const matched = pipelines.find((p) => p.slug === dealPipeline);
    if (matched?.stages && matched.stages.length > 0) {
      return matched.stages.map((s) => ({
        slug: s.slug,
        name: s.name,
        probabilityBps: Number(s.probability_bps ?? 2500),
      }));
    }
    if (pipelineStages && pipelineStages.length > 0) {
      return pipelineStages.map((s) => ({
        slug: s.slug,
        name: s.name,
        probabilityBps: Number(s.probabilityBps ?? 2500),
      }));
    }
    return [
      { slug: 'qualification', name: 'Qualification', probabilityBps: 2000 },
      { slug: 'discovery', name: 'Discovery', probabilityBps: 3500 },
      { slug: 'proposal', name: 'Proposal', probabilityBps: 6000 },
      { slug: 'negotiation', name: 'Negotiation', probabilityBps: 8000 },
    ];
  }, [pipelines, dealPipeline, pipelineStages]);

  useEffect(() => {
    if (slug !== 'deal' || activeStageOptions.length === 0) return;
    if (!activeStageOptions.some((s) => s.slug === dealStage)) {
      setDealStage(activeStageOptions[0]!.slug);
    }
  }, [slug, activeStageOptions, dealStage]);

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

  const personSelectOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No contact linked' },
      ...people.map((p) => ({
        value: p.id,
        label: p.sublabel ? `${p.label} (${p.sublabel})` : p.label,
      })),
    ],
    [people],
  );

  const pipelineSelectOptions = useMemo<CrmSelectOption[]>(
    () => pipelines.map((p) => ({ value: p.slug, label: p.name })),
    [pipelines],
  );

  const stageSelectOptions = useMemo<CrmSelectOption[]>(
    () =>
      activeStageOptions.map((s) => ({
        value: s.slug,
        label: `${s.name} (${Math.round(s.probabilityBps / 100)}%)`,
      })),
    [activeStageOptions],
  );

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    let payload: Record<string, unknown> = {};

    if (slug === 'person') {
      if (!firstName.trim() && !lastName.trim() && !email.trim()) {
        setError('Enter a name or work email for the contact.');
        return;
      }
      payload = {
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        primary_email_norm: email.trim() || null,
        title: jobTitle.trim() || null,
        company_id: personCompanyId || null,
      };
    } else if (slug === 'company') {
      if (!companyName.trim()) {
        setError('Enter a company name.');
        return;
      }
      payload = {
        name: companyName.trim(),
        domain_norm: companyDomain.trim() || null,
        industry: companyIndustry.trim() || null,
        lifecycle_stage: companyLifecycle,
        arr_cents: parseCurrencyToCents(companyArr),
        currency: companyCurrency,
      };
    } else if (slug === 'deal') {
      if (!dealTitle.trim()) {
        setError('Enter a deal title.');
        return;
      }
      const chosenStage = activeStageOptions.find((s) => s.slug === dealStage) ?? activeStageOptions[0];
      payload = {
        title: dealTitle.trim(),
        pipeline_slug: dealPipeline || pipelines[0]?.slug || 'sales',
        stage_slug: chosenStage?.slug ?? 'qualification',
        probability_bps: chosenStage?.probabilityBps ?? 2500,
        amount_cents: parseCurrencyToCents(dealAmount) ?? 0,
        currency: dealCurrency,
        close_date: dealCloseDate || null,
        company_id: dealCompanyId || null,
        primary_person_id: dealPersonId || null,
      };
    } else {
      if (!customDisplayName.trim()) {
        setError(`Enter a name for this ${activeTab.singular.toLowerCase()}.`);
        return;
      }
      const valuesJson: Record<string, unknown> = {};
      for (const field of activeCustomObject?.fields ?? []) {
        const rawVal = (customValues[field.slug] ?? '').trim();
        if (!rawVal) continue;
        if (field.field_type === 'money') {
          const cents = parseCurrencyToCents(rawVal);
          if (cents !== null) valuesJson[field.slug] = cents;
        } else if (field.field_type === 'number') {
          const num = Number(rawVal);
          if (Number.isFinite(num)) valuesJson[field.slug] = num;
        } else if (field.field_type === 'boolean') {
          valuesJson[field.slug] = rawVal === 'true';
        } else {
          valuesJson[field.slug] = rawVal;
        }
      }
      payload = {
        display_name: customDisplayName.trim(),
        values_json: valuesJson,
      };
    }

    setSubmitting(true);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.record) {
        setError(json.error?.message ?? `Could not create ${activeTab.singular.toLowerCase()} (${res.status}).`);
        return;
      }

      onCreated?.(slug, json.record);
      onClose();
      if (openAfterCreate && json.record.id) {
        router.push(`/records/${encodeURIComponent(slug)}/${encodeURIComponent(String(json.record.id))}`);
      } else {
        router.refresh();
      }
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
      aria-label={`Create ${activeTab.singular}`}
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
            <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>
              New {activeTab.singular}
            </h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Validated by <span className="crm-mono">crm-kernel</span> and written under Postgres 18 FORCE RLS.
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
            {allowSwitchObject && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Object type">
                {allTabs.map((tab) => {
                  const active = tab.slug === slug;
                  return (
                    <button
                      key={tab.slug}
                      type="button"
                      className={`crm-btn crm-btn-sm ${active ? 'crm-btn-primary' : ''}`}
                      onClick={() => {
                        setSlug(tab.slug);
                        setError(null);
                      }}
                    >
                      {tab.slug === 'person' ? (
                        <UserPlus size={13} />
                      ) : tab.slug === 'company' ? (
                        <Building2 size={13} />
                      ) : tab.slug === 'deal' ? (
                        <Handshake size={13} />
                      ) : (
                        <Layers size={13} />
                      )}
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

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
                      placeholder="Maya"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-last-name`} className="crm-form-label">Last name</label>
                    <input
                      id={`${fieldId}-last-name`}
                      className="crm-input"
                      placeholder="Chen"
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
                      placeholder="maya@northstarroasters.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-job-title`} className="crm-form-label">Job title</label>
                    <input
                      id={`${fieldId}-job-title`}
                      className="crm-input"
                      placeholder="VP of Wholesale Buying"
                      value={jobTitle}
                      onChange={(e) => setJobTitle(e.target.value)}
                    />
                  </div>
                </div>

                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-person-company`} className="crm-form-label">Company (optional)</label>
                  <CrmSelect
                    id={`${fieldId}-person-company`}
                    ariaLabel="Company (optional)"
                    value={personCompanyId}
                    options={personCompanySelectOptions}
                    onChange={setPersonCompanyId}
                    style={{ width: '100%' }}
                  />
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
                      placeholder="Northstar Roasters"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-domain`} className="crm-form-label">Website domain</label>
                    <input
                      id={`${fieldId}-company-domain`}
                      className="crm-input crm-mono"
                      placeholder="northstarroasters.com"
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
                      placeholder="Specialty Beverage"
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
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 7.5rem', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-arr`} className="crm-form-label">Annual revenue / ARR (optional)</label>
                    <input
                      id={`${fieldId}-company-arr`}
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      placeholder="450000"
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
                    placeholder="Northstar Q2 Wholesale Expansion"
                    value={dealTitle}
                    onChange={(e) => setDealTitle(e.target.value)}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  {pipelines.length > 0 && (
                    <div className="crm-form-field">
                      <label htmlFor={`${fieldId}-deal-pipeline`} className="crm-form-label">Pipeline</label>
                      <CrmSelect
                        id={`${fieldId}-deal-pipeline`}
                        ariaLabel="Pipeline"
                        value={dealPipeline}
                        options={pipelineSelectOptions}
                        onChange={setDealPipeline}
                        style={{ width: '100%' }}
                      />
                    </div>
                  )}
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-stage`} className="crm-form-label">Stage</label>
                    <CrmSelect
                      id={`${fieldId}-deal-stage`}
                      ariaLabel="Stage"
                      value={dealStage}
                      options={stageSelectOptions}
                      onChange={setDealStage}
                      style={{ width: '100%' }}
                    />
                  </div>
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
                      placeholder="48000"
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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-company`} className="crm-form-label">Company (optional)</label>
                    <CrmSelect
                      id={`${fieldId}-deal-company`}
                      ariaLabel="Company (optional)"
                      value={dealCompanyId}
                      options={dealCompanySelectOptions}
                      onChange={setDealCompanyId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-person`} className="crm-form-label">Primary contact (optional)</label>
                    <CrmSelect
                      id={`${fieldId}-deal-person`}
                      ariaLabel="Primary contact (optional)"
                      value={dealPersonId}
                      options={personSelectOptions}
                      onChange={setDealPersonId}
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-custom-name`} className="crm-form-label">Display name</label>
                  <input
                    id={`${fieldId}-custom-name`}
                    autoFocus
                    required
                    className="crm-input"
                    placeholder={`New ${activeTab.singular}`}
                    value={customDisplayName}
                    onChange={(e) => setCustomDisplayName(e.target.value)}
                  />
                </div>

                {(activeCustomObject?.fields ?? []).length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                    {(activeCustomObject?.fields ?? []).map((field) => {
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
            <label className="crm-checkbox-label">
              <input
                type="checkbox"
                checked={openAfterCreate}
                onChange={(e) => setOpenAfterCreate(e.target.checked)}
              />
              Open Record 360 after creating
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <button type="button" className="crm-btn" onClick={onClose} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" className="crm-btn crm-btn-primary" disabled={submitting}>
                <Plus size={14} />
                {submitting ? 'Creating...' : `Create ${activeTab.singular}`}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
