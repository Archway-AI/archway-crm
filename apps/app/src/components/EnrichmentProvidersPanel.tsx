'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Database, HeartHandshake, Layers, RefreshCw, Sparkles } from 'lucide-react';
import type { EnrichmentPolicyUpsert, EnrichmentProviderSlug } from '@archwayai/crm-contracts';
import { asObject, asText, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
import {
  CARD,
  Field,
  LIST,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  TabButtons,
  WRAP_PILL,
  WRAP_ROW,
  asRows,
  useCrmAction,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

const SECRET_REF_RE = /^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;

export const ALL_ENRICHMENT_PROVIDERS: readonly EnrichmentProviderSlug[] = [
  'apollo',
  'pdl',
  'clearbit',
  'webhook',
  'live_domain',
  'deterministic',
] as const;

const PROVIDER_META: Record<
  EnrichmentProviderSlug,
  { label: string; hint: string; needsCredential: boolean; needsEndpoint: boolean; credentialPlaceholder: string }
> = {
  apollo: {
    label: 'Apollo.io',
    hint: 'B2B organization & contact firmographics via API key reference.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:APOLLO_API_KEY or connect:apollo/api',
  },
  pdl: {
    label: 'People Data Labs (PDL)',
    hint: 'Person role history, social profiles, and company headcount bands.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:PDL_API_KEY',
  },
  clearbit: {
    label: 'Clearbit / Breeze',
    hint: 'Domain resolution, funding stage, HQ region, and brand logos.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:CLEARBIT_API_KEY',
  },
  webhook: {
    label: 'Custom Webhook',
    hint: 'Customer HTTPS enrichment service with optional bearer credential reference.',
    needsCredential: true,
    needsEndpoint: true,
    credentialPlaceholder: 'env:CUSTOM_ENRICH_TOKEN (optional)',
  },
  live_domain: {
    label: 'Live Domain Inspector',
    hint: 'Zero-key public website metadata, schema.org tags, and DNS signals.',
    needsCredential: false,
    needsEndpoint: false,
    credentialPlaceholder: '',
  },
  deterministic: {
    label: 'Deterministic Fallback',
    hint: 'Zero-key normalization and domain heuristic fallback when external APIs skip.',
    needsCredential: false,
    needsEndpoint: false,
    credentialPlaceholder: '',
  },
};

export interface ProviderDraftConfig {
  enabled: boolean;
  credential_ref: string;
  endpoint_url: string;
  field_map?: Record<string, string>;
}

export interface EnrichmentPolicyDraft {
  auto_enrich_on_create: boolean;
  auto_enrich_on_capture: boolean;
  refresh_after_days: number;
  provider_order: EnrichmentProviderSlug[];
  providers_config: Record<EnrichmentProviderSlug, ProviderDraftConfig>;
  updated_at: string | null;
}

export interface RelationshipStatusSummary {
  companies_scored: number | null;
  people_scored: number | null;
  tracked_count: number;
  top_tiers: Array<{ tier: string; score: number; trend: string; object_slug: string }>;
  last_computed_at: string | null;
}

export interface EmbeddingStatusSummary {
  total_chunks: number;
  by_kind: Record<string, number>;
  models: string[];
  last_indexed_at: string | null;
  last_reindex?: {
    indexed_chunks: number;
    model: string;
    dimensions: number;
    used_api: boolean;
  } | null;
}

export interface EnrichmentProvidersInitialData {
  policy?: JsonObject | null;
  relationships?: JsonObject | null;
  embedding_stats?: JsonObject | null;
}

export interface EnrichmentProvidersPanelProps {
  initialData?: EnrichmentProvidersInitialData | JsonObject | null;
  deferLoad?: boolean;
}

function isProviderSlug(value: string): value is EnrichmentProviderSlug {
  return (ALL_ENRICHMENT_PROVIDERS as readonly string[]).includes(value);
}

function safeRef(value: unknown): string {
  const text = asText(value);
  return text && SECRET_REF_RE.test(text) ? text : '';
}

function defaultPolicyDraft(): EnrichmentPolicyDraft {
  return {
    auto_enrich_on_create: true,
    auto_enrich_on_capture: true,
    refresh_after_days: 30,
    provider_order: ['apollo', 'pdl', 'clearbit', 'webhook', 'live_domain', 'deterministic'],
    providers_config: {
      apollo: { enabled: false, credential_ref: '', endpoint_url: '' },
      pdl: { enabled: false, credential_ref: '', endpoint_url: '' },
      clearbit: { enabled: false, credential_ref: '', endpoint_url: '' },
      webhook: { enabled: false, credential_ref: '', endpoint_url: '' },
      live_domain: { enabled: true, credential_ref: '', endpoint_url: '' },
      deterministic: { enabled: true, credential_ref: '', endpoint_url: '' },
    },
    updated_at: null,
  };
}

export function parseEnrichmentPolicy(json: JsonObject): EnrichmentPolicyDraft {
  const raw = json.policy ? asObject(json.policy) : json;
  const fallback = defaultPolicyDraft();

  const rawOrder = Array.isArray(raw.provider_order)
    ? raw.provider_order.map((s) => String(s).trim().toLowerCase()).filter(isProviderSlug)
    : [];
  const seen = new Set<EnrichmentProviderSlug>(rawOrder);
  const fullOrder: EnrichmentProviderSlug[] = [
    ...Array.from(seen),
    ...ALL_ENRICHMENT_PROVIDERS.filter((slug) => !seen.has(slug)),
  ];

  const rawConfigs = asObject(raw.providers_config);
  const providersConfig = { ...fallback.providers_config };
  for (const slug of ALL_ENRICHMENT_PROVIDERS) {
    const entry = asObject(rawConfigs[slug]);
    const hasEntry = Object.keys(entry).length > 0;
    const rawFieldMap = asObject(entry.field_map);
    const fieldMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawFieldMap)) {
      if (typeof v === 'string' && v.trim()) fieldMap[k] = v.trim();
    }
    providersConfig[slug] = {
      enabled: hasEntry ? entry.enabled === true : fallback.providers_config[slug].enabled,
      credential_ref: safeRef(entry.credential_ref),
      endpoint_url: asText(entry.endpoint_url),
      ...(Object.keys(fieldMap).length > 0 ? { field_map: fieldMap } : {}),
    };
  }

  const daysNum = Number(raw.refresh_after_days);
  return {
    auto_enrich_on_create: raw.auto_enrich_on_create !== false,
    auto_enrich_on_capture: raw.auto_enrich_on_capture !== false,
    refresh_after_days: Number.isFinite(daysNum) ? Math.max(1, Math.min(365, Math.round(daysNum))) : 30,
    provider_order: fullOrder,
    providers_config: providersConfig,
    updated_at: asText(raw.updated_at) || null,
  };
}

