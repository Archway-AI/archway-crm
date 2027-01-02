'use client';

import { Disclosure } from '@archwayai/ui/ui';
import { Notice } from './Notice';
import { WorkDateInput } from './WorkDateInput';
import { RecordPanel } from './RecordPanel';
import { getCurrencyMinorUnitExponent, minorUnitsToMajorString } from '@archwayai/crm-contracts';
import { parseMoneyToCents } from '@/lib/directory-inline-csv';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ownerChoices, ownerPatch, type OwnerEdit } from '@/lib/owner-display';
import { formatCurrencyCents, formatWorkDate, formatHumanLabel, recordOwnerLabel } from '@/lib/format';
import {
  buildCustomObjectValuesPatch,
  buildStandardCustomFieldsPatch,
  extractFieldSelectOptions,
  getEditableCustomFields,
  initCustomFieldStrings,
  type ObjectFieldMeta,
} from '@/lib/record-custom-fields';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import {
  MultiValueChipEditor,
  parseEmailsFromRecord,
  parsePhonesFromRecord,
  parseTagsFromRecord,
  type PhoneChipItem,
} from './MultiValueChipEditor';

interface LookupOption {
  id: string;
  label: string;
  sublabel?: string;
}

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'KWD'];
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

function moneyInputStep(currency?: string): string {
  const exp = getCurrencyMinorUnitExponent(currency);
  return exp === 0 ? '1' : `0.${'0'.repeat(exp - 1)}1`;
}

