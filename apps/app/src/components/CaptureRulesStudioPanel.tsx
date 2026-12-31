'use client';

import { evaluateFormulaField } from '@archwayai/crm-contracts';
import { Disclosure, Switch, RadioGroup } from '@archwayai/ui/ui';

import { useSettingsReview } from './SettingsReview';
import {PageActions} from '@archwayai/ui/frame';
import {Button, Card, CardHeader, CardTitle, CardDescription, DataTable} from '@archwayai/ui/ui';
import {SettingsName} from './SettingsRows';
import {SectionTabs, SettingsPanel} from './Settings';
import {mayLeaveDraft, useDraftNavigation} from '@/lib/draft-navigation';
import {RolesAndRulesPanel} from './RolesAndRulesPanel';
import {EnterpriseAdminPanel} from './EnterpriseAdminPanel';

import { useMemo, useState, type FormEvent } from 'react';
import { Archive, Mail, RotateCcw, Sigma, X } from 'lucide-react';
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
import { formatHumanLabel, formatShortDate } from '@/lib/format';

export const CAPTURE_MODES = [
  { id: 'on_outreach', label: 'When you write to someone' },
  { id: 'on_reply', label: 'When they answer' },
  { id: 'always', label: 'For every message' },
  { id: 'off', label: 'Never' },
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
  { slug: 'personal', label: 'Personal mail' },
  { slug: 'automated_noise', label: 'Automatic messages' },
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

export function CaptureRulesStudioPanel({initial = 'Mail and meetings'}:{initial?:string} = {}) {
  const [tab,setTab] = useState(initial);
  return <>
    <SectionTabs label="Rules" items={['Mail and meetings','Checks','When this happens','Who gets new leads']} value={tab} select={setTab}/>
    {tab === 'Mail and meetings' && <div className="crm-brand-review"><CapturePolicySection/><QuarantineSection/></div>}
    {tab === 'Checks' && <RulesAndFormulasSection/>}
    {tab === 'When this happens' && <RolesAndRulesPanel mode="rules"/>}
    {tab === 'Who gets new leads' && <EnterpriseAdminPanel routing deferLoad={false}/>}
  </>;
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

function activeAddresses(json: JsonObject) {
  return asRows(json.mailboxes).filter(row => row.status === 'active')
    .map(row => asText(row.email_address)).filter(Boolean);
}

function CapturePolicySection() {
  const mail = useCrmLoad('mailboxes', activeAddresses);
  const { data: original, loadError, reload } = useCrmLoad('capture/policy', parseCapturePolicy);
  const { busy, error, notice, run } = useCrmAction();
  const { review, dialog } = useSettingsReview();
  const [draftPolicy,setPolicy] = useState<CapturePolicy|null>(null);
  const policy = draftPolicy ?? original;
  const [addingGroup,setAddingGroup] = useState(false);
  const [customLabel, setCustomLabel] = useState('');
  const dirty = JSON.stringify(policy) !== JSON.stringify(original) || !!customLabel;
  useDraftNavigation(dirty);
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
    setAddingGroup(false);
  };

  const save = (current: CapturePolicy) =>
    run('save', async () => {
      await crmSend('capture/policy', 'PUT', {
        mode: current.mode,
        exclusion_categories: current.categories.map(({ slug, label, enabled, custom }) => ({ slug, label, enabled, is_custom: custom })),
      });
      setPolicy(null);
      await reload();
      return 'Capture policy saved.';
    });

  return (
    <section className="crm-setting-stack" aria-label="Mailbox auto-capture policy">
      {dialog}
      <PageActions title="Rules">

        <Button variant="ink" disabled={!policy || !!busy || !!customLabel || !dirty} onClick={async()=>{
          if (!policy) return;
          const excluded = policy.categories.filter(c => c.enabled).map(c => c.label);
          if (policy.mode === 'off' || await review('Turn on contact capture')([
            policy.mode === 'on_outreach' ? 'Add contacts from outgoing mail?' : 'Add contacts from mail automatically?',
            'CRM can create a person ' + formatCaptureModeLabel(policy.mode).toLowerCase() + '. Messages in excluded groups stay out.',
            'Mailbox · ' + (mail.data?.join(', ') || (mail.data ? 'None currently active' : 'Not known')),
            'Excluded · ' + (excluded.join(', ') || 'No groups excluded'),
          ].join('\n'))) void save(policy);
        }}>Save</Button>
      </PageActions>
      {mail.loadError && <p role="alert">Could not load mailbox names. <button onClick={() => void mail.reload()}>Try again</button></p>}
      <PanelStatus loading={!policy} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {policy && (
        <div className="crm-setting-stack">
          <section className="crm-card crm-mail-modes"><RadioGroup legend="Add contacts from mail" name="capture-mode" options={modeOptions}
            disabled={busy !== null} value={policy.mode} onValueChange={mode=>setPolicy({...policy,mode})}/>
          </section>
          <section className="crm-card crm-settings-rows crm-ruled-settings crm-exclusions">
            <div>
              <span>Never add<small>Left out mail can be brought back</small></span>
              <Button variant="secondary" aria-expanded={addingGroup} disabled={!!busy}
                onClick={()=>{if(!customLabel || mayLeaveDraft()){setCustomLabel('');setAddingGroup(!addingGroup)}}}>{addingGroup?'Close':'Add a group'}</Button>
            </div>
            {addingGroup && <form onSubmit={addCustom} className="crm-form-grid" style={{ gridTemplateColumns: 'minmax(min(100%, 12rem), 22rem) auto', justifyContent: 'start' }}>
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
              Add
            </button>
            {duplicate && <span className="crm-dim" role="status" style={{ gridColumn: '1 / -1' }}>That category already exists.</span>}
          </form>}
            {policy.categories.map(c=><div key={c.slug}>
              <span>{c.label}{c.custom && <small>Your own group</small>}</span>
              <span style={{display:'flex',gap:8,alignItems:'center'}}>
                {c.custom && <button aria-label={'Remove '+c.label} disabled={!!busy} onClick={()=>setPolicy({...policy,categories:policy.categories.filter(x=>x.slug!==c.slug)})}>Remove</button>}
                {!c.custom && <Switch aria-label={c.label} disabled={!!busy} checked={c.enabled}
                  onCheckedChange={checked=>setPolicy({...policy,categories:policy.categories.map(x=>x.slug===c.slug ? {...x,enabled:checked===true}:x)})}/>}
              </span>
            </div>)}
            {policy.categories.some(c=>c.custom) || dirty ? <details><summary>More</summary>
              {policy.categories.filter(c=>c.custom).map(c=><label key={c.slug}>{c.label}
                <Switch aria-label={c.label} disabled={!!busy} checked={c.enabled}
                  onCheckedChange={checked=>setPolicy({...policy,categories:policy.categories.map(x=>x.slug===c.slug ? {...x,enabled:checked===true}:x)})}/>
              </label>)}
        {dirty && <Button variant="secondary" onClick={()=>{setPolicy(null);setCustomLabel('');}}>Discard</Button>}
            </details> : null}
          </section>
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

  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay()+6)%7);
  const thisWeek = items?.filter(item=>Date.parse(item.occurredAt)>=monday.getTime()).length;
  const known = items && items.every(item=>Number.isFinite(Date.parse(item.occurredAt))) &&
    (items.length<50 || thisWeek!==items.length);
  return (
    <section className="crm-card crm-settings-rows crm-quarantine" aria-label="Excluded activity">
      <div><span>Left out lately<small>{known ? thisWeek : 'Not known'} this week</small></span></div>
      <PanelStatus loading={!items} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {items?.length === 0 && <p>No emails or meetings have been excluded.</p>}
      {items?.map(item=><div key={item.id}>
        <span style={{overflowWrap:'anywhere'}} title={item.subject || item.snippet}>{item.sender}
          <small>
            {item.kind && item.kind!=='email' && formatHumanLabel(item.kind)+' · '}
            {BUILT_IN_EXCLUSIONS.find(c=>c.slug===item.category || c.label.toLowerCase()===item.category.toLowerCase())?.label ?? (item.category || 'Excluded').replaceAll('_',' ')}
            {' · '}{Number.isFinite(Date.parse(item.occurredAt)) ? formatShortDate(item.occurredAt) : 'Not known'}
          </small>
        </span>
        <Button variant="secondary" aria-label={`Restore activity from ${item.sender} to CRM`} disabled={busy!==null} onClick={()=>void restore(item)}>
          {busy===item.id ? 'Restoring…' : 'Bring back'}
        </Button>
      </div>)}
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
      const requirements = asObject(row.requirements_json);
      const fields = (Array.isArray(requirements.required_fields) ? requirements.required_fields : []).map(String);
      const people = Number(requirements.min_linked_people) || 0;
      const documents = Number(requirements.min_documents) || 0;
      return {
        id: asId(row.id),
        objectSlug: asText(row.object_slug),
        name: asText(row.name) || 'Unnamed rule',
        triggerStage: asText(asObject(row.conditions_json).stage_slug),
        requirements: [
          ...fields.map(f => f === 'amount_cents' ? 'Amount' : f === 'close_date' ? 'Close date' : formatHumanLabel(f)),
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
    <Field label="Record type" htmlFor={id}>
      <CrmSelect
        id={id}
        ariaLabel="Record type"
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
    <section className="crm-setting-stack crm-validation-checks" aria-label="Validation rules and formula fields">

      <ValidationRules />
      <small>A deal cannot move to the stage until the check passes. The person sees what is missing.</small>
    </section>
  );
}

const EMPTY_RULE = { objectSlug: 'deal', name: '', triggerStage: '', requiredFields: '', minPeople: '0', minDocuments: '0' };

function RuleChoice({id, label, options, value, change, customLabel}: {
  id: string; label: string; options: CrmSelectOption[]; value: string;
  change: (value: string) => void; customLabel: string;
}) {
  const [custom, setCustom] = useState(false);
  const manual = custom || !options.some(option => option.value === value);
  return <Field label={label} htmlFor={id}>
    <CrmSelect id={id} ariaLabel={label} value={manual ? '__custom' : value}
      options={[...options, {value:'__custom', label:customLabel}]}
      onChange={next => {
        setCustom(next === '__custom');
        if (next !== '__custom') change(next);
      }}/>
    {manual && <input className="crm-input" aria-label={customLabel} placeholder={customLabel}
      value={value} onChange={event => change(event.target.value)}/>}
  </Field>;
}

function ValidationRules() {
  const {review,dialog} = useSettingsReview();
  const { data: rules, loadError, reload } = useCrmLoad('validation-rules', parseRules);
  const { busy, error, notice, run } = useCrmAction();
  const [draft, setDraft] = useState<typeof EMPTY_RULE | null>(null);
  useDraftNavigation(!!draft);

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
      if (!await review('Save check')([
        'Add this check?', name,
        'Records must pass this check before saving.', 'Record type · '+formatHumanLabel(draft.objectSlug),
        'When · '+(draft.triggerStage.trim() || 'Any stage'),
        'Required · '+(requiredFields.join(', ') || 'None'),
        'Minimum linked people · '+minPeople, 'Minimum documents · '+minDocuments,
      ].join('\n'))) throw new Error('Check not saved.');
      await crmRequest('validation-rules', 'POST', {
        object_slug: draft.objectSlug,
        name,
        conditions: draft.triggerStage.trim() ? {stage_slug:draft.triggerStage.trim()} : {},
        requirements: {required_fields:requiredFields, min_linked_people:minPeople, min_documents:minDocuments},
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
      {dialog}
      <PageActions title="Rules">
        <Button variant="ink" disabled={!!draft || busy !== null} onClick={()=>setDraft(EMPTY_RULE)}>Add a check</Button>
      </PageActions>
      <PanelStatus loading={!rules} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {draft && (
        <SettingsPanel inlineActions stackActions hideCancel title="Add a check" busy={!!busy} dirty={JSON.stringify(draft) !== JSON.stringify(EMPTY_RULE)}
          submit={add} error={error} action="Review check" close={() => setDraft(null)}>
          <div className="crm-form-grid">
            <ObjectSelect id="val-rule-object" value={draft.objectSlug} disabled={busy !== null} onChange={(objectSlug) => setDraft({ ...draft, objectSlug })} />
            <RuleChoice id="val-rule-stage" label="When" customLabel="Other stage" value={draft.triggerStage}
              change={triggerStage => setDraft({...draft,triggerStage})}
              options={[{value:'',label:'Any stage'}, ...Array.from(new Set(['proposal','closed_won',
                ...(rules ?? []).map(rule => rule.triggerStage).filter(Boolean)]))
                .map(value => ({value,label:value === 'closed_won' ? 'Closed won' : formatHumanLabel(value)}))]}/>
            <RuleChoice id="val-rule-fields" label="Required" customLabel="Other fields, separated by commas"
              value={draft.requiredFields} change={requiredFields => setDraft({...draft,requiredFields})}
              options={[{value:'',label:'None'}, ...(draft.objectSlug === 'deal'
                ? [{value:'amount_cents',label:'Amount'},{value:'close_date',label:'Close date'}] : [])]}/>
            <Field label="Message" htmlFor="val-rule-name">
              <input id="val-rule-name" className="crm-input" required placeholder="Add a purchase order number." value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </Field>
            <details onInvalidCapture={event=>{event.currentTarget.open=true}}><summary>More</summary>
            <Field label="Minimum linked people" htmlFor="val-rule-people">
              <input id="val-rule-people" className="crm-input crm-num" type="number" min={0} step={1} value={draft.minPeople} onChange={(e) => setDraft({ ...draft, minPeople: e.target.value })} />
            </Field>
            <Field label="Minimum documents" htmlFor="val-rule-docs">
              <input id="val-rule-docs" className="crm-input crm-num" type="number" min={0} step={1} value={draft.minDocuments} onChange={(e) => setDraft({ ...draft, minDocuments: e.target.value })} />
            </Field>
            </details>
          </div>
          {!draft.requiredFields && !Number(draft.minPeople) && !Number(draft.minDocuments) &&
            <p className="crm-help">Specify at least one required field, linked person, or document.</p>}
        </SettingsPanel>
      )}
      {rules?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No validation rules yet.</p>}
      {rules && rules.length > 0 && (
        <DataTable label="Checks" rows={rules} rowId={rule => rule.id} columns={[
          {id:'name', label:'Check', width:'39%', phone:'primary', cell:r=><><SettingsName name={r.name}/>
            {r.objectSlug !== 'deal' && <small className="crm-dim">{formatHumanLabel(r.objectSlug)}</small>}</>},
          {id:'stage', label:'At stage', width:'17%', phone:'secondary', cell:r=>r.triggerStage ? formatHumanLabel(r.triggerStage) : 'Any stage'},
          {id:'requirements', label:'Needs', phone:'value', cell:r=>r.requirements.map((text, i) => i ? text.replace(/^(At least|Close date|Amount)/, word => word.toLowerCase()) : text).join(', ') || '—'},
        ]} rowActions={r => <ConfirmButton label="Delete" subject={r.name} disabled={!!busy} onConfirm={()=>void remove(r)}/>}/>
      )}
    </div>
  );
}

const EMPTY_FORMULA = { objectSlug: 'deal', slug: '', label: '', outputType: 'number', expression: '' };

export function FormulaFields() {
  const { data: fields, loadError, reload } = useCrmLoad('formula-fields', parseFormulas);
  const { busy, error, notice, run } = useCrmAction();
  const [draft, setDraft] = useState<typeof EMPTY_FORMULA | null>(null);
  useDraftNavigation(!!draft);
  const check = validateFormulaSyntaxPreview(draft?.expression ?? '');

  const slug = draft?.slug.trim() || draft?.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '') || '';
  const [editingExpression, setEditingExpression] = useState(false);
  const expression = draft?.expression ?? '';
  const labels = new Map([['amount', 'Amount'], ['amount_cents', 'Amount in cents'], ['shops', 'Number of shops']]);
  const displayExpression = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[a-zA-Z_][\w.]*|[*/]/g,
    token => token === '/' ? '÷' : token === '*' ? '×' : labels.get(token) ?? token);
  const sample = check.ok && draft ? evaluateFormulaField(draft.expression, {
    record: { amount: 4360, amount_cents: 436000, shops: 2 },
  }) : null;
  const preview = sample?.ok && sample.value != null
    ? String(typeof sample.value === 'number' ? sample.value.toLocaleString('en-US') : sample.value)
    : 'Not known';
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !check.ok || !slug) return;
    const saved = await run('add', async () => {
      const label = draft.label.trim();
      await crmRequest('formula-fields', 'POST', {
        object_slug: draft.objectSlug,
        slug,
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
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <div>
          <CardTitle>Calculated fields</CardTitle>
          <CardDescription>Worked out each time a record is read</CardDescription>
        </div>
        <Button variant="secondary" aria-expanded={draft !== null} disabled={busy !== null} onClick={() => setDraft(draft ? null : EMPTY_FORMULA)}>
          {draft ? 'Cancel' : 'Add'}
        </Button>
      </CardHeader>
      <PanelStatus loading={!fields} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {draft && (
        <Card style={{maxWidth:450}}>
        <form onSubmit={(e) => void add(e)} className="crm-setting-stack" style={{padding:'12px 16px',gap:10}} aria-label="Add formula field">
            <ObjectSelect id="formula-object" value={draft.objectSlug} disabled={busy !== null} onChange={(objectSlug) => setDraft({ ...draft, objectSlug })} />
            <Field label="Result" htmlFor="formula-label">
              <input id="formula-label" className="crm-input" required placeholder="Deal value" value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
            </Field>
          <Field label="Calculation" htmlFor="formula-expression">
            <input
              id="formula-expression"
              className="crm-input"
              spellCheck={false}
              autoComplete="off"
              value={editingExpression || !check.ok ? expression : displayExpression}
              onFocus={() => setEditingExpression(true)}
              onBlur={() => setEditingExpression(false)}
              onChange={(e) => setDraft({ ...draft, expression: e.target.value })}
            />
          </Field>
          <p className="crm-help" role="status">
            {!check.ok ? check.message : sample && !sample.ok ? sample.error : <>Preview for sample · {/^amount\s*\/\s*shops$/.test(expression.trim()) ? '$' + preview + ' per shop' : preview}</>}
          </p>
          {!slug && draft.label.trim() && <p role="alert">Enter a short name in More.</p>}
          <Button type="submit" variant="ink" disabled={busy !== null || !check.ok || !draft.label.trim() || !slug}>
            {busy === 'add' ? 'Saving…' : 'Save calculation'}
          </Button>
          <Disclosure summary="More" openOnError>
            <p className="crm-help">Sample values · amount = 4360, amount_cents = 436000, shops = 2</p>
            <Field label="Short name" htmlFor="formula-slug">
              <input
                id="formula-slug" aria-invalid={!!draft.label.trim() && !slug}
                className="crm-input crm-mono"
                pattern="[a-z][a-z0-9_]*"
                title="Lowercase letters, numbers, and underscores"
                placeholder={slug || "deal_value"}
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
            <div style={WRAP_ROW} role="group" aria-label="Example expressions">
            {FORMULA_EXAMPLES.map((expression) => (
              <button key={expression} type="button" className="crm-chip crm-mono" style={{ ...WRAP_PILL, textAlign: 'left', cursor: 'pointer' }} onClick={() => setDraft({ ...draft, expression })}>
                {expression}
              </button>
            ))}
          </div>
          </Disclosure>
        </form>
        </Card>
      )}
      {fields?.length === 0 && <p className="crm-help" style={{ padding: 16 }}>No formula fields yet.</p>}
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
              <Disclosure summary="For developers"><code className="crm-mono">{field.slug} = {field.expression}</code></Disclosure>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
