'use client';

import { Initials } from './Initials';
import { Notice } from './Notice';
import { Card, CardDescription, CardHeader, CardTitle, Checkbox, Disclosure } from '@archwayai/ui/ui';
import { PageActions } from '@archwayai/ui/frame';
import { Badge, Button, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, FilterChips, Popover, PopoverContent, PopoverTrigger, Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui';
import { RecordPanel } from './RecordPanel';
import { useDraftTabGuard, useDraftNavigation } from '@/lib/draft-navigation';
import { EmailRetry } from './EmailRetry';

import { emailFailure, unconfirmedEmail } from '@/lib/delivery';
import {
  buildComposeEmailHeaders,
  createDraftIdempotencyState,
  resolveDraftIdempotencyKey,
  rotateDraftIdempotencyState,
  type DraftIdempotencyState,
} from '@/lib/composer-idempotency';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { ChevronDown, Mail, Search, Trash2 } from 'lucide-react';
import { extractTemplateVariables, renderTemplateVariables, slugify } from '@archwayai/crm-contracts';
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
import { SequenceTemplatesPanel, deliveryRules, previewSequenceText } from '@/components/SequenceTemplatesPanel';
import { isDealRoomActivity, isDealRoomThread } from '@/lib/deal-room-helpers';
import { formatCurrencyCents, formatWorkDate, formatHumanLabel, formatRelativeTime, recordOwnerLabel } from '@/lib/format';
import { isPrimarySubmitKeydown } from '@/lib/power-user';

type InboxPerson = { id: string; first_name?: string; last_name?: string; consent_state?: string; primary_email_norm?: string; company_name?: string };
type InboxTab = 'threads' | 'templates' | 'sequences';
type EmailSubmission = {
  to_email: string;
  subject: string;
  text: string;
  mailbox_id?: string;
  thread_id?: string;
  in_reply_to_message_id?: string;
};

const THREAD_FILTERS = [
  { value: 'open', label: 'Open' },
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'snoozed', label: 'Snoozed' },
  { value: 'closed', label: 'Closed' },
  { value: 'inbound', label: 'Inbound' },
  { value: 'outbound', label: 'Outbound' },
  { value: 'deal_room', label: 'Buyer room' },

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
  actor_name?: string | null;
  occurred_at: string;
  mailbox_id?: string | null;
  external_message_id?: string | null;
  simulated?: boolean;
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
  { value: 'quote_send', label: 'Quote send' },
  { value: 'intro', label: 'Warm intro' },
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
  preview?: boolean;
  template?: string;
  mailboxId?: string;
  recipient?: string;
  subject?: string;
  body?: string;
  copilot?: CopilotDraft;
}

interface InboxDeal {
  id: string;
  title: string;
  company_name?: string;
  amount_cents?: number;
  currency?: string;
}

interface InboxThread {
  quote_title?: string;
  due_at?: string;
  type?: string;
  thread_key: string;
  object_slug: string;
  record_id: string;
  record_title: string;
  contact_email: string | null;
  mailbox_id?: string | null;
  mailbox_email?: string | null;
  mailbox_provider?: string | null;
  provider_thread_id?: string | null;
  thread_id?: string | null;
  in_reply_to_message_id?: string | null;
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
  id: string;
  template_revision: string;
  slug: string;
  name: string;
  status?: string;
  steps_json: Array<{ delay_days: number; subject: string; body_template: string }>;
}

