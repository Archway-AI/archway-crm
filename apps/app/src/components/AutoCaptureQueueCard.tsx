'use client';

import { useDirectoryAccess } from './TitleTools';

import { Initials } from './Initials';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { SidePanel, Button, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { Check, RefreshCw, UserPlus, X } from 'lucide-react';
import { asObject, asText, crmRequest, errorMessage } from '@/components/RevenueAgentDrawer';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { formatHumanLabel, formatShortDate } from '@/lib/format';

interface CaptureSuggestion {
  id: string;
  status: string;
  sourceKind: string;
  confidence: number;
  owner: string;
  personName: string;
  companyName: string;
  email: string;
  domain: string;
  jobTitle: string;
  snippet: string;
  found: string;
}

const HIGH_CONFIDENCE = 0.8;
const PAGE_LIMIT = 25;
const COMPACT_COUNT = 3;

const SOURCE_LABELS: Record<string, string> = {
  email: 'Gmail / Email',
  calendar: 'Calendar',
  transcript: 'Call Transcript',
  booking: 'Booking',
  deal_room: 'Deal Room',
};

export function formatCaptureConfidence(confidence: number): string {
  if (!Number.isFinite(confidence)) return "Unavailable";
  const percent = Math.round(Number(confidence) * 100);
  return `${Math.min(100, Math.max(0, percent || 0))}%`;
}

export function captureSourceLabel(sourceKind: string): string {
  return SOURCE_LABELS[sourceKind] ?? formatHumanLabel(sourceKind, 'Unknown source');
}

/** Rows without a status count as pending. */
export function filterHighConfidenceIds(
  items: Array<{ id: string; confidence: number; status?: string }>,
  threshold: number = HIGH_CONFIDENCE,
): string[] {
  return items.filter((i) => (i.status ?? 'pending') === 'pending' && i.confidence >= threshold).map((i) => i.id);
}

function parseSuggestion(value: unknown): CaptureSuggestion {
  const row = asObject(value);
  return {
    id: asText(row.id),
    status: asText(row.status) || 'pending',
    sourceKind: asText(row.source_kind),
    // Postgres numerics arrive as strings.
    confidence: typeof row.confidence === 'number' || (typeof row.confidence === 'string' && row.confidence.trim()) ? Number(row.confidence) : NaN,
    owner: asText(row.owner_name, row.owner_id),
    personName: asText(row.person_name, row.full_name, row.display_name) || [asText(row.first_name), asText(row.last_name)].filter(Boolean).join(' '),
    companyName: asText(row.company_name),
    email: asText(row.email, row.email_norm, row.person_email),
    domain: asText(row.domain, row.company_domain),
    jobTitle: asText(row.job_title, row.title),
    found: asText(row.created_at),
    snippet: asText(row.source_snippet, row.snippet, row.evidence_snippet),
  };
}

const WRAP_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 };

