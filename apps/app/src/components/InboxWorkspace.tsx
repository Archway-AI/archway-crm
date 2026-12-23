'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FileText,
  Inbox,
  Mail,
  MessagesSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import { renderTemplateVariables } from '@archwayai/crm-contracts';
import { DealRoomReplyComposer, postDealRoomReply } from '@/components/DealRoomSellerPanel';
import type { DealRoomReply } from '@/components/DealRoomSellerPanel';
import { SequenceTemplatesPanel } from '@/components/SequenceTemplatesPanel';
import { isDealRoomActivity, isDealRoomThread } from '@/lib/deal-room-helpers';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

type InboxTab = 'threads' | 'templates' | 'sequences';

const THREAD_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'inbound', label: 'Inbound' },
  { value: 'outbound', label: 'Outbound' },
  { value: 'deal_room', label: 'Deal Room Q&A' },
] as const;
type ThreadFilter = (typeof THREAD_FILTERS)[number]['value'];

interface InboxMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  summary: string;
  body_text: string | null;
  actor_id: string;
  actor_kind: string;
  occurred_at: string;
}

interface InboxThread {
  thread_key: string;
  object_slug: string;
  record_id: string;
  record_title: string;
  contact_email: string | null;
  latest_direction: 'inbound' | 'outbound';
  latest_subject: string;
  latest_occurred_at: string;
  message_count: number;
  messages: InboxMessage[];
}

interface EmailTemplateRow {
  id: string;
  slug: string;
  name: string;
  category: 'follow_up' | 'quote_send' | 'intro' | 'renewal' | 'onboarding' | 'other';
  subject_template: string;
  body_template: string;
  variables_json?: string[];
}

interface CadenceRunRow {
  id: string;
  cadence_slug: string;
  mailbox_id: string;
  person_id: string;
  deal_id?: string | null;
  status: string;
  /** The API returns the database column names. Preview rows use `current_step_idx` and `stop_reason`. */
  current_step?: number;
  current_step_idx?: number;
  steps_json?: Array<{ delay_hours: number; subject: string; body_text: string; requires_approval?: boolean }>;
  stopped_reason?: string | null;
  stop_reason?: string | null;
  updated_at?: string;
}

interface SequenceDraftStep {
  delay_hours: number;
  subject: string;
  body_text: string;
  requires_approval: boolean;
}

export interface SavedSequenceTemplate {
  slug: string;
  name: string;
  status?: string;
  steps_json: Array<{ delay_days: number; subject: string; body_template: string }>;
}

type CadenceAction = 'advance' | 'pause' | 'resume' | 'cancel';

const CADENCE_ACTIONS = {
  advance: { label: 'Advance', busy: 'Running...', Icon: Send },
  pause: { label: 'Pause', busy: 'Pausing...', Icon: Pause },
  resume: { label: 'Resume', busy: 'Resuming...', Icon: Play },
  cancel: { label: 'Cancel', busy: 'Cancelling...', Icon: X },
} as const;

/** Matches how the API expands a saved template when it enrolls by `sequence_slug`. */
export function hydrateSequenceSteps(template: Pick<SavedSequenceTemplate, 'steps_json'>): SequenceDraftStep[] {
  return template.steps_json.map((step) => ({
    delay_hours: step.delay_days * 24,
    subject: step.subject,
    body_text: step.body_template,
    requires_approval: false,
  }));
}

export function cadenceStatusTone(status: string): string {
  if (status === 'active' || status === 'completed') return 'crm-pill-ok';
  if (status === 'cancelled') return 'crm-dim';
  return status === 'paused' || status.startsWith('stopped') ? 'crm-pill-warn' : '';
}

function messageLabel(message: InboxMessage): string {
  const inbound = message.direction === 'inbound';
  if (isDealRoomActivity(message)) return inbound ? 'Buyer Question' : 'Deal Room Reply';
  return inbound ? 'Buyer Reply' : 'Sent by CRM';
}

function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!cleaned) return '';
  return /^[a-z]/.test(cleaned) ? cleaned.slice(0, 62) : `t_${cleaned}`.slice(0, 62);
}

const SAMPLE_VARS: Record<string, string> = {
  first_name: 'Maya',
  last_name: 'Chen',
  'company.name': 'Northstar Roasters',
  'deal.title': 'Northstar Q1 Regional Wholesale Rollout',
  'quote.portal_url': 'https://portals.crm.archwayai.com/q/demo',
};

