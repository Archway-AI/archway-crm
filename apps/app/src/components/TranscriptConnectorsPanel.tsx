'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileText, Sparkles } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import {
  SAMPLE_B2B_CALL,
  TRANSCRIPT_PROVIDER_PRESETS,
  buildSampleTranscriptPayload,
  type TranscriptProviderPreset,
} from '@/lib/connector-presets';

interface Evidence {
  value: string;
  quote: string;
  speaker: string | null;
}

const SIGNAL_FIELDS = [
  ['metrics', 'Metrics'],
  ['economic_buyer', 'Economic buyer'],
  ['decision_criteria', 'Decision criteria'],
  ['decision_process', 'Decision process'],
  ['identify_pain', 'Identified pain'],
  ['champion', 'Champion'],
  ['competition', 'Competition'],
  ['next_steps', 'Next steps'],
] as const;

interface ExtractionResult {
  meddpicc: Partial<Record<(typeof SIGNAL_FIELDS)[number][0], Evidence[]>> & {
    risk_flags?: Array<{ flag: string; quote: string; speaker: string | null }>;
    confidence_bps?: number;
  };
  stageGateDiffProposal?: {
    headline: string;
    payload?: {
      field_diff?: Array<{ field: string; proposed_value: string; quote: string }>;
      still_missing?: string[];
    };
  } | null;
  queued_proposal?: { id?: string } | null;
  activity_id?: string | null;
}

function Quote({ quote, speaker }: { quote: string; speaker: string | null }) {
  return (
    <blockquote
      className="crm-muted"
      style={{ margin: 0, paddingLeft: '0.625rem', borderLeft: '2px solid var(--ds-line)', fontSize: '0.8125rem', overflowWrap: 'anywhere' }}
    >
      “{quote}”{speaker && <span className="crm-dim"> {speaker}</span>}
    </blockquote>
  );
}

