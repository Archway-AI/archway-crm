'use client';

import {Disclosure, Card, CardHeader, CardTitle, CardContent} from '@archwayai/ui/ui';
import { CrmSelect } from './CrmSelect';
import { useEffect, useState } from 'react';
import { Check, Copy, FileText } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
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

function ExtractionReport({ result, details = false }: { result: ExtractionResult; details?: boolean }) {
  const { meddpicc, stageGateDiffProposal: proposal } = result;
  const found = SIGNAL_FIELDS.filter(([key]) => (meddpicc[key]?.length ?? 0) > 0);
  const missing = SIGNAL_FIELDS.filter(([key]) => (meddpicc[key]?.length ?? 0) === 0);
  const risks = meddpicc.risk_flags ?? [];

  if (details) return <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
        <span className="crm-pill crm-pill-agent crm-num">
          {found.length} of {SIGNAL_FIELDS.length} fields heard
        </span>
        {meddpicc.confidence_bps !== undefined && (
          <span className="crm-pill crm-num">{Math.round(meddpicc.confidence_bps / 100)}% confidence</span>
        )}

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

      {proposal && <strong>{proposal.headline}</strong>}
      </>;
  return (
    <div role="status" style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
      {result.activity_id && <span className="crm-state" data-live="true">Call logged on the deal</span>}
      {risks.map(risk=><span key={risk.flag}>Risk: {risk.quote || formatHumanLabel(risk.flag)}</span>)}
      {!!proposal?.payload?.still_missing?.length && <span>Still missing: {proposal.payload.still_missing.map(field=>field.replaceAll('_',' ')).join(', ')}</span>}
      {result.queued_proposal && <span className="crm-dim">1 change waits on Today for your yes</span>}

      {proposal && !result.queued_proposal && <span>Proposal preview</span>}
      {proposal?.payload?.field_diff?.map(fill=><span key={fill.field}>{formatHumanLabel(fill.field)}: {fill.proposed_value}</span>)}
    </div>
  );
}

interface DirectWebhookProviderConfig {
  provider: string;
  public_webhook_url: string;
  signature_headers: string[];
  signing_secret_prefix: string;
  canReveal?: boolean;
}

function SigningKey({config}:{config:DirectWebhookProviderConfig}) {
  const [key,setKey]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function reveal() {
    setBusy(true);
    setMessage('');
    try {
      const response=await fetch('/api/crm/webhooks/transcripts/config',{cache:'no-store'});
      const data=await response.json();
      const secret=data.providers?.find((item:DirectWebhookProviderConfig)=>item.provider===config.provider)?.signing_secret;
      if (!response.ok || !data.ok || typeof secret!=='string' || !secret) throw Error();
      setKey(secret);
    } catch {setMessage('Could not show this key. Check your administrator access.');}
    finally {setBusy(false);}
  }
  async function copy() {
    try {await navigator.clipboard.writeText(key);setMessage('Copied');}
    catch {setMessage('Could not copy. Select the key and copy it by hand.');}
  }
  return <div className="crm-setting-stack">
    <span>Signing key · {config.signing_secret_prefix}</span>
    {config.canReveal && (key ? <>
      <input className="crm-input" aria-label="Signing key" readOnly value={key} onFocus={e=>e.currentTarget.select()}/>
      <button className="crm-btn" type="button" onClick={copy}>Copy key</button>
      <button className="crm-btn" type="button" onClick={()=>{setKey('');setMessage('');}}>Hide key</button>
    </> : <button type="button" className="crm-btn" disabled={busy} onClick={reveal}>Show key</button>)}
    {message && <span role="status">{message}</span>}
  </div>;
}

