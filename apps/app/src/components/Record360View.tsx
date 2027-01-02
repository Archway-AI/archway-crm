'use client';

import { Initials } from './Initials';
import { Notice } from './Notice';
import { Disclosure } from '@archwayai/ui/ui';
import { BuyerLinkAccess } from './BuyerLinkAccess';

import { EmailRetry } from './EmailRetry';

import { CreateRecordDialog } from './CreateRecordDialog';
import { RecordPanel } from './RecordPanel';
import { NewRecord, RememberRecord } from './TitleTools';
import { Changes, RecordHistory } from './RecordEvents';
import { emailFailure, unconfirmedEmail } from '@/lib/delivery';
import {
  buildComposeEmailHeaders,
  createDraftIdempotencyState,
  resolveDraftIdempotencyKey,
  rotateDraftIdempotencyState,
  type DraftIdempotencyState,
} from '@/lib/composer-idempotency';
import { PageActions } from '@archwayai/ui/frame';
import { Badge, Button, Checkbox, DataTable, SidePanel, Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui';

import { savedTask, saveReply } from '@/lib/save-reply';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useContext,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Dialog, DialogTitle, DialogContent, DialogDescription, DialogFooter } from '@archwayai/ui/ui';
import { Brain, Upload, ChevronDown, ChevronUp, Plus, Users, X } from 'lucide-react';
import { extractTemplateVariables, renderTemplateVariables } from '@archwayai/crm-contracts';
import { getEditableCustomFields, type ObjectFieldMeta } from '@/lib/record-custom-fields';
import {
  isFavoriteRecord,
  toggleFavoriteRecord,
} from '@/lib/favorites';
import {
  percentFromBps, formatCurrencyCents,
  formatHumanLabel,
  formatRelativeTime,
  formatShortDate,
  formatWorkDate,
  pipelineSum,
  recordOwnerLabel,
  recordDisplayTitle,
} from '@/lib/format';
import { computeDealHealthScore } from '@/lib/deal-health';
import { useDraftTabGuard } from '@/lib/draft-navigation';
import { isPrimarySubmitKeydown } from '@/lib/power-user';
import { CpqQuoteBuilder } from './CpqQuoteBuilder';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { PricingCounterOfferDrawer, StaleDealRescueButton } from './DealDeskAutopilotControls';
import { DealRoomSellerPanel } from './DealRoomSellerPanel';
import { EstateSignalsCard, type EstateSignalsPayload } from './EstateSignalsCard';
import { AccountSignalBriefCard } from './AccountSignalBriefCard';
import { EditRecordDialog } from './EditRecordDialog';
import { LinkRecordDialog } from './LinkRecordDialog';
import { MeetingPrepPanel } from './MeetingPrepPanel';
import { RelationshipHealthCard, type RelationshipScoreData } from './RelationshipHealthCard';
import { RecordLayoutEditorDrawer, getDefaultRecordLayout, type RecordLayoutConfig } from './RecordLayoutEditorDrawer';
import { DealTransferPipelineDialog } from './DealTransferPipelineDialog';
import { DealOutcomeButton, DealOutcomeDialog, resolveClosedDealOutcome } from './DealOutcomeDialog';
import { SubscriptionsAndNdrPanel } from './SubscriptionsAndNdrPanel';
import {
  MultiValueChipEditor,
  parseEmailsFromRecord,
  parsePhonesFromRecord,
  parseTagsFromRecord,
  type PhoneChipItem,
} from './MultiValueChipEditor';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';

interface RecordContextData {
  source: 'live' | 'preview';
  object: Record<string, unknown>;
  record: Record<string, unknown>;
  redirectedFrom: string | null;
  links: Array<Record<string, unknown>>;
  related: {
    company: Record<string, unknown> | null;
    people: Array<Record<string, unknown>>;
    deals: Array<Record<string, unknown>>;
    quotes: Array<Record<string, unknown>>;
  };
  activities: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  documents?: Array<Record<string, unknown>>;
  meetingPreps?: Array<Record<string, unknown>>;
  relationship?: RelationshipScoreData | null;
  record_layout?: RecordLayoutConfig | null;
  relationshipBreakdown: { score: number; band: string } | null;
}

const INSPECTOR_STORAGE_KEY = 'archway-crm-inspector-width';
const INSPECTOR_DEFAULT_WIDTH = 360;
const INSPECTOR_MIN_WIDTH = 280;
const INSPECTOR_MAX_WIDTH = 520;

const ACTIVITY_KIND_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'call', label: 'Call' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'note', label: 'Note' },
];

const DOC_KIND_LABELS: Record<string, string> = { w9: 'W-9', msa: 'MSA', soc2: 'SOC 2', proposal_pdf: 'Proposal PDF', order_form: 'Order form', other: 'Other' };

const DOC_KIND_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'msa', label: 'MSA / Agreement' },
  { value: 'w9', label: 'W-9 Tax Form' },
  { value: 'soc2', label: 'SOC 2 Report' },
  { value: 'order_form', label: 'Order Form' },
  { value: 'proposal_pdf', label: 'Proposal PDF' },
  { value: 'other', label: 'Other' },
];

const MEMORY_CATEGORY_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'objection', label: 'Objection' },
  { value: 'concession', label: 'Concession' },
  { value: 'competitor', label: 'Competitor' },
  { value: 'commitment', label: 'Commitment' },
  { value: 'stakeholder_preference', label: 'Preference' },
];

function quoteStateLabel(status: string) {
  return status === 'pending_approval' ? 'Waiting for approval' : formatHumanLabel(status);
}

function clampInspectorWidth(width: number): number {
  return Math.min(INSPECTOR_MAX_WIDTH, Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)));
}

function formatCustomFieldValue(field: Record<string, unknown>, val: unknown): string {
  if (val === undefined || val === null || val === '') return '-';
  const fType = String(field.field_type ?? '');
  if (fType === 'money' && typeof val === 'number') {
    return formatCurrencyCents(val);
  }
  if (fType === 'date') {
    return formatShortDate(String(val));
  }
  if (fType === 'select') {
    return formatHumanLabel(String(val));
  }
  return String(val);
}

interface DetailPropRow {
  key: string;
  label: string;
  value: ReactNode;
  valueClass?: string;
  valueStyle?: CSSProperties;
  titleAttr?: string;
}

interface PinnedFact {
  label: string;
  value?: string;
  node?: ReactNode;
  valueClass?: string;
  titleAttr?: string;
}

function FileDownload({id, title}: {id: string; title: string}) {
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const download = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const response = await fetch('/api/crm/documents/' + encodeURIComponent(id) + '/download');
      if (!response.ok || response.headers.get('content-type')?.includes('application/json')) throw Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.download = title;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  return <div>
    <Button variant="secondary" size="sm" disabled={loading} onClick={download}>{loading ? 'Downloading…' : 'Download'}</Button>
    {failed && <p role="alert">Could not download this file.</p>}
  </div>;
}

type MemoryRead = 'loading' | 'failed' | 'ready';

export function MemoryStatus({status, retry}: {status:MemoryRead; retry:() => void}) {
  if (status === 'failed') return <p role="alert">Unavailable <Button variant="secondary" size="sm" onClick={retry}>Try again</Button></p>;
  return <p>{status === 'loading' ? 'Loading…' : 'No notes saved.'}</p>;
}

const ELIGIBLE_BUYER_ROOM_QUOTE_STATUSES = new Set(['draft', 'pending_approval', 'sent']);

export type BuyerRoomSharePlan =
  | { action: 'share_quote'; body: { deal_id: string; quote_id: string; headline: string } }
  | { action: 'share_company'; body: { company_id: string; headline: string } }
  | { action: 'create_draft_quote'; notice: string }
  | { action: 'blocked_closed'; notice: string };

export function planBuyerRoomShareAction(input: {
  slug: string;
  recordId: string;
  title: string;
  recordStatus?: unknown;
  quotes?: ReadonlyArray<Record<string, unknown>>;
}): BuyerRoomSharePlan {
  const headline = `Prepared exclusively for ${input.title}`;
  if (input.slug === 'deal') {
    const status = String(input.recordStatus ?? 'open').toLowerCase();
    if (status === 'won' || status === 'lost') {
      return {
        action: 'blocked_closed',
        notice: 'This deal is already closed. Start an explicit revision workflow before sharing a buyer room.',
      };
    }
    const eligibleQuote = (input.quotes ?? []).find(
      (q) => q?.id && ELIGIBLE_BUYER_ROOM_QUOTE_STATUSES.has(String(q.status ?? 'draft').toLowerCase()),
    );
    if (!eligibleQuote?.id) {
      return {
        action: 'create_draft_quote',
        notice: 'Create a draft quote first before sharing a buyer room.',
      };
    }
    return {
      action: 'share_quote',
      body: {
        deal_id: input.recordId,
        quote_id: String(eligibleQuote.id),
        headline,
      },
    };
  }
  return {
    action: 'share_company',
    body: {
      company_id: input.recordId,
      headline,
    },
  };
}

