'use client';

import { ownerDisplay } from '@/lib/owner-display';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { ReceiptAuditSection } from '@archwayai/ui/decision';
import {
  Archive,
  ArrowLeft,
  ArrowRightLeft,
  Brain,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Flag,
  FolderOpen,
  Handshake,
  History,
  LayoutGrid,
  Link2,
  Lock,
  Mail,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  Send,
  Share2,
  Star,
  Users,
  Wand2,
  X,
  MessageSquare,
} from 'lucide-react';
import {
  isFavoriteRecord,
  toggleFavoriteRecord,
} from '@/lib/favorites';
import {
  formatCurrencyCents,
  formatHumanLabel,
  formatRelativeTime,
  formatShortDate,
  recordDisplayTitle,
} from '@/lib/format';
import { computeDealHealthScore } from '@/lib/deal-health';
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
import { DealOutcomeDialog, resolveClosedDealOutcome } from './DealOutcomeDialog';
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
  { value: 'note', label: 'Note' },
  { value: 'call', label: 'Call' },
  { value: 'meeting', label: 'Meeting' },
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

function clampInspectorWidth(width: number): number {
  return Math.min(INSPECTOR_MAX_WIDTH, Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)));
}

function indefiniteArticle(phrase: string): string {
  return /^[aeiou]/i.test(phrase.trim()) ? 'an' : 'a';
}

