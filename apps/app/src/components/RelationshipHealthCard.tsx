'use client';

import { useDirectoryAccess } from './TitleTools';

import { Button, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { useEffect, useState } from 'react';
import { Notice } from './Notice';
import {
  formatResponseRateBps,
  RelationshipStrengthBadge,
} from './RelationshipStrengthBadge';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export type RelationshipTier = 'very_strong' | 'strong' | 'warm' | 'weak' | 'cold';
export type RelationshipTrend = 'rising' | 'steady' | 'cooling';
export type RelationshipObjectSlug = 'company' | 'person' | 'deal';

export interface RelationshipTeamConnection {
  actor_id: string;
  score: number;
  interactions: number;
  last_interaction_at: string | null;
}

export interface RelationshipScoreData {
  id: string;
  object_slug: RelationshipObjectSlug;
  record_id: string;
  score: number;
  tier: RelationshipTier;
  emails_sent: number;
  emails_received: number;
  meetings_count: number;
  calls_count: number;
  touch_count?: number;
  median_reply_hours: number | null;
  response_rate_bps?: number | null;
  last_interaction_at: string | null;
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
  strongest_actor_id: string | null;
  strongest_actor_score: number;
  team_connections: RelationshipTeamConnection[];
  trend: RelationshipTrend;
  computed_at: string;
}

export interface RelationshipHealthCardProps {
  objectSlug: RelationshipObjectSlug;
  recordId: string;
  owner?: string;
  initialScore?: RelationshipScoreData | null;
  fallbackBreakdown?: { score: number; band: string } | null;
}

function parseRelationshipPayload(raw: unknown): RelationshipScoreData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.record_id !== 'string' ||
    typeof r.score !== 'number' ||
    !Number.isFinite(r.score) ||
    !['company', 'person', 'deal'].includes(String(r.object_slug))
  ) {
    return null;
  }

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
          score: Number(c.score ?? NaN),
          interactions: Number(c.interactions ?? NaN),
          last_interaction_at:
            typeof c.last_interaction_at === 'string' ? c.last_interaction_at : null,
        }))
        .filter((c) => c.actor_id.length > 0 && Number.isFinite(c.score) && Number.isFinite(c.interactions))
    : [];

  const slugOut: RelationshipObjectSlug =
    r.object_slug === 'person' || r.object_slug === 'deal' ? r.object_slug : 'company';

  return {
    id: String(r.id ?? ''),
    object_slug: slugOut,
    record_id: r.record_id,
    score: Number(r.score),
    tier,
    emails_sent: typeof r.emails_sent === 'number' ? r.emails_sent : Number.NaN,
    emails_received: typeof r.emails_received === 'number' ? r.emails_received : Number.NaN,
    meetings_count: typeof r.meetings_count === 'number' ? r.meetings_count : Number.NaN,
    calls_count: typeof r.calls_count === 'number' ? r.calls_count : Number.NaN,
    touch_count: typeof r.touch_count === 'number' && Number.isFinite(r.touch_count) ? r.touch_count : undefined,
    median_reply_hours:
      typeof r.median_reply_hours === 'number' && Number.isFinite(r.median_reply_hours)
        ? r.median_reply_hours
        : null,
    response_rate_bps:
      typeof r.response_rate_bps === 'number' && Number.isFinite(r.response_rate_bps)
        ? r.response_rate_bps
        : null,
    last_interaction_at:
      typeof r.last_interaction_at === 'string' ? r.last_interaction_at : null,
    last_inbound_at:
      typeof r.last_inbound_at === 'string' ? r.last_inbound_at : null,
    last_outbound_at:
      typeof r.last_outbound_at === 'string' ? r.last_outbound_at : null,
    strongest_actor_id:
      typeof r.strongest_actor_id === 'string' && r.strongest_actor_id.trim().length > 0
        ? r.strongest_actor_id
        : null,
    strongest_actor_score: typeof r.strongest_actor_score === 'number' ? r.strongest_actor_score : Number.NaN,
    team_connections: connections,
    trend,
    computed_at: typeof r.computed_at === 'string' ? r.computed_at : '',
  };
}