interface SequenceDraft {
  template: Pick<SavedSequenceTemplate, 'id' | 'name' | 'template_revision'> | null;
  slug: string;
  steps: SequenceDraftStep[];
}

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
  return `Snoozed until ${date.toLocaleString('en-US', { weekday: 'short', month: 'short', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}

function threadSubject(subject: string) {
  return subject
    .replace(/^\[Simulated \([^)]+\)\]\s*/i, '')
    .replace(/^(?:Inbound reply from |Email from |Email via [^\n:]+ to |Email to )[^:\n]+:\s*/i, '')
    .trim();
}

function extractOriginalEmailSubject(
  thread?: { latest_subject?: string | null } | null,
): string {
  if (!thread) return '';
  const rawLatest = (thread.latest_subject ?? '').trim();
  const isRedacted =
    !rawLatest ||
    /\[subject redacted\b/i.test(rawLatest) ||
    /^Email details are restricted by your role policy$/i.test(rawLatest);
  if (isRedacted) return '';
  const cleanLatest = threadSubject(rawLatest);
  if (!cleanLatest || /^\(no subject\)$/i.test(cleanLatest)) return '';
  return cleanLatest;
}

export function hasOriginalEmailSubject(
  thread?: { latest_subject?: string | null } | null,
): boolean {
  return extractOriginalEmailSubject(thread).length > 0;
}

export function resolveDefaultReplySubject(
  thread?: { latest_subject?: string | null; record_title?: string | null } | null,
): string {
  const cleanLatest = extractOriginalEmailSubject(thread);
  if (!cleanLatest) return '';
  return /^re:\s*/i.test(cleanLatest) ? cleanLatest : `Re: ${cleanLatest}`;
}

function messageLabel(message: InboxMessage): string {
  const inbound = message.direction === 'inbound';
  if (isDealRoomActivity(message)) return inbound ? 'Buyer Question' : 'Deal Room Reply';
  return inbound ? 'Buyer Reply' : 'Sent by CRM';
}

const SAMPLE_VARS: Record<string, string> = {
  first_name: 'Maya',
  last_name: 'Chen',
  'company.name': 'Northstar Roasters',
  'deal.title': 'Northstar Q1 Annual Expansion',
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
  const initialMailboxes =
    hasInitial && Array.isArray(initialData!.mailboxes)
      ? (initialData!.mailboxes as Array<{ id: string; email_address: string; provider: string; status?: string }>)
      : [];
  const initialPeople =
    hasInitial && Array.isArray(initialData!.people)
      ? (initialData!.people as InboxPerson[])
      : [];
  const initialDeals =
    hasInitial && Array.isArray(initialData!.deals)
      ? (initialData!.deals as InboxDeal[])
      : [];
  const initialSeqTemplates =
    hasInitial && Array.isArray(initialData!.sequence_templates)
      ? (initialData!.sequence_templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active')
      : [];

  const maySwitchTab = useDraftTabGuard();
  const [sequenceEditorOpen, setSequenceEditorOpen] = useState(false);
  const [tab, setTab] = useState<InboxTab>('threads');
  useEffect(() => {
    const qTab = new URLSearchParams(window.location.search).get('tab');
    if (qTab === 'sequences' || qTab === 'templates' || qTab === 'threads') {
      setTab(qTab);
    }
  }, []);
  const [threadsKnown, setThreadsKnown] = useState(hasInitial);
  const [threads, setThreads] = useState<InboxThread[]>(initialThreads);
  const [nextCursor, setNextCursor] = useState<string | null>(
    hasInitial && typeof initialData?.next_cursor === 'string' ? initialData.next_cursor : null,
  );
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [templates, setTemplates] = useState<EmailTemplateRow[]>(initialTemplates);
  const [inboxSequenceCount, setInboxSequenceCount] = useState<number | null>(
    hasInitial && Array.isArray(initialData!.sequence_templates) ? initialData!.sequence_templates.length : null,
  );
  // The list's count wins over the Inbox read. A failed read shows a dash.
  const [listedSequenceCount, setListedSequenceCount] = useState<number | null>();
  const sequenceCount = listedSequenceCount === undefined ? inboxSequenceCount : listedSequenceCount;
  const [transport, setTransport] = useState(() => asObject(asObject(initialData?.integrations).mail_transport));
  const [mailboxes, setMailboxes] = useState<Array<{ id: string; email_address: string; provider: string; status?: string }>>(initialMailboxes);
  const [people, setPeople] = useState<InboxPerson[]>(initialPeople);
  const [deals, setDeals] = useState<InboxDeal[]>(initialDeals);
  const [loading, setLoading] = useState(!hasInitial);
  const [noticeState, setNoticeState] = useState<{ text: string; tone: 'ok' | 'simulated' } | null>(null);
  const setNotice = useCallback((text: string | null, tone: 'ok' | 'simulated' = 'ok') => {
    setNoticeState(text ? { text, tone } : null);
  }, []);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [replyReconnectRequired, setReplyReconnectRequired] = useState(false);

  /** `null` until someone picks a filter. */
  const [pickedFilter, setPickedFilter] = useState<ThreadFilter | null>(null);
  const [searchText, setSearchText] = useState('');
  const [selectedThreadKey, setSelectedThreadKey] = useState<string>(initialThreads[0]?.thread_key ?? '');
  /** Unsent replies by thread, so triaging one thread cannot carry its draft to another buyer. */
  const [replyDrafts, setReplyDrafts] = useState<Record<string, ReplyDraft>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [copilotTone, setCopilotTone] = useState<CopilotTone>('warm');
  const [draftingKey, setDraftingKey] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [roomThread, setRoomThread] = useState<string | null>(null);
  const [replaceReply, setReplaceReply] = useState<InboxThread | null>(null);
  const [newEmailOpen, setNewEmailOpen] = useState(false);
  const searchParams = useSearchParams();
  useEffect(() => {
    if (searchParams.get('compose') !== 'email') return;
    setTab('threads');
    setNewEmailOpen(true);
    window.history.replaceState(null, '', '/inbox');
  }, [searchParams]);
  const [deleteTemplate, setDeleteTemplate] = useState<EmailTemplateRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [savingTriage, setSavingTriage] = useState(false);

  const [deliveryWarnings, setDeliveryWarnings] = useState<
    Record<string, EmailSubmission & { idempotencyKey: string }>
  >({});
  const replyDraftIdemKeysRef = useRef<Record<string, DraftIdempotencyState>>({});
  const [sendingReply, setSendingReply] = useState(false);
  /** The Deal Room thread being answered by email. Any other Deal Room thread is answered in the room. */
  const [emailThreadKey, setEmailThreadKey] = useState<string | null>(null);

  const [tplName, setTplName] = useState('');
  const [tplSlug, setTplSlug] = useState('');
  const [tplCategory, setTplCategory] = useState<EmailTemplateRow['category']>('follow_up');
  const [tplSubject, setTplSubject] = useState('Following up on {{deal.title}}');
  const [tplBody, setTplBody] = useState(
    'Hi {{first_name}},\n\nChecking in on {{deal.title}} for {{company.name}}.\n\nBest,\nArchway Team',
  );
  const sending = useRef(false);
  const enrolling = useRef(false);
  const savingTemplate = useRef(false);
  const templateTrigger = useRef<HTMLElement | null>(null);
  const [savingTpl, setSavingTpl] = useState(false);

  const [seqMailboxId, setSeqMailboxId] = useState('');
  const [seqPersonId, setSeqPersonId] = useState('');
  const [seqDealId, setSeqDealId] = useState('');
  const initialSteps: SequenceDraftStep[] = [
    {
      delay_hours: 0,
      subject: 'Following up on our product walkthrough',
      body_text: 'Hi there, wanted to share a quick recap from our conversation and see what questions your team has.',
      requires_approval: false,
    },
    {
      delay_hours: 72,
      subject: 'Re: rollout timeline & pricing options',
      body_text: 'Following up with plan options for your team. Reply directly if you want a tailored quote room link.',
      requires_approval: false,
    },
  ];
  const initialSequence = { template: null, slug: 'post_demo_followup', steps: initialSteps };
  const [{ template: selectedSequence, slug: seqSlug, steps: seqSteps }, setSequenceDraft] = useState<SequenceDraft>(initialSequence);
  const editSeqSteps = (update: (steps: SequenceDraftStep[]) => SequenceDraftStep[]) => {
    setSequenceDraft(draft => ({
      template: null,
      slug: draft.template ? `custom_${draft.slug}`.slice(0, 62) : draft.slug,
      steps: update(draft.steps),
    }));
  };
  const [showIdentifier, setShowIdentifier] = useState(false);
  const [previewEnrollment, setPreviewEnrollment] = useState(false);
  const closeEnrollment = () => {
    setShowIdentifier(false);
    setPreviewEnrollment(false);
    setSequenceDraft(initialSequence);
    setSeqPersonId('');
    setSeqMailboxId('');
    setSeqDealId('');
    setPanel(null);
  };
  const [enrollingSeq, setEnrollingSeq] = useState(false);
  const [savedSequenceTemplates, setSavedSequenceTemplates] = useState<SavedSequenceTemplate[]>(initialSeqTemplates);
  const [cadenceRefreshTick, setCadenceRefreshTick] = useState(0);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const bootRes = await fetch('/api/crm/inbox/bootstrap')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (bootRes?.ok && Array.isArray(bootRes.threads)) {
        setTransport(asObject(bootRes.integrations?.mail_transport));
        const loadedThreads: InboxThread[] = bootRes.threads;
        setThreads(loadedThreads);
        setNextCursor(typeof bootRes.next_cursor === 'string' ? bootRes.next_cursor : null);
        setSelectedThreadKey((key) => key || (loadedThreads[0]?.thread_key ?? ''));
        if (Array.isArray(bootRes.templates)) setTemplates(bootRes.templates);
        setInboxSequenceCount(Array.isArray(bootRes.sequence_templates) ? bootRes.sequence_templates.length : null);
        if (Array.isArray(bootRes.sequence_templates)) {
          setSavedSequenceTemplates(
            (bootRes.sequence_templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active'),
          );
        }
        const loadedMailboxes = Array.isArray(bootRes.mailboxes) ? bootRes.mailboxes : [];
        setMailboxes(loadedMailboxes);
        const loadedPeople = Array.isArray(bootRes.people) ? bootRes.people : [];
        setPeople(loadedPeople);
        const loadedDeals = Array.isArray(bootRes.deals) ? bootRes.deals : [];
        setDeals(loadedDeals);
        return;
      }

      const [tRes, tplRes, , mbRes, pRes, dRes, seqTplRes] = await Promise.all([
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

      setTransport(asObject(mbRes?.mail_transport));
      const threadsRead = tRes?.ok !== false && Array.isArray(tRes?.threads);
      const readSequenceCount = threadsRead && Array.isArray(seqTplRes?.templates) ? seqTplRes.templates.length : null;
      setInboxSequenceCount(readSequenceCount);
      if (readSequenceCount === null) setListedSequenceCount(undefined);
      setThreadsKnown(threadsRead);
      if (!threadsRead) {
        setErrorMsg('Threads unavailable. Refresh to try again.');
        return;
      }
      const loadedThreads: InboxThread[] = Array.isArray(tRes?.threads) ? tRes.threads : [];
      setThreads(loadedThreads);
      setNextCursor(typeof tRes?.next_cursor === 'string' ? tRes.next_cursor : null);
      setSelectedThreadKey((key) => key || (loadedThreads[0]?.thread_key ?? ''));

      if (Array.isArray(tplRes?.templates)) setTemplates(tplRes.templates);
      if (Array.isArray(seqTplRes?.templates)) {
        setSavedSequenceTemplates(
          (seqTplRes.templates as SavedSequenceTemplate[]).filter((t) => (t.status ?? 'active') === 'active'),
        );
      }
      const loadedMailboxes = Array.isArray(mbRes?.mailboxes) ? mbRes.mailboxes : [];
      setMailboxes(loadedMailboxes);
      const loadedPeople = Array.isArray(pRes?.rows) ? pRes.rows : [];
      setPeople(loadedPeople);
      const loadedDeals = Array.isArray(dRes?.rows) ? dRes.rows : [];
      setDeals(loadedDeals);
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

  const activeKey = activeThread?.thread_key;
  const deal = activeThread?.object_slug === 'deal' ? deals.find(row=>row.id === activeThread.record_id) : undefined;
  const subtitle = [deal?.company_name,deal?.title || activeThread?.record_title,
    deal?.amount_cents != null && deal.currency ? formatCurrencyCents(deal.amount_cents, deal.currency) : ''].filter(Boolean).join(', ');
  const threadOwners = [...new Set(threads.map(row=>row.triage_state?.assignee_actor_id).filter((id):id is string=>!!id))];
  const replyDraft = (activeKey && replyDrafts[activeKey]) || {};
  const replyToEmail = replyDraft.recipient ?? activeThread?.contact_email ?? '';
  const senderEmail = asText(transport.from);
  const transportProvider = asText(transport.provider).toLowerCase();
  const sendableMailboxes = useMemo(
    () => mailboxes.filter((m) => m.provider.toLowerCase() !== 'bcc' && (m.status ?? 'active') === 'active'),
    [mailboxes],
  );
  const selectedReplyMailboxId = resolveReplyMailboxId(mailboxes, activeThread?.mailbox_id, replyDraft.mailboxId);
  const selectedReplyMailbox =
    mailboxes.find((m) => m.id === selectedReplyMailboxId && m.provider.toLowerCase() !== 'bcc') ?? null;
  const effectiveReplySenderEmail = selectedReplyMailbox?.email_address ?? senderEmail;
  const effectiveReplyProvider = selectedReplyMailbox?.provider ?? transportProvider;
  const replyIsShadowTransport = transportProvider === 'shadow_sink' || transportProvider === 'shadow';
  const replyIsSimulatedTransport =
    replyIsShadowTransport || (!selectedReplyMailbox && transportProvider === 'sandbox');
  const loadMoreThreads = async () => {
    if (!nextCursor || loadingMoreThreads) return;
    setLoadingMoreThreads(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/inbox/threads?cursor=${encodeURIComponent(nextCursor)}&limit=50`);
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        threads?: InboxThread[];
        next_cursor?: string | null;
      } | null;
      if (!res.ok || !json?.ok || !Array.isArray(json.threads)) {
        setErrorMsg('Unable to load additional threads.');
        return;
      }
      setThreads((prev) => {
        const seen = new Set(prev.map((t) => t.thread_key));
        const appended = json.threads!.filter((t) => !seen.has(t.thread_key));
        return [...prev, ...appended];
      });
      setNextCursor(typeof json.next_cursor === 'string' ? json.next_cursor : null);
    } catch {
      setErrorMsg('Unable to load additional threads.');
    } finally {
      setLoadingMoreThreads(false);
    }
  };

  const activeThreadHasOriginalSubject = hasOriginalEmailSubject(activeThread);
  const replySubject = replyDraft.subject ?? resolveDefaultReplySubject(activeThread);
  const replyBody = replyDraft.body ?? '';
  const retainedEmail = activeThread ? deliveryWarnings[activeThread.thread_key] : undefined;
  const unresolvedReplyFields = extractTemplateVariables(`${replySubject}\n${replyBody}`);
  const ready = Boolean(replyBody.trim() && effectiveReplySenderEmail && /^[^\s@]+@[^\s@]+$/.test(replyToEmail) && replySubject.trim()
    && !retainedEmail && unresolvedReplyFields.length === 0);
  const preview = ready && replyDraft.preview;
  const updateReplyDraft = (threadKey: string, patch: ReplyDraft) =>
    setReplyDrafts((prev) => ({ ...prev, [threadKey]: { ...prev[threadKey], ...patch } }));

  const inDealRoom = activeThread !== null && isDealRoomThread(activeThread);
  const replyInDealRoom = inDealRoom && emailThreadKey !== activeThread.thread_key;

  const selectThread = (thread: InboxThread) => {
    setSelectedThreadKey(thread.thread_key);
    setEmailThreadKey(null);
  };

  const applyTemplateToReply = (slug: string) => {
    if (retainedEmail) return;

    const tpl = templates.find((t) => t.slug === slug);
    if (!tpl || !activeThread) return;
    if (replyBody.trim() && !window.confirm('Replace the subject and reply with this template?')) return;
    const person = people.find(row => activeThread.object_slug === 'person' && activeThread.record_id === row.id ||
      row.primary_email_norm && activeThread.contact_email?.toLowerCase() === row.primary_email_norm.toLowerCase());
    const vars = {
      'deal.title': activeThread.object_slug === 'deal' ? activeThread.record_title : undefined,
      'company.name': activeThread.object_slug === 'company' ? activeThread.record_title : undefined,
      first_name: person?.first_name,
      last_name: person?.last_name,
    };
    updateReplyDraft(activeThread.thread_key, {
      preview:true, template:slug,
      subject: renderTemplateVariables(tpl.subject_template, vars),
      body: renderTemplateVariables(tpl.body_template, vars),
      copilot: undefined,
    });
  };

  const appendSentMessage = (
    threadKey: string,
    message: InboxMessage,
    opts?: { preserveThread?: boolean },
  ) => {
    setThreads((prev) =>
      prev.map((t) =>
        t.thread_key === threadKey ? applySentMessageToThread(t, message, opts) : t,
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

  const handleSendReply = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!activeThread || !effectiveReplySenderEmail || sending.current || sendingReply || unresolvedReplyFields.length ||
      (e && deliveryWarnings[activeThread.thread_key]) || !replyToEmail.trim() || !replySubject.trim() || !replyBody.trim()) return;
    const threadKey = activeThread.thread_key;
    const submission: EmailSubmission = retainedEmail
      ? {
          to_email: retainedEmail.to_email,
          subject: retainedEmail.subject,
          text: retainedEmail.text,
          ...(retainedEmail.mailbox_id ? { mailbox_id: retainedEmail.mailbox_id } : {}),
          ...(retainedEmail.thread_id ? { thread_id: retainedEmail.thread_id } : {}),
          ...(retainedEmail.in_reply_to_message_id
            ? { in_reply_to_message_id: retainedEmail.in_reply_to_message_id }
            : {}),
        }
      : buildInboxReplyPayload({
          toEmail: replyToEmail,
          subject: replySubject,
          text: replyBody,
          mailboxId: selectedReplyMailboxId || undefined,
          threadMailboxId: activeThread.mailbox_id ?? null,
          threadId: activeThread.provider_thread_id ?? activeThread.thread_id ?? undefined,
          inReplyToMessageId: activeThread.in_reply_to_message_id ?? undefined,
          preserveThread: activeThreadHasOriginalSubject,
        });
    let idempotencyKey: string;
    if (retainedEmail) {
      idempotencyKey = retainedEmail.idempotencyKey;
    } else {
      const resolved = resolveDraftIdempotencyKey(
        replyDraftIdemKeysRef.current[threadKey],
        submission as unknown as Record<string, unknown>,
        'inbox_reply',
      );
      replyDraftIdemKeysRef.current[threadKey] = resolved.nextState;
      idempotencyKey = resolved.key;
    }
    const warn = () =>
      setDeliveryWarnings((prev) => ({ ...prev, [threadKey]: { ...submission, idempotencyKey } }));
    sending.current = true;
    setSendingReply(true);
    setErrorMsg(null);
    setReplyReconnectRequired(false);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(activeThread.object_slug)}/records/${encodeURIComponent(activeThread.record_id)}/compose-email`,
        {
          method: 'POST',
          headers: buildComposeEmailHeaders(idempotencyKey),
          body: JSON.stringify(submission),
        },
      );
      const json = (await res.json().catch(() => null)) as MailboxSendApiResponse | null;
      const outcome = classifyInboxReplyResponse(res.status, res.ok, json, submission.to_email, res);
      if (outcome.kind === 'unconfirmed') {
        warn();
        return;
      }
      if (outcome.kind === 'error') {
        setReplyReconnectRequired(outcome.reconnectRequired);
        setErrorMsg(outcome.message);
        return;
      }
      const newMsg: InboxMessage = {
        id: `local-msg-${Date.now()}`,
        direction: 'outbound',
        summary: outcome.simulated
          ? `[Simulated (${(json?.provider ?? effectiveReplyProvider) || 'sandbox'})] Email to ${submission.to_email}: ${submission.subject}`
          : `Email to ${submission.to_email}: ${submission.subject}`,
        body_text: submission.text,
        actor_id: currentActorId,
        actor_kind: 'user',
        occurred_at: new Date().toISOString(),
        ...(outcome.simulated ? { simulated: true } : {}),
      };
      appendSentMessage(threadKey, newMsg, {
        preserveThread: activeThreadHasOriginalSubject,
      });
      setReplyDrafts((prev) => ({ ...prev, [threadKey]: {} }));
      setDeliveryWarnings((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([key]) => key !== threadKey)),
      );
      replyDraftIdemKeysRef.current[threadKey] = rotateDraftIdempotencyState('inbox_reply');
      setNotice(outcome.notice, outcome.simulated ? 'simulated' : 'ok');
    } catch {
      warn();
    } finally {
      sending.current = false;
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

  const handleCopilotDraft = async (thread: InboxThread, confirmed = false) => {
    if (deliveryWarnings[thread.thread_key] || draftingKey) return;
    const current = replyDrafts[thread.thread_key];
    const typed = current?.body?.trim() && current.body !== current.copilot?.body;
    if (typed && !confirmed) {
      setReplaceReply(thread);
      return;
    }
    setReplaceReply(null);
    setDraftingKey(thread.thread_key);
    setErrorMsg(null);
    setNotice(null);
    try {
      const json = await crmRequest(`inbox/threads/${encodeURIComponent(thread.thread_key)}/copilot-draft`, 'POST', { tone: copilotTone });
      const draft = { ...json, ...asObject(json.draft) } as Record<string, unknown>;
      const body = asText(draft.body_text, draft.body);
      if (!body) throw new Error('The Assistant returned an empty draft. Try again.');
      updateReplyDraft(thread.thread_key, {
        preview:true, template:undefined,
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

  const resetTemplate = () => {
    setTplName('');
    setTplSlug('');
    setTplCategory('follow_up');
    setTplBody('');
    setTplSubject('');
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingTemplate.current) return;
    const resolvedSlug = editingTemplate?.slug ?? slugify(tplSlug || tplName, { prefix: 't', maxLength: 62 });
    if (!tplName.trim() || resolvedSlug.length < 2) {
      setErrorMsg('Provide a template name and a valid short name.');
      return;
    }
    if (!editingTemplate && templates.some(template => template.slug === resolvedSlug)) {
      setErrorMsg('That short name is already in use. Open the existing template to change it.');
      return;
    }
    savingTemplate.current = true;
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
      resetTemplate();
      setPanel(null);
      setNotice(`Saved email template "${json.template.name}".`);
    } catch {
      setErrorMsg("Could not confirm the save. Refresh templates before retrying.");
    } finally {
      savingTemplate.current = false;
      setSavingTpl(false);
    }
  };

  const handleDeleteTemplate = async (template: EmailTemplateRow) => {
    if (deleting) return;
    setDeleting(true);
    setErrorMsg(null);
    const res = await fetch(`/api/crm/email-templates/${encodeURIComponent(template.slug)}`, { method: 'DELETE' }).catch(() => null);
    const result = await res?.json().catch(() => null);
    if (res?.ok && result?.ok && result.deleted && result.slug === template.slug) {
      setTemplates(prev => prev.filter(item => item.slug !== template.slug));
      setDeleteTemplate(null);
    } else {
      setErrorMsg("Could not confirm deletion. Refresh templates before retrying.");
    }
    setDeleting(false);
  };

  const applySequenceTemplate = (slug: string) => {
    const template = savedSequenceTemplates.find((t) => t.slug === slug);
    if (!template) return;
    setSequenceDraft({ template, slug: template.slug, steps: hydrateSequenceSteps(template) });
  };

  const handleEnrollSequence = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!seqSlug.trim() || seqSteps.some(step => step.delay_hours < 0)) {
      setShowIdentifier(!seqSlug.trim());
      setErrorMsg(!seqSlug.trim() ? 'Enter a sequence identifier.' : 'Enter a delay of zero hours or more.');
      return;
    }
    if (selectedSequence && (!selectedSequence.id || !selectedSequence.template_revision)) {
      setErrorMsg('This sequence has no confirmed revision. Refresh Inbox and select it again.');
      return;
    }
    const normalizedSlug = selectedSequence ? seqSlug : slugify(seqSlug, { prefix: 't', maxLength: 62 });
    if (!normalizedSlug || !seqMailboxId || !seqPersonId || seqSteps.length === 0) {
      if (!normalizedSlug) setShowIdentifier(true);
      setErrorMsg('Select a rep mailbox, target contact, sequence name, and at least 1 step.');
      return;
    }
    if (!previewEnrollment) {
      setErrorMsg(null);
      setPreviewEnrollment(true);
      return;
    }
    if (enrolling.current) return;
    enrolling.current = true;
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
          ...(selectedSequence ? {
            sequence_slug: seqSlug,
            template_id: selectedSequence.id,
            template_revision: selectedSequence.template_revision,
          } : {
            steps: seqSteps.map((s) => ({
              delay_hours: Math.max(0, Math.round(Number(s.delay_hours) || 0)),
              subject: s.subject.trim() || 'Follow-up',
              body_text: s.body_text.trim() || 'Checking in.',
              requires_approval: s.requires_approval,
            })),
          }),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; run?: CadenceRunRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.run) {
        setErrorMsg(json.error?.message ?? `Enrollment failed (${res.status}).`);
        return;
      }
      setCadenceRefreshTick((t) => t + 1);
      closeEnrollment();
      setNotice("Contact enrolled. Check the sequence for delivery status.");
    } catch {
      setErrorMsg("Enrollment unconfirmed. Check the sequence before trying again.");
    } finally {
      enrolling.current = false;
      setEnrollingSeq(false);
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

  const sequenceContact = people.find(person => person.id === seqPersonId);
  const enrollmentText = (text: string) => previewSequenceText(text, {
    ...sequenceContact, person_email: sequenceContact?.primary_email_norm,
  });
  const personOptions = useMemo<CrmSelectOption[]>(
    () =>
      people.map((p) => {
        const fullName = `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim();
        return {
          value: p.id,
          label: [fullName || p.primary_email_norm || p.id, p.company_name].filter(Boolean).join(', '),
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

  const [panel, setPanel] = useState<'template' | 'contact' | null>(null);
  const [editingTemplate, setEditingTemplate] = useState<EmailTemplateRow | null>(null);
  const templateChanged = panel === 'template' && (tplName !== (editingTemplate?.name ?? '') || tplSlug !== (editingTemplate?.slug ?? '') ||
    tplCategory !== (editingTemplate?.category ?? 'follow_up') || tplSubject !== (editingTemplate?.subject_template ?? '') ||
    tplBody !== (editingTemplate?.body_template ?? ''));
  const closeTemplate = () => {
    if (savingTemplate.current || (templateChanged && !window.confirm('Discard your unsaved changes?'))) return;
    resetTemplate();
    setErrorMsg(null);
    setPanel(null);
  };
  const openTemplate = (template: EmailTemplateRow | null, trigger: HTMLElement) => {
    templateTrigger.current = trigger;
    setEditingTemplate(template);
    setErrorMsg(null);
    setTplName(template?.name ?? '');
    setTplSlug(template?.slug ?? '');
    setTplCategory(template?.category ?? 'follow_up');
    setTplSubject(template?.subject_template ?? '');
    setTplBody(template?.body_template ?? '');
    setPanel('template');
  };
  useDraftNavigation(templateChanged);
  useDraftNavigation(Object.values(replyDrafts).some(draft => !!(draft.body || draft.subject || draft.recipient !== undefined)) ||
    Object.values(noteDrafts).some(Boolean));
  const canComposeStandalone = sendableMailboxes.length > 0 || Boolean(senderEmail);

  const routing = activeThread && <TriageToolbar key={activeThread.thread_key} state={activeThread.triage_state ?? DEFAULT_TRIAGE}
    owners={threadOwners} currentActorId={currentActorId} busy={savingTriage}
    onChange={(patch, done) => void handleTriage(activeThread, patch, done)}/>;
  const mailboxTools = <>
      <Link className="crm-btn" href="/governance?section=mailboxes">Connect a mailbox</Link>
      <Button variant="secondary" size="sm" onClick={() => void loadAll()} disabled={loading}>
        {loading ? 'Loading…' : 'Refresh'}
      </Button>
  </>;
  const more = <Popover key={activeKey} onOpenChange={setMoreOpen}>
    <PopoverTrigger asChild><Button variant="secondary" size="sm">More</Button></PopoverTrigger>
    <PopoverContent align="end" className="crm-view-options">
      {tab === 'threads' && routing}
    </PopoverContent>
  </Popover>;
  return (
    <div className="crm-inbox">
      <PageActions title="Inbox">
        {tab === 'threads' && <Popover>
          <PopoverTrigger asChild><Button variant="ghost" aria-label="Mailbox tools">…</Button></PopoverTrigger>
          <PopoverContent align="end" className="crm-view-options">
            {activeThread && <small>{activeThread.message_count} messages · {activeThread.contact_email ?? 'No primary email'}</small>}
            {mailboxTools}
          </PopoverContent>
        </Popover>}
        {tab === 'sequences' && panel !== 'contact' && <Button variant="secondary" disabled={!!panel}
          aria-expanded={sequenceEditorOpen} onClick={() => setSequenceEditorOpen(true)}>New sequence</Button>}
        {tab === 'threads' ? <Button variant={newEmailOpen || moreOpen || roomThread || !canComposeStandalone ? 'secondary' : 'ink'} disabled={!canComposeStandalone}
          onClick={() => setNewEmailOpen(true)}>Compose email</Button> : <Button variant={panel ? 'secondary' : 'ink'}
          onClick={event => tab === 'templates' ? openTemplate(null, event.currentTarget) : setPanel('contact')}>
          {tab === 'templates' ? 'New template' : 'Add a contact'}
        </Button>}
      </PageActions>
      <div className="crm-underline-bar">
        <Tabs value={tab} onValueChange={value => { if (!panel && maySwitchTab()) setTab(value as InboxTab); }}>
          <TabsList variant="page" aria-label="Inbox">
            <TabsTrigger value="threads" count={threadsKnown ? threads.length : '–'}>Threads</TabsTrigger>
            <TabsTrigger value="templates" count={threadsKnown ? templates.length : '–'}>Templates</TabsTrigger>
            <TabsTrigger value="sequences" count={sequenceCount ?? '–'}>Sequences</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {newEmailOpen && (
        <NewEmailPanel
          people={people}
          mailboxes={sendableMailboxes}
          templates={templates}
          workspaceSender={senderEmail}
          onClose={() => setNewEmailOpen(false)}
          onSent={(summary, meta) => {
            setNewEmailOpen(false);
            setNotice(summary, meta?.simulated ? 'simulated' : 'ok');
            void loadAll();
          }}
        />
      )}

      {noticeState && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={
            noticeState.tone === 'simulated'
              ? { backgroundColor: 'var(--ds-warn-soft, #fef3c7)', color: 'var(--ds-warn, #92400e)' }
              : { backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }
          }
        >
          <span>{noticeState.text}</span>
        </div>
      )}
      {errorMsg && !(tab === 'sequences' && panel === 'contact') && (
        replyReconnectRequired
          ? <MailboxSendErrorBanner message={errorMsg} reconnectRequired />
          : <div className="crm-gate-callout" role="alert">{errorMsg}</div>
      )}

      {tab === 'threads' && (<>
        {!canComposeStandalone && !loading && <Notice error title="Mailboxes could not load." action={<Button variant="secondary" size="sm" onClick={() => void loadAll()}>Refresh</Button>}>
          Read conversations and team notes. Refresh before sending email.
        </Notice>}
        <div className="crm-section-head">
          <FilterChips<ThreadFilter> label="Filter loaded threads" value={threadFilter}
            options={THREAD_FILTERS.slice(0, 4).map(filter => ({ ...filter, count: threadsKnown ? filterCounts[filter.value] : '–' }))}
            onValueChange={setPickedFilter} />
          <div className="crm-panel-buttons">
            {more}
            <div className="crm-thread-search">
              <Search size={14} aria-hidden/>
              <input
                aria-label="Search inbox threads"
                className="crm-input"
                style={{ minHeight: '2rem' }}
                placeholder="Find a thread"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </div>
            <CrmSelect ariaLabel="Thread direction" prefix="Direction" className="crm-thread-direction" placeholder="All" size="sm" value={THREAD_FILTERS.slice(4).some(f => f.value===threadFilter) ? threadFilter : ''}
              options={THREAD_FILTERS.slice(4).map(f => ({...f, label:f.label+' '+(threadsKnown ? filterCounts[f.value] : '–')}))}
              onChange={v=>setPickedFilter(v as ThreadFilter)} />
          </div>
        </div>
        <div className="crm-inbox-grid">
          <div className="crm-card" style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', alignContent: 'start' }}>

            {loading && threads.length === 0 ? <DataTable<never> label="Threads" rows={[]} columns={[]} rowId={() => ''} state="loading"/> :
            !threadsKnown ? <Button variant="secondary" onClick={() => void loadAll()}>Try again</Button> : filteredThreads.length === 0 ? (
              <p className="crm-muted" style={{ margin: '0.5rem 0', fontSize: '0.8125rem' }}>
                {(threads.length > 0 && EMPTY_FILTER_TEXT[threadFilter]) ||
                  'No email threads match this filter yet. Send a 1:1 email or receive a signed Reply-To message to see threads here.'}
              </p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.375rem' }}>
                {filteredThreads.map((t) => {
                  const selected = activeThread?.thread_key === t.thread_key;
                  const threadReplyMailboxId = resolveReplyMailboxId(
                    mailboxes,
                    t.mailbox_id,
                    replyDrafts[t.thread_key]?.mailboxId,
                  );
                  const threadEffectiveReplySenderEmail =
                    mailboxes.find((m) => m.id === threadReplyMailboxId && m.provider.toLowerCase() !== 'bcc')
                      ?.email_address ?? senderEmail;
                  return (
                    <button
                      key={t.thread_key}
                      type="button"
                      onClick={() => selectThread(t)}
                      style={{
                        textAlign: 'left',
                        padding: '0.625rem',
                        border: 'none',
                        borderBottom: '1px solid var(--ds-line)',
                        backgroundColor: selected ? 'var(--ds-subtle)' : 'transparent',
                        cursor: 'pointer',
                        display: 'grid',
                        gridTemplateColumns: 'minmax(0, 1fr)',
                        gap: '0.25rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <strong className="crm-name-line" title={t.record_title}>{t.record_title}</strong>
                        <small className="crm-muted" style={{whiteSpace:"nowrap"}}>{formatRelativeTime(t.latest_occurred_at)}</small>
                      </div>
                      <div className="crm-muted" style={{ fontSize: '0.8125rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {threadSubject(t.latest_subject)}
                      </div>

                      {replyDrafts[t.thread_key]?.body?.trim() && !deliveryWarnings[t.thread_key] &&
                        (replyDrafts[t.thread_key]?.recipient ?? t.contact_email) && threadEffectiveReplySenderEmail &&
                        (replyDrafts[t.thread_key]?.subject ?? resolveDefaultReplySubject(t)).trim() &&
                        !extractTemplateVariables([replyDrafts[t.thread_key]?.body, replyDrafts[t.thread_key]?.subject].join(' ')).length ? <small><span className="crm-assistant-mark" aria-hidden>A</span> Reply ready</small> :
                        t.latest_direction === 'inbound' && triageStatus(t.triage_state ?? DEFAULT_TRIAGE) === 'open' && <small className="crm-state" data-tone="warn">Needs a reply</small>}
                      <TriageBadges thread={t} />
                    </button>
                  );
                })}
                {nextCursor && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={loadingMoreThreads}
                    onClick={() => void loadMoreThreads()}
                  >
                    {loadingMoreThreads ? 'Loading more…' : 'Load more conversations'}
                  </Button>
                )}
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
                  <div className="crm-section-head crm-thread-title">
                    <div><strong>{threadSubject(activeThread.latest_subject) || activeThread.record_title}</strong>
                      <div className="crm-muted"><Link href={`/records/${activeThread.object_slug}/${activeThread.record_id}`}>{subtitle}</Link></div>
                    </div>
                    <div className="crm-panel-buttons">
                      <Popover key={activeThread.thread_key}>
                        <PopoverTrigger asChild><Button variant="secondary" aria-label="Routing" size="sm">Snooze <ChevronDown size={12}/></Button></PopoverTrigger>
                        <PopoverContent align="end" className="crm-view-options">
                          {routing}
                        </PopoverContent>
                      </Popover>
                      {activeThread.triage_state?.status !== 'closed' &&
                        <Button variant="secondary" size="sm" disabled={savingTriage}
                          onClick={() => void handleTriage(activeThread, {status:'closed', snoozed_until:null}, 'closed.')}>Close</Button>}
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', maxHeight: '22rem', overflowY: 'auto' }}>
                    {activeThread.messages.map((m) => (
                      <div
                        key={m.id}
                        style={{
                          paddingBlock: '.625rem', borderTop:'1px solid var(--ds-line)',
                          display: 'grid',
                          gap: '0.25rem',
                        }}
                      >
                        <div className="crm-message-byline">
                          <Initials name={m.direction === 'inbound' ? activeThread.record_title : m.actor_name || messageLabel(m)}/>
                          <strong>{m.direction === 'inbound'
                            ? activeThread.contact_email || activeThread.record_title
                            : m.actor_name || messageLabel(m)}</strong>
                          <time className="crm-dim" dateTime={m.occurred_at}>{formatRelativeTime(m.occurred_at)}</time>
                        </div>
                        {(!m.body_text || m.summary !== activeThread.latest_subject) && <div className="crm-muted">{m.summary}</div>}
                        {m.body_text && (
                          <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                            {m.body_text}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>

                {replyInDealRoom && !roomThread && <div className="crm-panel-buttons">
                  <Button variant="secondary" onClick={()=>setRoomThread(activeThread.thread_key)}>Reply in buyer room</Button>
                  <Button variant="secondary" onClick={()=>setEmailThreadKey(activeThread.thread_key)}>Reply by email</Button>
                </div>}
                {replyInDealRoom && roomThread === activeThread.thread_key && (
                  <DealRoomReplyComposer
                    key={activeThread.thread_key}
                    roomTitle={deal?.title || activeThread.record_title}
                    roomSubtitle={[deal?.company_name,activeThread.quote_title && 'Buyer room: ' + activeThread.quote_title].filter(Boolean).join(' · ')}
                    onEmail={()=>{ setRoomThread(null); setEmailThreadKey(activeThread.thread_key); }}
                    onClose={() => setRoomThread(null)}
                    placeholder="Answer the buyer's question..."
                    onSend={async reply => {await handleDealRoomReply(activeThread, reply); setRoomThread(null);}}
                  />
                )}

                {!replyInDealRoom && (
                  <form className="crm-reply" onSubmit={handleSendReply}>
                    {preview && <div className="crm-ready">
                      <div className="crm-section-head">
                        <strong><span className="crm-assistant-mark" aria-hidden>A</span> Reply ready</strong>
                        {replyDraft.template && <span className="crm-muted">From your template “{templates.find(t=>t.slug === replyDraft.template)?.name || replyDraft.template}”</span>}
                      </div>
                      <p style={{whiteSpace:'pre-wrap'}}>{replyBody}</p>
                    </div>}
                    <div className="crm-reply-tools">
                      <CrmSelect ariaLabel="Reply by" size="sm" prefix="Reply by" triggerLabel="Email" value="email" disabled={sendingReply}
                        options={[{value:'email',label:'Reply by Email'},
                          ...(inDealRoom ? [{value:'room',label:'Buyer room'}] : []),
                          {value:'assistant',label:'Draft with Assistant',disabled:!!retainedEmail || !!draftingKey}]}
                        onChange={value=>{
                          if (value === 'room') {setEmailThreadKey(null);setRoomThread(activeThread.thread_key);}
                          if (value === 'assistant') void handleCopilotDraft(activeThread);
                        }} />
                      {templates.length > 0 && (
                        <CrmSelect
                          ariaLabel="Insert email template"
                          size="sm"
                          align="right"
                          value=""
                          options={replyTemplateOptions}
                          placeholder="Choose a template"
                          disabled={Boolean(retainedEmail) || sendingReply}
                          style={{maxWidth:'100%'}}
                          onChange={applyTemplateToReply}
                        />
                      )}
                      <CopilotDraftBar tone={copilotTone} onToneChange={setCopilotTone} drafting={draftingKey === activeKey}
                        disabled={!!draftingKey || sendingReply || !!retainedEmail} draft={replyDraft.copilot} />
                    </div>
                    {preview ? <small className="crm-muted">Subject · {replySubject}</small> : <>
                    <div className="crm-form-grid">
                      <div className="crm-form-field">
                        <label htmlFor="inbox-reply-to" className="crm-form-label">Recipient email</label>
                        <input
                          id="inbox-reply-to"
                          aria-label="Reply recipient email"
                          className="crm-input"
                          type="email"
                          required
                          placeholder="buyer@example.com"
                          value={replyToEmail}
                          readOnly={Boolean(retainedEmail) || sendingReply}
                          onChange={(e) => updateReplyDraft(activeThread.thread_key, { recipient: e.target.value })}
                        />
                      </div>
                      <div className="crm-form-field">
                        <label htmlFor="inbox-reply-subject" className="crm-form-label">Subject</label>
                        <input
                          id="inbox-reply-subject"
                          aria-label="Reply subject"
                          className="crm-input"
                          required
                          placeholder={
                            activeThreadHasOriginalSubject
                              ? 'Subject line'
                              : 'Enter a subject to start a new thread'
                          }
                          value={replySubject}
                          readOnly={Boolean(retainedEmail) || sendingReply}
                          onChange={(e) => updateReplyDraft(activeThread.thread_key, { subject: e.target.value })}
                        />
                        {!activeThreadHasOriginalSubject && (
                          <small className="crm-help">
                            No original email subject available — enter a subject to start a new thread.
                          </small>
                        )}
                      </div>
                    </div>
                    <div className="crm-form-field">
                      <label htmlFor="inbox-reply-body" className="crm-form-label">Message</label>
                      <textarea
                        id="inbox-reply-body"
                        aria-label="Reply body"
                        className="crm-textarea"
                        required
                        placeholder="Write your reply…"
                        value={replyBody}
                        onChange={(e) => updateReplyDraft(activeThread.thread_key, { body: e.target.value })}
                        onKeyDown={(e) => {
                          if (!isPrimarySubmitKeydown(e)) return;
                          e.preventDefault();
                          if (
                            !effectiveReplySenderEmail ||
                            Boolean(retainedEmail) ||
                            unresolvedReplyFields.length > 0 ||
                            sendingReply ||
                            draftingKey === activeThread.thread_key
                          ) {
                            return;
                          }
                          e.currentTarget.form?.requestSubmit();
                        }}
                        readOnly={Boolean(retainedEmail) || sendingReply || draftingKey === activeThread.thread_key}
                      />
                    </div>
                    </>}
                    <div className="crm-form-footer crm-reply-footer">
                      {sendableMailboxes.length > 0 && (
                        <CrmSelect
                          ariaLabel="Reply from mailbox"
                          size="sm"
                          prefix="From"
                          value={selectedReplyMailboxId}
                          disabled={Boolean(retainedEmail) || sendingReply}
                          options={[
                            ...sendableMailboxes.map((m) => ({
                              value: m.id,
                              label: m.email_address,
                              hint: formatHumanLabel(m.provider),
                            })),
                            ...(senderEmail
                              ? [{ value: '', label: senderEmail, hint: transportProvider ? formatHumanLabel(transportProvider) : 'Workspace' }]
                              : []),
                          ]}
                          onChange={(val) => updateReplyDraft(activeThread.thread_key, { mailboxId: val })}
                        />
                      )}
                      <small>
                        To {replyToEmail || 'address required'}
                        {effectiveReplySenderEmail
                          ? ` · From ${effectiveReplySenderEmail}${selectedReplyMailbox ? ` (${formatHumanLabel(selectedReplyMailbox.provider)})` : ''}`
                          : ''}
                      </small>
                      {replyIsSimulatedTransport && (
                        <small>
                          {transportProvider === 'sandbox'
                            ? 'Test mode. No email goes to the buyer.'
                            : 'Simulated mode (shadow sink). No external email will be sent.'}
                        </small>
                      )}
                      {unresolvedReplyFields.length > 0 && <p role="status">Fill in the remaining template fields before sending.</p>}
                      <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm crm-reply-submit" disabled={!effectiveReplySenderEmail || Boolean(retainedEmail) || unresolvedReplyFields.length > 0 || sendingReply || draftingKey === activeThread.thread_key}>
                         {sendingReply
                           ? 'Sending...'
                           : !selectedReplyMailbox && transportProvider === 'sandbox'
                             ? 'Test reply'
                             : replyIsSimulatedTransport
                               ? 'Simulate reply'
                               : 'Send reply'}
                      </button>
                    {preview ? <Button type="button" variant="secondary" disabled={sendingReply} onClick={()=>updateReplyDraft(activeThread.thread_key,{preview:false})}>Edit</Button>
                      : ready && <Button type="button" variant="secondary" onClick={()=>updateReplyDraft(activeThread.thread_key,{preview:true})}>Review reply</Button>}
                      <span className="crm-reply-warning">Don’t send if the buyer has opted out. Withdrawn consent blocks delivery.</span>
                    </div>
                    {retainedEmail && <EmailRetry recipient={retainedEmail.to_email} subject={retainedEmail.subject}
                      historyHref={`/records/${encodeURIComponent(activeThread.object_slug)}/${encodeURIComponent(activeThread.record_id)}`}
                      busy={!effectiveReplySenderEmail || sendingReply || draftingKey === activeThread.thread_key} onConfirm={() => handleSendReply()} />}
                  </form>
                )}
                </div>
              </>
            )}
          </div>
          {activeThread && <aside className="crm-thread-facts">
            <div className="crm-card">
                  <dl className="crm-plain-facts">
                    <dt>Owner</dt><dd>{recordOwnerLabel(activeThread.triage_state?.assignee_actor_id, undefined)}</dd>
                    <dt>Priority</dt><dd>{formatHumanLabel(activeThread.triage_state?.priority ?? 'normal')}</dd>
                    <dt>Type</dt><dd>{activeThread.type ? formatHumanLabel(activeThread.type) : inDealRoom ? 'Buyer room' : 'Email'}</dd>
                    <dt>Due</dt><dd className="crm-muted">{formatWorkDate(activeThread.due_at)}</dd>
                    {activeThread.triage_state?.status === 'closed' && <><dt>State</dt><dd>Closed</dd></>}
                    {activeThread.triage_state?.snoozed_until && <><dt>Snoozed until</dt><dd>{formatWakeTime(activeThread.triage_state.snoozed_until)}</dd></>}
                  </dl>

            </div>
                <InternalNotesPanel
                  key={`notes:${activeThread.thread_key}`}
                  notes={activeThread.internal_notes ?? []}
                  count={noteCount(activeThread)}
                  draft={noteDrafts[activeThread.thread_key] ?? ''}
                  onDraftChange={(text) => setNoteDrafts((prev) => ({ ...prev, [activeThread.thread_key]: text }))}
                  onAdd={(text) => handleAddNote(activeThread, text)}
                />

          </aside>}
        </div></>
      )}
      <Dialog open={replaceReply !== null} onOpenChange={open => {if (!open) setReplaceReply(null);}}>
        <DialogContent onCloseAutoFocus={event => {
          const composer = document.getElementById('inbox-reply-body');
          if (composer) {event.preventDefault(); composer.focus();}
        }}>
          <DialogTitle>Replace your reply draft?</DialogTitle>
          {replaceReply && <DialogDescription>Ask Assistant to write a new reply for {replaceReply.record_title}. Your draft stays here if Assistant can’t supply a reply.
            <span className="block">Recipient · {(replyDrafts[replaceReply.thread_key]?.recipient ?? replaceReply.contact_email)?.trim() || 'Not known'}</span></DialogDescription>}
          {replaceReply && replyDrafts[replaceReply.thread_key]?.body && <div className="crm-current-draft">
            <strong>Current draft</strong>
            <p className="crm-preserve-lines crm-summary-preview">{replyDrafts[replaceReply.thread_key]?.body}</p>
          </div>}
          <DialogFooter>
            <Button variant="secondary" onClick={() => setReplaceReply(null)}>Keep draft</Button>
            <Button variant="ink" onClick={() => {if (replaceReply) void handleCopilotDraft(replaceReply, true);}}>Write a new draft</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {tab === 'templates'  && (
        <div className="crm-template-list">
          <Dialog open={panel === 'template'} onOpenChange={open => { if (!open) closeTemplate(); }}>
            <DialogContent className="crm-template-dialog" onCloseAutoFocus={event => {
              event.preventDefault();
              templateTrigger.current?.focus();
            }}>
              <DialogHeader>
                <DialogTitle>{editingTemplate ? 'Edit template' : 'New template'}</DialogTitle>
                <DialogDescription className="sr-only">Saving a template sends no email. Choose the recipient when you reply.</DialogDescription>
              </DialogHeader>
              <form className="crm-record-form" onSubmit={handleSaveTemplate}>
              <div className="crm-template-layout">
              <div className="crm-template-fields">
              <div className="crm-form-grid">
                <div className="crm-form-field">
                  <label htmlFor="inbox-tpl-name" className="crm-form-label">Name</label>
                  <input
                    id="inbox-tpl-name"
                    className="crm-input"
                    required
                    placeholder="e.g. Quote Follow-Up"
                    value={tplName}
                    onChange={(e) => {
                      setTplName(e.target.value);
                      const previousDefault = slugify(tplName, { prefix: 't', maxLength: 62 });
                      if (!editingTemplate && (!tplSlug || tplSlug === previousDefault)) {
                        setTplSlug(e.target.value.trim() ? slugify(e.target.value, { prefix: 't', maxLength: 62 }) : '');
                      }
                    }}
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
                <label htmlFor="inbox-tpl-subject" className="crm-form-label">Subject</label>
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
                <label htmlFor="inbox-tpl-body" className="crm-form-label">Message</label>
                <textarea
                  id="inbox-tpl-body"
                  aria-label="Template body"
                  className="crm-textarea"
                  style={{ minHeight: '7.5rem' }}
                  required
                  value={tplBody}
                  onChange={(e) => setTplBody(e.target.value)}
                />
              </div>

              <div className="crm-form-field">
                <span className="crm-form-label" style={{fontWeight:400}}>Add a field</span>
                <div className="crm-panel-buttons" role="group" aria-label="Insert field into message">
                  {['first_name', 'company.name', 'deal.title', 'last_name'].map(value => (
                    <button key={value} type="button"
                      onClick={() => setTplBody(body => body + (body && !/\s$/.test(body) ? ' ' : '') + '{{' + value + '}}')}>
                      {{first_name:'First name',last_name:'Last name','company.name':'Company','deal.title':'Deal'}[value]}
                    </button>
                  ))}
                </div>
                {extractTemplateVariables(livePreviewSubject + ' ' + livePreviewBody).length > 0 &&
                  <small className="crm-help">Fill in the remaining fields before sending.</small>}
                  <div className="crm-form-field">
                    <label htmlFor="inbox-tpl-slug" className="crm-form-label">Short name</label>
                    <input
                      id="inbox-tpl-slug"
                      className="crm-input crm-mono"
                      required
                      placeholder="e.g. quote_followup"
                      value={tplSlug}
                      readOnly={!!editingTemplate}
                      onChange={(e) => setTplSlug(e.target.value)}
                    />
                  </div>
              </div>
              </div>
              <aside className="crm-template-preview" aria-label="Template preview">
                <span className="crm-help">As {SAMPLE_VARS.first_name} {SAMPLE_VARS.last_name} would see it</span>
                <strong>{livePreviewSubject}</strong>
                <div style={{ whiteSpace: 'pre-wrap' }}>{livePreviewBody}</div>
              </aside>
              </div>
              {errorMsg && <p role="alert">{errorMsg}</p>}
              <DialogFooter>
                <Button type="button" variant="secondary" disabled={savingTpl} onClick={closeTemplate}>Cancel</Button>
                <Button type="submit" variant="ink" disabled={savingTpl}>{savingTpl ? 'Saving…' : 'Save template'}</Button>
              </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>

          <DataTable
            label="Email templates" compactColumns={['template','category','subject']}
            rows={templates}
            rowId={template => template.slug}
            columns={[
              {id:'template', label:'Template', width:'31%', phone:'primary', cell:template =>
                <span className="crm-table-name" tabIndex={0} title={template.name}><span>{template.name}</span></span>,
                detail:template => <span className="crm-summary-preview">{template.body_template.split(/\r?\n/).filter(line => line.trim()).slice(1,2)[0] ?? template.body_template}</span>},
              {id:'category', label:'Category', width:'14%', phone:'state', cell:template => EMAIL_TEMPLATE_CATEGORY_OPTIONS.find(option => option.value === template.category)?.label ?? formatHumanLabel(template.category)},
              {id:'subject', label:'Subject', phone:'extra', cell:template => template.subject_template},
              {id:'used', label:'Used', width:'5rem', align:'right', phone:'extra', cell:() => '—'},
            ]}
            rowActions={template => <>
              <Button variant="secondary" size="sm" aria-label={`Edit template ${template.name}`}
                onClick={event => openTemplate(template, event.currentTarget)}>Edit</Button>
              <Button variant="ghost" size="sm" aria-label={`Delete template ${template.name}`}
                onClick={() => {setErrorMsg(null); setDeleteTemplate(template);}}>Delete</Button>
            </>}
            state={loading ? 'loading' : templates.length ? 'ready' : 'empty'}
            loadingRows={5}
            message="Create a reusable email template."
          />
          <p className="crm-help">Words in double braces are filled in for each person when you use a template.</p>
          <Dialog open={deleteTemplate !== null} onOpenChange={open => {if (!open && !deleting) setDeleteTemplate(null);}}>
            <DialogContent>
              <DialogTitle>Delete {deleteTemplate?.name}?</DialogTitle>
              <dl className="crm-plain-facts"><dt>Category</dt><dd>{formatHumanLabel(deleteTemplate?.category)}</dd>
                <dt>Subject</dt><dd>{deleteTemplate?.subject_template}</dd></dl>
              <DialogDescription>This template will be unavailable for new replies. Existing drafts keep their text. Check any sequence that uses this template. This deletion cannot be undone.</DialogDescription>
              {errorMsg && <p role="alert">{errorMsg}</p>}
              <DialogFooter>
                <Button variant="secondary" disabled={deleting} onClick={() => setDeleteTemplate(null)}>Cancel</Button>
                <Button variant="danger" disabled={deleting} onClick={() => {if (deleteTemplate) void handleDeleteTemplate(deleteTemplate);}}>
                  {deleting ? 'Deleting…' : 'Delete template'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      )}

      {tab === 'sequences' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <SequenceTemplatesPanel mailboxTools={mailboxTools} enrolling={panel === 'contact'} editor={{open: sequenceEditorOpen, setOpen: setSequenceEditorOpen}}
            onEnrolled={() => void loadAll()}
            onSequenceCount={setListedSequenceCount}
            refreshSignal={cadenceRefreshTick}
          />

          {panel === 'contact' && <RecordPanel
            title={previewEnrollment
              ? 'Preview ' + (selectedSequence?.name ?? 'custom sequence') +
                ' for ' + (sequenceContact?.first_name || sequenceContact?.primary_email_norm || 'contact')
              : 'Add a contact to a sequence'}
            submit={previewEnrollment ? 'Start sequence' : 'Preview sequence'}
            footerControl={previewEnrollment ? <Button variant="secondary" disabled={enrollingSeq}
              onClick={() => setPreviewEnrollment(false)}>Back</Button> : null}
            busy={enrollingSeq} onSubmit={handleEnrollSequence} onClose={closeEnrollment}>
              {errorMsg && <p role="alert">{errorMsg}</p>}
              <small className="crm-help" role="status">{selectedSequence
                ? 'Editing the steps or identifier creates a custom copy. The saved sequence stays unchanged.'
                : 'Custom sequence. It runs independently of saved sequences.'}</small>
              {previewEnrollment ? <>
                <dl className="crm-plain-facts">
                  <dt>Recipient</dt><dd>{sequenceContact?.primary_email_norm || 'Not known'}</dd>
                  <dt>From</dt><dd>{mailboxOptions.find(m => m.value === seqMailboxId)?.label || 'Not known'}</dd>
                </dl>
                <div className="crm-enrollment-steps">
                <table className="crm-table">
                  <thead><tr><th>Email</th><th>When</th><th>Approval</th></tr></thead>
                  <tbody>{seqSteps.map((step, index) => {
                    const hours = Math.max(0, Math.round(Number(step.delay_hours) || 0));
                    return <tr key={index}>
                      <td>{enrollmentText(step.subject.trim() || 'Follow-up')}</td>
                      <td>{!hours ? (index ? 'Same day' : 'Day 0') : hours % 24 ? hours + ' hours later' : hours / 24 + ' days later'}</td>
                      <td>{step.requires_approval ? 'Required' : 'Not required'}</td>
                    </tr>;
                  })}</tbody>
                </table>
                </div>
                <small className="crm-help">Consent · {sequenceContact?.consent_state === 'granted' ? 'Allows email' :
                  sequenceContact?.consent_state === 'withdrawn' ? 'Opted out' : 'Permission unknown'}</small>
                <label className="crm-form-field">First email template
                  <textarea className="crm-textarea" rows={4} value={seqSteps[0]?.body_text ?? ''}
                    placeholder="Checking in." disabled={enrollingSeq}
                    onChange={event => {
                      const body_text = event.currentTarget.value;
                      editSeqSteps(steps => steps.map((step, i) => i ? step : {...step, body_text}));
                    }}/>
                </label>
                {!seqSteps[0]?.body_text.trim() && <p>The empty first email will say “Checking in.”</p>}
                {seqSteps[0]?.body_text.includes('{{') && <p style={{whiteSpace:'pre-wrap', overflowWrap:'anywhere'}}>Personalized preview · {enrollmentText(seqSteps[0].body_text)}</p>}
                <small className="crm-help">{deliveryRules}</small>
              </> : <>
              <p className="crm-muted crm-enrollment-note">It stops by itself when they answer or opt out, or when the deal closes.</p>
              <div className="crm-form-field">
                <label htmlFor="inbox-seq-contact" className="crm-form-label">Contact</label>
                <CrmSelect
                  id="inbox-seq-contact"
                  ariaLabel="Contact"
                  value={seqPersonId}
                  options={personOptions}
                  placeholder={people.length === 0 ? 'No contacts available' : 'Choose a contact'}
                  disabled={people.length === 0}
                  onChange={setSeqPersonId}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="inbox-seq-template" className="crm-form-label">Sequence</label>
                <CrmSelect
                  id="inbox-seq-template"
                  ariaLabel="Sequence"
                  value={selectedSequence ? seqSlug : ''}
                  triggerLabel={selectedSequence?.name}
                  options={savedSequenceOptions}
                  placeholder="Custom sequence"
                  disabled={savedSequenceTemplates.length === 0}
                  onChange={applySequenceTemplate}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="inbox-seq-deal" className="crm-form-label">Deal</label>
                <CrmSelect
                  id="inbox-seq-deal"
                  ariaLabel="Deal"
                  value={seqDealId}
                  options={dealOptions}
                  placeholder="No linked deal"
                  onChange={setSeqDealId}
                />
              </div>
              <div className="crm-form-field">
                <label htmlFor="inbox-seq-mailbox" className="crm-form-label">Send from</label>
                <CrmSelect
                  id="inbox-seq-mailbox"
                  ariaLabel="Send from"
                  value={seqMailboxId}
                  options={mailboxOptions}
                  placeholder={mailboxes.length === 0 ? 'No mailboxes connected' : 'Choose a mailbox'}
                  disabled={mailboxes.length === 0}
                  onChange={setSeqMailboxId}
                />
              </div>
              <section className="crm-runs crm-first-step" aria-label="First step">
                <Badge tone={sequenceContact?.consent_state === 'granted' ? 'ok' : sequenceContact?.consent_state === 'withdrawn' ? 'err' : 'idle'}>
                  {sequenceContact?.first_name || 'Contact'} {sequenceContact?.consent_state === 'granted' ? 'allows email' :
                  sequenceContact?.consent_state === 'withdrawn' ? 'opted out' : '· Permission unknown'}
                </Badge>
                <span className="crm-muted">First email {seqSteps[0]?.delay_hours ? 'after ' + seqSteps[0].delay_hours + ' hours' : 'on enrollment'}: {seqSteps[0]?.subject ? '“' + enrollmentText(seqSteps[0].subject) + '”' : 'Subject required'}</span>
                {seqSteps[0]?.requires_approval && <span>Waits for approval before sending.</span>}
              </section>
              <p className="crm-muted crm-enrollment-note">{deliveryRules} Steps marked for approval wait for review.</p>
              <Disclosure summary="Edit steps" openOnError open={showIdentifier}
                onToggle={event => setShowIdentifier(event.currentTarget.open)}>
              <div className="crm-form-field">
                <label htmlFor="inbox-seq-slug" className="crm-form-label">Sequence identifier</label>
                <input
                  id="inbox-seq-slug"
                  aria-label="Sequence identifier"
                  className="crm-input crm-mono"
                  required
                  onInvalid={() => { setShowIdentifier(true); setErrorMsg("Enter a sequence identifier."); }}
                  placeholder="e.g. post_demo_followup"
                  value={seqSlug}
                  onChange={(e) => setSequenceDraft({ template: null, slug: e.target.value, steps: seqSteps })}
                />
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
                              editSeqSteps((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, delay_hours: Number(e.target.value) || 0 } : s)),
                              )
                            }
                          />
                        </label>
                        <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
                          <Checkbox
                            checked={step.requires_approval}
                            onCheckedChange={(checked) =>
                              editSeqSteps((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, requires_approval: checked === true } : s)),
                              )
                            }
                          />
                          Requires approval
                        </label>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          disabled={seqSteps.length <= 1}
                          onClick={() => editSeqSteps((prev) => prev.filter((_, i) => i !== idx))}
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
                          editSeqSteps((prev) =>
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
                          editSeqSteps((prev) =>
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
                    editSeqSteps((prev) => [
                      ...prev,
                      { delay_hours: 96, subject: 'Quick follow-up', body_text: 'Let me know if you want to review options.', requires_approval: false },
                    ])
                  }
                >
                   Add step
                </button>
              </div>
              </Disclosure>
              </>}
          </RecordPanel>}
        </div>
      )}
    </div>
  );
}

const TOOL_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 };
const TOOL_CONTROL: CSSProperties = { minHeight: '1.875rem', paddingBlock: '0.1875rem', fontSize: '0.75rem', maxWidth: '100%' };
const WRAP_PILL: CSSProperties = { maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' };

export const MAILBOX_RECONNECT_HREF = '/governance?section=mailboxes';

export interface MailboxSendApiResponse {
  ok?: boolean;
  provider?: string | null;
  transport_provider?: string | null;
  sender_email?: string | null;
  mailbox_id?: string | null;
  thread_id?: string | null;
  providerMessageId?: string | null;
  external_message_id?: string | null;
  activity?: unknown;
  delivery_status?: 'simulated' | 'queued' | 'provider_accepted' | 'delivered' | 'failed' | 'unknown';
  simulated?: boolean;
  error?: {
    code?: string;
    message?: string;
    details?: { reconnect_required?: boolean };
  };
}

export function isSimulatedEmailResponse(body?: {
  simulated?: boolean;
  delivery_status?: string | null;
  provider?: string | null;
  transport_provider?: string | null;
} | null): boolean {
  if (!body) return false;
  const provider = (body.provider ?? '').trim().toLowerCase();
  const transport = (body.transport_provider ?? '').trim().toLowerCase();
  return (
    body.simulated === true ||
    body.delivery_status === 'simulated' ||
    provider === 'sandbox' ||
    provider === 'shadow_sink' ||
    provider === 'shadow' ||
    transport === 'sandbox' ||
    transport === 'shadow_sink' ||
    transport === 'shadow'
  );
}

export function resolveReplyMailboxId(
  mailboxes: readonly { id: string; provider: string }[],
  threadMailboxId?: string | null,
  draftMailboxId?: string,
): string {
  const isSelectable = (id: string | null | undefined): id is string =>
    Boolean(id && mailboxes.some((m) => m.id === id && m.provider.toLowerCase() !== 'bcc'));
  if (draftMailboxId !== undefined) {
    return isSelectable(draftMailboxId) ? draftMailboxId : '';
  }
  return isSelectable(threadMailboxId) ? threadMailboxId : '';
}

export function isRfc5322MessageId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /^imap:/i.test(trimmed)) return false;
  const inner = trimmed.replace(/^<|>$/g, '');
  return /^[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+$/.test(inner);
}

export function applySentMessageToThread<
  T extends Pick<
    InboxThread,
    | 'latest_direction'
    | 'latest_subject'
    | 'latest_occurred_at'
    | 'message_count'
    | 'messages'
    | 'provider_thread_id'
    | 'thread_id'
    | 'in_reply_to_message_id'
  >,
>(
  thread: T,
  message: InboxMessage,
  opts?: { preserveThread?: boolean },
): T {
  const preserveThread = opts?.preserveThread !== false;
  if (!preserveThread) {
    return {
      ...thread,
      latest_direction: 'outbound',
      latest_occurred_at: message.occurred_at,
      message_count: thread.message_count + 1,
      messages: [...thread.messages, message],
      provider_thread_id: null,
      thread_id: null,
      in_reply_to_message_id: null,
    };
  }
  return {
    ...thread,
    latest_direction: 'outbound',
    latest_subject: message.summary,
    latest_occurred_at: message.occurred_at,
    message_count: thread.message_count + 1,
    messages: [...thread.messages, message],
  };
}

export function buildInboxReplyPayload(input: {
  toEmail: string;
  subject: string;
  text: string;
  mailboxId?: string | null;
  threadMailboxId?: string | null;
  threadId?: string | null;
  inReplyToMessageId?: string | null;
  preserveThread?: boolean;
}): EmailSubmission {
  const payload: EmailSubmission = {
    to_email: input.toEmail.trim(),
    subject: input.subject.trim(),
    text: input.text.trim(),
  };
  const mailboxId = input.mailboxId?.trim();
  const threadMailboxId = input.threadMailboxId?.trim();
  const threadId = input.threadId?.trim();
  const inReplyTo = input.inReplyToMessageId?.trim();
  const preserveThread = input.preserveThread !== false;
  const sameMailbox =
    input.threadMailboxId === undefined
      ? Boolean(mailboxId)
      : Boolean(mailboxId && threadMailboxId && mailboxId === threadMailboxId);
  if (mailboxId) payload.mailbox_id = mailboxId;
  if (preserveThread && sameMailbox && threadId) payload.thread_id = threadId;
  if (preserveThread && sameMailbox && inReplyTo && isRfc5322MessageId(inReplyTo)) {
    payload.in_reply_to_message_id = inReplyTo;
  }
  return payload;
}

export type InboxReplyUiOutcome =
  | { kind: 'sent'; notice: string; simulated: false }
  | { kind: 'simulated'; notice: string; simulated: true }
  | { kind: 'error'; message: string; reconnectRequired: boolean; reconnectHref?: string }
  | { kind: 'unconfirmed' };

export function classifyInboxReplyResponse(
  status: number,
  ok: boolean,
  body: MailboxSendApiResponse | null,
  recipient: string,
  response?: Response,
): InboxReplyUiOutcome {
  const errorCode = body?.error?.code;
  const reconnectFlag = body?.error?.details?.reconnect_required === true;
  if (!ok || !body?.ok) {
    if (
      errorCode === 'MAILBOX_CREDENTIALS_UNAVAILABLE' ||
      errorCode === 'MAILBOX_INSUFFICIENT_SCOPE' ||
      reconnectFlag
    ) {
      return {
        kind: 'error',
        message:
          body?.error?.message?.trim() ||
          (errorCode === 'MAILBOX_INSUFFICIENT_SCOPE'
            ? 'Mailbox connection lacks required send permissions. Reconnect and re-consent this mailbox before sending.'
            : 'Mailbox credentials are unavailable or disconnected. Reconnect this mailbox before sending.'),
        reconnectRequired: true,
        reconnectHref: MAILBOX_RECONNECT_HREF,
      };
    }
    if (errorCode === 'EMAIL_DELIVERY_UNCERTAIN' || errorCode === 'MAILBOX_SEND_DELIVERY_UNCERTAIN') {
      return { kind: 'unconfirmed' };
    }
    const failure = response
      ? emailFailure(response, {
          ok: body?.ok,
          providerMessageId: body?.providerMessageId ?? undefined,
          activity: body?.activity,
          error: body?.error,
        })
      : [400, 401, 403, 404, 422].includes(status) && body?.error?.message
        ? body.error.message
        : unconfirmedEmail;
    if (failure === unconfirmedEmail) return { kind: 'unconfirmed' };
    return { kind: 'error', message: failure ?? unconfirmedEmail, reconnectRequired: false };
  }

  const identified =
    (typeof body.providerMessageId === 'string' && body.providerMessageId.trim().length > 0) ||
    (typeof body.external_message_id === 'string' && body.external_message_id.trim().length > 0);
  const logged = Boolean(body.activity && typeof body.activity === 'object' && 'id' in body.activity && (body.activity as { id?: unknown }).id);
  if (!identified && !logged) {
    return { kind: 'unconfirmed' };
  }

  if (body.delivery_status === 'failed') {
    return {
      kind: 'error',
      message: body.error?.message?.trim() || 'Email delivery failed.',
      reconnectRequired: reconnectFlag,
      ...(reconnectFlag ? { reconnectHref: MAILBOX_RECONNECT_HREF } : {}),
    };
  }

  if (isSimulatedEmailResponse(body)) {
    return {
      kind: 'simulated',
      simulated: true,
      notice: 'Simulated only - no external email was sent.',
    };
  }

  return {
    kind: 'sent',
    simulated: false,
    notice: `Sent reply to ${recipient}.`,
  };
}

export type MailboxSendUiOutcome =
  | { kind: 'sent'; notice: string; simulated: false }
  | { kind: 'simulated'; notice: string; simulated: true }
  | { kind: 'error'; message: string; reconnectRequired: boolean; reconnectHref?: string };

export function classifyMailboxSendResponse(
  status: number,
  ok: boolean,
  body: MailboxSendApiResponse | null,
  recipient: string,
): MailboxSendUiOutcome {
  const errorCode = body?.error?.code;
  const errorMessageText = body?.error?.message?.trim();
  const reconnectFlag = body?.error?.details?.reconnect_required === true;
  if (!ok || !body?.ok) {
    const reconnectRequired =
      errorCode === 'MAILBOX_CREDENTIALS_UNAVAILABLE' ||
      errorCode === 'MAILBOX_INSUFFICIENT_SCOPE' ||
      (status === 503 && errorCode !== 'UPSTREAM_UNAVAILABLE') ||
      reconnectFlag;
    return {
      kind: 'error',
      message:
        errorMessageText ||
        (reconnectRequired
          ? 'Mailbox credentials are unavailable or disconnected. Reconnect this mailbox before sending.'
          : `Could not send email (${status}).`),
      reconnectRequired,
      ...(reconnectRequired ? { reconnectHref: MAILBOX_RECONNECT_HREF } : {}),
    };
  }

  if (body.delivery_status === 'failed') {
    return {
      kind: 'error',
      message: errorMessageText || 'Email delivery failed.',
      reconnectRequired: reconnectFlag,
      ...(reconnectFlag ? { reconnectHref: MAILBOX_RECONNECT_HREF } : {}),
    };
  }

  if (isSimulatedEmailResponse(body)) {
    return {
      kind: 'simulated',
      simulated: true,
      notice: `Simulated delivery to ${recipient} (not sent to an external inbox).`,
    };
  }

  return {
    kind: 'sent',
    simulated: false,
    notice: `Email sent to ${recipient}.`,
  };
}

export async function submitMailboxOrContactEmail(input: {
  mailboxId: string;
  contactId: string;
  toEmail: string;
  subject: string;
  body: string;
  idempotencyKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<MailboxSendUiOutcome> {
  const recipient = input.toEmail.trim();
  const cleanSubject = input.subject.trim();
  const cleanBody = input.body.trim();
  const idempotencyKey =
    input.idempotencyKey ?? `inbox_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const doFetch = input.fetchImpl ?? fetch;

  try {
    const res = input.mailboxId
      ? await doFetch(`/api/crm/mailboxes/${encodeURIComponent(input.mailboxId)}/send`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({
            to_email: recipient,
            subject: cleanSubject,
            text: cleanBody,
            idempotency_key: idempotencyKey,
          }),
        })
      : await doFetch(`/api/crm/objects/person/records/${encodeURIComponent(input.contactId)}/compose-email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({
            to_email: recipient,
            subject: cleanSubject,
            text: cleanBody,
          }),
        });
    const json = (await res.json().catch(() => null)) as MailboxSendApiResponse | null;
    return classifyMailboxSendResponse(res.status, res.ok, json, recipient);
  } catch {
    return {
      kind: 'error',
      message: 'Could not confirm email delivery. Check Threads before sending again.',
      reconnectRequired: false,
    };
  }
}

export function MailboxSendErrorBanner({
  message,
  reconnectRequired,
}: {
  message: string;
  reconnectRequired: boolean;
}) {
  return (
    <div
      className="crm-gate-callout"
      role="alert"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.5rem',
      }}
    >
      <span>{message}</span>
      {reconnectRequired && (
        <Link className="crm-btn" href={MAILBOX_RECONNECT_HREF}>
          Reconnect mailbox
        </Link>
      )}
    </div>
  );
}