function centsToInput(raw: unknown, currency?: string): string {
  if (raw === null || raw === undefined || raw === '') return '';
  const num = Number(raw);
  if (!Number.isFinite(num)) return '';
  return minorUnitsToMajorString(num, currency);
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

  const allObjectFields = (objectMeta.fields as ObjectFieldMeta[] | undefined) ?? [];
  const isStandardObject = slug === 'person' || slug === 'company' || slug === 'deal';
  const customFields = useMemo(
    () => (isStandardObject ? getEditableCustomFields(slug, allObjectFields) : allObjectFields),
    [allObjectFields, isStandardObject, slug],
  );
  const initialRecordCustom = (record.custom_fields as Record<string, unknown> | undefined) ?? {};

  // Person
  const [firstName, setFirstName] = useState(() => (record.first_name ? String(record.first_name) : ''));
  const [lastName, setLastName] = useState(() => (record.last_name ? String(record.last_name) : ''));
  const [email, setEmail] = useState(() => (record.primary_email_norm ? String(record.primary_email_norm) : ''));
  const [emailsList, setEmailsList] = useState<string[]>(() =>
    parseEmailsFromRecord(record.primary_email_norm, record.emails_json).emails,
  );
  const [phone, setPhone] = useState(() => String(record.phone ?? record.phone_norm ?? initialRecordCustom.phone ?? ''));
  const [phonesList, setPhonesList] = useState<PhoneChipItem[]>(() =>
    parsePhonesFromRecord(record.phones_json, record.phone ?? record.phone_norm ?? initialRecordCustom.phone),
  );
  const [tagsList, setTagsList] = useState<string[]>(() => parseTagsFromRecord(initialRecordCustom));
  const [linkedinUrl, setLinkedinUrl] = useState(() => String(record.linkedin_url ?? initialRecordCustom.linkedin_url ?? ''));
  const [jobTitle, setJobTitle] = useState(() => (record.title ? String(record.title) : ''));
  const [consentState, setConsentState] = useState(() => (record.consent_state ? String(record.consent_state) : 'unknown'));
  const [personCompanyId, setPersonCompanyId] = useState(() => (record.company_id ? String(record.company_id) : ''));

  // Company
  const [companyName, setCompanyName] = useState(() => (record.name ? String(record.name) : ''));
  const [companyDomain, setCompanyDomain] = useState(() => (record.domain_norm ? String(record.domain_norm) : ''));
  const [companyIndustry, setCompanyIndustry] = useState(() => (record.industry ? String(record.industry) : ''));
  const [companyLifecycle, setCompanyLifecycle] = useState(() => (record.lifecycle_stage ? String(record.lifecycle_stage) : 'prospect'));
  const initialRecordCurrency = record.currency ? String(record.currency) : 'USD';
  const [companyArr, setCompanyArr] = useState(() => centsToInput(record.arr_cents, initialRecordCurrency));
  const [companyCurrency, setCompanyCurrency] = useState(() => initialRecordCurrency);

  // Deal
  const [dealTitle, setDealTitle] = useState(() => (record.title ? String(record.title) : ''));
  const [editingAmount, setEditingAmount] = useState(false);
  const [dealAmount, setDealAmount] = useState(() => centsToInput(record.amount_cents, initialRecordCurrency));
  const [dealCurrency, setDealCurrency] = useState(() => initialRecordCurrency);
  const [dealCloseDate, setDealCloseDate] = useState(() => toDateInput(record.close_date));
  const [dealStatus, setDealStatus] = useState(() => (record.status ? String(record.status) : 'open'));
  const [dealCompanyId, setDealCompanyId] = useState(() => (record.company_id ? String(record.company_id) : ''));
  const [dealPersonId, setDealPersonId] = useState(() => (record.primary_person_id ? String(record.primary_person_id) : ''));

  // Custom
  const [customDisplayName, setCustomDisplayName] = useState(() => (record.display_name ? String(record.display_name) : ''));
  const [customValues, setCustomValues] = useState<Record<string, string>>(() =>
    initCustomFieldStrings(
      customFields,
      isStandardObject ? initialRecordCustom : ((record.values_json as Record<string, unknown> | undefined) ?? {}),
      record.currency ? String(record.currency) : undefined,
    ),
  );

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

    const rawExistingCustom = (record.custom_fields as Record<string, unknown> | undefined) ?? {};
    setFirstName(record.first_name ? String(record.first_name) : '');
    setLastName(record.last_name ? String(record.last_name) : '');
    setEmail(record.primary_email_norm ? String(record.primary_email_norm) : '');
    setEmailsList(parseEmailsFromRecord(record.primary_email_norm, record.emails_json).emails);
    setPhone(String(record.phone ?? record.phone_norm ?? rawExistingCustom.phone ?? ''));
    setPhonesList(parsePhonesFromRecord(record.phones_json, record.phone ?? record.phone_norm ?? rawExistingCustom.phone));
    setTagsList(parseTagsFromRecord(rawExistingCustom));
    setLinkedinUrl(String(record.linkedin_url ?? rawExistingCustom.linkedin_url ?? ''));
    setJobTitle(record.title ? String(record.title) : '');
    setConsentState(record.consent_state ? String(record.consent_state) : 'unknown');
    setPersonCompanyId(record.company_id ? String(record.company_id) : '');

    setCompanyName(record.name ? String(record.name) : '');
    setCompanyDomain(record.domain_norm ? String(record.domain_norm) : '');
    setCompanyIndustry(record.industry ? String(record.industry) : '');
    setCompanyLifecycle(record.lifecycle_stage ? String(record.lifecycle_stage) : 'prospect');
    const recCurrency = record.currency ? String(record.currency) : 'USD';
    setCompanyArr(centsToInput(record.arr_cents, recCurrency));
    setCompanyCurrency(recCurrency);

    setDealTitle(record.title ? String(record.title) : '');
    setDealAmount(centsToInput(record.amount_cents, recCurrency));
    setDealCurrency(recCurrency);
    setDealCloseDate(toDateInput(record.close_date));
    setDealStatus(record.status ? String(record.status) : 'open');
    setDealCompanyId(record.company_id ? String(record.company_id) : '');
    setDealPersonId(record.primary_person_id ? String(record.primary_person_id) : '');

    setCustomDisplayName(record.display_name ? String(record.display_name) : '');
    const customSource = isStandardObject
      ? rawExistingCustom
      : ((record.values_json as Record<string, unknown> | undefined) ?? {});
    setCustomValues(initCustomFieldStrings(customFields, customSource, record.currency ? String(record.currency) : undefined));
  }, [open, record, slug]); // eslint-disable-line react-hooks/exhaustive-deps


  useEffect(() => {
    if (!open || (slug !== 'person' && slug !== 'deal')) return;
    let cancelled = false;
    Promise.all([
      fetch('/api/crm/objects/company/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: null, limit: 200 }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      slug === 'deal'
        ? fetch('/api/crm/objects/person/query', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ filter: null, limit: 200 }),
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

    const existingCustomFields: Record<string, unknown> =
      record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
        ? (record.custom_fields as Record<string, unknown>)
        : {};
    const initialCustomSource = isStandardObject
      ? existingCustomFields
      : ((record.values_json as Record<string, unknown> | undefined) ?? {});
    const initialCustomStrings = initCustomFieldStrings(
      customFields,
      initialCustomSource,
      record.currency ? String(record.currency) : undefined,
    );
    const initialPhone = String(record.phone ?? record.phone_norm ?? existingCustomFields.phone ?? '');
    const initialLinkedin = String(record.linkedin_url ?? existingCustomFields.linkedin_url ?? '');

    const initialTags = parseTagsFromRecord(existingCustomFields);
    const tagsChanged =
      tagsList.length !== initialTags.length || tagsList.some((t, idx) => t !== initialTags[idx]);
    const withUpdatedTags = (cfPatch: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      if (!tagsChanged) return cfPatch;
      const base = cfPatch ? { ...cfPatch } : { ...existingCustomFields };
      if (tagsList.length > 0) base.tags = tagsList;
      else delete base.tags;
      return base;
    };

    if (slug === 'person') {
      if (!firstName.trim() && !lastName.trim() && !email.trim() && emailsList.length === 0) {
        setError('Provide at least a name or work email.');
        return;
      }
      const nextCf = buildStandardCustomFieldsPatch({
        existingCustomFields,
        editableFields: customFields,
        initialValues: initialCustomStrings,
        currentValues: customValues,
        extraFields: [
          { key: 'phone', initial: initialPhone, current: phone },
          { key: 'linkedin_url', initial: initialLinkedin, current: linkedinUrl },
        ],
      });
      if (!nextCf.ok) {
        setError(nextCf.error);
        return;
      }
      const mergedCf = withUpdatedTags(nextCf.customFields);
      const effectivePrimaryEmail = email.trim() || emailsList[0] || null;
      const mergedEmails = effectivePrimaryEmail
        ? [effectivePrimaryEmail, ...emailsList.filter((e) => e.toLowerCase() !== effectivePrimaryEmail.toLowerCase())]
        : emailsList;
      const initialPhones = parsePhonesFromRecord(record.phones_json, initialPhone);
      const phonesChanged =
        phonesList.length !== initialPhones.length ||
        phonesList.some((p, i) => p.label !== initialPhones[i]?.label || p.value !== initialPhones[i]?.value);
      patch = {
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        primary_email_norm: effectivePrimaryEmail,
        ...(mergedEmails.length > 0 || Array.isArray(record.emails_json) ? { emails_json: mergedEmails } : {}),
        ...(phonesChanged ? { phones_json: phonesList } : {}),
        title: jobTitle.trim() || null,
        company_id: personCompanyId || null,
        ...(mergedCf !== undefined ? { custom_fields: mergedCf } : {}),
      };
      if (consentState !== (record.consent_state ?? 'unknown')) patch.consent_state = consentState;
    } else if (slug === 'company') {
      if (!companyName.trim()) {
        setError('Company name is required.');
        return;
      }
      const revenue = companyArr.trim() ? parseMoneyToCents(companyArr, companyCurrency) : null;
      if (revenue && !revenue.ok) {
        setError(revenue.error);
        return;
      }
      const nextCf = buildStandardCustomFieldsPatch({
        existingCustomFields,
        editableFields: customFields,
        initialValues: initialCustomStrings,
        currentValues: customValues,
        currency: companyCurrency,
      });
      if (!nextCf.ok) {
        setError(nextCf.error);
        return;
      }
      const mergedCf = withUpdatedTags(nextCf.customFields);
      patch = {
        name: companyName.trim(),
        domain_norm: companyDomain.trim() || null,
        industry: companyIndustry.trim() || null,
        lifecycle_stage: companyLifecycle,
        arr_cents: revenue?.cents ?? null,
        currency: companyCurrency,
        ...(mergedCf !== undefined ? { custom_fields: mergedCf } : {}),
      };
    } else if (slug === 'deal') {
      if (!dealTitle.trim()) {
        setError('Deal name is required.');
        return;
      }
      const amount = parseMoneyToCents(dealAmount.trim() || '0', dealCurrency);
      if (!amount.ok) {
        setError(amount.error);
        return;
      }
      const nextCf = buildStandardCustomFieldsPatch({
        existingCustomFields,
        editableFields: customFields,
        initialValues: initialCustomStrings,
        currentValues: customValues,
        currency: dealCurrency,
      });
      if (!nextCf.ok) {
        setError(nextCf.error);
        return;
      }
      const mergedCf = withUpdatedTags(nextCf.customFields);
      patch = {
        title: dealTitle.trim(),
        amount_cents: amount.cents,
        currency: dealCurrency,
        close_date: dealCloseDate || null,
        status: dealStatus,
        company_id: dealCompanyId || null,
        primary_person_id: dealPersonId || null,
        ...(mergedCf !== undefined ? { custom_fields: mergedCf } : {}),
      };
    } else {
      if (!customDisplayName.trim()) {
        setError('Name is required.');
        return;
      }
      const nextVals = buildCustomObjectValuesPatch({
        editableFields: customFields,
        initialValues: initialCustomStrings,
        currentValues: customValues,
      });
      if (!nextVals.ok) {
        setError(nextVals.error);
        return;
      }
      patch = {
        display_name: customDisplayName.trim(),
        ...(nextVals.values !== undefined ? { values_json: nextVals.values } : {}),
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

  const renderCustomFieldInputs = (fields: readonly ObjectFieldMeta[]) => {
    if (fields.length === 0) return null;
    return (
      <div className="crm-runs">
        {fields.map((field) => {
          const val = customValues[field.slug] ?? '';
          const setVal = (next: string) =>
            setCustomValues((prev) => ({ ...prev, [field.slug]: next }));
          const inputId = `${fieldId}-custom-${field.slug}`;
          const choices = field.field_type === 'select' ? extractFieldSelectOptions(field) : [];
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
          const activeCurrency = slug === 'company' ? companyCurrency : slug === 'deal' ? dealCurrency : undefined;
          return (
            <div key={field.slug} className="crm-form-field">
              <label htmlFor={inputId} className="crm-form-label">
                {field.label}
                {field.field_type === 'money' ? ` (${activeCurrency || 'USD'})` : ''}
              </label>
              <input
                id={inputId}
                type={
                  field.field_type === 'date'
                    ? 'date'
                    : field.field_type === 'number' || field.field_type === 'money'
                      ? 'number'
                      : field.field_type === 'email'
                        ? 'email'
                        : field.field_type === 'url'
                          ? 'url'
                          : field.field_type === 'phone'
                            ? 'tel'
                            : 'text'
                }
                min={field.field_type === 'money' ? '0' : undefined}
                step={field.field_type === 'money' ? moneyInputStep(activeCurrency) : undefined}
                className={`crm-input ${field.field_type === 'money' || field.field_type === 'number' || field.field_type === 'date' ? 'crm-num' : ''}`}
                value={val}
                onChange={(e) => setVal(e.target.value)}
              />
            </div>
          );
        })}
      </div>
    );
  };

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
                <MultiValueChipEditor
                  mode="emails"
                  label="Emails"
                  emails={emailsList}
                  primaryEmail={email || null}
                  consentWithdrawn={consentState === 'withdrawn'}
                  disabled={submitting}
                  onChange={({ primaryEmail, emails }) => {
                    setEmailsList(emails);
                    setEmail(primaryEmail ?? '');
                  }}
                />
                <MultiValueChipEditor
                  mode="phones"
                  label="Phones"
                  phones={phonesList}
                  disabled={submitting}
                  onChange={(nextPhones) => {
                    setPhonesList(nextPhones);
                    if (nextPhones[0]?.value && !phone) setPhone(nextPhones[0].value);
                  }}
                />
                <MultiValueChipEditor
                  mode="tags"
                  label="Tags"
                  tags={tagsList}
                  disabled={submitting}
                  onChange={setTagsList}
                />
                {renderCustomFieldInputs(customFields)}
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
                      step={moneyInputStep(companyCurrency)}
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
                <MultiValueChipEditor
                  mode="tags"
                  label="Tags"
                  tags={tagsList}
                  disabled={submitting}
                  onChange={setTagsList}
                />
                {renderCustomFieldInputs(customFields)}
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
                      step={moneyInputStep(dealCurrency)}
                      className="crm-input crm-num crm-deal-amount"
                      onFocus={() => setEditingAmount(true)} onBlur={() => setEditingAmount(false)}
                      value={(() => {
                        if (editingAmount || !dealAmount) return dealAmount;
                        const parsed = parseMoneyToCents(dealAmount, dealCurrency);
                        return parsed.ok ? formatCurrencyCents(parsed.cents, dealCurrency) : dealAmount;
                      })()}
                      onChange={(e) => setDealAmount(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${fieldId}-deal-currency`} className="crm-form-label">Currency</label>
                    <CrmSelect
                      id={`${fieldId}-deal-currency`}
                      ariaLabel="Currency"
                      value={dealCurrency}
                      options={[...new Set([...CURRENCY_OPTIONS, ...(dealCurrency ? [dealCurrency] : [])])].map(value => ({value, label:value === 'USD' ? 'US dollar' : new Intl.DisplayNames('en', {type:'currency'}).of(value) ?? value}))}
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
                      searchable
                      searchPlaceholder="Search contacts..."
                      onSearchChange={searchPeople}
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
                      searchable
                      searchPlaceholder="Search companies..."
                      onSearchChange={searchCompanies}
                      onChange={setDealCompanyId}
                      style={{ width: '100%' }}
                    />
                  </div>
                  </Disclosure>
                </div>
                <MultiValueChipEditor
                  mode="tags"
                  label="Tags"
                  tags={tagsList}
                  disabled={submitting}
                  onChange={setTagsList}
                />
                {renderCustomFieldInputs(customFields)}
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
                {renderCustomFieldInputs(customFields)}
              </div>
            )}
          </div>

        {conflict && <div><span className="crm-latest-change">Latest change</span><p className="crm-help">This deal was edited since you opened it.</p></div>}
        {slug === 'deal' && <p className="crm-help">To move the deal to another stage, open Pipeline. Some moves require approval.</p>}
    </RecordPanel>
  );
}
