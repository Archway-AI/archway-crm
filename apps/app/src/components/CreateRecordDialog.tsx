'use client';

import { CustomValueInput } from './CustomValueInput';

import { Button, Checkbox, Popover, PopoverContent, PopoverTrigger, Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui';
import { WorkDateInput } from './WorkDateInput';
import { RecordPanel } from './RecordPanel';
import { getCurrencyMinorUnitExponent } from '@archwayai/crm-contracts';
import { parseMoneyToCents } from '@/lib/directory-inline-csv';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';
import {
  extractFieldSelectOptions,
  getEditableCustomFields,
  parseCustomFieldValues,
  type ObjectFieldMeta,
} from '@/lib/record-custom-fields';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface ObjectMetaSummary {
  slug: string;
  singular_name?: string;
  plural_name?: string;
  kind?: string;
  fields?: ObjectFieldMeta[];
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
  { slug: 'company', label: 'Company', singular: 'Company' },
  { slug: 'person', label: 'Person', singular: 'Person' },
  { slug: 'deal', label: 'Deal', singular: 'Deal' },
];

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'KWD'];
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

function moneyInputStep(currency?: string): string {
  const exp = getCurrencyMinorUnitExponent(currency);
  return exp === 0 ? '1' : `0.${'0'.repeat(exp - 1)}1`;
}