export function TranscriptConnectorsPanel({
  apiBaseUrl = 'https://api.crm.archwayai.com',
  initialConfig,
}: {
  apiBaseUrl?: string;
  initialConfig?: { ok?: boolean; providers?: DirectWebhookProviderConfig[] } | null;
}) {
  const [preset, setPreset] = useState<TranscriptProviderPreset>(TRANSCRIPT_PROVIDER_PRESETS[0]!);
  const [copied, setCopied] = useState(false);
  const [dealId, setDealId] = useState('');
  const [deals, setDeals] = useState<{value:string; label:string}[]>([]);
  const [dealReadFailed, setDealReadFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function readDeals() {
      try {
        const response = await fetch('/api/crm/objects/deal/query', {
          method: 'POST', signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filter: null, limit: 50 }),
        });
        const data = await response.json();
        if (!response.ok || !Array.isArray(data.rows)) throw Error();
        const rows: {id:string; title:string}[] = data.rows;
        if (!controller.signal.aborted) setDeals(rows.filter(row => row.id && row.title)
          .map(row => ({value: row.id, label: row.title})));
      } catch {
        if (!controller.signal.aborted) setDealReadFailed(true);
      }
    }
    void readDeals();
    return () => controller.abort();
  }, []);
  const selectedDeal = deals.find(deal => deal.value === dealId.trim());

  const [missingFields, setMissingFields] = useState('');
  const [transcript, setTranscript] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractionResult | null>(null);

  const activeDirect = initialConfig?.providers?.find(item=>item.provider===preset.id);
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


  const handleExtract = async () => {
    const target = selectedDeal ? selectedDeal.label + ' (' + selectedDeal.value + ')' : dealId.trim();
    if (target && !window.confirm('Log this call on deal ' + target + ' and allow CRM to propose changes?')) return;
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
    <section className="crm-brand-review" aria-label="Call transcript connectors">
      <div className="crm-setting-stack">
        <label className="crm-form-label" htmlFor="transcript-source">Where transcripts come from</label>
        <CrmSelect id="transcript-source" ariaLabel="Where transcripts come from" disabled={busy}
          value={preset.id} options={TRANSCRIPT_PROVIDER_PRESETS.map(p=>({value:p.id,label:p.label}))}
          onChange={id=>{
            const option=TRANSCRIPT_PROVIDER_PRESETS.find(p=>p.id===id);
            if (!option) return;
            setPreset(option);
            setCopied(false);
            setError(null);
            setResult(null);
          }}/>
      <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
        <span className="crm-form-label">Signed delivery</span>
        <span className="crm-help">{activeDirect?.signing_secret_prefix
          ? 'Set by an administrator outside CRM'
          : 'Ask your administrator to set up the signing key outside CRM.'}</span>

      </div>

        <div className="crm-form-field">
          <label className="crm-form-label" htmlFor="transcript-deal">Try it on a deal</label>
          <CrmSelect id="transcript-deal" ariaLabel="Try it on a deal" value={dealId.trim()} disabled={busy}
            options={[
              {value:'', label:'Preview only'},
              ...deals,
              ...(!selectedDeal && dealId.trim() ? [{value:dealId.trim(),label:'Deal entered by ID'}] : []),
            ]}
            onChange={value=>{setDealId(value);setResult(null);}}/>
          {dealReadFailed && <p role="alert">Could not load deals. Preview the transcript or enter a deal ID under For developers.</p>}

        </div>
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
          Selecting a deal logs the call and saves its findings after confirmation. Missing fields it can fill are queued for review.
        </p>
        <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
          <span className="crm-form-label">Transcript</span>
          <textarea
            className="crm-textarea"
            style={{ width: '100%', minWidth: 0, minHeight: '8rem', fontSize: '0.8125rem' }}
            placeholder="Speaker name: what they said"
            value={transcript}
            disabled={busy}
            onChange={(e) => setTranscript(e.target.value)}
          />
        </label>
        <div className="crm-panel-buttons">
        <button
          type="button"
          className="crm-btn crm-btn-primary"
          style={{ justifySelf: 'start' }}
          disabled={busy || !transcript.trim()}
          onClick={() => void handleExtract()}
        >
          {busy ? 'Reading…' : dealId.trim() ? 'Log call on deal' : 'Preview'}
        </button>
        <button type="button" className="crm-role-name crm-muted" style={{fontSize:13}} disabled={busy} onClick={()=>{setTranscript(SAMPLE_B2B_CALL);setResult(null)}}>Use an example</button>
        </div>
        <Disclosure summary="For developers">
        {result && <ExtractionReport result={result} details/>}
        <span className="crm-kpi-label">
          Webhook address
        </span>
        <div className="crm-subtle-banner">
          <code className="crm-mono" style={{ flex: '1 1 14rem', minWidth: 0, wordBreak: 'break-all', fontSize: '0.75rem' }}>
            {webhookUrl}
          </code>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void handleCopy()}>
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy URL'}
          </button>
        </div>
        {activeDirect && <SigningKey key={webhookUrl} config={activeDirect}/>}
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
          <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <span className="crm-kpi-label">Deal ID</span>
            <input
              className="crm-input"
              style={{ width: '100%', minWidth: 0 }}
              value={dealId}
              disabled={busy}
              onChange={(e) => {setDealId(e.target.value);setResult(null);}}
            />
          </label>
          <label style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <span className="crm-kpi-label">Missing fields for this stage (optional)</span>
            <input
              className="crm-input"
              style={{ width: '100%', minWidth: 0 }}
              placeholder="Separate field names with commas"
              value={missingFields}
              disabled={busy}
              onChange={(e) => setMissingFields(e.target.value)}
            />
          </label>
        </Disclosure>
        {error && (
          <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{error}</span>
          </div>
        )}
      </div>
      {result && <Card><CardHeader><CardTitle className="crm-agent-card-title">What it found</CardTitle></CardHeader><CardContent><ExtractionReport result={result} /></CardContent></Card>}
    </section>
  );
}