function formatReplyHours(hours: number | null): string {
  if (hours == null || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${hours.toFixed(1)}h`;
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
}

export function RelationshipHealthCard({
  objectSlug,
  recordId,
  owner,
  initialScore,
  fallbackBreakdown = null,
}: RelationshipHealthCardProps) {
  const access = useDirectoryAccess();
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
        const result = parseRelationshipPayload(json?.relationship);
        if (!json?.ok || (json.relationship != null && (!result || result.record_id !== recordId || result.object_slug !== objectSlug))) {
          throw Error('Relationship health could not be verified for this record.');
        }
        setScore(result);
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

  const refreshHealth = async (recompute: boolean) => {
    if (recompute && !access.canWrite()) return;
    setRecomputing(true);
    setError(null);
    setNotice(null);
    try {
      if (recompute) {
        const recomputeRes = await fetch('/api/crm/intelligence/relationships/recompute', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        const recomputeJson = (await recomputeRes.json().catch(() => null)) as {
          ok?: boolean;
          error?: { message?: string };
        } | null;
        if (!recomputeRes.ok || recomputeJson?.ok !== true) {
          throw new Error(
            recomputeJson?.error?.message ?? `Recompute failed (${recomputeRes.status}).`,
          );
        }
      }

      const fetchRes = await fetch(
        `/api/crm/objects/${encodeURIComponent(objectSlug)}/records/${encodeURIComponent(recordId)}/relationship`,
      );
      const fetchJson = (await fetchRes.json().catch(() => null)) as {
        ok?: boolean;
        relationship?: unknown;
        error?: { message?: string };
      } | null;
      if (!fetchRes.ok || fetchJson?.ok !== true) {
        throw new Error(
          fetchJson?.error?.message ?? `Could not refresh relationship score (${fetchRes.status}).`,
        );
      }

      const refreshed = parseRelationshipPayload(fetchJson?.relationship);
      if (fetchJson.relationship != null && (!refreshed || refreshed.record_id !== recordId ||
          refreshed.object_slug !== objectSlug)) {
        throw Error('Relationship health could not be verified for this record.');
      }
      setScore(refreshed);
      setNotice(
        refreshed
          ? recompute ? 'Relationship intelligence recomputed.' : 'Relationship health checked.'
          : 'No measured health score available.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recompute request failed.');
    } finally {
      setRecomputing(false);
    }
  };

  const rankedConnections: RelationshipTeamConnection[] = score
    ? score.team_connections.length > 0
      ? [...score.team_connections].sort(
          (a, b) => b.score - a.score || b.interactions - a.interactions,
        )
      : score.strongest_actor_id && [score.strongest_actor_score, score.emails_sent, score.emails_received, score.meetings_count, score.calls_count].every(Number.isFinite)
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

  const evidence = score ? [
    ['Latest interaction',score.last_interaction_at ? formatRelativeTime(score.last_interaction_at) : '—'],
    ...(score.last_inbound_at ? [['Last inbound', formatRelativeTime(score.last_inbound_at)]] : []),
    ...(score.last_outbound_at ? [['Last outbound', formatRelativeTime(score.last_outbound_at)]] : []),
    ...(score.response_rate_bps != null ? [['Response rate', formatResponseRateBps(score.response_rate_bps)]] : []),
    ['Typical reply',formatReplyHours(score.median_reply_hours)],
    ...rankedConnections.map(connection => [
      formatHumanLabel(connection.actor_id) + ' · ' + (Number.isFinite(connection.interactions) ? connection.interactions + ' interactions' : 'Interactions not known'),
      connection.last_interaction_at ? formatRelativeTime(connection.last_interaction_at) : '—',
    ]),
  ] : [];
  return <section className="crm-runs" aria-label="Relationship health" aria-busy={loading || recomputing}>
    <div className="crm-section-head">
      <div style={{display:'inline-flex',alignItems:'center',gap:'0.5rem',flexWrap:'wrap'}}>
        <h2 style={{fontSize:14,fontWeight:500}}>Relationship health</h2>
        {score && (
          <RelationshipStrengthBadge
            objectSlug={objectSlug}
            score={score.score}
            tier={score.tier}
            trend={score.trend}
            touchCount={score.touch_count}
            lastInboundAt={score.last_inbound_at}
            lastOutboundAt={score.last_outbound_at}
            responseRateBps={score.response_rate_bps}
          />
        )}
      </div>
      <Popover>
        <PopoverTrigger asChild><Button variant="ghost" size="sm" aria-label="More relationship details">…</Button></PopoverTrigger>
        <PopoverContent className="crm-view-options">
          {score && <dl className="crm-plain-facts">
            <dt>Score</dt><dd>{score.score}/100 · {formatHumanLabel(score.trend)}</dd>
            {typeof score.touch_count === 'number' && Number.isFinite(score.touch_count) && (
              <div style={{display:'contents'}}><dt>Touches</dt><dd>{score.touch_count}</dd></div>
            )}
            {score.response_rate_bps != null && (
              <div style={{display:'contents'}}><dt>Response rate</dt><dd>{formatResponseRateBps(score.response_rate_bps)}</dd></div>
            )}
            {score.last_inbound_at && (
              <div style={{display:'contents'}}><dt>Last inbound</dt><dd>{formatRelativeTime(score.last_inbound_at)}</dd></div>
            )}
            {score.last_outbound_at && (
              <div style={{display:'contents'}}><dt>Last outbound</dt><dd>{formatRelativeTime(score.last_outbound_at)}</dd></div>
            )}
            {Object.entries({'Emails sent':score.emails_sent,'Emails received':score.emails_received,
              Meetings:score.meetings_count,Calls:score.calls_count}).map(([key,value]) =>
              <div key={key} style={{display:'contents'}}><dt>{key}</dt><dd>{Number.isFinite(value) ? value : 'Not known'}</dd></div>)}
            {rankedConnections.map(connection => <div key={connection.actor_id} style={{display:'contents'}}>
              <dt>{formatHumanLabel(connection.actor_id)}</dt><dd>{Number.isFinite(connection.score) ? connection.score + '/100' : 'Not known'}</dd>
            </div>)}
          </dl>}
          {!score && fallbackBreakdown && Number.isFinite(fallbackBreakdown.score) &&
            <p>Estimated warmth · {formatHumanLabel(fallbackBreakdown.band)} · {fallbackBreakdown.score}/100</p>}
          <button type="button" className="crm-btn crm-btn-sm" disabled={access.paused || loading || recomputing}
            onClick={() => void refreshHealth(true)}>Recompute workspace relationship scores</button>
        </PopoverContent>
      </Popover>
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && !error && <p role="status">{notice}</p>}
    {loading ? <span>Loading relationship health…</span> : score ? <>
      <p className="crm-help">{formatHumanLabel(score.tier)}{owner ? ' · ' + owner : score.strongest_actor_id && ' · ' + formatHumanLabel(score.strongest_actor_id)}
        {score.computed_at && ' · Updated ' + formatRelativeTime(score.computed_at)}</p>
      <div className="crm-work-table"><table className="crm-table"><thead><tr><th>Evidence</th><th>When</th></tr></thead>
        <tbody>{evidence.map(([label,when],index) => <tr key={index}><td>{label}</td><td>{when}</td></tr>)}</tbody>
      </table></div>
      {owner && objectSlug === 'company' && <>
        <Notice title="Score not available."/>
        <p className="crm-muted">There is not enough evidence for a deal score.</p>
      </>}
    </> : <Notice title="Score not available.">There is not enough evidence for a measured score.</Notice>}
    <button type="button" className="crm-btn" disabled={loading || recomputing}
      onClick={() => void refreshHealth(false)}>{recomputing ? 'Updating…' : 'Recheck health'}</button>
  </section>;
}
