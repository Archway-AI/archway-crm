'use client';

import { Notice } from './Notice';
import { BuyerLinks } from './BuyerLinks';

import { mayLeaveDraft, useDraftNavigation } from '@/lib/draft-navigation';
import { Button, Checkbox, SidePanel } from '@archwayai/ui/ui';
import { BuyerLinkAccess } from './BuyerLinkAccess';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, CheckCircle2, Copy, Link2, ListChecks, Lock, MessagesSquare, OctagonAlert, PenLine, RefreshCw, Trash2 } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  MAP_TEMPLATE_CATALOG,
  SIGNER_ROLES,
  buildDefaultSignerChain,
  buildMapFromTemplate,
  computeMapProgress,
  normalizeSignerSequence,
} from '@/lib/deal-room-helpers';
import type {
  MapTemplateId,
  MilestoneInput,
  MilestoneOwnerSide,
  MilestoneStatus,
  SignerInput,
  SignerRole,
} from '@/lib/deal-room-helpers';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';

interface Milestone extends MilestoneInput {
  id: string;
  status: MilestoneStatus;
}

export interface DealRoomComment {
  id: string;
  author_side: 'buyer' | 'seller';
  author_name: string;
  body_text: string;
  created_at: string;
}

export interface DealRoomReply {
  author_name: string;
  body_text: string;
}

interface QuoteSigner extends SignerInput {
  id: string;
  status: 'pending' | 'signed' | 'declined';
  po_number?: string | null;
  signed_at?: string | null;
}

interface QuoteOption {
  id: string;
  version: number;
  title: string;
  status: string;
}

type SignerDraft = SignerInput & { key: string };

const STATUS_LABELS: Record<MilestoneStatus, string> = {
  pending: 'Not started',
  in_progress: 'In progress',
  completed: 'Done',
  blocked: 'Blocked',
};
const OWNER_LABELS: Record<MilestoneOwnerSide, string> = { buyer: 'Buyer', seller: 'Deal Team', joint: 'Joint' };
const SIGNER_PILL = { pending: '', signed: 'crm-pill-ok', declined: 'crm-pill-danger' } as const;

const MILESTONE_STATUS_OPTIONS: readonly CrmSelectOption[] = (
  Object.entries(STATUS_LABELS) as Array<[MilestoneStatus, string]>
).map(([value, label]) => ({ value, label }));

const MILESTONE_OWNER_OPTIONS: readonly CrmSelectOption[] = (
  Object.entries(OWNER_LABELS) as Array<[MilestoneOwnerSide, string]>
).map(([value, label]) => ({ value, label }));

const SIGNER_ROLE_OPTIONS: readonly CrmSelectOption[] = SIGNER_ROLES.map((role) => ({
  value: role,
  label: formatHumanLabel(role),
}));

const MAP_TEMPLATE_OPTIONS: readonly CrmSelectOption[] = MAP_TEMPLATE_CATALOG.map((tpl) => ({
  value: tpl.id,
  label: tpl.label,
}));

/** The API refuses signer changes on these, so the editor does not offer them. */
const LOCKED_QUOTE_STATUSES = ['accepted', 'expired', 'superseded'];

const DEFAULT_AUTHOR_NAME = 'Deal Team';
const AUTHOR_NAME_KEY = 'archway-crm.deal-room.author-name';

const rowStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 };
const listStyle: CSSProperties = { margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: '0.625rem' };
const itemStyle: CSSProperties = { ...rowStyle, paddingTop: '0.625rem', borderTop: '1px solid var(--ds-line)' };
const controlStyle: CSSProperties = { width: '100%', minWidth: 0 };

// ===========================================================================
// API ACCESS
// ===========================================================================

/** Returns one field of a successful response. A 200 without that field is an error, not an empty result. */
async function requestField<T>(field: string, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const json = (await res.json().catch(() => null)) as
    | ({ ok?: boolean; error?: { message?: string } } & Record<string, unknown>)
    | null;
  if (!res.ok || !json?.ok) throw new Error(json?.error?.message ?? `The request failed (${res.status}).`);
  if (json[field] == null) throw new Error('The server returned an incomplete response.');
  return json[field] as T;
}

function jsonRequest(method: 'POST' | 'PATCH' | 'PUT', body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

function dealUrl(dealId: string, resource: 'milestones' | 'comments'): string {
  return `/api/crm/deals/${encodeURIComponent(dealId)}/${resource}`;
}

/** Shows the reply on the buyer's portal. The API logs it to /inbox in the same transaction. */
export function postDealRoomReply(dealId: string, reply: DealRoomReply): Promise<DealRoomComment> {
  return requestField<DealRoomComment>('comment', dealUrl(dealId, 'comments'), jsonRequest('POST', reply));
}

type LoadState<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

function useApiList<T>(field: string, url: string) {
  const [state, setState] = useState<LoadState<T[]>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    requestField<T[]>(field, url, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setState({ status: 'ready', data });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error', message: errorText(err) });
      });
    return () => controller.abort();
  }, [field, url, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const update = useCallback((change: (data: T[]) => T[]) => {
    setState((prev) => (prev.status === 'ready' ? { status: 'ready', data: change(prev.data) } : prev));
  }, []);

  return { state, reload, update };
}

// ===========================================================================
// SHARED PIECES
// ===========================================================================

