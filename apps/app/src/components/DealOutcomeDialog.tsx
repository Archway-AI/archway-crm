'use client';

import { Button } from '@archwayai/ui/ui';
import { RecordPanel } from './RecordPanel';
import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { formatHumanLabel } from '@/lib/format';

const ORIGIN_BUCKET_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'linkedin_dm', label: 'LinkedIn Inbound DM' },
  { value: 'linkedin_post_engager', label: 'LinkedIn Post Engager' },
  { value: 'linkedin_profile_viewer', label: 'LinkedIn Profile Viewer' },
  { value: 'linkedin_connection', label: 'LinkedIn New Connection' },
  { value: 'linkedin_company_page', label: 'LinkedIn Company Page' },
  { value: 'pricing_estimator', label: 'Interactive Pricing Estimator' },
  { value: 'newsletter_sub', label: 'Newsletter signup' },
  { value: 'demo_or_early_access', label: 'Demo or early access request' },
  { value: 'website_form', label: 'Website Lead Form' },
  { value: 'website_intent', label: 'Website Intent (archway.js)' },
  { value: 'mcp_install', label: 'MCP / CLI Install' },
  { value: 'referral', label: 'Referral or partner' },
  { value: 'gmail_thread', label: 'Gmail Thread' },
  { value: 'cold_outbound', label: 'Outbound Sequence' },
  { value: 'other', label: 'Other / Direct' },
];

export type ClosedDealOutcome = 'won' | 'lost';

/**
 * Resolves whether a deal is in a closed stage that can accept outcome feedback.
 * Mirrors server forecastOutcome so open deals never submit a 409 DEAL_OUTCOME_MISMATCH.
 */
export function resolveClosedDealOutcome(deal: {
  status?: unknown;
  forecast_category?: unknown;
}): ClosedDealOutcome | null {
  const status = typeof deal.status === 'string' ? deal.status.trim().toLowerCase() : '';
  const forecastCategory =
    typeof deal.forecast_category === 'string' ? deal.forecast_category.trim().toLowerCase() : '';
  if (status === 'lost') return 'lost';
  if (status === 'won' || forecastCategory === 'closed') return 'won';
  return null;
}