export function InboxWorkspace() {
  const [tab, setTab] = useState<InboxTab>('threads');
  const [threads, setThreads] = useState<InboxThread[]>([]);
  const [templates, setTemplates] = useState<EmailTemplateRow[]>([]);
  const [cadences, setCadences] = useState<CadenceRunRow[]>([]);
  const [mailboxes, setMailboxes] = useState<Array<{ id: string; email_address: string; provider: string }>>([]);
  const [people, setPeople] = useState<Array<{ id: string; first_name?: string; last_name?: string; primary_email_norm?: string }>>([]);
  const [deals, setDeals] = useState<Array<{ id: string; title: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [threadFilter, setThreadFilter] = useState<ThreadFilter>('all');
  const [searchText, setSearchText] = useState('');
  const [selectedThreadKey, setSelectedThreadKey] = useState<string>('');
  const [replyToEmail, setReplyToEmail] = useState('');
  const [replySubject, setReplySubject] = useState('');
  const [replyBody, setReplyBody] = useState('');
  const [selectedReplyTpl, setSelectedReplyTpl] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  /** The Deal Room thread being answered by email. Any other Deal Room thread is answered in the room. */
  const [emailThreadKey, setEmailThreadKey] = useState<string | null>(null);

  const [tplName, setTplName] = useState('');
  const [tplSlug, setTplSlug] = useState('');
  const [tplCategory, setTplCategory] = useState<EmailTemplateRow['category']>('follow_up');
  const [tplSubject, setTplSubject] = useState('Following up on {{deal.title}}');
  const [tplBody, setTplBody] = useState(
    'Hi {{first_name}},\n\nChecking in on {{deal.title}} for {{company.name}}. You can review the latest quote and e-sign here: {{quote.portal_url}}\n\nBest,\nArchway Team',
  );
  const [savingTpl, setSavingTpl] = useState(false);

  const [seqSlug, setSeqSlug] = useState('post_sample_followup');
  const [seqMailboxId, setSeqMailboxId] = useState('');
  const [seqPersonId, setSeqPersonId] = useState('');
  const [seqDealId, setSeqDealId] = useState('');
  const [seqSteps, setSeqSteps] = useState<SequenceDraftStep[]>([
    {
      delay_hours: 0,
      subject: 'Checking in on your wholesale tasting kit',
      body_text: 'Hi there, wanted to make sure the samples arrived cleanly and see what questions your team has.',
      requires_approval: false,
    },
    {
      delay_hours: 72,
      subject: 'Re: wholesale pricing tiers & Net-30 terms',
      body_text: 'Following up with our volume tiers. Reply directly if you want a custom quote room link.',
      requires_approval: false,
    },
  ]);
  const [enrollingSeq, setEnrollingSeq] = useState(false);
  const [savedSequenceTemplates, setSavedSequenceTemplates] = useState<SavedSequenceTemplate[]>([]);
  const [selectedSequenceSlug, setSelectedSequenceSlug] = useState('');
  const [pendingRun, setPendingRun] = useState<{ id: string; action: CadenceAction } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [tRes, tplRes, cadRes, mbRes, pRes, dRes, seqTplRes] = await Promise.all([
        fetch('/api/crm/inbox/threads').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/email-templates').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/cadences').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/integrations/status').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/objects/person/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ limit: 40 }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/objects/deal/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ limit: 40 }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetch('/api/crm/sequence-templates').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);

      const loadedThreads: InboxThread[] = Array.isArray(tRes?.threads) ? tRes.threads : [];
      setThreads(loadedThreads);
      if (loadedThreads[0] && !selectedThreadKey) {
        setSelectedThreadKey(loadedThreads[0].thread_key);
      }

      if (Array.isArray(tplRes?.templates)) setTemplates(tplRes.templates);
      if (Array.isArray(cadRes?.runs)) setCadences(cadRes.runs);
      if (Array.isArray(seqTplRes?.templates)) {
        setSavedSequenceTemplates(
          (seqTplRes.templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active'),
        );
      }
      const loadedMailboxes = Array.isArray(mbRes?.mailboxes) ? mbRes.mailboxes : [];
      setMailboxes(loadedMailboxes);
      if (loadedMailboxes[0] && !seqMailboxId) setSeqMailboxId(String(loadedMailboxes[0].id));
      const loadedPeople = Array.isArray(pRes?.rows) ? pRes.rows : [];
      setPeople(loadedPeople);
      if (loadedPeople[0] && !seqPersonId) setSeqPersonId(String(loadedPeople[0].id));
      const loadedDeals = Array.isArray(dRes?.rows) ? dRes.rows : [];
      setDeals(loadedDeals);
      if (loadedDeals[0] && !seqDealId) setSeqDealId(String(loadedDeals[0].id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load inbox workspace.');
    } finally {
      setLoading(false);
    }
  }, [selectedThreadKey, seqDealId, seqMailboxId, seqPersonId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const filteredThreads = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return threads.filter((t) => {
      if (threadFilter === 'deal_room') {
        if (!isDealRoomThread(t)) return false;
      } else if (threadFilter !== 'all' && t.latest_direction !== threadFilter) return false;
      if (!q) return true;
      return `${t.record_title} ${t.contact_email ?? ''} ${t.latest_subject}`.toLowerCase().includes(q);
    });
  }, [threadFilter, searchText, threads]);

  const activeThread = useMemo(
    () => filteredThreads.find((t) => t.thread_key === selectedThreadKey) ?? filteredThreads[0] ?? null,
    [filteredThreads, selectedThreadKey],
  );

  // Filtering or searching can open a different thread without a click, so the recipient follows
  // the open thread. Otherwise a reply could go to the previous thread's contact.
  const activeKey = activeThread?.thread_key;
  const activeEmail = activeThread?.contact_email ?? '';
  const activeTitle = activeThread?.record_title ?? '';
  useEffect(() => {
    setReplyToEmail(activeEmail);
    setReplySubject(`Re: ${activeTitle}`);
    setSelectedReplyTpl('');
  }, [activeKey, activeEmail, activeTitle]);

  const inDealRoom = activeThread !== null && isDealRoomThread(activeThread);
  const replyInDealRoom = inDealRoom && emailThreadKey !== activeThread.thread_key;

  const selectThread = (thread: InboxThread) => {
    setSelectedThreadKey(thread.thread_key);
    setEmailThreadKey(null);
  };

  const applyTemplateToReply = (slug: string) => {
    setSelectedReplyTpl(slug);
    const tpl = templates.find((t) => t.slug === slug);
    if (!tpl || !activeThread) return;
    const vars: Record<string, string> = {
      ...SAMPLE_VARS,
      'deal.title': activeThread.record_title,
      first_name: activeThread.contact_email?.split('@')[0] ?? 'there',
    };
    setReplySubject(renderTemplateVariables(tpl.subject_template, vars));
    setReplyBody(renderTemplateVariables(tpl.body_template, vars));
  };

  const appendSentMessage = (threadKey: string, message: InboxMessage) => {
    setThreads((prev) =>
      prev.map((t) =>
        t.thread_key === threadKey
          ? {
              ...t,
              latest_direction: 'outbound',
              latest_subject: message.summary,
              latest_occurred_at: message.occurred_at,
              message_count: t.message_count + 1,
              messages: [...t.messages, message],
            }
          : t,
      ),
    );
  };

  const handleDealRoomReply = async (thread: InboxThread, reply: DealRoomReply) => {
    setErrorMsg(null);
    setNotice(null);
    const comment = await postDealRoomReply(thread.record_id, reply);
    appendSentMessage(thread.thread_key, {
      id: comment.id,
      direction: 'outbound',
      summary: `Deal room reply from ${comment.author_name}`,
      body_text: comment.body_text,
      actor_id: comment.author_name,
      actor_kind: 'person',
      occurred_at: comment.created_at,
    });
    setNotice(`Posted your reply to the ${thread.record_title} deal room.`);
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeThread || !replyToEmail.trim() || !replySubject.trim() || !replyBody.trim()) return;
    setSendingReply(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(activeThread.object_slug)}/records/${encodeURIComponent(activeThread.record_id)}/compose-email`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            to_email: replyToEmail.trim(),
            subject: replySubject.trim(),
            text: replyBody.trim(),
          }),
        },
      );
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorMsg(json.error?.message ?? `Failed to send reply (${res.status}).`);
        return;
      }
      const newMsg: InboxMessage = {
        id: `local-msg-${Date.now()}`,
        direction: 'outbound',
        summary: `Email to ${replyToEmail.trim()}: ${replySubject.trim()}`,
        body_text: replyBody.trim(),
        actor_id: 'operator',
        actor_kind: 'user',
        occurred_at: new Date().toISOString(),
      };
      appendSentMessage(activeThread.thread_key, newMsg);
      setReplyBody('');
      setNotice(`Sent reply to ${replyToEmail.trim()} with signed Reply-To tracking.`);
    } finally {
      setSendingReply(false);
    }
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedSlug = slugify(tplSlug || tplName);
    if (!tplName.trim() || resolvedSlug.length < 2) {
      setErrorMsg('Provide a template name and valid lowercase slug.');
      return;
    }
    setSavingTpl(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/email-templates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: resolvedSlug,
          name: tplName.trim(),
          category: tplCategory,
          subject_template: tplSubject.trim(),
          body_template: tplBody.trim(),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; template?: EmailTemplateRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.template) {
        setErrorMsg(json.error?.message ?? `Could not save template (${res.status}).`);
        return;
      }
      setTemplates((prev) => [json.template!, ...prev.filter((t) => t.slug !== json.template!.slug)]);
      setTplName('');
      setTplSlug('');
      setNotice(`Saved email template "${json.template.name}".`);
    } finally {
      setSavingTpl(false);
    }
  };

  const handleDeleteTemplate = async (slug: string) => {
    const res = await fetch(`/api/crm/email-templates/${encodeURIComponent(slug)}`, { method: 'DELETE' }).catch(() => null);
    if (res && res.ok) {
      setTemplates((prev) => prev.filter((t) => t.slug !== slug));
    }
  };

  const applySequenceTemplate = (slug: string) => {
    setSelectedSequenceSlug(slug);
    const template = savedSequenceTemplates.find((t) => t.slug === slug);
    if (!template) return;
    setSeqSlug(template.slug);
    setSeqSteps(hydrateSequenceSteps(template));
  };

  const handleEnrollSequence = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalizedSlug = slugify(seqSlug);
    if (!normalizedSlug || !seqMailboxId || !seqPersonId || seqSteps.length === 0) {
      setErrorMsg('Select a rep mailbox, target contact, cadence slug, and at least 1 step.');
      return;
    }
    setEnrollingSeq(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/cadences/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cadence_slug: normalizedSlug,
          mailbox_id: seqMailboxId,
          person_id: seqPersonId,
          ...(seqDealId ? { deal_id: seqDealId } : {}),
          steps: seqSteps.map((s) => ({
            delay_hours: Math.max(0, Math.round(Number(s.delay_hours) || 0)),
            subject: s.subject.trim() || 'Follow-up',
            body_text: s.body_text.trim() || 'Checking in.',
            requires_approval: s.requires_approval,
          })),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; run?: CadenceRunRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.run) {
        setErrorMsg(json.error?.message ?? `Enrollment failed (${res.status}).`);
        return;
      }
      setCadences((prev) => [json.run!, ...prev]);
      setNotice(`Enrolled contact in sequence "${normalizedSlug}" with stop-on-reply and opt-out guards.`);
    } finally {
      setEnrollingSeq(false);
    }
  };

  const runCadenceAction = async (run: CadenceRunRow, action: CadenceAction) => {
    if (action === 'cancel' && !window.confirm(`Cancel "${run.cadence_slug}" for this contact? The remaining steps will not send.`)) {
      return;
    }
    setPendingRun({ id: run.id, action });
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/crm/cadences/${encodeURIComponent(run.id)}/${action}`, { method: 'POST' }).catch(() => null);
      const json = (await res?.json().catch(() => null)) as
        | { ok?: boolean; outcome?: string; status?: string; reason?: string; error?: { message?: string } }
        | null
        | undefined;
      const failed = !res?.ok || !json?.ok;
      // A rejected action usually means the run changed elsewhere, so reload either way. loadAll clears the error.
      await loadAll();
      if (failed) {
        setErrorMsg(json?.error?.message ?? `Could not ${action} the sequence (${res?.status ?? 'network error'}).`);
      } else if (action === 'advance') {
        const outcome = (json.outcome ?? json.status ?? 'advanced').replace(/_/g, ' ');
        setNotice(`Sequence "${run.cadence_slug}" status: ${outcome}${json.reason ? ` (${json.reason})` : ''}.`);
      } else {
        const done = { pause: 'Paused', resume: 'Resumed', cancel: 'Cancelled' }[action];
        setNotice(`${done} sequence "${run.cadence_slug}".`);
      }
    } finally {
      setPendingRun(null);
    }
  };

  const livePreviewSubject = useMemo(() => renderTemplateVariables(tplSubject, SAMPLE_VARS), [tplSubject]);
  const livePreviewBody = useMemo(() => renderTemplateVariables(tplBody, SAMPLE_VARS), [tplBody]);

  return (
    <div style={{ display: 'grid', gap: '1.125rem' }}>
      <div className="crm-underline-bar">
        <div className="crm-underline-tabs" role="tablist" aria-label="Inbox, templates, and sequences">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'threads'}
            data-active={tab === 'threads'}
            className="crm-underline-tab"
            onClick={() => setTab('threads')}
          >
            <Inbox size={13} />
            Threads ({threads.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'templates'}
            data-active={tab === 'templates'}
            className="crm-underline-tab"
            onClick={() => setTab('templates')}
          >
            <FileText size={13} />
            Templates ({templates.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sequences'}
            data-active={tab === 'sequences'}
            className="crm-underline-tab"
            onClick={() => setTab('sequences')}
          >
            <Workflow size={13} />
            Sequences ({cadences.length})
          </button>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', paddingBottom: '0.5rem' }}>
          <Link href="/governance" className="crm-btn crm-btn-sm">
            Mailboxes &amp; OAuth →
          </Link>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={13} /> {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>

      {notice && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
        >
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && <div className="crm-gate-callout">{errorMsg}</div>}

      {tab === 'threads' && (
        <div className="crm-inbox-grid">
          <div className="crm-card" style={{ gap: '0.625rem', alignContent: 'start' }}>
            <input
              aria-label="Search inbox threads"
              className="crm-input"
              style={{ width: '100%', minHeight: '2rem', fontSize: '0.8125rem' }}
              placeholder="Search contact, deal, or subject..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
            <div role="group" aria-label="Filter threads" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              {THREAD_FILTERS.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={threadFilter === value}
                  className={`crm-btn crm-btn-sm ${threadFilter === value ? 'crm-btn-primary' : ''}`}
                  style={{ borderRadius: '999px' }}
                  onClick={() => setThreadFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>

            {filteredThreads.length === 0 ? (
              <p className="crm-muted" style={{ margin: '0.5rem 0', fontSize: '0.8125rem' }}>
                {threadFilter === 'deal_room'
                  ? 'No Deal Room questions match. Questions buyers ask in their deal room appear here.'
                  : 'No email threads match this filter yet. Send a 1:1 email or receive a signed Reply-To message to see threads here.'}
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.375rem' }}>
                {filteredThreads.map((t) => {
                  const selected = activeThread?.thread_key === t.thread_key;
                  return (
                    <button
                      key={t.thread_key}
                      type="button"
                      onClick={() => selectThread(t)}
                      style={{
                        textAlign: 'left',
                        padding: '0.625rem',
                        borderRadius: '8px',
                        border: `1px solid ${selected ? 'var(--ds-brand)' : 'var(--ds-line)'}`,
                        backgroundColor: selected
                          ? 'color-mix(in srgb, var(--ds-brand) 8%, var(--ds-card))'
                          : 'var(--ds-card)',
                        cursor: 'pointer',
                        display: 'grid',
                        gap: '0.25rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <strong style={{ fontSize: '0.8125rem' }}>{t.record_title}</strong>
                        <span
                          className={`crm-pill ${t.latest_direction === 'inbound' ? 'crm-pill-ok' : ''}`}
                          style={{ fontSize: '0.6875rem' }}
                        >
                          {t.latest_direction}
                        </span>
                      </div>
                      <div className="crm-muted" style={{ fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {t.latest_subject}
                      </div>
                      <div className="crm-dim" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.6875rem' }}>
                        <span className="crm-mono">{t.contact_email ?? t.object_slug}</span>
                        <span>{formatRelativeTime(t.latest_occurred_at)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: 'grid', gap: '0.875rem', minWidth: 0, alignContent: 'start' }}>
            {!activeThread ? (
              <div className="crm-empty-card">
                <Mail size={22} />
                <strong>Select a thread to view conversation history</strong>
                <p className="crm-muted" style={{ margin: 0 }}>
                  Inbound buyer replies on signed Reply-To addresses and synced mailbox messages thread automatically by record.
                </p>
              </div>
            ) : (
              <>
                <div className="crm-card">
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div>
                      <strong style={{ fontSize: '0.9375rem' }}>{activeThread.record_title}</strong>
                      <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                        {activeThread.contact_email ?? 'No primary email'} · {activeThread.message_count} message{activeThread.message_count === 1 ? '' : 's'}
                      </div>
                    </div>
                    <Link
                      href={`/records/${activeThread.object_slug}/${activeThread.record_id}`}
                      className="crm-btn crm-btn-sm"
                    >
                      Open Record 360 →
                    </Link>
                  </div>

                  <div style={{ display: 'grid', gap: '0.625rem', maxHeight: '22rem', overflowY: 'auto' }}>
                    {activeThread.messages.map((m) => (
                      <div
                        key={m.id}
                        style={{
                          padding: '0.75rem',
                          borderRadius: '8px',
                          border: '1px solid var(--ds-line)',
                          backgroundColor: m.direction === 'inbound' ? 'var(--ds-subtle)' : 'var(--ds-card)',
                          display: 'grid',
                          gap: '0.25rem',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                          <span className={`crm-pill ${m.direction === 'inbound' ? 'crm-pill-ok' : 'crm-pill-agent'}`}>
                            {messageLabel(m)}
                          </span>
                          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                            {formatRelativeTime(m.occurred_at)}
                          </span>
                        </div>
                        <div style={{ fontWeight: 600, fontSize: '0.8125rem' }}>{m.summary}</div>
                        {m.body_text && (
                          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', whiteSpace: 'pre-wrap' }}>
                            {m.body_text}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {inDealRoom && (
                  <div role="group" aria-label="Reply channel" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                    <button
                      type="button"
                      aria-pressed={replyInDealRoom}
                      className={`crm-btn crm-btn-sm ${replyInDealRoom ? 'crm-btn-primary' : ''}`}
                      onClick={() => setEmailThreadKey(null)}
                    >
                      <MessagesSquare size={13} /> Reply in Deal Room
                    </button>
                    <button
                      type="button"
                      aria-pressed={!replyInDealRoom}
                      className={`crm-btn crm-btn-sm ${replyInDealRoom ? '' : 'crm-btn-primary'}`}
                      onClick={() => setEmailThreadKey(activeThread.thread_key)}
                    >
                      <Mail size={13} /> Reply by email
                    </button>
                  </div>
                )}

                {replyInDealRoom && (
                  <section className="crm-card" aria-label="Reply in Deal Room">
                    <div>
                      <strong style={{ fontSize: '0.875rem' }}>Reply in Deal Room</strong>
                      <div className="crm-dim">The buyer sees this on their portal right away. It is also logged in this thread.</div>
                    </div>
                    <DealRoomReplyComposer
                      key={activeThread.thread_key}
                      placeholder="Answer the buyer's question..."
                      onSend={(reply) => handleDealRoomReply(activeThread, reply)}
                    />
                  </section>
                )}

                {!replyInDealRoom && (
                  <form className="crm-card" onSubmit={handleSendReply}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <strong style={{ fontSize: '0.875rem' }}>Reply in Thread</strong>
                      {templates.length > 0 && (
                        <select
                          aria-label="Insert email template"
                          className="crm-select"
                          style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                          value={selectedReplyTpl}
                          onChange={(e) => applyTemplateToReply(e.target.value)}
                        >
                          <option value="">Insert template...</option>
                          {templates.map((t) => (
                            <option key={t.slug} value={t.slug}>
                              {t.name} ({t.category})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.5rem' }}>
                      <input
                        aria-label="Reply recipient email"
                        className="crm-input"
                        type="email"
                        required
                        placeholder="buyer@company.com"
                        value={replyToEmail}
                        onChange={(e) => setReplyToEmail(e.target.value)}
                      />
                      <input
                        aria-label="Reply subject"
                        className="crm-input"
                        required
                        placeholder="Subject line"
                        value={replySubject}
                        onChange={(e) => setReplySubject(e.target.value)}
                      />
                    </div>
                    <textarea
                      aria-label="Reply body"
                      className="crm-textarea"
                      required
                      placeholder="Write your reply (automatically attaches signed Reply-To tracking)..."
                      value={replyBody}
                      onChange={(e) => setReplyBody(e.target.value)}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <span className="crm-dim">Consent-checked · Signed reply+ tracking</span>
                      <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={sendingReply}>
                        <Send size={13} /> {sendingReply ? 'Sending...' : 'Send Reply'}
                      </button>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'templates' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <form className="crm-card" onSubmit={handleSaveTemplate} style={{ display: 'grid', gap: '0.75rem' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Create Reusable Email Template</h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: '0.5rem' }}>
              <input
                className="crm-input"
                required
                placeholder="Template name (e.g. Quote Follow-Up)"
                value={tplName}
                onChange={(e) => {
                  setTplName(e.target.value);
                  if (!tplSlug) setTplSlug(slugify(e.target.value));
                }}
              />
              <input
                className="crm-input crm-mono"
                required
                placeholder="slug (e.g. quote_followup)"
                value={tplSlug}
                onChange={(e) => setTplSlug(e.target.value)}
              />
              <select
                aria-label="Template category"
                className="crm-select"
                value={tplCategory}
                onChange={(e) => setTplCategory(e.target.value as EmailTemplateRow['category'])}
              >
                <option value="follow_up">Follow-up</option>
                <option value="quote_send">Quote Send</option>
                <option value="intro">Warm Intro</option>
                <option value="renewal">Renewal</option>
                <option value="onboarding">Onboarding</option>
                <option value="other">Other</option>
              </select>
            </div>
            <input
              aria-label="Template subject"
              className="crm-input"
              required
              placeholder="Subject template with {{variables}}"
              value={tplSubject}
              onChange={(e) => setTplSubject(e.target.value)}
            />
            <textarea
              aria-label="Template body"
              className="crm-textarea"
              style={{ minHeight: '6.5rem' }}
              required
              value={tplBody}
              onChange={(e) => setTplBody(e.target.value)}
            />
            <div
              style={{
                padding: '0.625rem 0.75rem',
                borderRadius: '6px',
                border: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-subtle)',
                fontSize: '0.75rem',
                display: 'grid',
                gap: '0.25rem',
              }}
            >
              <span className="crm-dim">Live Merge Preview (Northstar Roasters sample)</span>
              <strong>{livePreviewSubject}</strong>
              <div className="crm-muted" style={{ whiteSpace: 'pre-wrap' }}>{livePreviewBody}</div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={savingTpl}>
                <Plus size={13} /> {savingTpl ? 'Saving...' : 'Save Template'}
              </button>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Template</th>
                  <th>Category</th>
                  <th>Subject</th>
                  <th>Merge Tokens</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {templates.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No email templates yet. Create your first reusable template above.
                    </td>
                  </tr>
                ) : (
                  templates.map((t) => (
                    <tr key={t.id || t.slug}>
                      <td>
                        <strong>{t.name}</strong>
                        <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{t.slug}</div>
                      </td>
                      <td>
                        <span className="crm-pill">{formatHumanLabel(t.category)}</span>
                      </td>
                      <td className="crm-muted">{t.subject_template}</td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                          {(t.variables_json ?? []).map((v) => (
                            <span key={v} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                              {`{{${v}}}`}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          aria-label={`Delete template ${t.name}`}
                          onClick={() => void handleDeleteTemplate(t.slug)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'sequences' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <SequenceTemplatesPanel onEnrolled={() => void loadAll()} />

          <form className="crm-card" onSubmit={handleEnrollSequence} style={{ display: 'grid', gap: '0.75rem' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Multi-Step Sequence Builder &amp; Enrollment</h2>
              <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
                Sends via rep work mailbox (Lane 1) and stops automatically on buyer reply, consent opt-out, or deal close.
              </p>
            </div>

            <select
              aria-label="Load saved sequence template"
              className="crm-select"
              style={{ width: '100%', minWidth: 0 }}
              value={selectedSequenceSlug}
              onChange={(e) => applySequenceTemplate(e.target.value)}
            >
              <option value="">Load saved template (optional)</option>
              {savedSequenceTemplates.map((t) => (
                <option key={t.slug} value={t.slug}>
                  {t.name} ({t.steps_json.length} step{t.steps_json.length === 1 ? '' : 's'})
                </option>
              ))}
            </select>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: '0.5rem' }}>
              <input
                aria-label="Sequence slug"
                className="crm-input crm-mono"
                required
                placeholder="cadence_slug"
                value={seqSlug}
                onChange={(e) => {
                  setSeqSlug(e.target.value);
                  setSelectedSequenceSlug('');
                }}
              />
              <select
                aria-label="Sending mailbox"
                className="crm-select"
                value={seqMailboxId}
                onChange={(e) => setSeqMailboxId(e.target.value)}
              >
                {mailboxes.length === 0 && <option value="">No mailboxes connected</option>}
                {mailboxes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.email_address} ({m.provider})
                  </option>
                ))}
              </select>
              <select
                aria-label="Target contact"
                className="crm-select"
                value={seqPersonId}
                onChange={(e) => setSeqPersonId(e.target.value)}
              >
                {people.length === 0 && <option value="">No contacts</option>}
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {`${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || p.primary_email_norm || p.id}
                  </option>
                ))}
              </select>
              <select
                aria-label="Linked deal"
                className="crm-select"
                value={seqDealId}
                onChange={(e) => setSeqDealId(e.target.value)}
              >
                <option value="">No linked deal</option>
                {deals.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
            </div>

            <div style={{ display: 'grid', gap: '0.5rem' }}>
              {seqSteps.map((step, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: '0.625rem',
                    borderRadius: '8px',
                    border: '1px solid var(--ds-line)',
                    backgroundColor: 'var(--ds-subtle)',
                    display: 'grid',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <strong className="crm-mono" style={{ fontSize: '0.75rem' }}>
                      Step {idx + 1}
                    </strong>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.75rem' }}>
                        <span className="crm-dim">Delay (hrs)</span>
                        <input
                          className="crm-input crm-num"
                          style={{ width: '4.5rem', minHeight: '1.75rem', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                          type="number"
                          min="0"
                          value={step.delay_hours}
                          onChange={(e) =>
                            setSeqSteps((prev) =>
                              prev.map((s, i) => (i === idx ? { ...s, delay_hours: Number(e.target.value) || 0 } : s)),
                            )
                          }
                        />
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.75rem' }}>
                        <input
                          type="checkbox"
                          checked={step.requires_approval}
                          onChange={(e) =>
                            setSeqSteps((prev) =>
                              prev.map((s, i) => (i === idx ? { ...s, requires_approval: e.target.checked } : s)),
                            )
                          }
                        />
                        Warrant gate
                      </label>
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        disabled={seqSteps.length <= 1}
                        onClick={() => setSeqSteps((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label={`Remove step ${idx + 1}`}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <input
                    className="crm-input"
                    style={{ minHeight: '1.875rem', fontSize: '0.8125rem', backgroundColor: 'var(--ds-card)' }}
                    placeholder="Step email subject"
                    value={step.subject}
                    onChange={(e) =>
                      setSeqSteps((prev) =>
                        prev.map((s, i) => (i === idx ? { ...s, subject: e.target.value } : s)),
                      )
                    }
                  />
                  <textarea
                    className="crm-textarea"
                    style={{ minHeight: '3.5rem', fontSize: '0.8125rem', backgroundColor: 'var(--ds-card)' }}
                    placeholder="Step email body"
                    value={step.body_text}
                    onChange={(e) =>
                      setSeqSteps((prev) =>
                        prev.map((s, i) => (i === idx ? { ...s, body_text: e.target.value } : s)),
                      )
                    }
                  />
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() =>
                  setSeqSteps((prev) => [
                    ...prev,
                    { delay_hours: 96, subject: 'Quick follow-up', body_text: 'Let me know if you want to review options.', requires_approval: false },
                  ])
                }
              >
                <Plus size={12} /> Add Step
              </button>
              <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={enrollingSeq}>
                <Play size={12} /> {enrollingSeq ? 'Enrolling...' : 'Enroll in Sequence'}
              </button>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Sequence</th>
                  <th>Progress</th>
                  <th>Status</th>
                  <th>Stop Reason</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {cadences.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No active sequence runs yet. Enroll a contact above to start automated follow-ups.
                    </td>
                  </tr>
                ) : (
                  cadences.map((run) => {
                    const totalSteps = Array.isArray(run.steps_json) ? run.steps_json.length : 1;
                    const stepIdx = run.current_step ?? run.current_step_idx ?? 0;
                    const actions: CadenceAction[] =
                      run.status === 'active'
                        ? ['advance', 'pause', 'cancel']
                        : run.status === 'paused'
                          ? ['resume', 'cancel']
                          : [];
                    return (
                      <tr key={run.id}>
                        <td className="crm-mono" style={{ fontWeight: 600 }}>{run.cadence_slug}</td>
                        <td className="crm-mono">
                          Step {Math.min(stepIdx + 1, totalSteps)} / {totalSteps}
                        </td>
                        <td>
                          <span className={`crm-pill ${cadenceStatusTone(run.status)}`}>
                            {formatHumanLabel(run.status)}
                          </span>
                        </td>
                        <td className="crm-muted">{run.stopped_reason ?? run.stop_reason ?? '—'}</td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '0.375rem' }}>
                            {actions.map((action) => {
                              const { label, busy, Icon } = CADENCE_ACTIONS[action];
                              const pending = pendingRun?.id === run.id && pendingRun.action === action;
                              return (
                                <button
                                  key={action}
                                  type="button"
                                  className={`crm-btn crm-btn-sm ${action === 'cancel' ? 'crm-btn-ghost' : ''}`}
                                  disabled={pendingRun !== null}
                                  onClick={() => void runCadenceAction(run, action)}
                                >
                                  <Icon size={12} /> {pending ? busy : label}
                                </button>
                              );
                            })}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
