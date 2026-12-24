'use client';

import Link from 'next/link';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowUpRight,
  Database,
  ExternalLink,
  FileText,
  Globe,
  Sparkles,
  X,
} from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatShortDate, recordDisplayTitle } from '@/lib/format';

export type AccountGradeLetter = 'A' | 'B' | 'C';
export type WarmthLabel = 'Strong' | 'Warm' | 'Active' | 'Quiet';
export type PastelTone = 'emerald' | 'blue' | 'amber' | 'rose' | 'purple' | 'slate';

export interface ReasoningFactor {
  label: string;
  value: string;
  tone: PastelTone;
}

export interface ReasoningSource {
  id: string;
  kind: 'domain' | 'activity' | 'ledger' | 'profile';
  label: string;
  meta: string;
  href?: string;
  external?: boolean;
}

export interface DerivedAccountGrade {
  grade: AccountGradeLetter;
  score: number;
  warmth: WarmthLabel;
  tone: PastelTone;
  pillPrimary: string;
  pillLabel: string;
  summary: string;
  factors: ReasoningFactor[];
  sources: ReasoningSource[];
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function formatOwnerLabel(ownerId: string): string {
  const clean = ownerId.trim();
  if (!clean) return 'Unassigned';
  if (/^[a-z0-9._-]+$/i.test(clean) && !clean.includes('_')) {
    return clean.charAt(0).toUpperCase() + clean.slice(1);
  }
  return formatHumanLabel(clean);
}

function safeDomainHref(domain: string): string | undefined {
  const clean = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return DOMAIN_RE.test(clean) ? `https://${clean}` : undefined;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function detectObjectKind(
  row: Record<string, unknown>,
  objectSlug?: string,
): 'company' | 'person' | 'deal' | 'custom' {
  if (objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal') {
    return objectSlug;
  }
  if (objectSlug) return 'custom';
  if (
    'relationship_score' in row ||
    'primary_email_norm' in row ||
    'first_name' in row ||
    'last_name' in row
  ) {
    return 'person';
  }
  if (
    'stage_slug' in row ||
    'amount_cents' in row ||
    'probability_bps' in row ||
    'days_in_stage' in row
  ) {
    return 'deal';
  }
  if (
    'arr_cents' in row ||
    'domain_norm' in row ||
    'lifecycle_stage' in row ||
    'industry' in row
  ) {
    return 'company';
  }
  return 'custom';
}

function toneDotColor(tone: PastelTone): string {
  switch (tone) {
    case 'emerald':
      return 'var(--ds-success)';
    case 'blue':
      return 'var(--ds-info)';
    case 'amber':
      return 'var(--ds-warning)';
    case 'rose':
      return 'var(--ds-danger)';
    case 'purple':
      return '#7c3aed';
    default:
      return 'var(--ds-dim)';
  }
}

export function deriveAccountGrade(
  row: Record<string, unknown>,
  objectSlug?: string,
): DerivedAccountGrade {
  const kind = detectObjectKind(row, objectSlug);
  const owner = readText(row.owner_id);
  const ownerLabel = formatOwnerLabel(owner);
  const currency = readText(row.currency) || 'USD';

  if (kind === 'person') {
    const rawScore = readFiniteNumber(row.relationship_score);
    const title = readText(row.title);
    const email = readText(row.primary_email_norm);
    const consent = (readText(row.consent_state) || 'unknown').toLowerCase();
    const lastContacted = readText(row.last_contacted_at);
    const createdAt = readText(row.created_at);
    const emailDomain = email.includes('@') ? email.split('@')[1]?.trim().toLowerCase() ?? '' : '';

    const derivedNumeric =
      rawScore !== null
        ? clampScore(rawScore)
        : clampScore(
            42 +
              (title ? 14 : 0) +
              (email ? 12 : 0) +
              (owner ? 8 : 0) +
              (consent === 'granted' ? 12 : consent === 'withdrawn' || consent === 'revoked' ? -24 : 0),
          );

    const optedOut = consent === 'withdrawn' || consent === 'revoked' || consent === 'do_not_contact';
    const grade: AccountGradeLetter =
      optedOut ? 'C' : derivedNumeric >= 75 ? 'A' : derivedNumeric >= 52 ? 'B' : 'C';
    const warmth: WarmthLabel = optedOut
      ? 'Quiet'
      : derivedNumeric >= 80
        ? 'Strong'
        : derivedNumeric >= 62
          ? 'Warm'
          : derivedNumeric >= 45
            ? 'Active'
            : 'Quiet';
    const tone: PastelTone = optedOut
      ? 'rose'
      : warmth === 'Strong'
        ? 'emerald'
        : warmth === 'Warm'
          ? 'blue'
          : warmth === 'Active'
            ? 'amber'
            : 'slate';

    const pillPrimary = rawScore !== null ? String(derivedNumeric) : grade;
    const roleClause = title ? `${title} with` : 'Contact with';
    const recencyClause = lastContacted
      ? `Last recorded engagement on ${formatShortDate(lastContacted)}.`
      : createdAt
        ? `Tracked in directory since ${formatShortDate(createdAt)}.`
        : 'No recent engagement timestamp logged yet.';
    const summary = optedOut
      ? `${roleClause} ${derivedNumeric}/100 warmth, currently suppressed because outreach consent is ${formatHumanLabel(consent).toLowerCase()}. ${recencyClause}`
      : `${roleClause} ${derivedNumeric}/100 relationship warmth and ${formatHumanLabel(consent).toLowerCase()} status, covered by ${ownerLabel}. ${recencyClause}`;

    const factors: ReasoningFactor[] = [
      {
        label: 'Relationship score',
        value: `${derivedNumeric}/100 · ${warmth}`,
        tone,
      },
      {
        label: 'Decision role',
        value: title || 'Title not enriched',
        tone: title ? 'purple' : 'slate',
      },
      {
        label: 'Outreach consent',
        value: formatHumanLabel(consent),
        tone: consent === 'granted' ? 'emerald' : optedOut ? 'rose' : 'slate',
      },
      {
        label: 'Team connection',
        value: owner ? ownerLabel : 'Unassigned',
        tone: owner ? 'blue' : 'slate',
      },
    ];

    const sources: ReasoningSource[] = [
      {
        id: 'person-domain',
        kind: emailDomain ? 'domain' : 'profile',
        label: emailDomain ? 'Email & Domain Profile' : 'Contact Profile',
        meta: email ? `${email}${title ? ` · ${title}` : ''}` : title || 'Directory person record',
        href: emailDomain ? safeDomainHref(emailDomain) : undefined,
        external: Boolean(emailDomain && safeDomainHref(emailDomain)),
      },
      {
        id: 'person-activity',
        kind: 'activity',
        label: 'CRM Activity Recency',
        meta: lastContacted
          ? `Last contacted ${formatShortDate(lastContacted)}`
          : createdAt
            ? `Created ${formatShortDate(createdAt)}`
            : 'Awaiting first touch',
      },
      {
        id: 'person-ledger',
        kind: 'ledger',
        label: 'Relationship Health Ledger',
        meta: `Score ${derivedNumeric}/100 · ${formatHumanLabel(consent)} · Owner ${ownerLabel}`,
      },
    ];

    return {
      grade,
      score: derivedNumeric,
      warmth,
      tone,
      pillPrimary,
      pillLabel: `${pillPrimary} · ${warmth}`,
      summary,
      factors,
      sources,
    };
  }

  if (kind === 'deal') {
    const amountCents = readFiniteNumber(row.amount_cents) ?? 0;
    const stageSlug = (readText(row.stage_slug) || 'qualification').toLowerCase();
    const status = (readText(row.status) || 'open').toLowerCase();
    const daysInStage = readFiniteNumber(row.days_in_stage) ?? 0;
    const isRotting = Boolean(row.is_rotting);
    const probBps = readFiniteNumber(row.probability_bps) ?? 0;
    const linkedCount = readFiniteNumber(row.linked_count) ?? 0;
    const companyName = readText(row.company_name);
    const closeDate = readText(row.close_date);
    const stageEnteredAt = readText(row.stage_entered_at);

    let score: number;
    let grade: AccountGradeLetter;
    let warmth: WarmthLabel;
    let tone: PastelTone;

    if (status === 'won' || stageSlug === 'closed_won') {
      score = 96;
      grade = 'A';
      warmth = 'Strong';
      tone = 'emerald';
    } else if (status === 'lost' || stageSlug === 'closed_lost') {
      score = 22;
      grade = 'C';
      warmth = 'Quiet';
      tone = 'rose';
    } else {
      const amountBoost =
        amountCents >= 10_000_000
          ? 24
          : amountCents >= 4_000_000
            ? 18
            : amountCents >= 1_000_000
              ? 12
              : amountCents > 0
                ? 6
                : 0;
      const stageBoost =
        probBps >= 7500 || stageSlug === 'negotiation'
          ? 18
          : probBps >= 5000 || stageSlug === 'proposal'
            ? 14
            : probBps >= 3000 || stageSlug === 'sample_review'
              ? 8
              : 4;
      const coverageBoost = (linkedCount >= 2 ? 8 : linkedCount === 1 ? 4 : 0) + (owner ? 4 : 0);
      const velocityAdjust = isRotting ? -12 : daysInStage > 14 ? -6 : daysInStage > 0 && daysInStage <= 7 ? 6 : 0;

      score = clampScore(40 + amountBoost + stageBoost + coverageBoost + velocityAdjust);
      grade = score >= 76 ? 'A' : score >= 56 ? 'B' : 'C';
      warmth = isRotting
        ? 'Active'
        : score >= 80
          ? 'Strong'
          : score >= 64
            ? 'Warm'
            : score >= 46
              ? 'Active'
              : 'Quiet';
      tone = isRotting
        ? 'amber'
        : warmth === 'Strong'
          ? 'emerald'
          : warmth === 'Warm'
            ? 'blue'
            : warmth === 'Active'
              ? 'amber'
              : 'slate';
    }

    const formattedAmount = formatCurrencyCents(amountCents, currency);
    const stageLabel = formatHumanLabel(stageSlug);
    const summary = isRotting
      ? `${formattedAmount} deal in ${stageLabel} has aged ${daysInStage}d without stage progression, elevating slip risk. Covered by ${ownerLabel}${closeDate ? ` with a ${formatShortDate(closeDate)} target close` : ''}.`
      : status === 'won'
        ? `${formattedAmount} closed-won opportunity anchored by ${ownerLabel}${companyName ? ` for ${companyName}` : ''}.`
        : status === 'lost'
          ? `${formattedAmount} closed-lost opportunity previously in ${stageLabel}.`
          : `${formattedAmount} deal in ${stageLabel}${daysInStage > 0 ? ` (${daysInStage}d in stage)` : ''}${linkedCount > 0 ? ` with ${linkedCount} linked stakeholder${linkedCount === 1 ? '' : 's'}` : ''}. Owned by ${ownerLabel}${closeDate ? ` targeting ${formatShortDate(closeDate)}` : ''}.`;

    const factors: ReasoningFactor[] = [
      {
        label: 'Deal size & stage',
        value: `${formattedAmount} · ${stageLabel}`,
        tone: amountCents >= 4_000_000 ? 'emerald' : 'blue',
      },
      {
        label: 'Stage velocity',
        value: isRotting
          ? `${daysInStage}d in stage (aging)`
          : daysInStage > 0
            ? `${daysInStage}d in stage`
            : formatHumanLabel(status),
        tone: isRotting ? 'rose' : daysInStage <= 7 ? 'emerald' : 'amber',
      },
      {
        label: 'Committee & owner',
        value: `${ownerLabel}${linkedCount > 0 ? ` · ${linkedCount} linked` : ''}`,
        tone: linkedCount >= 2 ? 'purple' : owner ? 'blue' : 'slate',
      },
    ];

    const sources: ReasoningSource[] = [
      {
        id: 'deal-profile',
        kind: 'profile',
        label: 'Opportunity & Account Profile',
        meta: `${companyName || 'Direct pipeline record'} · Status ${formatHumanLabel(status)}`,
      },
      {
        id: 'deal-activity',
        kind: 'activity',
        label: 'CRM Stage Activity',
        meta: stageEnteredAt
          ? `Entered ${stageLabel} ${formatShortDate(stageEnteredAt)} (${daysInStage}d)`
          : closeDate
            ? `Target close ${formatShortDate(closeDate)}`
            : `Stage ${stageLabel}`,
      },
      {
        id: 'deal-ledger',
        kind: 'ledger',
        label: 'Deal & Pipeline Ledger',
        meta: `${formattedAmount}${probBps > 0 ? ` · ${Math.round(probBps / 100)}% win prob` : ''}${linkedCount > 0 ? ` · ${linkedCount} stakeholders` : ''}`,
      },
    ];

    return {
      grade,
      score,
      warmth,
      tone,
      pillPrimary: grade,
      pillLabel: `${grade} · ${warmth}`,
      summary,
      factors,
      sources,
    };
  }

  if (kind === 'company') {
    const arrCents = readFiniteNumber(row.arr_cents) ?? 0;
    const lifecycle = (readText(row.lifecycle_stage) || 'prospect').toLowerCase();
    const industry = readText(row.industry);
    const domain = readText(row.domain_norm);
    const updatedAt = readText(row.updated_at);
    const createdAt = readText(row.created_at);

    const arrBoost =
      arrCents >= 100_000_000
        ? 28
        : arrCents >= 50_000_000
          ? 22
          : arrCents >= 25_000_000
            ? 16
            : arrCents > 0
              ? 10
              : 0;
    const lifecycleBoost =
      lifecycle === 'customer'
        ? 22
        : lifecycle === 'partner'
          ? 16
          : lifecycle === 'prospect'
            ? 12
            : lifecycle === 'churned'
              ? -24
              : 6;
    const profileBoost = (domain ? 4 : 0) + (industry ? 4 : 0) + (owner ? 4 : 0);

    const score = clampScore(38 + arrBoost + lifecycleBoost + profileBoost);
    const grade: AccountGradeLetter =
      lifecycle === 'churned' ? 'C' : score >= 80 ? 'A' : score >= 60 ? 'B' : 'C';
    const warmth: WarmthLabel =
      lifecycle === 'churned'
        ? 'Quiet'
        : score >= 88
          ? 'Strong'
          : score >= 72
            ? 'Warm'
            : score >= 52
              ? 'Active'
              : 'Quiet';
    const tone: PastelTone =
      lifecycle === 'churned'
        ? 'rose'
        : warmth === 'Strong'
          ? 'emerald'
          : warmth === 'Warm'
            ? 'blue'
            : warmth === 'Active'
              ? 'amber'
              : 'slate';

    const arrLabel = arrCents > 0 ? formatCurrencyCents(arrCents, currency) : 'Unrecorded ARR';
    const lifecycleLabel = formatHumanLabel(lifecycle);
    const summary =
      lifecycle === 'churned'
        ? `Grade C churned account${industry ? ` in ${industry}` : ''} (${arrLabel}). Owned by ${ownerLabel}; verify win-back signals before outreach.`
        : `Grade ${grade} ${lifecycleLabel.toLowerCase()}${industry ? ` in ${industry}` : ''} at ${arrLabel}, covered by ${ownerLabel}.${domain ? ` Grounded on verified domain ${domain}.` : ''}`;

    const factors: ReasoningFactor[] = [
      {
        label: 'Account ARR',
        value: arrLabel,
        tone: arrCents >= 50_000_000 ? 'emerald' : arrCents > 0 ? 'blue' : 'slate',
      },
      {
        label: 'Lifecycle & vertical',
        value: `${lifecycleLabel}${industry ? ` · ${industry}` : ''}`,
        tone: lifecycle === 'customer' ? 'emerald' : lifecycle === 'churned' ? 'rose' : 'purple',
      },
      {
        label: 'Team connection',
        value: owner ? ownerLabel : 'Unassigned',
        tone: owner ? 'blue' : 'slate',
      },
    ];

    const domainHref = domain ? safeDomainHref(domain) : undefined;
    const sources: ReasoningSource[] = [
      {
        id: 'company-domain',
        kind: 'domain',
        label: 'Domain & Account Profile',
        meta: domain ? `${domain}${industry ? ` · ${industry}` : ''}` : industry || 'Company directory profile',
        href: domainHref,
        external: Boolean(domainHref),
      },
      {
        id: 'company-activity',
        kind: 'activity',
        label: 'CRM Activity Recency',
        meta: updatedAt
          ? `Last updated ${formatShortDate(updatedAt)}`
          : createdAt
            ? `Tracked since ${formatShortDate(createdAt)}`
            : 'Active directory profile',
      },
      {
        id: 'company-ledger',
        kind: 'ledger',
        label: 'Revenue & Relationship Ledger',
        meta: `${arrLabel} · ${lifecycleLabel} · Owner ${ownerLabel}`,
      },
    ];

    return {
      grade,
      score,
      warmth,
      tone,
      pillPrimary: grade,
      pillLabel: `${grade} · ${warmth}`,
      summary,
      factors,
      sources,
    };
  }

  // Custom object fallback
  const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
  const entries = Object.entries(vals).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '');
  const tier = readText(vals.tier) || readText(vals.status);
  const commitment = readFiniteNumber(vals.annual_commitment) ?? readFiniteNumber(vals.amount_cents);
  const createdAt = readText(row.created_at);

  const score = clampScore(
    48 +
      (entries.length >= 4 ? 18 : entries.length * 4) +
      (tier.toLowerCase() === 'enterprise' ? 14 : tier ? 6 : 0) +
      (commitment && commitment >= 5_000_000 ? 12 : commitment ? 6 : 0) +
      (owner ? 6 : 0),
  );
  const grade: AccountGradeLetter = score >= 78 ? 'A' : score >= 58 ? 'B' : 'C';
  const warmth: WarmthLabel =
    score >= 84 ? 'Strong' : score >= 68 ? 'Warm' : score >= 50 ? 'Active' : 'Quiet';
  const tone: PastelTone =
    warmth === 'Strong' ? 'emerald' : warmth === 'Warm' ? 'blue' : warmth === 'Active' ? 'amber' : 'slate';

  const summary = `Grade ${grade} ${formatHumanLabel(objectSlug || 'record').toLowerCase()} with ${entries.length} populated attribute${entries.length === 1 ? '' : 's'}${tier ? ` (${formatHumanLabel(tier)})` : ''}, managed by ${ownerLabel}.`;

  const factors: ReasoningFactor[] = [
    {
      label: 'Profile completeness',
      value: `${entries.length} field${entries.length === 1 ? '' : 's'} populated`,
      tone: entries.length >= 3 ? 'emerald' : 'amber',
    },
    ...(tier
      ? [{ label: 'Classification', value: formatHumanLabel(tier), tone: 'purple' as PastelTone }]
      : []),
    ...(commitment !== null
      ? [{ label: 'Value', value: formatCurrencyCents(commitment, currency), tone: 'blue' as PastelTone }]
      : []),
    {
      label: 'Owner',
      value: ownerLabel,
      tone: owner ? 'blue' : 'slate',
    },
  ];

  const sources: ReasoningSource[] = [
    {
      id: 'custom-profile',
      kind: 'profile',
      label: `${formatHumanLabel(objectSlug || 'Custom')} Profile`,
      meta: `${entries.length} structured attributes verified`,
    },
    {
      id: 'custom-activity',
      kind: 'activity',
      label: 'CRM Ledger Recency',
      meta: createdAt ? `Created ${formatShortDate(createdAt)}` : 'Synced in directory',
    },
  ];

  return {
    grade,
    score,
    warmth,
    tone,
    pillPrimary: grade,
    pillLabel: `${grade} · ${warmth}`,
    summary,
    factors,
    sources,
  };
}

function SourceIcon({ kind }: { kind: ReasoningSource['kind'] }) {
  switch (kind) {
    case 'domain':
      return <Globe size={13} aria-hidden="true" style={{ color: 'var(--ds-info)', flexShrink: 0 }} />;
    case 'activity':
      return <Activity size={13} aria-hidden="true" style={{ color: 'var(--ds-success)', flexShrink: 0 }} />;
    case 'ledger':
      return <Database size={13} aria-hidden="true" style={{ color: '#7c3aed', flexShrink: 0 }} />;
    default:
      return <FileText size={13} aria-hidden="true" style={{ color: 'var(--ds-muted)', flexShrink: 0 }} />;
  }
}

export interface AiReasoningCellProps {
  row: Record<string, unknown>;
  objectSlug?: string;
  recordHref?: string;
  mode?: 'grade' | 'score';
}

const POPOVER_WIDTH_PX = 336;
const POPOVER_EST_HEIGHT_PX = 296;
const VIEWPORT_PAD_PX = 12;

function computePopoverPosition(
  rect: DOMRect,
  measuredWidth?: number,
  measuredHeight?: number,
): { top: number; left: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(measuredWidth || POPOVER_WIDTH_PX, Math.max(240, vw - VIEWPORT_PAD_PX * 2));
  const height = measuredHeight || POPOVER_EST_HEIGHT_PX;
  const rawLeft = rect.left;
  const left = Math.max(VIEWPORT_PAD_PX, Math.min(rawLeft, vw - width - VIEWPORT_PAD_PX));

  const spaceBelow = vh - rect.bottom - VIEWPORT_PAD_PX;
  const spaceAbove = rect.top - VIEWPORT_PAD_PX;
  const top =
    spaceBelow >= height || spaceBelow >= spaceAbove
      ? Math.min(rect.bottom + 6, Math.max(VIEWPORT_PAD_PX, vh - height - VIEWPORT_PAD_PX))
      : Math.max(VIEWPORT_PAD_PX, rect.top - height - 6);

  return { top, left };
}

export function AiReasoningCell({
  row,
  objectSlug,
  recordHref,
  mode,
}: AiReasoningCellProps) {
  const derived = useMemo(() => deriveAccountGrade(row, objectSlug), [row, objectSlug]);
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'reasoning' | 'sources'>('reasoning');
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();

  const displayPrimary = mode === 'score' ? String(derived.score) : mode === 'grade' ? derived.grade : derived.pillPrimary;
  const displayLabel = `${displayPrimary} · ${derived.warmth}`;
  const title = recordDisplayTitle(objectSlug ?? detectObjectKind(row, objectSlug), row);

  useEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        setOpen(false);
        return;
      }
      const popRect = popoverRef.current?.getBoundingClientRect();
      setPos(computePopoverPosition(rect, popRect?.width, popRect?.height));
    };

    const rafId = window.requestAnimationFrame(updatePosition);

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleToggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (open) {
      setOpen(false);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setPos(computePopoverPosition(rect));
    setActiveTab('reasoning');
    setOpen(true);
  };

  const popover =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={`AI score reasoning for ${title}`}
            className="crm-reasoning-popover"
            style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
                padding: '0.625rem 0.75rem',
                borderBottom: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-subtle)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4375rem', minWidth: 0 }}>
                <span className="crm-pastel-tag crm-num" data-tone={derived.tone} style={{ fontWeight: 600 }}>
                  Grade {derived.grade} · {derived.score}
                </span>
                <span
                  className="crm-dim"
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontSize: '0.75rem',
                  }}
                >
                  {derived.warmth}
                </span>
              </div>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                style={{ minHeight: '1.5rem', padding: '0.125rem 0.25rem' }}
                aria-label="Close reasoning popover"
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>

            {/* Tabs: Reasoning | Sources */}
            <div
              role="tablist"
              aria-label="AI reasoning views"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.75rem',
                padding: '0.375rem 0.75rem 0',
                borderBottom: '1px solid var(--ds-line)',
              }}
            >
              {(
                [
                  ['reasoning', 'Reasoning'],
                  ['sources', `Sources (${derived.sources.length})`],
                ] as const
              ).map(([tabKey, tabLabel]) => {
                const isSelected = activeTab === tabKey;
                return (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="crm-underline-tab"
                    data-active={isSelected ? 'true' : undefined}
                    style={{ fontSize: '0.75rem', paddingBottom: '0.4375rem' }}
                    onClick={() => setActiveTab(tabKey)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                        e.preventDefault();
                        setActiveTab(tabKey === 'reasoning' ? 'sources' : 'reasoning');
                      }
                    }}
                  >
                    {tabLabel}
                  </button>
                );
              })}
            </div>

            {/* Tab Panel */}
            {activeTab === 'reasoning' ? (
              <div role="tabpanel" style={{ padding: '0.75rem', display: 'grid', gap: '0.625rem' }}>
                <p
                  style={{
                    margin: 0,
                    fontSize: '0.8125rem',
                    lineHeight: 1.45,
                    color: 'var(--ds-foreground)',
                  }}
                >
                  {derived.summary}
                </p>
                <ul
                  style={{
                    margin: 0,
                    padding: 0,
                    listStyle: 'none',
                    display: 'grid',
                    gap: '0.375rem',
                  }}
                >
                  {derived.factors.map((factor) => (
                    <li
                      key={factor.label}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        fontSize: '0.75rem',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', color: 'var(--ds-muted)' }}>
                        <span
                          aria-hidden="true"
                          style={{
                            width: '6px',
                            height: '6px',
                            borderRadius: '999px',
                            backgroundColor: toneDotColor(factor.tone),
                            flexShrink: 0,
                          }}
                        />
                        {factor.label}
                      </span>
                      <span className="crm-pastel-tag crm-num" data-tone={factor.tone} style={{ fontSize: '0.6875rem' }}>
                        {factor.value}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div role="tabpanel" style={{ padding: '0.625rem 0.75rem', display: 'grid', gap: '0.4375rem' }}>
                {derived.sources.map((src) => (
                  <div
                    key={src.id}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.5rem 0.625rem',
                      border: '1px solid var(--ds-line)',
                      borderRadius: 'var(--ds-radius-sm)',
                      backgroundColor: 'var(--ds-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', minWidth: 0 }}>
                      <span style={{ marginTop: '0.125rem' }}>
                        <SourceIcon kind={src.kind} />
                      </span>
                      <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                        <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-foreground)' }}>
                          {src.label}
                        </span>
                        <span
                          className="crm-dim"
                          style={{
                            fontSize: '0.6875rem',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {src.meta}
                        </span>
                      </div>
                    </div>
                    {src.href && src.external ? (
                      <a
                        href={src.href}
                        target="_blank"
                        rel="noreferrer"
                        className="crm-dim"
                        title={`Open ${src.href}`}
                        style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, marginTop: '0.125rem' }}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                    ) : src.kind === 'ledger' && recordHref ? (
                      <Link
                        href={recordHref}
                        className="crm-dim"
                        title="Inspect full Record 360"
                        onClick={() => setOpen(false)}
                        style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, marginTop: '0.125rem' }}
                      >
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </Link>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="crm-score-pill crm-num"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        title="Inspect AI reasoning & sources"
        onClick={handleToggle}
      >
        <span
          aria-hidden="true"
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '999px',
            backgroundColor: toneDotColor(derived.tone),
            flexShrink: 0,
          }}
        />
        <span style={{ fontWeight: 600 }}>{displayPrimary}</span>
        <span aria-hidden="true" style={{ color: 'var(--ds-dim)' }}>
          ·
        </span>
        <span style={{ color: 'var(--ds-muted)' }}>{derived.warmth}</span>
        <Sparkles size={11} aria-hidden="true" style={{ color: 'var(--ds-dim)', marginLeft: '0.0625rem' }} />
      </button>
      {popover}
    </>
  );
}