export function Record360View({
  slug,
  initialContext,
  initialEstateSignals = null,
  companyReviewQuote,
  portalsBaseUrl = 'http://127.0.0.1:4321',
}: {
  slug: string;
  initialContext: RecordContextData;
  initialEstateSignals?: EstateSignalsPayload | null;
  companyReviewQuote?: Record<string, unknown>;
  portalsBaseUrl?: string;
}) {
  const router = useRouter();
  const formId = useId();
  const [record, setRecord] = useState(initialContext.record);
  const [related, setRelated] = useState(initialContext.related);
  const [links, setLinks] = useState(initialContext.links);
  const [newDeal, setNewDeal] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [recordLayout, setRecordLayout] = useState<RecordLayoutConfig>(
    () => initialContext.record_layout ?? getDefaultRecordLayout(slug),
  );
  const isSectionVisible = (sectionId: string) => {
    const found = recordLayout.sections.find((s) => s.id === sectionId);
    return found ? found.visible : true;
  };
  const [linkOpen, setLinkOpen] = useState(false);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const closedDealOutcome = slug === 'deal' ? resolveClosedDealOutcome(record) : null;
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [crudNotice, setCrudNotice] = useState<string | null>(null);
  const searchParams = useSearchParams();
  const requestedTab = searchParams?.get('tab');
  const requestedQuote = requestedTab === 'quotes' ? searchParams?.get('quote') : null;
  const [healthOpen, setHealthOpen] = useState(false);
  const [signalRefresh, setSignalRefresh] = useState(0);
  const [signalFooter, setSignalFooter] = useState<HTMLDivElement | null>(null);
  const [signalsOpen, setSignalsOpen] = useState(false);
  const [tab, setTab] = useState<'timeline' | 'quotes' | 'deal_room' | 'documents' | 'tasks' | 'history' | 'signals' | 'details' | 'deals' | 'people' | 'subscriptions' | 'orders' | 'tickets'>(slug === 'deal' && requestedTab === 'quotes' ? 'quotes' : 'timeline');
  const [activities, setActivities] = useState(initialContext.activities);
  const [quotes, setQuotes] = useState(initialContext.related.quotes);
  const visibleQuotes = requestedQuote ? quotes.filter(quote => String(quote.id) === requestedQuote) : quotes;
  const [historyApp, setHistoryApp] = useState('');
  const [openedQuote, setOpenedQuote] = useState('');
  const [sharingQuote, setSharingQuote] = useState('');
  const activityApp = (item: Record<string,unknown>) => String(item.source_app || 'CRM');
  const historyApps = [...new Set(activities.map(activityApp))];
  const pendingQuote = visibleQuotes.find(quote => quote.status === 'pending_approval') ?? companyReviewQuote;
  const [tasks, setTasks] = useState(initialContext.tasks ?? []);
  const [documents, setDocuments] = useState<Array<Record<string, unknown>>>(initialContext.documents ?? []);
  const [memoryRead, setMemoryRead] = useState<MemoryRead>(initialContext.source === 'live' && !initialContext.memories ? 'loading' : 'ready');
  const [memoryAttempt, setMemoryAttempt] = useState(0);
  const memoryStatus = <MemoryStatus status={memoryRead} retry={() => setMemoryAttempt(value => value + 1)}/>;
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>(initialContext.memories ?? []);
  const [logOpen, setLogOpen] = useState(false);
  const [showComposer, setShowComposer] = useState(searchParams?.get('compose') === 'email' && slug === 'person');
  const [emailTo, setEmailTo] = useState(
    String(
      initialContext.record.primary_email_norm ??
        initialContext.related.people[0]?.primary_email_norm ??
        '',
    ),
  );
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBody, setEmailBody] = useState('');
  const [emailNotice, setEmailNotice] = useState<string | null>(null);
  const [emailTemplates, setEmailTemplates] = useState<Array<{slug:string; name:string; subject_template:string; body_template:string}>>([]);
  const [emailTemplate, setEmailTemplate] = useState('');
  const [emailTemplatesUnavailable, setEmailTemplatesUnavailable] = useState(false);
  const [retainedEmail, setRetainedEmail] = useState<{
    to_email: string;
    subject: string;
    text: string;
    idempotencyKey: string;
  } | null>(null);
  const emailDraftIdemRef = useRef<DraftIdempotencyState>(createDraftIdempotencyState('rec360'));
  const unresolvedEmailFields = extractTemplateVariables(`${emailSubject}\n${emailBody}`);
  const uploadPicker = useRef<HTMLInputElement>(null);
  const [fileOpen, setFileOpen] = useState(false);
  const [upload, setUpload] = useState<File | null>(null);
  const [factOpen, setFactOpen] = useState(false);
  const [docTitle, setDocTitle] = useState('');
  const [docKind, setDocKind] = useState<'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other'>('msa');
  const [docRef, setDocRef] = useState('');
  const [docSharePortal, setDocSharePortal] = useState(false);
  const [memCategory, setMemCategory] = useState<'objection' | 'concession' | 'competitor' | 'commitment' | 'stakeholder_preference'>('objection');
  const [memSummary, setMemSummary] = useState('');
  const [enrichNotice, setEnrichNotice] = useState<string | null>(null);
  const [noteKind, setNoteKind] = useState<'note' | 'call' | 'meeting'>('note');
  const [noteSummary, setNoteSummary] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const taskTitleInput = useRef<HTMLInputElement>(null);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [transcriptText, setTranscriptText] = useState('');
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [proposals, setProposals] = useState<Array<{ headline: string; rationale: string; risk: string }>>([]);
  const [buildingQuote, setBuildingQuote] = useState(false);
  const [linkKind, setLinkKind] = useState('room');
  const [chipSaving, setChipSaving] = useState(false);
  const [chipError, setChipError] = useState<string | null>(null);

  const persistChipPatch = async (patch: Record<string, unknown>) => {
    setChipSaving(true);
    setChipError(null);
    try {
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify(patch),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        record?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.record) {
        setChipError(json.error?.message ?? `Could not save update (HTTP ${res.status}).`);
        return;
      }
      setRecord((prev) => ({ ...prev, ...json.record }));
    } catch (err) {
      setChipError(err instanceof Error ? err.message : 'Network error saving update.');
    } finally {
      setChipSaving(false);
    }
  };
  const [sharedPortal, setSharedPortal] = useState<{
    label: string; url: string; copied: boolean; copyFailed?: boolean; quote: boolean; expires?: string; quoteId?: string;
  } | null>(null);
  const [mintingPortal, setMintingPortal] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState<number>(INSPECTOR_DEFAULT_WIDTH);
  const [resizingInspector, setResizingInspector] = useState(false);

  const [isPinned, setIsPinned] = useState(false);
  const inspectorWidthRef = useRef<number>(INSPECTOR_DEFAULT_WIDTH);
  inspectorWidthRef.current = inspectorWidth;
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const { object, history, relationshipBreakdown } = initialContext;
  const title = recordDisplayTitle(slug, record);
  const recordId = String(record.id);
  const remember = useContext(RememberRecord);
  const owner = recordOwnerLabel(record.owner_id, record.owner_name);
  const recentDetail = [record.lifecycle_stage ? formatHumanLabel(String(record.lifecycle_stage)) : undefined, record.company_name, owner === 'Assigned owner' || owner === 'Unassigned' ? record.domain_norm : owner]
    .filter(value => typeof value === 'string' && value.trim()).join(', ');
  useEffect(() => { remember?.(slug, recordId, title, recentDetail); }, [remember, slug, recordId, title, recentDetail]);
  const isCustom = String(object.kind ?? '') === 'custom';
  const customValues = (record.values_json as Record<string, unknown> | undefined) ?? {};
  const customFields = (object.fields as Array<Record<string, unknown>> | undefined) ?? [];

  useEffect(() => {
    setIsPinned(isFavoriteRecord(slug, recordId));
  }, [slug, recordId]);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(INSPECTOR_STORAGE_KEY);
      if (stored !== null) {
        const parsed = Number(stored);
        if (Number.isFinite(parsed)) {
          setInspectorWidth(clampInspectorWidth(parsed));
        }
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts
    }
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const persistInspectorWidth = (width: number) => {
    try {
      window.localStorage.setItem(INSPECTOR_STORAGE_KEY, String(width));
    } catch {
      // Ignore storage errors in restricted browsing contexts
    }
  };

  const handleResizerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const startWidth = inspectorWidthRef.current;
    let latestWidth = startWidth;
    setResizingInspector(true);

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const handleMove = (moveEvent: PointerEvent) => {
      latestWidth = clampInspectorWidth(startWidth + (startX - moveEvent.clientX));
      inspectorWidthRef.current = latestWidth;
      setInspectorWidth(latestWidth);
    };

    const finishDrag = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      dragCleanupRef.current = null;
      setResizingInspector(false);
      persistInspectorWidth(latestWidth);
    };

    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  };

  const handleResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 16;
    let nextWidth: number | null = null;
    if (e.key === 'ArrowLeft') {
      nextWidth = clampInspectorWidth(inspectorWidthRef.current + step);
    } else if (e.key === 'ArrowRight') {
      nextWidth = clampInspectorWidth(inspectorWidthRef.current - step);
    } else if (e.key === 'Home') {
      nextWidth = INSPECTOR_MIN_WIDTH;
    } else if (e.key === 'End') {
      nextWidth = INSPECTOR_MAX_WIDTH;
    } else if (e.key === '0' || e.key === 'Enter') {
      nextWidth = INSPECTOR_DEFAULT_WIDTH;
    }
    if (nextWidth === null) return;
    e.preventDefault();
    inspectorWidthRef.current = nextWidth;
    setInspectorWidth(nextWidth);
    persistInspectorWidth(nextWidth);
  };

  const handleResizerDoubleClick = () => {
    inspectorWidthRef.current = INSPECTOR_DEFAULT_WIDTH;
    setInspectorWidth(INSPECTOR_DEFAULT_WIDTH);
    persistInspectorWidth(INSPECTOR_DEFAULT_WIDTH);
  };

  useEffect(() => {
    setRecord(initialContext.record);
    setRelated(initialContext.related);
    setLinks(initialContext.links);
    setActivities(initialContext.activities);
    setQuotes(initialContext.related.quotes);
    setTasks(initialContext.tasks ?? []);
    if (Array.isArray(initialContext.documents)) setDocuments(initialContext.documents);
    if (Array.isArray(initialContext.memories)) setMemories(initialContext.memories);
  }, [initialContext]);

  const handleArchiveRecord = async () => {
    setArchiving(true);
    setCrudNotice(null);
    try {
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}`,
        { method: 'DELETE' },
      );
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setCrudNotice(json.error?.message ?? `Archive failed (${res.status}).`);
        setArchiveOpen(false);
        return;
      }
      setArchiveOpen(false);
      router.push(slug === 'deal' ? '/pipeline' : `/directory/${encodeURIComponent(slug)}`);
      router.refresh();
    } catch (err) {
      setCrudNotice(err instanceof Error ? err.message : 'Network error');
      setArchiveOpen(false);
    } finally {
      setArchiving(false);
    }
  };

  const handleUnlinkStakeholder = async (linkId: string, personId: string) => {
    const res = await fetch(`/api/crm/records/links/${encodeURIComponent(linkId)}`, {
      method: 'DELETE',
    }).catch(() => null);
    if (!(await saveReply(res))) return setCrudNotice('Could not remove the link.');
    {
      setRelated((prev) => ({
        ...prev,
        people: prev.people.filter((p) => String(p.id) !== personId),
      }));
      setLinks((prev) => prev.filter((l) => String(l.id) !== linkId));
      router.refresh();
    }
  };

  useEffect(() => {
    if (initialContext.source !== 'live') return;
    if (Array.isArray(initialContext.memories)) {
      setMemoryRead('ready');
      return;
    }
    const controller = new AbortController();
    setMemoryRead('loading');
    fetch(`/api/crm/memory?object_slug=${encodeURIComponent(slug)}&record_id=${encodeURIComponent(recordId)}`, {signal:controller.signal})
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
      .then(data => {
        if (controller.signal.aborted) return;
        if (!data?.ok || !Array.isArray(data.memories)) return setMemoryRead('failed');
        setMemories(data.memories);
        setMemoryRead('ready');
      });
    return () => controller.abort();
  }, [initialContext.source, initialContext.memories, slug, recordId, memoryAttempt]);

  useEffect(() => {
    if (initialContext.source !== 'live' || Array.isArray(initialContext.documents)) return;
    const controller = new AbortController();
    fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/documents`, {signal:controller.signal})
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
      .then(data => {
        if (!controller.signal.aborted && data?.ok && Array.isArray(data.documents)) setDocuments(data.documents);
      });
    return () => controller.abort();
  }, [initialContext.source, initialContext.documents, slug, recordId]);

  useEffect(() => {
    if (!showComposer) return;
    const controller = new AbortController();
    fetch('/api/crm/email-templates', {signal:controller.signal})
      .then(async response => {
        const payload = await response.json();
        if (!response.ok || !payload.ok || !Array.isArray(payload.templates)) throw new Error();
        if (!controller.signal.aborted) {
          setEmailTemplates(payload.templates);
          setEmailTemplatesUnavailable(false);
        }
      }).catch(() => {if (!controller.signal.aborted) setEmailTemplatesUnavailable(true);});
    return () => controller.abort();
  }, [showComposer]);

  const insertEmailTemplate = (key: string) => {
    const template = emailTemplates.find(option => option.slug === key);
    if (!template || retainedEmail || busy) return;
    if ((emailSubject.trim() || emailBody.trim()) && !window.confirm('Replace the message you have written with this template?')) return;
    const recipient = slug === 'person' ? record : related.people.find(person => person.primary_email_norm === emailTo);
    const variables = {
      first_name: recipient?.first_name ? String(recipient.first_name) : undefined,
      last_name: recipient?.last_name ? String(recipient.last_name) : undefined,
      'company.name': slug === 'company' ? String(record.name ?? '') : String(related.company?.name ?? ''),
      'deal.title': slug === 'deal' ? String(record.title ?? '') : undefined,
    };
    setEmailTemplate(key);
    setEmailSubject(renderTemplateVariables(template.subject_template, variables));
    setEmailBody(renderTemplateVariables(template.body_template, variables));
  };

  const handleSendInlineEmail = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy || unresolvedEmailFields.length || (e && retainedEmail)) return;
    if (!emailTo.trim() || !emailSubject.trim() || !emailBody.trim()) return;
    const payload = retainedEmail
      ? {
          to_email: retainedEmail.to_email,
          subject: retainedEmail.subject,
          text: retainedEmail.text,
        }
      : { to_email: emailTo.trim(), subject: emailSubject.trim(), text: emailBody.trim() };
    let idempotencyKey: string;
    if (retainedEmail) {
      idempotencyKey = retainedEmail.idempotencyKey;
    } else {
      const resolved = resolveDraftIdempotencyKey(emailDraftIdemRef.current, payload, 'rec360');
      emailDraftIdemRef.current = resolved.nextState;
      idempotencyKey = resolved.key;
    }
    const submissionWithKey = { ...payload, idempotencyKey };
    setBusy(true);
    setEmailNotice(null);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/compose-email`, {
        method: 'POST',
        headers: buildComposeEmailHeaders(idempotencyKey),
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        providerMessageId?: string;
        activity?: Record<string, unknown>;
        provider?: string;
        simulated?: boolean;
        delivery_status?: string;
        error?: { message?: string };
      };
      const failure = emailFailure(res, json);
      if (failure) {
        if (failure === unconfirmedEmail) setRetainedEmail(submissionWithKey);
        setEmailNotice(failure);
        return;
      }
      if (json.activity) setActivities((prev) => [json.activity!, ...prev]);
      const isSimulated =
        initialContext.source === 'preview' ||
        json.simulated === true ||
        json.delivery_status === 'simulated' ||
        json.provider === 'sandbox' ||
        json.provider === 'shadow_sink' ||
        json.provider === 'shadow';
      setEmailNotice(
        isSimulated
          ? json.provider === 'shadow_sink' || json.provider === 'shadow'
            ? 'Simulated only - no external email was sent.'
            : 'Sample email. No message sent.'
          : json.activity
            ? 'Email submitted and logged.'
            : 'Email submitted. Logging was not confirmed.',
      );
      setEmailSubject('');
      setEmailBody('');
      setEmailTemplate('');
      setRetainedEmail(null);
      emailDraftIdemRef.current = rotateDraftIdempotencyState('rec360');
      setShowComposer(false);
    } catch {
      setRetainedEmail(submissionWithKey);
      setEmailNotice(unconfirmedEmail);
    } finally {
      setBusy(false);
    }
  };

  const handleAttachDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (upload) return handleUploadDocumentFile(upload);
    if (!docTitle.trim() || !docRef.trim()) return;
    try {
      const url = new URL(docRef.trim());
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
    } catch {
      setCrudNotice('Enter an HTTPS address for this file.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/documents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: docTitle.trim(),
          doc_kind: docKind,
          storage_ref: docRef.trim(),
          share_with_buyer_portal: docSharePortal,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; document?: Record<string, unknown> };
      if (!res.ok || !json.ok || !json.document) return setCrudNotice('Could not save this document.');
      {
        setDocuments((prev) => [json.document!, ...prev]);
        setDocTitle('');
        setDocRef(''); setUpload(null); setFileOpen(false); setDocSharePortal(false);
      }
    } catch {
      setCrudNotice('No confirmation received. Check the record before retrying.');
    } finally {
      setBusy(false);
    }
  };

  const handleUploadDocumentFile = async (file: File | null) => {
    if (!file) return;
    if (file.size > 5_242_880) {
      setCrudNotice('File exceeds the 5 MiB deal-room upload limit.');
      return;
    }
    setBusy(true);
    setCrudNotice(null);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
      const base64 = btoa(binary);
      const safeTypes = new Set([
        'application/pdf',
        'image/png',
        'image/jpeg',
        'text/plain',
        'text/csv',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ]);
      const contentType = safeTypes.has(file.type) ? file.type : 'application/pdf';
      const res = await fetch(
        `/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/documents/upload`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: docTitle.trim() || file.name,
            doc_kind: docKind,
            filename: file.name,
            content_type: contentType,
            content_base64: base64,
            share_with_buyer_portal: docSharePortal,
          }),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        document?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!res.ok || !json.document) {
        setCrudNotice(json.error?.message ?? `Upload failed (${res.status}).`);
        return;
      }
      setDocuments((prev) => [json.document!, ...prev]);
      setDocTitle('');
      setDocRef(''); setUpload(null); setFileOpen(false); setDocSharePortal(false);
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memSummary.trim()) return;
    setBusy(true);
    try {
      const res = await fetch('/api/crm/memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: slug,
          record_id: recordId,
          category: memCategory,
          summary: memSummary.trim(),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; memory?: Record<string, unknown> };
      if (!res.ok || !json.ok || !json.memory) return setCrudNotice('Could not save this memory.');
      {
        setMemories((prev) => [json.memory!, ...prev]);
        setMemSummary(''); setFactOpen(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleWaterfallEnrich = async () => {
    setBusy(true);
    setEnrichNotice(null);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/enrich`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apply_fields: true }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        enrichment?: { used_llm: boolean; firmographics: { summary: string }; memory?: Record<string, unknown> };
      };
      if (!res.ok || !json.ok || !json.enrichment) return setEnrichNotice('Could not save this enrichment.');
      {
        if (json.enrichment.memory) setMemories((prev) => [json.enrichment!.memory!, ...prev]);
        setEnrichNotice(
          `${json.enrichment.used_llm ? 'AI Gateway + domain' : 'Domain'} enrichment saved: ${json.enrichment.firmographics.summary}`,
        );
      }
    } catch {
      setEnrichNotice('No confirmation received. Check the record before retrying.');
    } finally {
      setBusy(false);
    }
  };

  const handleLogActivity = async (e: React.FormEvent) => {
    e.preventDefault();
    const summary = noteSummary.trim();
    if (!summary) return;
    setBusy(true);
    try {
      const res = await fetch('/api/crm/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: slug,
          record_id: recordId,
          kind: noteKind,
          summary,
          body_text: noteBody.trim() || undefined,
        }),
      });
      const reply = await saveReply(res);
      const activity = reply?.activity as Record<string, unknown> | undefined;
      if (!activity?.id) return setCrudNotice('Could not log this activity.');
      setActivities(prev => [activity, ...prev]);
      setLogOpen(false);
      setNoteSummary('');
      setNoteBody('');
    } catch {
      setCrudNotice('No confirmation received. Check the record before retrying.');
    } finally {
      setBusy(false);
    }
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const taskTitle = newTaskTitle.trim();
    if (!taskTitle) return;
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object_slug: slug, record_id: recordId, title: taskTitle, priority: 'normal' }),
    }).catch(() => null);
    const task = await savedTask(res);
    if (!task) return setCrudNotice('Could not save this task. Check your access and try again.');
    setNewTaskTitle(current => current.trim() === taskTitle ? '' : current);
    setTasks(prev => [task, ...prev]);
  };

  const toggleTask = async (task: Record<string, unknown>) => {
    const tid = String(task.id);
    const nextStatus = task.status === 'completed' ? 'open' : 'completed';
    const response = await fetch(`/api/crm/tasks/${encodeURIComponent(tid)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    }).catch(() => null);
    const updated = await savedTask(response, tid);
    if (updated?.status !== nextStatus) return setCrudNotice('The task change was not confirmed.');
    setTasks(prev => prev.map(t => String(t.id) === tid ? { ...t, ...updated } : t));
  };

  const maySwitchTab = useDraftTabGuard();
  const changeTab = (next: typeof tab) => {
    if (next === 'signals') {setSignalsOpen(true); return true;}
    if (next === tab) return true;
    if (!maySwitchTab()) return false;
    setBuildingQuote(false);
    setTab(next);
    return true;
  };

  const handleMintPortalLink = async (opts: {
    kind: 'quote_room' | 'booking_link' | 'lead_form';
    label: string;
    targetObjectSlug?: string;
    targetRecordId?: string;
  }) => {
    setMintingPortal(true);
    setCrudNotice(null);
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: opts.kind,
          target_object_slug: opts.targetObjectSlug,
          target_record_id: opts.targetRecordId,
          expires_in_hours: 168,
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        portal_path?: string;
        portal_url?: string;
        portal?: { expires_at?: string };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || (!json.portal_url && !json.portal_path)) {
        setCrudNotice(json.error?.message ?? 'Could not mint signed buyer portal link.');
        return;
      }
      const url = json.portal_url ?? `${portalsBaseUrl.replace(/\/+$/, '')}${json.portal_path}`;
      if (opts.kind === 'quote_room') setSharingQuote('');
      setLinkKind(opts.kind === 'booking_link' ? 'booking' : 'room');
      setSharedPortal({ label: opts.label, quoteId: opts.kind === 'quote_room' ? opts.targetRecordId : undefined, url, copied: false, quote: opts.kind === 'quote_room', expires: json.portal?.expires_at });
    } catch (err) {
      setCrudNotice(err instanceof Error ? err.message : 'Network error minting portal link.');
    } finally {
      setMintingPortal(false);
    }
  };

  const handleMintAbmRoom = async () => {
    const plan = planBuyerRoomShareAction({
      slug,
      recordId,
      title,
      recordStatus: record.status,
      quotes,
    });
    if (plan.action === 'blocked_closed') {
      setMenuOpen(false);
      setCrudNotice(plan.notice);
      return;
    }
    if (plan.action === 'create_draft_quote') {
      setMenuOpen(false);
      setTab('quotes');
      setBuildingQuote(true);
      setCrudNotice(plan.notice);
      return;
    }
    setMintingPortal(true);
    setCrudNotice(null);
    try {
      const res = await fetch('/api/crm/abm/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(plan.body),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        portal_url?: string;
        portal?: { expires_at?: string };
        error?: { code?: string; message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.portal_url) {
        if (slug === 'deal' && json?.error?.code === 'QUOTE_REQUIRED_FOR_BUYER_ROOM') {
          setMenuOpen(false);
          setTab('quotes');
          setBuildingQuote(true);
        }
        setCrudNotice(json?.error?.message ?? 'Could not generate 1:1 ABM Buyer Room.');
        return;
      }
      setLinkKind('room');
      setSharedPortal({ label: `Buyer room for ${title}`, url: json.portal_url, copied: false, quote: true, expires: json.portal?.expires_at });
    } catch (err) {
      setCrudNotice(err instanceof Error ? err.message : 'Network error creating 1:1 ABM Buyer Room.');
    } finally {
      setMintingPortal(false);
    }
  };

  const handleCopySharedPortal = async () => {
    if (!sharedPortal) return;
    try {
      await navigator.clipboard.writeText(sharedPortal.url);
      setSharedPortal(previous => previous?.url === sharedPortal.url ? {...previous, copied: true, copyFailed: false} : previous);
    } catch {
      setSharedPortal(previous => previous?.url === sharedPortal.url ? {...previous, copyFailed: true} : previous);
    }
  };

  useEffect(() => {
    if (!menuOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [menuOpen]);

  const handleIngestTranscript = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transcriptText.trim()) return;
    setBusy(true);
    try {
      const res = await fetch('/api/crm/agents/transcript', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: slug,
          record_id: recordId,
          title: `Call Notes · ${title}`,
          transcript_text: transcriptText,
          channel: 'call',
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        activity?: Record<string, unknown>;
        governedProposals?: Array<{ headline: string; rationale: string; risk: string }>;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setCrudNotice(json?.error?.message ?? `Could not process transcript (${res.status}).`);
        return;
      }
      if (json.activity) setActivities((prev) => [json.activity!, ...prev]);
      if (Array.isArray(json.governedProposals)) {
        setProposals(json.governedProposals);
        if (json.governedProposals.length > 0) setTranscriptOpen(true);
      }
      setTranscriptText('');
    } catch {
      setCrudNotice('No confirmation received. Check the timeline before retrying.');
    } finally {
      setBusy(false);
    }
  };

  const consentRaw = record.consent_state ? String(record.consent_state) : '';
  const consentKey = consentRaw.trim().toLowerCase();

  const standardCustomFields = !isCustom
    ? getEditableCustomFields(slug, customFields as unknown as ObjectFieldMeta[])
    : [];
  const standardCustomValues =
    record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
      ? (record.custom_fields as Record<string, unknown>)
      : {};
  const standardCustomPropRows: DetailPropRow[] = standardCustomFields.map((f) => {
    const val = standardCustomValues[f.slug];
    const isNumeric = f.field_type === 'money' || f.field_type === 'number' || f.field_type === 'date';
    return {
      key: `cf-${f.slug}`,
      label: String(f.label ?? f.slug),
      value: formatCustomFieldValue(f as unknown as Record<string, unknown>, val),
      valueClass: isNumeric ? 'crm-num' : undefined,
    };
  });
  const personPhoneValue = String(record.phone || record.phone_norm || standardCustomValues.phone || '').trim();
  const personLinkedinRaw = String(record.linkedin_url || standardCustomValues.linkedin_url || '').trim();
  const personLinkedinHref = /^https?:\/\//i.test(personLinkedinRaw) ? personLinkedinRaw : '';

  const customPropRows: DetailPropRow[] = isCustom
    ? customFields.length > 0
      ? customFields.map((f) => {
          const fSlug = String(f.slug);
          const val = customValues[fSlug];
          const isNumeric = f.field_type === 'money' || f.field_type === 'number' || f.field_type === 'date';
          return {
            key: fSlug,
            label: String(f.label ?? fSlug),
            value: formatCustomFieldValue(f as unknown as Record<string, unknown>, val),
            valueClass: isNumeric ? 'crm-num' : undefined,
          };
        })
      : Object.entries(customValues).map(([k, v]) => ({
          key: k,
          label: formatHumanLabel(k),
          value: String(v ?? '-'),
        }))
    : [];

  const warmthScoreForPinned =
    initialContext.relationship?.score ??
    relationshipBreakdown?.score ??
    (typeof record.relationship_score === 'number' ? record.relationship_score : null);
  const warmthBandForPinned = initialContext.relationship?.tier ?? relationshipBreakdown?.band ?? null;
  const warmthPinnedLabel =
    warmthScoreForPinned !== null && Number.isFinite(warmthScoreForPinned)
      ? `${Math.round(warmthScoreForPinned)}/100${warmthBandForPinned ? ` · ${formatHumanLabel(warmthBandForPinned)}` : ''}`
      : '-';

  const contact = related.people[0];
  const buyer = slug === 'person' ? record : related.people.find(person => !!record.primary_person_id && person.id === record.primary_person_id);
  const sharedQuote = sharedPortal?.quoteId ? quotes.find(row => row.id === sharedPortal.quoteId) : null;
  const showIssuedLink = sharedPortal?.quoteId || linkKind === (sharedPortal?.quote ? 'room' : 'booking');
  const relatedOpenDeals = related.deals.filter(deal => deal.status === 'open');
  const latestContact = activities.find(activity => ['email', 'call', 'meeting', 'buyer_reply'].includes(String(activity.kind)));
  const lastContactAt = record.last_contacted_at ?? latestContact?.occurred_at;
  const lastContact = lastContactAt ? formatWorkDate(lastContactAt) : '—';
  const openDealTotal = relatedOpenDeals.length ? pipelineSum(relatedOpenDeals, 'amount_cents') : 'None';
  const daysLeft = record.close_date ? Math.ceil((Date.parse(String(record.close_date).slice(0,10)) - Date.parse(new Date().toISOString().slice(0,10))) / 86400000) : NaN;
  const contactNotes: Record<string, string> = {
    'Open deals': relatedOpenDeals.length === 1
      ? ['1 deal', relatedOpenDeals[0].stage_slug && formatHumanLabel(String(relatedOpenDeals[0].stage_slug))].filter(Boolean).join(', ')
      : relatedOpenDeals.length + ' deals',
    'Last contact': record.last_contact_kind ? formatHumanLabel(String(record.last_contact_kind)) : latestContact && latestContact.occurred_at === lastContactAt ? formatHumanLabel(String(latestContact.kind)) : '',
    Owner: record.owner_since ? 'Since ' + formatShortDate(String(record.owner_since)) : '',
  };
  const dealNotes: Record<string, string> = {
    Amount: 'Expected ' + (record.amount_cents == null || record.weighted_cents == null ? '—' : formatCurrencyCents(Number(record.weighted_cents), String(record.currency))) +
      (record.probability_bps == null ? '' : ', ' + Number(record.probability_bps) / 100 + '%'),
    Stage: record.days_in_stage == null ? 'Time unavailable' : `${record.days_in_stage} days${record.rotting_days == null ? '' : ', limit ' + record.rotting_days}`,
    Closes: Number.isFinite(daysLeft) ? (daysLeft < 0 ? Math.abs(daysLeft)+' days ago' : 'In '+daysLeft+' days') : 'No close date',
    Owner: 'Contact ' + (contact ? [contact.first_name,contact.last_name].filter(Boolean).join(' ') || emailTo || '—' : emailTo || '—'),
  };
  const pinnedFacts: PinnedFact[] =
    slug === 'deal'
      ? [
          {
            label: 'Amount',
            value: record.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(record.amount_cents), String(record.currency ?? '')),
            valueClass: 'crm-num',
          },
          { label: 'Stage', value: formatHumanLabel(String(record.stage_slug ?? '-')) },
          {
            label: 'Closes',
            value: formatShortDate(record.close_date ? String(record.close_date) : null),
            valueClass: 'crm-num',
          },
          { label: 'Owner', value: owner },
        ]
      : slug === 'person'
        ? [
            {label:'Open deals', value:openDealTotal},
            {label:'Last contact', value:lastContact},
            {label:'Owner', value:owner},
          ]
        : slug === 'company'
          ? [
              { label: 'Bought in the last 12 months', value: '—' },
              { label: 'Open deals', value: openDealTotal },
              { label: 'Last contact', value: lastContact },
              { label: 'Owner', value: owner },
            ]
          : [
              ...customPropRows.slice(0, 3).map((row) => ({
                label: row.label,
                node: row.value,
                valueClass: row.valueClass,
              })),
              { label: 'Owner', value: owner },
            ];

  const secondaryProps: DetailPropRow[] = [];
  if (slug === 'deal') {
    secondaryProps.push(
      { key: 'pipeline', label: 'Pipeline', value: formatHumanLabel(String(record.pipeline_slug ?? '')) },
      { key: 'status', label: 'Status', value: formatHumanLabel(String(record.status ?? 'open')) },
      {
        key: 'probability',
        label: 'Chance to win',
        value: `${percentFromBps(Number(record.probability_bps ?? 0))}%`,
        valueClass: 'crm-num',
      },
    );
    if (record.weighted_cents !== undefined && record.weighted_cents !== null) {
      secondaryProps.push({
        key: 'weighted',
        label: 'Expected',
        value: record.amount_cents == null || record.weighted_cents == null ? 'Unavailable' : formatCurrencyCents(Number(record.weighted_cents), String(record.currency ?? '')),
        valueClass: 'crm-num',
      });
    }
    if (record.days_in_stage !== undefined && record.days_in_stage !== null) {
      secondaryProps.push({
        key: 'days_in_stage',
        label: 'Days in stage',
        value: `${String(record.days_in_stage)}d`,
        valueClass: 'crm-mono',
      });
    }
  } else if (slug === 'company') {
    secondaryProps.push(
      {key:'domain',label:'Domain',value:String(record.domain_norm ?? 'Not recorded')},
      {key:'type',label:'Type',value:formatHumanLabel(String(record.lifecycle_stage ?? ''),'Not recorded')},
      {key:'revenue',label:'Yearly revenue',value:record.arr_cents == null ? 'Not recorded' : formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? ''))},
      {key:'industry', label:'Industry', value:String(record.industry ?? 'Not recorded')},
    );
    if (record.created_at) {
      secondaryProps.push({
        key: 'created_at',
        label: 'Created',
        value: formatShortDate(String(record.created_at)),
        valueClass: 'crm-num',
      });
    }
  } else if (slug === 'person') {
    secondaryProps.push({key:'owner', label:'Owner', value:owner}, {
      key:'last_contact', label:'Last contact', value:formatRelativeTime(String(record.last_contacted_at ?? ''))
    });
    secondaryProps.push({
      key: 'consent',
      label: 'Consent',
      value:
        !consentKey || consentKey === 'unknown' ? (
          <span className="crm-dim" style={{ fontWeight: 400 }}>
            Not recorded
          </span>
        ) : (
          formatHumanLabel(consentRaw)
        ),
    });
    if (record.created_at) {
      secondaryProps.push({
        key: 'created_at',
        label: 'Created',
        value: formatShortDate(String(record.created_at)),
        valueClass: 'crm-num',
      });
    }
  } else if (isCustom) {
    secondaryProps.push(...customPropRows.slice(3));
  }
  if (!isCustom && standardCustomPropRows.length > 0) {
    secondaryProps.push(...standardCustomPropRows);
  }

  return (
    <div className="crm-page crm-page-wide crm-record-view" data-record-type={slug} data-editing={showComposer || layoutOpen || logOpen}>
      {/* Subtle Merged Record Redirect banner */}
      {initialContext.redirectedFrom && (
        <Notice title={`A record was merged into ${title}.`} action={
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => changeTab('history')}>View merge details</button>
        }>{title} now holds the history and links from the merged record.</Notice>
      )}

      {!buildingQuote && <PageActions title={title} titleBadge={
        <span className="crm-record-subtitle crm-dim">{slug === 'deal' ? related.company?.name as string | undefined
          : slug === 'person' ? String(record.primary_email_norm ?? '') : String(record.domain_norm ?? '')}</span>
      } back={{ label:String(object.plural_name ?? formatHumanLabel(slug)), href:`/directory/${slug}` }}>
        <Button variant="secondary" onClick={() => {setNoteKind('call'); setLogOpen(true);}}>Log a call</Button>
        <Button variant="secondary" onClick={() => {if (!changeTab('timeline')) return; if (!showComposer && emailNotice !== unconfirmedEmail) setEmailNotice(null); setShowComposer(true);}}>Write email</Button>
        {slug === 'person' ? (
          <Button variant="secondary" disabled={mintingPortal} onClick={() => handleMintPortalLink({
            kind:'booking_link', label:`Booking link for ${title}`, targetObjectSlug:slug, targetRecordId:recordId,
          })}>Book a time</Button>
        ) : slug === 'company' ? <Button variant="secondary" onClick={() => setNewDeal(true)}>New deal</Button>
          : slug !== 'deal' && <Button variant="secondary" onClick={() => setEditOpen(true)}>Edit</Button>}
            {slug === 'deal' && (
              <DealOutcomeButton deal={record} onOpen={() => setOutcomeOpen(true)}/>
            )}
            <div className="crm-menu-anchor" ref={menuRef}>
              <Button variant="secondary"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="More record actions"
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                More <ChevronDown size={13} className="crm-muted" aria-hidden/>
              </Button>
              {menuOpen && (
                <div className="crm-menu-popover crm-record-menu" role="menu" onClick={() => setMenuOpen(false)} aria-label="More record actions">
                  {(slug === 'deal' || slug === 'company') && <button type="button" className="crm-menu-item" aria-label="Edit" onClick={() => setEditOpen(true)}>Edit {slug}</button>}
                  <button type="button" className="crm-menu-item" onClick={() => {
                    if (changeTab('tasks')) requestAnimationFrame(() => taskTitleInput.current?.focus());
                  }}>New task</button>
            <button
              type="button"
              className="crm-menu-item"
              data-pinned={isPinned ? 'true' : undefined}
              aria-pressed={isPinned}
              aria-label={isPinned ? `Unpin ${title} from Favorites` : `Pin ${title} to Favorites`}
              title={isPinned ? 'Pinned to Favorites' : 'Pin to Favorites'}
              onClick={() => {
                const res = toggleFavoriteRecord({ objectSlug: slug, id: recordId, title });
                setIsPinned(res.pinned);
              }}
            >
              {isPinned ? 'Remove from favorites' : 'Add to favorites'}
            </button>
            {slug !== 'person' && <button
              type="button"
              className="crm-menu-item"
              disabled={mintingPortal}
              onClick={() =>
                handleMintPortalLink({
                  kind: 'booking_link',
                  label: `Booking link for ${title}`,
                  targetObjectSlug: slug,
                  targetRecordId: recordId,
                })
              }
            >
               Book a time
            </button>}
            {(slug === 'company' || slug === 'deal') && (
              <button
                type="button"
                className="crm-menu-item"
                disabled={mintingPortal}
                onClick={() => void handleMintAbmRoom()}
              >
                 Share buyer room
              </button>
            )}
            {slug === 'deal' && Boolean(record.is_rotting) && (
              <StaleDealRescueButton
                dealId={recordId}
                dealTitle={title}
                buyerEmail={emailTo || undefined}
                compact
              />
            )}

                  <button
                    type="button"
                    className="crm-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      dispatchRevenueAgentAsk({
                        question: `Summarize the latest activity and next best step for ${title}.`,
                        routeContext: `/records/${slug}/${recordId}`,
                        recordObjectSlug: slug,
                        recordId,
                        recordTitle: title,
                      });
                    }}
                  >
                    Ask Assistant
                  </button>
                  {!isCustom && slug !== 'deal' && <button className="crm-menu-item" role="menuitem" onClick={() => changeTab('signals')}>Signals</button>}
                  {!isCustom && slug !== 'deal' && <button className="crm-menu-item" role="menuitem" onClick={() => changeTab('details')}>Details</button>}
                  <button
                    type="button"
                    className="crm-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setLinkOpen(true);
                    }}
                  >
                     Link a record
                  </button>
                  {slug === 'deal' && (
                    <button
                      type="button"
                      className="crm-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        setTransferOpen(true);
                      }}
                    >
                       Transfer pipeline
                    </button>
                  )}
                  <button
                    type="button"
                    className="crm-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setLayoutOpen(true);
                    }}
                  >
                     Arrange page
                  </button>
                  {slug !== 'deal' && <button className="crm-menu-item" onClick={() => changeTab('history')}>Changes</button>}
                  {slug !== 'deal' && <NewRecord/>}
                  <button
                    type="button"
                    className="crm-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setArchiveOpen(true);
                    }}
                  >
                     Archive
                  </button>
                </div>
              )}
            </div>
      </PageActions>}
      {sharedPortal && <SidePanel title={sharedPortal.label.startsWith('Buyer link for quote ') ? sharedPortal.label.replace('Buyer link for', 'Share') : 'Share with ' + (buyer ? [buyer.first_name, buyer.last_name].filter(Boolean).join(' ') || 'buyer' : 'buyer')} onClose={() => setSharedPortal(null)} footer={
        <div className="crm-panel-buttons">
          {showIssuedLink && <Button variant="ink" onClick={() => void handleCopySharedPortal()}>{sharedPortal.copied ? 'Copied' : 'Copy link'}</Button>}
          {sharedPortal.quoteId && <a href={sharedPortal.url} target="_blank" rel="noreferrer" className="crm-btn">Open as buyer</a>}
          <Button variant="secondary" onClick={() => setSharedPortal(null)}>Done</Button>
        </div>
      }>
        <div className="crm-record-form">
          <div><span className="font-medium">{title}</span><p className="crm-help">{[
            related.company?.name,
            sharedQuote && 'Quote ' + String(sharedQuote.version_num),
            sharedQuote?.total_cents != null && formatCurrencyCents(Number(sharedQuote.total_cents), String(sharedQuote.currency ?? '')),
          ].filter(Boolean).join(' · ')}</p></div>
          {!sharedPortal.quoteId && (slug === 'company' || slug === 'deal') && <div className="crm-form-field">
            <span className="crm-form-label">Link to</span>
            <CrmSelect ariaLabel="Link to" value={linkKind} disabled={mintingPortal} onChange={setLinkKind}
              options={[{value:'room',label:'Buyer room'},{value:'booking',label:'Booking'}]} />
          </div>}
          {!showIssuedLink ? <>
            <p>The previous link stays active. Create a new link to share it.</p>
            <Button variant="secondary" disabled={mintingPortal} onClick={() => linkKind === 'room' ? void handleMintAbmRoom() :
              void handleMintPortalLink({kind:'booking_link', label:`Booking link for ${title}`, targetObjectSlug:slug, targetRecordId:recordId})}>
              {linkKind === 'room' ? 'Create buyer room' : 'Create booking link'}
            </Button>
            {crudNotice && <p role="alert">{crudNotice}</p>}
          </> : <>
          <label className="crm-form-field">
            <span className="crm-form-label">{sharedPortal.quoteId ? 'Share link' : 'Link'}</span>
            <input className="crm-input" value={sharedPortal.url} readOnly onFocus={event => event.currentTarget.select()}/>
          </label>
          {sharedPortal.copyFailed && <p role="alert">Could not copy the link. Select the address to copy it manually.</p>}
          {sharedPortal.quoteId ? <dl className="crm-plain-facts">
            <dt>Expires</dt><dd>{sharedPortal.expires && Number.isFinite(Date.parse(sharedPortal.expires)) ? formatShortDate(sharedPortal.expires) : 'Not known'}</dd>
            <dt>Access</dt><dd>Anyone with the link</dd>
          </dl> : <label className="crm-form-field"><span className="crm-form-label">Good until</span>
            <input className="crm-input" readOnly value={sharedPortal.expires && Number.isFinite(Date.parse(sharedPortal.expires)) ? formatShortDate(sharedPortal.expires) : 'Not known'} />
          </label>}
          <Notice title={sharedPortal.quoteId ? sharedPortal.label.replace('Buyer link for', 'This link opens') + '.' : 'Anyone with the link can open it.'} />
          <div>
            {sharedPortal.quoteId && <h3 className="font-medium">Share access</h3>}
            {sharedPortal.quote && <div className="crm-help"><BuyerLinkAccess expires={sharedPortal.expires}/></div>}
            <p className="crm-help">Closing this panel leaves the link active.</p>
          </div>
          {sharedPortal.quoteId && <p className="crm-help">Check the version and recipient before sharing.</p>}
          {!sharedPortal.quoteId && <a href={sharedPortal.url} target="_blank" rel="noreferrer" className="crm-btn">Open as buyer</a>}
          {!sharedPortal.quoteId && (slug === 'company' || slug === 'deal') && <>
            <Button variant="secondary" disabled={mintingPortal} onClick={() => void handleMintPortalLink({
              kind:'booking_link', label:`Booking link for ${title}`, targetObjectSlug:slug, targetRecordId:recordId,
            })}>Create booking link</Button>
            {crudNotice && <p role="alert">{crudNotice}</p>}
          </>}
          </>}
        </div>
      </SidePanel>}

      {crudNotice && !sharingQuote && (
        <div className="crm-subtle-banner" role="status">
          <span>{crudNotice}</span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setCrudNotice(null)} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}

          {!buildingQuote && pendingQuote && (
            <div className="crm-quote-review" role="status">
              {slug === 'company' ? <span className="crm-decision">Waiting for your decision</span>
                : <span>Quote {String(pendingQuote.version_num)} waits for your approval.</span>}
              <div>
              {slug === 'company' && <div>Quote {String(pendingQuote.version_num)}{pendingQuote.total_cents != null &&
                ', ' + formatCurrencyCents(Number(pendingQuote.total_cents), String(pendingQuote.currency ?? ''))}</div>}
              {pendingQuote.discount_bps != null && <span>{Number(pendingQuote.discount_bps)/100}% below list price. </span>}
              {typeof pendingQuote.requested_by_name === 'string' && pendingQuote.requested_at != null
                ? <span>{pendingQuote.requested_by_name} asked {formatRelativeTime(String(pendingQuote.requested_at))}. </span>
                : slug !== 'company' && pendingQuote.created_at != null && <span>{formatWorkDate(pendingQuote.created_at)} · </span>}
              </div>
              <p className="crm-muted" style={{overflowWrap:'anywhere'}}>
                Recipient · {typeof pendingQuote.recipient_email === 'string' && pendingQuote.recipient_email.trim()
                  ? quoteRecipient(related.people, pendingQuote.recipient_email) : 'Not known'}
                <br/>{initialContext.source === 'preview' ? 'Sample data. No email will be sent.'
                  : typeof pendingQuote.recipient_email === 'string' && pendingQuote.recipient_email.trim() ? 'Approval sends the quote by email.' : 'A recipient is required to send this quote.'}
              </p>
              <Link className="crm-btn" href={`/today?reviewQuote=${encodeURIComponent(String(pendingQuote.id))}`}>
                Review quote
              </Link>
            </div>
          )}
          {!buildingQuote && slug !== 'person' && <dl className="crm-record-facts">
            {pinnedFacts.map(fact => <div key={fact.label}>
              <dt>{slug === 'deal' && ['Amount', 'Stage'].includes(fact.label)
                ? <button className="crm-fact-link" aria-label={fact.label === 'Amount' ? 'Details' : 'Signals'} title={fact.label === 'Amount' ? 'Details' : 'Signals'}
                    onClick={() => changeTab(fact.label === 'Amount' ? 'details' : 'signals')}>{fact.label}</button>
                : fact.label}</dt><dd title={fact.titleAttr}>{fact.node ?? fact.value}</dd>
              {slug === 'company' && contactNotes[fact.label] && <small className="crm-muted">{contactNotes[fact.label]}</small>}
              {slug === 'deal' && <small className="crm-muted">{dealNotes[fact.label]}</small>}
            </div>)}
          </dl>}

          <div className="crm-record-main">
          <section className="crm-record-primary">
            {slug === 'person' && <dl className="crm-record-facts">{pinnedFacts.map(fact => <div key={fact.label}>
              <dt>{fact.label}</dt><dd>{fact.node ?? fact.value}</dd>
              {contactNotes[fact.label] && <small className="crm-muted">{contactNotes[fact.label]}</small>}
            </div>)}</dl>}
            {!buildingQuote && <div className="crm-history-tabs"><Tabs value={tab} onValueChange={value => changeTab(value as typeof tab)}>
              <TabsList variant="page" aria-label="Record sections">
                <TabsTrigger value="timeline">History</TabsTrigger>
                <TabsTrigger value="tasks" count={tasks.length}>Tasks</TabsTrigger>
                {(slug === 'company' || slug === 'person') && <TabsTrigger value="deals" count={related.deals.length}>Deals</TabsTrigger>}
                {slug === 'company' && <TabsTrigger value="people" count={related.people.length}>People</TabsTrigger>}
                {slug === 'company' && <TabsTrigger value="subscriptions">Subscriptions</TabsTrigger>}
                {slug === 'deal' && <TabsTrigger value="quotes" count={quotes.length}>Quotes</TabsTrigger>}
                {slug === 'deal' && <TabsTrigger value="deal_room">Buyer room</TabsTrigger>}
                {slug === 'company' && <TabsTrigger value="orders">Orders</TabsTrigger>}
                {slug === 'company' && <TabsTrigger value="tickets">Tickets</TabsTrigger>}
                <TabsTrigger value="documents" count={documents.length}>Files</TabsTrigger>
                {(slug === 'deal' || tab === 'history') && <TabsTrigger value="history">Changes</TabsTrigger>}

                {tab === 'details' && <TabsTrigger value="details">Details</TabsTrigger>}
              </TabsList>
            </Tabs>
            {slug === 'company' && tab === 'timeline' && historyApps.length > 0 &&
              <CrmSelect ariaLabel="History app" variant="subtle" value={historyApp}
                options={[{value:'',label:'All apps'}, ...historyApps.map(value => ({value,label:value}))]}
                onChange={setHistoryApp}/>}
            </div>}

          {tab === 'orders' && <p className="crm-card" role="status">Purchase history is unavailable for this company.</p>}
          {tab === 'tickets' && <p className="crm-card" role="status">Support history is unavailable for this company.</p>}
          {tab === 'subscriptions' && slug === 'company' && (
            <SubscriptionsAndNdrPanel
              mode="company"
              companyId={recordId}
              companyName={title}
              defaultCurrency={String(record.currency ?? 'USD')}
            />
          )}

          {tab === 'timeline' && (
            <div style={{ display: 'grid', gap: '0.875rem' }}>
              {emailNotice && !showComposer && (
                <div className="crm-subtle-banner" role="status">
                  <span>{emailNotice}</span>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setEmailNotice(null)}>
                    Dismiss
                  </button>
                </div>
              )}
              <RecordHistory activities={slug === 'company' && historyApp ? activities.filter(item => activityApp(item) === historyApp) : activities} compact={slug === 'person'}/>
            </div>
          )}

          {tab === 'deals' && <DataTable label="Related deals" compactColumns={['name','stage','owner','amount']} rows={related.deals} rowId={row => String(row.id)}
            rowHref={row => `/records/deal/${encodeURIComponent(String(row.id))}`} LinkComponent={Link}
            columns={[
              {id:'name', label:'Deal', phone:'primary', cell:row => String(row.title)},
              {id:'stage', label:'Stage', phone:'state', cell:row => formatHumanLabel(String(row.stage_slug ?? ''))},
              {id:'owner', label:'Owner', phone:'secondary', cell:row => recordOwnerLabel(row.owner_id, row.owner_name)},
              {id:'amount', label:'Amount', phone:'value', align:'right', cell:row =>
                row.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(row.amount_cents), String(row.currency ?? ''))},
            ]}/>}
          {tab === 'people' && <DataTable label="Related people" compactColumns={['name','role','email']} rows={related.people} rowId={row => String(row.id)}
            rowHref={row => `/records/person/${encodeURIComponent(String(row.id))}`} LinkComponent={Link}
            columns={[
              {id:'name', label:'Person', phone:'primary', cell:row => recordDisplayTitle('person', row)},
              {id:'role', label:'Title', phone:'secondary', cell:row => String(row.title ?? '—')},
              {id:'email', label:'Email', phone:'state', cell:row => String(row.primary_email_norm ?? '—')},
            ]}/>}

          {tab === 'quotes' && slug === 'deal' && (
            <div className="crm-quote-versions">
              {buildingQuote ? (
              <CpqQuoteBuilder
                dealId={recordId}
                dealTitle={title}
                defaultCurrency={String(record.currency ?? 'USD')}
                nextVersionNum={Math.max(0, ...quotes.map(quote => Number(quote.version_num) || 0)) + 1}
                onCancel={() => setBuildingQuote(false)}
                onCheckQuotes={async () => {
                  const response = await fetch(`/api/crm/objects/deal/records/${encodeURIComponent(recordId)}/context`, {cache:'no-store'});
                  const result = await saveReply(response);
                  const context = result as {record?: {id?: string}; related?: {quotes?: typeof quotes}} | null;
                  const versions = context?.related?.quotes;
                  if (context?.record?.id !== recordId || !Array.isArray(versions)) throw new Error('Quote read unavailable');
                  setQuotes(versions);
                  return versions;
                }}
                onCreated={(createdQuote) => {
                  setQuotes(prev => [createdQuote, ...prev]);
                  setBuildingQuote(false);
                }}
              />
              ) : <>
              {requestedQuote && <Link href="?tab=quotes">All quote versions</Link>}
              {requestedQuote && visibleQuotes.length === 0 && <p role="status">This quote version is unavailable.</p>}
              {!requestedQuote && quotes.length === 0 && <p>No quotes yet.</p>}

              {visibleQuotes.length > 0 && (
                  <DataTable
                  label="Quote versions"
                  rows={visibleQuotes}
                  rowId={quote => String(quote.id)}
                  rowLabel={quote => `Quote ${String(quote.version_num)}`}
                  columns={[
                    {id: 'version', label: 'Quote', width:'30%', phone: 'primary',
                      cell: quote => 'Quote ' + String(quote.version_num),
                      detail: quote => {
                        const day = formatWorkDate(quote.created_at);
                        const time = day === 'Today' && typeof quote.created_at === 'string'
                          ? new Date(quote.created_at).toLocaleTimeString('en-GB',{hour:'numeric',minute:'2-digit',timeZone:'UTC'}) : null;
                        return [day, time, quote.created_by_name ?? quote.requested_by_name].filter(Boolean).join(', ');
                      }},
                    {id: 'state', label: 'State', width:'22%', phone: 'state', cell: quote => {
                      const state = String(quote.status ?? 'draft');
                      const tone = state === 'pending_approval' ? 'warn'
                        : state === 'accepted' || state === 'sent' ? 'ok'
                        : state === 'rejected' || state === 'expired' ? 'bad' : 'idle';
                      return <Badge tone={tone}>{quoteStateLabel(state)}</Badge>;
                    }},
                    {id: 'until', label: 'Good until', width:'14%', phone: 'extra',
                      cell: quote => quote.expires_at ? formatShortDate(String(quote.expires_at)) : '—'},
                    {id: 'total', label: 'Total', width:'12%', phone: 'value', align: 'right',
                      cell: quote => quote.total_cents == null ? '—'
                        : formatCurrencyCents(Number(quote.total_cents), String(quote.currency ?? 'USD'))},
                  ]}
                  rowActions={quote => <>
                    <Button variant="secondary" onClick={() => setOpenedQuote(String(quote.id))}>Open</Button>
                    {quote.status === 'sent' && <Button variant="secondary" onClick={() => { setCrudNotice(null); setSharingQuote(String(quote.id)); }}>Share</Button>}
                  </>}
                />
              )}
              {visibleQuotes.filter(q => String(q.id) === sharingQuote && q.status === 'sent').map(quote =>
                <SidePanel key={String(quote.id)} title={'Share quote ' + String(quote.version_num)} onClose={() => setSharingQuote('')}
                  footer={<div className="crm-panel-buttons">
                    {crudNotice && <p role="alert" className="crm-help" style={{flexBasis:'100%'}}>{crudNotice}</p>}
                    <Button variant="secondary" disabled={mintingPortal} onClick={() => void handleMintPortalLink({
                      kind: 'quote_room',
                      label: `Buyer link for quote ${String(quote.version_num)}`,
                      targetObjectSlug: 'quote',
                      targetRecordId: String(quote.id),
                    })}>Create buyer link</Button>
                    <Button variant="secondary" onClick={() => setSharingQuote('')}>Cancel</Button>
                  </div>}>
                  <BuyerLinkAccess days={7}/>
                </SidePanel>)}
              {visibleQuotes.filter(q => String(q.id) === openedQuote).map(q => {
                    const items = Array.isArray(q.line_items) ? q.line_items : [];

                    const quoteCurrency = String(q.currency ?? 'USD');
                    const hasDiscounts = items.some(li => Number(li.discount_bps ?? 0) > 0);
                    return <SidePanel key={String(q.id)} title={'Quote ' + String(q.version_num)} onClose={() => setOpenedQuote('')}>
                      <p className="crm-help">{quoteStateLabel(String(q.status))} · Recipient {String(q.recipient_email || 'Not known')}</p>
                      {!items.length ? <p>No line items available.</p> :
                      <div className="crm-table-wrap crm-open-quote">
                        <table className="crm-table">
                          <thead>
                            <tr>
                              <th>Line item</th>
                              <th style={{ textAlign: 'right' }}>Qty</th>
                              <th style={{ textAlign: 'right' }}>Unit price</th>
                              {hasDiscounts && <th style={{ textAlign: 'right' }}>Discount</th>}
                              <th style={{ textAlign: 'right' }}>Line total</th>
                            </tr>
                          </thead>
                          <tbody>
                            {items.map((li, i) => {
                              const discBps = Number(li.discount_bps ?? 0);
                              const interval = String(li.billing_interval ?? '');
                              return (
                                <tr key={String(li.id ?? i)}>
                                  <td>
                                    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                                      <span>{String(li.name || li.sku || 'Line item')}</span>
                                      {!!li.name && !!li.sku && <small className="crm-help">Product number {String(li.sku)}</small>}
                                      {interval && interval !== 'one_time' && (
                                        <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>
                                          {formatHumanLabel(interval)}
                                        </span>
                                      )}
                                    </span>
                                  </td>
                                  <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {String(li.quantity)}
                                  </td>
                                  <td className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {li.unit_price_cents == null ? '—' : formatCurrencyCents(Number(li.unit_price_cents), quoteCurrency)}
                                  </td>
                                  {hasDiscounts && (
                                    <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                      {discBps > 0 ? (
                                        <span className="crm-pill crm-pill-ok crm-num" style={{ fontSize: '0.6875rem' }}>
                                          −{(discBps / 100).toFixed(1)}%
                                        </span>
                                      ) : (
                                        <span className="crm-dim">-</span>
                                      )}
                                    </td>
                                  )}
                                  <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
                                    {li.line_total_cents == null ? '—' : formatCurrencyCents(Number(li.line_total_cents), quoteCurrency)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        <div className="crm-table-footer">
                          <span className="crm-num">
                            {items.length} line {items.length === 1 ? 'item' : 'items'} · <span className="crm-mono">{quoteCurrency}</span>
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: '0.5rem' }}>
                            <span>Quote total</span>
                            <strong className="crm-num" style={{ color: 'var(--ds-foreground)', fontSize: '0.8125rem' }}>
                              {q.total_cents == null ? 'Total unavailable' : formatCurrencyCents(Number(q.total_cents), quoteCurrency)}
                            </strong>
                          </span>
                        </div>
                      </div>
                      }
                <PricingCounterOfferDrawer
                  quote={q}
                  companyName={related.company?.name ? String(related.company.name) : undefined}
                  onFollowUp={() => {
                    if (emailNotice !== unconfirmedEmail) setEmailNotice(null);
                    setShowComposer(true);
                  }}
                  dealId={recordId}
                  dealTitle={title}
                  defaultBuyerEmail={emailTo || undefined}
                  currentAmountCents={record.amount_cents == null ? undefined : Number(record.amount_cents)}
                  currency={String(record.currency ?? '')}
                />
                    </SidePanel>;
              })}
              <div className="crm-panel-buttons">
                <Button variant={sharedPortal || sharingQuote || openedQuote ? "secondary" : "ink"} onClick={() => setBuildingQuote(true)}>New quote</Button>
                <span className="crm-muted">Review and send each saved quote from its own version.</span>
                {visibleQuotes.some(quote => quote.status === 'draft') && <Link href="/today">Review drafts in Today</Link>}
              </div>

              </>}
            </div>
          )}

          {tab === 'deal_room' && slug === 'deal' && (
            <DealRoomSellerPanel
              dealId={recordId}
              dealTitle={title}
              quotes={quotes}
              primaryContactEmail={emailTo || undefined}
              primaryContactName={
                related.people[0]
                  ? `${String(related.people[0].first_name ?? '')} ${String(related.people[0].last_name ?? '')}`.trim() || undefined
                  : undefined
              }
            />
          )}

          {tab === 'documents' && (
            <div style={{ display: 'grid', gap: '0.875rem' }}>

              <p className="crm-help">Buyer visibility is read-only here. Yes means the file is shared in the buyer room.</p>
              <DataTable label="Files" compactColumns={['title','kind','visibility']} rows={documents} rowId={doc => String(doc.id)}
                message="Upload a file or add an HTTPS link."
                columns={[
                  {id:'title', label:'File', width:'40%', phone:'primary', cell:doc => <span tabIndex={0} className="crm-table-name" title={String(doc.title)}><span>{String(doc.title)}</span>
                    {doc.byte_size != null && <small className="crm-dim block">{Number(doc.byte_size) >= 1024 ** 2
                      ? (Number(doc.byte_size) / 1024 ** 2).toFixed(1) + ' MiB' : Math.ceil(Number(doc.byte_size) / 1024) + ' KiB'}</small>}</span>},
                  {id:'kind', label:'Kind', width:'15.5%', phone:'secondary', cell:doc => DOC_KIND_LABELS[String(doc.doc_kind)] ?? formatHumanLabel(String(doc.doc_kind ?? ''))},
                  {id:'visibility', label:'Buyer can see it', width:'14.5%', phone:'extra', cell:doc =>
                    doc.share_with_buyer_portal == null ? 'Visibility unknown' : doc.share_with_buyer_portal ? 'Yes' : 'No'},
                  {id:'date', label:'Added', phone:'extra', cell:doc => [formatWorkDate(doc.created_at), doc.created_by_name].filter(Boolean).join(', ')},
                ]}
                rowActions={doc => {
                  const address = String(doc.storage_ref ?? '').trim();
                  if (address.startsWith('blob:')) return <FileDownload id={String(doc.id)} title={String(doc.title)}/>;
                  if (URL.canParse(address) && new URL(address).protocol === 'https:') return <a className="crm-btn crm-btn-sm"
                    href={address} target="_blank" rel="noopener noreferrer">Open link</a>;
                  return <span className="crm-dim">File unavailable</span>;
                }}/>
              {!fileOpen && <div className="crm-attach-controls">
                <label className="crm-form-field">Title
                  <input className="crm-input" placeholder="Name of the file" value={docTitle} onChange={event => setDocTitle(event.target.value)}/>
                </label>
                <div className="crm-form-field"><span className="crm-form-label">Kind</span>
                  <CrmSelect ariaLabel="Document kind" value={docKind} options={DOC_KIND_OPTIONS}
                    onChange={value => setDocKind(value as typeof docKind)}/>
                </div>
                <Button variant="secondary" disabled={busy} onClick={() => uploadPicker.current?.click()}><Upload size={14}/>Upload a file</Button>
                <input hidden ref={uploadPicker} type="file" accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.docx,.xlsx"
                  onChange={event => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    setUpload(file);
                    if (!docTitle.trim()) setDocTitle(file.name);
                    setCrudNotice(null);
                    setFileOpen(true);
                  }}/>
                <Button variant="ghost" disabled={busy} onClick={() => {setCrudNotice(null); setFileOpen(true);}}>Add a link</Button>
                <small>Up to 5 MiB each.</small>
              </div>}
              {fileOpen && <RecordPanel title="Add a file" submit="Add file" busy={busy}
                onSubmit={handleAttachDocument} onClose={() => {
                  setFileOpen(false); setUpload(null); setDocTitle(''); setDocRef(''); setDocSharePortal(false);
                }}>
                {crudNotice && <p role="alert">{crudNotice}</p>}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.625rem', alignItems: 'end' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${formId}-doc-title`} className="crm-form-label">Title</label>
                    <input
                      id={`${formId}-doc-title`}
                      className="crm-input"
                      style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem' }}
                      required
                      placeholder="e.g. W-9 2026, Master MSA"
                      value={docTitle}
                      onChange={(e) => setDocTitle(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${formId}-doc-kind`} className="crm-form-label">Kind</label>
                    <CrmSelect
                      id={`${formId}-doc-kind`}
                      ariaLabel="Document kind"
                      size="sm"
                      value={docKind}
                      options={DOC_KIND_OPTIONS}
                      onChange={(val) => setDocKind(val as typeof docKind)}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="crm-form-field">
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <label className="crm-btn crm-btn-sm" style={{ cursor: 'pointer', width:'100%' }}>
                        Choose file
                        <input
                          type="file"
                          accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.docx,.xlsx"
                          style={{ display: 'none' }}
                          disabled={busy}
                          onChange={(e) => {
                            const f = e.target.files?.[0] ?? null;
                            if (f) {
                              setUpload(f);
                              if (!docTitle.trim()) setDocTitle(f.name);
                            }
                            e.target.value = '';
                          }}
                        />
                      </label>
                    </div>
                    {upload && <Button variant="secondary" onClick={() => setUpload(null)}>Remove {upload.name}</Button>}
                    <label htmlFor={`${formId}-doc-ref`} className="crm-form-label">Or paste an address</label>
                    <input
                      id={`${formId}-doc-ref`}
                      className="crm-input crm-mono"
                      style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem' }}
                      required={!upload} disabled={!!upload}
                      type="url"
                      placeholder="https://"
                      value={docRef}
                      onChange={(e) => setDocRef(e.target.value)}
                    />
                    <small>Use an HTTPS address or a file up to 5 MiB.</small>
                  </div>
                </div>
                <div className="crm-runs crm-file-visibility">
                  {slug === 'deal' && <label className="crm-checkbox-label">
                    <input
                      type="checkbox"
                      checked={docSharePortal}
                      onChange={(e) => setDocSharePortal(e.target.checked)}
                    />
                    Show in the buyer room
                  </label>}
                  {slug === 'deal' && docSharePortal && <Notice title="The buyer can see shared files."/>}
                </div>
              </RecordPanel>}
            </div>
          )}

          {tab === 'tasks' && (
            <div className="crm-list-controls">
              <span className="crm-help">{tasks.filter(task => task.status !== 'completed').length} unfinished of {tasks.length}</span>
              <DataTable label="Tasks" compactColumns={['task','owner','due']} rows={tasks} rowId={task => String(task.id)}
                message="Add a task for this record."
                columns={[
                  {id:'task', label:'Task', width:'71%', phone:'primary', cell:task => {
                    const done = task.status === 'completed';
                    const name = String(task.title);
                    return <label className={`crm-record-task ${done ? 'crm-dim' : ''}`}>
                      <Checkbox checked={done} onCheckedChange={() => void toggleTask(task)}
                        aria-label={`Toggle task ${name}`} />
                      <span style={{overflowWrap:'anywhere'}}>{name}</span>
                      {task.priority === 'urgent' && !done && <Badge tone="warn">Urgent</Badge>}
                    </label>;
                  }},
                  {id:'owner', label:'Owner', width:'16%', phone:'secondary', cell:task => <><Initials name={recordOwnerLabel(task.assignee_id, task.assignee_name)}/>{recordOwnerLabel(task.assignee_id, task.assignee_name)}</>},
                  {id:'due', label:'Due', phone:'state', cell:task => task.status !== 'completed' && typeof task.due_at === 'string' && Date.parse(task.due_at) < Date.now()
                    ? <span className="crm-job-failed">Overdue · {formatWorkDate(task.due_at)}</span>
                    : formatWorkDate(task.due_at)},
                ]}/>
              <form onSubmit={handleAddTask} className="crm-record-task-entry">
                <input
                  className="crm-input"
                  ref={taskTitleInput} aria-label="Task title"
                  placeholder={`Add a task for this ${slug === 'deal' ? 'deal' : 'record'}`}
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={!newTaskTitle.trim()}>Add task</Button>
              </form>
            </div>
          )}

          {tab === 'history' && (
            <Changes history={history} activities={activities} currency={String(record.currency ?? '')}/>
          )}
          {healthOpen && slug === 'person' && <SidePanel title={title} onClose={() => setHealthOpen(false)}
            footer={<Button variant="secondary" onClick={() => setHealthOpen(false)}>Close</Button>}>
            <RelationshipHealthCard objectSlug={slug} recordId={recordId}
              initialScore={initialContext.relationship ?? null} fallbackBreakdown={relationshipBreakdown}/>
            <Button variant="secondary" onClick={() => {setHealthOpen(false); changeTab('timeline');}}>Open record</Button>
          </SidePanel>}
          {signalsOpen && <SidePanel title={'Signals for ' + title} onClose={() => setSignalsOpen(false)}
            footer={<div className="crm-panel-buttons"><div ref={setSignalFooter}/><Button variant="secondary" onClick={() => setSignalsOpen(false)}>Close</Button></div>}>
          <div className="crm-signals">

          {slug === 'deal' && (() => {
            const dealHealth = computeDealHealthScore({
              title,
              stageSlug: String(record.stage_slug ?? ''),
              status: String(record.status ?? 'open'),
              amountCents: Number(record.amount_cents ?? 0),
              closeDate: record.close_date ? String(record.close_date) : null,
              daysInStage: Number(record.days_in_stage ?? 0),
              rottingDays: Number(record.rotting_days ?? 14),
              isRotting: typeof record.is_rotting === 'boolean' ? record.is_rotting : undefined,
              committeeCount: related.people.length,
              recentActivityCount: activities.length,
              latestActivityAt: activities[0]?.occurred_at ? String(activities[0].occurred_at) : null,
              quotesCount: quotes.length,
              intentMemoryCount: memories.filter((m) => String(m.category ?? '') === 'enrichment').length,
              openTasksCount: tasks.filter((t) => String(t.status ?? '') !== 'completed').length,
            });
            return (
              <section
                className="crm-inspector-section"
                aria-label="Deal health and coaching brief"
                style={{ gap: '0.75rem', padding: '0.875rem 1rem' }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                      <Brain size={15} /> Deal health
                    </strong>
                    <span>{dealHealth.label} · {dealHealth.topCue}</span>
                  </div>
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    onClick={() =>
                      dispatchRevenueAgentAsk({
                        question: dealHealth.agentPrompt,
                        routeContext: `/records/deal/${recordId}`,
                        recordObjectSlug: 'deal',
                        recordId,
                        recordTitle: title,
                      })
                    }
                  >
                     Ask Assistant
                  </button>
                </div>

                <Disclosure summary={<>How the score was calculated ({dealHealth.score}/100)</>}>
                  {dealHealth.dimensions.map(dim => <p key={dim.key}>{dim.label} · {dim.detail}</p>)}
                </Disclosure>
                <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', color: 'var(--ds-muted)' }}>
                  {dealHealth.recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              </section>
            );
          })()}
          {/* 4. Living GTM Journey & Signal Brief + Account Signals */}
          {!isCustom && (
            <div className="crm-inspector-section">
              <AccountSignalBriefCard
                objectSlug={slug}
                recordId={recordId}
                footer={signalFooter}
                refreshCommerce={() => setSignalRefresh(value => value + 1)}
                relationship={(slug === 'company' || slug === 'person' || slug === 'deal') && isSectionVisible('relationship_health') &&
                  <RelationshipHealthCard objectSlug={slug} recordId={recordId}
                    initialScore={initialContext.relationship ?? null} fallbackBreakdown={relationshipBreakdown}/>}
                commerce={isSectionVisible('estate_signals') ? (expanded, warning) =>
                  <EstateSignalsCard warning={warning} expanded={expanded} key={signalRefresh} objectSlug={slug} recordId={recordId} initialSignals={signalRefresh ? null : initialEstateSignals} /> : undefined}
                companyAction={slug === 'company' && isSectionVisible('institutional_memory') && <>
                  <Button variant="secondary" disabled={busy} onClick={() => void handleWaterfallEnrich()}>Fill in company details</Button>
                  {enrichNotice && <p role="status">{enrichNotice}</p>}
                </>}
                onLanePromoted={(lane) => {
                  setRecord((prev) => ({
                    ...prev,
                    custom_fields: {
                      ...((prev.custom_fields as Record<string, unknown> | undefined) ?? {}),
                      gtm_motion_lane: lane,
                      gtm_promoted: true,
                    },
                  }));
                }}
              />
            </div>
          )}

          </div>
          </SidePanel>}
          </section>
          {slug === 'person' && <aside className="crm-record-about" aria-label="About this person">
            <section className="crm-card">
              <div className="crm-section-head"><h2>About</h2><Button variant="secondary" size="sm" onClick={() => setEditOpen(true)}>Edit</Button></div>
              <dl className="crm-plain-facts">
                <dt>Company</dt><dd>{related.company ? <Link href={`/records/company/${encodeURIComponent(String(related.company.id))}`}>{String(related.company.name)}</Link> : 'None linked'}</dd>
                <dt>Title</dt><dd>{String(record.title || 'Not known')}</dd>
                <dt>Phone</dt><dd>{personPhoneValue || 'Not known'}</dd>
                {personLinkedinHref && (
                  <>
                    <dt>LinkedIn</dt>
                    <dd>
                      <a href={personLinkedinHref} target="_blank" rel="noreferrer">
                        {personLinkedinHref.replace(/^https?:\/\/(www\.)?/i, '')}
                      </a>
                    </dd>
                  </>
                )}
                {!record.primary_email_norm && <><dt>Email</dt><dd>Not known</dd></>}
                <dt>May we email?</dt><dd>{consentKey === 'granted' ? <span className="crm-result-ok">Allowed</span> : formatHumanLabel(consentRaw, 'Not known')}</dd>
                <dt>Came from</dt><dd>{formatHumanLabel(String(record.origin_bucket ?? (record.custom_fields as Record<string,unknown>)?.origin_bucket ?? record.source ?? ''),'Not known')}</dd>
              </dl>
              <div style={{ display: 'grid', gap: '0.625rem', marginTop: '0.75rem' }}>
                <MultiValueChipEditor
                  mode="emails"
                  label="Emails"
                  emails={parseEmailsFromRecord(record.primary_email_norm, record.emails_json).emails}
                  primaryEmail={parseEmailsFromRecord(record.primary_email_norm, record.emails_json).primary}
                  consentWithdrawn={consentKey === 'withdrawn'}
                  disabled={chipSaving}
                  error={chipError}
                  onChange={({ primaryEmail, emails }) => {
                    void persistChipPatch({
                      primary_email_norm: primaryEmail,
                      emails_json: emails,
                    });
                  }}
                />
                <MultiValueChipEditor
                  mode="phones"
                  label="Phones"
                  phones={parsePhonesFromRecord(record.phones_json, personPhoneValue)}
                  disabled={chipSaving}
                  onChange={(nextPhones: PhoneChipItem[]) => {
                    void persistChipPatch({ phones_json: nextPhones });
                  }}
                />
                <MultiValueChipEditor
                  mode="tags"
                  label="Tags"
                  tags={parseTagsFromRecord(record.custom_fields)}
                  disabled={chipSaving}
                  onChange={(nextTags) => {
                    const prevCf =
                      record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
                        ? (record.custom_fields as Record<string, unknown>)
                        : {};
                    void persistChipPatch({
                      custom_fields: { ...prevCf, tags: nextTags },
                    });
                  }}
                />
              </div>
            </section>
            <section className="crm-card">
              <div className="crm-section-head"><h2>How warm</h2>
                <button className="crm-btn crm-btn-ghost crm-btn-sm" disabled={!isSectionVisible('relationship_health')}
                  aria-label="See relationship details" onClick={() => setHealthOpen(true)}>
                  {warmthBandForPinned === 'strong' ? <span className="crm-result-ok">Warm</span> : formatHumanLabel(warmthBandForPinned, 'Not known')}
                </button>
              </div>
              <dl className="crm-plain-facts">
                <dt>Last reply</dt><dd>{formatWorkDate(activities.find(item => item.direction === 'inbound')?.occurred_at).replace(/^[-—]$/, 'Not known')}</dd>
                <dt>Answers within</dt><dd>{initialContext.relationship?.median_reply_hours == null ? 'Not known' : `${initialContext.relationship.median_reply_hours} hours (median)`}</dd>
                <dt>Best introducer</dt><dd>{initialContext.relationship?.strongest_actor_id ? recordOwnerLabel(initialContext.relationship.strongest_actor_id, undefined) : 'Not known'}</dd>
              </dl>
            </section>
            {isSectionVisible('institutional_memory') && <section className="crm-card">
              <h2>Remember</h2>{memories.length ? <p>{String(memories[0]?.summary ?? 'Not known')}</p> : memoryStatus}
            </section>}
          </aside>}
          </div>
      <div hidden={!isCustom && tab !== 'details'}>
        <div
        className="crm-360-doc-grid"
        style={{ '--crm-inspector-w': `${inspectorWidth}px` } as CSSProperties}
      >
        <div className="crm-360-doc-main">
          {/* 1. Details / Properties */}
          {isSectionVisible('properties') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                  {isCustom ? 'Schema fields' : 'Details'}
                </h2>
              </div>
              <dl className="crm-dl">
                  {secondaryProps.map((prop) => (
                    <div key={prop.key} style={{ display: 'contents' }}>
                      <dt>{prop.label}</dt>
                      <dd className={prop.valueClass} style={prop.valueStyle} title={prop.titleAttr}>
                        {prop.value}
                      </dd>
                    </div>
                  ))}
              </dl>
              {slug !== 'person' && !isCustom && (
                <div style={{ marginTop: '0.75rem' }}>
                  <MultiValueChipEditor
                    mode="tags"
                    label="Tags"
                    tags={parseTagsFromRecord(record.custom_fields)}
                    disabled={chipSaving}
                    error={chipError}
                    onChange={(nextTags) => {
                      const prevCf =
                        record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
                          ? (record.custom_fields as Record<string, unknown>)
                          : {};
                      void persistChipPatch({
                        custom_fields: { ...prevCf, tags: nextTags },
                      });
                    }}
                  />
                </div>
              )}
              <Disclosure summary="For developers">Record ID · {recordId}</Disclosure>
            </section>
          )}
          {/* 3. Related Records: Company / Buying Committee / Related Deals / Linked Records */}
          {related.company && isSectionVisible('company') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Company</h2>
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                  + Link
                </button>
              </div>
              <div style={{ display: 'grid', gap: '0.1875rem' }}>
                <Link
                  href={`/records/company/${String(related.company.id)}`}
                  style={{ fontWeight: 600, fontSize: '0.875rem', textDecoration: 'none' }}
                >
                  {String(related.company.name)}
                </Link>
                <div className="crm-dim crm-mono">
                  {String(related.company.domain_norm ?? 'No domain')} · {String(related.company.industry ?? 'B2B')}
                </div>
              </div>
            </section>
          )}

          {(slug === 'deal' || related.people.length > 0) &&
            isSectionVisible(slug === 'deal' ? 'buying_committee' : 'people') && (
              <section className="crm-inspector-section">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <h2
                    style={{
                      margin: 0,
                      fontSize: '0.875rem',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.375rem',
                    }}
                  >
                    <Users size={14} />
                    {slug === 'deal' ? 'Buying Committee' : 'People'}
                  </h2>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                    <span className="crm-dim crm-mono">{related.people.length}</span>
                    <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                      + Link
                    </button>
                  </div>
                </div>
                {related.people.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                    No stakeholders linked yet.
                  </p>
                ) : (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    {related.people.map((p, idx) => {
                      const role = p.committee_role ? String(p.committee_role) : '';
                      const linkId = p.link_id ? String(p.link_id) : '';
                      return (
                        <div
                          key={String(p.id)}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.5rem',
                            paddingTop: idx > 0 ? '0.5rem' : 0,
                            borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <Link
                              href={`/records/person/${String(p.id)}`}
                              style={{ fontWeight: 600, fontSize: '0.8125rem', textDecoration: 'none' }}
                            >
                              {recordDisplayTitle('person', p)}
                            </Link>
                            <div className="crm-dim">{String(p.title ?? p.primary_email_norm ?? '')}</div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem', flexShrink: 0 }}>
                            {Boolean(role) && (
                              <span >{formatHumanLabel(role)}</span>
                            )}
                            {Boolean(linkId) && (
                              <button
                                type="button"
                                className="crm-btn crm-btn-ghost crm-btn-sm"
                                style={{ padding: '0.125rem 0.25rem' }}
                                title="Unlink stakeholder"
                                aria-label={`Unlink ${recordDisplayTitle('person', p)}`}
                                onClick={() => handleUnlinkStakeholder(linkId, String(p.id))}
                              >
                                <X size={12} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

          {related.deals.length > 0 && isSectionVisible('deals') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Related Deals</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span className="crm-dim crm-mono">{related.deals.length}</span>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                    + Link
                  </button>
                </div>
              </div>
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                {related.deals.map((d, idx) => (
                  <div
                    key={String(d.id)}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '0.5rem',
                      paddingTop: idx > 0 ? '0.5rem' : 0,
                      borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                    }}
                  >
                    <Link
                      href={`/records/deal/${String(d.id)}`}
                      style={{ fontWeight: 500, textDecoration: 'none', fontSize: '0.8125rem' }}
                    >
                      {String(d.title)}
                    </Link>
                    <span className="crm-num" style={{ fontSize: '0.8125rem', fontWeight: 600 }}>
                      {d.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(d.amount_cents), String(d.currency ?? ''))}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {isCustom && isSectionVisible('linked_records') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Linked Records</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span className="crm-dim crm-mono">{links.length}</span>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                    + Link
                  </button>
                </div>
              </div>
              {links.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  No linked records yet.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {links.map((l, idx) => {
                    const isSource = String(l.source_record_id) === recordId;
                    const peerSlug = String(isSource ? l.target_object_slug : l.source_object_slug);
                    const peerId = String(isSource ? l.target_record_id : l.source_record_id);
                    return (
                      <div
                        key={String(l.id)}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '0.5rem',
                          paddingTop: idx > 0 ? '0.5rem' : 0,
                          borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                        }}
                      >
                        <Link
                          href={`/records/${peerSlug}/${peerId}`}
                          style={{ fontSize: '0.8125rem', fontWeight: 500, textDecoration: 'none' }}
                        >
                          {formatHumanLabel(peerSlug)} · <span className="crm-mono">{peerId.slice(0, 8)}</span>
                        </Link>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.125rem 0.25rem' }}
                          aria-label="Remove link"
                          onClick={() => handleUnlinkStakeholder(String(l.id), peerId)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

        </div>
        {/* Center interactive vertical resize handle */}
        <div
          className="crm-360-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize details panel"
          aria-valuemin={INSPECTOR_MIN_WIDTH}
          aria-valuemax={INSPECTOR_MAX_WIDTH}
          aria-valuenow={inspectorWidth}
          tabIndex={0}
          title="Drag to resize details panel (double-click to reset)"
          data-dragging={resizingInspector ? 'true' : undefined}
          onPointerDown={handleResizerPointerDown}
          onKeyDown={handleResizerKeyDown}
          onDoubleClick={handleResizerDoubleClick}
        />

        {/* Right Hairline Inspector: flat hairline-separated Details & Intelligence */}
        <aside className="crm-360-inspector" aria-label="Details and intelligence">
          {/* 5. Meeting Prep */}
          {!isCustom && isSectionVisible('meeting_prep') && (
            <div className="crm-inspector-section">
              <MeetingPrepPanel
                companyName={slug === 'company' ? title : undefined}
                objectSlug={slug}
                recordId={recordId}
                compact={true}
                initialPreps={initialContext.meetingPreps}
              />
            </div>
          )}

          {/* 6. Memory + collapsed Transcript extract disclosure */}
          {!isCustom && isSectionVisible('institutional_memory') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2
                  style={{
                    margin: 0,
                    fontSize: '0.875rem',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.375rem',
                  }}
                >
                  <Brain size={14} /> Memory
                </h2>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={busy}
                  onClick={handleWaterfallEnrich}
                >
                   Enrich
                </button>
              </div>
              {enrichNotice && (
                <div className="crm-dim" style={{ fontSize: '0.75rem', color: 'var(--ds-success)' }}>
                  {enrichNotice}
                </div>
              )}
              {memoryRead !== 'ready' && !memories.length ? memoryStatus : memories.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  Track objections, pricing concessions, competitors, and AI enrichments so every rep and agent starts informed.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {memories.slice(0, 6).map((m, idx) => (
                    <div
                      key={String(m.id)}
                      style={{
                        paddingTop: idx > 0 ? '0.5rem' : 0,
                        borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                        display: 'grid',
                        gap: '0.25rem',
                      }}
                    >
                      <span className="crm-pill crm-mono" style={{ width: 'fit-content', fontSize: '0.6875rem' }}>
                        {formatHumanLabel(String(m.category))}
                      </span>
                      <span style={{ fontSize: '0.8125rem' }}>{String(m.summary)}</span>
                    </div>
                  ))}
                </div>
              )}
              <Button variant="secondary" onClick={() => {setCrudNotice(null); setFactOpen(true);}}>Add a team fact</Button>
              {factOpen && <RecordPanel title={`Remember something about ${title}`} submit="Save for the team" busy={busy} blocked={!memSummary.trim()}
                onSubmit={handleAddMemory} onClose={() => {setMemSummary(''); setFactOpen(false);}}>
                <div><span className="font-medium">Shared fact</span><div className="crm-help">{title} · Visible to the team</div></div>
                {crudNotice && <p role="alert">{crudNotice}</p>}
                <label className="crm-form-field">What to remember
                  <textarea className="crm-textarea" rows={5} value={memSummary}
                    onChange={event => setMemSummary(event.target.value)} />
                </label>
                <div><span className="font-medium">Source</span><div className="crm-help">Entered by you</div></div>
                <p className="crm-help">Use Assistant memory for your own writing preferences.</p>
                <Disclosure summary="More"><CrmSelect ariaLabel="Memory category" size="sm" value={memCategory}
                    options={MEMORY_CATEGORY_OPTIONS} onChange={val => setMemCategory(val as typeof memCategory)} /></Disclosure>
              </RecordPanel>}
            </section>
          )}

          {!isCustom && isSectionVisible('transcript_extract') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Transcript → CRM</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  {transcriptOpen && <span className="crm-dim">Draft updates</span>}
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    aria-expanded={transcriptOpen}
                    onClick={() => setTranscriptOpen((prev) => !prev)}
                  >
                    {transcriptOpen ? (
                      <>
                        <ChevronUp size={13} /> Hide
                      </>
                    ) : (
                      <>
                        <ChevronDown size={13} /> Paste notes
                      </>
                    )}
                  </button>
                </div>
              </div>
              {transcriptOpen && (
                <form onSubmit={handleIngestTranscript} style={{ display: 'grid', gap: '0.625rem' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${formId}-transcript`} className="crm-form-label">Call notes or transcript</label>
                    <textarea
                      id={`${formId}-transcript`}
                      className="crm-textarea"
                      style={{ minHeight: '4.75rem', fontSize: '0.8125rem' }}
                      placeholder="Paste call notes (e.g. 'Buyer ready for $48k Net-30 quote.')"
                      value={transcriptText}
                      onChange={(e) => setTranscriptText(e.target.value)}
                    />
                  </div>
                  {proposals.length > 0 && (
                    <div className="crm-approval-callout" style={{ padding: '0.625rem 0.75rem', fontSize: '0.75rem' }}>
                      <strong style={{ color: 'var(--ds-warning)' }}>Draft updates queued</strong>
                      {proposals.map((p, idx) => (
                        <div key={idx}>
                          <strong>{p.headline}</strong> - {p.rationale}
                        </div>
                      ))}
                    </div>
                  )}
                  <button type="submit" className="crm-btn crm-btn-sm" disabled={busy || !transcriptText.trim()}>
                    Extract &amp; draft updates
                  </button>
                </form>
              )}
            </section>
          )}
        </aside>
        </div>
      </div>

      {showComposer && <RecordPanel title="New email" cancelLabel="Discard" busy={busy}
        footerChanged={Boolean(emailTemplate)}
        footerControl={emailTemplates.length > 0 && <CrmSelect size="sm" className="crm-email-template" ariaLabel="Email template" value={emailTemplate}
          placeholder="Choose a template" options={emailTemplates.map(template => ({value:template.slug,label:template.name}))}
          onChange={insertEmailTemplate} disabled={Boolean(retainedEmail) || busy}/>} submit={initialContext.source === 'preview' ? 'Test email' : 'Send'}
        blocked={Boolean(retainedEmail) || unresolvedEmailFields.length > 0}
        onSubmit={handleSendInlineEmail} onClose={() => {
          setShowComposer(false);
          if (!retainedEmail) {
            setEmailBody('');
            setEmailSubject('');
            setEmailTemplate('');
            emailDraftIdemRef.current = rotateDraftIdempotencyState('rec360');
          }
        }}>
        {initialContext.source === 'preview' && <p>Sample data. No email will be sent.</p>}
        {emailTemplatesUnavailable && <p role="status">Templates could not load. You can still write your email.</p>}
                  <div className="crm-runs">
                    <div className="crm-form-field">
                      <label htmlFor={`${formId}-email-to`} className="crm-form-label">To</label>
                      <input
                        list={formId + '-recipients'}
                        id={`${formId}-email-to`}
                        className="crm-input crm-recipient"
                        type="email"
                        required
                        placeholder="Email address"
                        value={emailTo}
                        readOnly={Boolean(retainedEmail) || busy}
                        onChange={(e) => setEmailTo(e.target.value)}
                      />
                      <datalist id={formId + '-recipients'}>{(slug === 'person' ? [record] : related.people).filter(person => person.primary_email_norm).map(person =>
                        <option key={String(person.id)} value={String(person.primary_email_norm)}>{[person.first_name,person.last_name].filter(Boolean).join(' ')}</option>)}</datalist>
                    </div>
                    <div className="crm-form-field">
                      <label htmlFor={`${formId}-email-subject`} className="crm-form-label">Subject</label>
                      <input
                        id={`${formId}-email-subject`}
                        className="crm-input"
                        required
                        placeholder="Subject line"
                        value={emailSubject}
                        readOnly={Boolean(retainedEmail) || busy}
                        onChange={(e) => setEmailSubject(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={`${formId}-email-body`} className="crm-form-label">Message</label>
                    <textarea
                      id={`${formId}-email-body`}
                      className="crm-textarea"
                      required
                      placeholder="Write your 1:1 follow-up..."
                      value={emailBody}
                      readOnly={Boolean(retainedEmail) || busy}
                      onChange={(e) => setEmailBody(e.target.value)}
                      onKeyDown={(e) => {
                        if (!isPrimarySubmitKeydown(e)) return;
                        e.preventDefault();
                        if (busy || Boolean(retainedEmail) || unresolvedEmailFields.length > 0) return;
                        e.currentTarget.form?.requestSubmit();
                      }}
                    />
                  </div>
        <div className="crm-section-head crm-email-notice">{(() => {
          const people = slug === 'person' ? [record] : related.people;
          const consent = emailConsent(people,emailTo);
          const match = people.find(person => String(person.primary_email_norm).toLowerCase() === emailTo.trim().toLowerCase());
          const name = recipientName(people, emailTo) || 'the recipient';
          return <>
            {consent === 'Allows email' ? <span className="crm-muted crm-result-ok">{String(match?.first_name || emailTo)} allows email</span> : <span>{consent}</span>}
            <span className="crm-muted">{initialContext.source === 'preview'
              ? `Would send to ${name} and record this email in History.`
              : `Sends to ${name} and records this email in History.`}</span>
          </>;
        })()}
        </div>
        {unresolvedEmailFields.length > 0 && <p role="status">Fill in the remaining template fields before sending.</p>}
        {retainedEmail && <EmailRetry recipient={retainedEmail.to_email} subject={retainedEmail.subject} busy={busy}
          historyHref={`/records/${encodeURIComponent(slug)}/${encodeURIComponent(recordId)}`} onConfirm={() => handleSendInlineEmail()} />}
        {emailNotice && emailNotice !== unconfirmedEmail && <p role="alert">{emailNotice}</p>}
      </RecordPanel>}
      {logOpen && <RecordPanel title={noteKind === 'call' ? `Log a call with ${title}` : `Log activity with ${title}`} busy={busy} submit="Save"
        onSubmit={handleLogActivity} onClose={() => {setLogOpen(false); setNoteSummary(''); setNoteBody('');}}>
                  <Tabs value={noteKind} onValueChange={val => setNoteKind(val as 'note' | 'call' | 'meeting')}>
                    <TabsList aria-label="Activity type">
                      {ACTIVITY_KIND_OPTIONS.map(option => <TabsTrigger key={option.value} value={option.value}>{option.label}</TabsTrigger>)}
                    </TabsList>
                  </Tabs>
        <div className="crm-form-field">
          <label className="crm-form-label" htmlFor={formId + "-summary"}>Summary</label>
          <input className="crm-input" id={formId + "-summary"} aria-label="Activity summary"
            required placeholder="Summary" value={noteSummary} onChange={e => setNoteSummary(e.target.value)} />
        </div>
        <div className="crm-form-field">
          <label className="crm-form-label" htmlFor={formId + "-details"}>Details</label>
          <textarea id={formId + "-details"} className="crm-textarea" aria-label="Activity details"
            value={noteBody} onChange={e => setNoteBody(e.target.value)}
            onKeyDown={(e) => {
              if (!isPrimarySubmitKeydown(e)) return;
              e.preventDefault();
              if (busy) return;
              e.currentTarget.form?.requestSubmit();
            }} />
          <small>Optional</small>
        </div>
        {crudNotice && <p role="alert">{crudNotice}</p>}
      </RecordPanel>}
      {newDeal && <CreateRecordDialog open initialObjectSlug="deal" initialCompany={{id: recordId, name: title}}
        defaultOpenRecord onClose={() => setNewDeal(false)} />}
      <EditRecordDialog
        open={editOpen}
        slug={slug}
        objectMeta={object}
        record={record}
        onClose={() => setEditOpen(false)}
        onSaved={(updated) => {
          setRecord(updated);
          setCrudNotice(initialContext.source === 'preview' ? 'Sample updated for this session.' : 'Saved changes.');
        }}
      />

      <LinkRecordDialog
        open={linkOpen}
        slug={slug}
        recordId={recordId}
        recordTitle={title}
        currentCompany={slug === 'person' ? related.company : undefined}
        onCompanyUnlinked={() => {
          setRelated(prev => ({...prev, company:null}));
          setRecord(prev => ({...prev, company_id:null}));
          setCrudNotice('Company unlinked. Both records are available.');
        }}
        onClose={() => setLinkOpen(false)}
        onLinked={({ kind, target, role, linkId }) => {
          if (kind === 'deal_stakeholder') {
            setRelated((prev) => ({
              ...prev,
              people: [
                { ...target, committee_role: role, link_id: linkId },
                ...prev.people.filter((p) => String(p.id) !== String(target.id)),
              ],
            }));
          } else if (kind === 'person_company') {
            setRelated((prev) => ({ ...prev, company: target }));
            setRecord(prev => ({...prev, company_id:target.id}));
          } else if (kind === 'company_person') {
            setRelated((prev) => ({
              ...prev,
              people: [target, ...prev.people.filter((p) => String(p.id) !== String(target.id))],
            }));
          } else if (kind === 'company_deal' || kind === 'person_deal') {
            setRelated((prev) => ({
              ...prev,
              deals: [target, ...prev.deals.filter((d) => String(d.id) !== String(target.id))],
            }));
          } else if (kind === 'custom_link' && linkId) {
            setLinks((prev) => [
              {
                id: linkId,
                relation_slug: 'related_record',
                source_object_slug: slug,
                source_record_id: recordId,
                target_object_slug: String(target.title ? 'deal' : target.primary_email_norm ? 'person' : 'company'),
                target_record_id: String(target.id),
              },
              ...prev,
            ]);
          }
          setCrudNotice('Record linked.');
        }}
      />

      <Dialog open={archiveOpen} onOpenChange={open => {if (!archiving) setArchiveOpen(open);}}>
        <DialogContent onCloseAutoFocus={event => {event.preventDefault(); menuRef.current?.querySelector('button')?.focus();}}>
          <DialogTitle>Archive {title}?</DialogTitle>
          <DialogDescription>This removes the record from active lists. Its history stays available.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" disabled={archiving} onClick={() => setArchiveOpen(false)}>Cancel</Button>
            <Button variant="ink" disabled={archiving} onClick={handleArchiveRecord}>{archiving ? 'Archiving…' : 'Archive record'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <RecordLayoutEditorDrawer
        open={layoutOpen}
        objectSlug={slug}
        initialLayout={recordLayout}
        onClose={() => setLayoutOpen(false)}
        onSaved={(next) => {
          setRecordLayout(next);
          setLayoutOpen(false);
        }}
      />
      {slug === 'deal' && (
        <DealTransferPipelineDialog
          open={transferOpen}
          dealId={recordId}
          dealTitle={title}
          currentPipelineSlug={String(record.pipeline_slug ?? 'sales')}
          currentStageSlug={String(record.stage_slug ?? 'qualification')}
          onClose={() => setTransferOpen(false)}
          onTransferred={(res) => {
            setRecord((prev) => ({
              ...prev,
              pipeline_slug: res.to_pipeline_slug,
              stage_slug: res.to_stage_slug,
            }));
            setTransferOpen(false);
            router.refresh();
          }}
        />
      )}
      {slug === 'deal' && (
        <DealOutcomeDialog
          open={outcomeOpen}
          dealId={recordId}
          dealTitle={title}
          amount={record.amount_cents == null ? undefined : formatCurrencyCents(Number(record.amount_cents), String(record.currency ?? ''))}
          defaultOutcome={closedDealOutcome ?? 'lost'}
          closedOutcome={closedDealOutcome}
          existingCustomFields={(record.custom_fields as Record<string, unknown> | undefined) ?? undefined}
          onClose={() => setOutcomeOpen(false)}
          onRecorded={(res) => {
            setRecord((prev) => ({
              ...prev,
              custom_fields: {
                ...((prev.custom_fields as Record<string, unknown> | undefined) ?? {}),
                deal_outcome: res.deal_outcome,
                origin_bucket: res.origin_bucket,
                reason_for_loss: res.reason_for_loss,
                win_reason: res.win_reason,
                competitor: res.competitor,
                time_in_motion_days: res.time_in_motion_days,
                outcome_recorded_at: res.recorded_at,
              },
            }));
            setCrudNotice(res.deal_outcome === 'won' ? 'Recorded a win.' : 'Recorded a loss.');
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function matchingRecipients(people: Record<string, unknown>[], address: string) {
  return people.filter(person => address.trim() &&
    String(person.primary_email_norm ?? '').toLowerCase() === address.trim().toLowerCase());
}

function quoteRecipient(people: Record<string, unknown>[], address: string) {
  const name = recipientName(people, address);
  return name === address.trim() ? name : name + ' · ' + address.trim();
}

export function recipientName(people: Record<string, unknown>[], address: string) {
  const matches = matchingRecipients(people, address);
  const person = matches.length === 1 ? matches[0] : null;
  return [person?.first_name, person?.last_name].filter(Boolean).join(' ') || address.trim();
}

export function emailConsent(people: Record<string, unknown>[], address: string) {
  const matches = matchingRecipients(people, address);
  const state = matches.length === 1 ? matches[0]?.consent_state : null;
  if (state === 'granted') return 'Allows email';
  if (state === 'withdrawn') return 'Opted out';
  return 'Permission unknown for this address';
}
