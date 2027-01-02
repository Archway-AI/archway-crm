'use client';

import { useEffect, useId, useState } from 'react';
import {
  isValidIsoCurrency,
  slugify,
  type ListAttributeDefinition,
  type ListAttributeType,
} from '@archwayai/crm-contracts';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import { Button } from '@archwayai/ui/ui';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface ListAttributeTypeOption {
  value: ListAttributeType;
  label: string;
  hint: string;
}

export const LIST_ATTRIBUTE_TYPE_OPTIONS: readonly ListAttributeTypeOption[] = [
  { value: 'text', label: 'Text', hint: 'Single-line note or status' },
  { value: 'number', label: 'Number', hint: 'Numeric score or count' },
  { value: 'currency', label: 'Currency', hint: 'Monetary amount with currency' },
  { value: 'select', label: 'Select', hint: 'Single choice from options' },
  { value: 'multi_select', label: 'Multi-select', hint: 'Multiple tags from options' },
  { value: 'date', label: 'Date', hint: 'YYYY-MM-DD calendar date' },
  { value: 'checkbox', label: 'Checkbox', hint: 'True / false toggle' },
  { value: 'url', label: 'URL', hint: 'External http(s) link' },
  { value: 'person_ref', label: 'Person reference', hint: 'Reference to a CRM contact UUID' },
];

const CURRENCY_CHOICES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF'] as const;
const CURRENCY_SELECT_OPTIONS: readonly CrmSelectOption[] = CURRENCY_CHOICES.map((ccy) => ({
  value: ccy,
  label: ccy,
}));
const TYPE_SELECT_OPTIONS: readonly CrmSelectOption[] = LIST_ATTRIBUTE_TYPE_OPTIONS.map((opt) => ({
  value: opt.value,
  label: opt.label,
  hint: opt.hint,
}));
const SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;

export interface ListAttributeDraft {
  slug: string;
  label: string;
  type: ListAttributeType;
  required: boolean;
  optionsText: string;
  currency: string;
  description: string;
}

export function normalizeAttributeDrafts(
  drafts: readonly ListAttributeDraft[],
): { ok: true; attributes: ListAttributeDefinition[] } | { ok: false; error: string } {
  const seenSlugs = new Set<string>();
  const attributes: ListAttributeDefinition[] = [];

  for (let i = 0; i < drafts.length; i += 1) {
    const d = drafts[i]!;
    const label = d.label.trim();
    if (!label) {
      return { ok: false, error: `Column #${i + 1} needs a label.` };
    }
    const slug = (d.slug.trim() || slugify(label, { prefix: 'col', maxLength: 62 })).toLowerCase();
    if (!SLUG_RE.test(slug)) {
      return {
        ok: false,
        error: `Column "${label}" has an invalid slug "${slug}". Use lowercase letters, numbers, and underscores starting with a letter.`,
      };
    }
    if (seenSlugs.has(slug)) {
      return { ok: false, error: `Duplicate column slug "${slug}". Every column must have a unique slug.` };
    }
    seenSlugs.add(slug);

    let options: string[] | undefined;
    if (d.type === 'select' || d.type === 'multi_select') {
      const parsedOpts = d.optionsText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const uniqueOpts = [...new Set(parsedOpts)];
      if (uniqueOpts.length === 0) {
        return {
          ok: false,
          error: `Column "${label}" (${d.type}) requires at least one option.`,
        };
      }
      options = uniqueOpts;
    }

    let currency: string | undefined;
    if (d.type === 'currency' || d.type === 'money') {
      const upper = (d.currency || 'USD').trim().toUpperCase();
      if (!isValidIsoCurrency(upper)) {
        return { ok: false, error: `Column "${label}" has invalid ISO currency "${upper}".` };
      }
      currency = upper;
    }

    attributes.push({
      slug,
      label,
      type: d.type,
      required: Boolean(d.required),
      ...(options ? { options } : {}),
      ...(currency ? { currency } : {}),
      ...(d.description.trim() ? { description: d.description.trim() } : {}),
    });
  }

  return { ok: true, attributes };
}