export function CreateRecordDialog({
  open,
  initialObjectSlug = 'person',
  initialCompany,
  customOptions,
  allowSwitchObject = true,
  ownerOptions = [],
  defaultOpenRecord = false,
  defaultCurrency = 'USD',
  objects: providedObjects,
  defaultPipelineSlug,
  pipelineStages,
  onClose,
  onCreated,
}: {
  open: boolean;
  initialObjectSlug?: string;
  customOptions?: (field: Record<string, unknown>) => CrmSelectOption[];
  initialCompany?: {id: string; name: string};
  allowSwitchObject?: boolean;
  ownerOptions?: CrmSelectOption[];
  defaultOpenRecord?: boolean;
  defaultCurrency?: string;
  objects?: Array<Record<string, unknown>>;
  defaultPipelineSlug?: string;
  pipelineStages?: Array<{ slug: string; name: string; probabilityBps?: number }>;
  onClose: () => void;
  onCreated?: (slug: string, record: Record<string, unknown>) => void;
}) {
  const router = useRouter();
  const fieldId = useId();
  const initialCurrency = defaultCurrency.trim().toUpperCase() || 'USD';
  const [slug, setSlug] = useState(initialObjectSlug === 'lists' ? 'person' : initialObjectSlug);
  const [typesOpen, setTypesOpen] = useState(false);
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
  const [phone, setPhone] = useState('');
  const [linkedinUrl, setLinkedinUrl] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [personCompanyId, setPersonCompanyId] = useState('');

  // Company fields
  const [ownersByType, setOwnersByType] = useState<Record<string,string>>({});
  const ownerId = ownersByType[slug] ?? '';
  const ownerField = ownerOptions.length > 0 && <label className="crm-form-field"><span className="crm-form-label">Owner</span>
    <CrmSelect ariaLabel="Owner" value={ownerId} options={[{value:'',label:'Automatic'}, ...ownerOptions]} onChange={value => setOwnersByType(current => ({...current, [slug]:value}))}/>
  </label>;
  const [companyName, setCompanyName] = useState('');
  const [companyDomain, setCompanyDomain] = useState('');
  const [companyIndustry, setCompanyIndustry] = useState('');
  const [companyLifecycle, setCompanyLifecycle] = useState('prospect');
  const [companyArr, setCompanyArr] = useState('');
  const [companyCurrency, setCompanyCurrency] = useState(initialCurrency);

  // Deal fields
  const [dealTitle, setDealTitle] = useState('');
  const [dealPipeline, setDealPipeline] = useState(defaultPipelineSlug ?? '');
  const [dealStage, setDealStage] = useState('');
  const [amountFocused, setAmountFocused] = useState(false);
  const [dealAmount, setDealAmount] = useState('');
  const [dealCurrency, setDealCurrency] = useState(initialCurrency);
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
    setPhone('');
    setLinkedinUrl('');
    setJobTitle('');
    setPersonCompanyId('');

    setCompanyName('');
    setOwnersByType({});
    setCompanyDomain('');
    setCompanyIndustry('');
    setCompanyLifecycle('prospect');
    setCompanyArr('');
    setCompanyCurrency(initialCurrency);

    setDealTitle('');
    setDealPipeline(defaultPipelineSlug ?? '');
    setDealStage(pipelineStages?.[0]?.slug ?? '');
    setDealAmount('');
    setDealCurrency(initialCurrency);
    setDealCloseDate('');
    setDealCompanyId(initialCompany?.id ?? '');
    setDealPersonId('');

    setCustomDisplayName('');
    setCustomValues({});
  }, [open, initialObjectSlug, initialCompany?.id, defaultOpenRecord, initialCurrency, defaultPipelineSlug, pipelineStages]);


  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    const loadLookups = async () => {
      const [metaRes, compRes, peopleRes] = await Promise.all([
        fetch('/api/crm/metadata').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/objects/company/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filter: null, limit: 200 }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/objects/person/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filter: null, limit: 200 }),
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

  const companySearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const personSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (companySearchTimer.current) clearTimeout(companySearchTimer.current);
      if (personSearchTimer.current) clearTimeout(personSearchTimer.current);
    };
  }, []);

  const searchCompanies = useCallback((q: string) => {
    if (companySearchTimer.current) clearTimeout(companySearchTimer.current);
    const trimmed = q.trim();
    if (trimmed.length < 2) return;
    companySearchTimer.current = setTimeout(() => {
      void fetch('/api/crm/objects/company/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filter: {
            op: 'or',
            children: [
              { op: 'contains', field: 'name', value: trimmed },
              { op: 'contains', field: 'domain_norm', value: trimmed },
            ],
          },
          limit: 50,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((json: { ok?: boolean; rows?: Array<Record<string, unknown>> } | null) => {
          if (!json?.ok || !Array.isArray(json.rows)) return;
          setCompanies((prev) => {
            const byId = new Map(prev.map((item) => [item.id, item]));
            for (const c of json.rows!) {
              const id = String(c.id);
              byId.set(id, {
                id,
                label: String(c.name ?? c.domain_norm ?? id),
                sublabel: c.domain_norm ? String(c.domain_norm) : undefined,
              });
            }
            return Array.from(byId.values());
          });
        })
        .catch(() => null);
    }, 220);
  }, []);

  const searchPeople = useCallback((q: string) => {
    if (personSearchTimer.current) clearTimeout(personSearchTimer.current);
    const trimmed = q.trim();
    if (trimmed.length < 2) return;
    personSearchTimer.current = setTimeout(() => {
      void fetch('/api/crm/objects/person/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filter: {
            op: 'or',
            children: [
              { op: 'contains', field: 'first_name', value: trimmed },
              { op: 'contains', field: 'last_name', value: trimmed },
              { op: 'contains', field: 'primary_email_norm', value: trimmed },
            ],
          },
          limit: 50,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((json: { ok?: boolean; rows?: Array<Record<string, unknown>> } | null) => {
          if (!json?.ok || !Array.isArray(json.rows)) return;
          setPeople((prev) => {
            const byId = new Map(prev.map((item) => [item.id, item]));
            for (const p of json.rows!) {
              const id = String(p.id);
              const full = `${String(p.first_name ?? '')} ${String(p.last_name ?? '')}`.trim();
              byId.set(id, {
                id,
                label: full || String(p.primary_email_norm ?? id),
                sublabel: p.primary_email_norm ? String(p.primary_email_norm) : undefined,
              });
            }
            return Array.from(byId.values());
          });
        })
        .catch(() => null);
    }, 220);
  }, []);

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

  const activeObjectMeta = useMemo(
    () => effectiveObjects.find((o) => o.slug === slug) ?? null,
    [effectiveObjects, slug],
  );

  const activeCustomObject = useMemo(
    () => (activeObjectMeta?.kind === 'custom' ? activeObjectMeta : null),
    [activeObjectMeta],
  );

  const editableCustomFields = useMemo(
    () => getEditableCustomFields(slug, activeObjectMeta?.fields),
    [activeObjectMeta, slug],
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
      ...(initialCompany && !companies.some(company => company.id === initialCompany.id)
        ? [{value: initialCompany.id, label: initialCompany.name}] : []),
      ...companies.map((c) => ({
        value: c.id,
        label: c.label,
      })),
    ],
    [companies, initialCompany],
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
        label: `${s.name}, ${Math.round(s.probabilityBps / 100)}%`,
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
      const parsedCustom = parseCustomFieldValues(editableCustomFields, customValues);
      if (!parsedCustom.ok) {
        setError(parsedCustom.error);
        return;
      }
      const personCustomFields: Record<string, unknown> = {
        ...parsedCustom.values,
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        ...(linkedinUrl.trim() ? { linkedin_url: linkedinUrl.trim() } : {}),
      };
      payload = {
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        primary_email_norm: email.trim() || null,
        title: jobTitle.trim() || null,
        company_id: personCompanyId || null,
        ...(Object.keys(personCustomFields).length > 0 ? { custom_fields: personCustomFields } : {}),
      };
    } else if (slug === 'company') {
      if (!companyName.trim()) {
        setError('Enter a company name.');
        return;
      }
      const revenue = companyArr.trim() ? parseMoneyToCents(companyArr, companyCurrency) : null;
      if (revenue && !revenue.ok) {
        setError(revenue.error);
        return;
      }
      const parsedCustom = parseCustomFieldValues(editableCustomFields, customValues, { currency: companyCurrency });
      if (!parsedCustom.ok) {
        setError(parsedCustom.error);
        return;
      }
      payload = {
        name: companyName.trim(),
        ...(ownerId && { owner_id: ownerId }),
        domain_norm: companyDomain.trim() || null,
        industry: companyIndustry.trim() || null,
        lifecycle_stage: companyLifecycle,
        arr_cents: revenue?.cents ?? null,
        currency: companyCurrency,
        ...(Object.keys(parsedCustom.values).length > 0 ? { custom_fields: parsedCustom.values } : {}),
      };
    } else if (slug === 'deal') {
      if (!dealTitle.trim()) {
        setError('Enter a deal title.');
        return;
      }
      const chosenStage = activeStageOptions.find((s) => s.slug === dealStage) ?? activeStageOptions[0];
      const amount = parseMoneyToCents(dealAmount.trim() || '0', dealCurrency);
      if (!amount.ok) {
        setError(amount.error);
        return;
      }
      const parsedCustom = parseCustomFieldValues(editableCustomFields, customValues, { currency: dealCurrency });
      if (!parsedCustom.ok) {
        setError(parsedCustom.error);
        return;
      }
      payload = {
        title: dealTitle.trim(),
        ...(ownerId && { owner_id: ownerId }),
        pipeline_slug: dealPipeline || pipelines[0]?.slug || 'sales',
        stage_slug: chosenStage?.slug ?? 'qualification',
        probability_bps: chosenStage?.probabilityBps ?? 2500,
        amount_cents: amount.cents,
        currency: dealCurrency,
        close_date: dealCloseDate || null,
        company_id: dealCompanyId || null,
        primary_person_id: dealPersonId || null,
        ...(Object.keys(parsedCustom.values).length > 0 ? { custom_fields: parsedCustom.values } : {}),
      };
    } else {
      if (!customDisplayName.trim()) {
        setError(`Enter a name for this ${activeTab.singular.toLowerCase()}.`);
        return;
      }
      const parsedCustom = parseCustomFieldValues(activeCustomObject?.fields ?? [], customValues);
      if (!parsedCustom.ok) {
        setError(parsedCustom.error);
        return;
      }
      payload = {
        display_name: customDisplayName.trim(),
        ...(ownerId && {owner_id: ownerId}),
        values_json: parsedCustom.values,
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
        previewMode?: boolean;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.record) {
        setError(json.error?.message ?? `Could not create ${activeTab.singular.toLowerCase()} (${res.status}).`);
        return;
      }

      onCreated?.(slug, json.record);
      onClose();
      if (openAfterCreate && !json.previewMode && json.record.id) {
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

  const renderCustomFieldInputs = (fields: readonly ObjectFieldMeta[]) => {
    if (fields.length === 0) return null;
    return (
      <div className="crm-runs">
        {fields.map((field) => {
          const val = customValues[field.slug] ?? '';
          const setVal = (next: string) =>
            setCustomValues((prev) => ({ ...prev, [field.slug]: next }));
          const inputId = `${fieldId}-custom-${field.slug}`;
          const providedChoices = field.field_type === 'select' ? customOptions?.(field as unknown as Record<string, unknown>) : null;
          const choices = providedChoices?.length ? providedChoices : field.field_type === 'select' ? extractFieldSelectOptions(field) : [];
          if (choices.length > 0) {
            const fieldSelectOptions: CrmSelectOption[] = [
              { value: '', label: `Select ${field.label.toLowerCase()}` },
              ...choices,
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
          const activeCurrency = slug === 'company' ? companyCurrency : slug === 'deal' ? dealCurrency : undefined;
          return (
            <div key={field.slug} className="crm-form-field">
              <label htmlFor={inputId} className="crm-form-label">
                {field.label}
                {field.field_type === 'money' ? ` (${activeCurrency || 'USD'})` : ''}
              </label>
              {field.field_type === 'money' || field.field_type === 'date' ? (
                <CustomValueInput id={inputId} kind={field.field_type} value={val} onChange={setVal} />
              ) : (
                <input
                  id={inputId}
                  type={
                    field.field_type === 'number'
                      ? 'number'
                      : field.field_type === 'email'
                        ? 'email'
                        : field.field_type === 'url'
                          ? 'url'
                          : field.field_type === 'phone'
                            ? 'tel'
                            : 'text'
                  }
                  className={`crm-input ${field.field_type === 'number' ? 'crm-num' : ''}`}
                  value={val}
                  onChange={(e) => setVal(e.target.value)}
                />
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const custom = !STANDARD_TABS.some(tab => tab.slug === slug);
  return (
    <RecordPanel inlineActions={custom} title={`New ${activeTab.singular.toLowerCase()}`} submit={`Create ${activeTab.singular.toLowerCase()}`} busy={submitting} onClose={onClose} onSubmit={handleSubmit}
      recordTypeTabs={allowSwitchObject ? confirmSwitch => {
        const changeType = (value: string) => {
          setTypesOpen(false);
          if (value === slug || !confirmSwitch()) return;
          setSlug(value);
          setCustomValues({});
          setCustomDisplayName('');
          setError(null);
        };
        return <div className="crm-panel-buttons">
          <Tabs value={slug} onValueChange={changeType}>
            <TabsList aria-label="Record type">
              {STANDARD_TABS.map(tab => <TabsTrigger value={tab.slug} key={tab.slug}>{tab.label}</TabsTrigger>)}
            </TabsList>
          </Tabs>
          {customObjectTabs.length > 0 && <Popover open={typesOpen} onOpenChange={setTypesOpen}>
            <PopoverTrigger asChild><Button variant="secondary" type="button" aria-label="More record types">More <ChevronDown size={14} aria-hidden="true" /></Button></PopoverTrigger>
            <PopoverContent className="crm-view-options">
              {customObjectTabs.map(tab => <Button key={tab.slug} type="button" variant="ghost" aria-pressed={tab.slug === slug}
                onClick={() => changeType(tab.slug)}>{tab.label}</Button>)}
            </PopoverContent>
          </Popover>}
        </div>;
      } : undefined}>
          <div
            style={{

              display: 'grid',
              gap: '0.875rem',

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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: '0.75rem' }}>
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
                    <label htmlFor={`${fieldId}-person-phone`} className="crm-form-label">Phone</label>
                    <input
                      id={`${fieldId}-person-phone`}
                      type="tel"
                      className="crm-input crm-mono"
                      placeholder="+1 555 010 2020"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-person-linkedin`} className="crm-form-label">LinkedIn URL</label>
                    <input
                      id={`${fieldId}-person-linkedin`}
                      type="url"
                      className="crm-input crm-mono"
                      placeholder="https://linkedin.com/in/..."
                      value={linkedinUrl}
                      onChange={(e) => setLinkedinUrl(e.target.value)}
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
                    searchable
                    searchPlaceholder="Search companies..."
                    onSearchChange={searchCompanies}
                    onChange={setPersonCompanyId}
                    style={{ width: '100%' }}
                  />
                </div>
                  <div className="crm-form-field" style={{gridColumn:'1 / -1'}}>
                    <span className="crm-form-label">May we email them?</span>
                    <span>Set consent in Edit after saving.</span>
                    <small className="crm-muted">Set to Allowed only when they said yes.</small>
                  </div>
                </div>
                {renderCustomFieldInputs(editableCustomFields)}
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
                  <div className="crm-form-field" style={{gridColumn:"1 / -1"}}>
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
                  {ownerField}
                </div>

                <div style={{ display: 'grid', alignItems: 'start', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-arr`} className="crm-form-label">Yearly revenue</label>
                    <input
                      id={`${fieldId}-company-arr`}
                      placeholder="Not known"
                      type="number"
                      min="0"
                      step={moneyInputStep(companyCurrency)}
                      className="crm-input crm-num"
                      value={companyArr}
                      onChange={(e) => setCompanyArr(e.target.value)}
                    /><small>Optional</small>
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-company-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-company-currency`}
                      ariaLabel="Currency"
                      value={companyCurrency}
                      options={
                        companyCurrency && !CURRENCY_OPTIONS.includes(companyCurrency)
                          ? [{ value: companyCurrency, label: companyCurrency }, ...CURRENCY_SELECT_OPTIONS]
                          : CURRENCY_SELECT_OPTIONS
                      }
                      onChange={setCompanyCurrency}
                      mono
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>
                {renderCustomFieldInputs(editableCustomFields)}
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

                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-company`} className="crm-form-label">Company</label>
                    <CrmSelect
                      id={`${fieldId}-deal-company`}
                      ariaLabel="Company"
                      value={dealCompanyId}
                      options={dealCompanySelectOptions}
                      searchable
                      searchPlaceholder="Search companies..."
                      onSearchChange={searchCompanies}
                      onChange={setDealCompanyId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-person`} className="crm-form-label">Contact</label>
                    <CrmSelect
                      id={`${fieldId}-deal-person`}
                      ariaLabel="Contact"
                      value={dealPersonId}
                      options={personSelectOptions}
                      searchable
                      searchPlaceholder="Search contacts..."
                      onSearchChange={searchPeople}
                      onChange={setDealPersonId}
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: '0.75rem' }}>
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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.75rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-amount`} className="crm-form-label">Amount</label>
                    <div className="crm-deal-amount-field">
                    {!amountFocused && dealAmount && <span className="crm-deal-formatted" aria-hidden="true">
                      {(() => {
                        const parsed = parseMoneyToCents(dealAmount, dealCurrency);
                        return parsed.ok ? formatCurrencyCents(parsed.cents, dealCurrency) : dealAmount;
                      })()}
                    </span>}
                    <input
                      onFocus={() => setAmountFocused(true)}
                      onBlur={() => setAmountFocused(false)}
                      id={`${fieldId}-deal-amount`}
                      type="number"
                      min="0"
                      step={moneyInputStep(dealCurrency)}
                      className="crm-input crm-num"
                      value={dealAmount}
                      onChange={(e) => setDealAmount(e.target.value)}
                    />
                    </div>
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-deal-currency`}
                      ariaLabel="Currency"
                      value={dealCurrency}
                      options={
                        dealCurrency && !CURRENCY_OPTIONS.includes(dealCurrency)
                          ? [{ value: dealCurrency, label: dealCurrency }, ...CURRENCY_SELECT_OPTIONS]
                          : CURRENCY_SELECT_OPTIONS
                      }
                      onChange={setDealCurrency}
                    />
                  </div>
                </div>
                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-deal-close-date`} className="crm-form-label">Expected close</label>
                  <WorkDateInput
                    id={`${fieldId}-deal-close-date`}
                    className="crm-input crm-num"
                    value={dealCloseDate}
                    onChange={(e) => setDealCloseDate(e.target.value)}
                  />
                </div>
                {ownerField}
                {renderCustomFieldInputs(editableCustomFields)}
              </div>
            )}

            {slug !== 'person' && slug !== 'company' && slug !== 'deal' && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-custom-name`} className="crm-form-label">Name</label>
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

                {renderCustomFieldInputs(activeCustomObject?.fields ?? [])}
                {ownerField}
              </div>
            )}
          </div>

        <label className="crm-checkbox-label">
          <Checkbox checked={openAfterCreate} onCheckedChange={e => setOpenAfterCreate(e === true)} />
          <span>Open after saving</span>
        </label>
    </RecordPanel>
  );
}
