'use client';

import { useEffect, useState } from 'react';
import { Check, Flag, Lock, X } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const ORIGIN_BUCKET_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'linkedin_dm', label: 'LinkedIn Inbound DM' },
  { value: 'linkedin_post_engager', label: 'LinkedIn Post Engager' },
  { value: 'linkedin_profile_viewer', label: 'LinkedIn Profile Viewer' },
  { value: 'linkedin_connection', label: 'LinkedIn New Connection' },
  { value: 'linkedin_company_page', label: 'LinkedIn Company Page' },
  { value: 'pricing_estimator', label: 'Interactive Pricing Estimator' },
  { value: 'website_form', label: 'Website Lead Form' },
  { value: 'website_intent', label: 'Website Intent (archway.js)' },
  { value: 'mcp_install', label: 'MCP / CLI Install' },
  { value: 'referral', label: 'Referral / Partner' },
  { value: 'gmail_thread', label: 'Gmail Thread' },
  { value: 'cold_outbound', label: 'Outbound Sequence' },
  { value: 'other', label: 'Other / Direct' },
];

export interface DealOutcomeReturnStrokeResult {
  deal_outcome: 'won' | 'lost';
  reason_for_loss: string | null;
  win_reason: string | null;
  origin_bucket: string;
  origin_locked: boolean;
  competitor: string | null;
  time_in_motion_days: number;
  recorded_at: string;
}

