'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { Building2, Handshake, Layers, Plus, UserPlus, X } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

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
              New {activeTab.singular}
            </h2>
            <p className="crm-muted" style={{ margin: '0.1875rem 0 0', fontSize: '0.8125rem' }}>
              Validated by <span className="crm-mono">crm-kernel</span> and written under Postgres 18 FORCE RLS.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-ghost" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div style={{ padding: '1rem 1.375rem', display: 'grid', gap: '0.875rem' }}>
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
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    First name
                    <input
                      autoFocus
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="Maya"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Last name
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="Chen"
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
                      placeholder="maya@northstarroasters.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Job title
                    <input
                      className="crm-input"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="VP of Wholesale Buying"
                      value={jobTitle}
                      onChange={(e) => setJobTitle(e.target.value)}
                    />
                  </label>
                </div>

                <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                  Company (optional)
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
                      placeholder="Northstar Roasters"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                    />
                  </label>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Website domain
                    <input
                      className="crm-input crm-mono"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="northstarroasters.com"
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
                      placeholder="Specialty Beverage"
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
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 7rem', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Annual revenue / ARR (optional)
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="450000"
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
                    placeholder="Northstar Q2 Wholesale Expansion"
                    value={dealTitle}
                    onChange={(e) => setDealTitle(e.target.value)}
                  />
                </label>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.75rem' }}>
                  {pipelines.length > 0 && (
                    <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                      Pipeline
                      <select
                        className="crm-select"
                        style={{ width: '100%', marginTop: '0.25rem' }}
                        value={dealPipeline}
                        onChange={(e) => setDealPipeline(e.target.value)}
                      >
                        {pipelines.map((p) => (
                          <option key={p.slug} value={p.slug}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Stage
                    <select
                      className="crm-select"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      value={dealStage}
                      onChange={(e) => setDealStage(e.target.value)}
                    >
                      {activeStageOptions.map((s) => (
                        <option key={s.slug} value={s.slug}>
                          {s.name} ({Math.round(s.probabilityBps / 100)}%)
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9.5rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Amount
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="crm-input crm-num"
                      style={{ width: '100%', marginTop: '0.25rem' }}
                      placeholder="48000"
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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                  <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                    Company (optional)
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
                    Primary contact (optional)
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
                          {p.sublabel ? ` (${p.sublabel})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <label style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                  Display name
                  <input
                    autoFocus
                    required
                    className="crm-input"
                    style={{ width: '100%', marginTop: '0.25rem' }}
                    placeholder={`New ${activeTab.singular}`}
                    value={customDisplayName}
                    onChange={(e) => setCustomDisplayName(e.target.value)}
                  />
                </label>

                {(activeCustomObject?.fields ?? []).length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.75rem' }}>
                    {(activeCustomObject?.fields ?? []).map((field) => {
                      const val = customValues[field.slug] ?? '';
                      const setVal = (next: string) =>
                        setCustomValues((prev) => ({ ...prev, [field.slug]: next }));
                      if (field.field_type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
                        return (
                          <label key={field.slug} style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                            {field.label}
                            <select
                              className="crm-select"
                              style={{ width: '100%', marginTop: '0.25rem' }}
                              value={val}
                              onChange={(e) => setVal(e.target.value)}
                            >
                              <option value="">Select {field.label.toLowerCase()}</option>
                              {field.options.map((opt) => {
                                const optVal = typeof opt === 'string' ? opt : opt.value;
                                const optLabel = typeof opt === 'string' ? formatHumanLabel(opt) : (opt.label ?? formatHumanLabel(opt.value));
                                return (
                                  <option key={optVal} value={optVal}>
                                    {optLabel}
                                  </option>
                                );
                              })}
                            </select>
                          </label>
                        );
                      }
                      if (field.field_type === 'boolean') {
                        return (
                          <label key={field.slug} style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                            {field.label}
                            <select
                              className="crm-select"
                              style={{ width: '100%', marginTop: '0.25rem' }}
                              value={val}
                              onChange={(e) => setVal(e.target.value)}
                            >
                              <option value="">Unset</option>
                              <option value="true">Yes</option>
                              <option value="false">No</option>
                            </select>
                          </label>
                        );
                      }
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
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', cursor: 'pointer', fontSize: '0.8125rem' }}>
              <input
                type="checkbox"
                checked={openAfterCreate}
                onChange={(e) => setOpenAfterCreate(e.target.checked)}
              />
              Open Record 360 after creating
            </label>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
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