function ExtractionReport({ result }: { result: ExtractionResult }) {
  const { meddpicc, stageGateDiffProposal: proposal } = result;
  const found = SIGNAL_FIELDS.filter(([key]) => (meddpicc[key]?.length ?? 0) > 0);
  const missing = SIGNAL_FIELDS.filter(([key]) => (meddpicc[key]?.length ?? 0) === 0);
  const risks = meddpicc.risk_flags ?? [];

  return (
    <div role="status" style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
        <span className="crm-pill crm-pill-agent crm-num">
          {found.length} of {SIGNAL_FIELDS.length} fields heard
        </span>
        {meddpicc.confidence_bps !== undefined && (
          <span className="crm-pill crm-num">{Math.round(meddpicc.confidence_bps / 100)}% confidence</span>
        )}
        {result.activity_id && <span className="crm-pill crm-pill-ok">Call logged on the deal</span>}
      </div>

      {found.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))', gap: '0.75rem' }}>
          {found.map(([key, label]) => (
            <div key={key} style={{ display: 'grid', alignContent: 'start', gap: '0.375rem', minWidth: 0 }}>
              <span className="crm-kpi-label">{label}</span>
              {meddpicc[key]!.map((item) => (
                <div key={item.value} style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                  {item.value !== item.quote && (
                    <strong style={{ fontSize: '0.875rem', overflowWrap: 'anywhere' }}>{item.value}</strong>
                  )}
                  <Quote quote={item.quote} speaker={item.speaker} />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      {missing.length > 0 && (
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
          Not heard: {missing.map(([, label]) => label.toLowerCase()).join(', ')}.
        </p>
      )}

      {risks.length > 0 && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <span className="crm-kpi-label">Risks</span>
          {risks.map((risk) => (
            <div key={risk.flag} style={{ display: 'grid', justifyItems: 'start', gap: '0.25rem', minWidth: 0 }}>
              <span className="crm-pill crm-pill-warn">{formatHumanLabel(risk.flag)}</span>
              <Quote quote={risk.quote} speaker={risk.speaker} />
            </div>
          ))}
        </div>
      )}

      {proposal && (
        <div className="crm-subtle-banner">
          <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
              <span className={`crm-pill ${result.queued_proposal ? 'crm-pill-ok' : ''}`}>
                {result.queued_proposal ? 'Queued for review in Today' : 'Proposal preview'}
              </span>
              <strong style={{ overflowWrap: 'anywhere' }}>{proposal.headline}</strong>
            </div>
            {(proposal.payload?.field_diff ?? []).map((fill) => (
              <span key={fill.field} style={{ overflowWrap: 'anywhere' }}>
                {formatHumanLabel(fill.field)}: {fill.proposed_value}
              </span>
            ))}
            {(proposal.payload?.still_missing?.length ?? 0) > 0 && (
              <span className="crm-dim">
                Still missing: {proposal.payload!.still_missing!.map((field) => formatHumanLabel(field)).join(', ')}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface DirectWebhookProviderConfig {
  provider: string;
  public_webhook_url: string;
  signature_headers: string[];
  signing_secret_prefix: string;
  signing_secret?: string;
}

export function TranscriptConnectorsPanel({
  apiBaseUrl = 'https://api.crm.archwayai.com',
  initialConfig,
  deferLoad = false,
}: {
  apiBaseUrl?: string;
  initialConfig?: { ok?: boolean; providers?: DirectWebhookProviderConfig[] } | null;
  deferLoad?: boolean;
}) {
  const initialKey =
    initialConfig?.ok && Array.isArray(initialConfig.providers)
      ? stableInitialJsonKey('webhooks/transcripts/config', initialConfig.providers)
      : null;
  const [preset, setPreset] = useState<TranscriptProviderPreset>(TRANSCRIPT_PROVIDER_PRESETS[0]!);
  const [directConfig, setDirectConfig] = useState<Record<string, DirectWebhookProviderConfig>>(() => {
    const byProvider: Record<string, DirectWebhookProviderConfig> = {};
    if (initialConfig?.ok && Array.isArray(initialConfig.providers)) {
      for (const item of initialConfig.providers) byProvider[item.provider] = item;
    }
    return byProvider;
  });
  const initialConfigRef = useRef(initialConfig);
  initialConfigRef.current = initialConfig;
  const appliedInitialKey = useRef<string | null>(initialKey);
  const [copied, setCopied] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [dealId, setDealId] = useState('');
  const [missingFields, setMissingFields] = useState('');
  const [transcript, setTranscript] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractionResult | null>(null);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialConfigRef.current?.ok && Array.isArray(initialConfigRef.current.providers)) {
        appliedInitialKey.current = initialKey;
        const byProvider: Record<string, DirectWebhookProviderConfig> = {};
        for (const item of initialConfigRef.current.providers) byProvider[item.provider] = item;
        setDirectConfig(byProvider);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    let active = true;
    fetch('/api/crm/webhooks/transcripts/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { ok?: boolean; providers?: DirectWebhookProviderConfig[] } | null) => {
        if (!active || !json?.ok || !Array.isArray(json.providers)) return;
        const byProvider: Record<string, DirectWebhookProviderConfig> = {};
        for (const item of json.providers) byProvider[item.provider] = item;
        setDirectConfig(byProvider);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialKey, deferLoad]);

  const activeDirect = directConfig[preset.id];
  const webhookUrl = activeDirect?.public_webhook_url ?? `${apiBaseUrl.replace(/\/+$/, '')}${preset.webhookPath}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Could not copy. Select the URL and copy it by hand.');
    }
  };

  const handleCopySecret = async () => {
    if (!activeDirect?.signing_secret) return;
    try {
      await navigator.clipboard.writeText(activeDirect.signing_secret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 1500);
    } catch {
      setError('Could not copy signing secret.');
    }
  };

  const handleExtract = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const stageGateFields = missingFields.split(',').map((field) => field.trim()).filter(Boolean);
      const res = await fetch(`/api/crm/webhooks/transcripts/${preset.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deal_id: dealId.trim() || undefined,
          ...(stageGateFields.length > 0 ? { missing_stage_gate_fields: stageGateFields } : {}),
          payload: buildSampleTranscriptPayload(preset.id, transcript),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | (Partial<ExtractionResult> & { ok?: boolean; error?: { message?: string } })
        | null;
      if (!res.ok || !json?.ok || !json.meddpicc) {
        setError(json?.error?.message ?? 'Could not extract signals from this transcript.');
        return;
      }
      setResult({ ...json, meddpicc: json.meddpicc });
    } catch {
      setError('Could not reach the CRM. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="crm-card" aria-label="Call transcript connectors">
      <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
        <FileText size={16} /> Call Transcript Connectors
      </h2>

      <div className="crm-tabs" role="group" aria-label="Transcript provider" style={{ justifySelf: 'start' }}>
        {TRANSCRIPT_PROVIDER_PRESETS.map((option) => (
          <button
            key={option.id}
            type="button"
            className="crm-tab"
            data-active={option.id === preset.id}
            aria-pressed={option.id === preset.id}
            disabled={busy}
            onClick={() => {
              setPreset(option);
              setCopied(false);
              setError(null);
              setResult(null);
            }}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
        <span className="crm-kpi-label">
          {activeDirect ? 'Direct public webhook URL (zero middleware)' : 'Production webhook URL'}
        </span>
        <div className="crm-subtle-banner">
          <code className="crm-mono" style={{ flex: '1 1 14rem', minWidth: 0, wordBreak: 'break-all', fontSize: '0.75rem' }}>
            {webhookUrl}
          </code>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void handleCopy()}>
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy URL'}
          </button>
        </div>
        {activeDirect && (
          <div className="crm-subtle-banner">
            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
              Org HMAC secret: <code className="crm-mono">{activeDirect.signing_secret_prefix}</code>
            </span>
            {activeDirect.signing_secret && (
              <button type="button" className="crm-btn crm-btn-sm" onClick={() => void handleCopySecret()}>
                {copiedSecret ? <Check size={12} /> : <Copy size={12} />} {copiedSecret ? 'Copied secret' : 'Copy HMAC Secret'}
              </button>
            )}
          </div>
        )}
        <ol className="crm-muted" style={{ margin: 0, paddingLeft: '1.25rem', listStyle: 'decimal', fontSize: '0.8125rem' }}>
          {(activeDirect
            ? [
                ...preset.setupSteps.slice(0, -1),
                'Send the signed JSON payload directly to the public webhook URL above (no bearer token or wrapper needed). Attendee emails and company domains auto-match open deals; unmatched calls land in Today.',
              ]
            : preset.setupSteps
          ).map((step) => (
            <li key={step} style={{ overflowWrap: 'anywhere' }}>{step}</li>
          ))}
        </ol>
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
          Sign the raw body with HMAC-SHA256 and send the hex digest in{' '}
          <code className="crm-mono">{preset.signatureHeaders[0]}</code> (or{' '}
          <code className="crm-mono">{preset.signatureHeaders[1]}</code>). A wrong signature is rejected.
        </p>
      </div>

      <div style={{ display: 'grid', gap: '0.625rem', paddingTop: '0.75rem', borderTop: '1px solid var(--ds-line)', minWidth: 0 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Test Transcript Extraction</h3>
          <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={() => setTranscript(SAMPLE_B2B_CALL)}>
            Insert Sample B2B Call
          </button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))', gap: '0.625rem' }}>
          <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <span className="crm-kpi-label">Deal ID (optional)</span>
            <input
              className="crm-input crm-mono"
              style={{ width: '100%', minWidth: 0 }}
              value={dealId}
              disabled={busy}
              onChange={(e) => setDealId(e.target.value)}
            />
          </label>
          <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <span className="crm-kpi-label">Missing stage-gate fields (optional)</span>
            <input
              className="crm-input"
              style={{ width: '100%', minWidth: 0 }}
              placeholder="economic_buyer, decision_process"
              value={missingFields}
              disabled={busy}
              onChange={(e) => setMissingFields(e.target.value)}
            />
          </label>
        </div>
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
          With a deal ID, this logs the call and saves its signals to that deal. Missing fields it can fill are queued for review.
        </p>
        <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
          <span className="crm-kpi-label">Transcript</span>
          <textarea
            className="crm-textarea"
            style={{ width: '100%', minWidth: 0, minHeight: '8rem', fontSize: '0.8125rem' }}
            placeholder="Speaker name: what they said"
            value={transcript}
            disabled={busy}
            onChange={(e) => setTranscript(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="crm-btn crm-btn-primary"
          style={{ justifySelf: 'start' }}
          disabled={busy || !transcript.trim()}
          onClick={() => void handleExtract()}
        >
          <Sparkles size={13} /> {busy ? 'Extracting...' : 'Extract MEDDPICC Signals'}
        </button>
        {error && (
          <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{error}</span>
          </div>
        )}
        {result && <ExtractionReport result={result} />}
      </div>
    </section>
  );
}
