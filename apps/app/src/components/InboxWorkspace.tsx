'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from 'react';
import {
  Archive,
  ArchiveRestore,
  FileText,
  Inbox,
  Mail,
  MessagesSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  StickyNote,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import { renderTemplateVariables } from '@archwayai/crm-contracts';
import { formatCaptureConfidence } from '@/components/AutoCaptureQueueCard';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { DealRoomReplyComposer, postDealRoomReply } from '@/components/DealRoomSellerPanel';
import type { DealRoomReply } from '@/components/DealRoomSellerPanel';
import {
  aiEngineLabel,
  asObject,
  asText,
  CitationChips,
  crmRequest,
  errorMessage,
  parseAiMeta,
  parseCitations,
  type AgentAiMeta,
  type AgentCitation,
} from '@/components/RevenueAgentDrawer';
import { SequenceTemplatesPanel } from '@/components/SequenceTemplatesPanel';
import { FirstRunSyncCard } from '@/components/FirstRunSyncCard';
import { isDealRoomActivity, isDealRoomThread } from '@/lib/deal-room-helpers';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

type InboxTab = 'threads' | 'templates' | 'sequences';

const THREAD_FILTERS = [
  { value: 'open', label: 'Open' },
  { value: 'snoozed', label: 'Snoozed' },
  { value: 'closed', label: 'Closed' },
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'inbound', label: 'Inbound' },
  { value: 'outbound', label: 'Outbound' },
  { value: 'deal_room', label: 'Deal Room Q&A' },
  { value: 'all', label: 'All' },
] as const;
type ThreadFilter = (typeof THREAD_FILTERS)[number]['value'];

const EMPTY_FILTER_TEXT: Partial<Record<ThreadFilter, string>> = {
  open: 'No open threads match. Snoozed and closed threads are under their own filters.',
  snoozed: 'No snoozed threads match. Snooze a thread to hide it from Open until you need it.',
  closed: 'No closed threads match.',
  unassigned: 'Every matching thread has an owner.',
  deal_room: 'No Deal Room questions match. Questions buyers ask in their deal room appear here.',
};

interface InboxMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  summary: string;
  body_text: string | null;
  actor_id: string;
  actor_kind: string;
  occurred_at: string;
}

type TriageStatus = 'open' | 'snoozed' | 'closed';
type TriagePriority = 'normal' | 'high' | 'urgent';

interface TriageState {
  status: TriageStatus;
  assignee_actor_id: string | null;
  priority: TriagePriority;
  snoozed_until: string | null;
  tags?: string[];
  updated_at?: string | null;
}

type TriagePatch = Partial<Pick<TriageState, 'status' | 'assignee_actor_id' | 'priority' | 'snoozed_until'>>;

interface InternalNote {
  id: string;
  author_actor_id: string;
  author_name?: string | null;
  body_text: string;
  mentions?: string[];
  created_at: string;
}

const DEFAULT_TRIAGE: TriageState = { status: 'open', assignee_actor_id: null, priority: 'normal', snoozed_until: null };

const TRIAGE_PRIORITY_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'High' },
  { value: 'urgent', label: 'Urgent' },
];

const EMAIL_TEMPLATE_CATEGORY_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'follow_up', label: 'Follow-up' },
  { value: 'quote_send', label: 'Quote Send' },
  { value: 'intro', label: 'Warm Intro' },
  { value: 'renewal', label: 'Renewal' },
  { value: 'onboarding', label: 'Onboarding' },
  { value: 'other', label: 'Other' },
];

const COPILOT_TONES = [
  { value: 'concise', label: 'Concise' },
  { value: 'warm', label: 'Warm' },
  { value: 'executive', label: 'Executive' },
  { value: 'handle_objection', label: 'Handle Objection' },
] as const;
type CopilotTone = (typeof COPILOT_TONES)[number]['value'];

interface CopilotDraft {
  body: string;
  rationale: string;
  nextStep: string;
  confidence: number | null;
  citations: AgentCitation[];
  aiMeta: AgentAiMeta;
}

