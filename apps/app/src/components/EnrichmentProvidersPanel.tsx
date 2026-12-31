'use client';

import { CrmSelect } from './CrmSelect';
import { Notice } from './Notice';
import { Button, Disclosure, Card, CardHeader, CardTitle, CardDescription, Switch, Popover, PopoverTrigger, PopoverContent } from '@archwayai/ui/ui';
import { useSettingsReview } from './SettingsReview';
import {ListRefresh} from './Settings';
import {PageActions} from '@archwayai/ui/frame';
import {useDraftNavigation} from '@/lib/draft-navigation';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { GripVertical, HeartHandshake, Layers, RefreshCw } from 'lucide-react';
import type { EnrichmentPolicyUpsert, EnrichmentProviderSlug } from '@archwayai/crm-contracts';
import { asObject, asText, crmRequest, errorMessage, type JsonObject } from '@/components/RevenueAgentDrawer';
import {
  Field,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  WRAP_PILL,
  WRAP_ROW,
  asRows,
  useCrmAction,
} from '@/components/KnowledgeSkillsPanel';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

const intervalLabel = (days: number) => days === 1 ? '1 day' : days + ' days';
const intervals = Array.from({length:365}, (_, i) => ({value:String(i + 1), label:intervalLabel(i + 1)}));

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
    label: 'Apollo',
    hint: 'B2B organization & contact firmographics via API key reference.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:CRM_ENRICH_APOLLO_API_KEY or connect:apollo/api',
  },
  pdl: {
    label: 'People Data Labs',
    hint: 'Person role history, social profiles, and company headcount bands.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:CRM_ENRICH_PDL_API_KEY',
  },
  clearbit: {
    label: 'Clearbit',
    hint: 'Domain resolution, funding stage, HQ region, and brand logos.',
    needsCredential: true,
    needsEndpoint: false,
    credentialPlaceholder: 'env:CRM_ENRICH_CLEARBIT_API_KEY',
  },
  webhook: {
    label: 'Your own service',
    hint: 'Customer HTTPS enrichment service with optional bearer credential reference.',
    needsCredential: true,
    needsEndpoint: true,
    credentialPlaceholder: 'env:CRM_ENRICH_CUSTOM_TOKEN (optional)',
  },
  live_domain: {
    label: 'Company website',
    hint: 'Zero-key public website metadata, schema.org tags, and DNS signals.',
    needsCredential: false,
    needsEndpoint: false,
    credentialPlaceholder: '',
  },
  deterministic: {
    label: 'Domain and name matching',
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
  total_chunks: number | null;
  by_kind: Record<string, number>;
  models: string[];
  last_indexed_at: string | null;
  last_reindex?: {
    indexed_chunks: number | null;
    model: string;
    dimensions: number;
    used_api: boolean | null;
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
    if (v != null && v !== '' && Number.isFinite(n) && n >= 0) byKind[k] = n;
  }
  const models = Array.isArray(stats.models) ? stats.models.map((m) => String(m)).filter(Boolean) : [];
  return {
    total_chunks: typeof stats.total_chunks === 'number' && Number.isFinite(stats.total_chunks) ? stats.total_chunks : null,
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
      return `${meta.label}: credential reference must match env:CRM_ENRICH_* or connect:profile/binding. Never paste a raw API key.`;
    }
    if (ref.startsWith('env:') && !ref.startsWith('env:CRM_ENRICH_')) {
      return `${meta.label}: environment variable references must start with env:CRM_ENRICH_ (for example env:CRM_ENRICH_APOLLO_API_KEY).`;
    }
    if (meta.needsEndpoint) {
      const endpoint = cfg.endpoint_url.trim();
      if (cfg.enabled && !endpoint) {
        return 'Your own service requires an https:// endpoint URL when enabled.';
      }
      if (endpoint) {
        let parsed: URL;
        try {
          parsed = new URL(endpoint);
        } catch {
          return 'Your own service endpoint must be a valid https:// URL.';
        }
        if (parsed.protocol !== 'https:') return 'Your own service endpoint must start with https://.';
        if (parsed.username || parsed.password) {
          return 'Remove credentials from your service URL and use a credential reference instead.';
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

  const { review, dialog } = useSettingsReview();
  const [draft, setDraft] = useState<EnrichmentPolicyDraft>(() => initialSlices.policy ?? defaultPolicyDraft());
  const [saved,setSaved]=useState(draft);
  const dirty=JSON.stringify(saved)!==JSON.stringify(draft);
  useDraftNavigation(dirty);
  const accept=(value:typeof draft)=>{setSaved(value);setDraft(value);};
  const [relStatus, setRelStatus] = useState<RelationshipStatusSummary | null>(() => initialSlices.relationships);
  const [recordLimit, setRecordLimit] = useState('150');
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
      accept(parseEnrichmentPolicy(policyJson));
      if (relJson) setRelStatus(parseRelationshipStatus(relJson));
      setEmbStatus(embJson ? parseEmbeddingStats(embJson) : null);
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
        if (slices.policy) accept(slices.policy);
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

  const [editing, setEditing] = useState<EnrichmentProviderSlug | null>(null);
  const [showMatching, setShowMatching] = useState(false);
  const dragging = useRef<EnrichmentProviderSlug | null>(null);
  const showAll = showMatching || draft.providers_config.deterministic.enabled;
  const order = draft.provider_order.filter(slug => showAll || slug !== 'deterministic');
  const moveProvider = (slug: EnrichmentProviderSlug, target: number) => {
    if (busy !== null || !order[target]) return;
    const moved = order.filter(item => item !== slug);
    moved.splice(target, 0, slug);
    let index = 0;
    setDraft({...draft, provider_order:draft.provider_order.map(item =>
      !showAll && item === 'deterministic' ? item : moved[index++]!)});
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

  const savePolicy = async (e: FormEvent) => {
    e.preventDefault();
    if(!loaded || !dirty || loading || busy!==null) return;
    const sources = draft.provider_order.filter(slug => draft.providers_config[slug].enabled).map(slug=>PROVIDER_META[slug].label);
    const when = draft.auto_enrich_on_create
      ? 'When a record is made' + (draft.auto_enrich_on_capture ? ' or mail brings a new contact' : '')
      : 'When mail brings a new contact';
    if ((draft.auto_enrich_on_create || draft.auto_enrich_on_capture) && !await review('Turn on lookups')([
      'Look up company details automatically?',
      when + ', CRM asks enabled sources for missing company details. Review the sources before turning this on.',
      sources.length > 1 && 'CRM tries these sources in order: ' + sources.join(', ') + '.',
      'Source tried first · '+(sources[0] || 'None'),
      draft.auto_enrich_on_create && 'Trigger · New record',
      draft.auto_enrich_on_capture && 'Trigger · Mail brings a new contact',
      'Check again after · '+intervalLabel(draft.refresh_after_days),
    ].filter(Boolean).join('\n'))) return;
    void run('save', async () => {
      const problem = validateEnrichmentDraft(draft);
      if (problem) throw new Error(problem);
      const payload = toEnrichmentPayload(draft);
      const json = await crmRequest('enrichment/policy', 'PUT', payload as unknown as JsonObject);
      accept(parseEnrichmentPolicy(json));
      setLoaded(true);
      return 'Saved company lookup settings.';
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

  const reindexEmbeddings = (event: FormEvent) => {
    event.preventDefault();
    const limit = Number(recordLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return;
    void run('reindex', async () => {
      const json = await crmRequest('search/embeddings/reindex', 'POST', { limit });
      const indexed = typeof json.indexed_chunks === 'number' ? json.indexed_chunks : null;
      const model = asText(json.model);
      const stats = await crmRequest('search/embeddings/stats').catch(() => null);
      setEmbStatus({
        ...parseEmbeddingStats(stats ?? {}),
        last_reindex: {
          indexed_chunks: indexed, model, dimensions: Number(json.dimensions) || 0,
          used_api: typeof json.used_api === 'boolean' ? json.used_api : null,
        },
      });
      return 'Search index refreshed. Chunks indexed · ' + (indexed ?? 'Not known');
    });
  };

  const enabledCount = draft.provider_order.filter((slug) => draft.providers_config[slug].enabled).length;

  return (
    <section className="crm-lookups" aria-label="Company details" aria-busy={loading}>
      {dialog}
      <PageActions title="Mail and services">
        <button type="submit" form="service-settings" className="crm-btn crm-btn-primary" disabled={!loaded || !dirty || loading || busy!==null}>Save</button>
      </PageActions>
      <PanelStatus
        loading={loading}
        loadError={loadError}
        onReload={() => void reload()}
        error={error}
        notice={notice}
      />

      <form id="service-settings" onSubmit={savePolicy}>
        <Card>
          <CardHeader><CardTitle>Fill in missing details</CardTitle></CardHeader>
          <label className="crm-lookup-row">When a record is made
            <Switch checked={draft.auto_enrich_on_create} disabled={!!busy} onCheckedChange={value=>setDraft(prev=>({...prev,auto_enrich_on_create:value}))}/>
          </label>
          <label className="crm-lookup-row">When mail brings a new contact
            <Switch checked={draft.auto_enrich_on_capture} disabled={!!busy} onCheckedChange={value=>setDraft(prev=>({...prev,auto_enrich_on_capture:value}))}/>
          </label>
          <div className="crm-lookup-row">
            <label htmlFor="enrich-refresh-days">Check again after</label>
            <CrmSelect id="enrich-refresh-days" ariaLabel="Check again after" searchable options={intervals}
              style={{width:'7rem',fontSize:13,fontWeight:500}} value={String(draft.refresh_after_days)} disabled={!!busy}
              onChange={value=>setDraft(prev=>({...prev,refresh_after_days:Number(value)}))}/>
          </div>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Sources, tried from the top</CardTitle>
            <CardDescription>The next one is used when one finds nothing</CardDescription>
          </CardHeader>
          <ol aria-label="Sources in lookup order">
          {order.map((slug, index) => {
            const meta = PROVIDER_META[slug];
            const cfg = draft.providers_config[slug];
            const configured = meta.needsEndpoint ? cfg.endpoint_url.trim() : cfg.credential_ref.trim();
            return (
              <li key={slug} className="crm-provider-row"
                onDragOver={event=>{if (dragging.current) event.preventDefault()}}
                onDrop={event=>{
                  if (!dragging.current) return;
                  event.preventDefault();
                  moveProvider(dragging.current,index);
                  dragging.current = null;
                }}>
                <div className="crm-lookup-row">
                  <Popover>
                    <PopoverTrigger asChild>
                      <button type="button" className="crm-source-handle" aria-label={'Move '+meta.label} disabled={!!busy}
                        draggable onDragStart={event=>{
                          dragging.current = slug;
                          event.dataTransfer.setData('text/plain', slug);
                        }}
                        onDragEnd={()=>{dragging.current = null}}
                        onKeyDown={event=>{
                          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                          event.preventDefault();
                          moveProvider(slug,index + (event.key === 'ArrowUp' ? -1 : 1));
                        }}><GripVertical size={16} aria-hidden/></button>
                    </PopoverTrigger>
                    <PopoverContent align="start">
                      <button type="button" className="crm-btn" disabled={!index || !!busy} onClick={()=>moveProvider(slug,index-1)}>Move up</button>
                      <button type="button" className="crm-btn" disabled={index===order.length-1 || !!busy} onClick={()=>moveProvider(slug,index+1)}>Move down</button>
                    </PopoverContent>
                  </Popover>
                  <span style={{flex:1}}>{meta.label}
                    <small>{configured ? (meta.needsEndpoint ? 'Address added' : 'Key reference added')
                      : meta.needsEndpoint ? 'Needs an address' : meta.needsCredential ? 'Needs your key' : 'Free, no key'}</small>
                  </span>
                  {(meta.needsEndpoint || meta.needsCredential) && <button type="button" className="crm-btn crm-btn-sm"
                    aria-expanded={editing===slug} onClick={()=>setEditing(editing===slug ? null : slug)}>
                    {editing===slug ? 'Close' : configured || cfg.credential_ref ? 'Edit' : 'Add'}
                  </button>}
                  <Switch checked={cfg.enabled} disabled={busy !== null} aria-label={'Enable '+meta.label}
                    onCheckedChange={enabled => updateProvider(slug, {enabled})}/>
                </div>
                {editing === slug && <div className="crm-source-fields">
                  <div className="crm-dim">{meta.hint}</div>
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
                      <Field label="Your own service URL" htmlFor={`enrich-endpoint-${slug}`}>
                        <input
                          id={`enrich-endpoint-${slug}`}
                          className="crm-input crm-mono"
                          type="password" autoComplete="new-password"
                          placeholder="https://enrich.example.com/v1/lookup"
                          value={cfg.endpoint_url}
                          onChange={(e) => updateProvider(slug, { endpoint_url: e.target.value })}
                        />
                      </Field>
                    )}
                  </div>
                </div>}
              </li>
            );
          })}
          </ol>
        </Card>
      </form>

      <Card>
        <CardHeader><CardTitle>Search index</CardTitle></CardHeader>
        <form onSubmit={reindexEmbeddings} aria-label="Search index" style={{padding:'12px 16px',gap:10}}>
          <div>
            <div style={{fontWeight:500}}>Company and deal search</div>
            {embStatus?.last_indexed_at && <p className="crm-help">Updated {formatRelativeTime(embStatus.last_indexed_at)}</p>}
          </div>
          {!loading && !embStatus?.last_indexed_at && <Notice warning title="Last check unavailable." />}
          <Field label="Records to refresh" htmlFor="search-record-limit">
            <input className="crm-input" type="number" id="search-record-limit" required min={1} max={500}
              step={1} value={recordLimit} onChange={event => setRecordLimit(event.target.value)} />
          </Field>
          <p className="crm-help">Administrators can refresh 1–500 per source. Includes companies, people, deals, activities (emails, notes and transcripts), account memories, buyer room comments and workspace files.</p>
          <Button type="submit" variant="ink" disabled={loading || busy !== null}>
            {busy === 'reindex' ? 'Refreshing…' : 'Refresh search index'}
          </Button>
          <Disclosure summary="For developers">
            <p>Chunks indexed · {embStatus?.total_chunks ?? 'Not known'}</p>
            {embStatus?.models.map(model => <code key={model}>{model}</code>)}
            {Object.entries(embStatus?.by_kind ?? {}).map(([kind, count]) =>
              <p key={kind}>{formatHumanLabel(kind)} · {count}</p>)}
            {embStatus?.last_reindex && <p>Last run · {embStatus.last_reindex.indexed_chunks ?? 'Not known'}
              {' · '}{embStatus.last_reindex.model || 'Not known'}
              {embStatus.last_reindex.dimensions ? ' · ' + embStatus.last_reindex.dimensions + 'd' : ''}
              {embStatus.last_reindex.used_api == null ? '' : embStatus.last_reindex.used_api ? ' · API' : ' · Local'}
            </p>}
          </Disclosure>
        </form>
      </Card>
      <details><summary>More</summary>
      <ListRefresh disabled={dirty || loading || busy!==null} refresh={reload}/>
      {dirty && <button type="button" className="crm-btn" disabled={busy!==null} onClick={()=>setDraft(saved)}>Discard</button>}
      {!draft.providers_config.deterministic.enabled && <button type="button" className="crm-btn"
        onClick={()=>setShowMatching(!showMatching)}>{showMatching ? 'Hide' : 'Show'} domain and name matching</button>}
      {draft.updated_at && <p>Policy updated {formatRelativeTime(draft.updated_at)}</p>}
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
              {busy === 'recompute' ? 'Recomputing...' : 'Recompute'}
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
                <span className="crm-num">{relStatus.tracked_count} recent scores</span>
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

      </div>
      </details>
    </section>
  );
}