function NewEmailPanel({
  people,
  mailboxes,
  templates,
  workspaceSender,
  onClose,
  onSent,
}: {
  people: readonly InboxPerson[];
  mailboxes: readonly { id: string; email_address: string; provider: string; status?: string }[];
  templates: readonly EmailTemplateRow[];
  workspaceSender: string;
  onClose: () => void;
  onSent: (summary: string, meta?: { simulated: boolean }) => void;
}) {
  const fieldId = useId();
  const [contactId, setContactId] = useState('');
  const [toEmail, setToEmail] = useState('');
  const [mailboxId, setMailboxId] = useState(() => mailboxes[0]?.id ?? '');
  const [templateSlug, setTemplateSlug] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ message: string; reconnectRequired: boolean } | null>(null);
  const newEmailIdemRef = useRef<DraftIdempotencyState>(createDraftIdempotencyState('inbox_new'));

  useEffect(() => {
    if (!mailboxId && mailboxes[0]?.id) {
      setMailboxId(mailboxes[0].id);
    }
  }, [mailboxId, mailboxes]);

  const selectedPerson = useMemo(
    () => people.find((p) => p.id === contactId) ?? null,
    [contactId, people],
  );

  const contactOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'Enter email manually' },
      ...people
        .filter((p) => Boolean(p.primary_email_norm))
        .map((p) => {
          const fullName = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
          const label = fullName || p.primary_email_norm || p.id;
          return {
            value: p.id,
            label: p.company_name ? `${label}, ${p.company_name}` : label,
            hint: p.primary_email_norm ?? undefined,
          };
        }),
    ],
    [people],
  );

  const mailboxOptions = useMemo<CrmSelectOption[]>(
    () =>
      mailboxes.map((m) => ({
        value: m.id,
        label: `${m.email_address} (${formatHumanLabel(m.provider)})`,
      })),
    [mailboxes],
  );

  const templateOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'No template' },
      ...templates.map((t) => ({
        value: t.slug,
        label: t.name,
        hint: formatHumanLabel(t.category),
      })),
    ],
    [templates],
  );

  const applyTemplate = (slug: string, personOverride?: InboxPerson | null) => {
    setTemplateSlug(slug);
    const tpl = templates.find((t) => t.slug === slug);
    if (!tpl) return;
    const person = personOverride !== undefined ? personOverride : selectedPerson;
    const vars: Record<string, string> = {};
    if (person?.first_name) vars.first_name = person.first_name;
    if (person?.last_name) vars.last_name = person.last_name;
    if (person?.company_name) vars['company.name'] = person.company_name;
    setSubject(renderTemplateVariables(tpl.subject_template, vars));
    setBody(renderTemplateVariables(tpl.body_template, vars));
  };

  const handleSelectContact = (nextId: string) => {
    setContactId(nextId);
    const person = people.find((p) => p.id === nextId) ?? null;
    if (person?.primary_email_norm) {
      setToEmail(person.primary_email_norm);
    }
    if (templateSlug) {
      applyTemplate(templateSlug, person);
    }
  };

  const unresolvedFields = useMemo(
    () => Array.from(new Set([...extractTemplateVariables(subject), ...extractTemplateVariables(body)])),
    [subject, body],
  );

  const hasSendChannel = Boolean(mailboxId) || Boolean(workspaceSender && contactId);
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail.trim());
  const canSubmit =
    !sending &&
    hasSendChannel &&
    emailValid &&
    subject.trim().length > 0 &&
    body.trim().length > 0 &&
    unresolvedFields.length === 0;
  const dirty = Boolean(contactId || toEmail || subject || body);

  const handleSend = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const resolved = resolveDraftIdempotencyKey(
      newEmailIdemRef.current,
      {
        mailboxId,
        contactId,
        toEmail: toEmail.trim(),
        subject: subject.trim(),
        body: body.trim(),
      },
      'inbox_new',
    );
    newEmailIdemRef.current = resolved.nextState;
    setSending(true);
    setError(null);
    try {
      const outcome = await submitMailboxOrContactEmail({
        mailboxId,
        contactId,
        toEmail,
        subject,
        body,
        idempotencyKey: resolved.key,
      });
      if (outcome.kind === 'error') {
        setError({ message: outcome.message, reconnectRequired: outcome.reconnectRequired });
        return;
      }
      newEmailIdemRef.current = rotateDraftIdempotencyState('inbox_new');
      onSent(outcome.notice, { simulated: outcome.simulated });
    } finally {
      setSending(false);
    }
  };

  return (
    <RecordPanel
      title="Compose email"
      submit={sending ? 'Sending…' : 'Send email'}
      busy={sending}
      changed={dirty}
      blocked={!canSubmit}
      onClose={onClose}
      onSubmit={handleSend}
    >
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        {error && (
          <MailboxSendErrorBanner
            message={error.message}
            reconnectRequired={error.reconnectRequired}
          />
        )}
        <div className="crm-form-field">
          <label htmlFor={`${fieldId}-contact`} className="crm-form-label">Contact (optional)</label>
          <CrmSelect
            id={`${fieldId}-contact`}
            ariaLabel="Recipient contact"
            value={contactId}
            options={contactOptions}
            searchable
            searchPlaceholder="Search contacts..."
            onChange={handleSelectContact}
            style={{ width: '100%' }}
          />
        </div>
        <div className="crm-form-field">
          <label htmlFor={`${fieldId}-to`} className="crm-form-label">To email</label>
          <input
            id={`${fieldId}-to`}
            type="email"
            required
            className="crm-input crm-mono"
            placeholder="founder@company.com"
            value={toEmail}
            onChange={(e) => setToEmail(e.target.value)}
          />
        </div>
        {mailboxes.length > 0 ? (
          <div className="crm-form-field">
            <label htmlFor={`${fieldId}-from`} className="crm-form-label">From mailbox</label>
            <CrmSelect
              id={`${fieldId}-from`}
              ariaLabel="From mailbox"
              value={mailboxId}
              options={mailboxOptions}
              onChange={setMailboxId}
              style={{ width: '100%' }}
            />
          </div>
        ) : workspaceSender ? (
          <p className="crm-dim">
            Sending via {workspaceSender}. Pick a saved contact above, or connect a personal mailbox in Mail and services to email any address.
          </p>
        ) : (
          <p role="status">Connect a sending mailbox in Mail and services to send email.</p>
        )}
        {templates.length > 0 && (
          <div className="crm-form-field">
            <label htmlFor={`${fieldId}-template`} className="crm-form-label">Email template</label>
            <CrmSelect
              id={`${fieldId}-template`}
              ariaLabel="Email template"
              value={templateSlug}
              options={templateOptions}
              searchable
              onChange={(slug) => applyTemplate(slug)}
              style={{ width: '100%' }}
            />
          </div>
        )}
        <div className="crm-form-field">
          <label htmlFor={`${fieldId}-subject`} className="crm-form-label">Subject</label>
          <input
            id={`${fieldId}-subject`}
            required
            className="crm-input"
            placeholder="Quick follow-up"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
          />
        </div>
        <div className="crm-form-field">
          <label htmlFor={`${fieldId}-body`} className="crm-form-label">Message</label>
          <textarea
            id={`${fieldId}-body`}
            required
            rows={7}
            className="crm-textarea"
            placeholder="Write your email..."
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (!isPrimarySubmitKeydown(e)) return;
              e.preventDefault();
              if (sending || !canSubmit) return;
              e.currentTarget.form?.requestSubmit();
            }}
          />
        </div>
        {unresolvedFields.length > 0 && (
          <p role="status" className="crm-dim">
            Fill in template variables before sending: {unresolvedFields.map((v) => `{{${v}}}`).join(', ')}
          </p>
        )}
        <p className="crm-dim">Withdrawn email consent blocks delivery automatically.</p>
      </div>
    </RecordPanel>
  );
}

