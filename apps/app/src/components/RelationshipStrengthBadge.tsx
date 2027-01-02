'use client';

import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export type RelationshipBadgeObjectSlug = 'person' | 'company' | 'deal';
export type RelationshipBadgeTier = 'very_strong' | 'strong' | 'warm' | 'weak' | 'cold';
export type RelationshipBadgeTrend = 'rising' | 'steady' | 'cooling';

export interface RelationshipStrengthBadgeProps {
  objectSlug?: RelationshipBadgeObjectSlug;
  score: number | null | undefined;
  tier?: RelationshipBadgeTier;
  trend?: RelationshipBadgeTrend;
  touchCount?: number | null;
  lastInboundAt?: string | null;
  lastOutboundAt?: string | null;
  responseRateBps?: number | null;
  showDetails?: boolean;
}

function classifyTier(score: number): RelationshipBadgeTier {
  if (score >= 80) return 'very_strong';
  if (score >= 60) return 'strong';
  if (score >= 35) return 'warm';
  if (score >= 15) return 'weak';
  return 'cold';
}

function tierColor(tier: RelationshipBadgeTier): string {
  switch (tier) {
    case 'very_strong':
      return 'var(--ds-success, #15803d)';
    case 'strong':
      return 'var(--ds-accent, #2563eb)';
    case 'warm':
      return 'var(--ds-warning, #b45309)';
    case 'weak':
      return 'var(--ds-muted, #6b7280)';
    default:
      return 'var(--ds-dim, #9ca3af)';
  }
}

export function formatResponseRateBps(bps: number | null | undefined): string {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps < 0) return '—';
  const pct = bps / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function RelationshipStrengthBadge({
  objectSlug,
  score,
  tier,
  trend,
  touchCount,
  lastInboundAt,
  lastOutboundAt,
  responseRateBps,
  showDetails = false,
}: RelationshipStrengthBadgeProps) {
  const hasMeasuredScore = typeof score === 'number' && Number.isFinite(score);
  if (!hasMeasuredScore) {
    return (
      <span className="crm-pill crm-dim" title="No measured relationship score yet">
        Score unavailable
      </span>
    );
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const effectiveTier = tier ?? classifyTier(clamped);
  const responseRateText = formatResponseRateBps(responseRateBps);
  const inboundText = lastInboundAt ? formatRelativeTime(lastInboundAt) : '—';
  const outboundText = lastOutboundAt ? formatRelativeTime(lastOutboundAt) : '—';
  const touchesText =
    typeof touchCount === 'number' && Number.isFinite(touchCount) ? `${Math.trunc(touchCount)} touches` : null;

  const tooltipParts = [
    `${objectSlug ? `${formatHumanLabel(objectSlug)} relationship: ` : ''}${clamped}/100 (${formatHumanLabel(effectiveTier)})`,
    ...(trend ? [`Trend: ${formatHumanLabel(trend)}`] : []),
    ...(touchesText ? [touchesText] : []),
    `Response rate: ${responseRateText}`,
    `Last inbound: ${inboundText}`,
    `Last outbound: ${outboundText}`,
  ];

  return (
    <span
      className="crm-relationship-badge"
      title={tooltipParts.join(' · ')}
      style={{
        display: 'inline-flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '0.375rem',
      }}
    >
      <span
        className="crm-pill crm-num"
        aria-label={`Relationship strength ${clamped} out of 100, ${formatHumanLabel(effectiveTier)}`}
        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
      >
        <span
          aria-hidden="true"
          style={{
            width: '0.45rem',
            height: '0.45rem',
            borderRadius: '999px',
            backgroundColor: tierColor(effectiveTier),
            flexShrink: 0,
          }}
        />
        <strong>{clamped}/100</strong>
        <span>{formatHumanLabel(effectiveTier)}</span>
        {trend && <span className="crm-dim">· {formatHumanLabel(trend)}</span>}
      </span>
      {showDetails && (
        <span className="crm-dim crm-num" style={{ fontSize: '0.75rem', display: 'inline-flex', flexWrap: 'wrap', gap: '0.5rem' }}>
          {touchesText && <span>{touchesText}</span>}
          {responseRateBps != null && <span>Response {responseRateText}</span>}
          {lastInboundAt && <span>Inbound {inboundText}</span>}
          {lastOutboundAt && <span>Outbound {outboundText}</span>}
        </span>
      )}
    </span>
  );
}
