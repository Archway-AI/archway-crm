'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { Archive, Mail, Plus, RotateCcw, Sigma, X } from 'lucide-react';
import { asObject, asText, crmRequest, type JsonObject } from '@/components/RevenueAgentDrawer';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  CARD,
  ConfirmButton,
  Field,
  LIST,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  WRAP_PILL,
  WRAP_ROW,
  asId,
  asRows,
  crmSend,
  useCrmAction,
  useCrmLoad,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export const CAPTURE_MODES = [
  { id: 'off', label: 'Off' },
  { id: 'on_reply', label: 'When someone responds' },
  { id: 'on_outreach', label: 'When you reach out (Default)' },
  { id: 'always', label: 'Always' },
] as const;

const CAPTURE_MODE_OPTIONS: readonly CrmSelectOption[] = CAPTURE_MODES.map((m) => ({
  value: m.id,
  label: m.label,
}));

const DEFAULT_MODE = 'on_outreach';

export function formatCaptureModeLabel(mode: string): string {
  return CAPTURE_MODES.find((m) => m.id === mode)?.label ?? formatHumanLabel(mode, 'Not set');
}

const BUILT_IN_EXCLUSIONS = [
  { slug: 'cold_sales_pitches', label: 'Cold sales pitches' },
  { slug: 'mass_advertising', label: 'Mass advertising' },
  { slug: 'promotional_events', label: 'Promotional events' },
  { slug: 'personal', label: 'Personal' },
  { slug: 'automated_noise', label: 'Automated noise' },
];

// The same tokens and limits as the formula parser in crates/crm-kernel.
const TOKEN_RE = /\s*(?:(\d[\d.]*)|([A-Za-z_][\w.]*)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(==|!=|>=|<=|&&|\|\||[-+*/(),<>!=]))/y;
const MAX_TOKENS = 160;
const MAX_NESTING = 16;
const BINARY = new Set(['+', '-', '*', '/', '=', '==', '!=', '>', '>=', '<', '<=', '&&', '||', 'and', 'or']);
const UNARY = new Set(['-', '!', 'not']);

/** Checks the shape of a formula while the user types. The server still checks fields, functions, and types. */
export function validateFormulaSyntaxPreview(expr: string): { ok: boolean; message: string } {
  const fail = (message: string) => ({ ok: false, message });
  const source = expr.trim();
  if (!source) return fail('Enter an expression.');

  const tokens: Array<{ text: string; kind: 'value' | 'name' | 'op' }> = [];
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < source.length) {
    const at = TOKEN_RE.lastIndex;
    const match = TOKEN_RE.exec(source);
    if (!match) {
      const char = source.slice(at).trimStart()[0]!;
      return fail(char === '"' || char === "'" ? 'Close the quoted text.' : `Unexpected character "${char}".`);
    }
    const [, number, word, text, op] = match;
    if (number && !/^\d+(\.\d*)?$/.test(number)) return fail(`"${number}" is not a valid number.`);
    if (word && ['and', 'or', 'not'].includes(word.toLowerCase())) tokens.push({ text: word.toLowerCase(), kind: 'op' });
    else if (word) tokens.push({ text: word, kind: 'name' });
    else tokens.push({ text: (number ?? text ?? op)!, kind: op ? 'op' : 'value' });
  }
  if (tokens.length > MAX_TOKENS) return fail('This expression is too long.');

  /** One entry per open parenthesis. Only function calls may contain commas. */
  const open: Array<'call' | 'group'> = [];
  let needsValue = true;
  for (const [i, token] of tokens.entries()) {
    const previous = tokens[i - 1];
    if (token.text === '(' && token.kind === 'op') {
      const isCall = previous?.kind === 'name';
      if (!needsValue && !isCall) return fail('Add an operator before "(".');
      open.push(isCall ? 'call' : 'group');
      if (open.length > MAX_NESTING) return fail('This expression is nested too deeply.');
      needsValue = true;
    } else if (token.text === ')' && token.kind === 'op') {
      const emptyCall = open.at(-1) === 'call' && previous?.kind === 'op' && previous.text === '(';
      if (open.length === 0) return fail('Remove the extra ")".');
      if (needsValue && !emptyCall) return fail('Add a value before ")".');
      open.pop();
      needsValue = false;
    } else if (token.kind !== 'op') {
      if (!needsValue) return fail(`Add an operator before ${token.text}.`);
      needsValue = false;
    } else if (token.text === ',') {
      if (needsValue || open.at(-1) !== 'call') return fail('Unexpected comma.');
      needsValue = true;
    } else if (needsValue) {
      if (!UNARY.has(token.text)) return fail(`Add a value before ${token.text}.`);
    } else {
      if (!BINARY.has(token.text)) return fail(`Unexpected ${token.text}.`);
      needsValue = true;
    }
  }
  if (needsValue) return fail('The expression is incomplete.');
  if (open.length > 0) return fail('Add the missing ")".');
  return { ok: true, message: 'Syntax looks valid. Fields and functions are checked when you save.' };
}