export async function saveListAttributesRequest(
  listSlug: string,
  payload: { description?: string | null; attributes_schema: ListAttributeDefinition[] },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; list: Record<string, unknown> } | { ok: false; error: string; status?: number }> {
  try {
    const res = await fetchFn(`/api/crm/lists/${encodeURIComponent(listSlug)}/attributes`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let json: { ok?: boolean; list?: Record<string, unknown>; error?: { message?: string } } = {};
    try {
      json = text ? (JSON.parse(text) as typeof json) : {};
    } catch {
      json = {};
    }
    if (!res.ok || !json.ok || !json.list) {
      return {
        ok: false,
        status: res.status,
        error: json.error?.message ?? `Failed to save list columns (HTTP ${res.status}).`,
      };
    }
    return { ok: true, list: json.list };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error saving list columns.',
    };
  }
}

function toDraft(def: ListAttributeDefinition): ListAttributeDraft {
  return {
    slug: def.slug,
    label: def.label,
    type: def.type,
    required: Boolean(def.required),
    optionsText: Array.isArray(def.options) ? def.options.join(', ') : '',
    currency: def.currency ?? 'USD',
    description: def.description ?? '',
  };
}

export interface ListAttributeEditorDrawerProps {
  open: boolean;
  listSlug: string;
  listName: string;
  initialDescription?: string | null;
  initialAttributes: readonly ListAttributeDefinition[];
  initialError?: string | null;
  disabled?: boolean;
  onClose: () => void;
  onSaved: (updatedList: Record<string, unknown>) => void;
}

