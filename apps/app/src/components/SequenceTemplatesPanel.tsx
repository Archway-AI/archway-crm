'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, ListOrdered, Mail, Pause, Play, Plus, RefreshCw, Square, StepForward, Trash2, ListPlus } from 'lucide-react';
import { slugify } from '@archwayai/crm-contracts';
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

interface SequenceOutboundStatus {
  automated_outbound_interlocked?: boolean;
  outbound_simulated?: boolean;
  previewMode?: boolean;
}

type LoadState = { status: 'loading' } | { status: 'error' } |
  ({ status: 'ready'; templates: SequenceTemplate[] } & SequenceOutboundStatus);

export function SequenceOutboundNotice(props: SequenceOutboundStatus) {
  const preview = props.previewMode || props.outbound_simulated;
  if (!preview && !props.automated_outbound_interlocked) return null;
  return (
    <div className="crm-subtle-banner" role="status">
      <Pause size={14} aria-hidden="true" />
      <span>
        {preview
          ? 'Preview mode. The enrollments and outbound messages shown here are simulated.'
          : 'Automated outreach is paused. You can still edit sequence templates and draft messages. New enrollments and automatic sends are on hold.'}
      </span>
    </div>
  );
}

const MAX_STEPS = 10;
const VARIABLES = ['{{first_name}}', '{{company_name}}', '{{company}}', '{{title}}'];

const SAMPLE_RECIPIENT = {
  full_name: 'Maya Chen',
  first_name: 'Maya',
  company: 'Northstar Roasters',
  company_name: 'Northstar Roasters',
  title: 'VP of Wholesale Buying',
  email: 'maya@northstarroasters.com',
} as const;

const TOKEN_PATTERN = /(\{\{\s*(?:first_name|company_name|company|title)\s*\}\})/gi;

function renderInterpolatedText(template: string, emptyFallback: string): ReactNode {
  if (!template.trim()) {
    return <span className="crm-dim">{emptyFallback}</span>;
  }
  const parts = template.split(TOKEN_PATTERN);
  return parts.map((part, idx) => {
    const match = /^\{\{\s*(first_name|company_name|company|title)\s*\}\}$/i.exec(part);
    if (!match) return <span key={idx}>{part}</span>;
    const key = match[1]!.toLowerCase() as 'first_name' | 'company_name' | 'company' | 'title';
    const value = SAMPLE_RECIPIENT[key];
    return (
      <span
        key={idx}
        title={part}
        style={{
          display: 'inline',
          padding: '0.0625rem 0.3125rem',
          borderRadius: '4px',
          backgroundColor: 'color-mix(in srgb, var(--ds-info) 15%, var(--ds-card))',
          color: 'var(--ds-info)',
          fontWeight: 600,
        }}
      >
        {value}
      </span>
    );
  });
}

function formatWaitConnector(delayDays: number): string {
  const safe = Number.isFinite(delayDays) && delayDays >= 0 ? Math.trunc(delayDays) : 0;
  if (safe === 0) return 'Wait 0 days, same day';
  return `Wait ${safe} ${safe === 1 ? 'day' : 'days'}`;
}