export function AutoCaptureQueueCard({
  compact = false, reviewCards = false,
  open, onOpenChange, directory,
  onAccepted,
  initialSuggestions,
  initialPendingCount,
}: {
  compact?: boolean;
  reviewCards?: boolean;
  directory?: boolean;
  open?: boolean;
  onOpenChange?: (value: boolean) => void;
  onAccepted?: () => void;
  initialSuggestions?: Array<Record<string, unknown>>;
  initialPendingCount?: number;
}) {
  const access = useDirectoryAccess();
  const hasInitial = Array.isArray(initialSuggestions);
  const initialKey = hasInitial
    ? stableInitialJsonKey('capture/suggestions', {
        suggestions: initialSuggestions,
        pending: initialPendingCount ?? null,
      })
    : null;
  const [items, setItems] = useState<CaptureSuggestion[] | null>(() =>
    hasInitial ? initialSuggestions.map(parseSuggestion).filter((s) => s.id) : null,
  );
  const [pendingCount, setPendingCount] = useState(() =>
    typeof initialPendingCount === 'number'
      ? initialPendingCount
      : hasInitial
        ? initialSuggestions.length
        : 0,
  );
  const [showAll, setShowAll] = useState(!compact);
  const [expanded, setExpanded] = useState(!compact);
  /** `load`, `scan`, `batch`, or the id of the suggestion being decided. */
  const [busy, setBusy] = useState<string | null>(hasInitial ? null : 'load');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latestLoad = useRef(0);
  const initialRef = useRef({ suggestions: initialSuggestions, pendingCount: initialPendingCount });
  initialRef.current = { suggestions: initialSuggestions, pendingCount: initialPendingCount };
  const appliedInitialKey = useRef<string | null>(initialKey);

  const load = useCallback(async () => {
    const loadId = ++latestLoad.current;
    const json = await crmRequest(`capture/suggestions?status=pending&limit=${PAGE_LIMIT}`);
    if (loadId !== latestLoad.current) return;
    const rows = (Array.isArray(json.suggestions) ? json.suggestions : []).map(parseSuggestion).filter((s) => s.id);
    const total = json.pending_count ?? json.total;
    setItems(rows);
    setPendingCount(typeof total === 'number' ? total : rows.length);
  }, []);

  const run = useCallback(async (key: string, work: () => Promise<string | null>) => {
    if (key !== 'load' && !access.canWrite()) return;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [access.canWrite]);

  const reload = useCallback(() => run('load', () => load().then(() => null)), [load, run]);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && Array.isArray(initialRef.current.suggestions)) {
        appliedInitialKey.current = initialKey;
        const parsed = initialRef.current.suggestions.map(parseSuggestion).filter((s) => s.id);
        setItems(parsed);
        setPendingCount(
          typeof initialRef.current.pendingCount === 'number' ? initialRef.current.pendingCount : parsed.length,
        );
        setBusy(null);
      }
      return;
    }
    appliedInitialKey.current = null;
    void reload();
  }, [reload, initialKey]);

  const scan = () =>
    run('scan', async () => {
      await crmRequest('capture/scan', 'POST');
      await load();
      return 'Scan finished.';
    });

  const acceptBatch = () =>
    run('batch', async () => {
      if (!window.confirm('Accept all pending suggestions with at least 80% confidence, including matches outside this page? This may merge contact details.')) return 'No changes made.';
      const json = await crmRequest('capture/suggestions/accept-batch', 'POST', { min_confidence: HIGH_CONFIDENCE });
      onAccepted?.();
      await load();
      const count = json.accepted_count ?? json.accepted;
      return typeof count === 'number' ? `Accepted ${count} suggestion${count === 1 ? '' : 's'}.` : 'Accepted high-confidence suggestions.';
    });

  const decide = (item: CaptureSuggestion, decision: 'accept' | 'dismiss') =>
    run(item.id, async () => {
      await crmRequest(`capture/suggestions/${encodeURIComponent(item.id)}/${decision}`, 'POST');
      setItems((prev) => prev?.filter((s) => s.id !== item.id) ?? prev);
      setPendingCount((count) => Math.max(0, count - 1));
      if (decision === 'accept') onAccepted?.();
      if (items?.length === 1) await load();
      return `${decision === 'accept' ? 'Accepted' : 'Dismissed'} ${suggestionName(item)}.`;
    });

  const [position, setPosition] = useState(0);
  const highConfidence = filterHighConfidenceIds(items ?? []).length;
  // The batch endpoint covers every pending row, including any past this page.
  const visible = showAll ? items : items?.slice(0, COMPACT_COUNT);
  if (reviewCards) return <>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {items?.map(item=><article key={item.id} className="crm-work-item crm-work-detail">
      <span className="crm-muted">New contact, from {captureSourceLabel(item.sourceKind)}</span>
      <strong>{suggestionName(item)}{item.companyName && ', '+item.companyName}</strong>
      <span>{item.email}</span>
      <span className="crm-muted">Adding a suggestion may merge contact details.</span>
      <div className="crm-panel-buttons">
        <Button variant="secondary" disabled={!!busy} onClick={()=>void decide(item,'accept')}>Add contact</Button>
        <Button variant="ghost" disabled={!!busy} onClick={()=>void decide(item,'dismiss')}>Dismiss suggestion</Button>
      </div>
    </article>)}
  </>;
  if (compact) {
    const changeOpen = onOpenChange ?? setExpanded;
    const index = Math.min(position, (items?.length ?? 0) - 1);
    const current = items?.[index];
    const strong = (items ?? []).filter(item => item.confidence >= HIGH_CONFIDENCE);
    return <>
      {!directory && <div className="crm-work-table">
        {!directory && <div className="crm-work-row crm-work-head">
          <span>What</span><span>Company</span><span>From</span><span>Found</span>
        </div>}
        {items?.map((item, i) => <div key={item.id} className="crm-work-row">
          <div>Add {suggestionName(item)}<div className="crm-muted">{item.jobTitle || item.email}</div></div>
          <span><Initials name={item.companyName}/>{item.companyName || '—'}</span>
          <span>{captureSourceLabel(item.sourceKind)}</span>
          <span>{item.found ? formatShortDate(item.found) : '—'}</span>
          <Button variant="secondary" onClick={() => { setPosition(i); changeOpen(true); }}>Review contact</Button>
        </div>)}
        {!items?.length && <div className="crm-work-row">
          <span>{items ? 'No suggestions waiting' : error ? 'Suggestions unavailable' : 'Loading suggestions…'}</span>
          <Button variant="secondary" onClick={() => changeOpen(true)}>Suggested contacts</Button>
        </div>}
      </div>}
      {error && <p role="alert">{error} <button onClick={() => void reload()}>Try again</button></p>}
      {notice && <p role="status">{notice}</p>}
      {(open ?? expanded) && <SidePanel title="Suggested contacts" onClose={() => changeOpen(false)} footer={
        <div className="crm-panel-buttons">
          {highConfidence > 0 && <Button variant="ink" disabled={access.paused || busy !== null} onClick={() => void acceptBatch()}>
            {busy === 'batch' ? 'Accepting…' : 'Review strong matches'}
          </Button>}
          <Button variant="secondary" disabled={busy !== null} onClick={() => changeOpen(false)}>Close</Button>
        </div>}>
        {access.recovery}
        {error && <p role="alert">{error} <button onClick={() => void reload()}>Try again</button></p>}
        {notice && <p role="status">{notice}</p>}
        {items?.length === 0 && <p>No suggestions waiting. Scan for new contacts.</p>}
        {!current && <Button variant="secondary" disabled={access.paused || !!busy} onClick={() => void scan()}>Scan</Button>}
        {current && <section className="crm-record-form">
          <div>
            <h3>{[suggestionName(current), current.companyName].filter(Boolean).join(' · ')}</h3>
            <p className="crm-muted">{[current.email, `From ${current.sourceKind === 'email' ? 'mail' : captureSourceLabel(current.sourceKind)}${current.found ? ' on ' + formatShortDate(current.found) : ''}`].filter(Boolean).join(' · ')}</p>
          </div>
          <dl className="crm-plain-facts crm-capture-facts">
            <dt>Confidence</dt><dd>{Number.isFinite(current.confidence) ? formatCaptureConfidence(current.confidence) : 'Not known'}</dd>
            <dt>Company</dt><dd>{current.companyName || 'Not known'}</dd>
            <dt>Owner</dt><dd>{current.owner || 'Not known'}</dd>
          </dl>
          <Popover>
            <PopoverTrigger asChild><Button variant="secondary" aria-label="More suggestion actions">More</Button></PopoverTrigger>
            <PopoverContent className="crm-view-options">
              {current?.snippet && <blockquote>{current.snippet}</blockquote>}
              {current && <span>{[current.jobTitle, current.domain].filter(Boolean).join(' · ')}</span>}
              <Button variant="secondary" disabled={access.paused || !!busy} onClick={() => void scan()}>Scan</Button>
              {items && items.length > 1 && <>
                <Button variant="secondary" disabled={!!busy || index < 1} onClick={() => setPosition(index - 1)}>Previous</Button>
                <span>{index + 1} of {items.length} loaded</span>
                <Button variant="secondary" disabled={!!busy || index + 1 >= items.length} onClick={() => setPosition(index + 1)}>Next</Button>
              </>}
            </PopoverContent>
          </Popover>
          <Button variant="secondary" disabled={access.paused || !!busy} onClick={() => void decide(current, 'accept')}>Add {suggestionName(current)}</Button>
          <Button variant="secondary" disabled={access.paused || !!busy} onClick={() => void decide(current, 'dismiss')}>Dismiss suggestion</Button>
          {strong.length > 0 && <div role="note"><strong className="text-sm font-medium">Strong matches use 80% or more.</strong><p className="crm-help">
            {strong.map(suggestionName).join(', ')}. Accepting may merge contact details.</p></div>}
          {strong.length > 0 ? <p className="crm-muted">This includes suggestions beyond the ones on screen.</p>
            : <p>Adding a suggestion may merge contact details.</p>}
        </section>}
      </SidePanel>}
    </>;
  }

  return (
    <section
      className="crm-card"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)', overflowWrap: 'anywhere' }}
      aria-label="Suggested contacts"
      aria-busy={busy !== null}
    >
      <div style={{ ...WRAP_ROW, justifyContent: 'space-between' }}>
        <h2 style={{ ...WRAP_ROW, margin: 0, fontSize: '1rem', fontWeight: 600 }}>
          <UserPlus size={16} aria-hidden="true" /> Suggested contacts
          {items && <span className="crm-pill crm-num">{pendingCount} pending</span>}
        </h2>
        <div style={WRAP_ROW}>
          {highConfidence > 0 && (
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              title={`Accepts every pending suggestion with ${formatCaptureConfidence(HIGH_CONFIDENCE)} confidence or higher`}
              disabled={busy !== null}
              onClick={() => void acceptBatch()}
            >
              <Check size={13} aria-hidden="true" />
              {busy === 'batch' ? 'Accepting...' : 'Review strong matches'}
            </button>
          )}
          <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null} onClick={() => void scan()}>
            <RefreshCw size={13} aria-hidden="true" /> {busy === 'scan' ? 'Scanning...' : 'Scan Sources'}
          </button>
        </div>
      </div>

      {error && (
        <div className="crm-subtle-banner" role="alert">
          <span style={{ flex: 1, minWidth: 0 }}>{error}</span>
          <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null} onClick={() => void reload()}>
            Reload
          </button>
        </div>
      )}
      {notice && <div className="crm-dim" role="status">{notice}</div>}

      {!items && !error && <p className="crm-muted" style={{ margin: 0 }}>Loading suggestions...</p>}
      {items?.length === 0 && (
        <p className="crm-muted" style={{ margin: 0 }}>
          All email, calendar, and transcript contacts are already synced. Run Scan Sources to check new activity.
        </p>
      )}

      {visible && visible.length > 0 && (
        <ul style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', margin: 0, padding: 0, listStyle: 'none' }}>
          {visible.map((item) => (
            <SuggestionRow key={item.id} item={item} busy={busy} onDecide={(decision) => void decide(item, decision)} />
          ))}
        </ul>
      )}
      {items && items.length > COMPACT_COUNT && compact && (
        <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show ${items.length - COMPACT_COUNT} more`}
        </button>
      )}
    </section>
  );
}

function suggestionName(item: CaptureSuggestion): string {
  return item.personName || item.companyName || item.email || item.domain || 'Unnamed contact';
}

function SuggestionRow({ item, busy, onDecide }: { item: CaptureSuggestion; busy: string | null; onDecide: (decision: 'accept' | 'dismiss') => void }) {
  const name = suggestionName(item);
  const details = [item.jobTitle, item.companyName, item.email || item.domain].filter((d) => d && d !== name);
  return (
    <li
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '0.375rem',
        padding: '0.75rem',
        border: '1px solid var(--ds-line)',
        borderRadius: 'var(--ds-radius-sm)',
      }}
    >
      <div style={{ ...WRAP_ROW, justifyContent: 'space-between' }}>
        <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{name}</strong>
        <div style={WRAP_ROW}>
          <span className="crm-pill">{captureSourceLabel(item.sourceKind)}</span>
          <span className={`crm-pill crm-num ${item.confidence >= HIGH_CONFIDENCE ? 'crm-pill-ok' : 'crm-pill-warn'}`} title="Confidence">
            {formatCaptureConfidence(item.confidence)}
          </span>
        </div>
      </div>
      {details.length > 0 && <div className="crm-dim">{details.join(', ')}</div>}
      {item.snippet && (
        <p
          className="crm-muted"
          style={{ margin: 0, fontSize: '0.8125rem', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}
        >
          {item.snippet}
        </p>
      )}
      <div style={WRAP_ROW}>
        <button type="button" className="crm-btn crm-btn-sm" aria-label={`Accept and merge ${name}`} disabled={busy !== null} onClick={() => onDecide('accept')}>
          <Check size={12} aria-hidden="true" /> {busy === item.id ? 'Saving...' : 'Accept & Merge'}
        </button>
        <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" aria-label={`Dismiss ${name}`} disabled={busy !== null} onClick={() => onDecide('dismiss')}>
          <X size={12} aria-hidden="true" /> Dismiss
        </button>
      </div>
    </li>
  );
}
