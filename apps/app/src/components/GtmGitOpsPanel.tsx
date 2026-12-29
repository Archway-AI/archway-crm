'use client';

import { Notice } from './Notice';
import { useSettingsReview } from './SettingsReview';
import { Button, SidePanel } from '@archwayai/ui/ui';
import { formatHumanLabel } from '@/lib/format';
import Link from 'next/link';
import { useState } from 'react';
import { Check, Copy, GitCompare, Rocket } from 'lucide-react';

interface SimulatedJourneyStep {
  step: number;
  title: string;
  status: string;
  detail: string;
}

interface SimulatedJourneyResult {
  previewMode?: boolean;
  person_id: string;
  company_name: string;
  origin_bucket: string;
  initial_lane: string;
  motion_lane: string;
  promoted: boolean;
  score: number;
  proposal_queued: boolean;
  record_url: string;
  steps: SimulatedJourneyStep[];
}

interface GtmDiffEntry {
  section: string;
  key: string;
  action: 'add' | 'update';
  summary: string;
}

export function previewSettings(bundle: Record<string, unknown>, changes: GtmDiffEntry[]) {
  const brand = (bundle.portal_branding as {brand_name?:string} | undefined)?.brand_name;
  const rows: {label:string; action:'add'|'update'|'keep'; summary?:string}[] = [];
  const includes: string[] = [];
  const sections = [
    ['portal_branding','Buyer page design'], ['gtm_scoring_rules','Lead scoring'],
    ['pipelines','Pipelines'], ['sequence_templates','Sequences'],
    ['playbook_rules','Playbooks'], ['knowledge_files','Knowledge'],
  ] as const;
  const remaining = new Set(changes);
  for (const [section, label] of sections) {
    const value = bundle[section];
    if (!value || (Array.isArray(value) && !value.length)) continue;
    includes.push(label.toLowerCase());
    const entries = Array.isArray(value) ? value : [{slug:section,name:label}];
    for (const item of entries) {
      const key = String(item.slug ?? item.path).trim();
      const change = changes.find(c=>remaining.has(c) && c.section===section && c.key===key);
      if (change) remaining.delete(change);
      rows.push({label:item.name || key,action:change?.action ?? 'keep',summary:change?.summary});
    }
  }
  for (const change of remaining) rows.push({...change,label:change.key});
  return { name:brand ? brand+' settings' : 'Workspace settings', rows, includes: new Intl.ListFormat('en').format(includes) };
}

interface GtmDiffState {
  preview?: ReturnType<typeof previewSettings>;
  has_changes: boolean;
  sample?: boolean;
  content_sha256?: string;
  summary: { added: number; updated: number; unchanged: number };
  changes: GtmDiffEntry[];
}

export function journeyOutcome(result: SimulatedJourneyResult) {
  const lane = formatHumanLabel(result.motion_lane);
  const routing = result.promoted ? 'Promoted to ' + lane : 'Routing · ' + lane;
  const draft = result.proposal_queued ? 'Draft queued in Today.' : 'No draft was queued.';
  if (result.previewMode) return 'Preview only. No records or drafts were created. No alerts were sent. ' + result.company_name + ' · ' + routing + ' (' + result.score + '/100).';
  return result.company_name + ' · ' + routing + ' (' + result.score + '/100). ' + draft;
}

const SAMPLE_GTM_BUNDLE = {
  schema: 'archway.gtm.bundle.v1',
  portal_branding: {
    brand_name: 'Archway AI',
    logo_url: '',
    accent_color: '#0f766e',
    support_email: 'sales@archwayai.com',
    footer_text: 'Archway AI · Verified Buyer Portal',
  },
  gtm_scoring_rules: {
    tier1_min_score: 76,
    tier2_min_score: 56,
    work_email_bonus: 15,
    senior_title_bonus: 16,
    enterprise_budget_cents: 5_000_000,
    enterprise_budget_bonus: 18,
    target_industries: ['saas', 'ecommerce', 'agency', 'fintech'],
    target_industry_bonus: 10,
    key_buyer_paths: ['/pricing', '/security', '/demo', '/docs', '/case-studies'],
    speed_to_lead_webhooks: true,
  },
};