function Section({
  title,
  icon,
  busy,
  aside,
  children,
}: {
  title: string;
  icon: ReactNode;
  busy: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="crm-card" aria-label={title} aria-busy={busy}>
      <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function ErrorBanner({ children, onRetry, retryLabel = 'Try again' }: { children: ReactNode; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div
      className="crm-subtle-banner"
      role="alert"
      style={{ backgroundColor: 'var(--ds-danger-soft)', color: 'var(--ds-danger)', overflowWrap: 'anywhere' }}
    >
      <div style={{ minWidth: 0 }}>{children}</div>
      {onRetry && (
        <button type="button" className="crm-btn crm-btn-sm" onClick={onRetry}>
          <RefreshCw size={11} /> {retryLabel}
        </button>
      )}
    </div>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return (
    <p className="crm-muted" style={{ margin: 0 }}>
      {children}
    </p>
  );
}

// ===========================================================================
// PANEL
// ===========================================================================

export function DealRoomSellerPanel({
  dealId,
  dealTitle,
  quotes,
  primaryContactEmail,
  primaryContactName,
}: {
  dealId: string;
  dealTitle: string;
  quotes: Array<Record<string, unknown>>;
  primaryContactEmail?: string;
  primaryContactName?: string;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="crm-buyer-room" key={dealId} role="group" aria-label={`Deal room for ${dealTitle}`} style={{ display: 'grid', gap: '0.875rem', minWidth: 0 }}>
      <div>
      <ActionPlanSection dealId={dealId} adding={adding} setAdding={setAdding}/>
      <QuestionsSection dealId={dealId} contactName={primaryContactName} />
      </div>
      <div>
      <ShareDealRoomSection dealTitle={dealTitle} quotes={quotes} addPlan={()=>setAdding(true)} contactName={primaryContactName} contactEmail={primaryContactEmail} />
      </div>
    </div>
  );
}

// ===========================================================================
// SHARE BUYER DEAL ROOM LINK
// ===========================================================================

function ShareDealRoomSection({ dealTitle, quotes, contactEmail, contactName, addPlan }: { dealTitle: string; contactEmail?: string; contactName?: string; addPlan:()=>void; quotes: Array<Record<string, unknown>> }) {
  const quoteOptions = useMemo<CrmSelectOption[]>(
    () =>
      quotes.map((q) => ({
        value: String(q.id ?? ''),
        label: `${q.version_num == null ? 'Version unknown' : 'v' + q.version_num} · ${String(q.title ?? dealTitle)}`,
      })),
    [dealTitle, quotes],
  );
  const [selectedQuoteId, setSelectedQuoteId] = useState(() => String(quotes[0]?.id ?? ''));
  const [bookingUrl, setBookingUrl] = useState('');
  const [minting, setMinting] = useState(false);
  const [linkOpen,setLinkOpen] = useState(false);
  const [mintedLinks, setMintedLinks] = useState<{ id?: string; quote: string; portalUrl: string; embedUrl: string; expires?: string } | null>(null);
  const [copied, setCopied] = useState<'portal' | 'embed' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedQuoteId && quotes[0]?.id) setSelectedQuoteId(String(quotes[0].id));
  }, [quotes, selectedQuoteId]);

  const selected = quotes.find(item => item.id === selectedQuoteId);
  const quote = toQuoteOptions(quotes).find(item=>item.id===selectedQuoteId);
  const summary = selected && <>
    <p className="crm-help">
      {selected.version_num == null ? 'Version unknown' : 'Quote ' + selected.version_num} · {formatHumanLabel(String(selected.status ?? 'Not known'))} · {typeof selected.total_cents === 'number'
        ? formatCurrencyCents(selected.total_cents, String(selected.currency ?? '')) : 'Amount not known'}
    </p>
    {(quote?.status === 'draft' || quote?.status === 'pending_approval') && <Notice warning title="Wait for approval before sharing. Anyone with the link may see this version now."/>}
  </>;
  if (!quote) return <Muted>No quotes on this deal yet. Create a quote, then choose who signs it and in what order.</Muted>;

  const handleMintRoom = async () => {
    if (!quotes.some(quote => quote.id === selectedQuoteId)) {
      setError('Choose an available quote first.');
      return;
    }
    const cleanBooking = bookingUrl.trim();
    if (cleanBooking && !cleanBooking.startsWith('https://')) {
      setError('Booking call URL must start with https://');
      return;
    }
    setMinting(true);
    setError(null);
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'quote_room',
          target_object_slug: 'quote',
          target_record_id: selectedQuoteId,
          expires_in_hours: 24 * 30,
          config: cleanBooking ? { booking_url: cleanBooking } : {},
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        portal_url?: string;
        portal?: { id?: string; expires_at?: string };
        embed_iframe_url?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.portal_url) {
        setError(json?.error?.message ?? `Could not mint deal room link (${res.status}).`);
        return;
      }
      setLinkOpen(true);
      setMintedLinks({
        id: json.portal?.id,
        quote: quoteOptions.find(option => option.value === selectedQuoteId)?.label ?? 'Version unknown',
        portalUrl: json.portal_url,
        expires: json.portal?.expires_at,
        embedUrl: json.embed_iframe_url ?? `${json.portal_url}?embed=1`,
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setMinting(false);
    }
  };

  const copyLink = async (kind: 'portal' | 'embed', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      window.setTimeout(() => setCopied((prev) => (prev === kind ? null : prev)), 2000);
    } catch {
      setError('Clipboard access denied. Copy the URL manually.');
    }
  };

  const access = mintedLinks && linkOpen ? {
    close: () => setLinkOpen(false),
    addPlan,
    fields: <>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <label className="crm-form-field">Quote shown<input className="crm-input" readOnly value={mintedLinks.quote}/></label>
      {summary}
      <label className="crm-form-field">Meeting<input className="crm-input" readOnly value={bookingUrl || 'None'}/></label>
      <label className="crm-form-field">Hosted link<input className="crm-input" readOnly aria-label="Buyer link" value={mintedLinks.portalUrl}/></label>
      <label className="crm-form-field">Embed address<input className="crm-input" readOnly value={mintedLinks.embedUrl}/></label>
      <label className="crm-form-field">Expires<input className="crm-input" readOnly value={mintedLinks.expires ? formatShortDate(mintedLinks.expires) : "Not known"}/></label>
      <Notice warning title="The link allows viewing and signing."><BuyerLinkAccess expires={mintedLinks.expires}/></Notice>
      <button type="button" className="crm-btn" onClick={()=>void copyLink('portal', mintedLinks.portalUrl)}>{copied==='portal'?'Copied':'Copy link'}</button>
      <button type="button" className="crm-btn" onClick={()=>void copyLink('embed', mintedLinks.embedUrl)}>{copied==='embed'?'Copied':'Copy embed address'}</button>
      <a className="crm-btn" href={mintedLinks.portalUrl} target="_blank" rel="noreferrer">Open as buyer</a>
    </>,
  } : undefined;
  return <>
    <Section title="Link" icon={<Link2 size={16}/>} busy={minting}>
      <div className="crm-form-field">
        <span className="crm-form-label">Quote shown</span>
        <CrmSelect disabled={minting} ariaLabel="Quote version for deal room" size="sm"
          value={selectedQuoteId} options={quoteOptions}
          onChange={value=>{if(mayLeaveDraft()){setMintedLinks(null);setSelectedQuoteId(value);}}}/>
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {summary}
      {quote.status === 'pending_approval' && quotes.filter(item => item.status === 'sent').map(item =>
        <p className="crm-help" key={String(item.id)}>Already sent · {item.version_num == null ? 'Version unknown' : 'Quote ' + item.version_num}
          {typeof item.total_cents === 'number' && ' · ' + formatCurrencyCents(item.total_cents, String(item.currency ?? ''))}</p>)}
      {mintedLinks ? <>
        <div style={rowStyle}>
          <button className="crm-btn" onClick={()=>void copyLink('portal',mintedLinks.portalUrl)}>{copied==='portal'?'Copied':'Copy link'}</button>
          <a className="crm-btn" href={mintedLinks.portalUrl} target="_blank" rel="noreferrer">Open as buyer</a>
        </div>
        <div style={{fontSize:"0.8125rem"}}><BuyerLinkAccess expires={mintedLinks.expires}/></div>
      </> : <>
        <label className="crm-form-field">Meeting (optional)
          <input className="crm-input" type="url" placeholder="https://…" value={bookingUrl}
            disabled={minting} onChange={event=>setBookingUrl(event.target.value)}/>
        </label>
        <BuyerLinkAccess days={30}/>
        <button type="button" className="crm-btn crm-btn-primary" disabled={minting} onClick={()=>void handleMintRoom()}>
          {minting?'Creating…':'Create link'}
        </button>
      </>}
      {mintedLinks && <button type="button" className="crm-btn" onClick={()=>setLinkOpen(true)}>Buyer access</button>}
        <BuyerLinks key={mintedLinks?.id ?? selectedQuoteId} quoteId={selectedQuoteId}
          onRevoked={id=>{if(id===mintedLinks?.id)setMintedLinks(null)}} currentId={mintedLinks?.id}>

        {mintedLinks && <>
          <label className="crm-form-field">Embed address<input className="crm-input" readOnly value={mintedLinks.embedUrl}/></label>
          <button type="button" className="crm-btn" onClick={()=>{setMintedLinks(null);setCopied(null)}}>Set up another link</button>
        </>}
      </BuyerLinks>
    </Section>
    <Section title="Who signs, in order" icon={<PenLine size={16}/>} busy={false}>
      <SignerChain key={quote.id} quote={quote} access={access} contactName={contactName} contactEmail={contactEmail}/>
    </Section>
  </>;
}