/** An unsent reply. The subject stays unset until someone changes the default. */
interface ReplyDraft {
  subject?: string;
  body?: string;
  copilot?: CopilotDraft;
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
  triage_state?: TriageState;
  internal_notes?: InternalNote[];
  internal_note_count?: number;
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

const SNOOZE_PRESETS = [
  { value: '2h', label: '2 hours' },
  { value: 'tomorrow_9am', label: 'Tomorrow 9am' },
  { value: 'next_monday', label: 'Next Monday' },
] as const;
type SnoozePreset = (typeof SNOOZE_PRESETS)[number]['value'];

/** Day presets wake at 9am in the viewer's time zone. On a Monday, `next_monday` is a week away. */
export function computeSnoozeUntilIso(preset: SnoozePreset, nowMs: number = Date.now()): string {
  if (preset === '2h') return new Date(nowMs + 2 * 3_600_000).toISOString();
  const wake = new Date(nowMs);
  const days = preset === 'tomorrow_9am' ? 1 : (8 - wake.getDay()) % 7 || 7;
  wake.setDate(wake.getDate() + days);
  wake.setHours(9, 0, 0, 0);
  return wake.toISOString();
}

/** A thread without triage state is open, and so is one whose snooze has run out. */
function triageStatus(state?: { status?: string; snoozed_until?: string | null }): string {
  if (state?.status === 'snoozed' && state.snoozed_until && Date.parse(state.snoozed_until) <= Date.now()) return 'open';
  return state?.status ?? 'open';
}

export function matchesInboxTriageFilter(
  thread: {
    triage_state?: { status?: string; assignee_actor_id?: string | null; snoozed_until?: string | null };
    object_slug?: string;
    latest_subject?: string;
    latest_direction?: string;
    messages?: Array<{ summary?: string; actor_id?: string; actor_kind?: string }>;
  },
  filter: string,
  currentActorId?: string | null,
): boolean {
  const assignee = thread.triage_state?.assignee_actor_id;
  switch (filter) {
    case 'open':
    case 'snoozed':
    case 'closed':
      return triageStatus(thread.triage_state) === filter;
    case 'unassigned':
      return !assignee;
    case 'mine':
      return Boolean(currentActorId) && assignee === currentActorId;
    case 'inbound':
    case 'outbound':
      return thread.latest_direction === filter;
    case 'deal_room':
      return isDealRoomThread({
        object_slug: thread.object_slug ?? 'deal',
        latest_subject: thread.latest_subject ?? '',
        messages: (thread.messages ?? []).map((m) => ({ summary: m.summary ?? '', actor_kind: m.actor_kind })),
      });
    default:
      return filter === 'all';
  }
}

/** Matches how the API reads mentions, so the preview shows who will be notified. */
const MENTION_RE = /(?<![\p{L}\p{N}_%+@-])@([a-zA-Z][a-zA-Z0-9._-]{1,63})(?![a-zA-Z0-9._-])/gu;

/** Finds unique, lowercased `@handle` mentions, in order and without the `@`. */
export function extractDraftMentionPreview(text: string): string[] {
  const handles = [...text.matchAll(MENTION_RE)].map((m) => m[1]!.replace(/[._-]+$/, '').toLowerCase());
  return [...new Set(handles.filter((h) => h.length >= 2))];
}

function noteCount(thread: InboxThread): number {
  return Math.max(thread.internal_note_count ?? 0, thread.internal_notes?.length ?? 0);
}

function formatWakeTime(iso: string | null | undefined): string {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return 'Snoozed';
  return `Snoozed until ${date.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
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

/** `currentActorId` defaults to the standalone operator, the actor the API proxy uses without Console sign-in. */
export function InboxWorkspace({
  currentActorId = 'operator',
  initialData = null,
}: {
  currentActorId?: string;
  initialData?: Record<string, unknown> | null;
}) {
  const hasInitial = Boolean(initialData?.ok && Array.isArray(initialData.threads));
  const initialThreads = hasInitial ? (initialData!.threads as InboxThread[]) : [];
  const initialTemplates = hasInitial && Array.isArray(initialData!.templates) ? (initialData!.templates as EmailTemplateRow[]) : [];
  const initialCadences = hasInitial && Array.isArray(initialData!.cadences) ? (initialData!.cadences as CadenceRunRow[]) : [];
  const initialMailboxes =
    hasInitial && Array.isArray(initialData!.mailboxes)
      ? (initialData!.mailboxes as Array<{ id: string; email_address: string; provider: string }>)
      : [];
  const initialPeople =
    hasInitial && Array.isArray(initialData!.people)
      ? (initialData!.people as Array<{ id: string; first_name?: string; last_name?: string; primary_email_norm?: string }>)
      : [];
  const initialDeals =
    hasInitial && Array.isArray(initialData!.deals)
      ? (initialData!.deals as Array<{ id: string; title: string }>)
      : [];
  const initialSeqTemplates =
    hasInitial && Array.isArray(initialData!.sequence_templates)
      ? (initialData!.sequence_templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active')
      : [];

  const [tab, setTab] = useState<InboxTab>('threads');
  useEffect(() => {
    const qTab = new URLSearchParams(window.location.search).get('tab');
    if (qTab === 'sequences' || qTab === 'templates' || qTab === 'threads') {
      setTab(qTab);
    }
  }, []);
  const [threads, setThreads] = useState<InboxThread[]>(initialThreads);
  const [templates, setTemplates] = useState<EmailTemplateRow[]>(initialTemplates);
  const [cadences, setCadences] = useState<CadenceRunRow[]>(initialCadences);
  const [mailboxes, setMailboxes] = useState<Array<{ id: string; email_address: string; provider: string }>>(initialMailboxes);
  const [people, setPeople] = useState<Array<{ id: string; first_name?: string; last_name?: string; primary_email_norm?: string }>>(initialPeople);
  const [deals, setDeals] = useState<Array<{ id: string; title: string }>>(initialDeals);
  const [loading, setLoading] = useState(!hasInitial);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  /** `null` until someone picks a filter. */
  const [pickedFilter, setPickedFilter] = useState<ThreadFilter | null>(null);
  const [searchText, setSearchText] = useState('');
  const [selectedThreadKey, setSelectedThreadKey] = useState<string>(initialThreads[0]?.thread_key ?? '');
  const [replyToEmail, setReplyToEmail] = useState('');
  /** Unsent replies by thread, so triaging one thread cannot carry its draft to another buyer. */
  const [replyDrafts, setReplyDrafts] = useState<Record<string, ReplyDraft>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [copilotTone, setCopilotTone] = useState<CopilotTone>('concise');
  const [draftingKey, setDraftingKey] = useState<string | null>(null);
  const [savingTriage, setSavingTriage] = useState(false);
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
  const [seqMailboxId, setSeqMailboxId] = useState(initialMailboxes[0] ? String(initialMailboxes[0].id) : '');
  const [seqPersonId, setSeqPersonId] = useState(initialPeople[0] ? String(initialPeople[0].id) : '');
  const [seqDealId, setSeqDealId] = useState(initialDeals[0] ? String(initialDeals[0].id) : '');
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
  const [savedSequenceTemplates, setSavedSequenceTemplates] = useState<SavedSequenceTemplate[]>(initialSeqTemplates);
  const [selectedSequenceSlug, setSelectedSequenceSlug] = useState('');
  const [pendingRun, setPendingRun] = useState<{ id: string; action: CadenceAction } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const bootRes = await fetch('/api/crm/inbox/bootstrap')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (bootRes?.ok && Array.isArray(bootRes.threads)) {
        const loadedThreads: InboxThread[] = bootRes.threads;
        setThreads(loadedThreads);
        setSelectedThreadKey((key) => key || (loadedThreads[0]?.thread_key ?? ''));
        if (Array.isArray(bootRes.templates)) setTemplates(bootRes.templates);
        if (Array.isArray(bootRes.cadences)) setCadences(bootRes.cadences);
        if (Array.isArray(bootRes.sequence_templates)) {
          setSavedSequenceTemplates(
            (bootRes.sequence_templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active'),
          );
        }
        const loadedMailboxes = Array.isArray(bootRes.mailboxes) ? bootRes.mailboxes : [];
        setMailboxes(loadedMailboxes);
        if (loadedMailboxes[0]) setSeqMailboxId((id) => id || String(loadedMailboxes[0].id));
        const loadedPeople = Array.isArray(bootRes.people) ? bootRes.people : [];
        setPeople(loadedPeople);
        if (loadedPeople[0]) setSeqPersonId((id) => id || String(loadedPeople[0].id));
        const loadedDeals = Array.isArray(bootRes.deals) ? bootRes.deals : [];
        setDeals(loadedDeals);
        if (loadedDeals[0]) setSeqDealId((id) => id || String(loadedDeals[0].id));
        return;
      }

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
      setSelectedThreadKey((key) => key || (loadedThreads[0]?.thread_key ?? ''));

      if (Array.isArray(tplRes?.templates)) setTemplates(tplRes.templates);
      if (Array.isArray(cadRes?.runs)) setCadences(cadRes.runs);
      if (Array.isArray(seqTplRes?.templates)) {
        setSavedSequenceTemplates(
          (seqTplRes.templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active'),
        );
      }
      const loadedMailboxes = Array.isArray(mbRes?.mailboxes) ? mbRes.mailboxes : [];
      setMailboxes(loadedMailboxes);
      if (loadedMailboxes[0]) setSeqMailboxId((id) => id || String(loadedMailboxes[0].id));
      const loadedPeople = Array.isArray(pRes?.rows) ? pRes.rows : [];
      setPeople(loadedPeople);
      if (loadedPeople[0]) setSeqPersonId((id) => id || String(loadedPeople[0].id));
      const loadedDeals = Array.isArray(dRes?.rows) ? dRes.rows : [];
      setDeals(loadedDeals);
      if (loadedDeals[0]) setSeqDealId((id) => id || String(loadedDeals[0].id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load inbox workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (hasInitial) return;
    void loadAll();
  }, [hasInitial, loadAll]);

  const filterCounts = useMemo(
    () =>
      Object.fromEntries(
        THREAD_FILTERS.map(({ value }) => [value, threads.filter((t) => matchesInboxTriageFilter(t, value, currentActorId)).length]),
      ) as Record<ThreadFilter, number>,
    [threads, currentActorId],
  );
  const threadFilter = pickedFilter ?? (filterCounts.open > 0 || threads.length === 0 ? 'open' : 'all');

  const filteredThreads = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return threads.filter((t) => {
      if (!matchesInboxTriageFilter(t, threadFilter, currentActorId)) return false;
      if (!q) return true;
      return `${t.record_title} ${t.contact_email ?? ''} ${t.latest_subject}`.toLowerCase().includes(q);
    });
  }, [threadFilter, searchText, threads, currentActorId]);

  const activeThread = useMemo(
    () => filteredThreads.find((t) => t.thread_key === selectedThreadKey) ?? filteredThreads[0] ?? null,
    [filteredThreads, selectedThreadKey],
  );

  // Filtering or searching can open a different thread without a click, so the recipient follows
  // the open thread. Otherwise a reply could go to the previous thread's contact.
  const activeKey = activeThread?.thread_key;
  const activeEmail = activeThread?.contact_email ?? '';
  useEffect(() => {
    setReplyToEmail(activeEmail);
    setSelectedReplyTpl('');
  }, [activeKey, activeEmail]);

  const replyDraft = (activeKey && replyDrafts[activeKey]) || {};
  const replySubject = replyDraft.subject ?? `Re: ${activeThread?.record_title ?? ''}`;
  const replyBody = replyDraft.body ?? '';
  const updateReplyDraft = (threadKey: string, patch: ReplyDraft) =>
    setReplyDrafts((prev) => ({ ...prev, [threadKey]: { ...prev[threadKey], ...patch } }));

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
    updateReplyDraft(activeThread.thread_key, {
      subject: renderTemplateVariables(tpl.subject_template, vars),
      body: renderTemplateVariables(tpl.body_template, vars),
      copilot: undefined,
    });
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
      setReplyDrafts((prev) => ({ ...prev, [activeThread.thread_key]: {} }));
      setNotice(`Sent reply to ${replyToEmail.trim()} with signed Reply-To tracking.`);
    } finally {
      setSendingReply(false);
    }
  };

  const patchThread = (threadKey: string, change: (thread: InboxThread) => Partial<InboxThread>) =>
    setThreads((prev) => prev.map((t) => (t.thread_key === threadKey ? { ...t, ...change(t) } : t)));

  const handleTriage = async (thread: InboxThread, patch: TriagePatch, done: string) => {
    setSavingTriage(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const json = await crmRequest(`inbox/threads/${encodeURIComponent(thread.thread_key)}/state`, 'PATCH', { ...patch });
      const saved = asObject(json.triage_state ?? json.state) as Partial<TriageState>;
      patchThread(thread.thread_key, (t) => ({ triage_state: { ...DEFAULT_TRIAGE, ...t.triage_state, ...patch, ...saved } }));
      setNotice(`${thread.record_title}: ${done}`);
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setSavingTriage(false);
    }
  };

  /** Throws on failure so the notes panel can show the error beside the unsaved note. */
  const handleAddNote = async (thread: InboxThread, bodyText: string) => {
    const json = await crmRequest(`inbox/threads/${encodeURIComponent(thread.thread_key)}/notes`, 'POST', { body_text: bodyText });
    const saved = asObject(json.note) as Partial<InternalNote>;
    const note: InternalNote = {
      id: `local-note-${Date.now()}`,
      author_actor_id: currentActorId,
      body_text: bodyText,
      created_at: new Date().toISOString(),
      ...saved,
    };
    patchThread(thread.thread_key, (t) => ({
      internal_notes: [...(t.internal_notes ?? []), note],
      internal_note_count: noteCount(t) + 1,
    }));
    setNoteDrafts((prev) => ({ ...prev, [thread.thread_key]: '' }));
  };

  const handleCopilotDraft = async (thread: InboxThread) => {
    const current = replyDrafts[thread.thread_key];
    const typed = current?.body?.trim() && current.body !== current.copilot?.body;
    if (typed && !window.confirm('Replace the reply you have written with a Copilot draft?')) return;
    setDraftingKey(thread.thread_key);
    setErrorMsg(null);
    setNotice(null);
    try {
      const json = await crmRequest(`inbox/threads/${encodeURIComponent(thread.thread_key)}/copilot-draft`, 'POST', { tone: copilotTone });
      const draft = { ...json, ...asObject(json.draft) } as Record<string, unknown>;
      const body = asText(draft.body_text, draft.body);
      if (!body) throw new Error('Copilot returned an empty draft. Try again.');
      updateReplyDraft(thread.thread_key, {
        subject: asText(draft.subject) || current?.subject,
        body,
        copilot: {
          body,
          rationale: asText(draft.rationale),
          nextStep: asText(draft.suggested_next_step),
          confidence: draft.confidence == null ? null : Number(draft.confidence),
          citations: parseCitations(draft.citations),
          aiMeta: parseAiMeta(draft.ai_meta),
        },
      });
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setDraftingKey(null);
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

  const replyTemplateOptions = useMemo<CrmSelectOption[]>(
    () =>
      templates.map((t) => ({
        value: t.slug,
        label: t.name,
        hint: formatHumanLabel(t.category),
      })),
    [templates],
  );

  const savedSequenceOptions = useMemo<CrmSelectOption[]>(
    () =>
      savedSequenceTemplates.map((t) => ({
        value: t.slug,
        label: t.name,
        hint: `${t.steps_json.length} step${t.steps_json.length === 1 ? '' : 's'}`,
      })),
    [savedSequenceTemplates],
  );

  const mailboxOptions = useMemo<CrmSelectOption[]>(
    () =>
      mailboxes.map((m) => ({
        value: m.id,
        label: m.email_address,
        hint: formatHumanLabel(m.provider),
      })),
    [mailboxes],
  );

  const personOptions = useMemo<CrmSelectOption[]>(
    () =>
      people.map((p) => {
        const fullName = `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim();
        return {
          value: p.id,
          label: fullName || p.primary_email_norm || p.id,
          hint: fullName && p.primary_email_norm ? p.primary_email_norm : undefined,
        };
      }),
    [people],
  );

  const dealOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No linked deal' },
      ...deals.map((d) => ({ value: d.id, label: d.title })),
    ],
    [deals],
  );

  const activeCadenceCount = useMemo(
    () => cadences.filter((run) => run.status === 'active').length,
    [cadences],
  );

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

      <FirstRunSyncCard />

      {tab === 'threads' && (
        <div className="crm-inbox-grid">
          <div className="crm-card" style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', alignContent: 'start' }}>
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
                  onClick={() => setPickedFilter(value)}
                >
                  {label} <span className="crm-num">{filterCounts[value]}</span>
                </button>
              ))}
            </div>

            {filteredThreads.length === 0 ? (
              <p className="crm-muted" style={{ margin: '0.5rem 0', fontSize: '0.8125rem' }}>
                {(threads.length > 0 && EMPTY_FILTER_TEXT[threadFilter]) ||
                  'No email threads match this filter yet. Send a 1:1 email or receive a signed Reply-To message to see threads here.'}
              </p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.375rem' }}>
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
                        gridTemplateColumns: 'minmax(0, 1fr)',
                        gap: '0.25rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <strong style={{ minWidth: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{t.record_title}</strong>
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
                      <div className="crm-dim" style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', fontSize: '0.6875rem' }}>
                        <span className="crm-mono" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{t.contact_email ?? t.object_slug}</span>
                        <span style={{ flexShrink: 0 }}>{formatRelativeTime(t.latest_occurred_at)}</span>
                      </div>
                      <TriageBadges thread={t} />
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
                <div className="crm-card" style={{ gridTemplateColumns: 'minmax(0, 1fr)', overflowWrap: 'anywhere' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <div style={{ minWidth: 0 }}>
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

                  <TriageToolbar
                    key={activeThread.thread_key}
                    state={activeThread.triage_state ?? DEFAULT_TRIAGE}
                    currentActorId={currentActorId}
                    busy={savingTriage}
                    onChange={(patch, done) => void handleTriage(activeThread, patch, done)}
                  />

                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', maxHeight: '22rem', overflowY: 'auto' }}>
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

                <InternalNotesPanel
                  key={`notes:${activeThread.thread_key}`}
                  notes={activeThread.internal_notes ?? []}
                  count={noteCount(activeThread)}
                  draft={noteDrafts[activeThread.thread_key] ?? ''}
                  onDraftChange={(text) => setNoteDrafts((prev) => ({ ...prev, [activeThread.thread_key]: text }))}
                  onAdd={(text) => handleAddNote(activeThread, text)}
                />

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
                  <form className="crm-card" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }} onSubmit={handleSendReply}>
                    <CopilotDraftBar
                      tone={copilotTone}
                      onToneChange={setCopilotTone}
                      drafting={draftingKey === activeThread.thread_key}
                      disabled={draftingKey !== null || sendingReply}
                      onDraft={() => void handleCopilotDraft(activeThread)}
                      draft={replyDraft.copilot}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <strong style={{ fontSize: '0.875rem' }}>Reply in Thread</strong>
                      {templates.length > 0 && (
                        <CrmSelect
                          ariaLabel="Insert email template"
                          size="sm"
                          align="right"
                          value={selectedReplyTpl}
                          options={replyTemplateOptions}
                          placeholder="Insert template..."
                          style={{ minWidth: '10.5rem', maxWidth: '16rem' }}
                          onChange={applyTemplateToReply}
                        />
                      )}
                    </div>
                    <div className="crm-form-grid">
                      <div className="crm-form-field">
                        <label htmlFor="inbox-reply-to" className="crm-form-label">Recipient email</label>
                        <input
                          id="inbox-reply-to"
                          aria-label="Reply recipient email"
                          className="crm-input"
                          type="email"
                          required
                          placeholder="buyer@company.com"
                          value={replyToEmail}
                          onChange={(e) => setReplyToEmail(e.target.value)}
                        />
                      </div>
                      <div className="crm-form-field">
                        <label htmlFor="inbox-reply-subject" className="crm-form-label">Subject</label>
                        <input
                          id="inbox-reply-subject"
                          aria-label="Reply subject"
                          className="crm-input"
                          required
                          placeholder="Subject line"
                          value={replySubject}
                          onChange={(e) => updateReplyDraft(activeThread.thread_key, { subject: e.target.value })}
                        />
                      </div>
                    </div>
                    <div className="crm-form-field">
                      <label htmlFor="inbox-reply-body" className="crm-form-label">Message</label>
                      <textarea
                        id="inbox-reply-body"
                        aria-label="Reply body"
                        className="crm-textarea"
                        required
                        placeholder="Write your reply (automatically attaches signed Reply-To tracking)..."
                        value={replyBody}
                        onChange={(e) => updateReplyDraft(activeThread.thread_key, { body: e.target.value })}
                        readOnly={draftingKey === activeThread.thread_key}
                      />
                    </div>
                    <div className="crm-form-footer">
                      <span className="crm-dim">Consent-checked · Signed reply+ tracking</span>
                      <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={sendingReply || draftingKey === activeThread.thread_key}>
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
          <section className="crm-card" style={{ gap: '0.875rem' }}>
            <div className="crm-section-head">
              <div>
                <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Create Reusable Email Template</h2>
                <p className="crm-dim" style={{ margin: '0.1875rem 0 0' }}>
                  Compose merge-ready templates with tokens like <code className="crm-mono">{'{{first_name}}'}</code> and{' '}
                  <code className="crm-mono">{'{{deal.title}}'}</code>.
                </p>
              </div>
              <span className="crm-pill">Live Merge Preview</span>
            </div>

            <form className="crm-form-panel" onSubmit={handleSaveTemplate}>
              <div className="crm-form-grid">
                <div className="crm-form-field">
                  <label htmlFor="inbox-tpl-name" className="crm-form-label">Template name</label>
                  <input
                    id="inbox-tpl-name"
                    className="crm-input"
                    required
                    placeholder="e.g. Quote Follow-Up"
                    value={tplName}
                    onChange={(e) => {
                      setTplName(e.target.value);
                      if (!tplSlug) setTplSlug(slugify(e.target.value));
                    }}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="inbox-tpl-slug" className="crm-form-label">Template slug</label>
                  <input
                    id="inbox-tpl-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. quote_followup"
                    value={tplSlug}
                    onChange={(e) => setTplSlug(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="inbox-tpl-category" className="crm-form-label">Category</label>
                  <CrmSelect
                    id="inbox-tpl-category"
                    ariaLabel="Template category"
                    value={tplCategory}
                    options={EMAIL_TEMPLATE_CATEGORY_OPTIONS}
                    onChange={(val) => setTplCategory(val as EmailTemplateRow['category'])}
                  />
                </div>
              </div>

              <div className="crm-form-field">
                <label htmlFor="inbox-tpl-subject" className="crm-form-label">Subject template</label>
                <input
                  id="inbox-tpl-subject"
                  aria-label="Template subject"
                  className="crm-input"
                  required
                  placeholder="Subject line with {{variables}}"
                  value={tplSubject}
                  onChange={(e) => setTplSubject(e.target.value)}
                />
              </div>

              <div className="crm-form-field">
                <label htmlFor="inbox-tpl-body" className="crm-form-label">Body template</label>
                <textarea
                  id="inbox-tpl-body"
                  aria-label="Template body"
                  className="crm-textarea"
                  style={{ minHeight: '6.5rem' }}
                  required
                  value={tplBody}
                  onChange={(e) => setTplBody(e.target.value)}
                />
              </div>

              <div
                style={{
                  padding: '0.75rem 0.875rem',
                  borderRadius: 'var(--ds-radius-sm)',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                  fontSize: '0.8125rem',
                  display: 'grid',
                  gap: '0.3125rem',
                }}
              >
                <span className="crm-dim">Live Merge Preview (Northstar Roasters sample)</span>
                <strong>{livePreviewSubject}</strong>
                <div className="crm-muted" style={{ fontSize: '0.8125rem', whiteSpace: 'pre-wrap' }}>{livePreviewBody}</div>
              </div>

              <div className="crm-form-footer">
                <span className="crm-dim">Available across 1:1 thread replies and team outreach.</span>
                <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={savingTpl}>
                  <Plus size={13} /> {savingTpl ? 'Saving...' : 'Save Template'}
                </button>
              </div>
            </form>
          </section>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th scope="col">Template</th>
                  <th scope="col">Category</th>
                  <th scope="col">Subject</th>
                  <th scope="col">Merge Tokens</th>
                  <th scope="col" style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {templates.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.75rem 1rem' }}>
                      No email templates yet. Create your first reusable template above.
                    </td>
                  </tr>
                ) : (
                  templates.map((t) => {
                    const tokens = t.variables_json ?? [];
                    return (
                      <tr key={t.id || t.slug}>
                        <td style={{ minWidth: '11rem' }}>
                          <strong style={{ display: 'block' }}>{t.name}</strong>
                          <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{t.slug}</span>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span className="crm-pill">{formatHumanLabel(t.category)}</span>
                        </td>
                        <td className="crm-muted" style={{ minWidth: '13rem', maxWidth: '24rem', overflowWrap: 'anywhere' }}>
                          {t.subject_template}
                        </td>
                        <td>
                          {tokens.length === 0 ? (
                            <span className="crm-dim">—</span>
                          ) : (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                              {tokens.map((v) => (
                                <span key={v} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                                  {`{{${v}}}`}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="crm-btn crm-btn-danger-ghost crm-btn-sm"
                            aria-label={`Delete template ${t.name}`}
                            onClick={() => void handleDeleteTemplate(t.slug)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
            <div className="crm-table-footer">
              <span className="crm-num">
                {templates.length} reusable template{templates.length === 1 ? '' : 's'}
              </span>
              <span>Merge tokens interpolate automatically when inserted into a reply.</span>
            </div>
          </div>
        </div>
      )}

      {tab === 'sequences' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <SequenceTemplatesPanel onEnrolled={() => void loadAll()} />

          <section className="crm-card" style={{ gap: '0.875rem' }}>
            <div className="crm-section-head">
              <div>
                <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Enroll Contact in Sequence</h2>
                <p className="crm-dim" style={{ margin: '0.1875rem 0 0' }}>
                  Sends via rep work mailbox (Lane 1) and stops automatically on buyer reply, consent opt-out, or deal close.
                </p>
              </div>
              <span className="crm-pill crm-num">
                {seqSteps.length} step{seqSteps.length === 1 ? '' : 's'}
              </span>
            </div>

            <form className="crm-form-panel" onSubmit={handleEnrollSequence}>
              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="inbox-seq-template" className="crm-form-label">Saved sequence template (optional)</label>
                  <CrmSelect
                    id="inbox-seq-template"
                    ariaLabel="Load saved sequence template"
                    value={selectedSequenceSlug}
                    options={savedSequenceOptions}
                    placeholder={savedSequenceTemplates.length === 0 ? 'No saved templates yet' : 'Load saved template...'}
                    disabled={savedSequenceTemplates.length === 0}
                    onChange={applySequenceTemplate}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="inbox-seq-slug" className="crm-form-label">Sequence slug</label>
                  <input
                    id="inbox-seq-slug"
                    aria-label="Sequence slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. post_sample_followup"
                    value={seqSlug}
                    onChange={(e) => {
                      setSeqSlug(e.target.value);
                      setSelectedSequenceSlug('');
                    }}
                  />
                </div>
              </div>

              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="inbox-seq-mailbox" className="crm-form-label">Sending mailbox</label>
                  <CrmSelect
                    id="inbox-seq-mailbox"
                    ariaLabel="Sending mailbox"
                    value={seqMailboxId}
                    options={mailboxOptions}
                    placeholder={mailboxes.length === 0 ? 'No mailboxes connected' : 'Select sending mailbox...'}
                    disabled={mailboxes.length === 0}
                    onChange={setSeqMailboxId}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="inbox-seq-contact" className="crm-form-label">Target contact</label>
                  <CrmSelect
                    id="inbox-seq-contact"
                    ariaLabel="Target contact"
                    value={seqPersonId}
                    options={personOptions}
                    placeholder={people.length === 0 ? 'No contacts available' : 'Select target contact...'}
                    disabled={people.length === 0}
                    onChange={setSeqPersonId}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="inbox-seq-deal" className="crm-form-label">Linked deal (optional)</label>
                  <CrmSelect
                    id="inbox-seq-deal"
                    ariaLabel="Linked deal"
                    value={seqDealId}
                    options={dealOptions}
                    placeholder="No linked deal"
                    onChange={setSeqDealId}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gap: '0.625rem' }}>
                {seqSteps.map((step, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: '0.75rem 0.875rem',
                      borderRadius: 'var(--ds-radius-sm)',
                      border: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-card)',
                      display: 'grid',
                      gap: '0.625rem',
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <span className="crm-pill crm-mono">Step {idx + 1}</span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.625rem' }}>
                        <label htmlFor={`seq-step-delay-${idx}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                          <span className="crm-form-label">Delay (hrs)</span>
                          <input
                            id={`seq-step-delay-${idx}`}
                            className="crm-input crm-num"
                            style={{ width: '4.75rem', minHeight: '1.875rem', fontSize: '0.75rem' }}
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
                        <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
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
                    <div className="crm-form-field">
                      <label htmlFor={`seq-step-subject-${idx}`} className="crm-form-label">Step {idx + 1} subject</label>
                      <input
                        id={`seq-step-subject-${idx}`}
                        className="crm-input"
                        placeholder="Email subject line"
                        value={step.subject}
                        onChange={(e) =>
                          setSeqSteps((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, subject: e.target.value } : s)),
                          )
                        }
                      />
                    </div>
                    <div className="crm-form-field">
                      <label htmlFor={`seq-step-body-${idx}`} className="crm-form-label">Step {idx + 1} body</label>
                      <textarea
                        id={`seq-step-body-${idx}`}
                        className="crm-textarea"
                        style={{ minHeight: '3.75rem' }}
                        placeholder="Email message body"
                        value={step.body_text}
                        onChange={(e) =>
                          setSeqSteps((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, body_text: e.target.value } : s)),
                          )
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="crm-form-footer">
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
          </section>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th scope="col">Sequence</th>
                  <th scope="col">Progress</th>
                  <th scope="col">Status</th>
                  <th scope="col">Stop Reason</th>
                  <th scope="col" style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {cadences.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.75rem 1rem' }}>
                      No active sequence runs yet. Enroll a contact above to start automated follow-ups.
                    </td>
                  </tr>
                ) : (
                  cadences.map((run) => {
                    const totalSteps = Math.max(1, Array.isArray(run.steps_json) ? run.steps_json.length : 1);
                    const stepIdx = run.current_step ?? run.current_step_idx ?? 0;
                    const displayStep = Math.min(stepIdx + 1, totalSteps);
                    const stopReason = run.stopped_reason ?? run.stop_reason;
                    const actions: CadenceAction[] =
                      run.status === 'active'
                        ? ['advance', 'pause', 'cancel']
                        : run.status === 'paused'
                          ? ['resume', 'cancel']
                          : [];
                    return (
                      <tr key={run.id}>
                        <td className="crm-mono" style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                          {run.cadence_slug}
                        </td>
                        <td className="crm-mono" style={{ whiteSpace: 'nowrap' }}>
                          Step {displayStep} / {totalSteps}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span className={`crm-pill ${cadenceStatusTone(run.status)}`}>
                            <span className="crm-pill-dot" aria-hidden="true" />
                            {formatHumanLabel(run.status)}
                          </span>
                        </td>
                        <td className="crm-muted" style={{ minWidth: '9rem', overflowWrap: 'anywhere' }}>
                          {stopReason ?? '—'}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {actions.length === 0 ? (
                            <span className="crm-dim">—</span>
                          ) : (
                            <div style={{ display: 'inline-flex', gap: '0.375rem' }}>
                              {actions.map((action) => {
                                const { label, busy, Icon } = CADENCE_ACTIONS[action];
                                const pending = pendingRun?.id === run.id && pendingRun.action === action;
                                return (
                                  <button
                                    key={action}
                                    type="button"
                                    className={`crm-btn crm-btn-sm ${action === 'cancel' ? 'crm-btn-danger-ghost' : ''}`}
                                    disabled={pendingRun !== null}
                                    onClick={() => void runCadenceAction(run, action)}
                                  >
                                    <Icon size={12} /> {pending ? busy : label}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
            <div className="crm-table-footer">
              <span className="crm-num">
                {cadences.length} sequence run{cadences.length === 1 ? '' : 's'} · {activeCadenceCount} active
              </span>
              <span>Auto-stops on buyer reply, opt-out, or deal close.</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const TOOL_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 };
const TOOL_CONTROL: CSSProperties = { minHeight: '1.875rem', paddingBlock: '0.1875rem', fontSize: '0.75rem', maxWidth: '100%' };
const WRAP_PILL: CSSProperties = { maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' };

/** Shows only what differs from an open, unassigned, normal-priority thread. */
function TriageBadges({ thread }: { thread: InboxThread }) {
  const state = thread.triage_state ?? DEFAULT_TRIAGE;
  const status = triageStatus(state);
  const raised = state.priority === 'high' || state.priority === 'urgent';
  const notes = noteCount(thread);
  if (status === 'open' && !raised && !state.assignee_actor_id && notes === 0) return null;
  return (
    <div style={{ ...TOOL_ROW, fontSize: '0.6875rem' }}>
      {raised && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          <span className={`crm-live-dot ${state.priority === 'urgent' ? 'crm-live-dot-danger' : 'crm-live-dot-warn'}`} aria-hidden="true" />
          {formatHumanLabel(state.priority)}
        </span>
      )}
      {status !== 'open' && (
        <span className={`crm-pill ${status === 'snoozed' ? 'crm-pill-warn' : ''}`} style={{ fontSize: '0.6875rem' }}>
          {formatHumanLabel(status)}
        </span>
      )}
      {state.assignee_actor_id && (
        <span className="crm-chip" style={{ ...WRAP_PILL, fontSize: '0.6875rem' }}>
          {state.assignee_actor_id}
        </span>
      )}
      {notes > 0 && (
        <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>
          <StickyNote size={10} aria-hidden="true" /> {notes} note{notes === 1 ? '' : 's'}
        </span>
      )}
    </div>
  );
}

function TriageToolbar({
  state,
  currentActorId,
  busy,
  onChange,
}: {
  state: TriageState;
  currentActorId: string;
  busy: boolean;
  onChange: (patch: TriagePatch, done: string) => void;
}) {
  const saved = state.assignee_actor_id ?? '';
  const [assignee, setAssignee] = useState(saved);
  useEffect(() => setAssignee(saved), [saved]);

  const status = triageStatus(state);
  const next = assignee.trim();
  const assign = (actorId: string) => onChange({ assignee_actor_id: actorId }, `assigned to ${actorId}.`);

  const handleAssign = (e: FormEvent) => {
    e.preventDefault();
    if (next && next !== saved) assign(next);
  };

  const handleSnooze = (value: string) => {
    if (value === 'wake') onChange({ status: 'open', snoozed_until: null }, 'back in Open.');
    const preset = SNOOZE_PRESETS.find((p) => p.value === value);
    if (!preset) return;
    const until = computeSnoozeUntilIso(preset.value);
    onChange({ status: 'snoozed', snoozed_until: until }, `${formatWakeTime(until)}.`);
  };

  const snoozeOptions = useMemo<CrmSelectOption[]>(
    () => [
      ...(status === 'snoozed' ? [{ value: 'wake', label: 'Wake up', hint: 'Return to Open' }] : []),
      ...SNOOZE_PRESETS.map(({ value, label }) => ({ value, label })),
    ],
    [status],
  );

  return (
    <div
      role="group"
      aria-label="Thread triage"
      aria-busy={busy}
      style={{ ...TOOL_ROW, gap: '0.5rem', paddingBlock: '0.625rem', borderBlock: '1px solid var(--ds-line)' }}
    >
      <form onSubmit={handleAssign} style={TOOL_ROW}>
        <input
          aria-label="Assignee"
          className="crm-input"
          style={{ ...TOOL_CONTROL, width: '9rem' }}
          placeholder="Unassigned"
          value={assignee}
          onChange={(e) => setAssignee(e.target.value)}
        />
        <button type="submit" className="crm-btn crm-btn-sm" disabled={busy || !next || next === saved}>
          Assign
        </button>
        {saved !== currentActorId && (
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" disabled={busy} onClick={() => assign(currentActorId)}>
            Assign to me
          </button>
        )}
        {saved && (
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            disabled={busy}
            onClick={() => onChange({ assignee_actor_id: null }, 'unassigned.')}
          >
            Unassign
          </button>
        )}
      </form>

      <CrmSelect
        ariaLabel="Priority"
        size="sm"
        disabled={busy}
        value={state.priority}
        options={TRIAGE_PRIORITY_OPTIONS}
        onChange={(val) => onChange({ priority: val as TriagePriority }, `priority set to ${val}.`)}
      />

      <CrmSelect
        ariaLabel="Snooze"
        size="sm"
        disabled={busy}
        value=""
        placeholder={status === 'snoozed' ? formatWakeTime(state.snoozed_until) : 'Snooze...'}
        options={snoozeOptions}
        onChange={handleSnooze}
      />

      {status === 'closed' ? (
        <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => onChange({ status: 'open', snoozed_until: null }, 'reopened.')}>
          <ArchiveRestore size={13} aria-hidden="true" /> Reopen
        </button>
      ) : (
        <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => onChange({ status: 'closed', snoozed_until: null }, 'closed.')}>
          <Archive size={13} aria-hidden="true" /> Close
        </button>
      )}
    </div>
  );
}

function NoteBody({ text }: { text: string }) {
  const parts: Array<{ text: string; mention: boolean }> = [];
  let last = 0;
  for (const match of text.matchAll(MENTION_RE)) {
    parts.push({ text: text.slice(last, match.index), mention: false }, { text: match[0], mention: true });
    last = match.index + match[0].length;
  }
  parts.push({ text: text.slice(last), mention: false });
  return (
    <p style={{ margin: 0, fontSize: '0.8125rem', whiteSpace: 'pre-wrap' }}>
      {parts.map((part, i) =>
        part.mention ? (
          <strong key={i} style={{ color: 'var(--ds-info)' }}>
            {part.text}
          </strong>
        ) : (
          part.text
        ),
      )}
    </p>
  );
}

function InternalNotesPanel({
  notes,
  count,
  draft,
  onDraftChange,
  onAdd,
}: {
  notes: InternalNote[];
  count: number;
  draft: string;
  onDraftChange: (text: string) => void;
  onAdd: (text: string) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mentions = extractDraftMentionPreview(draft);
  const ordered = [...notes].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onAdd(draft.trim());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <details
      open
      className="crm-card"
      style={{ borderColor: 'color-mix(in srgb, var(--ds-warning) 40%, transparent)', overflowWrap: 'anywhere' }}
    >
      <summary style={{ cursor: 'pointer', fontSize: '0.875rem', fontWeight: 600 }}>
        Internal Team Notes{count > 0 ? ` (${count})` : ''}{' '}
        <span className="crm-pill crm-pill-warn" style={WRAP_PILL}>
          Internal team only · never sent to buyer
        </span>
      </summary>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', marginTop: '0.625rem' }}>
        {ordered.length > 0 && (
          <ul style={{ display: 'grid', gap: '0.5rem', maxHeight: '14rem', margin: 0, padding: 0, overflowY: 'auto', listStyle: 'none' }}>
            {ordered.map((note) => (
              <li key={note.id} style={{ paddingLeft: '0.625rem', borderLeft: '2px solid var(--ds-warning)' }}>
                <div className="crm-dim">
                  <strong>{note.author_name || note.author_actor_id}</strong> · {formatRelativeTime(note.created_at)}
                </div>
                <NoteBody text={note.body_text} />
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={handleSubmit} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.375rem' }}>
          <textarea
            aria-label="Internal note"
            className="crm-textarea"
            style={{ minHeight: '3.25rem', fontSize: '0.8125rem' }}
            placeholder="Add context for your team. Use @name to mention someone."
            value={draft}
            readOnly={saving}
            onChange={(e) => onDraftChange(e.target.value)}
          />
          {error && <div className="crm-gate-callout" role="alert">{error}</div>}
          <div style={{ ...TOOL_ROW, justifyContent: 'space-between' }}>
            <span className="crm-dim">{mentions.length > 0 && `Mentions ${mentions.map((m) => `@${m}`).join(', ')}`}</span>
            <button type="submit" className="crm-btn crm-btn-sm" disabled={saving || !draft.trim()}>
              <StickyNote size={13} aria-hidden="true" /> {saving ? 'Adding...' : 'Add Internal Note'}
            </button>
          </div>
        </form>
      </div>
    </details>
  );
}

function CopilotDraftBar({
  tone,
  onToneChange,
  drafting,
  disabled,
  onDraft,
  draft,
}: {
  tone: CopilotTone;
  onToneChange: (tone: CopilotTone) => void;
  drafting: boolean;
  disabled: boolean;
  onDraft: () => void;
  draft?: CopilotDraft;
}) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem' }}>
      <div style={TOOL_ROW}>
        <CrmSelect
          ariaLabel="Copilot tone"
          size="sm"
          value={tone}
          options={COPILOT_TONES}
          onChange={(val) => onToneChange(val as CopilotTone)}
        />
        <button type="button" className="crm-btn crm-btn-sm" disabled={disabled} onClick={onDraft}>
          <Sparkles size={13} aria-hidden="true" /> {drafting ? 'Drafting...' : 'Draft with AI Copilot'}
        </button>
      </div>
      {draft && (
        <div
          className="crm-card crm-card-agent"
          role="status"
          style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.375rem', padding: '0.625rem 0.75rem', fontSize: '0.8125rem', overflowWrap: 'anywhere' }}
        >
          <div style={TOOL_ROW}>
            <span className="crm-pill crm-pill-agent" style={WRAP_PILL}>{aiEngineLabel(draft.aiMeta)}</span>
            {draft.confidence !== null && <span className="crm-pill crm-num">{formatCaptureConfidence(draft.confidence)} confidence</span>}
          </div>
          {draft.rationale && <div>{draft.rationale}</div>}
          {draft.nextStep && (
            <div>
              <strong>Next step:</strong> {draft.nextStep}
            </div>
          )}
          <CitationChips citations={draft.citations} />
        </div>
      )}
    </div>
  );
}
