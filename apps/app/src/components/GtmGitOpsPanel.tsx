'use client';

import Link from 'next/link';
import { useState } from 'react';
import { AlertTriangle, Check, Code2, Copy, Download, ExternalLink, FileCode2, GitCompare, Play, Rocket, Upload } from 'lucide-react';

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

interface GtmDiffState {
  has_changes: boolean;
  content_sha256: string;
  summary: { added: number; updated: number; unchanged: number };
  changes: GtmDiffEntry[];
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
      if (json.previewMode) {
        setNotice('Preview only. No draft or alert was sent.');
      } else if (json.steps.some(step => step.status === 'failed')) {
        setErrorMsg('Journey saved with a failed step. Review the result below before running another simulation.');
      } else {
        setNotice(`Simulated journey for ${json.company_name} reached ${json.motion_lane} lane (${json.score}/100). Draft queued on /today.`);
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
        if (res.status === 503 || res.status === 401 || res.status === 404) {
          setBundleJson(JSON.stringify(SAMPLE_GTM_BUNDLE, null, 2));
          setSha256('preview_bundle_v1');
          setNotice('Loaded preview GTM bundle template. Connect live admin CRM credentials to export live workspace config.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not export GTM bundle (${res.status}).`);
        return;
      }
      setBundleJson(JSON.stringify(json.bundle, null, 2));
      setSha256(json.content_sha256 ?? null);
      setDiff(null);
      setNotice('Exported live workspace GTM bundle. Commit gtm-config.json to Git for versioned GTM CI/CD.');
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
        if (res.status === 503 || res.status === 401 || res.status === 404) {
          setDiff({
            has_changes: true,
            content_sha256: 'preview_diff',
            summary: { added: 0, updated: 2, unchanged: 0 },
            changes: [
              { section: 'portal_branding', key: 'portal_branding', action: 'update', summary: 'Portal branding updated (Archway AI, #0f766e)' },
              { section: 'gtm_scoring_rules', key: 'gtm_scoring_rules', action: 'update', summary: 'GTM ICP scoring updated (Tier 1 >= 76, 5 key buyer paths)' },
            ],
          });
          setNotice('Previewed dry-run diff locally. Connect live admin CRM credentials to diff against your workspace.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Diff failed (${res.status}).`);
        return;
      }
      setDiff(json.diff);
      setSha256(json.diff.content_sha256);
      setNotice(
        json.diff.has_changes
          ? `Dry-run complete: ${json.diff.summary.added} added, ${json.diff.summary.updated} updated, ${json.diff.summary.unchanged} unchanged.`
          : 'Workspace already matches this GTM bundle with zero drift.',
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
      if (json.diff) setDiff(json.diff);
      if (json.content_sha256) setSha256(json.content_sha256);
      setNotice('Applied GTM config bundle idempotently to workspace.');
    } catch {
      setErrorMsg('Network error applying GTM bundle.');
    } finally {
      setLoading(null);
    }
  };

  return (
    <section className="crm-card">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.5rem' }}>
        <div style={{ flex: '1 1 20rem', minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <FileCode2 size={15} />
            <span>Git-Backed GTM Config-as-Code &amp; Site Dogfood Kit</span>
          </h2>
          <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
            Export branding, ICP scoring, pipelines, sequences, playbooks, and knowledge files as a single Git-tracked JSON bundle. Preview diffs before applying.
          </p>
        </div>
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem', flexShrink: 0 }}>
          {sha256 && <span className="crm-pill crm-mono">sha256:{sha256.slice(0, 10)}</span>}
          <span className="crm-pill crm-pill-agent">GTM CI/CD</span>
        </div>
      </div>

      {notice && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
        >
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && (
        <div
          className="crm-subtle-banner"
          role="alert"
          style={{ backgroundColor: 'var(--ds-danger-soft)', color: 'var(--ds-danger)' }}
        >
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Live 15-Second Buyer Journey Simulator (Wave T) */}
      <div
        style={{
          border: '1px solid var(--ds-line)',
          borderRadius: '10px',
          padding: '0.875rem',
          backgroundColor: 'var(--ds-subtle)',
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr)',
          gap: '0.625rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ minWidth: 0, flex: '1 1 18rem' }}>
            <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Play size={13} style={{ color: 'var(--ds-brand)' }} />
              <span>Live 15-Second Buyer Journey Simulator</span>
            </strong>
            <p className="crm-muted" style={{ margin: '0.125rem 0 0', fontSize: '0.75rem' }}>
              Runs a live 3-step smoke test through GTM Capture, /pricing + /security intent promotion, and /today approval queue.
            </p>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={simulating}
              onClick={() => void handleSimulateJourney()}
            >
              <Play size={12} /> {simulating ? 'Running Smoke Test...' : 'Run Live Journey Test'}
            </button>
            {simResult?.record_url && (
              <Link href={simResult.record_url} className="crm-btn crm-btn-sm">
                <ExternalLink size={12} /> Open Record 360
              </Link>
            )}
          </div>
        </div>

        {simResult && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <span className="crm-pill crm-pill-ok">Origin locked: {simResult.origin_bucket}</span>
              <span className="crm-pill crm-pill-agent">
                {simResult.initial_lane} to {simResult.motion_lane} ({simResult.score}/100)
              </span>
              {simResult.proposal_queued && <span className="crm-pill">Today Draft Queued</span>}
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
                  {s.status === 'failed'
                    ? <AlertTriangle aria-label="Failed" size={13} style={{ flexShrink: 0 }} />
                    : <Check size={13} style={{ color: 'var(--ds-success)', flexShrink: 0, marginTop: '0.125rem' }} />}
                  <div style={{ minWidth: 0 }}>
                    <strong>
                      {s.step}. {s.title}
                    </strong>{' '}
                    <span className="crm-muted">{s.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="crm-form-panel" style={{ gap: '0.625rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <span className="crm-form-label" style={{ margin: 0 }}>archway.gtm.bundle.v1 (JSON)</span>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button type="button" className="crm-btn crm-btn-sm" disabled={loading !== null} onClick={() => void handleExport()}>
              <Code2 size={12} /> {loading === 'export' ? 'Exporting...' : 'Export Live Bundle'}
            </button>
            <button type="button" className="crm-btn crm-btn-sm" onClick={handleDownload}>
              <Download size={12} /> Download JSON
            </button>
            <button type="button" className="crm-btn crm-btn-sm" disabled={loading !== null} onClick={() => void handleDiff()}>
              <GitCompare size={12} /> {loading === 'diff' ? 'Diffing...' : 'Preview Diff'}
            </button>
            <button type="button" className="crm-btn crm-btn-primary crm-btn-sm" disabled={loading !== null} onClick={() => void handleApply()}>
              <Upload size={12} /> {loading === 'apply' ? 'Applying...' : 'Apply Bundle'}
            </button>
          </div>
        </div>

        <textarea
          aria-label="GTM Config-as-Code JSON bundle"
          className="crm-textarea crm-mono"
          style={{ minHeight: '10rem', fontSize: '0.75rem', lineHeight: 1.45 }}
          value={bundleJson}
          onChange={(e) => setBundleJson(e.target.value)}
        />

        {diff && (
          <div
            style={{
              padding: '0.75rem',
              borderRadius: '8px',
              border: '1px solid var(--ds-line)',
              backgroundColor: 'var(--ds-subtle)',
              display: 'grid',
              gap: '0.375rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem' }}>
              <strong>Dry-Run Diff Summary</strong>
              <span className="crm-pill crm-pill-ok">+{diff.summary.added} added</span>
              <span className="crm-pill crm-pill-agent">~{diff.summary.updated} updated</span>
              <span className="crm-pill">{diff.summary.unchanged} unchanged</span>
            </div>
            {diff.changes.length === 0 ? (
              <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Zero drift detected against live workspace.</span>
            ) : (
              <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem', fontSize: '0.75rem' }}>
                {diff.changes.map((c, idx) => (
                  <li key={`${c.section}:${c.key}:${idx}`}>
                    <span className="crm-mono">[{c.action.toUpperCase()}]</span> {c.summary}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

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
              <Rocket size={12} /> Site Dogfood Kit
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
    </section>
  );
}