// ===========================================================================
// MUTUAL ACTION PLAN
// ===========================================================================

function ActionPlanSection({ dealId, adding, setAdding }: { dealId: string; adding: boolean; setAdding: React.Dispatch<React.SetStateAction<boolean>> }) {
  const url = dealUrl(dealId, 'milestones');
  const { state, reload, update } = useApiList<Milestone>('milestones', url);
  const [templateId, setTemplateId] = useState<MapTemplateId>('enterprise');
  const [loadingTemplate, setLoadingTemplate] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const milestones = state.status === 'ready' ? state.data : [];
  const progress = computeMapProgress(milestones);
  const activeTemplate = MAP_TEMPLATE_CATALOG.find((t) => t.id === templateId) ?? MAP_TEMPLATE_CATALOG[0]!;

  const append = (milestone: Milestone) =>
    update((rows) => [...rows.filter((row) => row.id !== milestone.id), milestone]);
  const replace = (milestone: Milestone) =>
    update((rows) => rows.map((row) => (row.id === milestone.id ? milestone : row)));

  // Reads the plan first and adds only what is missing. The buyer sees every row and there is no
  // delete endpoint, so a retry after a partial load must not create duplicates.
  const loadTemplate = async () => {
    setLoadingTemplate(true);
    setTemplateError(null);
    try {
      const existing = await requestField<Milestone[]>('milestones', url);
      update(() => existing);
      const titles = new Set(existing.map((m) => m.title));
      for (const input of buildMapFromTemplate(templateId, new Date().toISOString())) {
        if (!titles.has(input.title)) append(await requestField<Milestone>('milestone', url, jsonRequest('POST', input)));
      }
    } catch (err) {
      setTemplateError(errorText(err));
    } finally {
      setLoadingTemplate(false);
    }
  };

  return (
    <Section
      title="Plan you share"
      icon={<ListChecks size={16} />}
      busy={state.status === 'loading' || loadingTemplate}
      aside={
        <>{state.status==='ready' && <button type="button" className="crm-btn crm-btn-sm" aria-expanded={adding}
          onClick={()=>setAdding(open=>!open)}>{adding?'Cancel':'Add a step'}</button>}
        {progress.blocked > 0 && (
          <span className="crm-pill crm-pill-danger">
            <OctagonAlert size={11} /> {progress.blocked} blocked
          </span>
        )}</>
      }
    >
      {state.status === 'loading' && <Muted>Loading milestones...</Muted>}
      {state.status === 'error' && <ErrorBanner onRetry={reload}>Could not load milestones. {state.message}</ErrorBanner>}

      {progress.total > 0 && <small>{progress.done} of {progress.total} done. The buyer can tick their own steps.</small>}
      {statusError && <ErrorBanner>Could not update the milestone. {statusError}</ErrorBanner>}

      {milestones.length > 0 && (
        <ul style={listStyle}>
          {milestones.map((milestone) => (
            <MilestoneRow
              key={milestone.id}
              milestone={milestone}
              url={`${url}/${encodeURIComponent(milestone.id)}`}
              onChange={replace}
              onError={setStatusError}
            />
          ))}
        </ul>
      )}

      {state.status === 'ready' && milestones.length === 0 && !loadingTemplate && (
        <Muted>No milestones yet. Load the template or add the first one. The buyer sees this plan in their deal room.</Muted>
      )}

      {templateError && (
        <ErrorBanner onRetry={() => void loadTemplate()} retryLabel="Finish loading">
          The template did not finish loading. {templateError}
        </ErrorBanner>
      )}

      {state.status === 'ready' && (
        <div style={rowStyle}>
          {(milestones.length === 0 || loadingTemplate) && !templateError && (
            <>
              <div style={{ minWidth: '12.5rem' }}>
                <CrmSelect
                  ariaLabel="Plan you share template"
                  size="sm"
                  value={templateId}
                  options={MAP_TEMPLATE_OPTIONS}
                  onChange={(val) => setTemplateId(val as MapTemplateId)}
                />
              </div>
              <button type="button" className="crm-btn crm-btn-sm" disabled={loadingTemplate} onClick={() => void loadTemplate()}>
                <ListChecks size={12} />
                {loadingTemplate
                  ? `Loading ${milestones.length} of ${activeTemplate.milestones.length}...`
                  : `Load ${activeTemplate.label}`}
              </button>
            </>
          )}
        </div>
      )}
      {state.status === 'ready' && adding && <MilestoneForm url={url} onCreated={append} onClose={() => setAdding(false)} />}
    </Section>
  );
}

