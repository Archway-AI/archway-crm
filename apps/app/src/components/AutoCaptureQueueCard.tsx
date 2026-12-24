'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronDown, ChevronUp, RefreshCw, UserPlus, X } from 'lucide-react';
import { asObject, asText, crmRequest, errorMessage } from '@/components/RevenueAgentDrawer';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { formatHumanLabel } from '@/lib/format';

interface CaptureSuggestion {
  id: string;
  status: string;
  sourceKind: string;
  confidence: number;
  personName: string;
  companyName: string;
  email: string;
  domain: string;
  jobTitle: string;
  snippet: string;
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
    confidence: Number(row.confidence) || 0,
    personName: asText(row.person_name, row.full_name, row.display_name) || [asText(row.first_name), asText(row.last_name)].filter(Boolean).join(' '),
    companyName: asText(row.company_name),
    email: asText(row.email, row.email_norm, row.person_email),
    domain: asText(row.domain, row.company_domain),
    jobTitle: asText(row.job_title, row.title),
    snippet: asText(row.source_snippet, row.snippet, row.evidence_snippet),
  };
}

const WRAP_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 };

export function AutoCaptureQueueCard({
  compact = false,
  onAccepted,
  initialSuggestions,
  initialPendingCount,
}: {
  compact?: boolean;
  onAccepted?: () => void;
  initialSuggestions?: Array<Record<string, unknown>>;
  initialPendingCount?: number;
}) {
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
  }, []);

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

  const highConfidence = filterHighConfidenceIds(items ?? []).length;
  // The batch endpoint covers every pending row, including any past this page.
  const hasMore = items !== null && pendingCount > items.length;
  const visible = showAll ? items : items?.slice(0, COMPACT_COUNT);
  const previewNames = (items ?? []).slice(0, 2).map(suggestionName).join(', ');

  if (compact) {
    return (
      <section
        className="crm-capture-strip"
        style={{ overflowWrap: 'anywhere' }}
        aria-label="Zero-Entry Auto-Capture"
        aria-busy={busy !== null}
      >
        <div className="crm-capture-strip-row">
          <div style={{ ...WRAP_ROW, gap: '0.5rem', flex: '1 1 16rem' }}>
            <UserPlus size={14} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} aria-hidden="true" />
            <strong style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Zero-Entry Auto-Capture</strong>
            {items ? (
              <span className={`crm-pill crm-num ${pendingCount > 0 ? 'crm-pill-ok' : ''}`}>
                {pendingCount} pending
              </span>
            ) : !error ? (
              <span className="crm-dim">Loading suggestions...</span>
            ) : null}
            {items && items.length > 0 && !expanded && previewNames && (
              <span className="crm-dim" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {previewNames}
                {items.length > 2 ? ` +${items.length - 2} more` : ''}
              </span>
            )}
            {items?.length === 0 && (
              <span className="crm-dim">All contacts synced</span>
            )}
          </div>
          <div style={{ ...WRAP_ROW, gap: '0.375rem' }}>
            {highConfidence > 0 && (
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                title={`Accepts every pending suggestion with ${formatCaptureConfidence(HIGH_CONFIDENCE)} confidence or higher`}
                disabled={busy !== null}
                onClick={() => void acceptBatch()}
              >
                <Check size={12} aria-hidden="true" />
                {busy === 'batch' ? 'Accepting...' : `Accept High-Confidence (${highConfidence}${hasMore ? '+' : ''})`}
              </button>
            )}
            {items && items.length > 0 && (
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                {expanded ? 'Hide' : 'Review'}
              </button>
            )}
            <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" disabled={busy !== null} onClick={() => void scan()}>
              <RefreshCw size={12} aria-hidden="true" /> {busy === 'scan' ? 'Scanning...' : 'Scan'}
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

        {expanded && visible && visible.length > 0 && (
          <ul style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', margin: 0, padding: 0, listStyle: 'none' }}>
            {visible.map((item) => (
              <SuggestionRow key={item.id} item={item} busy={busy} onDecide={(decision) => void decide(item, decision)} />
            ))}
          </ul>
        )}
        {expanded && items && items.length > COMPACT_COUNT && (
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer' : `Show ${items.length - COMPACT_COUNT} more`}
          </button>
        )}
      </section>
    );
  }

  return (
    <section
      className="crm-card"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)', overflowWrap: 'anywhere' }}
      aria-label="Zero-Entry Auto-Capture"
      aria-busy={busy !== null}
    >
      <div style={{ ...WRAP_ROW, justifyContent: 'space-between' }}>
        <h2 style={{ ...WRAP_ROW, margin: 0, fontSize: '1rem', fontWeight: 600 }}>
          <UserPlus size={16} aria-hidden="true" /> Zero-Entry Auto-Capture
          {items && <span className="crm-pill crm-num">{pendingCount} pending</span>}
        </h2>
        <div style={WRAP_ROW}>
          {highConfidence > 0 && (
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              title={`Accepts every pending suggestion with ${formatCaptureConfidence(HIGH_CONFIDENCE)} confidence or higher`}
              disabled={busy !== null}
              onClick={() => void acceptBatch()}
            >
              <Check size={13} aria-hidden="true" />
              {busy === 'batch' ? 'Accepting...' : `Accept High-Confidence (${highConfidence}${hasMore ? '+' : ''})`}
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
      {details.length > 0 && <div className="crm-dim">{details.join(' · ')}</div>}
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