export function CaptureRulesStudioPanel() {
  return (
    <div className="crm-section">
      <CapturePolicySection />
      <QuarantineSection />
      <RulesAndFormulasSection />
    </div>
  );
}

interface ExclusionCategory {
  slug: string;
  label: string;
  enabled: boolean;
  custom: boolean;
}

interface CapturePolicy {
  mode: string;
  categories: ExclusionCategory[];
}

const slugify = (label: string) => label.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');

/** Categories can be slugs, which are on, or objects with an `enabled` flag. */
function parseCapturePolicy(json: JsonObject): CapturePolicy {
  const policy = { ...json, ...asObject(json.policy) };
  const raw = policy.exclusion_categories;
  const saved = (Array.isArray(raw) ? raw : []).map((value) => {
    const row = typeof value === 'string' ? { slug: value } : asObject(value);
    const slug = asText(row.slug, row.id);
    return { slug, label: asText((row as JsonObject).label, (row as JsonObject).name) || formatHumanLabel(slug), enabled: (row as JsonObject).enabled !== false };
  });
  return {
    mode: asText(policy.mode, policy.capture_mode) || DEFAULT_MODE,
    categories: [
      ...BUILT_IN_EXCLUSIONS.map((c) => ({
        ...c,
        // Without a saved list, every built-in exclusion starts on.
        enabled: Array.isArray(raw) ? saved.some((s) => s.slug === c.slug && s.enabled) : true,
        custom: false,
      })),
      ...saved.filter((s) => s.slug && !BUILT_IN_EXCLUSIONS.some((c) => c.slug === s.slug)).map((s) => ({ ...s, custom: true })),
    ],
  };
}