function parseRelationshipStatus(json: JsonObject): RelationshipStatusSummary {
  const rows = asRows(json.top_relationships, json.scores);
  const topTiers = rows.slice(0, 6).map((r) => ({
    tier: asText(r.tier) || 'warm',
    score: Number(r.score ?? 0),
    trend: asText(r.trend) || 'steady',
    object_slug: asText(r.object_slug) || 'company',
  }));
  const companiesScored = typeof json.companies_scored === 'number' ? json.companies_scored : null;
  const peopleScored = typeof json.people_scored === 'number' ? json.people_scored : null;
  const computedAt = rows.map((r) => asText(r.computed_at)).find(Boolean) || null;
  return {
    companies_scored: companiesScored,
    people_scored: peopleScored,
    tracked_count: rows.length,
    top_tiers: topTiers,
    last_computed_at: computedAt,
  };
}

function parseEmbeddingStats(json: JsonObject): EmbeddingStatusSummary {
  const stats = json.stats ? asObject(json.stats) : json;
  const rawByKind = asObject(stats.by_kind);
  const byKind: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawByKind)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) byKind[k] = n;
  }
  const models = Array.isArray(stats.models) ? stats.models.map((m) => String(m)).filter(Boolean) : [];
  return {
    total_chunks: Number(stats.total_chunks ?? 0) || 0,
    by_kind: byKind,
    models,
    last_indexed_at: asText(stats.last_indexed_at) || null,
    last_reindex: null,
  };
}

