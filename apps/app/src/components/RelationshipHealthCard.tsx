'use client';

import { useEffect, useState } from 'react';
import {
  Activity,
  Minus,
  RefreshCw,
  TrendingDown,
  TrendingUp,
  Users,
} from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export type RelationshipTier = 'very_strong' | 'strong' | 'warm' | 'weak' | 'cold';
export type RelationshipTrend = 'rising' | 'steady' | 'cooling';

export interface RelationshipTeamConnection {
  actor_id: string;
  score: number;
  interactions: number;
  last_interaction_at: string | null;
}

export interface RelationshipScoreData {
  id: string;
  object_slug: 'company' | 'person';
  record_id: string;
  score: number;
  tier: RelationshipTier;
  emails_sent: number;
  emails_received: number;
  meetings_count: number;
  calls_count: number;
  median_reply_hours: number | null;
  last_interaction_at: string | null;
  strongest_actor_id: string | null;
  strongest_actor_score: number;
  team_connections: RelationshipTeamConnection[];
  trend: RelationshipTrend;
  computed_at: string;
}

export interface RelationshipHealthCardProps {
  objectSlug: 'company' | 'person';
  recordId: string;
  initialScore?: RelationshipScoreData | null;
  fallbackBreakdown?: { score: number; band: string } | null;
}

const WARMTH_BANDS = ['cold', 'fading', 'warm', 'strong'] as const;
type WarmthBand = (typeof WARMTH_BANDS)[number];

function resolveFallbackWarmth(bandRaw: string): {
  index: number;
  tone: WarmthBand;
  pillClass: string;
} {
  const key = bandRaw.trim().toLowerCase();
  if (key === 'strong' || key === 'very_strong') {
    return { index: 3, tone: 'strong', pillClass: 'crm-pill-ok' };
  }
  if (key === 'warm') {
    return { index: 2, tone: 'warm', pillClass: 'crm-pill-agent' };
  }
  if (key === 'fading' || key === 'weak') {
    return { index: 1, tone: 'fading', pillClass: 'crm-pill-warn' };
  }
  return { index: 0, tone: 'cold', pillClass: '' };
}

const TIER_META: Record<
  RelationshipTier,
  { label: string; pillClass: string; strokeColor: string }
> = {
  very_strong: { label: 'Very Strong', pillClass: 'crm-pill-ok', strokeColor: 'var(--ds-success)' },
  strong: { label: 'Strong', pillClass: 'crm-pill-ok', strokeColor: 'var(--ds-brand)' },
  warm: { label: 'Warm', pillClass: 'crm-pill-agent', strokeColor: 'var(--ds-info)' },
  weak: { label: 'Weak', pillClass: 'crm-pill-warn', strokeColor: 'var(--ds-warning)' },
  cold: { label: 'Cold', pillClass: '', strokeColor: 'var(--ds-dim)' },
};

const TREND_META: Record<
  RelationshipTrend,
  { label: string; pillClass: string; Icon: typeof TrendingUp }
> = {
  rising: { label: 'Rising', pillClass: 'crm-pill-ok', Icon: TrendingUp },
  steady: { label: 'Steady', pillClass: '', Icon: Minus },
  cooling: { label: 'Cooling', pillClass: 'crm-pill-warn', Icon: TrendingDown },
};

function parseRelationshipPayload(raw: unknown): RelationshipScoreData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.record_id !== 'string' || typeof r.score !== 'number') return null;

  const tierRaw = String(r.tier ?? 'cold');
  const tier: RelationshipTier =
    tierRaw === 'very_strong' ||
    tierRaw === 'strong' ||
    tierRaw === 'warm' ||
    tierRaw === 'weak' ||
    tierRaw === 'cold'
      ? tierRaw
      : 'cold';

  const trendRaw = String(r.trend ?? 'steady');
  const trend: RelationshipTrend =
    trendRaw === 'rising' || trendRaw === 'steady' || trendRaw === 'cooling' ? trendRaw : 'steady';

  const connections: RelationshipTeamConnection[] = Array.isArray(r.team_connections)
    ? r.team_connections
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          actor_id: String(c.actor_id ?? ''),
          score: Number(c.score ?? 0),
          interactions: Number(c.interactions ?? 0),
          last_interaction_at:
            typeof c.last_interaction_at === 'string' ? c.last_interaction_at : null,
        }))
        .filter((c) => c.actor_id.length > 0)
    : [];

  return {
    id: String(r.id ?? ''),
    object_slug: r.object_slug === 'person' ? 'person' : 'company',
    record_id: r.record_id,
    score: Number(r.score),
    tier,
    emails_sent: Number(r.emails_sent ?? 0),
    emails_received: Number(r.emails_received ?? 0),
    meetings_count: Number(r.meetings_count ?? 0),
    calls_count: Number(r.calls_count ?? 0),
    median_reply_hours:
      typeof r.median_reply_hours === 'number' && Number.isFinite(r.median_reply_hours)
        ? r.median_reply_hours
        : null,
    last_interaction_at:
      typeof r.last_interaction_at === 'string' ? r.last_interaction_at : null,
    strongest_actor_id:
      typeof r.strongest_actor_id === 'string' && r.strongest_actor_id.trim().length > 0
        ? r.strongest_actor_id
        : null,
    strongest_actor_score: Number(r.strongest_actor_score ?? 0),
    team_connections: connections,
    trend,
    computed_at: typeof r.computed_at === 'string' ? r.computed_at : new Date().toISOString(),
  };
}

