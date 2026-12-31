'use client';

import { SidePanel } from '@archwayai/ui/ui';
import Link from 'next/link';
import { useId, useState, type CSSProperties, type FormEvent, type ReactNode, type SyntheticEvent } from 'react';
import { LifeBuoy, ShieldAlert } from 'lucide-react';
import { formatCurrencyCents } from '@/lib/format';

type Json = Record<string, unknown>;

type AutopilotOutcome =
  | { kind: 'queued'; result: Json }
  | { kind: 'consent_blocked'; message: string }
  | { kind: 'blocked'; message: string };

const QUEUED_OUTCOMES = new Set(['proposed', 'counter_offer', 'within_policy', 'escalated', 'queued', 'ok']);
const CONSENT_RE = /consent|opt(?:ed)?[\s_-]?out|unsubscrib|do[\s_-]not[\s_-]contact/i;

const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const asText = (value: unknown) => (typeof value === 'string' ? value : '');
const asNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const formatPct = (bps: number) => `${bps / 100}%`;

/** Anything the server did not clearly report as queued is a block, so no response can pass as a silent success. */
function readOutcome(status: number, ok: boolean, body: Json): AutopilotOutcome {
  const error = isJson(body.error) ? body.error : {};
  const result = isJson(body.result) ? body.result : body;
  const outcome = asText(result.outcome) || asText(result.status);
  const reason = asText(error.message) || asText(result.reason) || asText(result.message);

  if (CONSENT_RE.test(`${asText(error.code)} ${outcome}`) || (outcome.startsWith('blocked') && CONSENT_RE.test(reason))) {
    return { kind: 'consent_blocked', message: reason || 'The primary contact has withdrawn consent.' };
  }
  if (!ok || body.ok === false || outcome.startsWith('blocked')) {
    return { kind: 'blocked', message: reason || `Draft request failed (${status}).` };
  }
  if (!QUEUED_OUTCOMES.has(outcome) || result.queued === null) {
    return { kind: 'blocked', message: reason || 'The server did not confirm a queued proposal. Nothing was sent.' };
  }
  return { kind: 'queued', result };
}