function TriageBadges({ thread }: { thread: InboxThread }) {
  const state = thread.triage_state ?? DEFAULT_TRIAGE;
  const status = triageStatus(state);
  const label = status !== 'open' ? status : state.priority;
  return label === 'normal' ? null : <span className="crm-state">{formatHumanLabel(label)}</span>;
}

function TriageToolbar({
  owners, state,
  currentActorId,
  busy,
  onChange,
}: {
  owners:string[];
  state: TriageState;
  currentActorId: string;
  busy: boolean;
  onChange: (patch: TriagePatch, done: string) => void;
}) {
  const [other,setOther] = useState(false);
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
      style={{ display:"grid", gridTemplateColumns:"minmax(0,1fr)", gap: '0.375rem' }}
    >
      <span className="crm-form-label">Owner</span>
      <CrmSelect ariaLabel="Owner" value={other ? 'other' : saved} disabled={busy} placeholder="Unassigned"
        options={[...new Set([...owners,currentActorId])].map(value=>({value,label:recordOwnerLabel(value,undefined)})).concat({value:'other',label:'Another owner…'})}
        onChange={value=>{setOther(value==='other');if(value!=='other')assign(value)}} />
      {other && <form onSubmit={handleAssign} className="crm-runs">
        <input aria-label="Assignee" className="crm-input" style={TOOL_CONTROL} placeholder="Owner ID" value={assignee}
          onChange={event=>setAssignee(event.target.value)} />
        <Button type="submit" variant="secondary" disabled={busy || !next || next===saved}>Assign</Button>
      </form>}

      <span className="crm-form-label">Priority</span>
      <CrmSelect
        ariaLabel="Priority"
        disabled={busy}
        value={state.priority}
        options={TRIAGE_PRIORITY_OPTIONS}
        onChange={(val) => onChange({ priority: val as TriagePriority }, `priority set to ${val}.`)}
      />

      <span className="crm-form-label">Snooze until</span>
      <CrmSelect
        ariaLabel="Snooze"
        disabled={busy}
        value=""
        placeholder={status === 'snoozed' ? formatWakeTime(state.snoozed_until) : 'Snooze...'}
        options={snoozeOptions}
        onChange={handleSnooze}
      />
      <small className="crm-help">Two hours, tomorrow at 9:00, or next Monday at 9:00.</small>
      <Button variant="secondary" disabled={busy || saved===currentActorId} onClick={()=>assign(currentActorId)}>Assign to me</Button>
      <Button variant="secondary" disabled={busy || !saved} onClick={()=>onChange({assignee_actor_id:null},'unassigned.')}>Unassign</Button>

      {status === 'closed' ? (
        <Button variant="secondary" disabled={busy} onClick={() => onChange({ status: 'open', snoozed_until: null }, 'reopened.')}>
           Reopen
        </Button>
      ) : (
        <Button variant="secondary" disabled={busy} onClick={() => onChange({ status: 'closed', snoozed_until: null }, 'closed.')}>
           Close thread
        </Button>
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
    <Card style={{ overflowWrap: 'anywhere' }}>
      <CardHeader>
        <CardTitle>Team notes{count > 0 ? ` (${count})` : ''}</CardTitle>
        <CardDescription>The buyer never sees these</CardDescription>
      </CardHeader>
      <div className="crm-team-notes">
        {ordered.length > 0 && (
          <ul style={{ display: 'grid', gap: '0.5rem', maxHeight: '14rem', margin: 0, padding: 0, overflowY: 'auto', listStyle: 'none' }}>
            {ordered.map((note) => (
              <li key={note.id}>
                <NoteBody text={note.body_text} />
                <div className="crm-help">{note.author_name || note.author_actor_id}, {formatRelativeTime(note.created_at)}</div>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={handleSubmit} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.375rem' }}>
          <textarea
            aria-label="Internal note"
            className="crm-textarea"
            rows={1} style={{ minHeight: '2.25rem' }}
            placeholder="Add a note" title="Use @name to mention someone."
            value={draft}
            readOnly={saving}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (!isPrimarySubmitKeydown(e)) return;
              e.preventDefault();
              if (saving || !draft.trim()) return;
              e.currentTarget.form?.requestSubmit();
            }}
          />
          {error && <div className="crm-gate-callout" role="alert">{error}</div>}
          <div style={{ ...TOOL_ROW, justifyContent: 'space-between' }}>
            <span className="crm-dim">{mentions.length > 0 && `Mentions ${mentions.map((m) => `@${m}`).join(', ')}`}</span>
            <button type="submit" className="crm-btn crm-btn-sm" style={{width:'100%'}} disabled={saving || !draft.trim()}>
               {saving ? 'Posting…' : 'Post to team'}
            </button>
          </div>
        </form>
      </div>
    </Card>
  );
}

function CopilotDraftBar({
  tone,
  onToneChange,
  drafting,
  disabled,
  draft,
}: {
  tone: CopilotTone;
  onToneChange: (tone: CopilotTone) => void;
  drafting: boolean;
  disabled: boolean;
  draft?: CopilotDraft;
}) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem' }}>
      <div style={TOOL_ROW}>
        <CrmSelect
          ariaLabel="Assistant tone" prefix="Tone" triggerLabel={COPILOT_TONES.find(option => option.value === tone)?.label}
          size="sm"
          value={tone}
          options={COPILOT_TONES.map(option=>({...option,label:'Tone · '+option.label}))} disabled={disabled}
          onChange={(val) => onToneChange(val as CopilotTone)}
        />
        {drafting && <span role="status">Drafting…</span>}
      </div>
      {draft && (
        <div
          className="crm-runs"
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
