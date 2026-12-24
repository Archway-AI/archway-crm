'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, ListOrdered, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

export interface SequenceStepDraft {
  /** NaN while the field is empty. */
  delay_days: number;
  subject: string;
  body_template: string;
  variant_b_subject?: string;
  variant_b_body?: string;
}

interface EmailTrackingStat {
  template_slug: string;
  variant_key: 'A' | 'B';
  sent: number;
  opens: number;
  clicks: number;
  replies: number;
  bounces: number;
  open_rate_pct: number;
  click_rate_pct: number;
  reply_rate_pct: number;
}

export interface SequenceDraft {
  name: string;
  slug: string;
  description: string;
  stop_on_reply: boolean;
  stop_on_deal_close: boolean;
  steps: SequenceStepDraft[];
}

interface SequenceTemplate {
  slug: string;
  name: string;
  description: string | null;
  status: 'active' | 'paused' | 'archived';
  steps_json: Array<SequenceStepDraft & { step_number: number }>;
  stop_on_reply: boolean;
  stop_on_deal_close: boolean;
  metrics?: { enrolled: number; active: number; replied: number; opted_out: number; reply_rate_bps: number };
}

type LoadState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; templates: SequenceTemplate[] };

const MAX_STEPS = 10;
const VARIABLES = ['{{first_name}}', '{{company_name}}'];

export const STARTER_B2B_SEQUENCE_STEPS: ReadonlyArray<SequenceStepDraft & { step_number: number }> = [
  {
    step_number: 1,
    delay_days: 0,
    subject: 'Next steps for {{company_name}}',
    body_template:
      'Hi {{first_name}},\n\nThanks for your time. Based on what you shared about {{company_name}}, I can put together a short plan with pricing and timing.\n\nWho else should review it?',
  },
  {
    step_number: 2,
    delay_days: 3,
    subject: 'A question about {{company_name}}',
    body_template:
      'Hi {{first_name}},\n\nWhat would need to be true for {{company_name}} to move ahead this quarter? If it is easier to talk it through, send me a time that works.',
  },
  {
    step_number: 3,
    delay_days: 7,
    subject: 'Should I close the loop?',
    body_template:
      'Hi {{first_name}},\n\nI have not heard back, so I will assume the timing is not right for {{company_name}}. Reply any time and I will pick this up again.',
  },
];

/** Enrollment only accepts underscores, so the generated slug never contains a hyphen. */
export function slugifySequenceName(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+/, '');
  const prefixed = cleaned && !/^[a-z]/.test(cleaned) ? `s_${cleaned}` : cleaned;
  return prefixed.slice(0, 63).replace(/_+$/, '');
}

/** Errors are keyed by field: `name`, `slug`, `description`, `steps`, or `steps.<index>.<field>`. */
export function validateSequenceDraft(
  draft: SequenceDraft,
  existingSlugs: readonly string[] = [],
): { valid: boolean; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const text = (key: string, label: string, value: string, max: number, required = true) => {
    const length = value.trim().length;
    if (required && length === 0) errors[key] = `${label} is required.`;
    else if (length > max) errors[key] = `${label} must be at most ${max} characters.`;
  };

  text('name', 'Name', draft.name, 160);
  text('description', 'Description', draft.description, 1000, false);
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(draft.slug)) {
    errors.slug = 'Use 2 to 63 lowercase letters, digits, or underscores, starting with a letter.';
  } else if (existingSlugs.includes(draft.slug)) {
    errors.slug = 'A sequence with this slug already exists.';
  }
  if (draft.steps.length < 1 || draft.steps.length > MAX_STEPS) {
    errors.steps = `Add between 1 and ${MAX_STEPS} steps.`;
  }
  draft.steps.forEach((step, idx) => {
    if (!Number.isInteger(step.delay_days) || step.delay_days < 0 || step.delay_days > 90) {
      errors[`steps.${idx}.delay_days`] = 'Use a whole number from 0 to 90.';
    }
    text(`steps.${idx}.subject`, 'Subject', step.subject, 200);
    text(`steps.${idx}.body_template`, 'Body', step.body_template, 8000);
  });
  return { valid: Object.keys(errors).length === 0, errors };
}

type KeyedStep = SequenceStepDraft & { key: number };
type BuilderDraft = Omit<SequenceDraft, 'steps'> & { steps: KeyedStep[] };

