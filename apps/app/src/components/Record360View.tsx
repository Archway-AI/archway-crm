'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ReceiptAuditSection } from '@archwayai/ui/decision';
import {
  Archive,
  ArrowLeft,
  ArrowRightLeft,
  Brain,
  CalendarPlus,
  Check,
  CheckCircle2,
  Circle,
  Copy,
  Download,
  ExternalLink,
  FileText,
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
  Sparkles,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import {
  formatCurrencyCents,
  formatHumanLabel,
  formatRelativeTime,
  formatShortDate,
  recordDisplayTitle,
} from '@/lib/format';
import { CpqQuoteBuilder } from './CpqQuoteBuilder';
import { PricingCounterOfferDrawer, StaleDealRescueButton } from './DealDeskAutopilotControls';
import { DealRoomSellerPanel } from './DealRoomSellerPanel';
import { EstateSignalsCard, type EstateSignalsPayload } from './EstateSignalsCard';
import { EditRecordDialog } from './EditRecordDialog';
import { LinkRecordDialog } from './LinkRecordDialog';
import { MeetingPrepPanel } from './MeetingPrepPanel';
import { RelationshipHealthCard, type RelationshipScoreData } from './RelationshipHealthCard';
import { RecordLayoutEditorDrawer, getDefaultRecordLayout, type RecordLayoutConfig } from './RecordLayoutEditorDrawer';
import { DealTransferPipelineDialog } from './DealTransferPipelineDialog';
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

  const { object, history, relationshipBreakdown } = initialContext;
  const title = recordDisplayTitle(slug, record);
  const recordId = String(record.id);
  const isCustom = String(object.kind ?? '') === 'custom';
  const customValues = (record.values_json as Record<string, unknown> | undefined) ?? {};
  const customFields = (object.fields as Array<Record<string, unknown>> | undefined) ?? [];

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
            <span className="crm-pill" style={{ backgroundColor: 'var(--ds-card)' }}>
              {String(object.singular_name ?? slug)}
            </span>
            {slug === 'deal' && (
              <span className="crm-pill crm-pill-brand">
                {formatHumanLabel(String(record.stage_slug ?? ''))} · {Math.round(Number(record.probability_bps ?? 0) / 100)}%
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
                  ? ` · Wt ${formatCurrencyCents(Number(record.weighted_cents), String(record.currency ?? 'USD'))}`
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
                    <Sparkles size={13} /> Ask Revenue Agent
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

      <div className={`crm-360-grid ${isCustom ? 'crm-360-grid-2col' : ''}`}>
        {/* Left column: Relationship Health + Properties + Buying Committee / Linked Records */}
        <aside style={{ display: 'grid', gap: '0.875rem' }}>
          {(slug === 'company' || slug === 'person') && isSectionVisible('relationship_health') && (
            <RelationshipHealthCard
              objectSlug={slug}
              recordId={recordId}
              initialScore={initialContext.relationship ?? null}
              fallbackBreakdown={relationshipBreakdown}
            />
          )}

          {isSectionVisible('properties') && (
          <section className="crm-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                {isCustom ? 'Schema fields' : 'Properties'}
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                {isCustom && <span className="crm-dim crm-mono">{slug}</span>}
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setEditOpen(true)}>
                  Edit
                </button>
              </div>
            </div>
            <dl className="crm-dl">
              <dt>Owner</dt>
              <dd>{String(record.owner_id ?? 'Unassigned')}</dd>

              {slug === 'deal' && (
                <>
                  <dt>Pipeline</dt>
                  <dd>{formatHumanLabel(String(record.pipeline_slug ?? ''))}</dd>
                  <dt>Stage</dt>
                  <dd>{formatHumanLabel(String(record.stage_slug ?? ''))}</dd>
                  <dt>Status</dt>
                  <dd>{formatHumanLabel(String(record.status ?? 'open'))}</dd>
                  {record.days_in_stage !== undefined && (
                    <>
                      <dt>Days in stage</dt>
                      <dd className="crm-mono">{String(record.days_in_stage)}d</dd>
                    </>
                  )}
                </>
              )}

              {slug === 'company' && (
                <>
                  <dt>Domain</dt>
                  <dd
                    className="crm-mono crm-dl-nowrap"
                    style={{ fontSize: '0.75rem' }}
                    title={record.domain_norm ? String(record.domain_norm) : undefined}
                  >
                    {String(record.domain_norm ?? '—')}
                  </dd>
                  <dt>Industry</dt>
                  <dd>{String(record.industry ?? '—')}</dd>
                  <dt>ARR</dt>
                  <dd className="crm-num">
                    {record.arr_cents
                      ? formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? 'USD'))
                      : '—'}
                  </dd>
                  <dt>Lifecycle</dt>
                  <dd>{formatHumanLabel(String(record.lifecycle_stage ?? 'prospect'))}</dd>
                </>
              )}

              {slug === 'person' && (
                <>
                  <dt>Email</dt>
                  <dd
                    className="crm-mono crm-dl-nowrap"
                    style={{ fontSize: '0.75rem' }}
                    title={record.primary_email_norm ? String(record.primary_email_norm) : undefined}
                  >
                    {String(record.primary_email_norm ?? '—')}
                  </dd>
                  <dt>Title</dt>
                  <dd>{String(record.title ?? '—')}</dd>
                  <dt>Consent</dt>
                  <dd>
                    {!consentKey || consentKey === 'unknown' ? (
                      <span className="crm-dim" style={{ fontWeight: 400 }}>Not recorded</span>
                    ) : (
                      formatHumanLabel(consentRaw)
                    )}
                  </dd>
                  <dt>Last contact</dt>
                  <dd className="crm-mono">{formatRelativeTime(record.last_contacted_at ? String(record.last_contacted_at) : null)}</dd>
                </>
              )}

              {isCustom &&
                (customFields.length > 0
                  ? customFields.map((f) => {
                      const fSlug = String(f.slug);
                      const val = customValues[fSlug];
                      const isNumeric = f.field_type === 'money' || f.field_type === 'number' || f.field_type === 'date';
                      return (
                        <div key={fSlug} style={{ display: 'contents' }}>
                          <dt>{String(f.label ?? fSlug)}</dt>
                          <dd className={isNumeric ? 'crm-num' : ''}>
                            {f.field_type === 'money' && typeof val === 'number'
                              ? formatCurrencyCents(val)
                              : val !== undefined && val !== null
                                ? f.field_type === 'select'
                                  ? formatHumanLabel(String(val))
                                  : String(val)
                                : '—'}
                          </dd>
                        </div>
                      );
                    })
                  : Object.entries(customValues).map(([k, v]) => (
                      <div key={k} style={{ display: 'contents' }}>
                        <dt>{formatHumanLabel(k)}</dt>
                        <dd>{String(v ?? '—')}</dd>
                      </div>
                    )))}
            </dl>
            <div className="crm-record-id-footer">
              <span>Record ID</span>
              <span className="crm-mono" title={recordId}>
                {recordId.slice(0, 8)}…{recordId.slice(-6)}
              </span>
            </div>
          </section>
          )}

          {related.company && isSectionVisible('company') && (
            <section className="crm-card">
              <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Company</h2>
              <Link
                href={`/records/company/${String(related.company.id)}`}
                style={{ fontWeight: 600, fontSize: '0.875rem', textDecoration: 'none' }}
              >
                {String(related.company.name)}
              </Link>
              <div className="crm-dim crm-mono">
                {String(related.company.domain_norm ?? 'No domain')} · {String(related.company.industry ?? 'B2B')}
              </div>
            </section>
          )}

          {related.people.length > 0 && isSectionVisible(slug === 'deal' ? 'buying_committee' : 'people') && (
            <section className="crm-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                  <Users size={14} />
                  {slug === 'deal' ? 'Buying Committee' : 'People'}
                </h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                  <span className="crm-dim crm-mono">{related.people.length}</span>
                  <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                    + Add
                  </button>
                </div>
              </div>
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                {related.people.map((p) => {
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
                        paddingTop: '0.5rem',
                        borderTop: '1px solid var(--ds-line)',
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
            </section>
          )}

          {related.deals.length > 0 && isSectionVisible('deals') && (
            <section className="crm-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Related Deals</h2>
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                  + Link
                </button>
              </div>
              {related.deals.map((d) => (
                <div
                  key={String(d.id)}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    paddingTop: '0.5rem',
                    borderTop: '1px solid var(--ds-line)',
                  }}
                >
                  <Link href={`/records/deal/${String(d.id)}`} style={{ fontWeight: 500, textDecoration: 'none', fontSize: '0.8125rem' }}>
                    {String(d.title)}
                  </Link>
                  <span className="crm-num" style={{ fontSize: '0.8125rem', fontWeight: 600 }}>
                    {formatCurrencyCents(Number(d.amount_cents ?? 0), String(d.currency ?? 'USD'))}
                  </span>
                </div>
              ))}
            </section>
          )}

          {isCustom && links.length > 0 && isSectionVisible('linked_records') && (
            <section className="crm-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Linked Records</h2>
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setLinkOpen(true)}>
                  + Link
                </button>
              </div>
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                {links.map((l) => {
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
                        paddingTop: '0.5rem',
                        borderTop: '1px solid var(--ds-line)',
                      }}
                    >
                      <Link href={`/records/${peerSlug}/${peerId}`} style={{ fontSize: '0.8125rem', fontWeight: 500, textDecoration: 'none' }}>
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
            </section>
          )}
        </aside>

        {/* Center column: Estate Underline Tabs (Timeline, Quotes, Tasks, History & Audit) */}
        <section style={{ display: 'grid', gap: '0.875rem', minWidth: 0 }}>
          <div className="crm-underline-bar">
            <div className="crm-underline-tabs" role="tablist">
              <button type="button" className="crm-underline-tab" data-active={tab === 'timeline'} onClick={() => setTab('timeline')}>
                <MessageSquarePlus size={13} />
                Timeline ({activities.length})
              </button>
              {slug === 'deal' && (
                <button type="button" className="crm-underline-tab" data-active={tab === 'quotes'} onClick={() => setTab('quotes')}>
                  <FileText size={13} />
                  Quotes ({quotes.length})
                </button>
              )}
              {slug === 'deal' && (
                <button type="button" className="crm-underline-tab" data-active={tab === 'deal_room'} onClick={() => setTab('deal_room')}>
                  <Handshake size={13} />
                  Deal Room
                </button>
              )}
              <button type="button" className="crm-underline-tab" data-active={tab === 'documents'} onClick={() => setTab('documents')}>
                <FolderOpen size={13} />
                Documents ({documents.length})
              </button>
              <button type="button" className="crm-underline-tab" data-active={tab === 'tasks'} onClick={() => setTab('tasks')}>
                <CheckCircle2 size={13} />
                Tasks ({tasks.length})
              </button>
              <button type="button" className="crm-underline-tab" data-active={tab === 'history'} onClick={() => setTab('history')}>
                <History size={13} />
                History &amp; Audit ({history.length})
              </button>
            </div>
            {tab === 'timeline' && (
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                style={{ marginBottom: '0.375rem' }}
                aria-expanded={showComposer}
                onClick={() => setShowComposer((prev) => !prev)}
              >
                <Mail size={13} />
                {showComposer ? 'Close email' : 'Email'}
              </button>
            )}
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
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>1:1 Email Composer</h3>
                    <span className="crm-dim">Consent-guarded · Signed Reply-To</span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '0.5rem' }}>
                    <input
                      className="crm-input"
                      type="email"
                      required
                      placeholder="Recipient email (e.g. maya@northstar.io)"
                      value={emailTo}
                      onChange={(e) => setEmailTo(e.target.value)}
                    />
                    <input
                      className="crm-input"
                      required
                      placeholder="Subject line"
                      value={emailSubject}
                      onChange={(e) => setEmailSubject(e.target.value)}
                    />
                  </div>
                  <textarea
                    className="crm-textarea"
                    required
                    placeholder="Write your 1:1 follow-up..."
                    value={emailBody}
                    onChange={(e) => setEmailBody(e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                    <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
                      <Send size={13} /> Send &amp; Log
                    </button>
                  </div>
                </form>
              )}
              <form className="crm-card" onSubmit={handleLogActivity}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <select
                    className="crm-select"
                    value={noteKind}
                    onChange={(e) => setNoteKind(e.target.value as 'note' | 'call' | 'meeting')}
                  >
                    <option value="note">Note</option>
                    <option value="call">Call</option>
                    <option value="meeting">Meeting</option>
                  </select>
                  <input
                    className="crm-input"
                    style={{ flex: 1, minWidth: '12rem' }}
                    placeholder="Log a call summary, buyer objection, or next step..."
                    value={noteSummary}
                    onChange={(e) => setNoteSummary(e.target.value)}
                  />
                  <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
                    <Plus size={14} /> Log
                  </button>
                </div>
                <textarea
                  className="crm-textarea"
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
                          <span className="crm-dim crm-mono" style={{ marginLeft: 'auto' }}>
                            {formatHumanLabel(String(a.actor_kind ?? 'system'))} · {formatRelativeTime(String(a.occurred_at))}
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
                const canIssue = status === 'draft' || status === 'pending_approval';
                return (
                  <div key={String(q.id)} className="crm-card">
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-pill crm-mono" style={{ borderRadius: '6px' }}>
                          v{String(q.version_num)}
                        </span>
                        <strong style={{ fontSize: '0.875rem' }}>{String(q.title)}</strong>
                        <span
                          className={`crm-pill ${
                            status === 'sent' || status === 'accepted'
                              ? 'crm-pill-ok'
                              : status === 'pending_approval'
                                ? 'crm-pill-warn'
                                : ''
                          }`}
                        >
                          {formatHumanLabel(status)}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-num" style={{ fontWeight: 600, fontSize: '0.9375rem' }}>
                          {formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'))}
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
                              <th style={{ textAlign: 'right' }}>Unit</th>
                              <th style={{ textAlign: 'right' }}>Total</th>
                            </tr>
                          </thead>
                          <tbody>
                            {items.map((li, i) => (
                              <tr key={String(li.id ?? i)}>
                                <td style={{ fontWeight: 500 }}>{String(li.name)}</td>
                                <td className="crm-mono crm-dim">{String(li.sku ?? '—')}</td>
                                <td className="crm-num" style={{ textAlign: 'right' }}>{String(li.quantity)}</td>
                                <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                                  {formatCurrencyCents(Number(li.unit_price_cents ?? 0))}
                                </td>
                                <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                                  {formatCurrencyCents(Number(li.line_total_cents ?? 0))}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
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
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: '0.5rem' }}>
                  <input
                    className="crm-input"
                    required
                    placeholder="Document title (e.g. W-9 2026, Master MSA)"
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                  />
                  <select
                    className="crm-select"
                    value={docKind}
                    onChange={(e) => setDocKind(e.target.value as typeof docKind)}
                  >
                    <option value="msa">MSA / Agreement</option>
                    <option value="w9">W-9 Tax Form</option>
                    <option value="soc2">SOC 2 Report</option>
                    <option value="order_form">Order Form</option>
                    <option value="proposal_pdf">Proposal PDF</option>
                    <option value="other">Other</option>
                  </select>
                  <input
                    className="crm-input"
                    required
                    placeholder="Or external URI (e.g. r2://crm-docs/msa-2026.pdf)"
                    value={docRef}
                    onChange={(e) => setDocRef(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.75rem' }}>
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
                              {String(doc.doc_kind).toUpperCase()}
                              {bytes > 0 ? ` · ${Math.max(1, Math.round(bytes / 1024))} KB` : ''} · {String(doc.storage_ref)}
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
                            <span className="crm-dim crm-mono">{formatShortDate(String(t.due_at))}</span>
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
                            via {String(h.source_kind)} · {formatHumanLabel(String(h.actor_kind ?? 'system'))}:{String(h.actor_id)}
                          </span>
                          <span className="crm-dim crm-mono" style={{ marginLeft: 'auto' }}>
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

        {/* Right Rail: Account Signals + Meeting Prep + Institutional Memory + Transcript -> CRM */}
        {!isCustom && (
          <aside className="crm-360-rail" style={{ display: 'grid', gap: '0.875rem' }}>
            {isSectionVisible('estate_signals') && (
              <EstateSignalsCard objectSlug={slug} recordId={recordId} initialSignals={initialEstateSignals} />
            )}

            {isSectionVisible('meeting_prep') && (
              <MeetingPrepPanel
                objectSlug={slug}
                recordId={recordId}
                compact={true}
                initialPreps={initialContext.meetingPreps}
              />
            )}

            {isSectionVisible('institutional_memory') && (
              <section className="crm-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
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
                    {memories.slice(0, 6).map((m) => (
                      <div
                        key={String(m.id)}
                        style={{ paddingTop: '0.5rem', borderTop: '1px solid var(--ds-line)', display: 'grid', gap: '0.25rem' }}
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
                  style={{ display: 'grid', gap: '0.375rem', paddingTop: '0.5rem', borderTop: '1px solid var(--ds-line)' }}
                >
                  <input
                    className="crm-input"
                    style={{ fontSize: '0.75rem', width: '100%', minWidth: 0 }}
                    placeholder="e.g. Requires Net-30 + SOC 2..."
                    value={memSummary}
                    onChange={(e) => setMemSummary(e.target.value)}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                    <select
                      className="crm-select"
                      style={{ fontSize: '0.75rem', flex: 1, minWidth: 0 }}
                      value={memCategory}
                      onChange={(e) => setMemCategory(e.target.value as typeof memCategory)}
                    >
                      <option value="objection">Objection</option>
                      <option value="concession">Concession</option>
                      <option value="competitor">Competitor</option>
                      <option value="commitment">Commitment</option>
                      <option value="stakeholder_preference">Preference</option>
                    </select>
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

            {isSectionVisible('transcript_extract') && (
              <section className="crm-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Transcript → CRM</h2>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    {transcriptOpen && <span className="crm-dim">Draft updates</span>}
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      aria-expanded={transcriptOpen}
                      onClick={() => setTranscriptOpen((prev) => !prev)}
                    >
                      {transcriptOpen ? 'Hide' : 'Paste notes'}
                    </button>
                  </div>
                </div>
                {transcriptOpen && (
                  <form onSubmit={handleIngestTranscript} style={{ display: 'grid', gap: '0.625rem' }}>
                    <textarea
                      className="crm-textarea"
                      style={{ minHeight: '4.75rem', fontSize: '0.8125rem' }}
                      placeholder="Paste call notes (e.g. 'Buyer ready for $48k Net-30 quote by Friday.')"
                      value={transcriptText}
                      onChange={(e) => setTranscriptText(e.target.value)}
                    />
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
        )}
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
            <div className="crm-cmd-footer" style={{ padding: '0.875rem 1.375rem' }}>
              <span>Audit history and receipts stay preserved.</span>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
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
    </div>
  );
}
