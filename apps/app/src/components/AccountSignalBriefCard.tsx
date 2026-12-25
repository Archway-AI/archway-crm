'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Check, Eye, EyeOff, GitBranch, Lock, RefreshCw, Sparkles } from 'lucide-react';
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
  onLanePromoted,
}: {
  objectSlug: string;
  recordId: string;
  onLanePromoted?: (lane: 'HIGH' | 'MID' | 'LOW') => void;
}) {
  const [journey, setJourney] = useState<AccountGtmJourneyPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [promoting, setPromoting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadJourney = useCallback(async () => {
    if (objectSlug !== 'person' && objectSlug !== 'company' && objectSlug !== 'deal') {
      setLoading(false);
      return;
    }
    setLoading(true);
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
      }
    } catch {
      // Non-blocking inspector widget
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
                gtm_score: Math.max(prev.gtm_score ?? 0, 90),
              }
            : prev,
        );
        setNotice(
          json.proposal_queued
            ? 'Promoted to HIGH manual lane and queued a human-approval outreach draft on /today.'
            : 'Promoted to HIGH manual lane.',
        );
        onLanePromoted?.('HIGH');
      } else {
        setNotice(json?.error?.message ?? 'Could not promote lane right now.');
      }
    } finally {
      setPromoting(false);
    }
  };

  return (
    <section
      aria-label="Living Account Journey and Signal Brief"
      style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem' }}>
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
          <GitBranch size={14} />
          <span>GTM Journey &amp; Signal Brief</span>
        </h2>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          {journey && journey.motion_lane !== 'HIGH' && (
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={promoting}
              onClick={() => void handlePromoteHigh()}
            >
              <ArrowUpRight size={12} /> {promoting ? 'Promoting...' : 'Promote to HIGH'}
            </button>
          )}
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            aria-label="Refresh GTM journey"
            disabled={loading}
            onClick={() => void loadJourney()}
          >
            <RefreshCw size={11} />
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

      {loading && !journey ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          Loading GTM journey signals...
        </p>
      ) : !journey ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
          No GTM routing signals recorded on this record yet.
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <span
              className={`crm-pill ${
                journey.motion_lane === 'HIGH'
                  ? 'crm-pill-brand'
                  : journey.motion_lane === 'MID'
                    ? 'crm-pill-agent'
                    : ''
              }`}
            >
              {journey.motion_lane} Lane
              {journey.gtm_score !== null ? ` · ${journey.gtm_score}/100` : ''}
            </span>
            {journey.promoted && (
              <span className="crm-pill crm-pill-ok">
                <Sparkles size={10} /> Promoted
                {journey.previous_motion_lane ? ` from ${journey.previous_motion_lane}` : ''}
              </span>
            )}
            {journey.origin_label && (
              <span className="crm-pill" title="Immutable first-touch origin bucket">
                <Lock size={10} /> {journey.origin_label}
              </span>
            )}
            {journey.heard_about_us && (
              <span className="crm-pill">Dark Social: {journey.heard_about_us}</span>
            )}
          </div>

          {journey.stuck_signal && (
            <div
              className="crm-subtle-banner"
              style={{ backgroundColor: 'var(--ds-warning-soft)', color: 'var(--ds-warning)' }}
            >
              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              <span>{journey.stuck_signal}</span>
            </div>
          )}

          {(journey.viewed_paths.length > 0 || journey.skipped_paths.length > 0) && (
            <div
              style={{
                display: 'grid',
                gap: '0.375rem',
                padding: '0.5rem 0.625rem',
                borderRadius: '8px',
                border: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-subtle)',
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
                backgroundColor: 'var(--ds-subtle)',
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
        </div>
      )}
    </section>
  );
}