export function DealOutcomeButton({ deal, onOpen }: {
  deal: { status?: unknown; forecast_category?: unknown };
  onOpen: (outcome: ClosedDealOutcome) => void;
}) {
  const outcome = resolveClosedDealOutcome(deal);
  return (
    <Button variant="secondary"
      disabled={outcome === null}
      title={outcome === null
        ? 'Move this deal to a Closed Won or Closed Lost stage before logging outcome feedback.'
        : `Log Closed ${outcome === 'won' ? 'Won' : 'Lost'} outcome feedback`}
      onClick={() => { if (outcome) onOpen(outcome); }}>
      Won or lost
    </Button>
  );
}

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
  amount,
  defaultOutcome,
  closedOutcome,
  existingCustomFields,
  onClose,
  onRecorded,
}: {
  open: boolean;
  dealId: string;
  dealTitle: string;
  amount?: string;
  defaultOutcome: ClosedDealOutcome;
  closedOutcome?: ClosedDealOutcome | null;
  existingCustomFields?: Record<string, unknown> | null;
  onClose: () => void;
  onRecorded?: (result: DealOutcomeReturnStrokeResult) => void;
}) {
  const cf = existingCustomFields && typeof existingCustomFields === 'object' ? existingCustomFields : {};
  const lockedOrigin =
    typeof cf.origin_bucket === 'string' && cf.origin_bucket.trim() ? cf.origin_bucket.trim() : '';

  const outcome = closedOutcome === undefined ? defaultOutcome : closedOutcome;
  const [reasonForLoss, setReasonForLoss] = useState<string>(
    typeof cf.reason_for_loss === 'string' ? cf.reason_for_loss : '',
  );
  const [winReason, setWinReason] = useState<string>(
    typeof cf.win_reason === 'string' ? cf.win_reason : '',
  );
  const [originBucket, setOriginBucket] = useState(lockedOrigin);
  const [competitor, setCompetitor] = useState<string>(
    typeof cf.competitor === 'string' ? cf.competitor : '',
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setReasonForLoss(typeof cf.reason_for_loss === 'string' ? cf.reason_for_loss : '');
    setWinReason(typeof cf.win_reason === 'string' ? cf.win_reason : '');
    setOriginBucket(lockedOrigin);
    setCompetitor(typeof cf.competitor === 'string' ? cf.competitor : '');
    setErrorMsg(null);
  }, [open, dealId, outcome, lockedOrigin, cf.reason_for_loss, cf.win_reason, cf.competitor]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!outcome || saving) return;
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
          origin_bucket: lockedOrigin || originBucket || undefined,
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
      setErrorMsg('Could not confirm the outcome. Check the deal before trying again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <RecordPanel title={dealTitle}
      submit={outcome ? `Save as ${outcome}` : 'Save outcome'} blocked={!outcome} busy={saving} onClose={onClose} onSubmit={handleSubmit}>
      {!outcome ? (
        <div className="crm-subtle-banner" role="status">
          <strong>Open deal</strong>
          <span>Move this deal to a Closed Won or Closed Lost stage before recording outcome feedback.</span>
        </div>
      ) : (
        <>
          <p className="crm-help">{amount && amount + '. '}This records the outcome. The stage stays the same.</p>
          {errorMsg && (
            <div
              className="crm-subtle-banner"
              role="alert"
              style={{ backgroundColor: 'var(--ds-danger-soft)', color: 'var(--ds-danger)' }}
            >
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="crm-outcome-origin">
            <Lock size={14} aria-hidden="true"/>
            {outcome === 'won' ? 'Closed Won' : 'Closed Lost'}
          </div>

          {outcome === 'lost' ? (
            <label className="crm-form-field">
              <span className="crm-form-label">Why did we lose? In the buyer’s words</span>
              <textarea
                className="crm-textarea"
                rows={3}
                required
                minLength={4}
                value={reasonForLoss}
                onChange={(e) => setReasonForLoss(e.target.value)}
              />
              <span className="crm-dim">At least 4 characters.</span>
            </label>
          ) : (
            <label className="crm-form-field">
              <span className="crm-form-label">Why did we win? In the buyer’s words</span>
              <textarea
                className="crm-textarea"
                rows={3}
                value={winReason}
                onChange={(e) => setWinReason(e.target.value)}
              />
              <span className="crm-dim">Optional</span>
            </label>
          )}

            <label className="crm-form-field">
              <span className="crm-form-label">{outcome === 'won' ? 'Who else they looked at' : 'Who they chose'}</span>
              <input type="text" className="crm-input" maxLength={160} value={competitor}
                onChange={event => setCompetitor(event.target.value)} />
              <span className="crm-dim">Optional</span>
            </label>
            <div className="crm-form-field">
              <span className="crm-form-label">Where this deal came from</span>
              {lockedOrigin ? (
                <>
                  <div className="crm-outcome-origin"><Lock size={14} aria-hidden="true"/>
                    {ORIGIN_BUCKET_OPTIONS.find(option => option.value === lockedOrigin)?.label ?? formatHumanLabel(lockedOrigin)}
                  </div>
                  <span className="crm-dim">Set when the deal was made. It cannot change.</span>
                </>
              ) : (
                <>
                  <CrmSelect ariaLabel="Where this deal came from" value={originBucket} onChange={setOriginBucket}
                    options={[{value:'', label:'Not known'}, ...ORIGIN_BUCKET_OPTIONS]}/>
                  <span className="crm-dim">If the linked contact or company has an original source, CRM keeps it.</span>
                </>
              )}
            </div>
        </>
      )}
    </RecordPanel>
  );
}