let nextStepKey = 0;
const keyed = ({ delay_days, subject, body_template }: SequenceStepDraft): KeyedStep => ({
  key: nextStepKey++,
  delay_days,
  subject,
  body_template,
});
const blankDraft = (): BuilderDraft => ({
  name: '',
  slug: '',
  description: '',
  stop_on_reply: true,
  stop_on_deal_close: true,
  steps: [keyed({ delay_days: 0, subject: '', body_template: '' })],
});

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init).catch(() => null);
  if (!res) throw new Error('Could not reach the CRM. Check your connection and try again.');
  const json = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: { message?: string } }) | null;
  if (!res.ok || !json?.ok) throw new Error(json?.error?.message ?? `Request failed (${res.status}).`);
  return json;
}

const ROW = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' } as const;
const FIELD_GRID = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))',
  gap: '0.625rem',
} as const;
const FULL_WIDTH = { width: '100%', minWidth: 0, boxSizing: 'border-box' } as const;

/** `onEnrolled` runs after a sequence is saved, so the host can refresh what reps can enroll into. */
export function SequenceTemplatesPanel({ onEnrolled }: { onEnrolled?: () => void }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [builderOpen, setBuilderOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);
  const [trackingStats, setTrackingStats] = useState<EmailTrackingStat[] | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const loadTrackingStats = async () => {
    setLoadingStats(true);
    try {
      const json = await requestJson<{ stats?: EmailTrackingStat[] }>('/api/crm/email-tracking/stats');
      setTrackingStats(Array.isArray(json.stats) ? json.stats : []);
    } catch {
      setTrackingStats([]);
    } finally {
      setLoadingStats(false);
    }
  };

  const load = useCallback(async () => {
    try {
      const { templates } = await requestJson<{ templates?: SequenceTemplate[] }>('/api/crm/sequence-templates');
      setState({ status: 'ready', templates: templates ?? [] });
    } catch {
      setState({ status: 'error' });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDelete = async (template: SequenceTemplate) => {
    if (!window.confirm(`Delete the "${template.name}" sequence? People already enrolled keep their remaining steps.`)) return;
    setDeletingSlug(template.slug);
    setFailure(null);
    setNotice(null);
    try {
      await requestJson(`/api/crm/sequence-templates/${encodeURIComponent(template.slug)}`, { method: 'DELETE' });
      setState((prev) =>
        prev.status === 'ready'
          ? { status: 'ready', templates: prev.templates.filter((t) => t.slug !== template.slug) }
          : prev,
      );
      setNotice(`Deleted "${template.name}".`);
    } catch (err) {
      setFailure((err as Error).message);
    } finally {
      setDeletingSlug(null);
    }
  };

  const templates = state.status === 'ready' ? state.templates : [];

  return (
    <section className="crm-card" aria-label="Sequence templates" aria-busy={state.status === 'loading'}>
      <div style={{ ...ROW, justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <ListOrdered size={16} /> Sequence Templates
        </h2>
        <div style={ROW}>
          <button
            type="button"
            className="crm-btn crm-btn-secondary crm-btn-sm"
            disabled={loadingStats}
            onClick={() => void loadTrackingStats()}
          >
            <RefreshCw size={12} /> {loadingStats ? 'Loading stats...' : 'A/B Open & Click Stats'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            aria-expanded={builderOpen}
            onClick={() => setBuilderOpen((open) => !open)}
          >
            {builderOpen ? <ChevronUp size={12} /> : <Plus size={12} />} New Sequence Template
          </button>
        </div>
      </div>

      {notice && (
        <div className="crm-subtle-banner" role="status" style={{ borderColor: 'var(--ds-success)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{notice}</span>
        </div>
      )}
      {failure && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{failure}</span>
        </div>
      )}

      {trackingStats && (
        <div style={{ padding: '0.625rem 0.75rem', border: '1px solid var(--ds-line)', borderRadius: '0.5rem', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.375rem' }}>
          <div style={{ fontSize: '0.75rem', fontWeight: 600 }}>Opt-In A/B Email Engagement Stats</div>
          {trackingStats.length === 0 ? (
            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>No tracked open or click events recorded yet. Enable opt-in tracking on a connected mailbox to measure A/B lift.</span>
          ) : (
            <div className="crm-table-wrap">
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>Template</th>
                    <th>Variant</th>
                    <th style={{ textAlign: 'right' }}>Sent</th>
                    <th style={{ textAlign: 'right' }}>Open %</th>
                    <th style={{ textAlign: 'right' }}>Click %</th>
                    <th style={{ textAlign: 'right' }}>Reply %</th>
                    <th style={{ textAlign: 'right' }}>Bounces</th>
                  </tr>
                </thead>
                <tbody>
                  {trackingStats.map((st) => (
                    <tr key={`${st.template_slug}:${st.variant_key}`}>
                      <td className="crm-mono">{st.template_slug}</td>
                      <td><span className="crm-pill">{st.variant_key}</span></td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.sent}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.open_rate_pct}%</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.click_rate_pct}%</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.reply_rate_pct}%</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.bounces}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Hidden rather than unmounted, so collapsing the builder keeps the draft. */}
      <div hidden={!builderOpen}>
        <SequenceBuilder
          existingSlugs={templates.map((t) => t.slug)}
          onSaved={(name) => {
            setBuilderOpen(false);
            setFailure(null);
            setNotice(`Saved "${name}".`);
            void load();
            onEnrolled?.();
          }}
        />
      </div>

      {state.status === 'loading' && (
        <p className="crm-muted" style={{ margin: 0 }}>
          Loading sequences...
        </p>
      )}
      {state.status === 'error' && (
        <div className="crm-subtle-banner" role="alert">
          <span>Could not load sequence templates.</span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void load()}>
            <RefreshCw size={11} /> Retry
          </button>
        </div>
      )}
      {state.status === 'ready' && templates.length === 0 && (
        <p className="crm-muted" style={{ margin: 0 }}>
          No sequences yet. Create one to reuse the same follow-up steps across deals.
        </p>
      )}
      {templates.length > 0 && (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: '0.875rem' }}>
          {templates.map((template) => (
            <SequenceTemplateItem
              key={template.slug}
              template={template}
              deleting={deletingSlug === template.slug}
              onDelete={() => void handleDelete(template)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function SequenceTemplateItem({
  template,
  deleting,
  onDelete,
}: {
  template: SequenceTemplate;
  deleting: boolean;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const stepsId = useId();
  const { metrics, steps_json: steps } = template;
  const stats: Array<[string, string]> = [
    ['Enrolled', String(metrics?.enrolled ?? 0)],
    ['Active', String(metrics?.active ?? 0)],
    ['Replied', String(metrics?.replied ?? 0)],
    ['Opted Out', String(metrics?.opted_out ?? 0)],
    ['Reply %', `${((metrics?.reply_rate_bps ?? 0) / 100).toFixed(1)}%`],
  ];

  return (
    <li style={{ display: 'grid', gap: '0.625rem', minWidth: 0, paddingTop: '0.875rem', borderTop: '1px solid var(--ds-line)' }}>
      <div style={ROW}>
        <strong style={{ fontSize: '0.875rem', overflowWrap: 'anywhere' }}>{template.name}</strong>
        <span className="crm-pill">
          {steps.length} step{steps.length === 1 ? '' : 's'}
        </span>
        {template.stop_on_reply && <span className="crm-pill crm-pill-ok">Stop on Reply</span>}
        {template.stop_on_deal_close && <span className="crm-pill">Stop on Deal Close</span>}
        {template.status !== 'active' && (
          <span className="crm-pill crm-pill-warn">{formatHumanLabel(template.status)}</span>
        )}
      </div>
      <span className="crm-dim crm-mono" style={{ overflowWrap: 'anywhere' }}>{template.slug}</span>
      {template.description && (
        <span className="crm-muted" style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{template.description}</span>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(5rem, 1fr))', gap: '0.75rem' }}>
        {stats.map(([label, value]) => (
          <div key={label} style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <span className="crm-kpi-label">{label}</span>
            <span className="crm-kpi-value" style={{ fontSize: '1rem' }}>{value}</span>
          </div>
        ))}
      </div>

      <div style={ROW}>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          aria-expanded={expanded}
          aria-controls={stepsId}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />} {expanded ? 'Hide Steps' : 'Expand Steps'}
        </button>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          style={{ color: 'var(--ds-danger)' }}
          aria-label={`Delete ${template.name}`}
          disabled={deleting}
          onClick={onDelete}
        >
          <Trash2 size={12} /> {deleting ? 'Deleting...' : 'Delete'}
        </button>
      </div>

      <ol id={stepsId} hidden={!expanded} style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {steps.map((step) => (
          <li key={step.step_number} style={{ display: 'grid', gap: '0.25rem', minWidth: 0, padding: '0.625rem 0' }}>
            <span className="crm-dim">
              Step {step.step_number} · {describeDelay(step.delay_days, step.step_number === 1)}
            </span>
            <strong style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{step.subject}</strong>
            <span className="crm-muted" style={{ fontSize: '0.8125rem', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {step.body_template}
            </span>
          </li>
        ))}
      </ol>
    </li>
  );
}

function describeDelay(days: number, first: boolean): string {
  if (days === 0) return first ? 'Sends on enrollment' : 'Same day as the previous step';
  return `${days} day${days === 1 ? '' : 's'} after ${first ? 'enrollment' : 'the previous step'}`;
}

function Labeled({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <label style={{ display: 'grid', alignContent: 'start', gap: '0.25rem', minWidth: 0 }}>
      <span className="crm-kpi-label">{label}</span>
      {children}
      {error && <span style={{ color: 'var(--ds-danger)', fontSize: '0.75rem' }}>{error}</span>}
    </label>
  );
}

function SequenceBuilder({ existingSlugs, onSaved }: { existingSlugs: string[]; onSaved: (name: string) => void }) {
  const [draft, setDraft] = useState<BuilderDraft>(blankDraft);
  const [slugEdited, setSlugEdited] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const check = validateSequenceDraft(draft, existingSlugs);
  const errors = showErrors ? check.errors : {};

  const update = (patch: Partial<BuilderDraft>) => setDraft((prev) => ({ ...prev, ...patch }));
  const rename = (name: string) => update({ name, ...(slugEdited ? {} : { slug: slugifySequenceName(name) }) });
  const updateStep = (key: number, patch: Partial<SequenceStepDraft>) =>
    setDraft((prev) => ({ ...prev, steps: prev.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)) }));

  const loadPreset = () => {
    const hasText = draft.steps.some((s) => s.subject.trim() || s.body_template.trim());
    if (hasText && !window.confirm('Replace your current steps with the 3-step preset?')) return;
    update({ steps: STARTER_B2B_SEQUENCE_STEPS.map(keyed) });
    if (!draft.name.trim()) rename('3-Step B2B Follow-Up');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    setShowErrors(true);
    if (!check.valid) return;
    setSaving(true);
    try {
      const name = draft.name.trim();
      await requestJson('/api/crm/sequence-templates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: draft.slug,
          name,
          description: draft.description.trim() || null,
          stop_on_reply: draft.stop_on_reply,
          stop_on_deal_close: draft.stop_on_deal_close,
          steps: draft.steps.map(({ delay_days, subject, body_template }, idx) => ({
            step_number: idx + 1,
            delay_days,
            subject: subject.trim(),
            body_template: body_template.trim(),
          })),
        }),
      });
      setDraft(blankDraft());
      setSlugEdited(false);
      setShowErrors(false);
      onSaved(name);
    } catch (err) {
      setFailure((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label="New sequence template"
      style={{ display: 'grid', gap: '0.875rem', minWidth: 0, paddingTop: '0.875rem', borderTop: '1px solid var(--ds-line)' }}
    >
      <button type="button" className="crm-btn crm-btn-sm" style={{ justifySelf: 'start' }} disabled={saving} onClick={loadPreset}>
        <Sparkles size={12} /> Load 3-Step B2B Follow-Up Preset
      </button>

      <div style={FIELD_GRID}>
        <Labeled label="Name" error={errors.name}>
          <input
            className="crm-input"
            style={FULL_WIDTH}
            value={draft.name}
            aria-invalid={Boolean(errors.name)}
            onChange={(e) => rename(e.target.value)}
          />
        </Labeled>
        <Labeled label="Slug" error={errors.slug}>
          <input
            className="crm-input crm-mono"
            style={FULL_WIDTH}
            value={draft.slug}
            aria-invalid={Boolean(errors.slug)}
            onChange={(e) => {
              setSlugEdited(e.target.value !== '');
              update({ slug: e.target.value });
            }}
          />
        </Labeled>
      </div>
      <Labeled label="Description (optional)" error={errors.description}>
        <input
          className="crm-input"
          style={FULL_WIDTH}
          value={draft.description}
          aria-invalid={Boolean(errors.description)}
          onChange={(e) => update({ description: e.target.value })}
        />
      </Labeled>

      <div style={{ ...ROW, gap: '0.5rem 1.25rem', fontSize: '0.8125rem' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <input type="checkbox" checked={draft.stop_on_reply} onChange={(e) => update({ stop_on_reply: e.target.checked })} />
          Stop on reply
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <input
            type="checkbox"
            checked={draft.stop_on_deal_close}
            onChange={(e) => update({ stop_on_deal_close: e.target.checked })}
          />
          Stop on deal close
        </label>
      </div>

      {draft.steps.map((step, idx) => (
        <StepEditor
          key={step.key}
          number={idx + 1}
          step={step}
          errors={{
            delay_days: errors[`steps.${idx}.delay_days`],
            subject: errors[`steps.${idx}.subject`],
            body_template: errors[`steps.${idx}.body_template`],
          }}
          onChange={(patch) => updateStep(step.key, patch)}
          onRemove={
            draft.steps.length > 1 ? () => update({ steps: draft.steps.filter((s) => s.key !== step.key) }) : undefined
          }
        />
      ))}

      {(failure || errors.steps) && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{failure ?? errors.steps}</span>
        </div>
      )}

      <div style={ROW}>
        <button
          type="button"
          className="crm-btn"
          disabled={saving || draft.steps.length >= MAX_STEPS}
          onClick={() => update({ steps: [...draft.steps, keyed({ delay_days: 3, subject: '', body_template: '' })] })}
        >
          <Plus size={13} /> Add Step
        </button>
        <button type="submit" className="crm-btn crm-btn-primary" disabled={saving}>
          {saving ? 'Saving...' : 'Save Sequence'}
        </button>
      </div>
    </form>
  );
}

function StepEditor({
  number,
  step,
  errors,
  onChange,
  onRemove,
}: {
  number: number;
  step: SequenceStepDraft;
  errors: Partial<Record<keyof SequenceStepDraft, string>>;
  onChange: (patch: Partial<SequenceStepDraft>) => void;
  onRemove?: () => void;
}) {
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const insertVariable = (variable: string) => {
    const el = bodyRef.current;
    if (!el) return;
    const { selectionStart, selectionEnd, value } = el;
    onChange({ body_template: value.slice(0, selectionStart) + variable + value.slice(selectionEnd) });
    const caret = selectionStart + variable.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  return (
    <fieldset
      style={{
        display: 'grid',
        gap: '0.625rem',
        minWidth: 0,
        margin: 0,
        padding: '0.75rem',
        border: '1px solid var(--ds-line)',
        borderRadius: 'var(--ds-radius-md)',
      }}
    >
      <legend style={{ padding: '0 0.25rem', fontSize: '0.8125rem', fontWeight: 600 }}>Step {number}</legend>
      <div style={{ display: 'grid', gridTemplateColumns: '5.5rem minmax(0, 1fr)', gap: '0.625rem' }}>
        <Labeled label="Delay days" error={errors.delay_days}>
          <input
            type="number"
            min={0}
            max={90}
            step={1}
            className="crm-input"
            style={FULL_WIDTH}
            value={Number.isNaN(step.delay_days) ? '' : step.delay_days}
            aria-invalid={Boolean(errors.delay_days)}
            onChange={(e) => onChange({ delay_days: e.target.valueAsNumber })}
          />
        </Labeled>
        <Labeled label="Subject" error={errors.subject}>
          <input
            className="crm-input"
            style={FULL_WIDTH}
            value={step.subject}
            aria-invalid={Boolean(errors.subject)}
            onChange={(e) => onChange({ subject: e.target.value })}
          />
        </Labeled>
      </div>
      <Labeled label="Body template" error={errors.body_template}>
        <textarea
          ref={bodyRef}
          className="crm-textarea"
          style={FULL_WIDTH}
          rows={5}
          value={step.body_template}
          aria-invalid={Boolean(errors.body_template)}
          onChange={(e) => onChange({ body_template: e.target.value })}
        />
      </Labeled>
      <details style={{ fontSize: '0.75rem' }}>
        <summary className="crm-dim" style={{ cursor: 'pointer' }}>Optional A/B Test Variant B</summary>
        <div style={{ display: 'grid', gap: '0.5rem', marginTop: '0.5rem' }}>
          <input
            className="crm-input"
            placeholder="Variant B subject line (optional)"
            value={step.variant_b_subject ?? ''}
            onChange={(e) => onChange({ variant_b_subject: e.target.value })}
          />
          <textarea
            className="crm-textarea"
            rows={3}
            placeholder="Variant B body template (optional)"
            value={step.variant_b_body ?? ''}
            onChange={(e) => onChange({ variant_b_body: e.target.value })}
          />
        </div>
      </details>
      <div style={ROW}>
        {VARIABLES.map((variable) => (
          <button
            key={variable}
            type="button"
            className="crm-chip crm-mono"
            style={{ cursor: 'pointer' }}
            aria-label={`Insert ${variable} into the step ${number} body`}
            onClick={() => insertVariable(variable)}
          >
            {variable}
          </button>
        ))}
        {onRemove && (
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            style={{ marginLeft: 'auto' }}
            aria-label={`Remove step ${number}`}
            onClick={onRemove}
          >
            <Trash2 size={12} /> Remove Step
          </button>
        )}
      </div>
    </fieldset>
  );
}
