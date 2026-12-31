'use client';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Disclosure } from '@archwayai/ui/ui';
import { AlertTriangle, Check, Eye, EyeOff, GitBranch } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export interface AccountJourneyTouch {
  bucket: string;
  bucket_label: string;
  event: string;
  signal_score: number | null;
  captured_at: string;
  source_url: string | null;
}

export interface AccountGtmJourneyPayload {
  object_slug: string;
  record_id: string;
  origin_bucket: string | null;
  origin_label: string | null;
  origin_captured_at: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  motion_lane: 'HIGH' | 'MID' | 'LOW';
  previous_motion_lane: 'HIGH' | 'MID' | 'LOW' | null;
  promoted: boolean;
  gtm_score: number | null;
  fit_score: number | null;
  intent_score: number | null;
  capture_event_count: number;
  distinct_bucket_count: number;
  heard_about_us: string | null;
  viewed_paths: string[];
  skipped_paths: string[];
  stuck_signal: string | null;
  return_stroke: {
    deal_outcome: 'won' | 'lost';
    reason_for_loss: string | null;
    win_reason: string | null;
    competitor: string | null;
    time_in_motion_days: number | null;
    recorded_at: string | null;
  } | null;
  touches: AccountJourneyTouch[];
}

export function AccountSignalBriefCard({
  objectSlug,
  recordId,
  onLanePromoted, footer, companyAction, commerce, relationship, refreshCommerce,
}: {
  objectSlug: string;
  recordId: string;
  footer?: HTMLDivElement | null;
  relationship?: React.ReactNode;
  commerce?: (expanded: boolean, warning?: string) => React.ReactNode;
  refreshCommerce?: () => void;
  companyAction?: React.ReactNode;
  onLanePromoted?: (lane: 'HIGH' | 'MID' | 'LOW') => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [journey, setJourney] = useState<AccountGtmJourneyPayload | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [promoting, setPromoting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadJourney = useCallback(async () => {
    if (objectSlug !== 'person' && objectSlug !== 'company' && objectSlug !== 'deal') {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch(
        `/api/crm/records/${encodeURIComponent(objectSlug)}/${encodeURIComponent(recordId)}/gtm-journey`,
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        journey?: AccountGtmJourneyPayload;
      } | null;
      if (res.ok && json?.ok && json.journey) {
        setJourney(json.journey);
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [objectSlug, recordId]);

  useEffect(() => {
    void loadJourney();
  }, [loadJourney]);

  if (objectSlug !== 'person' && objectSlug !== 'company' && objectSlug !== 'deal') {
    return null;
  }

  const handlePromoteHigh = async () => {
    if (!window.confirm('Move this account to manual outreach? A person will take over follow-up. Review any proposed draft in Today.')) return;
    setPromoting(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/crm/records/${encodeURIComponent(objectSlug)}/${encodeURIComponent(recordId)}/promote-lane`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            target_lane: 'HIGH',
            reason: 'Promoted to HIGH manual lane from Record 360 Signal Brief.',
            queue_today_draft: true,
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        motion_lane?: 'HIGH' | 'MID' | 'LOW';
        proposal_queued?: boolean;
        error?: { message?: string };
      } | null;
      if (res.ok && json?.ok) {
        setJourney((prev) =>
          prev
            ? {
                ...prev,
                previous_motion_lane: prev.motion_lane,
                motion_lane: 'HIGH',
                promoted: true,

              }
            : prev,
        );
        setNotice(
          json.proposal_queued
            ? 'Moved to manual outreach. Review the draft on Today.'
            : 'Moved to manual outreach.',
        );
        onLanePromoted?.('HIGH');
      } else {
        setNotice(json?.error?.message ?? 'Could not promote lane right now.');
      }
    } finally {
      setPromoting(false);
    }
  };

  const warning = journey?.stuck_signal?.replace(/^Repeated (\d+)x views on (.+) without completing step$/, 'Visited $2 $1 times without finishing.');
  return (
    <section
      aria-label="Living Account Journey and Signal Brief"
      style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}
    >
      {notice && (
        <div
          className="crm-subtle-banner"
          role="status"
        >
          <span>{notice}</span>
        </div>
      )}

      {failed && <p role="alert">Could not refresh signals.</p>}
      {loading && !journey ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          Loading account signals...
        </p>
      ) : !journey ? failed ? null : (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          No routing signals recorded on this record yet.
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
          <dl className="crm-plain-facts">
            <dt>First found through</dt><dd>{journey.origin_label || 'Not known'}</dd>
            <dt>Follow-up</dt><dd>{journey.motion_lane === 'HIGH' ? 'Manual outreach' :
              journey.motion_lane === 'MID' ? 'Assisted outreach' : journey.motion_lane === 'LOW' ? 'Nurture' : 'Not known'}</dd>
            <dt>Pages visited</dt><dd>{journey.viewed_paths.join(', ') || 'Not known'}</dd>
            <dt>Last visit</dt><dd>{journey.last_seen_at ? formatRelativeTime(journey.last_seen_at) : 'Not known'}</dd>
          </dl>
          {expanded && <>
          {journey.heard_about_us && <p>Heard about us through · {journey.heard_about_us}</p>}
          <dl className="crm-plain-facts">
            {journey.gtm_score != null && <><dt>Fit score</dt><dd>{journey.gtm_score} out of 100</dd></>}
            {journey.promoted && <><dt>Promoted</dt><dd>{journey.previous_motion_lane ? 'From ' + formatHumanLabel(journey.previous_motion_lane.toLowerCase()) : 'Yes'}</dd></>}
          </dl>

          {(journey.viewed_paths.length > 0 || journey.skipped_paths.length > 0) && (
            <div
              style={{
                display: 'grid',
                gap: '0.375rem',
                padding: '0.5rem 0.625rem',
                borderRadius: '8px',
                border: '1px solid var(--ds-line)',
                fontSize: '0.75rem',
              }}
            >
              {journey.viewed_paths.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem' }}>
                  <span className="crm-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontWeight: 600 }}>
                    <Eye size={11} /> Viewed:
                  </span>
                  {journey.viewed_paths.map((p) => (
                    <span key={p} className="crm-pill crm-pill-ok crm-mono">{p}</span>
                  ))}
                </div>
              )}
              {journey.skipped_paths.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.25rem' }}>
                  <span className="crm-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontWeight: 600 }}>
                    <EyeOff size={11} /> Skipped:
                  </span>
                  {journey.skipped_paths.map((p) => (
                    <span key={p} className="crm-pill crm-mono">{p}</span>
                  ))}
                </div>
              )}
            </div>
          )}

          {journey.return_stroke && (
            <div
              style={{
                padding: '0.5rem 0.625rem',
                borderRadius: '8px',
                border: '1px solid var(--ds-line)',
                display: 'grid',
                gap: '0.1875rem',
                fontSize: '0.75rem',
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <span className={`crm-pill ${journey.return_stroke.deal_outcome === 'won' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                  <Check size={10} /> {journey.return_stroke.deal_outcome === 'won' ? 'Closed Won' : 'Closed Lost'} Return Stroke
                </span>
                {journey.return_stroke.time_in_motion_days !== null && (
                  <span className="crm-dim crm-mono">{journey.return_stroke.time_in_motion_days}d in motion</span>
                )}
                {journey.return_stroke.competitor && (
                  <span className="crm-pill">vs. {journey.return_stroke.competitor}</span>
                )}
              </div>
              {(journey.return_stroke.reason_for_loss || journey.return_stroke.win_reason) && (
                <p style={{ margin: 0, color: 'var(--ds-ink-2)' }}>
                  &ldquo;{journey.return_stroke.reason_for_loss || journey.return_stroke.win_reason}&rdquo;
                </p>
              )}
            </div>
          )}

          {journey.touches.length > 0 && (
            <div style={{ display: 'grid', gap: '0.3125rem' }}>
              <span className="crm-dim" style={{ fontSize: '0.75rem', fontWeight: 600 }}>
                Multi-Touch Capture Timeline ({journey.capture_event_count} events · {journey.distinct_bucket_count} buckets)
              </span>
              <ol style={{ margin: 0, paddingLeft: '1rem', display: 'grid', gap: '0.25rem', fontSize: '0.75rem' }}>
                {journey.touches.slice(-5).map((t, idx) => (
                  <li key={`${t.bucket}:${t.captured_at}:${idx}`}>
                    <strong>{t.bucket_label}</strong> · {formatHumanLabel(t.event)}
                    {t.signal_score !== null ? ` (${t.signal_score}/100)` : ''}
                    <span className="crm-dim"> · {formatRelativeTime(t.captured_at)}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          </>}
        </div>
      )}
      {commerce ? commerce(expanded, warning) : warning && <div className="crm-signal-warning" role="alert"><AlertTriangle size={13}/>{warning}</div>}
      <Button variant="secondary" disabled={loading} onClick={() => {refreshCommerce?.(); void loadJourney();}}>{failed ? 'Try again' : 'Refresh signals'}</Button>
      {companyAction}
      {journey && journey.motion_lane !== 'HIGH' && <>
        <p className="crm-help">Manual outreach moves future follow-up to the owner. Review any proposed draft in Today.</p>
        {footer && createPortal(
          <Button variant="ink" disabled={promoting || loading || failed} onClick={() => void handlePromoteHigh()}>
            {promoting ? 'Promoting...' : 'Review manual outreach'}
          </Button>, footer)}
      </>}
      <Disclosure summary="More" onToggle={event => setExpanded(event.currentTarget.open)}>
        {expanded && relationship}
      </Disclosure>
    </section>
  );
}