function SequenceTimelineStepper({
  steps,
  activeIndex,
  onSelect,
  stepHasError,
}: {
  steps: ReadonlyArray<{ delay_days: number; subject: string }>;
  activeIndex: number;
  onSelect: (index: number) => void;
  stepHasError?: (index: number) => boolean;
}) {
  return (
    <div className="crm-seq-timeline" role="tablist" aria-label="Sequence steps">
      {steps.map((step, idx) => {
        const isActive = idx === activeIndex;
        const hasError = stepHasError ? stepHasError(idx) : false;
        const title = step.subject.trim() || 'Untitled subject';
        return (
          <div key={idx}>
            {idx > 0 && (
              <div className="crm-seq-wait" aria-hidden="true">
                <span>⏱ {formatWaitConnector(step.delay_days)}</span>
              </div>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              className="crm-seq-step-btn"
              data-active={isActive ? 'true' : undefined}
              style={hasError ? { borderColor: 'var(--ds-danger)' } : undefined}
              onClick={() => onSelect(idx)}
            >
              <span
                className="crm-pastel-tag crm-num"
                data-tone={hasError ? 'rose' : isActive ? 'blue' : 'slate'}
                style={{ flexShrink: 0, fontWeight: 600 }}
              >
                {idx + 1}
              </span>
              <span style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: 1 }}>
                <span
                  style={{
                    fontWeight: isActive ? 600 : 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  Step {idx + 1}: {title}
                </span>
                <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                  {describeDelay(Number.isFinite(step.delay_days) ? step.delay_days : 0, idx === 0)}
                </span>
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

function RecipientPreviewCard({
  stepNumber,
  step,
}: {
  stepNumber: number;
  step: SequenceStepDraft;
}) {
  const [variant, setVariant] = useState<'A' | 'B'>('A');
  const hasVariantB = Boolean(step.variant_b_subject?.trim() || step.variant_b_body?.trim());
  const activeVariant = hasVariantB ? variant : 'A';
  const subjectText =
    activeVariant === 'B' && step.variant_b_subject?.trim() ? step.variant_b_subject : step.subject;
  const bodyText =
    activeVariant === 'B' && step.variant_b_body?.trim() ? step.variant_b_body : step.body_template;

  return (
    <div
      style={{
        border: '1px solid var(--ds-line)',
        borderRadius: 'var(--ds-radius-md)',
        backgroundColor: 'var(--ds-card)',
        overflow: 'hidden',
        display: 'grid',
      }}
      aria-label={`Recipient preview for Step ${stepNumber}`}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
          padding: '0.625rem 0.875rem',
          borderBottom: '1px solid var(--ds-line)',
          backgroundColor: 'var(--ds-subtle)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
          <span
            className="crm-brand-avatar"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--ds-info) 16%, var(--ds-card))',
              color: 'var(--ds-info)',
            }}
            aria-hidden="true"
          >
            MC
          </span>
          <div style={{ display: 'grid', minWidth: 0 }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600 }}>
              {SAMPLE_RECIPIENT.full_name}, {SAMPLE_RECIPIENT.company}
            </span>
            <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
              {SAMPLE_RECIPIENT.title}, {SAMPLE_RECIPIENT.email}
            </span>
          </div>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
          <span className="crm-pastel-tag" data-tone="emerald">
            Recipient Preview
          </span>
          {hasVariantB && (
            <>
              <button
                type="button"
                className="crm-chip-toggle"
                data-active={activeVariant === 'A' ? 'true' : undefined}
                onClick={() => setVariant('A')}
              >
                Variant A
              </button>
              <button
                type="button"
                className="crm-chip-toggle"
                data-active={activeVariant === 'B' ? 'true' : undefined}
                onClick={() => setVariant('B')}
              >
                Variant B
              </button>
            </>
          )}
        </div>
      </div>

      <div style={{ padding: '0.875rem', display: 'grid', gap: '0.625rem', minWidth: 0 }}>
        <div style={{ display: 'grid', gap: '0.1875rem', paddingBottom: '0.625rem', borderBottom: '1px solid var(--ds-line)' }}>
          <span className="crm-kpi-label">Step {stepNumber} subject</span>
          <div style={{ fontSize: '0.875rem', fontWeight: 600, overflowWrap: 'anywhere' }}>
            {renderInterpolatedText(subjectText, 'Enter a subject line to preview...')}
          </div>
        </div>
        <div
          style={{
            fontSize: '0.8125rem',
            lineHeight: 1.6,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            color: 'var(--ds-foreground)',
          }}
        >
          {renderInterpolatedText(bodyText, 'Write a message body using {{first_name}}, {{company}}, or {{title}} to preview live personalization...')}
        </div>
      </div>
    </div>
  );
}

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

export const VERTICAL_SEQUENCE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  defaultName: string;
  description: string;
  steps: ReadonlyArray<SequenceStepDraft>;
}> = [
  {
    id: 'saas_demo',
    label: 'SaaS Demo Follow-Up (A/B)',
    defaultName: 'SaaS Demo Follow-Up',
    description: '3-step SaaS inbound demo conversion cadence with A/B subject tests. Auto-pauses on reply or booked call.',
    steps: [
      {
        delay_days: 0,
        subject: 'Tailored walkthrough for {{company_name}}',
        variant_b_subject: '{{first_name}}, quick setup idea for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nSaw your team at {{company_name}} exploring workflows on our site. Happy to share a 20-minute live walkthrough tailored to your stack and security requirements.\n\nDoes tomorrow afternoon work, or would a quick loom preview be easier?',
      },
      {
        delay_days: 3,
        subject: 'Security, SSO & rollout timeline for {{company_name}}',
        variant_b_subject: 'How similar teams rolled out in week 1',
        body_template:
          'Hi {{first_name}},\n\nMost teams we work with ask about migration speed, SOC 2 documentation, and seat rollout first. I can send over our 1-page architecture brief if you want to share it with your team at {{company_name}}.',
      },
      {
        delay_days: 6,
        subject: 'Timing check for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nNo rush if priorities shifted this month at {{company_name}}. Should I leave this open for next quarter or close the loop for now?',
      },
    ],
  },
  {
    id: 'agency_audit',
    label: 'Agency Website Audit',
    defaultName: 'Agency Website Audit Outreach',
    description: '3-step consultative sequence for web, brand, and growth agencies following up on briefs or prospects.',
    steps: [
      {
        delay_days: 0,
        subject: '3 quick conversion wins I spotted on {{company_name}}',
        variant_b_subject: 'Quick teardown for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nI took a close look at the {{company_name}} site and noted three concrete improvements to capture more qualified demos without a full rebuild.\n\nHappy to walk through them on a 15-minute scoping call or send the bulleted notes over email.',
      },
      {
        delay_days: 4,
        subject: 'Re: scope & timeline options for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nIf you have a target launch window or fundraise milestone coming up for {{company_name}}, I can map out a fixed-scope sprint vs. monthly retainer breakdown so you have clear numbers.',
      },
      {
        delay_days: 8,
        subject: 'Wrapping up notes for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nI will pause follow-ups here so I do not crowd your inbox. Reply any time if a redesign or growth sprint comes back onto the roadmap for {{company_name}}.',
      },
    ],
  },
  {
    id: 'stalled_reengage',
    label: 'Stalled Deal Re-Engage',
    defaultName: 'Stalled Deal Re-Engagement',
    description: 'Gentle 3-step revival cadence for post-demo deals that went quiet.',
    steps: [
      {
        delay_days: 0,
        subject: 'Checking back in on {{company_name}}',
        variant_b_subject: 'Still evaluating options at {{company_name}}?',
        body_template:
          'Hi {{first_name}},\n\nHope the week is going well. Since we last spoke about {{company_name}}, has anything changed on scope, budget, or stakeholders?',
      },
      {
        delay_days: 5,
        subject: 'One-page summary for {{company_name}} leadership',
        body_template:
          'Hi {{first_name}},\n\nIf an internal summary with ROI, timeline, and pricing tiers would help align leadership at {{company_name}}, I can put one together in 10 minutes.',
      },
      {
        delay_days: 10,
        subject: 'Closing the file for now?',
        body_template:
          'Hi {{first_name}},\n\nI will assume priorities shifted for {{company_name}} this quarter and pause my notes. Reach out whenever it makes sense to pick back up.',
      },
    ],
  },
];

/** Enrollment only accepts underscores, so the generated slug never contains a hyphen. */
export function slugifySequenceName(name: string): string {
  return slugify(name, {
    prefix: 's',
    maxLength: 63,
    collapseUnderscores: true,
    trimTrailingAfterSlice: true,
  });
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
const keyed = ({ delay_days, subject, body_template, variant_b_subject, variant_b_body }: SequenceStepDraft): KeyedStep => ({
  key: nextStepKey++,
  delay_days,
  subject,
  body_template,
  variant_b_subject,
  variant_b_body,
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

interface CadenceRunItem {
  id: string;
  cadence_slug: string;
  mailbox_id: string;
  person_id: string;
  person_email?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  status: string;
  current_step?: number;
  current_step_idx?: number;
  steps_json?: Array<{ subject?: string }>;
  stopped_reason?: string | null;
  stop_reason?: string | null;
}

interface CadenceHealthView {
  total: number;
  active: number;
  paused: number;
  stopped_reply: number;
  stopped_deal_closed: number;
  stopped_consent: number;
  completed: number;
  reply_pause_rate_pct: number;
}

interface RotationMailboxView {
  id: string;
  email_address: string;
  provider?: string;
  status?: string;
  daily_send_cap?: number;
  sent_today?: number;
}

export function sequenceActionNotice(
  action: 'pause' | 'resume' | 'advance' | 'cancel',
  result: SequenceOutboundStatus & { outcome?: string },
) {
  if (result.previewMode || result.outbound_simulated) return 'Simulated action. No live sequence changed.';
  if (result.outcome === 'paused_outbound_interlock') return 'Automated outreach is paused. No email was sent.';
  if (action === 'advance') return result.outcome ? formatHumanLabel(result.outcome) : 'Evaluated sequence step.';
  return { pause: 'Paused sequence run.', resume: 'Resumed sequence run.', cancel: 'Cancelled sequence run.' }[action];
}

function ActiveCadenceRotationPanel({
  onChanged,
  onRunsLoaded,
  refreshSignal = 0,
}: {
  onChanged?: () => void;
  onRunsLoaded?: (count: number) => void;
  refreshSignal?: number;
}) {
  const [runs, setRuns] = useState<CadenceRunItem[]>([]);
  const [health, setHealth] = useState<CadenceHealthView | null>(null);
  const [mailboxes, setMailboxes] = useState<RotationMailboxView[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [runNotice, setRunNotice] = useState<string | null>(null);

  const loadRunsAndMailboxes = useCallback(async () => {
    setLoadingRuns(true);
    try {
      const [cadRes, mbRes] = await Promise.all([
        fetch('/api/crm/cadences').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/mailboxes').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      const nextRuns = Array.isArray(cadRes?.runs) ? (cadRes.runs as CadenceRunItem[]) : [];
      setRuns(nextRuns);
      onRunsLoaded?.(nextRuns.length);
      if (cadRes?.health) {
        setHealth(cadRes.health as CadenceHealthView);
      } else {
        const active = nextRuns.filter((r) => r.status === 'active').length;
        const stoppedReply = nextRuns.filter((r) => r.status === 'stopped_reply').length;
        setHealth({
          total: nextRuns.length,
          active,
          paused: nextRuns.filter((r) => r.status === 'paused').length,
          stopped_reply: stoppedReply,
          stopped_deal_closed: nextRuns.filter((r) => r.status === 'stopped_deal_closed').length,
          stopped_consent: nextRuns.filter((r) => r.status === 'stopped_consent').length,
          completed: nextRuns.filter((r) => r.status === 'completed').length,
          reply_pause_rate_pct: nextRuns.length > 0 ? Math.round((stoppedReply / nextRuns.length) * 1000) / 10 : 0,
        });
      }
      setMailboxes(Array.isArray(mbRes?.mailboxes) ? (mbRes.mailboxes as RotationMailboxView[]) : []);
    } finally {
      setLoadingRuns(false);
    }
  }, [onRunsLoaded]);

  useEffect(() => {
    void loadRunsAndMailboxes();
  }, [loadRunsAndMailboxes, refreshSignal]);

  const actOnRun = async (runId: string, action: 'pause' | 'resume' | 'advance' | 'cancel') => {
    setBusyRunId(`${runId}:${action}`);
    setRunNotice(null);
    try {
      const res = await fetch(`/api/crm/cadences/${encodeURIComponent(runId)}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const result = await res.json().catch(() => ({}));
        setRunNotice(sequenceActionNotice(action, result));
        await loadRunsAndMailboxes();
        onChanged?.();
      }
    } finally {
      setBusyRunId(null);
    }
  };

  const activeMailboxes = mailboxes.filter((m) => (m.status ?? 'active') === 'active');
  const remainingDailyCap = activeMailboxes.reduce(
    (sum, m) => sum + Math.max(0, Number(m.daily_send_cap ?? 100) - Number(m.sent_today ?? 0)),
    0,
  );
  const mailboxById = new Map(mailboxes.map((m) => [m.id, m.email_address]));

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '0.625rem',
        padding: '0.875rem',
        borderRadius: 'var(--ds-radius-sm)',
        border: '1px solid var(--ds-line)',
        backgroundColor: 'var(--ds-subtle)',
      }}
    >
      <div style={{ ...ROW, justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: '1 1 24rem' }}>
          <div style={ROW}>
            <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Mail size={14} style={{ color: 'var(--ds-brand)' }} />
              <span>Active Sequence Runs &amp; Multi-Inbox Rotation</span>
            </strong>
            <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.75rem' }}>
              Customer &amp; Support Guard
            </span>
          </div>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
            Round-robins outbound steps across connected work mailboxes with automatic stop on reply, opt-out, deal close, existing-customer conversion, and critical Helpdesk escalations.
          </span>
        </div>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          style={{ flexShrink: 0 }}
          disabled={loadingRuns}
          onClick={() => void loadRunsAndMailboxes()}
        >
          <RefreshCw size={12} /> {loadingRuns ? 'Refreshing...' : 'Refresh Runs'}
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr))', gap: '0.5rem' }}>
        <div style={{ padding: '0.625rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-card)', display: 'grid', gap: '0.125rem' }}>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Active Runs</span>
          <strong className="crm-num" style={{ fontSize: '1rem' }}>{health?.active ?? 0}</strong>
        </div>
        <div style={{ padding: '0.625rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-card)', display: 'grid', gap: '0.125rem' }}>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Auto-Paused on Reply</span>
          <strong className="crm-num" style={{ fontSize: '1rem', color: 'var(--ds-success)' }}>{health?.stopped_reply ?? 0}</strong>
        </div>
        <div style={{ padding: '0.625rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-card)', display: 'grid', gap: '0.125rem' }}>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Reply Pause Rate</span>
          <strong className="crm-num" style={{ fontSize: '1rem' }}>{health?.reply_pause_rate_pct ?? 0}%</strong>
        </div>
        <div style={{ padding: '0.625rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-card)', display: 'grid', gap: '0.125rem' }}>
          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Sender Pool Headroom</span>
          <strong className="crm-num" style={{ fontSize: '1rem', color: 'var(--ds-brand)' }}>
            {remainingDailyCap}{' '}
            <span style={{ fontSize: '0.75rem', fontWeight: 500 }}>
              ({activeMailboxes.length} {activeMailboxes.length === 1 ? 'inbox' : 'inboxes'})
            </span>
          </strong>
        </div>
      </div>

      {activeMailboxes.length > 0 && (
        <div style={ROW}>
          {activeMailboxes.slice(0, 6).map((mb) => (
            <span key={mb.id} className="crm-pill crm-num" style={{ fontSize: '0.75rem' }}>
              {mb.email_address}, {Number(mb.sent_today ?? 0)}/{Number(mb.daily_send_cap ?? 100)}
            </span>
          ))}
        </div>
      )}

      {runNotice && (
        <div className="crm-subtle-banner" role="status" style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}>
          <span>{runNotice}</span>
        </div>
      )}

      {runs.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          No contacts enrolled in sequences yet. Select contacts on People Directory or enroll below to start rotating sends.
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          {runs.slice(0, 8).map((run) => {
            const stepCount = Array.isArray(run.steps_json) ? run.steps_json.length : 0;
            const curStep = Number(run.current_step ?? run.current_step_idx ?? 0) + 1;
            const contactLabel =
              [run.first_name, run.last_name].filter(Boolean).join(' ').trim() || run.person_email || run.person_id;
            const senderEmail = mailboxById.get(run.mailbox_id);
            const reason = run.stopped_reason ?? run.stop_reason;
            const pillClass =
              run.status === 'stopped_reply'
                ? 'crm-pill crm-pill-ok'
                : run.status === 'active'
                  ? 'crm-pill crm-pill-agent'
                  : run.status === 'paused'
                    ? 'crm-pill crm-pill-warn'
                    : 'crm-pill';
            const reasonLower = (reason ?? '').toLowerCase();
            const statusText =
              run.status === 'stopped_reply'
                ? 'Auto-Paused on Reply'
                : run.status === 'stopped_deal_closed'
                  ? 'Stopped, deal closed'
                  : run.status === 'stopped_consent'
                    ? 'Stopped, opt-out'
                    : run.status === 'paused' && reasonLower.includes('existing customer')
                      ? 'Paused, existing customer'
                      : run.status === 'paused' && reasonLower.includes('support escalation')
                        ? 'Paused, support escalation'
                        : run.status === 'paused' && reasonLower.includes('outbound interlock')
                          ? 'Paused, outbound interlock'
                          : formatHumanLabel(run.status);

            return (
              <div
                key={run.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  padding: '0.5625rem 0.75rem',
                  borderRadius: '8px',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                }}
              >
                <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: '1 1 16rem' }}>
                  <div style={ROW}>
                    <strong style={{ fontSize: '0.8125rem' }}>{contactLabel}</strong>
                    <span className={pillClass}>{statusText}</span>
                    <span className="crm-pill crm-mono">{run.cadence_slug}</span>
                  </div>
                  <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                    Step {Math.min(curStep, Math.max(1, stepCount))} of {Math.max(1, stepCount)}
                    {senderEmail ? `, via ${senderEmail}` : ''}
                    {reason ? `, ${reason}` : ''}
                  </span>
                </div>
                <div style={ROW}>
                  {run.status === 'active' && (
                    <>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={busyRunId !== null}
                        onClick={() => void actOnRun(run.id, 'advance')}
                      >
                        <StepForward size={12} /> Advance
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={busyRunId !== null}
                        onClick={() => void actOnRun(run.id, 'pause')}
                      >
                        <Pause size={12} /> Pause
                      </button>
                    </>
                  )}
                  {run.status === 'paused' && (
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={busyRunId !== null}
                      onClick={() => void actOnRun(run.id, 'resume')}
                    >
                      <Play size={12} /> Resume
                    </button>
                  )}
                  {(run.status === 'active' || run.status === 'paused') && (
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      disabled={busyRunId !== null}
                      onClick={() => void actOnRun(run.id, 'cancel')}
                    >
                      <Square size={11} /> Stop
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** `onEnrolled` runs after a sequence is saved, so the host can refresh what reps can enroll into. */
export function SequenceTemplatesPanel({
  onEnrolled,
  onRunsLoaded,
  refreshSignal = 0,
}: {
  onEnrolled?: () => void;
  onRunsLoaded?: (count: number) => void;
  refreshSignal?: number;
}) {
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
      const result = await requestJson<SequenceOutboundStatus & { templates?: SequenceTemplate[] }>('/api/crm/sequence-templates');
      setState({
        status: 'ready',
        templates: result.templates ?? [],
        automated_outbound_interlocked: result.automated_outbound_interlocked,
        outbound_simulated: result.outbound_simulated,
        previewMode: result.previewMode,
      });
    } catch {
      setState({ status: 'error' });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const handleDelete = async (template: SequenceTemplate) => {
    if (!window.confirm(`Delete the "${template.name}" sequence? People already enrolled keep their remaining steps.`)) return;
    setDeletingSlug(template.slug);
    setFailure(null);
    setNotice(null);
    try {
      await requestJson(`/api/crm/sequence-templates/${encodeURIComponent(template.slug)}`, { method: 'DELETE' });
      setState((prev) =>
        prev.status === 'ready'
          ? { ...prev, templates: prev.templates.filter((t) => t.slug !== template.slug) }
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
            className="crm-btn crm-btn-sm"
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

      {state.status === 'ready' && <SequenceOutboundNotice {...state} />}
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

      <ActiveCadenceRotationPanel onChanged={onEnrolled} onRunsLoaded={onRunsLoaded} refreshSignal={refreshSignal} />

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
  const [selectedStepIdx, setSelectedStepIdx] = useState(0);
  const stepsId = useId();
  const { metrics, steps_json: steps } = template;
  const safeIdx = Math.min(selectedStepIdx, Math.max(0, steps.length - 1));
  const activeStep = steps[safeIdx];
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

      <div id={stepsId} hidden={!expanded}>
        {steps.length > 0 && activeStep && (
          <div className="crm-seq-split" style={{ paddingTop: '0.375rem' }}>
            <SequenceTimelineStepper
              steps={steps}
              activeIndex={safeIdx}
              onSelect={setSelectedStepIdx}
            />
            <div style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}>
              <RecipientPreviewCard key={activeStep.step_number} stepNumber={activeStep.step_number} step={activeStep} />
            </div>
          </div>
        )}
      </div>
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
  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [slugEdited, setSlugEdited] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const check = validateSequenceDraft(draft, existingSlugs);
  const errors = showErrors ? check.errors : {};
  const safeActiveIdx = Math.min(activeStepIdx, Math.max(0, draft.steps.length - 1));
  const activeStep = draft.steps[safeActiveIdx];

  const update = (patch: Partial<BuilderDraft>) => setDraft((prev) => ({ ...prev, ...patch }));
  const rename = (name: string) => update({ name, ...(slugEdited ? {} : { slug: slugifySequenceName(name) }) });
  const updateStep = (key: number, patch: Partial<SequenceStepDraft>) =>
    setDraft((prev) => ({ ...prev, steps: prev.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)) }));

  const loadPreset = () => {
    const hasText = draft.steps.some((s) => s.subject.trim() || s.body_template.trim());
    if (hasText && !window.confirm('Replace your current steps with the 3-step preset?')) return;
    update({ steps: STARTER_B2B_SEQUENCE_STEPS.map(keyed) });
    setActiveStepIdx(0);
    if (!draft.name.trim()) rename('3-Step B2B Follow-Up');
  };

  const loadVerticalPreset = (preset: (typeof VERTICAL_SEQUENCE_PRESETS)[number]) => {
    const hasText = draft.steps.some((s) => s.subject.trim() || s.body_template.trim());
    if (hasText && !window.confirm(`Replace your current steps with "${preset.defaultName}"?`)) return;
    update({
      steps: preset.steps.map(keyed),
      description: preset.description,
      ...(draft.name.trim() ? {} : { name: preset.defaultName, slug: slugEdited ? draft.slug : slugifySequenceName(preset.defaultName) }),
    });
    setActiveStepIdx(0);
  };

  const addStep = () => {
    const nextIdx = draft.steps.length;
    update({ steps: [...draft.steps, keyed({ delay_days: 3, subject: '', body_template: '' })] });
    setActiveStepIdx(nextIdx);
  };

  const removeStep = (key: number) => {
    update({ steps: draft.steps.filter((s) => s.key !== key) });
    setActiveStepIdx((idx) => Math.max(0, Math.min(idx, draft.steps.length - 2)));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    setShowErrors(true);
    if (!check.valid) {
      const firstBadStep = draft.steps.findIndex(
        (_, i) =>
          Boolean(check.errors[`steps.${i}.delay_days`]) ||
          Boolean(check.errors[`steps.${i}.subject`]) ||
          Boolean(check.errors[`steps.${i}.body_template`]),
      );
      if (firstBadStep >= 0) setActiveStepIdx(firstBadStep);
      return;
    }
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
          steps: draft.steps.map(({ delay_days, subject, body_template, variant_b_subject, variant_b_body }, idx) => ({
            step_number: idx + 1,
            delay_days,
            subject: subject.trim(),
            body_template: body_template.trim(),
            ...(variant_b_subject?.trim() ? { variant_b_subject: variant_b_subject.trim() } : {}),
            ...(variant_b_body?.trim() ? { variant_b_body: variant_b_body.trim() } : {}),
          })),
        }),
      });
      setDraft(blankDraft());
      setActiveStepIdx(0);
      setSlugEdited(false);
      setShowErrors(false);
      onSaved(name);
    } catch (err) {
      setFailure((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const stepHasError = (idx: number) =>
    Boolean(errors[`steps.${idx}.delay_days`] || errors[`steps.${idx}.subject`] || errors[`steps.${idx}.body_template`]);

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label="New sequence template"
      style={{ display: 'grid', gap: '0.875rem', minWidth: 0, paddingTop: '0.875rem', borderTop: '1px solid var(--ds-line)' }}
    >
      <div style={{ ...ROW, gap: '0.375rem' }}>
        <button type="button" className="crm-btn crm-btn-sm" disabled={saving} onClick={loadPreset}>
          <ListPlus size={12} /> Load 3-Step B2B Follow-Up Preset
        </button>
        {VERTICAL_SEQUENCE_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            disabled={saving}
            onClick={() => loadVerticalPreset(preset)}
          >
            <ListPlus size={12} /> {preset.label}
          </button>
        ))}
      </div>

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
        <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.75rem' }}>
          Auto-pauses on booked meeting
        </span>
      </div>

      <div className="crm-seq-split">
        <div style={{ display: 'grid', gap: '0.625rem', alignContent: 'start', minWidth: 0 }}>
          <SequenceTimelineStepper
            steps={draft.steps}
            activeIndex={safeActiveIdx}
            onSelect={setActiveStepIdx}
            stepHasError={stepHasError}
          />
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            style={{ justifySelf: 'start' }}
            disabled={saving || draft.steps.length >= MAX_STEPS}
            onClick={addStep}
          >
            <Plus size={13} /> Add Step
          </button>
        </div>

        <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
          {activeStep && (
            <>
              <RecipientPreviewCard key={activeStep.key} stepNumber={safeActiveIdx + 1} step={activeStep} />
              <StepEditor
                key={activeStep.key}
                number={safeActiveIdx + 1}
                step={activeStep}
                errors={{
                  delay_days: errors[`steps.${safeActiveIdx}.delay_days`],
                  subject: errors[`steps.${safeActiveIdx}.subject`],
                  body_template: errors[`steps.${safeActiveIdx}.body_template`],
                }}
                onChange={(patch) => updateStep(activeStep.key, patch)}
                onRemove={draft.steps.length > 1 ? () => removeStep(activeStep.key) : undefined}
              />
            </>
          )}
        </div>
      </div>

      {(failure || errors.steps) && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{failure ?? errors.steps}</span>
        </div>
      )}

      <div style={ROW}>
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