async function runAutopilot(recipe: 'stale-deal-rescue' | 'pricing-objection', body: Json): Promise<AutopilotOutcome> {
  try {
    const res = await fetch(`/api/crm/autopilot/${recipe}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json().catch(() => null);
    return readOutcome(res.status, res.ok, isJson(json) ? json : {});
  } catch {
    return { kind: 'blocked', message: 'Could not reach the drafting service.' };
  }
}

/** Pipeline cards are clickable and draggable, so events inside these controls must stay inside. */
const stop = (e: SyntheticEvent) => e.stopPropagation();

function TodayLink({ children }: { children: ReactNode }) {
  return (
    <Link href="/today" onClick={stop} style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}>
      {children}
    </Link>
  );
}

function toneStyle(tone: 'success' | 'warning'): CSSProperties {
  return {
    borderColor: `color-mix(in srgb, var(--ds-${tone}) 28%, transparent)`,
    backgroundColor: `var(--ds-${tone}-soft)`,
    color: `var(--ds-${tone})`,
    fontSize: '0.75rem',
    whiteSpace: 'normal',
  };
}

function BlockedBanner({ outcome }: { outcome: Exclude<AutopilotOutcome, { kind: 'queued' }> }) {
  return (
    <div className="crm-subtle-banner" role="alert" style={toneStyle('warning')}>
      {outcome.kind === 'consent_blocked' ? (
        <span>
          <ShieldAlert size={12} style={{ display: 'inline', marginRight: 4, verticalAlign: '-2px' }} />
          <strong>Consent protection: no email was drafted or queued.</strong> {outcome.message}
        </span>
      ) : (
        <span>{outcome.message}</span>
      )}
    </div>
  );
}

export function StaleDealRescueButton({
  dealId,
  dealTitle,
  buyerEmail,
  compact = false,
  label,
  onQueued,
}: {
  dealId: string;
  dealTitle?: string;
  buyerEmail?: string;
  compact?: boolean;
  label?: string;
  onQueued?: (result: Record<string, unknown>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<AutopilotOutcome | null>(null);

  const handleRescue = async () => {
    setBusy(true);
    setOutcome(null);
    const next = await runAutopilot('stale-deal-rescue', {
      deal_id: dealId,
      ...(buyerEmail ? { buyer_email: buyerEmail } : {}),
    });
    setOutcome(next);
    setBusy(false);
    if (next.kind === 'queued') onQueued?.(next.result);
  };

  const proposal = outcome?.kind === 'queued' && isJson(outcome.result.proposal) ? outcome.result.proposal : {};
  const lacksRecipient = isJson(proposal.payload) && 'unsent_draft' in proposal.payload;

  return (
    <div
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={stop}
      style={{ display: 'inline-grid', justifyItems: 'start', gap: '0.375rem', maxWidth: '100%' }}
    >
      {outcome?.kind !== 'queued' && (
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={busy}
          aria-label={`${label ?? 'Rescue stale deal'}${dealTitle ? ` · ${dealTitle}` : ''}`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (window.confirm('Queue a follow-up draft for ' + (dealTitle || 'this deal') + ' in Today for approval? This does not send an email.')) void handleRescue();
          }}
        >
          {!label && <LifeBuoy size={12} />} {busy ? 'Drafting...' : label ?? (compact ? 'Rescue' : 'Rescue Stale Deal')}
        </button>
      )}
      {outcome?.kind === 'queued' && (
        <span className="crm-pill crm-pill-ok" role="status" style={{ whiteSpace: 'normal' }}>
          <TodayLink>Queued in /today approval inbox</TodayLink>
        </span>
      )}
      {lacksRecipient && (
        <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
          No contact email on file, so approving this card will not send anything.
        </span>
      )}
      {outcome && outcome.kind !== 'queued' && <BlockedBanner outcome={outcome} />}
    </div>
  );
}

function CounterOfferResult({
  result,
  currentAmountCents,
  currency,
}: {
  result: Json;
  currentAmountCents?: number;
  currency?: string;
}) {
  const offeredBps = asNumber(result.offeredDiscountBps) ?? asNumber(result.offered_discount_bps);
  const ceilingBps = asNumber(result.maxAutoDiscountBps) ?? asNumber(result.max_auto_discount_bps);
  const escalated = result.outcome === 'escalated' || result.requires_executive_approval === true;
  const simulation = isJson(result.simulation) ? result.simulation : null;
  const violations = Array.isArray(simulation?.violations) ? simulation.violations.map(String) : [];
  const pricing = isJson(result.pricing) ? result.pricing : null;
  const pricedTotal = asNumber(pricing?.total_cents);

  return (
    <div className="crm-subtle-banner" role="status" style={toneStyle(escalated ? 'warning' : 'success')}>
      <div style={{ display: 'grid', gap: '0.375rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
          <span className={`crm-pill ${escalated ? 'crm-pill-warn' : 'crm-pill-ok'}`}>
            {escalated ? 'Escalated: executive approval required' : 'Within policy'}
          </span>
          {offeredBps !== null && <span className="crm-pill crm-num">Offered discount {formatPct(offeredBps)}</span>}
          {ceilingBps !== null && <span className="crm-pill crm-num">Policy ceiling {formatPct(ceilingBps)}</span>}
        </div>
        {pricedTotal !== null ? (
          <span>Revised total: {formatCurrencyCents(pricedTotal, asText(pricing?.currency) || currency)}</span>
        ) : (
          offeredBps !== null &&
          currentAmountCents !== undefined &&
          currentAmountCents > 0 && (
            <span>
              Estimated deal value: {formatCurrencyCents(currentAmountCents, currency)} to{' '}
              {formatCurrencyCents(Math.round(currentAmountCents * (1 - offeredBps / 10_000)), currency)}
            </span>
          )
        )}
        {violations.length > 0 && <span>Simulation: {violations.join('; ')}</span>}
        <span>
          Action Ledger gate: nothing reaches the buyer until this counter-offer is approved.{' '}
          <TodayLink>Review in /today approval inbox</TodayLink>
        </span>
      </div>
    </div>
  );
}

export function PricingCounterOfferDrawer({
  quote,
  companyName,
  onFollowUp,
  dealId,
  dealTitle,
  defaultBuyerEmail,
  currentAmountCents,
  currency,
  onQueued,
}: {
  quote?: Record<string, unknown>;
  companyName?: string;
  onFollowUp?: () => void;
  dealId: string;
  dealTitle: string;
  defaultBuyerEmail?: string;
  currentAmountCents?: number;
  currency?: string;
  onQueued?: (result: Record<string, unknown>) => void;
}) {
  const idPrefix = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Null until edited, so a buyer email that loads after mount still fills the field.
  const [editedEmail, setEditedEmail] = useState<string | null>(null);
  const [requestedPct, setRequestedPct] = useState('10');
  const [ceilingPct, setCeilingPct] = useState('10');
  const [objection, setObjection] = useState('');
  const [outcome, setOutcome] = useState<AutopilotOutcome | null>(null);
  const buyerEmail = editedEmail ?? defaultBuyerEmail ?? '';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const requested = Number(requestedPct);
    const ceiling = Number(ceilingPct);
    if (!requestedPct.trim() || !(requested >= 1 && requested <= 50)) {
      setOutcome({ kind: 'blocked', message: 'Requested discount must be between 1% and 50%.' });
      return;
    }
    if (!ceilingPct.trim() || !(ceiling >= 0 && ceiling <= 50)) {
      setOutcome({ kind: 'blocked', message: 'Policy ceiling must be between 0% and 50%.' });
      return;
    }
    if (!buyerEmail.trim() || !objection.trim()) {
      setOutcome({ kind: 'blocked', message: 'Enter the buyer email and a summary of the objection.' });
      return;
    }
    setBusy(true);
    setOutcome(null);
    const next = await runAutopilot('pricing-objection', {
      deal_id: dealId,
      buyer_email: buyerEmail.trim(),
      requested_discount_bps: Math.round(requested * 100),
      max_auto_discount_bps: Math.round(ceiling * 100),
      objection_summary: objection.trim(),
    });
    setOutcome(next);
    setBusy(false);
    if (next.kind === 'queued') onQueued?.(next.result);
  };

  return (
    <div onClick={stop} onDoubleClick={stop} onKeyDown={stop} style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
      <button
        type="button"
        className="crm-btn crm-btn-sm"
        style={{ justifySelf: 'start' }}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
      >
        Draft a counteroffer
      </button>

      {open && (
        <SidePanel title="Draft a price reply" onClose={() => {if (!busy) setOpen(false);}}
          footer={<div className="crm-panel-buttons">
            <button type="submit" form={idPrefix + '-reply'} className="crm-btn crm-btn-primary" disabled={busy}>
              {busy ? 'Simulating…' : 'Queue reply for review'}
            </button>
            <button type="button" className="crm-btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          </div>}>
        <form
          className="crm-runs"
          id={idPrefix + '-reply'}
          aria-label={`Draft counter-offer for ${dealTitle}`}
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="crm-field-pair">
            <div className="crm-form-field" style={{gridColumn:'1/-1'}}>
              <label htmlFor={`${idPrefix}-email`} className="crm-form-label">To</label>
              <input
                id={`${idPrefix}-email`}
                className="crm-input"
                type="email"
                required
                value={buyerEmail}
                onChange={(e) => setEditedEmail(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor={`${idPrefix}-requested`} className="crm-form-label">Asked for</label>
              <div className="crm-percent-field">
              <input
                id={`${idPrefix}-requested`}
                className="crm-input crm-num"
                type="number"
                min="1"
                max="50"
                step="0.01"
                required
                value={requestedPct}
                onChange={(e) => setRequestedPct(e.target.value)}
              />
                <span>% off</span>
              </div>
            </div>
            <div className="crm-form-field">
              <label htmlFor={`${idPrefix}-ceiling`} className="crm-form-label">Most we can offer</label>
              <div className="crm-percent-field">
              <input
                id={`${idPrefix}-ceiling`}
                className="crm-input crm-num"
                type="number"
                min="0"
                max="50"
                step="0.01"
                required
                value={ceilingPct}
                onChange={(e) => setCeilingPct(e.target.value)}
              />
                <span>%</span>
              </div>
            </div>
          </div>
          <div className="crm-form-field">
            <small>Enter percentages. Asked for 1–50%, offer limit 0–50%.</small>
            <label htmlFor={`${idPrefix}-objection`} className="crm-form-label">Buyer’s request</label>
            <textarea
              id={`${idPrefix}-objection`}
              className="crm-textarea"
              required
              maxLength={2000}
              placeholder="What did the buyer say about price?"
              value={objection}
              onChange={(e) => setObjection(e.target.value)}
            />
          </div>
          {quote && <div>
            <strong className="font-medium">Quote {String(quote.version_num)}</strong>
            <p className="crm-muted">{[quote.total_cents == null ? 'Not known' :
              formatCurrencyCents(Number(quote.total_cents), String(quote.currency ?? '')), companyName].filter(Boolean).join(' · ')}</p>
          </div>}
          <p className="crm-help">The draft waits in Today. Nothing is emailed when you queue it.</p>
          {onFollowUp && <button type="button" className="crm-btn" disabled={busy} onClick={() => {
            setOpen(false);
            onFollowUp();
          }}>Draft a follow-up instead</button>}
          {outcome?.kind === 'queued' && (
            <CounterOfferResult result={outcome.result} currentAmountCents={currentAmountCents} currency={currency} />
          )}
          {outcome && outcome.kind !== 'queued' && <BlockedBanner outcome={outcome} />}
        </form>
        </SidePanel>
      )}
    </div>
  );
}
