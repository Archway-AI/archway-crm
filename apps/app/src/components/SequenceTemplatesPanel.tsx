'use client';

import { enrollmentStyles } from './sequence-enrollments';

import { Popover, PopoverTrigger, PopoverContent, DataTable, Disclosure, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, SidePanel } from '@archwayai/ui/ui';
import { SettingsLoading } from './SettingsRows';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { Pause } from 'lucide-react';
import { CrmSelect } from './CrmSelect';
import { slugify } from '@archwayai/crm-contracts';
import { EmailRetry } from './EmailRetry';
import { deliveryError, unconfirmedEmail } from '@/lib/delivery';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { formatBookingSlot, formatShortDate, formatHumanLabel } from '@/lib/format';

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
  open_rate_pct: number | null;
  click_rate_pct: number | null;
  reply_rate_pct: number | null;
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
  metrics?: { enrolled: number; active: number; replied: number; opted_out: number; reply_rate_bps: number | null };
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
const VARIABLES = ['{{first_name}}', '{{company_name}}', '{{last_name}}', '{{full_name}}', '{{email}}'];

const SAMPLE_RECIPIENT = {
  full_name: 'Maya Chen',
  first_name: 'Maya',
  last_name: 'Chen',
  company: 'Northstar Roasters',
  company_name: 'Northstar Roasters',
  title: 'VP of Wholesale Buying',
  email: 'maya@example.com',
} as const;

const TOKEN_PATTERN = /(\{\{\s*(?:first_name|company_name|last_name|full_name|email)\s*\}\})/gi;