function formatReplyHours(hours: number | null): string {
  if (hours == null || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${hours.toFixed(1)}h`;
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
}

function ScoreRing({ score, strokeColor }: { score: number; strokeColor: string }) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(score) ? score : 0)));
  const radius = 25;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);

  return (
    <div
      style={{
        position: 'relative',
        width: 64,
        height: 64,
        flexShrink: 0,
        display: 'grid',
        placeItems: 'center',
      }}
    >
      <svg
        width={64}
        height={64}
        viewBox="0 0 64 64"
        role="img"
        aria-label={`Relationship score ${clamped} out of 100`}
      >
        <circle
          cx={32}
          cy={32}
          r={radius}
          fill="none"
          stroke="var(--ds-line)"
          strokeWidth={5.5}
        />
        <circle
          cx={32}
          cy={32}
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth={5.5}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 32 32)"
        />
      </svg>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          lineHeight: 1.05,
        }}
      >
        <span className="crm-num" style={{ fontSize: '1.0625rem', fontWeight: 700, color: 'var(--ds-foreground)' }}>
          {clamped}
        </span>
        <span className="crm-dim crm-num" style={{ fontSize: '0.625rem' }}>
          /100
        </span>
      </div>
    </div>
  );
}

export function RelationshipHealthCard({
  objectSlug,
  recordId,
  initialScore,
  fallbackBreakdown = null,
}: RelationshipHealthCardProps) {
  const [score, setScore] = useState<RelationshipScoreData | null>(() =>
    initialScore === undefined ? null : initialScore,
  );
  const [loading, setLoading] = useState<boolean>(() => initialScore === undefined);
  const [recomputing, setRecomputing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (initialScore !== undefined) {
      setScore(initialScore);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch(
      `/api/crm/objects/${encodeURIComponent(objectSlug)}/records/${encodeURIComponent(recordId)}/relationship`,
      { signal: controller.signal },
    )
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          relationship?: unknown;
          error?: { message?: string };
        } | null;
        if (!res.ok || json?.ok === false) {
          throw new Error(json?.error?.message ?? `Failed to load relationship score (${res.status}).`);
        }
        setScore(parseRelationshipPayload(json?.relationship));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load relationship health.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [objectSlug, recordId, initialScore]);

  const handleRecompute = async () => {
    setRecomputing(true);
    setError(null);
    setNotice(null);
    try {
      const recomputeRes = await fetch('/api/crm/intelligence/relationships/recompute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const recomputeJson = (await recomputeRes.json().catch(() => null)) as {
        ok?: boolean;
        error?: { message?: string };
      } | null;
      if (!recomputeRes.ok || recomputeJson?.ok === false) {
        throw new Error(
          recomputeJson?.error?.message ?? `Recompute failed (${recomputeRes.status}).`,
        );
      }

      const fetchRes = await fetch(
        `/api/crm/objects/${encodeURIComponent(objectSlug)}/records/${encodeURIComponent(recordId)}/relationship`,
      );
      const fetchJson = (await fetchRes.json().catch(() => null)) as {
        ok?: boolean;
        relationship?: unknown;
        error?: { message?: string };
      } | null;
      if (!fetchRes.ok || fetchJson?.ok === false) {
        throw new Error(
          fetchJson?.error?.message ?? `Could not refresh relationship score (${fetchRes.status}).`,
        );
      }

      const refreshed = parseRelationshipPayload(fetchJson?.relationship);
      setScore(refreshed);
      setNotice(
        refreshed
          ? 'Relationship intelligence recomputed.'
          : 'Recomputed — no logged interactions for this record yet.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recompute request failed.');
    } finally {
      setRecomputing(false);
    }
  };

  const tierInfo = score ? TIER_META[score.tier] : null;
  const trendInfo = score ? TREND_META[score.trend] : null;
  const TrendIcon = trendInfo?.Icon ?? Minus;

  const rankedConnections: RelationshipTeamConnection[] = score
    ? score.team_connections.length > 0
      ? [...score.team_connections].sort(
          (a, b) => b.score - a.score || b.interactions - a.interactions,
        )
      : score.strongest_actor_id
        ? [
            {
              actor_id: score.strongest_actor_id,
              score: score.strongest_actor_score,
              interactions:
                score.emails_sent + score.emails_received + score.meetings_count + score.calls_count,
              last_interaction_at: score.last_interaction_at,
            },
          ]
        : []
    : [];

  return (
    <section
      className="crm-card"
      aria-label="Relationship health"
      aria-busy={loading || recomputing}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'nowrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <h2
          style={{
            margin: 0,
            fontSize: '0.875rem',
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.375rem',
            whiteSpace: 'nowrap',
            minWidth: 0,
          }}
        >
          <Activity size={14} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} />
          Relationship Health
        </h2>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          style={{ minHeight: '1.625rem', padding: '0.1875rem 0.5rem', fontSize: '0.75rem', flexShrink: 0 }}
          disabled={recomputing || loading}
          aria-label="Recompute relationship score"
          title="Recompute relationship score"
          onClick={() => void handleRecompute()}
        >
          <RefreshCw size={11} />
          {recomputing ? 'Updating...' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div
          className="crm-subtle-banner"
          role="alert"
          style={{
            borderColor: 'color-mix(in srgb, var(--ds-danger) 28%, transparent)',
            backgroundColor: 'var(--ds-danger-soft)',
            color: 'var(--ds-danger)',
            fontSize: '0.75rem',
          }}
        >
          <span>{error}</span>
        </div>
      )}

      {notice && !error && (
        <div
          className="crm-dim"
          role="status"
          style={{ fontSize: '0.75rem', color: 'var(--ds-success)' }}
        >
          {notice}
        </div>
      )}

      {loading ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          Loading relationship intelligence...
        </p>
      ) : !score && fallbackBreakdown ? (
        (() => {
          const clampedFallback = Math.max(
            0,
            Math.min(100, Math.round(Number.isFinite(fallbackBreakdown.score) ? fallbackBreakdown.score : 0)),
          );
          const fallbackMeta = resolveFallbackWarmth(fallbackBreakdown.band);
          return (
            <div style={{ display: 'grid', gap: '0.5rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                <span className="crm-mono" style={{ fontSize: '1.0625rem', fontWeight: 700, color: 'var(--ds-foreground)' }}>
                  {clampedFallback}/100
                </span>
                <span className={`crm-pill ${fallbackMeta.pillClass}`}>
                  <span className="crm-pill-dot" aria-hidden="true" />
                  {formatHumanLabel(fallbackBreakdown.band)}
                </span>
              </div>
              <div className="crm-warmth-track" aria-hidden="true">
                {WARMTH_BANDS.map((band, idx) => (
                  <div
                    key={band}
                    className="crm-warmth-seg"
                    data-tone={idx <= fallbackMeta.index ? fallbackMeta.tone : undefined}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.6875rem' }} className="crm-dim">
                {WARMTH_BANDS.map((band, idx) => (
                  <span
                    key={band}
                    style={idx === fallbackMeta.index ? { fontWeight: 600, color: 'var(--ds-foreground)' } : undefined}
                  >
                    {formatHumanLabel(band)}
                  </span>
                ))}
              </div>
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                Baseline warmth score (30-day decay). Recompute to break down team touchpoints and intro paths.
              </p>
            </div>
          );
        })()
      ) : !score ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No interactions analyzed yet. Recompute after logging emails, calls, or meetings.
        </p>
      ) : (
        <>
          {/* Score ring + Tier & Trend pills */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.875rem' }}>
            <ScoreRing score={score.score} strokeColor={tierInfo!.strokeColor} />
            <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <span className={`crm-pill ${tierInfo!.pillClass}`}>
                  <span className="crm-pill-dot" aria-hidden="true" />
                  {tierInfo!.label}
                </span>
                <span className={`crm-pill ${trendInfo!.pillClass}`}>
                  <TrendIcon size={11} aria-hidden="true" />
                  {trendInfo!.label}
                </span>
              </div>
              <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                Last touch{' '}
                <span className="crm-mono">{formatRelativeTime(score.last_interaction_at)}</span>
                {' · '}Updated{' '}
                <span className="crm-mono">{formatRelativeTime(score.computed_at)}</span>
              </div>
            </div>
          </div>

          {/* Interaction stats strip */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(4.75rem, 1fr))',
              gap: '0.5rem',
              padding: '0.625rem',
              borderRadius: 'var(--ds-radius-sm)',
              border: '1px solid var(--ds-line)',
              backgroundColor: 'var(--ds-subtle)',
            }}
          >
            {[
              { label: 'Emails Sent', value: score.emails_sent.toLocaleString('en-US') },
              { label: 'Emails Received', value: score.emails_received.toLocaleString('en-US') },
              { label: 'Meetings', value: score.meetings_count.toLocaleString('en-US') },
              { label: 'Calls', value: score.calls_count.toLocaleString('en-US') },
              { label: 'Median Reply Hours', value: formatReplyHours(score.median_reply_hours) },
            ].map((stat) => (
              <div key={stat.label} style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                <span className="crm-dim" style={{ fontSize: '0.6875rem', lineHeight: 1.25 }}>
                  {stat.label}
                </span>
                <strong className="crm-num" style={{ fontSize: '0.9375rem', color: 'var(--ds-foreground)' }}>
                  {stat.value}
                </strong>
              </div>
            ))}
          </div>

          {/* Warm-Intro Team Connections */}
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
              }}
            >
              <h3
                style={{
                  margin: 0,
                  fontSize: '0.8125rem',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.375rem',
                }}
              >
                <Users size={13} style={{ color: 'var(--ds-muted)' }} />
                Warm-Intro Team Connections
              </h3>
              <span className="crm-dim crm-num">{rankedConnections.length}</span>
            </div>

            {rankedConnections.length === 0 ? (
              <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                No team member interactions recorded yet.
              </p>
            ) : (
              <ol
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: 'none',
                  display: 'grid',
                  gap: '0.5rem',
                }}
              >
                {rankedConnections.map((conn, idx) => {
                  const isStrongest =
                    score.strongest_actor_id != null
                      ? conn.actor_id === score.strongest_actor_id
                      : idx === 0;
                  const connScore = Math.max(0, Math.min(100, Math.round(conn.score)));
                  return (
                    <li
                      key={`${conn.actor_id}-${idx}`}
                      style={{
                        display: 'grid',
                        gap: '0.25rem',
                        paddingTop: idx > 0 ? '0.5rem' : 0,
                        borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.375rem',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                          <span className="crm-dim crm-num" style={{ fontSize: '0.6875rem' }}>
                            #{idx + 1}
                          </span>
                          <span
                            className="crm-mono"
                            style={{
                              fontSize: '0.75rem',
                              fontWeight: isStrongest ? 600 : 500,
                              color: 'var(--ds-foreground)',
                              overflowWrap: 'anywhere',
                            }}
                          >
                            {conn.actor_id}
                          </span>
                          {isStrongest && (
                            <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.6875rem' }}>
                              Best warm intro
                            </span>
                          )}
                        </div>
                        <span className="crm-num" style={{ fontSize: '0.75rem', fontWeight: 600 }}>
                          {connScore}/100
                        </span>
                      </div>

                      <div
                        aria-hidden="true"
                        style={{
                          height: '4px',
                          borderRadius: 'var(--ds-radius-pill)',
                          backgroundColor: 'var(--ds-subtle)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${Math.max(4, connScore)}%`,
                            height: '100%',
                            backgroundColor: isStrongest ? 'var(--ds-brand)' : 'var(--ds-line-strong)',
                          }}
                        />
                      </div>

                      <div
                        className="crm-dim"
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          fontSize: '0.6875rem',
                        }}
                      >
                        <span className="crm-num">
                          {conn.interactions.toLocaleString('en-US')}{' '}
                          {conn.interactions === 1 ? 'interaction' : 'interactions'}
                        </span>
                        <span className="crm-mono">
                          Last touch {formatRelativeTime(conn.last_interaction_at)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </>
      )}
    </section>
  );
}