export function DealOutcomeDialog({
  open,
  dealId,
  dealTitle,
  defaultOutcome,
  existingCustomFields,
  onClose,
  onRecorded,
}: {
  open: boolean;
  dealId: string;
  dealTitle: string;
  defaultOutcome: 'won' | 'lost';
  existingCustomFields?: Record<string, unknown> | null;
  onClose: () => void;
  onRecorded?: (result: DealOutcomeReturnStrokeResult) => void;
}) {
  const cf = existingCustomFields && typeof existingCustomFields === 'object' ? existingCustomFields : {};
  const lockedOrigin =
    typeof cf.origin_bucket === 'string' && cf.origin_bucket.trim() ? cf.origin_bucket.trim() : '';

  const [outcome, setOutcome] = useState<'won' | 'lost'>(defaultOutcome);
  const [reasonForLoss, setReasonForLoss] = useState<string>(
    typeof cf.reason_for_loss === 'string' ? cf.reason_for_loss : '',
  );
  const [winReason, setWinReason] = useState<string>(
    typeof cf.win_reason === 'string' ? cf.win_reason : '',
  );
  const [originBucket, setOriginBucket] = useState<string>(lockedOrigin || 'website_form');
  const [competitor, setCompetitor] = useState<string>(
    typeof cf.competitor === 'string' ? cf.competitor : '',
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setOutcome(defaultOutcome);
    setReasonForLoss(typeof cf.reason_for_loss === 'string' ? cf.reason_for_loss : '');
    setWinReason(typeof cf.win_reason === 'string' ? cf.win_reason : '');
    setOriginBucket(lockedOrigin || 'website_form');
    setCompetitor(typeof cf.competitor === 'string' ? cf.competitor : '');
    setErrorMsg(null);
  }, [open, dealId, defaultOutcome, lockedOrigin, cf.reason_for_loss, cf.win_reason, cf.competitor]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (outcome === 'lost' && reasonForLoss.trim().length < 4) {
      setErrorMsg('Capture the buyer reason for loss in their own words (at least 4 characters).');
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/deals/${encodeURIComponent(dealId)}/outcome`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deal_outcome: outcome,
          reason_for_loss: outcome === 'lost' ? reasonForLoss.trim() : null,
          win_reason: outcome === 'won' ? winReason.trim() || null : null,
          origin_bucket: lockedOrigin || originBucket,
          competitor: competitor.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        return_stroke?: DealOutcomeReturnStrokeResult;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.return_stroke) {
        setErrorMsg(json?.error?.message ?? `Could not save deal outcome (${res.status}).`);
        return;
      }
      onRecorded?.(json.return_stroke);
      onClose();
    } catch {
      setErrorMsg('Network error recording deal outcome.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Record closed deal return stroke"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal" style={{ maxWidth: '34rem', width: '100%' }}>
        <div className="crm-modal-header">
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Flag size={15} />
              <span>Close Outcome &amp; Return Stroke</span>
            </h2>
            <p className="crm-dim" style={{ margin: '0.1875rem 0 0', fontSize: '0.75rem' }}>
              {dealTitle} · Feeds closed-won and closed-lost signals back into GTM scoring and Origin-Bucket ROI.
            </p>
          </div>
          <button type="button" className="crm-btn crm-btn-sm" aria-label="Close dialog" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="crm-modal-body" style={{ display: 'grid', gap: '0.875rem' }}>
          {errorMsg && (
            <div
              className="crm-subtle-banner"
              role="alert"
              style={{ backgroundColor: 'var(--ds-danger-soft)', color: 'var(--ds-danger)' }}
            >
              <span>{errorMsg}</span>
            </div>
          )}

          <div style={{ display: 'grid', gap: '0.375rem' }}>
            <span className="crm-form-label" style={{ margin: 0 }}>Deal outcome</span>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }} role="group" aria-label="Deal outcome">
              <button
                type="button"
                className="crm-chip-toggle"
                data-active={outcome === 'won' ? 'true' : undefined}
                onClick={() => setOutcome('won')}
              >
                Closed Won
              </button>
              <button
                type="button"
                className="crm-chip-toggle"
                data-active={outcome === 'lost' ? 'true' : undefined}
                onClick={() => setOutcome('lost')}
              >
                Closed Lost
              </button>
            </div>
          </div>

          {outcome === 'lost' ? (
            <label className="crm-form-field">
              <span className="crm-form-label">Reason for loss (buyer&apos;s own words, not a dropdown)</span>
              <textarea
                className="crm-textarea"
                rows={3}
                required
                placeholder='e.g. "We just renewed Salesforce for 18 months and cannot migrate before Q3."'
                value={reasonForLoss}
                onChange={(e) => setReasonForLoss(e.target.value)}
              />
            </label>
          ) : (
            <label className="crm-form-field">
              <span className="crm-form-label">Why did we win? (buyer&apos;s own words, optional)</span>
              <textarea
                className="crm-textarea"
                rows={3}
                placeholder='e.g. "Live 15-minute install plus native Slack approval cards replaced three separate tools."'
                value={winReason}
                onChange={(e) => setWinReason(e.target.value)}
              />
            </label>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 13rem), 1fr))', gap: '0.625rem' }}>
            <div className="crm-form-field">
              <span className="crm-form-label" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                {lockedOrigin ? <Lock size={11} /> : null}
                <span>Immutable origin bucket</span>
              </span>
              {lockedOrigin ? (
                <div
                  className="crm-input"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    backgroundColor: 'var(--ds-subtle)',
                    color: 'var(--ds-ink-2)',
                  }}
                >
                  <span className="crm-mono" style={{ fontSize: '0.8125rem' }}>{lockedOrigin}</span>
                  <span className="crm-pill crm-pill-ok">Locked</span>
                </div>
              ) : (
                <CrmSelect
                  ariaLabel="Immutable origin bucket"
                  value={originBucket}
                  onChange={setOriginBucket}
                  options={ORIGIN_BUCKET_OPTIONS}
                />
              )}
            </div>

            <label className="crm-form-field">
              <span className="crm-form-label">Primary competitor or status quo (optional)</span>
              <input
                type="text"
                className="crm-input"
                maxLength={160}
                placeholder="e.g. HubSpot, Attio, Spreadsheets"
                value={competitor}
                onChange={(e) => setCompetitor(e.target.value)}
              />
            </label>
          </div>

          <div className="crm-modal-footer" style={{ padding: 0, paddingTop: '0.5rem' }}>
            <button type="button" className="crm-btn" onClick={onClose}>
              Skip for now
            </button>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={saving}>
              <Check size={14} /> {saving ? 'Saving...' : 'Save Return Stroke'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