export function ListAttributeEditorDrawer({
  open,
  listSlug,
  listName,
  initialDescription = '',
  initialAttributes,
  initialError = null,
  disabled = false,
  onClose,
  onSaved,
}: ListAttributeEditorDrawerProps) {
  const formId = useId();
  const [description, setDescription] = useState(initialDescription ?? '');
  const [drafts, setDrafts] = useState<ListAttributeDraft[]>(() => initialAttributes.map(toDraft));
  const [newLabel, setNewLabel] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [newType, setNewType] = useState<ListAttributeType>('text');
  const [newOptionsText, setNewOptionsText] = useState('');
  const [newCurrency, setNewCurrency] = useState('USD');
  const [newRequired, setNewRequired] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  useEffect(() => {
    if (!open) return;
    setDescription(initialDescription ?? '');
    setDrafts(initialAttributes.map(toDraft));
    setNewLabel('');
    setNewSlug('');
    setNewType('text');
    setNewOptionsText('');
    setNewCurrency('USD');
    setNewRequired(false);
    setError(initialError);
  }, [open, initialDescription, initialAttributes, initialError]);

  if (!open) return null;

  const handleAddDraft = () => {
    const label = newLabel.trim();
    if (!label) {
      setError('Enter a column label before adding.');
      return;
    }
    const slug = (newSlug.trim() || slugify(label, { prefix: 'col', maxLength: 62 })).toLowerCase();
    const candidate: ListAttributeDraft = {
      slug,
      label,
      type: newType,
      required: newRequired,
      optionsText: newOptionsText,
      currency: newCurrency,
      description: '',
    };
    const check = normalizeAttributeDrafts([...drafts, candidate]);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setError(null);
    setDrafts((prev) => [...prev, candidate]);
    setNewLabel('');
    setNewSlug('');
    setNewType('text');
    setNewOptionsText('');
    setNewCurrency('USD');
    setNewRequired(false);
  };

  const moveDraft = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= drafts.length) return;
    setDrafts((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item!);
      return copy;
    });
  };

  const removeDraft = (index: number) => {
    setDrafts((prev) => prev.filter((_, i) => i !== index));
  };

  const updateDraft = (index: number, patch: Partial<ListAttributeDraft>) => {
    setDrafts((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || disabled) return;
    const normalized = normalizeAttributeDrafts(drafts);
    if (!normalized.ok) {
      setError(normalized.error);
      return;
    }
    setSaving(true);
    setError(null);
    const result = await saveListAttributesRequest(listSlug, {
      description: description.trim() ? description.trim() : null,
      attributes_schema: normalized.attributes,
    });
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onSaved(result.list);
    onClose();
  };

  return (
    <div
      className="crm-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${formId}-title`}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        background: 'rgba(15, 23, 42, 0.35)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        className="crm-card"
        style={{
          width: 'min(36rem, 100vw)',
          height: '100%',
          overflowY: 'auto',
          borderRadius: 0,
          padding: '1.25rem',
          display: 'grid',
          alignContent: 'start',
          gap: '1rem',
          background: 'var(--ds-bg, #ffffff)',
        }}
      >
        <div className="crm-section-head" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 id={`${formId}-title`} style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              List columns · {listName}
            </h2>
            <p className="crm-dim" style={{ margin: '0.25rem 0 0' }}>
              Columns defined here belong only to this list and stay typed on every entry.
            </p>
          </div>
          <Button variant="ghost" size="sm" aria-label="Close list columns editor" onClick={onClose}>
            <X size={15} />
          </Button>
        </div>

        {error && (
          <div className="crm-gate-callout" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={handleSave} style={{ display: 'grid', gap: '1rem' }}>
          <div className="crm-form-field">
            <label htmlFor={`${formId}-desc`} className="crm-form-label">
              List description
            </label>
            <input
              id={`${formId}-desc`}
              className="crm-input"
              placeholder="e.g. Target enterprise accounts for Q2 outbound"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <section style={{ display: 'grid', gap: '0.625rem' }} aria-label="Existing list columns">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: '0.8125rem' }}>Configured columns ({drafts.length})</strong>
            </div>
            {drafts.length === 0 ? (
              <p className="crm-dim" style={{ margin: 0 }}>
                No custom list columns yet. Add your first column below.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.625rem' }}>
                {drafts.map((draft, idx) => (
                  <div
                    key={`${draft.slug}-${idx}`}
                    style={{
                      border: '1px solid var(--ds-line, #e2e8f0)',
                      borderRadius: '0.5rem',
                      padding: '0.75rem',
                      display: 'grid',
                      gap: '0.5rem',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <strong>{draft.label}</strong>
                        <code className="crm-mono crm-dim">{draft.slug}</code>
                        <span className="crm-state">{draft.type}</span>
                        {draft.required && <span className="crm-state" data-tone="warn">Required</span>}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Move ${draft.label} up`}
                          disabled={idx === 0}
                          onClick={() => moveDraft(idx, -1)}
                        >
                          <ArrowUp size={13} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Move ${draft.label} down`}
                          disabled={idx === drafts.length - 1}
                          onClick={() => moveDraft(idx, 1)}
                        >
                          <ArrowDown size={13} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${draft.label} column`}
                          onClick={() => removeDraft(idx)}
                        >
                          <Trash2 size={13} />
                        </Button>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                      <label className="crm-form-field">
                        <span className="crm-form-label">Label</span>
                        <input
                          className="crm-input"
                          value={draft.label}
                          onChange={(e) => updateDraft(idx, { label: e.target.value })}
                        />
                      </label>
                      <div className="crm-form-field">
                        <span className="crm-form-label">Type</span>
                        <CrmSelect
                          ariaLabel={`Type for ${draft.label}`}
                          value={draft.type}
                          options={TYPE_SELECT_OPTIONS}
                          onChange={(value) => updateDraft(idx, { type: value as ListAttributeType })}
                          style={{ width: '100%' }}
                        />
                      </div>
                    </div>

                    {(draft.type === 'select' || draft.type === 'multi_select') && (
                      <label className="crm-form-field">
                        <span className="crm-form-label">Options (comma-separated)</span>
                        <input
                          className="crm-input"
                          placeholder="Tier 1, Tier 2, Tier 3"
                          value={draft.optionsText}
                          onChange={(e) => updateDraft(idx, { optionsText: e.target.value })}
                        />
                      </label>
                    )}

                    {(draft.type === 'currency' || draft.type === 'money') && (
                      <div className="crm-form-field">
                        <span className="crm-form-label">Currency</span>
                        <CrmSelect
                          ariaLabel={`Currency for ${draft.label}`}
                          value={draft.currency}
                          options={CURRENCY_SELECT_OPTIONS}
                          onChange={(value) => updateDraft(idx, { currency: value })}
                          style={{ width: '100%' }}
                        />
                      </div>
                    )}

                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem' }}>
                      <input
                        type="checkbox"
                        checked={draft.required}
                        onChange={(e) => updateDraft(idx, { required: e.target.checked })}
                      />
                      Required on entries
                    </label>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section
            aria-label="Add new list column"
            style={{
              border: '1px dashed var(--ds-line, #cbd5e1)',
              borderRadius: '0.5rem',
              padding: '0.875rem',
              display: 'grid',
              gap: '0.625rem',
            }}
          >
            <strong style={{ fontSize: '0.8125rem' }}>+ Add column</strong>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <label className="crm-form-field">
                <span className="crm-form-label">Column name</span>
                <input
                  id={`${formId}-new-label`}
                  className="crm-input"
                  placeholder="e.g. Outreach Priority"
                  value={newLabel}
                  onChange={(e) => {
                    const next = e.target.value;
                    setNewLabel(next);
                    if (!newSlug) setNewSlug('');
                  }}
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Slug (auto)</span>
                <input
                  id={`${formId}-new-slug`}
                  className="crm-input crm-mono"
                  placeholder={newLabel.trim() ? slugify(newLabel, { prefix: 'col', maxLength: 62 }) : 'outreach_priority'}
                  value={newSlug}
                  onChange={(e) => setNewSlug(e.target.value)}
                />
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div className="crm-form-field">
                <label htmlFor={`${formId}-new-type`} className="crm-form-label">Attribute type</label>
                <CrmSelect
                  id={`${formId}-new-type`}
                  ariaLabel="Attribute type"
                  value={newType}
                  options={TYPE_SELECT_OPTIONS}
                  onChange={(value) => setNewType(value as ListAttributeType)}
                  style={{ width: '100%' }}
                />
              </div>

              {(newType === 'currency' || newType === 'money') && (
                <div className="crm-form-field">
                  <span className="crm-form-label">Currency</span>
                  <CrmSelect
                    ariaLabel="New column currency"
                    value={newCurrency}
                    options={CURRENCY_SELECT_OPTIONS}
                    onChange={setNewCurrency}
                    style={{ width: '100%' }}
                  />
                </div>
              )}
            </div>

            {(newType === 'select' || newType === 'multi_select') && (
              <label className="crm-form-field">
                <span className="crm-form-label">Options (comma-separated)</span>
                <input
                  id={`${formId}-new-options`}
                  className="crm-input"
                  placeholder="High, Medium, Low"
                  value={newOptionsText}
                  onChange={(e) => setNewOptionsText(e.target.value)}
                />
              </label>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem' }}>
                <input
                  type="checkbox"
                  checked={newRequired}
                  onChange={(e) => setNewRequired(e.target.checked)}
                />
                Required
              </label>
              <Button type="button" variant="secondary" size="sm" onClick={handleAddDraft}>
                <Plus size={13} /> Add column
              </Button>
            </div>
          </section>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="ink" disabled={saving || disabled}>
              {saving ? 'Saving columns…' : 'Save columns'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