function formatCustomFieldValue(field: Record<string, unknown>, val: unknown): string {
  if (val === undefined || val === null || val === '') return '—';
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

function buildRecordNarrative({
  slug,
  isCustom,
  title,
  object,
  record,
  related,
  links,
  activities,
  quotes,
  tasks,
  relationship,
  relationshipBreakdown,
  customFields,
  customValues,
}: {
  slug: string;
  isCustom: boolean;
  title: string;
  object: Record<string, unknown>;
  record: Record<string, unknown>;
  related: RecordContextData['related'];
  links: Array<Record<string, unknown>>;
  activities: Array<Record<string, unknown>>;
  quotes: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  relationship: RelationshipScoreData | null | undefined;
  relationshipBreakdown: { score: number; band: string } | null;
  customFields: Array<Record<string, unknown>>;
  customValues: Record<string, unknown>;
}): string {
  const latestHeadline = activities[0]?.summary ? String(activities[0].summary).trim() : '';

  if (slug === 'deal') {
    const stageLabel = formatHumanLabel(String(record.stage_slug ?? 'open'));
    const status = String(record.status ?? 'open').toLowerCase();
    const amount = formatCurrencyCents(Number(record.amount_cents ?? 0), String(record.currency ?? 'USD'));
    const probPct = Math.round(Number(record.probability_bps ?? 0) / 100);
    const daysRaw = record.days_in_stage;
    const daysNum =
      typeof daysRaw === 'number' || (typeof daysRaw === 'string' && daysRaw.trim() !== '')
        ? Number(daysRaw)
        : null;
    const companyName = related.company?.name
      ? String(related.company.name)
      : record.company_name
        ? String(record.company_name)
        : '';
    const isRotting = Boolean(record.is_rotting);
    const committeeCount = related.people.length;

    const statusLead =
      status === 'won' || String(record.stage_slug ?? '') === 'closed_won'
        ? 'Closed-won'
        : status === 'lost' || String(record.stage_slug ?? '') === 'closed_lost'
          ? 'Closed-lost'
          : 'Active';
    const stageDetails = [
      `${probPct}% probability`,
      daysNum !== null && Number.isFinite(daysNum) ? `${daysNum}d in stage` : null,
      isRotting ? 'aging past SLA' : null,
    ]
      .filter(Boolean)
      .join(', ');

    const sentence1 = `${statusLead} ${amount} ${companyName ? `opportunity with ${companyName}` : 'opportunity'} in ${stageLabel} (${stageDetails}).`;
    const committeePart =
      committeeCount > 0
        ? `${committeeCount} buying committee ${committeeCount === 1 ? 'stakeholder' : 'stakeholders'} linked`
        : 'No buying committee stakeholders linked yet';
    const activityPart = latestHeadline
      ? `; latest activity: "${latestHeadline}"`
      : quotes.length > 0
        ? `; ${quotes.length} ${quotes.length === 1 ? 'quote' : 'quotes'} on file`
        : '; no timeline activity logged yet';

    return `${sentence1} ${committeePart}${activityPart}.`;
  }

  if (slug === 'person') {
    const personTitle = record.title ? String(record.title).trim() : '';
    const companyName = related.company?.name ? String(related.company.name).trim() : '';
    const warmthScore =
      relationship?.score ??
      relationshipBreakdown?.score ??
      (typeof record.relationship_score === 'number' ? record.relationship_score : null);
    const warmthBand = relationship?.tier ?? relationshipBreakdown?.band ?? null;
    const openDealsCount = related.deals.filter((d) => String(d.status ?? 'open') === 'open').length;

    let identityPart: string;
    if (personTitle && companyName) {
      identityPart = `${title} is ${personTitle} at ${companyName}`;
    } else if (personTitle) {
      identityPart = `${title} is ${personTitle}`;
    } else if (companyName) {
      identityPart = `${title} is a contact at ${companyName}`;
    } else {
      identityPart = `${title} is tracked as a workspace contact`;
    }

    const warmthClause =
      warmthScore !== null && Number.isFinite(warmthScore)
        ? `, with relationship warmth at ${Math.round(warmthScore)}/100${warmthBand ? ` (${formatHumanLabel(warmthBand)})` : ''}`
        : '';
    const sentence1 = `${identityPart}${warmthClause}.`;

    const dealsPart =
      openDealsCount > 0
        ? `Linked to ${openDealsCount} open ${openDealsCount === 1 ? 'deal' : 'deals'}`
        : related.deals.length > 0
          ? `Associated with ${related.deals.length} ${related.deals.length === 1 ? 'deal' : 'deals'}`
          : 'No open deals linked yet';
    const activityPart = latestHeadline
      ? `; latest touchpoint: "${latestHeadline}"`
      : '; no timeline activity logged yet';

    return `${sentence1} ${dealsPart}${activityPart}.`;
  }

  if (slug === 'company') {
    const industry = record.industry ? String(record.industry).trim() : '';
    const domain = record.domain_norm ? String(record.domain_norm).trim() : '';
    const arrCents = Number(record.arr_cents ?? 0);
    const arrStr =
      Number.isFinite(arrCents) && arrCents > 0
        ? formatCurrencyCents(arrCents, String(record.currency ?? 'USD'))
        : '';
    const lifecycle = formatHumanLabel(String(record.lifecycle_stage ?? 'prospect')).toLowerCase();
    const peopleCount = related.people.length;
    const openDealsCount = related.deals.filter((d) => String(d.status ?? 'open') === 'open').length;

    const sentence1 = `${title} is ${indefiniteArticle(lifecycle)} ${lifecycle} account${industry ? ` in ${industry}` : ''}${domain ? ` (${domain})` : ''}${arrStr ? ` with ${arrStr} ARR` : ''}.`;
    const graphPart = `Tracking ${peopleCount} ${peopleCount === 1 ? 'contact' : 'contacts'} and ${openDealsCount} open ${openDealsCount === 1 ? 'deal' : 'deals'}`;
    const activityPart = latestHeadline ? `; latest activity: "${latestHeadline}"` : '';

    return `${sentence1} ${graphPart}${activityPart}.`;
  }

  // Custom objects
  const objectLabel = String(object.singular_name ?? formatHumanLabel(slug)).toLowerCase();
  const filledPairs: Array<{ label: string; value: string }> =
    customFields.length > 0
      ? customFields
          .map((f) => {
            const fSlug = String(f.slug);
            const raw = customValues[fSlug];
            const formatted = formatCustomFieldValue(f, raw);
            return formatted !== '—' ? { label: String(f.label ?? fSlug), value: formatted } : null;
          })
          .filter((entry): entry is { label: string; value: string } => entry !== null)
      : Object.entries(customValues)
          .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
          .map(([k, v]) => ({ label: formatHumanLabel(k), value: String(v) }));

  const sentence1 =
    filledPairs.length > 0
      ? `${title} is ${indefiniteArticle(objectLabel)} ${objectLabel} record (${filledPairs
          .slice(0, 3)
          .map((p) => `${p.label}: ${p.value}`)
          .join(', ')}).`
      : `${title} is ${indefiniteArticle(objectLabel)} ${objectLabel} record.${ownerDisplay(record).sentence}`;

  const linksPart =
    links.length > 0
      ? `Connected to ${links.length} linked ${links.length === 1 ? 'record' : 'records'}`
      : isCustom
        ? 'No linked records yet'
        : 'Tracked in workspace';
  const tailPart = latestHeadline
    ? `; latest activity: "${latestHeadline}"`
    : `; ${activities.length} timeline ${activities.length === 1 ? 'entry' : 'entries'} and ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`;

  return `${sentence1} ${linksPart}${tailPart}.`;
}

export function Record360View({
  slug,
  initialContext,
  initialEstateSignals = null,
  portalsBaseUrl = 'https://portals.crm.archwayai.com',
}: {
  slug: string;
  initialContext: RecordContextData;
  initialEstateSignals?: EstateSignalsPayload | null;
  portalsBaseUrl?: string;
}) {
  const router = useRouter();
  const formId = useId();
  const [record, setRecord] = useState(initialContext.record);
  const [related, setRelated] = useState(initialContext.related);
  const [links, setLinks] = useState(initialContext.links);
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
  const [tab, setTab] = useState<'timeline' | 'quotes' | 'deal_room' | 'documents' | 'tasks' | 'history'>('timeline');
  const [activities, setActivities] = useState(initialContext.activities);
  const [quotes, setQuotes] = useState(initialContext.related.quotes);
  const [tasks, setTasks] = useState(initialContext.tasks ?? []);
  const [documents, setDocuments] = useState<Array<Record<string, unknown>>>(initialContext.documents ?? []);
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>(initialContext.memories ?? []);
  const [showComposer, setShowComposer] = useState(false);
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
  const [docTitle, setDocTitle] = useState('');
  const [docKind, setDocKind] = useState<'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other'>('msa');
  const [docRef, setDocRef] = useState('');
  const [docSharePortal, setDocSharePortal] = useState(true);
  const [memCategory, setMemCategory] = useState<'objection' | 'concession' | 'competitor' | 'commitment' | 'stakeholder_preference'>('objection');
  const [memSummary, setMemSummary] = useState('');
  const [enrichNotice, setEnrichNotice] = useState<string | null>(null);
  const [noteKind, setNoteKind] = useState<'note' | 'call' | 'meeting'>('note');
  const [noteSummary, setNoteSummary] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [transcriptText, setTranscriptText] = useState('');
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [proposals, setProposals] = useState<Array<{ headline: string; rationale: string; risk: string }>>([]);
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null);
  const [sharedPortal, setSharedPortal] = useState<{ label: string; url: string; copied: boolean } | null>(null);
  const [mintingPortal, setMintingPortal] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState<number>(INSPECTOR_DEFAULT_WIDTH);
  const [resizingInspector, setResizingInspector] = useState(false);
  const [showMoreProps, setShowMoreProps] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const inspectorWidthRef = useRef<number>(INSPECTOR_DEFAULT_WIDTH);
  inspectorWidthRef.current = inspectorWidth;
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const { object, history, relationshipBreakdown } = initialContext;
  const title = recordDisplayTitle(slug, record);
  const recordId = String(record.id);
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
    if (res && res.ok) {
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
    if (Array.isArray(initialContext.memories) && Array.isArray(initialContext.documents)) return;
    let cancelled = false;
    Promise.all([
      fetch(`/api/crm/memory?object_slug=${encodeURIComponent(slug)}&record_id=${encodeURIComponent(recordId)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/documents`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]).then(([memJson, docJson]) => {
      if (cancelled) return;
      if (memJson?.ok && Array.isArray(memJson.memories)) setMemories(memJson.memories);
      if (docJson?.ok && Array.isArray(docJson.documents)) setDocuments(docJson.documents);
    });
    return () => {
      cancelled = true;
    };
  }, [initialContext.source, initialContext.memories, initialContext.documents, slug, recordId]);

  const handleSendInlineEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailTo.trim() || !emailSubject.trim() || !emailBody.trim()) return;
    setBusy(true);
    setEmailNotice(null);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/compose-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to_email: emailTo.trim(), subject: emailSubject.trim(), text: emailBody.trim() }),
      });
      const json = (await res.json()) as { ok?: boolean; activity?: Record<string, unknown>; provider?: string; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setEmailNotice(json.error?.message ?? 'Unable to send email.');
        return;
      }
      if (json.activity) setActivities((prev) => [json.activity!, ...prev]);
      setEmailNotice(`Sent to ${emailTo.trim()} via ${json.provider ?? 'mail transport'} and logged to timeline.`);
      setEmailSubject('');
      setEmailBody('');
      setShowComposer(false);
    } finally {
      setBusy(false);
    }
  };

  const handleAttachDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docTitle.trim() || !docRef.trim()) return;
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
      if (res.ok && json.document) {
        setDocuments((prev) => [json.document!, ...prev]);
        setDocTitle('');
        setDocRef('');
      }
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
      setDocRef('');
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
      if (res.ok && json.memory) {
        setMemories((prev) => [json.memory!, ...prev]);
        setMemSummary('');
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
      if (res.ok && json.enrichment) {
        if (json.enrichment.memory) setMemories((prev) => [json.enrichment!.memory!, ...prev]);
        setEnrichNotice(
          `${json.enrichment.used_llm ? 'AI Gateway + domain' : 'Domain'} enrichment saved: ${json.enrichment.firmographics.summary}`,
        );
      }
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
      const json = (await res.json()) as { activity?: Record<string, unknown> };
      setActivities((prev) => [
        json.activity ?? {
          id: `local-${Date.now()}`,
          kind: noteKind,
          summary,
          body_text: noteBody.trim() || null,
          actor_kind: 'person',
          actor_id: 'operator',
          occurred_at: new Date().toISOString(),
        },
        ...prev,
      ]);
      setNoteSummary('');
      setNoteBody('');
    } finally {
      setBusy(false);
    }
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const taskTitle = newTaskTitle.trim();
    if (!taskTitle) return;
    setNewTaskTitle('');
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object_slug: slug, record_id: recordId, title: taskTitle, priority: 'normal' }),
    }).catch(() => null);
    const json = res && res.ok ? ((await res.json()) as { task?: Record<string, unknown> }) : null;
    setTasks((prev) => [
      json?.task ?? { id: `local-task-${Date.now()}`, title: taskTitle, priority: 'normal', status: 'open' },
      ...prev,
    ]);
  };

  const toggleTask = async (task: Record<string, unknown>) => {
    const tid = String(task.id);
    const nextStatus = task.status === 'completed' ? 'open' : 'completed';
    await fetch(`/api/crm/tasks/${encodeURIComponent(tid)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: nextStatus }),
    }).catch(() => {});
    setTasks((prev) => prev.map((t) => (String(t.id) === tid ? { ...t, status: nextStatus } : t)));
  };

  const handleIssueQuoteGoverned = (q: Record<string, unknown>) => {
    setQuoteNotice(
      `Quote v${String(q.version_num)} (${formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'))}) queued for Action Ledger approval in Today.`,
    );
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
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || (!json.portal_url && !json.portal_path)) {
        setCrudNotice(json.error?.message ?? 'Could not mint signed buyer portal link.');
        return;
      }
      const url = json.portal_url ?? `${portalsBaseUrl.replace(/\/+$/, '')}${json.portal_path}`;
      let copied = false;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        copied = false;
      }
      setSharedPortal({ label: opts.label, url, copied });
    } catch (err) {
      setCrudNotice(err instanceof Error ? err.message : 'Network error minting portal link.');
    } finally {
      setMintingPortal(false);
    }
  };

  const handleMintAbmRoom = async () => {
    setMintingPortal(true);
    setCrudNotice(null);
    try {
      const res = await fetch('/api/crm/abm/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(slug === 'deal' ? { deal_id: recordId } : { company_id: recordId }),
          headline: `Prepared exclusively for ${title}`,
          package_preset: 'saas_growth',
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        portal_url?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.portal_url) {
        if (res.status === 503 || res.status === 401) {
          const demoUrl = `${portalsBaseUrl.replace(/\/+$/, '')}/q/demo`;
          setSharedPortal({ label: `1:1 ABM Buyer Room for ${title} (preview)`, url: demoUrl, copied: false });
          return;
        }
        setCrudNotice(json?.error?.message ?? 'Could not generate 1:1 ABM Buyer Room.');
        return;
      }
      let copied = false;
      try {
        await navigator.clipboard.writeText(json.portal_url);
        copied = true;
      } catch {
        copied = false;
      }
      setSharedPortal({ label: `1:1 ABM Buyer Room for ${title}`, url: json.portal_url, copied });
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
      setSharedPortal({ ...sharedPortal, copied: true });
    } catch {
      // Clipboard blocked in headless/non-secure context; link remains visible for copy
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

  const latestReceipt =
    activities.find((a) => Boolean(a.ledger_receipt_id)) ??
    history.find((h) => Boolean(h.ledger_receipt_id)) ??
    null;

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
      const json = (await res.json()) as {
        activity?: Record<string, unknown>;
        governedProposals?: Array<{ headline: string; rationale: string; risk: string }>;
      };
      if (json.activity) setActivities((prev) => [json.activity!, ...prev]);
      if (Array.isArray(json.governedProposals)) {
        setProposals(json.governedProposals);
        if (json.governedProposals.length > 0) setTranscriptOpen(true);
      }
      setTranscriptText('');
    } finally {
      setBusy(false);
    }
  };

  const consentRaw = record.consent_state ? String(record.consent_state) : '';
  const consentKey = consentRaw.trim().toLowerCase();

  const narrative = buildRecordNarrative({
    slug,
    isCustom,
    title,
    object,
    record,
    related,
    links,
    activities,
    quotes,
    tasks,
    relationship: initialContext.relationship,
    relationshipBreakdown,
    customFields,
    customValues,
  });

  const customPropRows: DetailPropRow[] = isCustom
    ? customFields.length > 0
      ? customFields.map((f) => {
          const fSlug = String(f.slug);
          const val = customValues[fSlug];
          const isNumeric = f.field_type === 'money' || f.field_type === 'number' || f.field_type === 'date';
          return {
            key: fSlug,
            label: String(f.label ?? fSlug),
            value: formatCustomFieldValue(f, val),
            valueClass: isNumeric ? 'crm-num' : undefined,
          };
        })
      : Object.entries(customValues).map(([k, v]) => ({
          key: k,
          label: formatHumanLabel(k),
          value: String(v ?? '—'),
        }))
    : [];

  const warmthScoreForPinned =
    initialContext.relationship?.score ??
    relationshipBreakdown?.score ??
    (typeof record.relationship_score === 'number' ? record.relationship_score : null);
  const warmthBandForPinned = initialContext.relationship?.tier ?? relationshipBreakdown?.band ?? null;
  const warmthPinnedLabel =
    warmthScoreForPinned !== null && Number.isFinite(warmthScoreForPinned)
      ? `${Math.round(warmthScoreForPinned)}/100${warmthBandForPinned ? `, ${formatHumanLabel(warmthBandForPinned)}` : ''}`
      : '—';

  const pinnedFacts: PinnedFact[] =
    slug === 'deal'
      ? [
          { label: 'Stage', value: formatHumanLabel(String(record.stage_slug ?? '—')) },
          {
            label: 'Amount',
            value: formatCurrencyCents(Number(record.amount_cents ?? 0), String(record.currency ?? 'USD')),
            valueClass: 'crm-num',
          },
          {
            label: 'Close date',
            value: formatShortDate(record.close_date ? String(record.close_date) : null),
            valueClass: 'crm-num',
          },
          { label: 'Owner', value: ownerDisplay(record).label },
        ]
      : slug === 'person'
        ? [
            {
              label: 'Company',
              node: related.company ? (
                <Link
                  href={`/records/company/${String(related.company.id)}`}
                  style={{ color: 'inherit', textDecoration: 'none' }}
                >
                  {String(related.company.name)}
                </Link>
              ) : (
                '—'
              ),
            },
            { label: 'Title', value: String(record.title ?? '—') },
            { label: 'Warmth', value: warmthPinnedLabel, valueClass: 'crm-num' },
            {
              label: 'Email',
              value: String(record.primary_email_norm ?? '—'),
              valueClass: 'crm-mono',
              titleAttr: record.primary_email_norm ? String(record.primary_email_norm) : undefined,
            },
          ]
        : slug === 'company'
          ? [
              {
                label: 'Domain',
                value: String(record.domain_norm ?? '—'),
                valueClass: 'crm-mono',
                titleAttr: record.domain_norm ? String(record.domain_norm) : undefined,
              },
              {
                label: 'ARR',
                value: record.arr_cents
                  ? formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? 'USD'))
                  : '—',
                valueClass: 'crm-num',
              },
              { label: 'Lifecycle', value: formatHumanLabel(String(record.lifecycle_stage ?? 'prospect')) },
              { label: 'Owner', value: ownerDisplay(record).label },
            ]
          : [
              ...customPropRows.slice(0, 3).map((row) => ({
                label: row.label,
                node: row.value,
                valueClass: row.valueClass,
              })),
              { label: 'Owner', value: ownerDisplay(record).label },
            ];

  const primaryProps: DetailPropRow[] = [{ key: 'owner', label: 'Owner', value: ownerDisplay(record).label }];
  const secondaryProps: DetailPropRow[] = [];

  if (slug === 'deal') {
    primaryProps.push(
      { key: 'stage', label: 'Stage', value: formatHumanLabel(String(record.stage_slug ?? '')) },
      {
        key: 'amount',
        label: 'Amount',
        value: formatCurrencyCents(Number(record.amount_cents ?? 0), String(record.currency ?? 'USD')),
        valueClass: 'crm-num',
      },
      {
        key: 'close_date',
        label: 'Close date',
        value: formatShortDate(record.close_date ? String(record.close_date) : null),
        valueClass: 'crm-num',
      },
    );
    secondaryProps.push(
      { key: 'pipeline', label: 'Pipeline', value: formatHumanLabel(String(record.pipeline_slug ?? '')) },
      { key: 'status', label: 'Status', value: formatHumanLabel(String(record.status ?? 'open')) },
      {
        key: 'probability',
        label: 'Probability',
        value: `${Math.round(Number(record.probability_bps ?? 0) / 100)}%`,
        valueClass: 'crm-num',
      },
    );
    if (record.weighted_cents !== undefined && record.weighted_cents !== null) {
      secondaryProps.push({
        key: 'weighted',
        label: 'Weighted',
        value: formatCurrencyCents(Number(record.weighted_cents), String(record.currency ?? 'USD')),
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
    primaryProps.push(
      {
        key: 'domain',
        label: 'Domain',
        value: String(record.domain_norm ?? '—'),
        valueClass: 'crm-mono crm-dl-nowrap',
        valueStyle: { fontSize: '0.75rem' },
        titleAttr: record.domain_norm ? String(record.domain_norm) : undefined,
      },
      { key: 'industry', label: 'Industry', value: String(record.industry ?? '—') },
      {
        key: 'arr',
        label: 'ARR',
        value: record.arr_cents
          ? formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? 'USD'))
          : '—',
        valueClass: 'crm-num',
      },
    );
    secondaryProps.push({
      key: 'lifecycle',
      label: 'Lifecycle',
      value: formatHumanLabel(String(record.lifecycle_stage ?? 'prospect')),
    });
    if (record.created_at) {
      secondaryProps.push({
        key: 'created_at',
        label: 'Created',
        value: formatShortDate(String(record.created_at)),
        valueClass: 'crm-num',
      });
    }
  } else if (slug === 'person') {
    primaryProps.push(
      {
        key: 'email',
        label: 'Email',
        value: String(record.primary_email_norm ?? '—'),
        valueClass: 'crm-mono crm-dl-nowrap',
        valueStyle: { fontSize: '0.75rem' },
        titleAttr: record.primary_email_norm ? String(record.primary_email_norm) : undefined,
      },
      { key: 'title', label: 'Title', value: String(record.title ?? '—') },
      {
        key: 'last_contact',
        label: 'Last contact',
        value: formatRelativeTime(record.last_contacted_at ? String(record.last_contacted_at) : null),
        valueClass: 'crm-mono',
      },
    );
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
    primaryProps.push(...customPropRows.slice(0, 3));
    secondaryProps.push(...customPropRows.slice(3));
  }

  const hiddenPropsCount = secondaryProps.length + 1;

  return (
    <div className="crm-page crm-page-wide">
      {/* Subtle Merged Record Redirect banner */}
      {initialContext.redirectedFrom && (
        <div className="crm-redirect-banner" role="status">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
            <span className="crm-pill crm-pill-agent" style={{ borderRadius: '4px', backgroundColor: 'var(--ds-card)' }}>
              Merged record
            </span>
            <span>
              Redirected from merged duplicate{' '}
              <span className="crm-mono">{initialContext.redirectedFrom.slice(0, 8)}…</span>. Timeline, quotes, and
              receipts are preserved on this record.
            </span>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            style={{ color: 'var(--ds-info)' }}
            onClick={() => setTab('history')}
          >
            View merge audit →
          </button>
        </div>
      )}

      {/* Header & breadcrumb */}
      <div className="crm-section-head">
        <div style={{ display: 'grid', gap: '0.25rem' }}>
          <Link
            href={slug === 'deal' ? '/pipeline' : `/directory/${slug}`}
            className="crm-muted"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', textDecoration: 'none', fontSize: '0.75rem' }}
          >
            <ArrowLeft size={13} />
            Back to{' '}
            {slug === 'deal'
              ? 'Pipeline'
              : slug === 'company'
                ? 'Companies'
                : slug === 'person'
                  ? 'People'
                  : String(object.plural_name ?? slug)}
          </Link>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
            <h1 style={{ margin: 0, fontSize: '1.375rem', fontWeight: 600, letterSpacing: '-0.02em' }}>{title}</h1>
            <button
              type="button"
              className="crm-star-btn"
              data-pinned={isPinned ? 'true' : undefined}
              aria-pressed={isPinned}
              aria-label={isPinned ? `Unpin ${title} from Favorites` : `Pin ${title} to Favorites`}
              title={isPinned ? 'Pinned to Favorites' : 'Pin to Favorites'}
              onClick={() => {
                const res = toggleFavoriteRecord({ objectSlug: slug, id: recordId, title });
                setIsPinned(res.pinned);
              }}
            >
              <Star size={15} fill={isPinned ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>
            <span className="crm-pill" style={{ backgroundColor: 'var(--ds-card)' }}>
              {String(object.singular_name ?? slug)}
            </span>
            {slug === 'deal' && (
              <span className="crm-pill crm-pill-brand">
                {formatHumanLabel(String(record.stage_slug ?? ''))}, {Math.round(Number(record.probability_bps ?? 0) / 100)}%
              </span>
            )}
            {slug === 'person' && Boolean(consentKey) && consentKey !== 'unknown' && (
              <span
                className={`crm-pill ${
                  consentKey === 'granted'
                    ? 'crm-pill-ok'
                    : consentKey === 'revoked'
                      ? 'crm-pill-danger'
                      : ''
                }`}
              >
                {formatHumanLabel(consentRaw)}
              </span>
            )}
            {slug === 'company' && (
              <span className={`crm-pill ${String(record.lifecycle_stage ?? '') === 'customer' ? 'crm-pill-ok' : ''}`}>
                {formatHumanLabel(String(record.lifecycle_stage ?? 'prospect'))}
              </span>
            )}
            {typeof (record.custom_fields as Record<string, unknown> | undefined)?.gtm_motion_lane === 'string' && (
              <span
                className={`crm-pill ${
                  String((record.custom_fields as Record<string, unknown>).gtm_motion_lane) === 'HIGH'
                    ? 'crm-pill-brand'
                    : String((record.custom_fields as Record<string, unknown>).gtm_motion_lane) === 'MID'
                      ? 'crm-pill-agent'
                      : ''
                }`}
              >
                {String((record.custom_fields as Record<string, unknown>).gtm_motion_lane)} Lane
              </span>
            )}
            {typeof (record.custom_fields as Record<string, unknown> | undefined)?.origin_bucket === 'string' && (
              <span className="crm-pill crm-mono" title="Immutable first-touch origin bucket">
                Origin: {formatHumanLabel(String((record.custom_fields as Record<string, unknown>).origin_bucket))}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' }}>
          {slug === 'deal' && (
            <div style={{ textAlign: 'right' }}>
              <div className="crm-kpi-value" style={{ fontSize: '1.375rem' }}>
                {formatCurrencyCents(Number(record.amount_cents ?? 0), String(record.currency ?? 'USD'))}
              </div>
              <div className="crm-dim crm-num">
                Close {formatShortDate(record.close_date ? String(record.close_date) : null)}
                {record.weighted_cents
                  ? `, Wt ${formatCurrencyCents(Number(record.weighted_cents), String(record.currency ?? 'USD'))}`
                  : ''}
              </div>
            </div>
          )}
          {slug === 'company' && Boolean(record.arr_cents) && (
            <div style={{ textAlign: 'right' }}>
              <div className="crm-kpi-value" style={{ fontSize: '1.375rem' }}>
                {formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? 'USD'))}
              </div>
              <div className="crm-dim">Annual recurring revenue</div>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => setEditOpen(true)}>
              <Pencil size={13} /> Edit
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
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
              <CalendarPlus size={13} /> Share Booking
            </button>
            {(slug === 'company' || slug === 'deal') && (
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={mintingPortal}
                onClick={() => void handleMintAbmRoom()}
              >
                <Link2 size={13} /> 1:1 Buyer Room
              </button>
            )}
            {slug === 'deal' && (
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={closedDealOutcome === null}
                aria-disabled={closedDealOutcome === null ? 'true' : undefined}
                title={
                  closedDealOutcome === null
                    ? 'Move this deal to a Closed Won or Closed Lost stage before logging outcome feedback.'
                    : `Log ${closedDealOutcome === 'won' ? 'Closed Won' : 'Closed Lost'} outcome feedback`
                }
                onClick={() => {
                  if (closedDealOutcome !== null) setOutcomeOpen(true);
                }}
              >
                <Flag size={13} /> Log Outcome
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
            <div className="crm-menu-anchor" ref={menuRef}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="More record actions"
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                <MoreHorizontal size={14} />
              </button>
              {menuOpen && (
                <div className="crm-menu-popover" role="menu" aria-label="More record actions">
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
                    <MessageSquare size={13} /> Ask Revenue Agent
                  </button>
                  <button
                    type="button"
                    className="crm-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setLinkOpen(true);
                    }}
                  >
                    <Link2 size={13} /> Link record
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
                      <ArrowRightLeft size={13} /> Transfer pipeline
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
                    <LayoutGrid size={13} /> Customize layout
                  </button>
                  <hr className="crm-menu-divider" />
                  <button
                    type="button"
                    className="crm-menu-item crm-menu-item-danger"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setArchiveOpen(true);
                    }}
                  >
                    <Archive size={13} /> Archive record
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {sharedPortal && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            backgroundColor: 'var(--ds-success-soft)',
            borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
            color: 'var(--ds-success)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <strong>
              {sharedPortal.label} {sharedPortal.copied ? '(copied to clipboard)' : '(ready to share)'}
            </strong>
            <span className="crm-mono" style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
              {sharedPortal.url}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
            <button type="button" className="crm-btn crm-btn-sm" onClick={handleCopySharedPortal}>
              {sharedPortal.copied ? <Check size={12} /> : <Copy size={12} />}
              {sharedPortal.copied ? 'Copied' : 'Copy'}
            </button>
            <a
              href={sharedPortal.url}
              target="_blank"
              rel="noreferrer"
              className="crm-btn crm-btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <ExternalLink size={12} /> Open
            </a>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              onClick={() => setSharedPortal(null)}
              aria-label="Dismiss shared portal link"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {crudNotice && (
        <div className="crm-subtle-banner" role="status">
          <span>{crudNotice}</span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setCrudNotice(null)} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}

      <div
        className="crm-360-doc-grid"
        style={{ '--crm-inspector-w': `${inspectorWidth}px` } as CSSProperties}
      >
        {/* Left document column (~70%): Narrative Overview + Pinned Strip + Underline Tabs */}
        <div className="crm-360-doc-main">
          <section className="crm-doc-summary" aria-label="Record overview">
            <p
              style={{
                margin: 0,
                fontSize: '0.875rem',
                lineHeight: 1.55,
                color: 'var(--ds-muted)',
              }}
            >
              {narrative}
            </p>
            <div className="crm-doc-pinned" aria-label="Pinned fields">
              {pinnedFacts.map((fact) => (
                <span key={fact.label} className="crm-doc-pinned-item">
                  <span className="crm-dim">{fact.label}</span>
                  <span
                    className={fact.valueClass}
                    style={{
                      fontWeight: 500,
                      color: 'var(--ds-foreground)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: '18rem',
                    }}
                    title={fact.titleAttr}
                  >
                    {fact.node ?? fact.value}
                  </span>
                </span>
              ))}
            </div>
          </section>

          {slug === 'deal' && (() => {
            const dealHealth = computeDealHealthScore({
              title,
              stageSlug: String(record.stage_slug ?? ''),
              status: String(record.status ?? 'open'),
              amountCents: Number(record.amount_cents ?? 0),
              closeDate: record.close_date ? String(record.close_date) : null,
              daysInStage: Number(record.days_in_stage ?? 0),
              rottingDays: Number(record.rotting_days ?? 14),
              isRotting: Boolean(record.is_rotting),
              committeeCount: related.people.length,
              recentActivityCount: activities.length,
              latestActivityAt: activities[0]?.occurred_at ? String(activities[0].occurred_at) : null,
              quotesCount: quotes.length,
              intentMemoryCount: memories.filter((m) => String(m.category ?? '') === 'enrichment').length,
              openTasksCount: tasks.filter((t) => String(t.status ?? '') !== 'completed').length,
            });
            return (
              <section
                className="crm-card"
                aria-label="Deal health and coaching brief"
                style={{ gap: '0.75rem', padding: '0.875rem 1rem' }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                      <Brain size={15} /> AI Deal Health &amp; Coaching Brief
                    </strong>
                    <span
                      className={`crm-pill crm-num ${
                        dealHealth.band === 'healthy'
                          ? 'crm-pill-ok'
                          : dealHealth.band === 'watch'
                            ? 'crm-pill-warn'
                            : 'crm-pill-danger'
                      }`}
                    >
                      {dealHealth.score}/100, {dealHealth.label}
                    </span>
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
                    <MessageSquare size={12} /> Ask Agent to Coach
                  </button>
                </div>

                <div style={{ height: '0.375rem', borderRadius: '999px', backgroundColor: 'var(--ds-subtle)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${dealHealth.score}%`,
                      height: '100%',
                      backgroundColor:
                        dealHealth.band === 'healthy'
                          ? 'var(--ds-success)'
                          : dealHealth.band === 'watch'
                            ? 'var(--ds-warning)'
                            : 'var(--ds-danger)',
                    }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr))', gap: '0.5rem' }}>
                  {dealHealth.dimensions.map((dim) => (
                    <div
                      key={dim.key}
                      style={{
                        padding: '0.5rem 0.625rem',
                        borderRadius: '8px',
                        border: '1px solid var(--ds-line)',
                        backgroundColor: 'var(--ds-subtle)',
                        display: 'grid',
                        gap: '0.1875rem',
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.25rem' }}>
                        <span className="crm-dim" style={{ fontSize: '0.75rem' }}>{dim.label}</span>
                        <span
                          className={`crm-pill ${
                            dim.status === 'good' ? 'crm-pill-ok' : dim.status === 'warn' ? 'crm-pill-warn' : 'crm-pill-danger'
                          }`}
                          style={{ fontSize: '0.625rem', padding: '0 0.3125rem' }}
                        >
                          {dim.status === 'good' ? 'Good' : dim.status === 'warn' ? 'Watch' : 'Risk'}
                        </span>
                      </div>
                      <span style={{ fontSize: '0.75rem', fontWeight: 500, overflowWrap: 'anywhere' }}>{dim.detail}</span>
                    </div>
                  ))}
                </div>

                <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', color: 'var(--ds-muted)' }}>
                  {dealHealth.recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              </section>
            );
          })()}

          <section style={{ display: 'grid', gap: '0.875rem', minWidth: 0 }}>
            <div className="crm-underline-bar">
              <div className="crm-underline-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'timeline'}
                  className="crm-underline-tab"
                  data-active={tab === 'timeline'}
                  onClick={() => setTab('timeline')}
                >
                  <MessageSquarePlus size={13} />
                  Timeline ({activities.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'documents'}
                  className="crm-underline-tab"
                  data-active={tab === 'documents'}
                  onClick={() => setTab('documents')}
                >
                  <FolderOpen size={13} />
                  Documents ({documents.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'tasks'}
                  className="crm-underline-tab"
                  data-active={tab === 'tasks'}
                  onClick={() => setTab('tasks')}
                >
                  <CheckCircle2 size={13} />
                  Tasks ({tasks.length})
                </button>
                {slug === 'deal' && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'quotes'}
                    className="crm-underline-tab"
                    data-active={tab === 'quotes'}
                    onClick={() => setTab('quotes')}
                  >
                    <FileText size={13} />
                    Quotes ({quotes.length})
                  </button>
                )}
                {slug === 'deal' && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'deal_room'}
                    className="crm-underline-tab"
                    data-active={tab === 'deal_room'}
                    onClick={() => setTab('deal_room')}
                  >
                    <Handshake size={13} />
                    Deal Room
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'history'}
                  className="crm-underline-tab"
                  data-active={tab === 'history'}
                  onClick={() => setTab('history')}
                >
                  <History size={13} />
                  History &amp; Audit ({history.length})
                </button>
              </div>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                style={{ marginBottom: '0.375rem' }}
                aria-expanded={tab === 'timeline' && showComposer}
                onClick={() => {
                  if (tab !== 'timeline') {
                    setTab('timeline');
                    setShowComposer(true);
                  } else {
                    setShowComposer((prev) => !prev);
                  }
                }}
              >
                <Mail size={13} />
                {tab === 'timeline' && showComposer ? 'Close email' : 'Email'}
              </button>
            </div>

          {tab === 'timeline' && (
            <div style={{ display: 'grid', gap: '0.875rem' }}>
              {emailNotice && (
                <div className="crm-subtle-banner" role="status">
                  <span>{emailNotice}</span>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setEmailNotice(null)}>
                    Dismiss
                  </button>
                </div>
              )}
              {showComposer && (
                <form className="crm-card" onSubmit={handleSendInlineEmail}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>1:1 Email Composer</h3>
                    <span className="crm-dim">Consent-guarded. Signed Reply-To.</span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))', gap: '0.75rem' }}>
                    <div className="crm-form-field">
                      <label htmlFor={`${formId}-email-to`} className="crm-form-label">Recipient email</label>
                      <input
                        id={`${formId}-email-to`}
                        className="crm-input crm-mono"
                        type="email"
                        required
                        placeholder="maya@northstarroasters.com"
                        value={emailTo}
                        onChange={(e) => setEmailTo(e.target.value)}
                      />
                    </div>
                    <div className="crm-form-field">
                      <label htmlFor={`${formId}-email-subject`} className="crm-form-label">Subject</label>
                      <input
                        id={`${formId}-email-subject`}
                        className="crm-input"
                        required
                        placeholder="Subject line"
                        value={emailSubject}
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
                      onChange={(e) => setEmailBody(e.target.value)}
                    />
                  </div>
                  <div className="crm-form-footer" style={{ justifyContent: 'flex-end' }}>
                    <button type="button" className="crm-btn crm-btn-sm" onClick={() => setShowComposer(false)} disabled={busy}>
                      Cancel
                    </button>
                    <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
                      <Send size={13} /> Send &amp; Log
                    </button>
                  </div>
                </form>
              )}
              <form className="crm-card" onSubmit={handleLogActivity}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                  <CrmSelect
                    ariaLabel="Activity type"
                    size="sm"
                    value={noteKind}
                    options={ACTIVITY_KIND_OPTIONS}
                    onChange={(val) => setNoteKind(val as 'note' | 'call' | 'meeting')}
                    style={{ minWidth: '7.25rem' }}
                  />
                  <input
                    className="crm-input"
                    style={{ flex: 1, minWidth: '13rem', minHeight: 'var(--crm-ctrl-sm)' }}
                    aria-label="Activity summary"
                    placeholder="Log a call summary, objection, or next step..."
                    value={noteSummary}
                    onChange={(e) => setNoteSummary(e.target.value)}
                  />
                  <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
                    <Plus size={13} /> Log
                  </button>
                </div>
                <textarea
                  className="crm-textarea"
                  aria-label="Activity details"
                  placeholder="Optional details..."
                  value={noteBody}
                  onChange={(e) => setNoteBody(e.target.value)}
                />
              </form>

              <div className="crm-card">
                {activities.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0 }}>
                    No timeline activity recorded yet.
                  </p>
                ) : (
                  activities.map((a, idx) => {
                    const kind = String(a.kind ?? 'note');
                    const isMetadataOnlyEmail = kind === 'email' && !a.body_text;
                    const kindPill =
                      kind === 'stage_change' || a.actor_kind === 'flow'
                        ? 'crm-pill-agent'
                        : kind === 'call'
                          ? 'crm-pill-ok'
                          : kind === 'helpdesk_ticket'
                            ? 'crm-pill-warn'
                            : '';
                    return (
                      <div
                        key={String(a.id)}
                        style={{
                          display: 'grid',
                          gap: '0.25rem',
                          paddingTop: idx > 0 ? '0.75rem' : 0,
                          borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                          <span className={`crm-pill ${kindPill}`}>{formatHumanLabel(kind)}</span>
                          {isMetadataOnlyEmail && (
                            <span className="crm-pill" style={{ borderRadius: '4px', fontSize: '0.6875rem' }}>
                              Body hidden
                            </span>
                          )}
                          <strong style={{ fontSize: '0.8125rem' }}>{String(a.summary)}</strong>
                          <span className="crm-dim crm-num" style={{ marginLeft: 'auto' }}>
                            {formatHumanLabel(String(a.actor_kind ?? 'system'))}, {formatRelativeTime(String(a.occurred_at))}
                          </span>
                        </div>
                        {Boolean(a.body_text) ? (
                          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                            {String(a.body_text)}
                          </p>
                        ) : isMetadataOnlyEmail ? (
                          <p className="crm-dim" style={{ margin: 0 }}>
                            Email body omitted under workspace privacy policy.
                          </p>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {tab === 'quotes' && slug === 'deal' && (
            <div style={{ display: 'grid', gap: '0.875rem' }}>
              {quoteNotice && (
                <div className="crm-subtle-banner" style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}>
                  <span>{quoteNotice}</span>
                  <Link href="/today" className="crm-btn crm-btn-sm">
                    Open Today →
                  </Link>
                </div>
              )}

              <CpqQuoteBuilder
                dealId={recordId}
                dealTitle={title}
                defaultCurrency={String(record.currency ?? 'USD')}
                nextVersionNum={quotes.length + 1}
                onCreated={(createdQuote) => setQuotes((prev) => [createdQuote, ...prev])}
              />

              <PricingCounterOfferDrawer
                dealId={recordId}
                dealTitle={title}
                defaultBuyerEmail={emailTo || undefined}
                currentAmountCents={Number(record.amount_cents ?? 0)}
                currency={String(record.currency ?? 'USD')}
              />

              {quotes.map((q) => {
                const items = (q.line_items as Array<Record<string, unknown>> | undefined) ?? [];
                const status = String(q.status ?? 'draft');
                const quoteCurrency = String(q.currency ?? 'USD');
                const canIssue = status === 'draft' || status === 'pending_approval';
                const hasDiscounts = items.some((li) => Number(li.discount_bps ?? 0) > 0);
                const statusPillClass =
                  status === 'sent' || status === 'accepted'
                    ? 'crm-pill-ok'
                    : status === 'pending_approval'
                      ? 'crm-pill-warn'
                      : status === 'rejected' || status === 'expired'
                        ? 'crm-pill-danger'
                        : '';
                return (
                  <div key={String(q.id)} className="crm-card">
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-pill crm-num" style={{ borderRadius: '6px' }}>
                          v{String(q.version_num)}
                        </span>
                        <strong style={{ fontSize: '0.875rem' }}>{String(q.title)}</strong>
                        <span className={`crm-pill ${statusPillClass}`}>
                          <span className="crm-pill-dot" />
                          {formatHumanLabel(status)}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-num" style={{ fontWeight: 600, fontSize: '0.9375rem' }}>
                          {formatCurrencyCents(Number(q.total_cents ?? 0), quoteCurrency)}
                        </span>
                        <button
                          type="button"
                          className="crm-btn crm-btn-sm"
                          disabled={mintingPortal}
                          onClick={() =>
                            handleMintPortalLink({
                              kind: 'quote_room',
                              label: `Buyer Quote Room · v${String(q.version_num)}`,
                              targetObjectSlug: 'quote',
                              targetRecordId: String(q.id),
                            })
                          }
                        >
                          <Share2 size={12} /> Share Quote Room
                        </button>
                        <a
                          href={`/api/crm/quotes/${encodeURIComponent(String(q.id))}/pdf`}
                          className="crm-btn crm-btn-sm"
                        >
                          <Download size={12} /> PDF
                        </a>
                        {canIssue && (
                          <button
                            type="button"
                            className="crm-btn crm-btn-primary crm-btn-sm"
                            onClick={() => handleIssueQuoteGoverned(q)}
                          >
                            <Lock size={12} /> Issue (Governed)
                          </button>
                        )}
                      </div>
                    </div>
                    {items.length > 0 && (
                      <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
                        <table className="crm-table">
                          <thead>
                            <tr>
                              <th>Line item</th>
                              <th>SKU</th>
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
                                  <td style={{ fontWeight: 500 }}>
                                    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                                      <span>{String(li.name)}</span>
                                      {interval && interval !== 'one_time' && (
                                        <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>
                                          {formatHumanLabel(interval)}
                                        </span>
                                      )}
                                    </span>
                                  </td>
                                  <td className="crm-mono crm-dim" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                                    {li.sku ? String(li.sku) : '—'}
                                  </td>
                                  <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {String(li.quantity)}
                                  </td>
                                  <td className="crm-num crm-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {formatCurrencyCents(Number(li.unit_price_cents ?? 0), quoteCurrency)}
                                  </td>
                                  {hasDiscounts && (
                                    <td className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                      {discBps > 0 ? (
                                        <span className="crm-pill crm-pill-ok crm-num" style={{ fontSize: '0.6875rem' }}>
                                          −{(discBps / 100).toFixed(1)}%
                                        </span>
                                      ) : (
                                        <span className="crm-dim">—</span>
                                      )}
                                    </td>
                                  )}
                                  <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>
                                    {formatCurrencyCents(Number(li.line_total_cents ?? 0), quoteCurrency)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        <div className="crm-table-footer">
                          <span className="crm-num">
                            {items.length} line {items.length === 1 ? 'item' : 'items'}, <span className="crm-mono">{quoteCurrency}</span>
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: '0.5rem' }}>
                            <span>Quote total</span>
                            <strong className="crm-num" style={{ color: 'var(--ds-foreground)', fontSize: '0.8125rem' }}>
                              {formatCurrencyCents(Number(q.total_cents ?? 0), quoteCurrency)}
                            </strong>
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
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
              <form className="crm-card" onSubmit={handleAttachDocument}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Upload or Attach Deal Document</h3>
                  <label className="crm-btn crm-btn-sm" style={{ cursor: 'pointer' }}>
                    <Plus size={12} /> Upload File (≤ 5 MB)
                    <input
                      type="file"
                      accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.docx,.xlsx"
                      style={{ display: 'none' }}
                      disabled={busy}
                      onChange={(e) => {
                        const f = e.target.files?.[0] ?? null;
                        void handleUploadDocumentFile(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.625rem', alignItems: 'end' }}>
                  <div className="crm-form-field">
                    <label htmlFor={`${formId}-doc-title`} className="crm-form-label">Document title</label>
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
                    <label htmlFor={`${formId}-doc-kind`} className="crm-form-label">Document kind</label>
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
                    <label htmlFor={`${formId}-doc-ref`} className="crm-form-label">External URI</label>
                    <input
                      id={`${formId}-doc-ref`}
                      className="crm-input crm-mono"
                      style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem' }}
                      required
                      placeholder="r2://crm-docs/msa-2026.pdf"
                      value={docRef}
                      onChange={(e) => setDocRef(e.target.value)}
                    />
                  </div>
                </div>
                <div className="crm-form-footer">
                  <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
                    <input
                      type="checkbox"
                      checked={docSharePortal}
                      onChange={(e) => setDocSharePortal(e.target.checked)}
                    />
                    Share in Buyer Quote Room
                  </label>
                  <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
                    <Plus size={13} /> Attach URI
                  </button>
                </div>
              </form>
              <div className="crm-card">
                {documents.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                    No documents attached yet. Upload PDF/PNG/DOCX files directly or link an external vault URI.
                  </p>
                ) : (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    {documents.map((doc) => {
                      const isBlob = String(doc.storage_ref ?? '').startsWith('blob:');
                      const bytes = Number(doc.byte_size ?? 0);
                      return (
                        <div
                          key={String(doc.id)}
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.75rem',
                            paddingTop: '0.5rem',
                            borderTop: '1px solid var(--ds-line)',
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.8125rem' }}>{String(doc.title)}</div>
                            <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                              {DOC_KIND_LABELS[String(doc.doc_kind)] ?? formatHumanLabel(String(doc.doc_kind))}
                              {bytes > 0 ? `, ${Math.max(1, Math.round(bytes / 1024))} KB` : ''}, {String(doc.storage_ref)}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                            {Boolean(doc.share_with_buyer_portal) && (
                              <span className="crm-pill crm-pill-ok">Shared in Quote Room</span>
                            )}
                            {isBlob && (
                              <a
                                href={`/api/crm/documents/${encodeURIComponent(String(doc.id))}/download`}
                                className="crm-btn crm-btn-sm"
                              >
                                <Download size={12} /> Download
                              </a>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'tasks' && (
            <div className="crm-card">
              <form onSubmit={handleAddTask} style={{ display: 'flex', gap: '0.5rem' }}>
                <input
                  className="crm-input"
                  style={{ flex: 1 }}
                  placeholder={`Add a task linked to ${title}...`}
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                />
                <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm">
                  <Plus size={13} /> Add task
                </button>
              </form>
              {tasks.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  No tasks linked to this record yet.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {tasks.map((t) => {
                    const done = t.status === 'completed';
                    const priority = String(t.priority ?? 'normal');
                    return (
                      <div
                        key={String(t.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                          paddingTop: '0.625rem',
                          borderTop: '1px solid var(--ds-line)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
                          <button
                            type="button"
                            className="crm-btn crm-btn-ghost"
                            style={{ padding: '0.125rem', minHeight: 'auto' }}
                            aria-label={`Toggle task ${String(t.title)}`}
                            onClick={() => toggleTask(t)}
                          >
                            {done ? (
                              <CheckCircle2 size={16} style={{ color: 'var(--ds-success)' }} />
                            ) : (
                              <Circle size={16} style={{ color: 'var(--ds-dim)' }} />
                            )}
                          </button>
                          <span
                            style={{
                              fontSize: '0.8125rem',
                              fontWeight: 500,
                              textDecoration: done ? 'line-through' : 'none',
                              color: done ? 'var(--ds-dim)' : 'var(--ds-foreground)',
                            }}
                          >
                            {String(t.title)}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                          {!done && (
                            <span
                              className={`crm-pill ${
                                priority === 'urgent'
                                  ? 'crm-pill-danger'
                                  : priority === 'high'
                                    ? 'crm-pill-warn'
                                    : ''
                              }`}
                            >
                              {formatHumanLabel(priority)}
                            </span>
                          )}
                          {Boolean(t.due_at) && (
                            <span className="crm-dim crm-num">{formatShortDate(String(t.due_at))}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'history' && (
            <div style={{ display: 'grid', gap: '0.875rem' }}>
              {latestReceipt && (
                <ReceiptAuditSection
                  title="Action Ledger Governance Receipt"
                  audit={{
                    requestId: String(latestReceipt.ledger_action_id ?? latestReceipt.id),
                    revision: history.length,
                    previewDigest: `sha256:${String(latestReceipt.ledger_receipt_id ?? recordId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`,
                    policyBundle: 'archway.crm.stage-gate.v1',
                    receiptId: String(latestReceipt.ledger_receipt_id ?? ''),
                  }}
                />
              )}

              <div className="crm-card">
                <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                  Immutable Property History
                </h3>
                {history.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0 }}>
                    No audit events recorded yet.
                  </p>
                ) : (
                  history.map((h, idx) => {
                    const changes = (h.field_changes_json as Record<string, unknown> | undefined) ?? {};
                    return (
                      <div
                        key={String(h.id)}
                        style={{
                          display: 'grid',
                          gap: '0.375rem',
                          paddingTop: idx > 0 ? '0.75rem' : 0,
                          borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                          <span className="crm-pill crm-mono">{String(h.action)}</span>
                          <span className="crm-dim">
                            via {String(h.source_kind)}, {formatHumanLabel(String(h.actor_kind ?? 'system'))}:{String(h.actor_id)}
                          </span>
                          <span className="crm-dim crm-num" style={{ marginLeft: 'auto' }}>
                            {formatRelativeTime(String(h.occurred_at))}
                          </span>
                        </div>
                        <pre
                          className="crm-mono"
                          style={{
                            margin: 0,
                            padding: '0.5rem 0.75rem',
                            borderRadius: '6px',
                            backgroundColor: 'var(--ds-subtle)',
                            fontSize: '0.75rem',
                            overflowX: 'auto',
                          }}
                        >
                          {JSON.stringify(changes, null, 2)}
                        </pre>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
          </section>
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
          {/* 1. Details / Properties */}
          {isSectionVisible('properties') && (
            <section className="crm-inspector-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                  {isCustom ? 'Schema fields' : 'Details'}
                </h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  {isCustom && <span className="crm-dim crm-mono">{slug}</span>}
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setEditOpen(true)}>
                    Edit
                  </button>
                </div>
              </div>
              <dl className="crm-dl">
                {primaryProps.map((prop) => (
                  <div key={prop.key} style={{ display: 'contents' }}>
                    <dt>{prop.label}</dt>
                    <dd className={prop.valueClass} style={prop.valueStyle} title={prop.titleAttr}>
                      {prop.value}
                    </dd>
                  </div>
                ))}
                {showMoreProps &&
                  secondaryProps.map((prop) => (
                    <div key={prop.key} style={{ display: 'contents' }}>
                      <dt>{prop.label}</dt>
                      <dd className={prop.valueClass} style={prop.valueStyle} title={prop.titleAttr}>
                        {prop.value}
                      </dd>
                    </div>
                  ))}
              </dl>
              {showMoreProps && (
                <div className="crm-record-id-footer">
                  <span>Record ID</span>
                  <span className="crm-mono" title={recordId}>
                    {recordId.slice(0, 8)}…{recordId.slice(-6)}
                  </span>
                </div>
              )}
              {hiddenPropsCount > 0 && (
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  style={{ justifySelf: 'start', paddingInline: '0.25rem', color: 'var(--ds-muted)' }}
                  aria-expanded={showMoreProps}
                  onClick={() => setShowMoreProps((prev) => !prev)}
                >
                  {showMoreProps ? (
                    <>
                      <ChevronUp size={13} /> Show less
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} /> See more <span className="crm-dim">({hiddenPropsCount})</span>
                    </>
                  )}
                </button>
              )}
            </section>
          )}

          {/* 2. Relationship Health */}
          {(slug === 'company' || slug === 'person') && isSectionVisible('relationship_health') && (
            <div className="crm-inspector-section">
              <RelationshipHealthCard
                objectSlug={slug}
                recordId={recordId}
                initialScore={initialContext.relationship ?? null}
                fallbackBreakdown={relationshipBreakdown}
              />
            </div>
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
                  {String(related.company.domain_norm ?? 'No domain')}, {String(related.company.industry ?? 'B2B')}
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
                    <span className="crm-dim crm-num">{related.people.length}</span>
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
                      const rolePillClass =
                        role === 'champion'
                          ? 'crm-pill-ok'
                          : role === 'blocker'
                            ? 'crm-pill-danger'
                            : 'crm-pill-brand';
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
                              <span className={`crm-pill ${rolePillClass}`}>{formatHumanLabel(role)}</span>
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
                  <span className="crm-dim crm-num">{related.deals.length}</span>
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
                      {formatCurrencyCents(Number(d.amount_cents ?? 0), String(d.currency ?? 'USD'))}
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
                  <span className="crm-dim crm-num">{links.length}</span>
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
                          {formatHumanLabel(peerSlug)} <span className="crm-mono">{peerId.slice(0, 8)}</span>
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

          {/* 4. Living GTM Journey & Signal Brief + Account Signals */}
          {!isCustom && (
            <div className="crm-inspector-section">
              <AccountSignalBriefCard
                objectSlug={slug}
                recordId={recordId}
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

          {!isCustom && isSectionVisible('estate_signals') && (
            <div className="crm-inspector-section">
              <EstateSignalsCard objectSlug={slug} recordId={recordId} initialSignals={initialEstateSignals} />
            </div>
          )}

          {/* 5. Meeting Prep */}
          {!isCustom && isSectionVisible('meeting_prep') && (
            <div className="crm-inspector-section">
              <MeetingPrepPanel
                objectSlug={slug}
                recordId={recordId}
                compact={true}
                initialPreps={initialContext.meetingPreps}
              />
            </div>
          )}

          {/* 6. Institutional Memory + collapsed Transcript extract disclosure */}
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
                  <Brain size={14} /> Institutional Memory
                </h2>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={busy}
                  onClick={handleWaterfallEnrich}
                >
                  <Wand2 size={12} /> Enrich
                </button>
              </div>
              {enrichNotice && (
                <div className="crm-dim" style={{ fontSize: '0.75rem', color: 'var(--ds-success)' }}>
                  {enrichNotice}
                </div>
              )}
              {memories.length === 0 ? (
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
              <form
                onSubmit={handleAddMemory}
                style={{ display: 'grid', gap: '0.5rem', paddingTop: '0.625rem', borderTop: '1px solid var(--ds-line)' }}
              >
                <input
                  className="crm-input"
                  aria-label="Institutional memory summary"
                  style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', width: '100%', minWidth: 0 }}
                  placeholder="e.g. Requires Net-30 + SOC 2..."
                  value={memSummary}
                  onChange={(e) => setMemSummary(e.target.value)}
                />
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <CrmSelect
                    ariaLabel="Memory category"
                    size="sm"
                    align="right"
                    value={memCategory}
                    options={MEMORY_CATEGORY_OPTIONS}
                    onChange={(val) => setMemCategory(val as typeof memCategory)}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <button
                    type="submit"
                    className="crm-btn crm-btn-sm"
                    style={{ flexShrink: 0 }}
                    disabled={busy || !memSummary.trim()}
                  >
                    <Plus size={12} /> Save
                  </button>
                </div>
              </form>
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
                          <strong>{p.headline}</strong> — {p.rationale}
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

      <EditRecordDialog
        open={editOpen}
        slug={slug}
        objectMeta={object}
        record={record}
        onClose={() => setEditOpen(false)}
        onSaved={(updated) => {
          setRecord(updated);
          setCrudNotice('Saved changes.');
        }}
      />

      <LinkRecordDialog
        open={linkOpen}
        slug={slug}
        recordId={recordId}
        recordTitle={title}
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

      {archiveOpen && (
        <div
          className="crm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Archive ${title}`}
          onClick={(e) => {
            if (e.target === e.currentTarget && !archiving) setArchiveOpen(false);
          }}
        >
          <div className="crm-modal">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '1.125rem 1.375rem',
                borderBottom: '1px solid var(--ds-line)',
              }}
            >
              <h2 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>Archive {title}?</h2>
              <button
                type="button"
                className="crm-btn crm-btn-ghost"
                onClick={() => setArchiveOpen(false)}
                disabled={archiving}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <div style={{ padding: '1rem 1.375rem', fontSize: '0.875rem', color: 'var(--ds-muted)' }}>
              Archiving removes this record from active Directory, Pipeline, and Search views while preserving its
              immutable audit trail and receipts.
            </div>
            <div
              className="crm-cmd-footer"
              style={{ padding: '0.875rem 1.375rem', flexWrap: 'wrap', gap: '0.625rem' }}
            >
              <span>Audit history and receipts stay preserved.</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <button type="button" className="crm-btn" onClick={() => setArchiveOpen(false)} disabled={archiving}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-danger"
                  disabled={archiving}
                  onClick={handleArchiveRecord}
                >
                  <Archive size={14} />
                  {archiving ? 'Archiving...' : 'Archive record'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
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
            setCrudNotice(`Recorded ${res.deal_outcome === 'won' ? 'Closed Won' : 'Closed Lost'} return stroke (${res.origin_bucket}, ${res.time_in_motion_days}d in motion).`);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