function renderInterpolatedText(template: string, emptyFallback: string): ReactNode {
  if (!template.trim()) {
    return <span className="crm-dim">{emptyFallback}</span>;
  }
  const parts = template.split(TOKEN_PATTERN);
  return parts.map((part, idx) => {
    const match = /^\{\{\s*(first_name|company_name|last_name|full_name|email)\s*\}\}$/i.exec(part);
    if (!match) return <span key={idx}>{part}</span>;
    const key = match[1]!.toLowerCase() as keyof typeof SAMPLE_RECIPIENT;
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
  if (safe === 0) return 'Wait 0 days · Same day';
  return `Wait ${safe} ${safe === 1 ? 'day' : 'days'}`;
}

function stepTitle(subject: string) {
  return subject.trim().replace(TOKEN_PATTERN, token =>
    '[' + formatHumanLabel(token.slice(2, -2).trim()) + ']') || 'Untitled subject';
}

function SequenceTimelineStepper({
  steps,
  activeIndex,
  onSelect,
  stepHasError,
}: {
  steps: ReadonlyArray<{ delay_days: number; subject: string; body_template?: string }>;
  activeIndex: number;
  onSelect: (index: number) => void;
  stepHasError?: (index: number) => boolean;
}) {
  return (
    <div className="crm-seq-timeline" role="tablist" aria-label="Sequence steps">
      {steps.map((step, idx) => {
        const isActive = idx === activeIndex;
        const hasError = stepHasError ? stepHasError(idx) : false;
        const title = stepTitle(step.subject);
        return (
          <div key={idx}>
            {idx > 0 && (
              <div className="crm-seq-wait" aria-hidden="true">
                <span>{formatWaitConnector(step.delay_days)}</span>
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
                className="crm-num"
                style={{ flexShrink: 0, fontWeight: 400, color: hasError ? 'var(--ds-danger)' : undefined }}
              >
                {idx + 1}
              </span>
              <span style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: 1 }}>
                <span
                  style={{
                    fontWeight: 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {title}
                  {step.body_template && <small style={{display:"block",overflow:"hidden",textOverflow:"ellipsis",fontWeight:400}}>{step.body_template}</small>}
                </span>
                <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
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
              {SAMPLE_RECIPIENT.full_name} · {SAMPLE_RECIPIENT.company}
            </span>
            <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
              {SAMPLE_RECIPIENT.title} · {SAMPLE_RECIPIENT.email}
            </span>
          </div>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
          <span className="crm-muted">
            Sample recipient preview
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
          <span className="crm-kpi-label">Subject · Step {stepNumber}</span>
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
          {renderInterpolatedText(bodyText, 'Write a message to see how it looks for this sample contact.')}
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
    description: '3-step SaaS inbound demo conversion sequence with A/B subject tests.',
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
    description: 'Gentle 3-step revival sequence for post-demo deals that went quiet.',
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

function sequenceValues(draft: BuilderDraft) {
  return JSON.stringify({...draft, steps: draft.steps.map(({key, ...step}) => step)});
}

export const deliveryRules = "A reply, an opt-out or a closed deal stops the sequence. A stopped run cannot be resumed. The run pauses until someone resumes it for an existing customer, when the latest ticket in the past 30 days is open and high priority or urgent, or while sending is off. Only the daily limit makes it wait 12 hours.";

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
  company_name?: string | null;
  steps_json?: Array<{ subject?: string; body_text?: string; delay_hours?: number; requires_approval?: boolean }>;
  next_run_at?: string | null;
  stopped_reason?: string | null;
  stop_reason?: string | null;
}

export function previewSequenceText(text: string, run: Pick<CadenceRunItem, 'first_name'|'last_name'|'company_name'|'person_email'>) {
  const first = run.first_name?.trim() || 'there';
  const values: Record<string, string> = {
    first_name: first,
    last_name: run.last_name?.trim() || '',
    full_name: [run.first_name, run.last_name].filter(Boolean).join(' ').trim() || first,
    company_name: run.company_name?.trim() || (run.company_name === undefined ? '[Company unavailable]' : 'your team'),
    email: run.person_email || '[Email unavailable]',
  };
  return text.replace(TOKEN_PATTERN, token => values[token.slice(2, -2).trim().toLowerCase()] ?? token);
}

interface CadenceHealthView {
  total: number;
  active: number;
  paused: number;
  stopped_reply: number;
  stopped_deal_closed: number;
  stopped_consent: number;
  completed: number;
  reply_pause_rate_pct: number | null;
}

interface RotationMailboxView {
  id: string;
  email_address: string;
  provider?: string;
  status?: string;
  daily_send_cap?: number;
  sent_today?: number;
}

function nextStepTime(iso: string) {
  const {day,time} = formatBookingSlot(iso);
  return <time dateTime={iso} title={day+" · "+time+" UTC"}>{formatShortDate(iso)}</time>;
}

export function sequenceActionNotice(
  action: 'pause' | 'resume' | 'advance' | 'cancel',
  result: SequenceOutboundStatus & {
    outcome?: string;
    proposal_id?: string;
    proposalId?: string;
    governance_url?: string;
    governanceUrl?: string;
  },
) {
  if (result.previewMode || result.outbound_simulated) return 'Simulated action. No live sequence changed.';
  if (result.outcome === 'paused_outbound_interlock') return 'Automated outreach is paused. No email was sent.';
  if (result.outcome === 'awaiting_approval') {
    const pid = result.proposal_id ?? result.proposalId;
    return pid
      ? `Step requires approval before sending (proposal ${pid}). Review and approve it in Governance.`
      : 'Step requires approval before sending. Review and approve it in Governance.';
  }
  if (action === 'advance') return result.outcome ? formatHumanLabel(result.outcome) : 'Evaluated sequence step.';
  return { pause: 'Paused sequence run.', resume: 'Resumed sequence run.', cancel: 'Cancelled sequence run.' }[action];
}

export function emptyEnrollmentMessage(active?: number) {
  if (active === 0) return 'No people in this selection. Choose Add a contact to start.';
  if (typeof active === 'number' && active > 0) {
    return 'The latest results don’t show the active enrollments. Only people among the latest 100 enrollments across all sequences can be listed here. Anyone active who enrolled earlier is counted but not listed. Under More, Refresh people loads the latest 100 again.';
  }
  return 'This list is empty and the active total is unknown. It can show only people among the latest 100 enrollments across all sequences.';
}

function ActiveCadenceRotationPanel({
  options,
  onRead,
  sequence,
  onChanged,
  refreshSignal = 0,
}: {
  options: ReactNode;
  onRead: (runs: CadenceRunItem[] | null) => void;
  sequence?: SequenceTemplate;
  onChanged?: () => void;
  refreshSignal?: number;
}) {
  const [review, setReview] = useState<{ id: string; action: 'advance' | 'cancel' | 'preview' } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [failed, setFailed] = useState(false);
  const [uncertain, setUncertain] = useState<Record<string, boolean>>({});
  const [runs, setRuns] = useState<CadenceRunItem[]>([]);
  const [health, setHealth] = useState<CadenceHealthView | null>(null);
  const [mailboxes, setMailboxes] = useState<RotationMailboxView[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [runNotice, setRunNotice] = useState<{ text: string; href?: string; linkLabel?: string } | null>(null);

  const loadRunsAndMailboxes = useCallback(async () => {
    setLoadingRuns(true);
    onRead(null);
    try {
      const [cadRes, mbRes] = await Promise.all([
        fetch('/api/crm/cadences').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/mailboxes').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      const unavailable = !Array.isArray(cadRes?.runs) || !Array.isArray(mbRes?.mailboxes);
      setFailed(unavailable);
      if (unavailable) return;
      const nextRuns = Array.isArray(cadRes?.runs) ? (cadRes.runs as CadenceRunItem[]) : [];
      setRuns(nextRuns);
      onRead(nextRuns);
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
          reply_pause_rate_pct: nextRuns.length > 0 ? Math.round((stoppedReply / nextRuns.length) * 1000) / 10 : null,
        });
      }
      setMailboxes(Array.isArray(mbRes?.mailboxes) ? (mbRes.mailboxes as RotationMailboxView[]) : []);
    } finally {
      setLoadingRuns(false);
    }
  }, [onRead]);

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
      const result = await res.json();
      if (!res.ok || !result.ok || (action === 'advance' && !result.outcome)) {
        throw new Error(deliveryError(res.status, result.error?.message));
      }
      if (action === 'advance') setUncertain(prev => ({ ...prev, [runId]: false }));
      const proposalId =
        typeof result.proposal_id === 'string' && result.proposal_id.trim()
          ? result.proposal_id.trim()
          : typeof result.proposalId === 'string' && result.proposalId.trim()
            ? result.proposalId.trim()
            : undefined;
      const governanceUrl =
        typeof result.governance_url === 'string' && result.governance_url.trim()
          ? result.governance_url.trim()
          : typeof result.governanceUrl === 'string' && result.governanceUrl.trim()
            ? result.governanceUrl.trim()
            : proposalId
              ? `/governance?proposal=${encodeURIComponent(proposalId)}`
              : undefined;
      setRunNotice({
        text: sequenceActionNotice(action, result),
        ...(result.outcome === 'awaiting_approval' && governanceUrl
          ? { href: governanceUrl, linkLabel: 'Review in Governance' }
          : {}),
      });
      await loadRunsAndMailboxes();
      onChanged?.();
    } catch (error) {
      if (action === 'advance' && (!(error instanceof Error) || error.message === unconfirmedEmail || error instanceof SyntaxError || error instanceof TypeError)) {
        setUncertain(prev => ({ ...prev, [runId]: true }));
      } else setRunNotice({ text: 'Could not confirm this change. Refresh and check the status.' });
    } finally {
      setBusyRunId(null);
    }
  };

  const visibleRuns = sequence && !showAll
    ? runs.filter(run => run.cadence_slug === sequence.slug)
    : runs;
  const activeMailboxes = mailboxes.filter((m) => (m.status ?? 'active') === 'active');
  const capKnown = activeMailboxes.every(m => m.daily_send_cap != null && m.sent_today != null);
  const remainingDailyCap = capKnown ? activeMailboxes.reduce(
    (sum, m) => sum + Math.max(0, Number(m.daily_send_cap ?? 100) - Number(m.sent_today ?? 0)),
    0,
  ) : 'Unknown';
  const mailboxById = new Map(mailboxes.map((m) => [m.id, m.email_address]));

  return (
    <div className="crm-setting-stack">
      {failed && <p role="alert">Could not load sequences or mailboxes. Refresh to try again.</p>}
      {runNotice && (
        <div className="crm-subtle-banner" role="status" style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', flexWrap: 'wrap' }}>
          <span>{runNotice.text}</span>
          {runNotice.href && (
            <Link className="crm-btn crm-btn-sm" href={runNotice.href}>
              {runNotice.linkLabel ?? 'Open Governance'}
            </Link>
          )}
        </div>
      )}

      {failed || loadingRuns ? null : visibleRuns.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          {emptyEnrollmentMessage(sequence ? sequence.metrics?.active : 0)}
        </p>
      ) : (
        <div className={showAll?'crm-enrollment-cards':'crm-enrollment-list'}>
          {!showAll && <div className="crm-enrollment-head"><span>Person</span><span>Next step</span><span>When</span></div>}
          {visibleRuns.map((run) => {
            const stepCount = Array.isArray(run.steps_json) ? run.steps_json.length : 0;
            const curStep = Number(run.current_step ?? run.current_step_idx ?? 0) + 1;
            const contactLabel =
              [run.first_name, run.last_name].filter(Boolean).join(' ').trim() || run.person_email || 'Unnamed contact';
            const senderEmail = mailboxById.get(run.mailbox_id);
            const subject = previewSequenceText(run.steps_json?.[curStep - 1]?.subject || '', run);
            const name = sequence?.slug === run.cadence_slug ? sequence.name : formatHumanLabel(run.cadence_slug);
            const reason = run.stopped_reason ?? run.stop_reason;

            const reasonLower = (reason ?? '').toLowerCase();
            const statusText = run.status === 'cancelled' ? 'Stopped' :
              run.status === 'stopped_reply'
                ? 'Stopped'
                : run.status === 'stopped_deal_closed'
                  ? 'Stopped · Deal Closed'
                  : run.status === 'stopped_consent'
                    ? 'Stopped · Opt-Out'
                    : run.status === 'paused' && reasonLower.includes('existing customer')
                      ? 'Paused · Existing Customer'
                      : run.status === 'paused' && reasonLower.includes('support escalation')
                        ? 'Paused · Support Escalation'
                        : run.status === 'paused' && reasonLower.includes('outbound interlock')
                          ? 'Paused · Sending off'
                          : formatHumanLabel(run.status);

            const stopped = run.status.startsWith('stopped') || run.status==='cancelled';
            const preview = <button type="button" onClick={()=>setReview({id:run.id,action:'preview'})}>Preview</button>;
            const advance = <button type="button" disabled={busyRunId!==null || uncertain[run.id]}
              onClick={()=>setReview({id:run.id,action:'advance'})}>Advance</button>;
            const stop = <Button variant="secondary" disabled={busyRunId!==null}
              onClick={()=>setReview({id:run.id,action:'cancel'})}>Stop</Button>;
            const actions = <>
              {run.status==='active' && <>
                {showAll ? <details className="crm-more">
                  <summary className="crm-btn">Advance ⌄</summary>
                  <div className="crm-menu-popover">{advance}{stop}</div>
                </details> : advance}
                <button type="button" disabled={busyRunId!==null} onClick={()=>void actOnRun(run.id,'pause')}>Pause</button>
              </>}
              {run.status==='paused' && <button type="button" disabled={busyRunId!==null}
                onClick={()=>void actOnRun(run.id,'resume')}>Resume</button>}
              {showAll && run.status==='paused' && stop}
            </>;
            const why = reasonLower.includes('inbound reply') ? 'They replied.' : reason?.replaceAll('_',' ');
            return (
              <div key={run.id} className="crm-enrollment-wrap">
                {showAll && <h4>{run.status==='active'?'Running':statusText}</h4>}
                <div className="crm-enrollment">
                <div>
                  <details className="crm-more">
                    <summary className="crm-role-name" aria-label={'Actions for '+contactLabel}>
                      {!showAll && <span className="crm-brand-avatar" aria-hidden="true">{[run.first_name?.[0],run.last_name?.[0]].join('')}</span>}
                      <span>{contactLabel}</span>
                      <small>{[run.company_name,showAll && name].filter(Boolean).join(' · ')}</small>
                    </summary>
                    <div className="crm-menu-popover" onClick={e=>{if((e.target as HTMLElement).closest('button'))e.currentTarget.closest('details')?.removeAttribute('open')}}>
                      <span>{run.person_email || 'Not known'}</span>
                      {run.next_run_at && <span>{formatBookingSlot(run.next_run_at).day} · {formatBookingSlot(run.next_run_at).time} UTC</span>}
                      <span>From {senderEmail || 'Not known'}</span>
                      <span>{stepCount ? `Step ${Math.min(curStep,stepCount)} of ${stepCount}` : 'Step unavailable'}</span>
                      {preview}
                      {!showAll && actions}
                    </div>
                  </details>
                  {!showAll && why && <small>{why}</small>}
                </div>
                <div>{showAll && <small>Next email</small>}
                  <span>{run.status==='active' || run.status==='paused' ? subject || 'Subject unavailable' : 'None'}</span>
                </div>
                <div>{showAll && <small>Scheduled</small>}
                  <span>{run.status==='active' ? run.next_run_at ? nextStepTime(run.next_run_at) : 'Not known' : run.status==='paused' && showAll ? 'On hold' : statusText}</span>
                </div>
                {showAll && <div><small>From</small><span>{senderEmail || 'Not known'}</span></div>}
                {showAll && (why || stopped) && <small>{why} {stopped && 'Start a new enrollment to send again.'}</small>}
                {uncertain[run.id] && <EmailRetry recipient={run.person_email || contactLabel} busy={busyRunId !== null}
                  onConfirm={() => void actOnRun(run.id,'advance')} />}
                {(run.status==='active' || run.status==='paused') && <div className="crm-enrollment-actions">{showAll ? actions : stop}</div>}
                </div>
                {review?.id === run.id && (review.action === 'preview' ?
                  <SidePanel footer={<Button variant="secondary" onClick={()=>setReview(null)}>Back</Button>} title={`Preview ${name} for ${contactLabel}`} onClose={() => setReview(null)}>
                    <dl className="crm-plain-facts"><dt>Recipient</dt><dd>{run.person_email || contactLabel}</dd><dt>From</dt><dd>{senderEmail || "Not known"}</dd></dl>
                    <table className="crm-table">
                      <thead><tr><th>Email</th><th>When</th><th>Approval</th></tr></thead>
                      <tbody>{run.steps_json?.map((step, i) => <tr key={i}>
                        <td>{previewSequenceText(step.subject || 'Subject unavailable', run)}</td>
                        <td>{step.delay_hours == null ? '—' : !step.delay_hours ? (i===0?'Day 0':'Same day') :
                          step.delay_hours % 24 ? step.delay_hours + ' hours' : step.delay_hours / 24 + ' days later'}</td>
                        <td>{step.requires_approval === true ? 'Required' : step.requires_approval === false ? 'Not required' : 'Unknown'}</td>
                      </tr>)}</tbody>
                    </table>
                    {run.steps_json?.map((step, i) => <div key={i}>
                      <strong>{i===0?"First email":"Email "+(i+1)}</strong>
                      <p style={{whiteSpace:'pre-wrap', overflowWrap:'anywhere'}}>{previewSequenceText(step.body_text || 'Message unavailable', run)}</p>
                    </div>)}
                    <p>{deliveryRules}</p>
                  </SidePanel> :
                  <Dialog open onOpenChange={open => { if (!open) setReview(null); }}>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>{review.action === 'advance' ? 'Advance ' + contactLabel + '’s sequence?' : 'Stop ' + contactLabel + '’s enrollment?'}</DialogTitle>
                        <DialogDescription>{review.action === 'advance' ?
                          'This can send “' + (subject || 'Next step') + '” now. ' + (!senderEmail ? 'The sending mailbox is unknown. Check the mailbox before advancing. ' : '') + deliveryRules :
                          name + ' stops for this contact. This enrollment cannot be resumed.'}</DialogDescription>
                      </DialogHeader>
                      <dl className="crm-plain-facts">
                        <dt>Sequence</dt><dd>{name}</dd>
                        <dt>From</dt><dd>{senderEmail || 'Not known'}</dd>
                        <dt>Contact</dt><dd>{run.person_email || contactLabel}</dd>
                      </dl>
                      <DialogFooter>
                        <Button variant="secondary" onClick={() => setReview(null)}>Cancel</Button>
                        <Button variant={review.action === 'advance' ? 'ink' : 'danger'} disabled={busyRunId !== null}
                          onClick={() => {
                            if (review.action === 'preview') return;
                            setReview(null);
                            void actOnRun(run.id, review.action);
                          }}>{review.action === 'advance' ? 'Advance sequence' : 'Stop enrollment'}</Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>)}
              </div>
            );
          })}
        </div>
      )}
      <details className="crm-sequence-options">
        <summary>More</summary>
        <div className="crm-setting-stack">
          {options}
            {sequence && <button type="button" className="crm-btn crm-btn-sm" onClick={event=>{setShowAll(!showAll);event.currentTarget.closest("details")?.removeAttribute("open")}}>
              {showAll ? 'Show this sequence' : 'Show all sequences'}
            </button>}
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          style={{ flexShrink: 0 }}
          disabled={loadingRuns}
          onClick={() => void loadRunsAndMailboxes()}
        >
           {loadingRuns ? 'Refreshing...' : 'Refresh people'}
        </button>
          <p>{deliveryRules} Pause holds one contact until resumed. Stop ends their remaining steps.
            Changing or deleting a template leaves enrolled contacts on their original steps.</p>
      {health && !failed && <p className="crm-dim">Across all sequences · Latest {runs.length} enrollments · {health.active} active · {health.stopped_reply} stopped on reply ({health.reply_pause_rate_pct == null ? 'Rate unavailable' : health.reply_pause_rate_pct + '%'}) · {remainingDailyCap} daily sends left across {activeMailboxes.length} mailboxes</p>}

      {activeMailboxes.length > 0 && (
        <div style={ROW}>
          {activeMailboxes.slice(0, 6).map((mb) => (
            <span key={mb.id} className="crm-pill crm-mono" style={{ fontSize: '0.75rem' }}>
              {mb.email_address} · {mb.sent_today ?? 'Unknown'}/{mb.daily_send_cap ?? 'Unknown'}
            </span>
          ))}
        </div>
      )}

        </div>
      </details>
    </div>
  );
}

/** `onEnrolled` runs after a sequence is saved, so the host can refresh what reps can enroll into. */
export function SequenceTemplatesPanel({
  mailboxTools,
  enrolling = false,
  editor,
  onEnrolled,
  onSequenceCount,
  refreshSignal = 0,
}: {
  mailboxTools?: ReactNode;
  enrolling?: boolean;
  editor?: {open: boolean; setOpen: (open: boolean) => void};
  onEnrolled?: () => void;
  onSequenceCount?: (count: number | null) => void;
  refreshSignal?: number;
}) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [edit, setEdit] = useState<{template: SequenceTemplate; append: boolean} | null>(null);
  const [localOpen, setLocalOpen] = useState(false);
  const builderOpen = editor?.open ?? localOpen;
  const setBuilderOpen = editor?.setOpen ?? setLocalOpen;
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [deleteReview, setDeleteReview] = useState<SequenceTemplate | null>(null);
  const [loadedRuns, setLoadedRuns] = useState<CadenceRunItem[] | null>(null);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);
  const [trackingStats, setTrackingStats] = useState<EmailTrackingStat[] | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const loadTrackingStats = async () => {
    setLoadingStats(true);
    setFailure(null);
    try {
      const json = await requestJson<{ stats?: EmailTrackingStat[] }>('/api/crm/email-tracking/stats');
      setTrackingStats(Array.isArray(json.stats) ? json.stats : []);
    } catch {
      setFailure('Could not load opens and clicks. Try again.');
      setTrackingStats(null);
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
    setDeleteReview(null);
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
  const sequenceCount = state.status === 'ready' ? templates.length : null;
  useEffect(() => {
    onSequenceCount?.(sequenceCount);
  }, [onSequenceCount, sequenceCount]);
  const [selectedSlug, selectSequence] = useState('');
  const current = templates.find(t => t.slug === selectedSlug) ?? templates[0];
  return (
    <section className="crm-runs" aria-label="Sequence templates" aria-busy={state.status === 'loading'}>
      {enrolling && state.status === 'ready' && templates.length > 0 &&
        <DataTable label="Sequences" rows={templates} rowId={row => row.slug} columns={[
          {id:'sequence', label:'Sequence', phone:'primary', cell:row => row.name,
            detail:row => sequenceDuration(row, true)},
          {id:'active', label:'Active', phone:'state', align:'right', cell:row => row.metrics?.active ?? '—'},
        ]}/>}
      <div hidden={enrolling}>
        <div style={ROW}>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            hidden={!!editor} aria-expanded={builderOpen}
            onClick={() => setBuilderOpen(!builderOpen)}
          >
            {builderOpen ? 'Close editor' : 'New sequence'}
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

      {trackingStats && <SidePanel title="Email activity" onClose={()=>setTrackingStats(null)}
        footer={<Button variant="secondary" onClick={()=>setTrackingStats(null)}>Close</Button>}>
        <div style={{ padding: '0.625rem 0.75rem', border: '1px solid var(--ds-line)', borderRadius: '0.5rem', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.375rem' }}>
          <div style={{ fontSize: '0.75rem', fontWeight: 600 }}>Opens and clicks by template</div>
          <p>Tracking applies to opted-in mailboxes. An open is a signal. It can come from an email preview or scanner and does not confirm anyone read the message.</p>
          {trackingStats.length === 0 ? (
            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>No tracked open or click events recorded yet. Enable opt-in tracking on a connected mailbox to measure A/B lift.</span>
          ) : (
            <div className="crm-table-wrap" style={{overflowX:"auto"}}>
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>Template</th>
                    <th>Variant</th>
                    <th style={{ textAlign: 'right' }}>Sent</th>
                    <th style={{ textAlign: 'right' }}>Opens</th>
                    <th style={{ textAlign: 'right' }}>Clicks</th>
                    <th style={{ textAlign: 'right' }}>Reply %</th>
                    <th style={{ textAlign: 'right' }}>Bounces</th>
                  </tr>
                </thead>
                <tbody>
                  {trackingStats.map((st) => (
                    <tr key={`${st.template_slug}:${st.variant_key}`}>
                      <td >{templates.find(t=>t.slug===st.template_slug)?.name ?? formatHumanLabel(st.template_slug)}</td>
                      <td><span className="crm-pill">{st.variant_key}</span></td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.sent}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.opens ?? '—'} · {st.open_rate_pct == null ? '—' : st.open_rate_pct + '%'}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.clicks ?? '—'} · {st.click_rate_pct == null ? '—' : st.click_rate_pct + '%'}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.reply_rate_pct == null ? '—' : st.reply_rate_pct + '%'}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>{st.bounces}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SidePanel>}

      {/* Hidden rather than unmounted, so collapsing the builder keeps the draft. */}
      {edit && <SequenceBuilder open editing={edit.template} append={edit.append} existingSlugs={[]}
        onClose={() => setEdit(null)} onSaved={name => {
          setEdit(null);
          setNotice('Saved "' + name + '".');
          void load();
          onEnrolled?.();
        }} />}
      <div hidden={!builderOpen}>
        <SequenceBuilder
          open={builderOpen}
          onClose={() => setBuilderOpen(false)}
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
        <SettingsLoading label="Sequences" />
      )}
      {state.status === 'error' && (
        <div className="crm-subtle-banner" role="alert">
          <span>Could not load sequence templates.</span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void load()}>
             Try again
          </button>
        </div>
      )}
      {state.status === 'ready' && templates.length === 0 && (
        <p className="crm-muted" style={{ margin: 0 }}>
          No sequences yet. Create one to reuse the same follow-up steps across deals.
        </p>
      )}
      <style>{enrollmentStyles}</style>
      <div hidden={enrolling} className={current && !enrolling ? "crm-sequences" : undefined}>
        {current && <div><div className="crm-card">
          <div style={{display:'flex',justifyContent:'space-between',padding:'.7rem'}}><span>Sequence</span><span>Active</span></div>
          {templates.map(t => <button key={t.slug} type="button" aria-pressed={t === current}
            onClick={()=>selectSequence(t.slug)}><span style={{float:'right'}}>{t.metrics?.active ?? '—'}</span>{t.name}<small className="crm-help" style={{display:'block'}}>{sequenceDuration(t, true)}</small></button>)}
          </div><p className="crm-dim" style={{padding:'.75rem'}}>A reply, an opt-out or a closed deal stops the sequence.</p>
        </div>}
        <section className="crm-runs">{current && <ul className="crm-card" style={{margin:0,listStyle:'none'}}>
          <SequenceTemplateItem key={current.slug} template={current} deleting={deletingSlug===current.slug}
            onEdit={append => setEdit({template:current, append})} />
        </ul>}
      <Dialog open={!!deleteReview} onOpenChange={open => {if (!open) setDeleteReview(null);}}>
        {deleteReview && <DialogContent>
          <DialogTitle>Delete {deleteReview.name}?</DialogTitle>
          <dl className="crm-plain-facts">
            <dt>Steps</dt><dd>{sequenceDuration(deleteReview)}</dd>
            {deleteReview.metrics?.active != null
              ? <><dt>Active enrollments</dt><dd>{deleteReview.metrics.active}</dd></>
              : <><dt>Active in loaded enrollments</dt><dd>{loadedRuns?.filter(r => r.cadence_slug === deleteReview.slug && r.status === 'active').length ?? 'Not known'}</dd></>}
          </dl>
          <DialogDescription className="text-[13px]">People already enrolled keep their steps. This deletion cannot be undone.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeleteReview(null)}>Cancel</Button>
            <Button variant="danger" disabled={!!deletingSlug} onClick={() => void handleDelete(deleteReview)}>Delete sequence</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
      <ActiveCadenceRotationPanel options={<>
        {mailboxTools}
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={loadingStats}
            onClick={() => void loadTrackingStats()}
          >
             {loadingStats ? 'Loading stats...' : 'Opens and clicks'}
          </button>
        {current && <Button variant="secondary" disabled={!!deletingSlug} onClick={()=>setDeleteReview(current)}>Delete {current.name}</Button>}
      </>} onRead={setLoadedRuns} sequence={current} onChanged={onEnrolled} refreshSignal={refreshSignal} />
        </section>
      </div>
    </section>
  );
}

function SequenceTemplateItem({
  template,
  deleting,
  onEdit,
}: {
  template: SequenceTemplate;
  deleting: boolean;
  onEdit: (append: boolean) => void;
}) {
  const [previewOpen,setPreviewOpen] = useState(false);
  const [selectedStepIdx, setSelectedStepIdx] = useState(0);
  const stepsId = useId();
  const { metrics, steps_json: steps } = template;
  const safeIdx = Math.min(selectedStepIdx, Math.max(0, steps.length - 1));
  const activeStep = steps[safeIdx];
  const stats: Array<[string, string]> = [
    ['Enrolled', String(metrics?.enrolled ?? '—')],
    ['Active', String(metrics?.active ?? '—')],
    ['Replied', String(metrics?.replied ?? '—')],
    ['Opted Out', String(metrics?.opted_out ?? '—')],
    ['Reply %', metrics?.reply_rate_bps==null?'—':`${(metrics.reply_rate_bps / 100).toFixed(1)}%`],
  ];

  return (
    <li className="crm-runs crm-sequence-summary">
      <div style={{...ROW,justifyContent:'space-between',borderBottom:'1px solid var(--ds-line)',paddingBottom:12}}>
        <button className="crm-role-name" type="button" onClick={()=>setPreviewOpen(true)}>
          <span>{template.name}</span><small style={{display:"block",textAlign:"left"}}>Sent from the selected mailbox</small>
        </button>
        {template.status!=='active' && <span>{formatHumanLabel(template.status)}</span>}
        <Button variant="secondary" disabled={deleting} onClick={()=>onEdit(false)}>Edit</Button>
      </div>
      <div id={stepsId}>
        {steps.length>0 && <SequenceTimelineStepper steps={steps} activeIndex={safeIdx}
          onSelect={index=>{setSelectedStepIdx(index);setPreviewOpen(true)}}/>}
        {steps.length<MAX_STEPS && <Button variant="ghost" disabled={deleting} onClick={()=>onEdit(true)}>+ Add step</Button>}
      </div>
      {previewOpen && <SidePanel title={template.name} onClose={()=>setPreviewOpen(false)}>
        <div className="crm-setting-stack">
          {template.description && <p>{template.description}</p>}
          {metrics && <small>{stats.map(([label,value])=>label+' '+value).join(' · ')}</small>}
          <span>Short name · {template.slug}</span>
          {template.stop_on_reply && <span>Stops on reply</span>}
          {template.stop_on_deal_close && <span>Stops when the deal closes</span>}
          {activeStep && <RecipientPreviewCard key={activeStep.step_number} stepNumber={activeStep.step_number} step={activeStep}/>}
        </div>
      </SidePanel>}
    </li>
  );
}

function sequenceDuration(template: SequenceTemplate, includeUnit = false) {
  const count = template.steps_json.length;
  const days = template.steps_json.reduce((total, step) => total + step.delay_days, 0);
  const unit = includeUnit ? (count === 1 ? ' email' : ' emails') : '';
  return count + unit + (days ? ' over ' + days + (days === 1 ? ' day' : ' days') : '');
}

function describeDelay(days: number, first: boolean): string {
  if (days === 0) return first ? 'Day 0' : 'Same day';
  return `After ${days} ${first ? '' : 'more '}day${days===1?'':'s'}`;
}

function Labeled({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <label style={{ display: 'grid', alignContent: 'start', gap: '0.25rem', minWidth: 0 }}>
      <span className="crm-form-label">{label}</span>
      {children}
      {error && <span style={{ color: 'var(--ds-danger)', fontSize: '0.75rem' }}>{error}</span>}
    </label>
  );
}

function draftFromTemplate(template: SequenceTemplate): BuilderDraft {
  return {
    slug: template.slug, name: template.name, description: template.description ?? '',
    stop_on_reply: template.stop_on_reply, stop_on_deal_close: template.stop_on_deal_close,
    steps: template.steps_json.map(keyed),
  };
}

function SequenceBuilder({ existingSlugs, onSaved, open, onClose, editing, append }: {
  open: boolean;
  onClose: () => void;
  existingSlugs: string[];
  onSaved: (name: string) => void;
  editing?: SequenceTemplate;
  append?: boolean;
}) {
  const [original] = useState(() => editing ? draftFromTemplate(editing) : blankDraft());
  const [draft, setDraft] = useState<BuilderDraft>(() => append ? {
    ...original, steps: [...original.steps, keyed({ delay_days: 3, subject: '', body_template: '' })],
  } : original);
  const dirty = sequenceValues(draft) !== sequenceValues(original);
  useDraftNavigation(dirty);
  const [activeStepIdx, setActiveStepIdx] = useState(append ? original.steps.length : 0);
  const [slugEdited, setSlugEdited] = useState(!!editing);
  const formId = useId();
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

  const [presetId,setPresetId] = useState('');
  const loadPreset = () => {
    const hasText = draft.steps.some((s) => s.subject.trim() || s.body_template.trim());
    if (hasText && !window.confirm('Replace your current steps with the 3-step preset?')) return;
    setPresetId("starter");
    update({ steps: STARTER_B2B_SEQUENCE_STEPS.map(keyed) });
    setActiveStepIdx(0);
    if (!draft.name.trim()) rename('3-Step B2B Follow-Up');
  };

  const loadVerticalPreset = (preset: (typeof VERTICAL_SEQUENCE_PRESETS)[number]) => {
    const hasText = draft.steps.some((s) => s.subject.trim() || s.body_template.trim());
    if (hasText && !window.confirm(`Replace your current steps with "${preset.defaultName}"?`)) return;
    setPresetId(preset.id);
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
    const removed = draft.steps.findIndex(step => step.key === key);
    setActiveStepIdx(idx => Math.min(idx > removed ? idx - 1 : idx, draft.steps.length - 2));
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
    if (editing && !window.confirm('Save changes to ' + editing.name + '? New enrollments will use these steps. People already enrolled keep their remaining steps.')) return;
    setSaving(true);
    try {
      if (editing) {
        const {templates} = await requestJson<{templates: SequenceTemplate[]}>('/api/crm/sequence-templates');
        const latest = templates.find(row => row.slug === editing.slug);
        if (!latest || sequenceValues(draftFromTemplate(latest)) !== sequenceValues(original)) {
          setFailure('This sequence changed or was removed. Refresh and review it before saving.');
          return;
        }
      }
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

  const form = (
    <form
      id={formId} onSubmit={handleSubmit}
      noValidate
      aria-label={editing ? 'Edit sequence template' : 'New sequence template'}
      className="crm-sequence-editor"
      style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}
    >
        <Labeled label="Name" error={errors.name}>
          <input
            className="crm-input"
            style={FULL_WIDTH}
            value={draft.name}
            aria-invalid={Boolean(errors.name)}
            onChange={(e) => rename(e.target.value)}
          />
        </Labeled>
        <div style={{display:"flex",alignItems:"center",gap:8}}><CrmSelect prefix="Start from" ariaLabel="Start from" value={presetId} disabled={saving}
            options={[{value:'',label:editing?.name || 'Current steps'},{value:'starter',label:'Three follow-up emails'},
              ...VERTICAL_SEQUENCE_PRESETS.map(p=>({value:p.id,label:p.label}))]}
            onChange={value=>{
              if (value==='starter') loadPreset();
              else {
                const preset=VERTICAL_SEQUENCE_PRESETS.find(p=>p.id===value);
                if (preset) loadVerticalPreset(preset);
                else setPresetId('');
              }
            }}/>
        </div>
      <div style={{ display:'grid', gap: '0.5rem', fontSize: '0.875rem' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <Checkbox checked={draft.stop_on_reply} onCheckedChange={checked => update({ stop_on_reply: checked === true })} />
          Stop when they reply
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <Checkbox
            checked={draft.stop_on_deal_close}
            onCheckedChange={checked => update({ stop_on_deal_close: checked === true })}
          />
          Stop on deal close
        </label>
        <span className="crm-dim">
          These steps do not require individual approval. Mailbox limits still apply.
        </span>
      </div>

      <div className="crm-setting-stack">
        <div className="crm-setting-stack">
          <div className="crm-enrollment-steps"><table className="crm-table crm-sequence-steps" aria-label="Sequence steps">
            <thead><tr><th style={{width:"56%"}}>Step</th><th style={{width:"18%"}}>Wait</th><th>Approval</th></tr></thead>
            <tbody>{draft.steps.map((step,index)=><tr key={step.key}>
              <td><div style={{display:"flex", alignItems:"center", justifyContent:"space-between"}}>
                <button type="button" aria-pressed={safeActiveIdx===index}
                  onClick={()=>setActiveStepIdx(index)}>
                  {stepTitle(step.subject)}
                  {stepHasError(index) && <span style={{color:'var(--ds-danger)'}}> · Check fields</span>}
                </button>
                {draft.steps.length > 1 && <Popover>
                  <PopoverTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" aria-label={`Actions for step ${index + 1}`}>…</Button>
                  </PopoverTrigger>
                  <PopoverContent className="crm-view-options">
                    <Button type="button" variant="ghost" aria-label={`Remove step ${index + 1}`}
                      onClick={() => removeStep(step.key)}>Remove step</Button>
                  </PopoverContent>
                </Popover>}
              </div></td>
              <td><label style={{display:"flex",gap:3}}>{step.delay_days===0 && 'Day'}<input type="number" min={0} max={90} step={1} aria-label={'Wait in days for step '+(index+1)}
                style={{width:step.delay_days>=10?"2.3ch":"1.3ch",padding:0,minWidth:0,appearance:"textfield"}} placeholder="Days"
                value={Number.isFinite(step.delay_days)?step.delay_days:''}
                aria-invalid={!!errors[`steps.${index}.delay_days`]}
                onChange={event=>updateStep(step.key,{delay_days:event.target.valueAsNumber})}/>{step.delay_days>0 && (step.delay_days===1?"day":"days")}</label>
                {errors[`steps.${index}.delay_days`] && <small role="alert">{errors[`steps.${index}.delay_days`]}</small>}</td>
              <td>Not required</td>
            </tr>)}</tbody>
          </table></div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            style={{ width:'100%', color:'var(--ds-muted)' }}
            disabled={saving || draft.steps.length >= MAX_STEPS}
            onClick={addStep}
          >
             Add step
          </button>
        </div>

        <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
          {activeStep && (
            <>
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
                invalidOptions={!!(errors.slug || errors.description)}
              >

                <Labeled label="Slug" error={errors.slug}>
                  <input
                    className="crm-input crm-mono"
                    style={FULL_WIDTH}
                    readOnly={!!editing} value={draft.slug}
                    aria-invalid={Boolean(errors.slug)}
                    onChange={(e) => {
                      setSlugEdited(e.target.value !== '');
                      update({ slug: e.target.value });
                    }}
                  />
                </Labeled>
                <Labeled label="Description (optional)" error={errors.description}>
                  <input
                    className="crm-input"
                    style={FULL_WIDTH}
                    value={draft.description}
                    aria-invalid={Boolean(errors.description)}
                    onChange={(e) => update({ description: e.target.value })}
                  />
                </Labeled>

                <RecipientPreviewCard key={activeStep.key} stepNumber={safeActiveIdx+1} step={activeStep}/>
              </StepEditor>
            </>
          )}
        </div>
      </div>

      {(failure || errors.steps) && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{failure ?? errors.steps}</span>
        </div>
      )}

      {!open && <button type="submit" className="crm-btn" disabled={saving}>Save sequence</button>}
    </form>
  );
  const close = () => {
    if (!saving && (!editing || !dirty || window.confirm('Discard your unsaved changes?'))) onClose();
  };
  return open ? <SidePanel title={editing ? 'Edit ' + editing.name : 'New sequence'} onClose={close} footer={<div className="crm-panel-buttons">
    <Button variant="ink" type="submit" form={formId} disabled={saving}>{saving?'Saving…':'Save sequence'}</Button>
    <Button variant="secondary" onClick={close} disabled={saving}>Cancel</Button>
  </div>}>{form}</SidePanel> : form;
}

function StepEditor({
  children, invalidOptions,
  number,
  step,
  errors,
  onChange,
}: {
  children: ReactNode;
  invalidOptions: boolean;
  number: number;
  step: SequenceStepDraft;
  errors: Partial<Record<keyof SequenceStepDraft, string>>;
  onChange: (patch: Partial<SequenceStepDraft>) => void;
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
    <fieldset className="crm-setting-stack" style={{border:0,padding:0,margin:0,minWidth:0}} aria-label={'Step '+number}>
      <div className="crm-setting-stack">
        <Labeled label="Email subject" error={errors.subject}>
          <input
            className="crm-input"
            style={FULL_WIDTH}
            value={step.subject}
            aria-invalid={Boolean(errors.subject)}
            onChange={(e) => onChange({ subject: e.target.value })}
          />
        </Labeled>
      </div>
      <Labeled label="Email body" error={errors.body_template}>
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
      <Labeled label="Alternate subject">
          <input
            className="crm-input"
            aria-label="Alternate subject" placeholder="Alternate subject"
            value={step.variant_b_subject ?? ''}
            onChange={(e) => onChange({ variant_b_subject: e.target.value })}
          />
      </Labeled>
      <Labeled label="Alternate body">
          <textarea
            className="crm-textarea"
            rows={3}
            aria-label="Alternate body" placeholder="Alternate body"
            value={step.variant_b_body ?? ''}
            onChange={(e) => onChange({ variant_b_body: e.target.value })}
          />
      </Labeled>
      <Disclosure summary="For developers" openOnError open={invalidOptions || undefined}>
        <span>Insert a field</span>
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
        </div>
        {children}
      </Disclosure>
    </fieldset>
  );
}