export function validateEnrichmentDraft(draft: EnrichmentPolicyDraft): string | null {
  const days = Number(draft.refresh_after_days);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    return 'Refresh interval must be a whole number between 1 and 365 days.';
  }
  for (const slug of draft.provider_order) {
    const cfg = draft.providers_config[slug];
    const meta = PROVIDER_META[slug];
    const ref = cfg.credential_ref.trim();
    if (ref && !SECRET_REF_RE.test(ref)) {
      return `${meta.label}: credential reference must match env:NAME or connect:profile/binding. Never paste a raw API key.`;
    }
    if (meta.needsEndpoint) {
      const endpoint = cfg.endpoint_url.trim();
      if (cfg.enabled && !endpoint) {
        return 'Custom Webhook requires an https:// endpoint URL when enabled.';
      }
      if (endpoint) {
        let parsed: URL;
        try {
          parsed = new URL(endpoint);
        } catch {
          return 'Custom Webhook endpoint must be a valid https:// URL.';
        }
        if (parsed.protocol !== 'https:') return 'Custom Webhook endpoint must start with https://.';
        if (parsed.username || parsed.password) {
          return 'Remove credentials from the Custom Webhook URL and use a credential reference instead.';
        }
      }
    }
  }
  return null;
}

function toEnrichmentPayload(draft: EnrichmentPolicyDraft): EnrichmentPolicyUpsert {
  const providersConfig = {} as EnrichmentPolicyUpsert['providers_config'];
  for (const slug of draft.provider_order) {
    const cfg = draft.providers_config[slug];
    const meta = PROVIDER_META[slug];
    const ref = cfg.credential_ref.trim();
    const endpoint = cfg.endpoint_url.trim();
    providersConfig[slug] = {
      enabled: cfg.enabled,
      ...(meta.needsCredential ? { credential_ref: ref || null } : {}),
      ...(meta.needsEndpoint ? { endpoint_url: endpoint || null } : {}),
      ...(cfg.field_map && Object.keys(cfg.field_map).length > 0 ? { field_map: cfg.field_map } : {}),
    };
  }
  return {
    auto_enrich_on_create: draft.auto_enrich_on_create,
    auto_enrich_on_capture: draft.auto_enrich_on_capture,
    refresh_after_days: Math.max(1, Math.min(365, Math.round(draft.refresh_after_days))),
    provider_order: draft.provider_order,
    providers_config: providersConfig,
  };
}

function extractInitialSlices(initialData?: EnrichmentProvidersInitialData | JsonObject | null) {
  if (!initialData) return { policy: null, relationships: null, embeddings: null };
  const obj = asObject(initialData);
  const policyJson = obj.policy ? asObject(obj.policy) : obj.provider_order ? obj : null;
  const relJson = obj.relationships ? asObject(obj.relationships) : null;
  const embJson = obj.embedding_stats ? asObject(obj.embedding_stats) : null;
  return {
    policy: policyJson ? parseEnrichmentPolicy(policyJson) : null,
    relationships: relJson ? parseRelationshipStatus(relJson) : null,
    embeddings: embJson ? parseEmbeddingStats(embJson) : null,
  };
}

function tierTone(tier: string): string {
  if (tier === 'very_strong' || tier === 'strong') return 'crm-pill-ok';
  if (tier === 'warm') return 'crm-pill-agent';
  if (tier === 'cold') return 'crm-pill-warn';
  return '';
}