function CapturePolicySection() {
  const { data: policy, setData: setPolicy, loadError, reload } = useCrmLoad('capture/policy', parseCapturePolicy);
  const { busy, error, notice, run } = useCrmAction();
  const [customLabel, setCustomLabel] = useState('');
  const customSlug = slugify(customLabel);
  const duplicate = policy?.categories.some((c) => c.slug === customSlug) ?? false;
  const policyMode = policy?.mode;
  const modeOptions = useMemo<readonly CrmSelectOption[]>(() => {
    if (!policyMode || CAPTURE_MODES.some((m) => m.id === policyMode)) return CAPTURE_MODE_OPTIONS;
    return [{ value: policyMode, label: formatCaptureModeLabel(policyMode) }, ...CAPTURE_MODE_OPTIONS];
  }, [policyMode]);

  const addCustom = (e: FormEvent) => {
    e.preventDefault();
    if (!policy || !customSlug || duplicate) return;
    setPolicy({ ...policy, categories: [...policy.categories, { slug: customSlug, label: customLabel.trim(), enabled: true, custom: true }] });
    setCustomLabel('');
  };

  const save = (current: CapturePolicy) =>
    run('save', async () => {
      await crmSend('capture/policy', 'PUT', {
        mode: current.mode,
        exclusion_categories: current.categories.map(({ slug, label, enabled, custom }) => ({ slug, label, enabled, is_custom: custom })),
      });
      return 'Capture policy saved.';
    });

  return (
    <section className="crm-card" style={CARD} aria-label="Mailbox auto-capture policy">
      <PanelHeading icon={<Mail size={16} aria-hidden="true" />} title="Mailbox Auto-Capture" />
      <PanelStatus loading={!policy} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {policy && (
        <div className="crm-form-panel">
          <div style={{ maxWidth: '22rem' }}>
            <Field label="Create contacts from email" htmlFor="capture-policy-mode">
              <CrmSelect
                id="capture-policy-mode"
                ariaLabel="Create contacts from email"
                value={policy.mode}
                options={modeOptions}
                disabled={busy !== null}
                onChange={(mode) => setPolicy({ ...policy, mode })}
              />
            </Field>
          </div>
          <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }} disabled={busy !== null}>
            <legend className="crm-form-label" style={{ padding: 0, marginBottom: '0.5rem' }}>Never capture</legend>
            <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))', alignItems: 'center' }}>
              {policy.categories.map((c) => (
                <div key={c.slug} style={{ ...WRAP_ROW, flexWrap: 'nowrap' }}>
                  <label className="crm-checkbox-label" style={{ minWidth: 0 }}>
                    <input
                      type="checkbox"
                      checked={c.enabled}
                      onChange={(e) =>
                        setPolicy({ ...policy, categories: policy.categories.map((x) => (x.slug === c.slug ? { ...x, enabled: e.target.checked } : x)) })
                      }
                    />
                    <span style={{ minWidth: 0 }}>{c.label}</span>
                  </label>
                  {c.custom && (
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      aria-label={`Remove ${c.label}`}
                      onClick={() => setPolicy({ ...policy, categories: policy.categories.filter((x) => x.slug !== c.slug) })}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </fieldset>
          <form onSubmit={addCustom} className="crm-form-grid" style={{ gridTemplateColumns: 'minmax(min(100%, 12rem), 22rem) auto', justifyContent: 'start' }}>
            <Field label="Custom exclusion category" htmlFor="capture-custom-exclusion">
              <input
                id="capture-custom-exclusion"
                className="crm-input"
                aria-label="Custom exclusion"
                placeholder="Recruiting outreach"
                value={customLabel}
                onChange={(e) => setCustomLabel(e.target.value)}
              />
            </Field>
            <button type="submit" className="crm-btn" disabled={busy !== null || !customSlug || duplicate}>
              <Plus size={13} aria-hidden="true" /> Add Custom Exclusion
            </button>
            {duplicate && <span className="crm-dim" role="status" style={{ gridColumn: '1 / -1' }}>That category already exists.</span>}
          </form>
          <div className="crm-form-footer">
            <span className="crm-dim">Excluded messages stay out of your CRM and remain recoverable below.</span>
            <button type="button" className="crm-btn crm-btn-primary" disabled={busy !== null} onClick={() => void save(policy)}>
              {busy ? 'Saving...' : 'Save Capture Policy'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

interface QuarantinedItem {
  id: string;
  kind: string;
  category: string;
  sender: string;
  subject: string;
  snippet: string;
  occurredAt: string;
}

function parseQuarantine(json: JsonObject): QuarantinedItem[] {
  return asRows(json.exclusions, json.items)
    .map((row) => ({
      id: asId(row.id),
      kind: asText(row.source_kind, row.kind),
      category: asText(row.category_label, row.category, row.category_slug),
      sender: asText(row.sender, row.sender_email, row.from_email) || 'Unknown sender',
      subject: asText(row.subject, row.title),
      snippet: asText(row.snippet, row.source_snippet),
      occurredAt: asText(row.occurred_at, row.excluded_at, row.created_at),
    }))
    .filter((i) => i.id);
}

function QuarantineSection() {
  const { data: items, loadError, reload } = useCrmLoad('capture/exclusions', parseQuarantine);
  const { busy, error, notice, run } = useCrmAction();

  const restore = (item: QuarantinedItem) =>
    run(item.id, async () => {
      await crmRequest(`capture/exclusions/${encodeURIComponent(item.id)}/restore`, 'POST');
      await reload();
      return `Restored activity from ${item.sender}.`;
    });

  return (
    <section className="crm-card" style={CARD} aria-label="Excluded activity">
      <PanelHeading icon={<Archive size={16} aria-hidden="true" />} title="Excluded Activity" />
      <PanelStatus loading={!items} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {items?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No emails or meetings have been excluded.</p>}
      {items && items.length > 0 && (
        <ul style={LIST}>
          {items.map((item) => (
            <li key={item.id} style={ROW}>
              <div style={SPREAD_ROW}>
                <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{item.sender}</strong>
                <div style={WRAP_ROW}>
                  {item.kind && <span className="crm-pill">{formatHumanLabel(item.kind)}</span>}
                  <span className="crm-pill crm-pill-warn" style={WRAP_PILL}>
                    {BUILT_IN_EXCLUSIONS.find((c) => c.slug === item.category)?.label ?? formatHumanLabel(item.category, 'Excluded')}
                  </span>
                </div>
              </div>
              {item.subject && <div style={{ fontSize: '0.8125rem' }}>{item.subject}</div>}
              {item.snippet && <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>{item.snippet}</p>}
              <div style={WRAP_ROW}>
                <button type="button" className="crm-btn crm-btn-sm" aria-label={`Restore activity from ${item.sender} to CRM`} disabled={busy !== null} onClick={() => void restore(item)}>
                  <RotateCcw size={12} aria-hidden="true" /> {busy === item.id ? 'Restoring...' : 'Restore to CRM'}
                </button>
                {item.occurredAt && <span className="crm-dim">{formatRelativeTime(item.occurredAt)}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const OBJECTS = ['deal', 'company', 'person'];
const OBJECT_OPTIONS: readonly CrmSelectOption[] = OBJECTS.map((o) => ({
  value: o,
  label: formatHumanLabel(o),
}));
const OUTPUT_TYPES = ['number', 'currency', 'text', 'boolean'];
const OUTPUT_TYPE_OPTIONS: readonly CrmSelectOption[] = OUTPUT_TYPES.map((t) => ({
  value: t,
  label: formatHumanLabel(t),
}));
const FORMULA_EXAMPLES = ['ROUND(amount_cents / 100, 2)', 'SUM(deals.amount_cents)'];

interface ValidationRule {
  id: string;
  objectSlug: string;
  name: string;
  triggerStage: string;
  requirements: string[];
}

interface FormulaField {
  id: string;
  objectSlug: string;
  slug: string;
  label: string;
  outputType: string;
  expression: string;
}

const plural = (count: number, one: string, many: string) => `At least ${count} ${count === 1 ? one : many}`;

function parseRules(json: JsonObject): ValidationRule[] {
  return asRows(json.rules, json.validation_rules, json.items)
    .map((row) => {
      const fields = (Array.isArray(row.required_fields) ? row.required_fields : []).map(String);
      const people = Number(row.min_linked_people) || 0;
      const documents = Number(row.min_documents) || 0;
      return {
        id: asId(row.id),
        objectSlug: asText(row.object_slug),
        name: asText(row.name) || 'Unnamed rule',
        triggerStage: asText(row.trigger_stage),
        requirements: [
          ...fields.map((f) => `${formatHumanLabel(f)} required`),
          ...(people > 0 ? [plural(people, 'linked person', 'linked people')] : []),
          ...(documents > 0 ? [plural(documents, 'document', 'documents')] : []),
        ],
      };
    })
    .filter((r) => r.id);
}

function parseFormulas(json: JsonObject): FormulaField[] {
  return asRows(json.formula_fields, json.fields, json.items)
    .map((row) => ({
      id: asId(row.id),
      objectSlug: asText(row.object_slug),
      slug: asText(row.slug),
      label: asText(row.label, row.slug),
      outputType: asText(row.output_type),
      expression: asText(row.expression, row.expr),
    }))
    .filter((f) => f.id);
}

function ObjectSelect({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field label="Object" htmlFor={id}>
      <CrmSelect
        id={id}
        ariaLabel="Object"
        value={value}
        options={OBJECT_OPTIONS}
        disabled={disabled}
        onChange={onChange}
      />
    </Field>
  );
}

function RulesAndFormulasSection() {
  return (
    <section className="crm-card" style={{ ...CARD, gap: '1.25rem' }} aria-label="Validation rules and formula fields">
      <PanelHeading icon={<Sigma size={16} aria-hidden="true" />} title="Validation Rules & Formula Fields" />
      <ValidationRules />
      <FormulaFields />
    </section>
  );
}

const SUBHEADING = { margin: 0, fontSize: '0.875rem', fontWeight: 600 };
const EMPTY_RULE = { objectSlug: 'deal', name: '', triggerStage: '', requiredFields: '', minPeople: '0', minDocuments: '0' };

function ValidationRules() {
  const { data: rules, loadError, reload } = useCrmLoad('validation-rules', parseRules);
  const { busy, error, notice, run } = useCrmAction();
  const [draft, setDraft] = useState<typeof EMPTY_RULE | null>(null);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const saved = await run('add', async () => {
      const requiredFields = [...new Set(draft.requiredFields.split(',').map((f) => f.trim()).filter(Boolean))];
      const minPeople = Number(draft.minPeople) || 0;
      const minDocuments = Number(draft.minDocuments) || 0;
      if (requiredFields.length === 0 && minPeople === 0 && minDocuments === 0) {
        throw new Error('Add a required field, linked person, or document.');
      }
      const name = draft.name.trim();
      await crmRequest('validation-rules', 'POST', {
        object_slug: draft.objectSlug,
        name,
        trigger_stage: draft.triggerStage.trim() || null,
        required_fields: requiredFields,
        min_linked_people: minPeople,
        min_documents: minDocuments,
      });
      await reload();
      return `Added ${name}.`;
    });
    if (saved) setDraft(null);
  };

  const remove = (rule: ValidationRule) =>
    run(rule.id, async () => {
      await crmSend(`validation-rules/${encodeURIComponent(rule.id)}`, 'DELETE');
      await reload();
      return `Deleted ${rule.name}.`;
    });

  return (
    <div className="crm-section">
      <div style={SPREAD_ROW}>
        <h3 style={SUBHEADING}>Validation rules</h3>
        <button type="button" className="crm-btn crm-btn-sm" aria-expanded={draft !== null} disabled={busy !== null} onClick={() => setDraft(draft ? null : EMPTY_RULE)}>
          {draft ? 'Cancel' : <><Plus size={13} aria-hidden="true" /> Add Validation Rule</>}
        </button>
      </div>
      <PanelStatus loading={!rules} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {draft && (
        <form onSubmit={(e) => void add(e)} className="crm-form-panel" aria-label="Add validation rule">
          <div className="crm-form-grid">
            <ObjectSelect id="val-rule-object" value={draft.objectSlug} disabled={busy !== null} onChange={(objectSlug) => setDraft({ ...draft, objectSlug })} />
            <Field label="Name" htmlFor="val-rule-name">
              <input id="val-rule-name" className="crm-input" required placeholder="Proposal readiness" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </Field>
            <Field label="Trigger stage (blank for any)" htmlFor="val-rule-stage">
              <input id="val-rule-stage" className="crm-input" placeholder="proposal" value={draft.triggerStage} onChange={(e) => setDraft({ ...draft, triggerStage: e.target.value })} />
            </Field>
            <Field label="Required fields, comma-separated" htmlFor="val-rule-fields">
              <input
                id="val-rule-fields"
                className="crm-input crm-mono"
                placeholder="amount_cents, close_date"
                value={draft.requiredFields}
                onChange={(e) => setDraft({ ...draft, requiredFields: e.target.value })}
              />
            </Field>
            <Field label="Minimum linked people" htmlFor="val-rule-people">
              <input id="val-rule-people" className="crm-input crm-num" type="number" min={0} step={1} value={draft.minPeople} onChange={(e) => setDraft({ ...draft, minPeople: e.target.value })} />
            </Field>
            <Field label="Minimum documents" htmlFor="val-rule-docs">
              <input id="val-rule-docs" className="crm-input crm-num" type="number" min={0} step={1} value={draft.minDocuments} onChange={(e) => setDraft({ ...draft, minDocuments: e.target.value })} />
            </Field>
          </div>
          <div className="crm-form-footer">
            <span className="crm-dim">Specify at least one required field, linked person, or document.</span>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !draft.name.trim()}>
              {busy === 'add' ? 'Saving...' : 'Save rule'}
            </button>
          </div>
        </form>
      )}
      {rules?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No validation rules yet.</p>}
      {rules && rules.length > 0 && (
        <ul style={LIST}>
          {rules.map((rule) => (
            <li key={rule.id} style={ROW}>
              <div style={SPREAD_ROW}>
                <div style={WRAP_ROW}>
                  <span className="crm-pill">{formatHumanLabel(rule.objectSlug)}</span>
                  <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{rule.name}</strong>
                </div>
                <ConfirmButton label="Delete" subject={rule.name} disabled={busy !== null} onConfirm={() => void remove(rule)} />
              </div>
              <div className="crm-dim">
                {[rule.triggerStage ? `On entering ${formatHumanLabel(rule.triggerStage)}` : 'At any stage', ...rule.requirements].join(' · ')}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const EMPTY_FORMULA = { objectSlug: 'deal', slug: '', label: '', outputType: 'number', expression: '' };

function FormulaFields() {
  const { data: fields, loadError, reload } = useCrmLoad('formula-fields', parseFormulas);
  const { busy, error, notice, run } = useCrmAction();
  const [draft, setDraft] = useState<typeof EMPTY_FORMULA | null>(null);
  const check = validateFormulaSyntaxPreview(draft?.expression ?? '');

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !check.ok) return;
    const saved = await run('add', async () => {
      const label = draft.label.trim();
      await crmRequest('formula-fields', 'POST', {
        object_slug: draft.objectSlug,
        slug: draft.slug.trim(),
        label,
        output_type: draft.outputType,
        expression: draft.expression.trim(),
      });
      await reload();
      return `Added ${label}.`;
    });
    if (saved) setDraft(null);
  };

  const remove = (field: FormulaField) =>
    run(field.id, async () => {
      await crmSend(`formula-fields/${encodeURIComponent(field.id)}`, 'DELETE');
      await reload();
      return `Deleted ${field.label}.`;
    });

  return (
    <div className="crm-section">
      <div style={SPREAD_ROW}>
        <h3 style={SUBHEADING}>Formula fields</h3>
        <button type="button" className="crm-btn crm-btn-sm" aria-expanded={draft !== null} disabled={busy !== null} onClick={() => setDraft(draft ? null : EMPTY_FORMULA)}>
          {draft ? 'Cancel' : <><Plus size={13} aria-hidden="true" /> Add Formula Field</>}
        </button>
      </div>
      <PanelStatus loading={!fields} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {draft && (
        <form onSubmit={(e) => void add(e)} className="crm-form-panel" aria-label="Add formula field">
          <div className="crm-form-grid">
            <ObjectSelect id="formula-object" value={draft.objectSlug} disabled={busy !== null} onChange={(objectSlug) => setDraft({ ...draft, objectSlug })} />
            <Field label="Label" htmlFor="formula-label">
              <input id="formula-label" className="crm-input" required placeholder="Deal value" value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
            </Field>
            <Field label="Slug" htmlFor="formula-slug">
              <input
                id="formula-slug"
                className="crm-input crm-mono"
                required
                pattern="[a-z][a-z0-9_]*"
                title="Lowercase letters, numbers, and underscores"
                placeholder="deal_value"
                value={draft.slug}
                onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
              />
            </Field>
            <Field label="Output type" htmlFor="formula-output-type">
              <CrmSelect
                id="formula-output-type"
                ariaLabel="Output type"
                value={draft.outputType}
                options={OUTPUT_TYPE_OPTIONS}
                disabled={busy !== null}
                onChange={(outputType) => setDraft({ ...draft, outputType })}
              />
            </Field>
          </div>
          <Field label="Expression" htmlFor="formula-expression">
            <input
              id="formula-expression"
              className="crm-input crm-mono"
              spellCheck={false}
              autoComplete="off"
              value={draft.expression}
              onChange={(e) => setDraft({ ...draft, expression: e.target.value })}
            />
          </Field>
          <div style={WRAP_ROW} role="group" aria-label="Example expressions">
            {FORMULA_EXAMPLES.map((expression) => (
              <button key={expression} type="button" className="crm-chip crm-mono" style={{ ...WRAP_PILL, textAlign: 'left', cursor: 'pointer' }} onClick={() => setDraft({ ...draft, expression })}>
                {expression}
              </button>
            ))}
          </div>
          <div className="crm-form-footer">
            {draft.expression.trim() ? (
              <div role="status" style={{ fontSize: '0.75rem', color: check.ok ? 'var(--ds-success)' : 'var(--ds-warning)' }}>{check.message}</div>
            ) : (
              <span className="crm-dim">Computed safely on read using the kernel formula evaluator.</span>
            )}
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !check.ok || !draft.label.trim() || !draft.slug.trim()}>
              {busy === 'add' ? 'Saving...' : 'Save formula field'}
            </button>
          </div>
        </form>
      )}
      {fields?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No formula fields yet.</p>}
      {fields && fields.length > 0 && (
        <ul style={LIST}>
          {fields.map((field) => (
            <li key={field.id} style={ROW}>
              <div style={SPREAD_ROW}>
                <div style={WRAP_ROW}>
                  <span className="crm-pill">{formatHumanLabel(field.objectSlug)}</span>
                  <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{field.label}</strong>
                  {field.outputType && <span className="crm-dim">{formatHumanLabel(field.outputType)}</span>}
                </div>
                <ConfirmButton label="Delete" subject={field.label} disabled={busy !== null} onConfirm={() => void remove(field)} />
              </div>
              <code className="crm-mono" style={{ fontSize: '0.75rem' }}>{field.slug} = {field.expression}</code>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