export function GtmGitOpsPanel({
  apiBaseUrl,
  portalsBaseUrl,
}: {
  apiBaseUrl: string;
  portalsBaseUrl: string;
}) {
  const {review,dialog} = useSettingsReview();
  const [bundleJson, setBundleJson] = useState(() => JSON.stringify(SAMPLE_GTM_BUNDLE, null, 2));
  const [sha256, setSha256] = useState<string | null>(null);
  const [diff, setDiff] = useState<GtmDiffState | null>(null);
  const [loading, setLoading] = useState<'export' | 'diff' | 'apply' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedDogfood, setCopiedDogfood] = useState(false);
  const [blueprintTab, setBlueprintTab] = useState<'site' | 'ci'>('site');
  const [simulating, setSimulating] = useState(false);
  const [simResult, setSimResult] = useState<SimulatedJourneyResult | null>(null);

  const handleSimulateJourney = async () => {
    if (!await review('Create live test records')('Create live records and run routing? This can send alerts and queue a draft for approval in Today.')) return;
    setSimResult(null);
    setSimulating(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/gtm/simulate-journey', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = (await res.json().catch(() => null)) as (SimulatedJourneyResult & { ok?: boolean; error?: { message?: string } }) | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Journey simulation failed (${res.status}).`);
        return;
      }
      setSimResult(json);
      if (!json.previewMode && json.steps.some(step => step.status === 'failed')) {
        setErrorMsg('Journey saved with a failed step. Review the result below before running another simulation.');
      } else {
        setNotice(journeyOutcome(json));
      }
    } catch {
      setErrorMsg('Network error running live buyer journey test.');
    } finally {
      setSimulating(false);
    }
  };

  const githubActionsCiYaml = `name: GTM Config CI/CD
on:
  pull_request:
    paths: ['gtm-config.json']
  push:
    branches: [main]
    paths: ['gtm-config.json']

jobs:
  gtm-sync:
    runs-on: ubuntu-latest
    env:
      CRM_API_URL: ${apiBaseUrl}
      ARCHWAY_CRM_TOKEN: \${{ secrets.ARCHWAY_CRM_ADMIN_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Dry-run GTM Config Diff (PR Gate)
        if: github.event_name == 'pull_request'
        run: npx @archwayai/crm-cli gtm diff gtm-config.json
      - name: Apply GTM Config Bundle on Main
        if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        run: npx @archwayai/crm-cli gtm apply gtm-config.json`;

  const dogfoodSnippet = `<!-- 1. Drop archway.js into your marketing site <head> (GTM-05 Speed-to-Lead + Viewed/Skipped) -->
<script src="${apiBaseUrl}/v1/public/tracker/<YOUR_TRACKER_TOKEN>/archway.js" defer></script>

<!-- 2. Embed Interactive Pricing Estimator on /pricing (creates instant 1:1 Buyer Proposal Room) -->
<iframe
  src="${portalsBaseUrl}/estimate/<YOUR_ESTIMATOR_TOKEN>?embed=1"
  title="Interactive Pricing & Proposal Builder"
  loading="lazy"
  style="width:100%;min-height:760px;border:0;border-radius:12px;background:transparent;"
></iframe>

<!-- 3. Embed Lead Form with Dark Social Attribution & Booking Handoff on /contact -->
<iframe
  src="${portalsBaseUrl}/apply/<YOUR_FORM_TOKEN>?embed=1"
  title="Talk to Our Team"
  loading="lazy"
  style="width:100%;min-height:680px;border:0;border-radius:12px;background:transparent;"
></iframe>`;

  const parseEditorJson = (): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(bundleJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setErrorMsg('Bundle JSON must be an object matching archway.gtm.bundle.v1.');
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      setErrorMsg(err instanceof Error ? `Invalid JSON: ${err.message}` : 'Invalid JSON syntax.');
      return null;
    }
  };

  const handleExport = async () => {
    setLoading('export');
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/gtm/config/export');
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        content_sha256?: string;
        bundle?: Record<string, unknown>;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.bundle) {
        setErrorMsg(json?.error?.message ?? `Could not export GTM bundle (${res.status}).`);
        return;
      }
      setBundleJson(JSON.stringify(json.bundle, null, 2));
      setSha256(json.content_sha256 ?? null);
      setDiff(null);
      setNotice('Workspace settings exported.');
    } catch {
      setErrorMsg('Network error exporting GTM bundle.');
    } finally {
      setLoading(null);
    }
  };

  const handleDownload = () => {
    const blob = new Blob([bundleJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gtm-config.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDiff = async () => {
    const parsed = parseEditorJson();
    if (!parsed) return;
    setDiff(null);
    setLoading('diff');
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/gtm/config/diff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bundle: parsed }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        diff?: GtmDiffState;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok || !json.diff) {
        setErrorMsg(json?.error?.message ?? `Diff failed (${res.status}).`);
        return;
      }
      setDiff({...json.diff,preview:previewSettings(parsed,json.diff.changes)});
      setSha256(json.diff.content_sha256 ?? null);
      setNotice(
        json.diff.has_changes
          ? `Preview · ${json.diff.summary.added} added, ${json.diff.summary.updated} updated, ${json.diff.summary.unchanged} unchanged.`
          : 'No settings would change.',
      );
    } catch {
      setErrorMsg('Network error running GTM bundle diff.');
    } finally {
      setLoading(null);
    }
  };

  const handleApply = async () => {
    const parsed = parseEditorJson();
    if (!parsed) return;
    if (diff?.sample || !diff?.has_changes || !window.confirm(`Apply ${diff.summary.added} additions and ${diff.summary.updated} updates to this workspace?`)) return;
    setLoading('apply');
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/gtm/config/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bundle: parsed }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        content_sha256?: string;
        diff?: GtmDiffState;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Apply failed (${res.status}).`);
        return;
      }
      setDiff(null);
      if (json.content_sha256) setSha256(json.content_sha256);
      setNotice('Workspace settings saved.');
    } catch {
      setErrorMsg('Network error applying GTM bundle.');
    } finally {
      setLoading(null);
    }
  };

  return (
    <section className="crm-setting-stack">
      {dialog}
      <strong>Workspace setup</strong>
      <p>Review buyer page design, scoring, pipelines, sequences, playbooks and guides before applying settings.</p>
      {notice && <p role="status">{notice}</p>}
      {errorMsg && (
        <div
          className="crm-subtle-banner"
          role="alert"
          style={{ backgroundColor: 'var(--ds-danger-soft)', color: 'var(--ds-danger)' }}
        >
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="crm-settings-rows">
        <div>
          <span>Test the buyer journey
            <small>Creates live records and checks routing. This can send alerts and queue a draft for approval in Today.</small>
          </span>
          <Button variant="secondary" disabled={simulating} onClick={() => void handleSimulateJourney()}>
            {simulating ? 'Creating…' : 'Run journey simulation'}
          </Button>
        </div>
        {simResult?.record_url && <Link href={simResult.record_url}>Open record</Link>}
        {simResult && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <span className="crm-pill crm-pill-ok">Original source · {formatHumanLabel(simResult.origin_bucket)}</span>
              <span className="crm-pill crm-pill-agent">
                {formatHumanLabel(simResult.initial_lane)} to {formatHumanLabel(simResult.motion_lane)} ({simResult.score}/100)
              </span>
              <span>{simResult.proposal_queued ? simResult.previewMode ? 'Preview · Draft queued in Today' : 'Draft queued in Today' : 'No draft was queued.'}</span>
            </div>
            <div style={{ display: 'grid', gap: '0.3125rem' }}>
              {simResult.steps.map((s) => (
                <div
                  key={s.step}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.5rem',
                    padding: '0.5rem 0.625rem',
                    borderRadius: '8px',
                    border: '1px solid var(--ds-line)',
                    backgroundColor: 'var(--ds-card)',
                    fontSize: '0.75rem',
                  }}
                >
                  <span>{s.step===3 && !simResult.proposal_queued && s.status==='passed'?'Not queued':formatHumanLabel(s.status)}</span>
                  <div style={{ minWidth: 0 }}>
                    <strong>
                      {s.step}. {s.title}
                    </strong>{' '}
                    <span className="crm-muted">{s.status!=='passed' ? s.detail : s.step===3 && !simResult.proposal_queued ? 'No draft was queued.' :
                      s.step===2 && !simResult.promoted ? 'Routing · '+formatHumanLabel(simResult.motion_lane) : s.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="crm-settings-rows">
        <div>
          <span>Settings file</span>
          <Button variant="secondary" disabled={loading !== null} onClick={() => void handleDiff()}>
            {loading === 'diff' ? 'Checking…' : 'Preview changes'}
          </Button>
        </div>
        <details><summary>For developers</summary>
        <Button variant="secondary" disabled={loading !== null} onClick={() => void handleExport()}>Export workspace settings</Button>
        <Button variant="secondary" onClick={handleDownload}>Download JSON</Button>
        {sha256 && <code>{sha256}</code>}
        <textarea
          aria-label="GTM Config-as-Code JSON bundle"
          className="crm-textarea crm-mono"
          style={{ minHeight: '10rem', fontSize: '0.75rem', lineHeight: 1.45 }}
          value={bundleJson}
          disabled={loading !== null}
          onChange={(e) => { setBundleJson(e.target.value); setDiff(null); setSha256(null); setNotice(null); }}
        /></details>

        {diff && <SidePanel title="Review settings before applying" onClose={()=>{if(!loading)setDiff(null);}}
          footer={<div className="crm-panel-buttons">
            <Button variant="ink" disabled={!!loading||!!diff.sample||!diff.has_changes} onClick={()=>void handleApply()}>Apply settings</Button>
            <Button variant="secondary" disabled={!!loading} onClick={()=>setDiff(null)}>Cancel</Button>
          </div>}>
          <div className="crm-setting-stack">
            <div>
              <strong style={{fontWeight:500}}>{diff.sample ? 'Sample settings · Applying is unavailable' : diff.preview?.name}</strong>
              {diff.preview?.includes && <p className="crm-dim">Includes {diff.preview.includes}.</p>}
            </div>
            {diff.preview?.rows.length ? <table className="crm-table">
              <thead><tr><th>Setting</th><th>Change</th></tr></thead>
              <tbody>{diff.preview.rows.map((row,index)=><tr key={index}>
                <td>{row.label}</td><td>{formatHumanLabel(row.action)}</td>
              </tr>)}</tbody>
            </table> : <p>No changes to apply.</p>}
            <Notice warning title="This is a preview."/>
            {diff.changes.length>0 && <details><summary>More</summary>
              {diff.changes.map((change,i)=><p key={i}>{change.summary}</p>)}
            </details>}
            {errorMsg && <p role="alert">{errorMsg}</p>}
            <Button variant="secondary" onClick={async()=>{
              try { await navigator.clipboard.writeText(bundleJson); setNotice('Export copied.'); }
              catch { setErrorMsg('Could not copy the export.'); }
            }}>Copy export</Button>
            {notice==='Export copied.' && <span role="status">{notice}</span>}
            <Button variant="secondary" disabled={!!loading} onClick={()=>{
              setDiff(null);
              document.getElementById('starter-packs')?.scrollIntoView();
            }}>Choose a starter pack</Button>
            <small>Simulation creates live records and can send alerts. Applying settings is separate.</small>
            <Button variant="secondary" disabled={simulating||!!loading} onClick={()=>{setDiff(null);void handleSimulateJourney();}}>Run journey simulation</Button>
          </div>
        </SidePanel>}
      </div>

      <details><summary>Website and deployment code</summary>
      {/* Turnkey Website Dogfood Kit (GTM-05) & GitHub Actions GTM CI/CD */}
      <div
        style={{
          border: '1px solid var(--ds-line)',
          borderRadius: '10px',
          padding: '0.875rem',
          backgroundColor: 'var(--ds-ground)',
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr)',
          gap: '0.5rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', minWidth: 0 }}>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', maxWidth: '100%' }} role="tablist" aria-label="GTM automation kits">
            <button
              type="button"
              role="tab"
              aria-selected={blueprintTab === 'site'}
              className="crm-chip-toggle"
              data-active={blueprintTab === 'site' ? 'true' : undefined}
              style={{ maxWidth: '100%' }}
              onClick={() => setBlueprintTab('site')}
            >
              <Rocket size={12} /> Website code
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={blueprintTab === 'ci'}
              className="crm-chip-toggle"
              data-active={blueprintTab === 'ci' ? 'true' : undefined}
              style={{ maxWidth: '100%' }}
              onClick={() => setBlueprintTab('ci')}
            >
              <GitCompare size={12} /> GitHub Actions CI (gtm-ci.yml)
            </button>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              const activeText = blueprintTab === 'ci' ? githubActionsCiYaml : dogfoodSnippet;
              void navigator.clipboard?.writeText(activeText);
              setCopiedDogfood(true);
              window.setTimeout(() => setCopiedDogfood(false), 2000);
            }}
          >
            {copiedDogfood ? <Check size={12} /> : <Copy size={12} />} {copiedDogfood ? 'Copied' : blueprintTab === 'ci' ? 'Copy Workflow YAML' : 'Copy Full Site Kit'}
          </button>
        </div>
        <pre
          className="crm-mono"
          style={{
            margin: 0,
            padding: '0.75rem',
            borderRadius: '8px',
            border: '1px solid var(--ds-line)',
            backgroundColor: 'var(--ds-card)',
            fontSize: '0.75rem',
            lineHeight: 1.45,
            overflowX: 'auto',
            maxWidth: '100%',
          }}
        >
          <code>{blueprintTab === 'ci' ? githubActionsCiYaml : dogfoodSnippet}</code>
        </pre>
      </div>
      </details>
    </section>
  );
}