export function EnrichmentProvidersPanel({
  initialData = null,
  deferLoad = true,
}: EnrichmentProvidersPanelProps = {}) {
  const initialKey = initialData ? stableInitialJsonKey('enrichment/policy', initialData) : null;
  const initialSlices = extractInitialSlices(initialData);

  const [draft, setDraft] = useState<EnrichmentPolicyDraft>(() => initialSlices.policy ?? defaultPolicyDraft());
  const [relStatus, setRelStatus] = useState<RelationshipStatusSummary | null>(() => initialSlices.relationships);
  const [embStatus, setEmbStatus] = useState<EmbeddingStatusSummary | null>(() => initialSlices.embeddings);
  const [loaded, setLoaded] = useState<boolean>(() => initialSlices.policy !== null);
  const [loading, setLoading] = useState<boolean>(() => !initialSlices.policy && !deferLoad);
  const [loadError, setLoadError] = useState<string | null>(null);

  const { busy, error, notice, run } = useCrmAction();
  const latestLoad = useRef(0);
  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;
  const appliedInitialKey = useRef<string | null>(initialKey);

  const reload = useCallback(async () => {
    const id = ++latestLoad.current;
    setLoading(true);
    try {
      const [policyJson, relJson, embJson] = await Promise.all([
        crmRequest('enrichment/policy'),
        crmRequest('intelligence/relationships?limit=10').catch(() => null),
        crmRequest('search/embeddings/stats').catch(() => null),
      ]);
      if (id !== latestLoad.current) return;
      setDraft(parseEnrichmentPolicy(policyJson));
      if (relJson) setRelStatus(parseRelationshipStatus(relJson));
      if (embJson) setEmbStatus(parseEmbeddingStats(embJson));
      setLoaded(true);
      setLoadError(null);
    } catch (err) {
      if (id === latestLoad.current) setLoadError(errorMessage(err));
    } finally {
      if (id === latestLoad.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialDataRef.current) {
        appliedInitialKey.current = initialKey;
        const slices = extractInitialSlices(initialDataRef.current);
        if (slices.policy) setDraft(slices.policy);
        if (slices.relationships) setRelStatus(slices.relationships);
        if (slices.embeddings) setEmbStatus(slices.embeddings);
        setLoaded(slices.policy !== null);
        setLoading(false);
        setLoadError(null);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    void reload();
    return () => {
      latestLoad.current += 1;
    };
  }, [initialKey, deferLoad, reload]);

  const moveProvider = (index: number, delta: -1 | 1) => {
    setDraft((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.provider_order.length) return prev;
      const nextOrder = [...prev.provider_order];
      const current = nextOrder[index]!;
      nextOrder[index] = nextOrder[target]!;
      nextOrder[target] = current;
      return { ...prev, provider_order: nextOrder };
    });
  };

  const updateProvider = (slug: EnrichmentProviderSlug, patch: Partial<ProviderDraftConfig>) => {
    setDraft((prev) => ({
      ...prev,
      providers_config: {
        ...prev.providers_config,
        [slug]: {
          ...prev.providers_config[slug],
          ...patch,
        },
      },
    }));
  };

  const savePolicy = (e: FormEvent) => {
    e.preventDefault();
    void run('save', async () => {
      const problem = validateEnrichmentDraft(draft);
      if (problem) throw new Error(problem);
      const payload = toEnrichmentPayload(draft);
      const json = await crmRequest('enrichment/policy', 'PUT', payload as unknown as JsonObject);
      setDraft(parseEnrichmentPolicy(json));
      setLoaded(true);
      return 'Enrichment waterfall policy saved.';
    });
  };

  const recomputeRelationships = () =>
    void run('recompute', async () => {
      const json = await crmRequest('intelligence/relationships/recompute', 'POST', {});
      const parsed = parseRelationshipStatus(json);
      setRelStatus({
        ...parsed,
        last_computed_at: new Date().toISOString(),
      });
      const companies = parsed.companies_scored ?? 0;
      const people = parsed.people_scored ?? 0;
      return `Relationship intelligence recomputed (${companies} companies, ${people} people scored).`;
    });

  const reindexEmbeddings = () =>
    void run('reindex', async () => {
      const json = await crmRequest('search/embeddings/reindex', 'POST', { limit: 150 });
      const indexedChunks = Number(json.indexed_chunks ?? 0) || 0;
      const model = asText(json.model) || 'deterministic-hash-v2';
      const dimensions = Number(json.dimensions ?? 0) || 0;
      const usedApi = json.used_api === true;

      const statsJson = await crmRequest('search/embeddings/stats').catch(() => null);
      setEmbStatus((prev) => {
        const base = statsJson
          ? parseEmbeddingStats(statsJson)
          : prev ?? { total_chunks: indexedChunks, by_kind: {}, models: [model], last_indexed_at: new Date().toISOString() };
        return {
          ...base,
          last_indexed_at: base.last_indexed_at ?? new Date().toISOString(),
          last_reindex: { indexed_chunks: indexedChunks, model, dimensions, used_api: usedApi },
        };
      });
      return `Indexed ${indexedChunks} semantic chunks (${model}${dimensions ? `, ${dimensions}d` : ''}).`;
    });

  const enabledCount = draft.provider_order.filter((slug) => draft.providers_config[slug].enabled).length;

  return (
    <section className="crm-card" style={CARD} aria-label="Always-on enrichment waterfall and intelligence" aria-busy={loading}>
      <PanelHeading icon={<Layers size={16} aria-hidden="true" />} title="Always-On Enrichment Waterfall & Providers">
        <span className="crm-pill crm-num">{enabledCount} of {draft.provider_order.length} active</span>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={loading || busy !== null}
          onClick={() => void reload()}
        >
          <RefreshCw size={12} aria-hidden="true" /> {loading ? 'Loading...' : loaded ? 'Refresh' : 'Load Policy'}
        </button>
      </PanelHeading>

      <p className="crm-muted" style={{ margin: 0 }}>
        Order commercial and zero-key providers into a deterministic fallback waterfall. External credentials stay behind secretRef bindings.
      </p>

      <PanelStatus
        loading={loading}
        loadError={loadError}
        onReload={() => void reload()}
        error={error}
        notice={notice}
      />

      <form onSubmit={savePolicy} className="crm-form-panel">
        <div className="crm-form-grid" style={{ alignItems: 'stretch' }}>
          <div style={{ ...ROW, backgroundColor: 'var(--ds-card)' }}>
            <div style={SPREAD_ROW}>
              <div style={{ minWidth: 0 }}>
                <strong style={{ fontSize: '0.8125rem' }}>Auto-enrich on create</strong>
                <div className="crm-dim">Run waterfall when new companies or contacts are created.</div>
              </div>
              <TabButtons
                label="Auto-enrich on create"
                options={[
                  { id: 'on', label: 'On' },
                  { id: 'off', label: 'Off' },
                ]}
                value={draft.auto_enrich_on_create ? 'on' : 'off'}
                disabled={busy !== null}
                onChange={(v) => setDraft((prev) => ({ ...prev, auto_enrich_on_create: v === 'on' }))}
              />
            </div>
          </div>

          <div style={{ ...ROW, backgroundColor: 'var(--ds-card)' }}>
            <div style={SPREAD_ROW}>
              <div style={{ minWidth: 0 }}>
                <strong style={{ fontSize: '0.8125rem' }}>Auto-enrich on capture</strong>
                <div className="crm-dim">Enrich records captured from inbound mail, calendar, and Clipper.</div>
              </div>
              <TabButtons
                label="Auto-enrich on capture"
                options={[
                  { id: 'on', label: 'On' },
                  { id: 'off', label: 'Off' },
                ]}
                value={draft.auto_enrich_on_capture ? 'on' : 'off'}
                disabled={busy !== null}
                onChange={(v) => setDraft((prev) => ({ ...prev, auto_enrich_on_capture: v === 'on' }))}
              />
            </div>
          </div>

          <div style={{ ...ROW, backgroundColor: 'var(--ds-card)' }}>
            <Field label="Refresh stale records after (days)" htmlFor="enrich-refresh-days">
              <input
                id="enrich-refresh-days"
                className="crm-input crm-num"
                type="number"
                min={1}
                max={365}
                step={1}
                value={Number.isNaN(draft.refresh_after_days) ? '' : draft.refresh_after_days}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    refresh_after_days: e.target.value === '' ? Number.NaN : Number(e.target.value),
                  }))
                }
              />
            </Field>
          </div>
        </div>

        <ol style={LIST} aria-label="Ordered enrichment provider waterfall">
          {draft.provider_order.map((slug, index) => {
            const meta = PROVIDER_META[slug];
            const cfg = draft.providers_config[slug];
            return (
              <li key={slug} style={{ ...ROW, backgroundColor: 'var(--ds-card)' }}>
                <div style={SPREAD_ROW}>
                  <div style={{ ...WRAP_ROW, flex: '1 1 12rem' }}>
                    <span className="crm-pill crm-num">#{index + 1}</span>
                    <strong style={{ fontSize: '0.875rem', minWidth: 0 }}>{meta.label}</strong>
                    <span className="crm-pill crm-mono">{slug}</span>
                    {cfg.enabled && meta.needsCredential && !meta.needsEndpoint && !cfg.credential_ref.trim() && (
                      <span className="crm-pill crm-pill-warn">Needs $secretRef</span>
                    )}
                  </div>
                  <div style={WRAP_ROW}>
                    <label className="crm-checkbox-label">
                      <input
                        type="checkbox"
                        checked={cfg.enabled}
                        disabled={busy !== null}
                        aria-label={`Enable ${meta.label}`}
                        onChange={(e) => updateProvider(slug, { enabled: e.target.checked })}
                      />
                      <span className={`crm-pill ${cfg.enabled ? 'crm-pill-ok' : ''}`}>
                        {cfg.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      aria-label={`Move ${meta.label} up`}
                      disabled={index === 0 || busy !== null}
                      onClick={() => moveProvider(index, -1)}
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      aria-label={`Move ${meta.label} down`}
                      disabled={index === draft.provider_order.length - 1 || busy !== null}
                      onClick={() => moveProvider(index, 1)}
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="crm-dim">{meta.hint}</div>

                {(meta.needsCredential || meta.needsEndpoint) && (
                  <div className="crm-form-grid">
                    {meta.needsCredential && (
                      <Field label="Credential Ref ($secretRef)" htmlFor={`enrich-cred-${slug}`}>
                        <input
                          id={`enrich-cred-${slug}`}
                          className="crm-input crm-mono"
                          autoComplete="off"
                          placeholder={meta.credentialPlaceholder}
                          value={cfg.credential_ref}
                          onChange={(e) => updateProvider(slug, { credential_ref: e.target.value })}
                        />
                      </Field>
                    )}
                    {meta.needsEndpoint && (
                      <Field label="Custom Webhook URL" htmlFor={`enrich-endpoint-${slug}`}>
                        <input
                          id={`enrich-endpoint-${slug}`}
                          className="crm-input crm-mono"
                          type="url"
                          placeholder="https://enrich.example.com/v1/lookup"
                          value={cfg.endpoint_url}
                          onChange={(e) => updateProvider(slug, { endpoint_url: e.target.value })}
                        />
                      </Field>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>

        <div className="crm-form-footer">
          {draft.updated_at ? (
            <span className="crm-dim">Policy updated {formatRelativeTime(draft.updated_at)}</span>
          ) : (
            <span className="crm-dim">Waterfall evaluates enabled providers top to bottom until fields resolve.</span>
          )}
          <button type="submit" className="crm-btn crm-btn-primary" disabled={busy !== null}>
            {busy === 'save' ? 'Saving...' : 'Save Enrichment Policy'}
          </button>
        </div>
      </form>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 19rem), 1fr))',
          gap: '0.75rem',
          minWidth: 0,
        }}
      >
        <div style={ROW} aria-label="Relationship intelligence status">
          <div style={SPREAD_ROW}>
            <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <HeartHandshake size={15} aria-hidden="true" /> Relationship Intelligence
            </strong>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={busy !== null}
              onClick={recomputeRelationships}
            >
              <Sparkles size={12} aria-hidden="true" /> {busy === 'recompute' ? 'Recomputing...' : 'Recompute'}
            </button>
          </div>
          <p className="crm-dim" style={{ margin: 0 }}>
            Scores company and contact warmth, response latency, and strongest internal warm-intro paths from recent interactions.
          </p>
          {relStatus ? (
            <>
              <div style={WRAP_ROW}>
                {relStatus.companies_scored !== null && (
                  <span className="crm-pill crm-pill-ok crm-num">{relStatus.companies_scored} companies scored</span>
                )}
                {relStatus.people_scored !== null && (
                  <span className="crm-pill crm-pill-agent crm-num">{relStatus.people_scored} people scored</span>
                )}
                <span className="crm-pill crm-num">{relStatus.tracked_count} recent scores</span>
                {relStatus.last_computed_at && (
                  <span className="crm-dim">Updated {formatRelativeTime(relStatus.last_computed_at)}</span>
                )}
              </div>
              {relStatus.top_tiers.length > 0 && (
                <div style={WRAP_ROW}>
                  {relStatus.top_tiers.map((item, idx) => (
                    <span key={`${item.object_slug}-${idx}`} className={`crm-pill ${tierTone(item.tier)}`} style={WRAP_PILL}>
                      {formatHumanLabel(item.object_slug)} · {formatHumanLabel(item.tier)} ({item.score})
                    </span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="crm-dim">Click Load Policy or Recompute to refresh org relationship scores.</div>
          )}
        </div>

        <div style={ROW} aria-label="Semantic embedding reindex status">
          <div style={SPREAD_ROW}>
            <strong style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Database size={15} aria-hidden="true" /> Semantic Embeddings
            </strong>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={busy !== null}
              onClick={reindexEmbeddings}
            >
              <RefreshCw size={12} aria-hidden="true" /> {busy === 'reindex' ? 'Reindexing...' : 'Reindex Corpus'}
            </button>
          </div>
          <p className="crm-dim" style={{ margin: 0 }}>
            Indexes companies, people, deals, emails, notes, and transcripts for Ask &amp; Act semantic recall.
          </p>
          {embStatus ? (
            <>
              <div style={WRAP_ROW}>
                <span className="crm-pill crm-pill-ok crm-num">{embStatus.total_chunks} chunks indexed</span>
                {embStatus.models.map((m) => (
                  <span key={m} className="crm-pill crm-mono" style={WRAP_PILL}>
                    {m}
                  </span>
                ))}
                {embStatus.last_reindex && (
                  <span className="crm-pill crm-pill-agent crm-num">
                    Last run: +{embStatus.last_reindex.indexed_chunks}
                    {embStatus.last_reindex.dimensions ? ` (${embStatus.last_reindex.dimensions}d)` : ''}
                    {embStatus.last_reindex.used_api ? ' · API' : ' · Local'}
                  </span>
                )}
              </div>
              {Object.keys(embStatus.by_kind).length > 0 && (
                <div style={WRAP_ROW}>
                  {Object.entries(embStatus.by_kind).map(([kind, count]) => (
                    <span key={kind} className="crm-pill crm-num">
                      {formatHumanLabel(kind)}: {count}
                    </span>
                  ))}
                </div>
              )}
              {embStatus.last_indexed_at && (
                <div className="crm-dim">Last indexed {formatRelativeTime(embStatus.last_indexed_at)}</div>
              )}
            </>
          ) : (
            <div className="crm-dim">Click Load Policy or Reindex Corpus to inspect or rebuild vector chunks.</div>
          )}
        </div>
      </div>
    </section>
  );
}