function MilestoneRow({
  milestone,
  url,
  onChange,
  onError,
}: {
  milestone: Milestone;
  url: string;
  onChange: (milestone: Milestone) => void;
  onError: (message: string | null) => void;
}) {
  const [saving, setSaving] = useState(false);
  const { status } = milestone;
  const done = status === 'completed';

  const setStatus = async (next: MilestoneStatus) => {
    setSaving(true);
    onError(null);
    onChange({ ...milestone, status: next });
    try {
      onChange(await requestField<Milestone>('milestone', url, jsonRequest('PATCH', { status: next })));
    } catch (err) {
      onChange(milestone);
      onError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li style={itemStyle}>
      <Checkbox checked={done} disabled={saving}
        aria-label={`${done ? 'Reopen' : 'Mark done'}: ${milestone.title}`}
        onCheckedChange={() => void setStatus(done ? 'in_progress' : 'completed')} />
      <div className="crm-plan-step" style={{display:"grid",gap:2}}>
        <span
          style={{
            fontSize: '0.875rem',
            fontWeight: 500,
            overflowWrap: 'anywhere',

          }}
        >
          {milestone.title}
        </span>
        <small className="crm-dim">{milestone.owner_name || OWNER_LABELS[milestone.owner_side]}</small>
      </div>
      <div style={{textAlign:"right"}} className={!done && !milestone.due_date && status !== 'blocked' ? 'crm-plan-waiting' : undefined}>
      <CrmSelect
        ariaLabel={`Status of ${milestone.title}`}
        size="xs"
        align="right"
        value={status}
        options={MILESTONE_STATUS_OPTIONS}
        disabled={saving}
        style={{width:'auto',border:0,background:'transparent',boxShadow:'none',fontSize:'.8125rem',color:status==='blocked'?'var(--ds-warning)':'var(--ds-muted)'}}
        triggerLabel={status==='blocked'?'Blocked':milestone.due_date ? (done?'':'Due ')+formatShortDate(milestone.due_date) : done?'Done':'Waiting'}
        onChange={(val) => void setStatus(val as MilestoneStatus)}
      />
      </div>
    </li>
  );
}

function MilestoneForm({ url, onCreated, onClose }: { url: string; onCreated: (milestone: Milestone) => void; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [ownerSide, setOwnerSide] = useState<MilestoneOwnerSide>('joint');
  const [ownerName, setOwnerName] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const titleId = `${formId}-title`;
  const ownerSideId = `${formId}-owner-side`;
  const ownerNameId = `${formId}-owner-name`;
  const dueDateId = `${formId}-due-date`;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    setError(null);
    const input: MilestoneInput = {
      title: title.trim(),
      owner_side: ownerSide,
      owner_name: ownerName.trim() || null,
      due_date: dueDate || null,
    };
    try {
      onCreated(await requestField<Milestone>('milestone', url, jsonRequest('POST', input)));
      setTitle('');
      setOwnerName('');
      setDueDate('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="crm-form-panel">
      <div className="crm-form-field">
        <label htmlFor={titleId} className="crm-form-label">Milestone</label>
        <input
          id={titleId}
          className="crm-input"
          required
          maxLength={240}
          placeholder="e.g. Approve delivery schedule"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div className="crm-form-grid">
        <div className="crm-form-field">
          <label htmlFor={ownerSideId} className="crm-form-label">Owner side</label>
          <CrmSelect
            id={ownerSideId}
            ariaLabel="Milestone owner"
            value={ownerSide}
            options={MILESTONE_OWNER_OPTIONS}
            onChange={(val) => setOwnerSide(val as MilestoneOwnerSide)}
          />
        </div>
        <div className="crm-form-field">
          <label htmlFor={ownerNameId} className="crm-form-label">Owner name (optional)</label>
          <input
            id={ownerNameId}
            className="crm-input"
            maxLength={160}
            placeholder="e.g. Buyer Legal"
            value={ownerName}
            onChange={(e) => setOwnerName(e.target.value)}
          />
        </div>
        <div className="crm-form-field">
          <label htmlFor={dueDateId} className="crm-form-label">Due date (optional)</label>
          <input id={dueDateId} className="crm-input" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </div>
      </div>
      {error && <ErrorBanner>Could not add the milestone. {error}</ErrorBanner>}
      <div className="crm-form-footer" style={{ justifyContent: 'flex-start' }}>
        <button type="submit" className="crm-btn crm-btn-sm" disabled={saving || !title.trim()}>
           {saving ? 'Adding...' : 'Add to plan'}
        </button>
        <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onClose}>
          Close
        </button>
      </div>
    </form>
  );
}

// ===========================================================================
// QUOTE MULTI-SIGNER CHAIN
// ===========================================================================

function toQuoteOptions(quotes: Array<Record<string, unknown>>): QuoteOption[] {
  return quotes
    .map((q) => ({
      id: String(q.id),
      version: Number(q.version_num ?? 0),
      title: String(q.title ?? 'Untitled quote'),
      status: String(q.status ?? 'draft'),
    }))
    .sort((a, b) => b.version - a.version);
}

type BuyerAccess = { fields: ReactNode; close: () => void; addPlan: () => void };

function SignerChain({ quote, contactName, contactEmail, access }: { quote: QuoteOption; contactName?: string; contactEmail?: string; access?: BuyerAccess }) {
  const url = `/api/crm/quotes/${encodeURIComponent(quote.id)}/signers`;
  const { state, reload, update } = useApiList<QuoteSigner>('signers', url);

  const signingStarted = state.status==='ready' && state.data.some(s=>s.status!=='pending');
  if (state.status==='ready' && !signingStarted && !LOCKED_QUOTE_STATUSES.includes(quote.status)) {
    return <SignerChainEditor url={url} saved={state.data} access={access}
      contact={{name:contactName,email:contactEmail}} onSaved={signers=>update(()=>signers)} onReload={reload}/>;
  }
  const content = state.status==='loading' ? <Muted>Loading signers...</Muted>
    : state.status==='error' ? <ErrorBanner onRetry={reload}>Could not load signers. {state.message}</ErrorBanner>
    : <LockedSignerChain quote={quote} signers={state.data} signingStarted={signingStarted}/>;
  return access ? <SidePanel title="Buyer access" onClose={access.close} footer={<Button variant="secondary" onClick={access.close}>Close</Button>}>
    <div className="crm-setting-stack">{access.fields}{content}
      <button className="crm-btn" onClick={()=>{access.close();access.addPlan()}}>Add plan step</button>
    </div>
  </SidePanel> : content;
}

function LockedSignerChain({ quote, signers, signingStarted }: { quote: QuoteOption; signers: QuoteSigner[]; signingStarted: boolean }) {
  return (
    <>
      <div className="crm-subtle-banner">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <Lock size={13} style={{ flexShrink: 0 }} />
          {signingStarted
            ? 'Signing has started, so this chain can no longer change.'
            : `This quote is ${formatHumanLabel(quote.status).toLowerCase()}, so its signers cannot change.`}
        </span>
      </div>
      {signers.length === 0 ? (
        <Muted>This quote has no signer chain.</Muted>
      ) : (
        <ol style={listStyle}>
          {signers.map((signer, index) => (
            <li key={signer.id} style={itemStyle}>
              <span className="crm-dim crm-mono">{index + 1}</span>
              <div style={{ flex: '1 1 10rem', minWidth: 0, display: 'grid', gap: '0.125rem' }}>
                <strong style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>{signer.signer_name}</strong>
                <span className="crm-dim" style={{ overflowWrap: 'anywhere' }}>
                  {signer.signer_role && formatHumanLabel(signer.signer_role) + ' · '}{signer.signer_email}
                  {signer.po_number ? ` · PO ${signer.po_number}` : ''}
                </span>
              </div>
              <span className={`crm-pill ${SIGNER_PILL[signer.status]}`}>
                {signer.status === 'signed' && <CheckCircle2 size={11} />}
                {formatHumanLabel(signer.status)}
                {signer.signed_at ? ` ${formatShortDate(signer.signed_at)}` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

let draftCount = 0;
function toDraft({ signer_role, signer_name, signer_email }: SignerInput): SignerDraft {
  draftCount += 1;
  return { key: `signer-${draftCount}`, signer_role, signer_name, signer_email };
}

function chainFingerprint(signers: readonly SignerInput[]): string {
  return JSON.stringify(signers.map((s) => [s.signer_role, s.signer_name, s.signer_email]));
}

function SignerChainEditor({
  access,
  url,
  saved,
  contact,
  onSaved,
  onReload,
}: {
  url: string;
  access?: BuyerAccess;
  saved: QuoteSigner[];
  contact: { name?: string; email?: string };
  onSaved: (signers: QuoteSigner[]) => void;
  onReload: () => void;
}) {
  const [rows, setRows] = useState<SignerDraft[]>(() => saved.map(toDraft));
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const formId = useId();
  const chain = normalizeSignerSequence(rows);
  const dirty = chainFingerprint(rows) !== chainFingerprint(saved);

  useDraftNavigation(dirty);
  const edit = (next: SignerDraft[]) => {
    setRows(next);
    setNotice(null);
  };
  const editRow = (key: string, change: Partial<SignerInput>) =>
    edit(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const swap = (from: number, to: number) => {
    const next = [...rows];
    [next[from], next[to]] = [next[to]!, next[from]!];
    edit(next);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!chain.valid) {
      setShowErrors(true);
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const signers = await requestField<QuoteSigner[]>('signers', url, jsonRequest('PUT', { signers: chain.signers }));
      onSaved(signers);
      setRows(signers.map(toDraft));
      setShowErrors(false);
      setNotice(
        signers.length === 0
          ? 'Signer chain cleared. This quote now needs one signature.'
          : `Signer chain saved with ${signers.length} step${signers.length === 1 ? '' : 's'}.`,
      );
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const editor = (
    <form id={formId} onSubmit={handleSave} noValidate style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
      {rows.length === 0 ? (
        <Muted>
          {dirty
            ? 'No signers left. Save to clear the chain, so the quote needs one signature.'
            : 'No signer chain yet, so this quote needs one signature. Use the suggested order or add steps to require more.'}
        </Muted>
      ) : (
        <ol className={access ? "crm-signing-order" : undefined} style={listStyle}>
          {access && <li className="crm-dim" style={{display:'grid',gridTemplateColumns:'42% 1fr'}}><span>Signing order</span><span>Name</span></li>}
          {rows.map((row, index) => {
            const step = index + 1;
            const roleId = `${row.key}-role`;
            const nameId = `${row.key}-name`;
            const emailId = `${row.key}-email`;
            return (
              <li key={row.key}>
                <details open={showErrors || !row.signer_email || !row.signer_name}>
                  <summary style={{display:'grid',alignItems:'center',gridTemplateColumns:access?'42% 1fr auto':'2rem 1fr auto',cursor:'pointer',paddingBlock:'.35rem',borderBottom:'1px solid var(--ds-line)'}}>
                    <span className="crm-dim" style={{fontSize:".8125rem"}}>{access ? formatHumanLabel(row.signer_role) : step}</span>
                    <span>{row.signer_name || 'New signer'}{!access && <small className="crm-dim" style={{display:'block'}}>{formatHumanLabel(row.signer_role)}</small>}</span>
                    {access ? <span className="crm-btn crm-btn-sm">Move</span> : <span className="crm-muted" style={{fontSize:".8125rem"}}>Waiting</span>}
                  </summary>
                <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
                  <span className="crm-pill crm-mono">Step {step}</span>
                  <span style={{ display: 'inline-flex', gap: '0.25rem' }}>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      aria-label={`Move step ${step} up`}
                      disabled={saving || index === 0}
                      onClick={() => swap(index, index - 1)}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      aria-label={`Move step ${step} down`}
                      disabled={saving || index === rows.length - 1}
                      onClick={() => swap(index, index + 1)}
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      aria-label={`Remove step ${step}`}
                      disabled={saving}
                      onClick={() => edit(rows.filter((r) => r.key !== row.key))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </span>
                </div>
                <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(10.5rem, 1fr))' }}>
                  <div className="crm-form-field">
                    <label htmlFor={roleId} className="crm-form-label">Role</label>
                    <CrmSelect
                      id={roleId}
                      ariaLabel={`Step ${step} role`}
                      value={row.signer_role}
                      options={SIGNER_ROLE_OPTIONS}
                      disabled={saving}
                      onChange={(val) => editRow(row.key, { signer_role: val as SignerRole })}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={nameId} className="crm-form-label">Full name</label>
                    <input
                      id={nameId}
                      aria-label={`Step ${step} signer name`}
                      className="crm-input"
                      maxLength={160}
                      placeholder="e.g. Priya Raman"
                      value={row.signer_name}
                      disabled={saving}
                      onChange={(e) => editRow(row.key, { signer_name: e.target.value })}
                    />
                  </div>
                  <div className="crm-form-field">
                    <label htmlFor={emailId} className="crm-form-label">Email</label>
                    <input
                      id={emailId}
                      aria-label={`Step ${step} signer email`}
                      className="crm-input"
                      type="email"
                      placeholder="name@example.com"
                      value={row.signer_email}
                      disabled={saving}
                      onChange={(e) => editRow(row.key, { signer_email: e.target.value })}
                    />
                  </div>
                </div>
                {index === 0 && <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={saving}
          onClick={() => edit(buildDefaultSignerChain(rows, contact).map(toDraft))}
        >
          Use legal, finance, then business
        </button>}
                </details>
              </li>
            );
          })}
        </ol>
      )}

      {showErrors && !chain.valid && (
        <ErrorBanner>
          {chain.errors.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </ErrorBanner>
      )}
      {saveError && (
        <ErrorBanner onRetry={onReload} retryLabel="Reload chain">
          Could not save the signer chain. {saveError}
        </ErrorBanner>
      )}
      {notice && (
        <div className="crm-subtle-banner" role="status" style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}>
          <span>{notice}</span>
        </div>
      )}

      <div style={rowStyle}>
        {rows.length === 0 && <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={saving}
          onClick={() => edit(buildDefaultSignerChain(rows, contact).map(toDraft))}
        >
          Use legal, finance, then business
        </button>}
        <button
          type="button"
          className={access ? 'crm-btn crm-btn-sm' : 'crm-btn crm-btn-sm crm-add-signer'}
          disabled={saving}
          style={{width:access ? "100%" : undefined}}
          onClick={() => edit([...rows, toDraft({ signer_role: 'business', signer_name: '', signer_email: '' })])}
        >
           {access ? "Add signer" : "Add"}
        </button>
        {!access && dirty && <button type="submit" className="crm-btn crm-btn-sm" disabled={saving || !dirty}>
          {saving ? 'Saving...' : 'Save signer order'}
        </button>}
        {dirty && <span className="crm-dim">Unsaved changes</span>}
      </div>
    </form>
  );
  if (!access) return editor;
  const close = () => { if (!saving) access.close(); };
  return <SidePanel title="Buyer access" onClose={close} footer={<div className="crm-panel-buttons">
    <Button variant="ink" type="submit" form={formId} disabled={saving || !dirty}>{saving?'Saving…':'Save signer order'}</Button>
    <Button variant="secondary" onClick={close} disabled={saving}>Close</Button>
  </div>}>
    <div className="crm-setting-stack">
      {access.fields}
      {editor}
      <button className="crm-btn" disabled={saving} onClick={()=>{close();access.addPlan()}}>Add plan step</button>
    </div>
  </SidePanel>;
}

// ===========================================================================
// DEAL ROOM Q&A
// ===========================================================================

function QuestionsSection({ dealId, contactName }: { dealId: string; contactName?: string }) {
  const { state, reload, update } = useApiList<DealRoomComment>('comments', dealUrl(dealId, 'comments'));
  const [sendingId, setSendingId] = useState<string | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const comments = state.status === 'ready' ? state.data : [];

  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [comments.length]);

  const sendReply = async (reply: DealRoomReply) => {
    const draft: DealRoomComment = {
      id: `sending-${Date.now()}`,
      author_side: 'seller',
      created_at: new Date().toISOString(),
      ...reply,
    };
    setSendingId(draft.id);
    update((rows) => [...rows, draft]);
    try {
      const posted = await postDealRoomReply(dealId, reply);
      update((rows) => [...rows.filter((row) => row.id !== draft.id && row.id !== posted.id), posted]);
    } catch (err) {
      update((rows) => rows.filter((row) => row.id !== draft.id));
      throw err;
    } finally {
      setSendingId(null);
    }
  };

  return (
    <Section
      title="Questions from the buyer"
      icon={<MessagesSquare size={16} />}
      busy={state.status === 'loading'}
      aside={
        <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" disabled={state.status === 'loading' || sendingId !== null} onClick={reload}>
           Refresh
        </button>
      }
    >
      <small className="crm-dim" style={{fontSize:".8125rem"}}>Also in your inbox</small>
      {state.status === 'loading' && <Muted>Loading messages...</Muted>}
      {state.status === 'error' && <ErrorBanner onRetry={reload}>Could not load messages. {state.message}</ErrorBanner>}
      {state.status === 'ready' && comments.length === 0 && (
        <Muted>No messages yet. Questions the buyer asks in their deal room appear here and in the inbox.</Muted>
      )}

      {comments.length > 0 && (
        <div
          ref={threadRef}
          role="log"
          aria-label="Deal room messages"
          tabIndex={0}
          style={{ display: 'grid', gap: '0.625rem', maxHeight: '22rem', overflowY: 'auto', minWidth: 0 }}
        >
          {comments.map((comment) => {
            const fromBuyer = comment.author_side === 'buyer';
            return (
              <article
                key={comment.id}
                style={{
                  display: 'grid',
                  gap: '0.375rem',
                  minWidth: 0,
                  paddingBlock: '0.375rem',

                }}
              >
                <div style={rowStyle}>
                  <span className="crm-initials" aria-hidden="true">{comment.author_name.trim().split(/\s+/).slice(0,2).map(part => part[0]).join('').toUpperCase()}</span>
                  <strong style={{ fontSize: '0.8125rem', minWidth: 0, overflowWrap: 'anywhere' }}>{comment.author_name}</strong>
                  <span className="crm-muted">{fromBuyer ? 'Buyer' : 'Deal team'}</span>
                  <span className="crm-help">
                    {comment.id === sendingId ? 'Sending...' : formatShortDate(comment.created_at)}
                  </span>
                </div>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {comment.body_text}
                </p>
              </article>
            );
          })}
        </div>
      )}

      <div style={{ paddingTop: '0.75rem', borderTop: '1px solid var(--ds-line)' }}>
        <DealRoomReplyComposer placeholder="Reply. Everyone with the link sees it." onSend={sendReply} />
      </div>
    </Section>
  );
}

function readAuthorName(): string {
  try {
    return window.localStorage.getItem(AUTHOR_NAME_KEY) || DEFAULT_AUTHOR_NAME;
  } catch {
    return DEFAULT_AUTHOR_NAME;
  }
}

function rememberAuthorName(name: string): void {
  try {
    window.localStorage.setItem(AUTHOR_NAME_KEY, name);
  } catch {
    // Blocked storage only means the name has to be typed again next time.
  }
}

/**
 * `onSend` rejects when the reply was not posted. The composer then keeps the text and shows the reason.
 *
 * The name is always sent, because the API would otherwise show the buyer a raw user id.
 */
export function DealRoomReplyComposer({ placeholder, onSend, roomTitle, roomSubtitle, onEmail, onClose }: { roomSubtitle?: string; onEmail?:()=>void; roomTitle?: string; onClose?: () => void; placeholder: string; onSend: (reply: DealRoomReply) => Promise<void> }) {
  const [authorName, setAuthorName] = useState(DEFAULT_AUTHOR_NAME);
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();

  useEffect(() => setAuthorName(readAuthorName()), []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    const author_name = authorName.trim() || DEFAULT_AUTHOR_NAME;
    setSending(true);
    setError(null);
    try {
      await onSend({ author_name, body_text: body.trim() });
      rememberAuthorName(author_name);
      setBody('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  useDraftNavigation(!!onClose && !!body.trim());
  const close = () => {
    if (!sending && (!body.trim() || window.confirm('Discard your unsent buyer room reply?'))) onClose?.();
  };
  const author = (
        <span className={onClose ? 'crm-form-field' : undefined}
          style={onClose ? {width:'100%'} : { ...rowStyle, flex: '1 1 12rem' }}>
          <label htmlFor={nameId} className="crm-form-label">
            Buyer sees
          </label>
          <input
            id={nameId}
            className="crm-input"
            style={onClose ? {width:'100%'} : { flex: '1 1 7rem', minWidth: 0, maxWidth: '14rem' }}
            placeholder={DEFAULT_AUTHOR_NAME}
            maxLength={160}
            value={authorName}
            disabled={sending}
            onChange={(e) => setAuthorName(e.target.value)}
          />
        </span>
  );
  const composer = (
    <form id={nameId + '-reply'} onSubmit={handleSubmit} style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}>
      {onEmail && <div className="crm-form-field"><label className="crm-form-label" htmlFor={nameId + '-channel'}>Reply by</label>
        <CrmSelect id={nameId + '-channel'} ariaLabel="Reply by" disabled={sending} value="room" options={[{value:'room',label:'Buyer room'},{value:'email',label:'Email'}]}
          onChange={value=>{if(value==='email' && (!body.trim() || window.confirm('Discard your unsent buyer room reply?')))onEmail()}} />
      </div>}
      {onClose && <label className="crm-form-label" htmlFor={nameId + '-message'}>Reply</label>}
      <textarea id={nameId + '-message'}
        aria-label="Deal room reply"
        className="crm-textarea"
        style={{...controlStyle, fontSize:'.875rem', ...(!onClose && {minHeight:'2.25rem'})}}
        rows={onClose ? 3 : 1}
        required
        maxLength={5000}
        placeholder={placeholder}
        value={body}
        disabled={sending}
        onChange={(e) => setBody(e.target.value)}
      />
      {onClose && <p className="crm-muted">Everyone with the buyer room link can read this. Team notes stay in CRM.</p>}
      {error && <ErrorBanner>Your reply was not posted. {error}</ErrorBanner>}
      {(onClose || body.trim()) && <div style={{ ...rowStyle, justifyContent: 'space-between' }}>
        {author}
        {!onClose && <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={sending || !body.trim()}>
           {sending ? 'Posting...' : 'Post to buyer room'}
        </button>}
      </div>}
    </form>
  );
  if (!onClose) return composer;
  return <SidePanel title="Reply in buyer room" onClose={close} footer={<div className="crm-panel-buttons">
    <Button variant="ink" type="submit" form={nameId + '-reply'} disabled={sending || !body.trim()}>
      {sending ? 'Posting…' : 'Post to buyer room'}
    </Button>
    <Button variant="secondary" disabled={sending} onClick={close}>Cancel</Button>
  </div>}>
    <div><span className="font-medium">{roomTitle}</span>{roomSubtitle && <p className="crm-muted">{roomSubtitle}</p>}</div>
    <Notice title="Shared with the buyer." />
    {composer}

  </SidePanel>;
}
