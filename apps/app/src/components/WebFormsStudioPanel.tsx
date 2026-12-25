'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  CalendarClock,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Globe,
  Layers,
  Link2,
  Palette,
  Plus,
  Radar,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import {
  buildBookingIframeSnippet,
  buildHeadlessHtmlSnippet,
  buildIframeEmbedSnippet,
  buildReactEmbedSnippet,
  buildTrackerIdentifySnippet,
  buildTrackerSaasEventsSnippet,
  buildTrackerScriptSnippet,
  FALLBACK_STARTER_PACKS,
  findWebFormPreset,
  normalizeFormSlug,
  parseAllowedOrigins,
  parseCsvList,
  WEB_FORM_PRESETS,
  type StarterPackCatalogItem,
  type WebFormPresetId,
} from '@/lib/web-forms';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { GtmGitOpsPanel } from './GtmGitOpsPanel';

interface PortalTokenRow {
  id: string;
  kind: 'quote_room' | 'lead_form' | 'booking_link';
  slug: string | null;
  target_object_slug?: string | null;
  config_json?: Record<string, unknown> | null;
  access_count?: number;
  last_accessed_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
  created_by?: string | null;
  created_at?: string | null;
}

interface PipelineOptionRow {
  slug: string;
  name: string;
  is_default?: boolean;
}

interface MintedFormResult {
  slug: string;
  title: string;
  submitLabel: string;
  portalUrl: string;
  embedIframeUrl: string;
  submitUrl: string;
  trackerScriptUrl: string;
  trackerEventsUrl: string;
  previewOnly?: boolean;
}

interface MintedTrackerResult {
  slug: string;
  siteName: string;
  scriptUrl: string;
  eventsUrl: string;
  previewOnly?: boolean;
}

interface MintedBookingResult {
  slug: string;
  title: string;
  portalUrl: string;
  embedIframeUrl: string;
  previewOnly?: boolean;
}

const EXPIRY_OPTIONS: readonly CrmSelectOption[] = [
  { value: '720', label: '30 days' },
  { value: '2160', label: '90 days' },
  { value: '4320', label: '180 days' },
  { value: '8760', label: '1 year (recommended for websites)' },
];

const BOOKING_DURATION_OPTIONS: readonly CrmSelectOption[] = [
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '45', label: '45 minutes' },
  { value: '60', label: '60 minutes' },
];

const KIND_FILTER_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'lead_form', label: 'Website Forms' },
  { value: 'site_tracker', label: 'Intent Trackers' },
  { value: 'booking_link', label: 'Booking Schedulers' },
  { value: 'all', label: 'All Portal Links' },
  { value: 'quote_room', label: 'Quote Rooms' },
];

type EmbedTab = 'hosted' | 'iframe' | 'html' | 'react' | 'tracker';
type BookingEmbedTab = 'iframe' | 'direct';
type TrackerEmbedTab = 'script' | 'identify' | 'events';

export function WebFormsStudioPanel() {
  const defaultPreset = WEB_FORM_PRESETS[0]!;
  const [presetId, setPresetId] = useState<WebFormPresetId>(defaultPreset.id);
  const [slug, setSlug] = useState(defaultPreset.slug);
  const [eyebrow, setEyebrow] = useState(defaultPreset.eyebrow);
  const [title, setTitle] = useState(defaultPreset.title);
  const [description, setDescription] = useState(defaultPreset.description);
  const [submitLabel, setSubmitLabel] = useState(defaultPreset.submitLabel);
  const [successMessage, setSuccessMessage] = useState(defaultPreset.successMessage);
  const [budgetLabel, setBudgetLabel] = useState(defaultPreset.budgetLabel);
  const [notesLabel, setNotesLabel] = useState(defaultPreset.notesLabel);
  const [notesPlaceholder, setNotesPlaceholder] = useState(defaultPreset.notesPlaceholder);
  const [dealTitlePrefix, setDealTitlePrefix] = useState(defaultPreset.dealTitlePrefix);
  const [showBudget, setShowBudget] = useState(defaultPreset.showBudget);
  const [showJobTitle, setShowJobTitle] = useState(defaultPreset.showJobTitle);
  const [showSelfReported, setShowSelfReported] = useState(true);
  const [createDeal, setCreateDeal] = useState(true);
  const [sendAutoReply, setSendAutoReply] = useState(true);
  const [autoQualify, setAutoQualify] = useState(true);
  const [pipelineSlug, setPipelineSlug] = useState('');
  const [roundRobinPool, setRoundRobinPool] = useState('');
  const [allowedOrigins, setAllowedOrigins] = useState('');
  const [redirectUrl, setRedirectUrl] = useState('');
  const [bookingHandoffUrl, setBookingHandoffUrl] = useState('');
  const [expiresInHours, setExpiresInHours] = useState('8760');

  // Booking Scheduler Builder state
  const [bookSlug, setBookSlug] = useState('saas_discovery_call');
  const [bookEyebrow, setBookEyebrow] = useState('30-Minute Live Walkthrough');
  const [bookTitle, setBookTitle] = useState('Book Your Product Demo');
  const [bookDuration, setBookDuration] = useState('30');
  const [bookHostOwner, setBookHostOwner] = useState('');
  const [bookSubmitLabel, setBookSubmitLabel] = useState('Confirm 30-Minute Call');
  const [mintingBooking, setMintingBooking] = useState(false);
  const [mintedBooking, setMintedBooking] = useState<MintedBookingResult | null>(null);
  const [bookingEmbedTab, setBookingEmbedTab] = useState<BookingEmbedTab>('iframe');

  // Interactive Pricing Estimator -> Instant 1:1 Proposal Room state
  const [estSlug, setEstSlug] = useState('saas_pricing_estimator');
  const [estPreset, setEstPreset] = useState<'saas_pricing' | 'agency_retainer'>('saas_pricing');
  const [estTitle, setEstTitle] = useState('Build Your Custom Estimate & Proposal Room');
  const [estAnnualDiscount, setEstAnnualDiscount] = useState('15');
  const [mintingEst, setMintingEst] = useState(false);
  const [mintedEst, setMintedEst] = useState<{ slug: string; url: string; embedUrl: string; previewOnly?: boolean } | null>(null);

  // Website & Product Intent Tracker state
  const [trackerSlug, setTrackerSlug] = useState('marketing_site');
  const [trackerSiteName, setTrackerSiteName] = useState('Marketing Site & SaaS App');
  const [trackerOrigins, setTrackerOrigins] = useState('');
  const [trackerIntentPaths, setTrackerIntentPaths] = useState('/pricing, /enterprise, /security, /demo');
  const [mintingTracker, setMintingTracker] = useState(false);
  const [pingingTracker, setPingingTracker] = useState(false);
  const [mintedTracker, setMintedTracker] = useState<MintedTrackerResult | null>(null);
  const [trackerEmbedTab, setTrackerEmbedTab] = useState<TrackerEmbedTab>('script');

  // White-Label Portal Branding state
  const [brandName, setBrandName] = useState('Archway CRM');
  const [brandLogoUrl, setBrandLogoUrl] = useState('');
  const [brandAccent, setBrandAccent] = useState('#0f766e');
  const [brandSupportEmail, setBrandSupportEmail] = useState('');
  const [brandFooter, setBrandFooter] = useState('');
  const [savingBranding, setSavingBranding] = useState(false);
  const [previewMode, setPreviewMode] = useState<'hosted' | 'embed'>('hosted');

  // 2026-2027 GTM ICP Scoring, Viewed/Skipped & Speed-to-Lead Policy state
  const [tier1MinScore, setTier1MinScore] = useState('78');
  const [tier2MinScore, setTier2MinScore] = useState('58');
  const [workEmailBonus, setWorkEmailBonus] = useState('14');
  const [seniorTitleBonus, setSeniorTitleBonus] = useState('16');
  const [enterpriseBudgetUsd, setEnterpriseBudgetUsd] = useState('50000');
  const [targetIndustriesText, setTargetIndustriesText] = useState('saas, software, ecommerce, agency, fintech');
  const [keyBuyerPathsText, setKeyBuyerPathsText] = useState('/pricing, /security, /demo, /docs, /case-studies');
  const [speedToLeadWebhooks, setSpeedToLeadWebhooks] = useState(true);
  const [savingGtmRules, setSavingGtmRules] = useState(false);

  // Workspace Starter Packs state
  const [starterPacks, setStarterPacks] = useState<StarterPackCatalogItem[]>([...FALLBACK_STARTER_PACKS]);
  const [installingPackId, setInstallingPackId] = useState<string | null>(null);

  const [pipelines, setPipelines] = useState<PipelineOptionRow[]>([]);
  const [portals, setPortals] = useState<PortalTokenRow[]>([]);
  const [kindFilter, setKindFilter] = useState<'lead_form' | 'site_tracker' | 'all' | 'booking_link' | 'quote_room'>('lead_form');
  const [portalsBaseUrl, setPortalsBaseUrl] = useState('https://portals.crm.archwayai.com');
  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.crm.archwayai.com');
  const [loading, setLoading] = useState(true);
  const [minting, setMinting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [minted, setMinted] = useState<MintedFormResult | null>(null);
  const [embedTab, setEmbedTab] = useState<EmbedTab>('iframe');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [tokRes, pipRes, packRes, brandRes, gtmRes] = await Promise.all([
        fetch('/api/crm/portals/tokens').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/pipelines').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/workspace/starter-packs').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/workspace/portal-branding').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/workspace/gtm-scoring').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (gtmRes?.ok && gtmRes.policy) {
        const g = gtmRes.policy as Record<string, unknown>;
        if (typeof g.tier1_min_score === 'number') setTier1MinScore(String(g.tier1_min_score));
        if (typeof g.tier2_min_score === 'number') setTier2MinScore(String(g.tier2_min_score));
        if (typeof g.work_email_bonus === 'number') setWorkEmailBonus(String(g.work_email_bonus));
        if (typeof g.senior_title_bonus === 'number') setSeniorTitleBonus(String(g.senior_title_bonus));
        if (typeof g.enterprise_budget_cents === 'number') {
          setEnterpriseBudgetUsd(String(Math.round(g.enterprise_budget_cents / 100)));
        }
        if (Array.isArray(g.target_industries)) {
          setTargetIndustriesText((g.target_industries as string[]).join(', '));
        }
        if (Array.isArray(g.key_buyer_paths)) {
          setKeyBuyerPathsText((g.key_buyer_paths as string[]).join(', '));
        }
        if (typeof g.speed_to_lead_webhooks === 'boolean') {
          setSpeedToLeadWebhooks(g.speed_to_lead_webhooks);
        }
      }
      if (brandRes?.ok && brandRes.branding) {
        const b = brandRes.branding as Record<string, unknown>;
        if (typeof b.brand_name === 'string' && b.brand_name) setBrandName(b.brand_name);
        if (typeof b.logo_url === 'string') setBrandLogoUrl(b.logo_url);
        if (typeof b.accent_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.accent_color)) setBrandAccent(b.accent_color);
        if (typeof b.support_email === 'string') setBrandSupportEmail(b.support_email);
        if (typeof b.footer_text === 'string') setBrandFooter(b.footer_text);
      }
      if (tokRes?.ok) {
        if (Array.isArray(tokRes.portals)) setPortals(tokRes.portals as PortalTokenRow[]);
        if (typeof tokRes.portals_base_url === 'string' && tokRes.portals_base_url) {
          setPortalsBaseUrl(tokRes.portals_base_url.replace(/\/+$/, ''));
        }
        if (typeof tokRes.api_base_url === 'string' && tokRes.api_base_url) {
          setApiBaseUrl(tokRes.api_base_url.replace(/\/+$/, ''));
        }
      }
      if (pipRes?.ok && Array.isArray(pipRes.pipelines)) {
        setPipelines(pipRes.pipelines as PipelineOptionRow[]);
      }
      if (packRes?.ok && Array.isArray(packRes.packs) && packRes.packs.length > 0) {
        setStarterPacks(packRes.packs as StarterPackCatalogItem[]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const applyPreset = (id: WebFormPresetId) => {
    const p = findWebFormPreset(id);
    setPresetId(p.id);
    setSlug(p.slug);
    setEyebrow(p.eyebrow);
    setTitle(p.title);
    setDescription(p.description);
    setSubmitLabel(p.submitLabel);
    setSuccessMessage(p.successMessage);
    setBudgetLabel(p.budgetLabel);
    setNotesLabel(p.notesLabel);
    setNotesPlaceholder(p.notesPlaceholder);
    setDealTitlePrefix(p.dealTitlePrefix);
    setShowBudget(p.showBudget);
    setShowJobTitle(p.showJobTitle);
    setNotice(null);
    setErrorMsg(null);
  };

  const handleInstallStarterPack = async (pack: StarterPackCatalogItem) => {
    setInstallingPackId(pack.id);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/workspace/starter-packs/${encodeURIComponent(pack.id)}/apply`, {
        method: 'POST',
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        pipeline_slug?: string;
        pipeline_created?: boolean;
        knowledge_files_written?: string[];
        lead_form?: {
          slug: string;
          portal_url: string;
          embed_iframe_url: string;
          submit_url: string;
          tracker_script_url?: string;
          tracker_events_url?: string;
        };
        booking_link?: { slug: string; portal_url: string; embed_iframe_url: string };
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.ok) {
        if (res.status === 503 || res.status === 401) {
          const demoFormUrl = `${portalsBaseUrl}/apply/demo`;
          const demoBookUrl = `${portalsBaseUrl}/book/demo`;
          setMinted({
            slug: pack.form_slug,
            title: pack.name,
            submitLabel: 'Submit Inquiry',
            portalUrl: demoFormUrl,
            embedIframeUrl: `${demoFormUrl}?embed=1`,
            submitUrl: `${apiBaseUrl}/v1/public/forms/<signed_token>/submit`,
            trackerScriptUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/archway.js`,
            trackerEventsUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/events`,
            previewOnly: true,
          });
          setMintedBooking({
            slug: pack.booking_slug,
            title: `${pack.name} Call`,
            portalUrl: demoBookUrl,
            embedIframeUrl: `${demoBookUrl}?embed=1`,
            previewOnly: true,
          });
          setBookingHandoffUrl(demoBookUrl);
          setNotice(`Previewed "${pack.name}" funnel snippets. Connect live CRM credentials to provision pipelines and signed tokens.`);
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not install starter pack (${res.status}).`);
        return;
      }

      if (json.lead_form) {
        setMinted({
          slug: json.lead_form.slug,
          title: pack.name,
          submitLabel: 'Submit',
          portalUrl: json.lead_form.portal_url,
          embedIframeUrl: json.lead_form.embed_iframe_url,
          submitUrl: json.lead_form.submit_url,
          trackerScriptUrl:
            json.lead_form.tracker_script_url ?? `${apiBaseUrl}/v1/public/tracker/<signed_token>/archway.js`,
          trackerEventsUrl:
            json.lead_form.tracker_events_url ?? `${apiBaseUrl}/v1/public/tracker/<signed_token>/events`,
        });
      }
      if (json.booking_link) {
        setMintedBooking({
          slug: json.booking_link.slug,
          title: `${pack.name} Call`,
          portalUrl: json.booking_link.portal_url,
          embedIframeUrl: json.booking_link.embed_iframe_url,
        });
        setBookingHandoffUrl(json.booking_link.portal_url);
      }
      if (json.pipeline_slug) setPipelineSlug(json.pipeline_slug);
      setNotice(
        `Installed "${pack.name}" (${json.pipeline_created ? 'created pipeline' : 'pipeline ready'}, ${json.knowledge_files_written?.length ?? 0} knowledge files, live form linked to booking scheduler).`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error installing starter pack.');
    } finally {
      setInstallingPackId(null);
    }
  };

  const handleMintForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setMinting(true);
    setNotice(null);
    setErrorMsg(null);

    const cleanSlug = normalizeFormSlug(slug || title);
    const pool = parseCsvList(roundRobinPool);
    const origins = parseAllowedOrigins(allowedOrigins);
    const cleanRedirect = redirectUrl.trim();
    const cleanBookingUrl = bookingHandoffUrl.trim();
    if (cleanRedirect && !cleanRedirect.startsWith('https://')) {
      setErrorMsg('Post-submit redirect URL must start with https://');
      setMinting(false);
      return;
    }
    if (cleanBookingUrl && !cleanBookingUrl.startsWith('https://')) {
      setErrorMsg('Booking handoff URL must start with https://');
      setMinting(false);
      return;
    }

    const config: Record<string, unknown> = {
      preset: presetId,
      eyebrow: eyebrow.trim() || 'Website Inquiry',
      title: title.trim() || 'Talk to Our Team',
      description: description.trim(),
      submit_label: submitLabel.trim() || 'Submit Inquiry',
      success_message: successMessage.trim(),
      budget_label: budgetLabel.trim() || 'Estimated Annual Budget (USD)',
      show_budget: showBudget,
      show_job_title: showJobTitle,
      show_self_reported_attribution: showSelfReported,
      self_reported_label: 'How did you hear about us?',
      show_company_website: true,
      notes_label: notesLabel.trim() || 'How can we help?',
      notes_placeholder: notesPlaceholder.trim(),
      deal_title_prefix: dealTitlePrefix.trim(),
      create_deal: createDeal,
      disable_auto_reply: !sendAutoReply,
      auto_qualify: autoQualify,
      auto_enrich: autoQualify,
      ...(pipelineSlug ? { pipeline_slug: pipelineSlug } : {}),
      ...(pool.length > 0 ? { round_robin_pool: pool } : {}),
      ...(origins.length > 0 ? { allowed_origins: origins } : {}),
      ...(cleanRedirect ? { redirect_url: cleanRedirect } : {}),
      ...(cleanBookingUrl ? { booking_url: cleanBookingUrl } : {}),
    };

    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'lead_form',
          slug: cleanSlug,
          expires_in_hours: Number(expiresInHours) || 8760,
          config,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        token?: string;
        portal_url?: string;
        embed_iframe_url?: string;
        submit_url?: string;
        tracker_script_url?: string;
        tracker_events_url?: string;
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.ok || !json.portal_url) {
        if (res.status === 503 || res.status === 401) {
          const demoUrl = `${portalsBaseUrl}/apply/demo`;
          setMinted({
            slug: cleanSlug,
            title: title.trim() || 'Talk to Our Team',
            submitLabel: submitLabel.trim() || 'Submit Inquiry',
            portalUrl: demoUrl,
            embedIframeUrl: `${demoUrl}?embed=1`,
            submitUrl: `${apiBaseUrl}/v1/public/forms/<signed_token>/submit`,
            trackerScriptUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/archway.js`,
            trackerEventsUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/events`,
            previewOnly: true,
          });
          setNotice('Generated preview embed snippets. Connect live CRM API credentials to mint signed production tokens.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not mint website form (${res.status}).`);
        return;
      }

      setMinted({
        slug: cleanSlug,
        title: title.trim() || 'Talk to Our Team',
        submitLabel: submitLabel.trim() || 'Submit Inquiry',
        portalUrl: json.portal_url,
        embedIframeUrl: json.embed_iframe_url ?? `${json.portal_url}?embed=1`,
        submitUrl:
          json.submit_url ??
          `${apiBaseUrl}/v1/public/forms/${encodeURIComponent(json.token ?? '')}/submit`,
        trackerScriptUrl:
          json.tracker_script_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token ?? '')}/archway.js`,
        trackerEventsUrl:
          json.tracker_events_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token ?? '')}/events`,
      });
      setNotice(`Minted live website lead capture form "${cleanSlug}". Copy your embed snippet below.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error minting website form.');
    } finally {
      setMinting(false);
    }
  };

  const handleMintBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    setMintingBooking(true);
    setNotice(null);
    setErrorMsg(null);
    const cleanSlug = normalizeFormSlug(bookSlug || bookTitle);
    const durationMin = Number(bookDuration) || 30;
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'booking_link',
          slug: cleanSlug,
          expires_in_hours: 8760,
          config: {
            eyebrow: bookEyebrow.trim() || `${durationMin}-Minute Call`,
            title: bookTitle.trim() || 'Book a Discovery Call',
            duration_minutes: durationMin,
            submit_label: bookSubmitLabel.trim() || `Confirm ${durationMin}-Minute Call`,
            ...(bookHostOwner.trim() ? { host_owner_id: bookHostOwner.trim() } : {}),
          },
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        portal_url?: string;
        embed_iframe_url?: string;
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.ok || !json.portal_url) {
        if (res.status === 503 || res.status === 401) {
          const demoUrl = `${portalsBaseUrl}/book/demo`;
          setMintedBooking({
            slug: cleanSlug,
            title: bookTitle.trim() || 'Book a Discovery Call',
            portalUrl: demoUrl,
            embedIframeUrl: `${demoUrl}?embed=1`,
            previewOnly: true,
          });
          setNotice('Generated preview booking widget embed. Connect live CRM credentials to mint signed booking links.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not mint booking scheduler (${res.status}).`);
        return;
      }

      setMintedBooking({
        slug: cleanSlug,
        title: bookTitle.trim() || 'Book a Discovery Call',
        portalUrl: json.portal_url,
        embedIframeUrl: json.embed_iframe_url ?? `${json.portal_url}?embed=1`,
      });
      setBookingHandoffUrl(json.portal_url);
      setNotice(`Minted live booking scheduler "${cleanSlug}" and pre-filled the Form-to-Booking handoff field above.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error minting booking scheduler.');
    } finally {
      setMintingBooking(false);
    }
  };

  const handleMintEstimator = async (e: React.FormEvent) => {
    e.preventDefault();
    setMintingEst(true);
    setNotice(null);
    setErrorMsg(null);
    const cleanSlug = normalizeFormSlug(estSlug || estTitle);
    const cleanBooking = bookingHandoffUrl.trim();
    if (cleanBooking && !cleanBooking.startsWith('https://')) {
      setErrorMsg('Booking handoff URL must start with https://');
      setMintingEst(false);
      return;
    }
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'lead_form',
          slug: cleanSlug,
          expires_in_hours: 8760,
          config: {
            mode: 'pricing_estimator',
            preset: estPreset,
            eyebrow: estPreset === 'agency_retainer' ? 'Interactive Scope & Retainer' : 'Interactive Pricing & Scope',
            title: estTitle.trim() || 'Build Your Custom Estimate & Proposal Room',
            annual_discount_pct: Math.max(0, Math.min(40, Number(estAnnualDiscount) || 15)),
            show_self_reported_attribution: true,
            ...(pipelineSlug ? { pipeline_slug: pipelineSlug } : {}),
            ...(cleanBooking ? { booking_url: cleanBooking } : {}),
          },
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        estimator_url?: string;
        estimator_embed_url?: string;
        portal_url?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        if (res.status === 503 || res.status === 401) {
          const demoUrl = `${portalsBaseUrl}/estimate/demo`;
          setMintedEst({ slug: cleanSlug, url: demoUrl, embedUrl: `${demoUrl}?embed=1`, previewOnly: true });
          setNotice('Generated preview Pricing Estimator embed. Connect live CRM credentials to mint signed estimator tokens.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not mint pricing estimator (${res.status}).`);
        return;
      }
      const url =
        json.estimator_url ??
        (json.portal_url && json.portal_url.includes('/estimate/') ? json.portal_url : `${portalsBaseUrl}/estimate/demo`);
      const embedUrl = json.estimator_embed_url ?? `${url}?embed=1`;
      setMintedEst({ slug: cleanSlug, url, embedUrl, previewOnly: Boolean((json as { previewMode?: boolean }).previewMode) });
      setNotice(`Minted interactive Pricing Estimator "${cleanSlug}". Visitors who submit get an instant 1:1 Buyer Proposal Room.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error minting pricing estimator.');
    } finally {
      setMintingEst(false);
    }
  };

  const handleMintTracker = async (e: React.FormEvent) => {
    e.preventDefault();
    setMintingTracker(true);
    setNotice(null);
    setErrorMsg(null);
    const cleanSlug = normalizeFormSlug(trackerSlug || trackerSiteName);
    const origins = parseAllowedOrigins(trackerOrigins);
    const intentPaths = parseCsvList(trackerIntentPaths);
    const cleanBooking = bookingHandoffUrl.trim();
    if (cleanBooking && !cleanBooking.startsWith('https://')) {
      setErrorMsg('Booking handoff URL must start with https://');
      setMintingTracker(false);
      return;
    }

    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'lead_form',
          slug: cleanSlug,
          expires_in_hours: 8760,
          config: {
            mode: 'site_tracker',
            form_disabled: true,
            tracker_enabled: true,
            site_name: trackerSiteName.trim() || 'Website & App',
            title: trackerSiteName.trim() || 'Website & App',
            auto_page_view: true,
            ...(origins.length > 0 ? { allowed_origins: origins } : {}),
            ...(intentPaths.length > 0 ? { high_intent_paths: intentPaths } : {}),
            ...(cleanBooking ? { booking_url: cleanBooking } : {}),
          },
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        token?: string;
        tracker_script_url?: string;
        tracker_events_url?: string;
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.ok || !json.token) {
        if (res.status === 503 || res.status === 401) {
          setMintedTracker({
            slug: cleanSlug,
            siteName: trackerSiteName.trim() || 'Website & App',
            scriptUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/archway.js`,
            eventsUrl: `${apiBaseUrl}/v1/public/tracker/<signed_token>/events`,
            previewOnly: true,
          });
          setNotice('Generated preview archway.js tracking snippets. Connect live CRM credentials to mint signed tracking keys.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not mint intent tracker (${res.status}).`);
        return;
      }

      setMintedTracker({
        slug: cleanSlug,
        siteName: trackerSiteName.trim() || 'Website & App',
        scriptUrl:
          json.tracker_script_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token)}/archway.js`,
        eventsUrl:
          json.tracker_events_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token)}/events`,
      });
      setNotice(`Minted live archway.js intent tracker "${cleanSlug}". Paste the <script> tag into your site <head>.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error minting intent tracker.');
    } finally {
      setMintingTracker(false);
    }
  };

  const handleTestTrackerPing = async () => {
    if (!mintedTracker || mintedTracker.previewOnly) {
      setNotice('Preview snippet only. Mint a live tracker key while connected to the CRM API to send a live test ping.');
      return;
    }
    setPingingTracker(true);
    setErrorMsg(null);
    try {
      const res = await fetch(mintedTracker.eventsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          events: [
            {
              event: 'pricing_view',
              path: '/pricing',
              email: 'demo.buyer@northstar-preview.io',
              first_name: 'Jordan',
              company_name: 'Northstar Preview',
            },
            {
              event: 'security_review',
              path: '/security',
              email: 'demo.buyer@northstar-preview.io',
            },
          ],
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        accepted?: number;
        high_intent_recorded?: boolean;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Tracker ping failed (${res.status}).`);
        return;
      }
      setNotice(
        `Sent test high-intent burst (${json.accepted ?? 2} events). High-intent signal recorded: ${json.high_intent_recorded ? 'Yes (queued onto /today)' : 'Logged'}.`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not reach tracker endpoint.');
    } finally {
      setPingingTracker(false);
    }
  };

  const handleSaveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanLogo = brandLogoUrl.trim();
    if (cleanLogo && !cleanLogo.startsWith('https://')) {
      setErrorMsg('Brand logo URL must start with https://');
      return;
    }
    if (!/^#[0-9a-fA-F]{6}$/.test(brandAccent.trim())) {
      setErrorMsg('Accent color must be a 6-digit hex code like #0f766e');
      return;
    }
    setSavingBranding(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crm/workspace/portal-branding', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          brand_name: brandName.trim() || 'Archway CRM',
          logo_url: cleanLogo,
          accent_color: brandAccent.trim(),
          support_email: brandSupportEmail.trim(),
          footer_text: brandFooter.trim(),
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        if (res.status === 503 || res.status === 401) {
          setNotice(`Previewed white-label branding for "${brandName.trim() || 'Archway CRM'}". Connect live CRM credentials to persist across portals.`);
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not save portal branding (${res.status}).`);
        return;
      }
      setNotice(`Saved white-label portal branding for "${brandName.trim()}". All hosted Quote Rooms, Forms, and Booking Schedulers update automatically.`);
    } catch {
      setErrorMsg('Network error saving portal branding.');
    } finally {
      setSavingBranding(false);
    }
  };

  const handleSaveGtmRules = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGtmRules(true);
    setNotice(null);
    setErrorMsg(null);
    const t1 = Math.max(50, Math.min(99, Number(tier1MinScore) || 78));
    const t2 = Math.max(20, Math.min(t1 - 5, Number(tier2MinScore) || 58));
    const payload = {
      tier1_min_score: t1,
      tier2_min_score: t2,
      work_email_bonus: Math.max(0, Math.min(40, Number(workEmailBonus) || 14)),
      senior_title_bonus: Math.max(0, Math.min(40, Number(seniorTitleBonus) || 16)),
      enterprise_budget_cents: Math.max(0, Math.round((Number(enterpriseBudgetUsd) || 50000) * 100)),
      enterprise_budget_bonus: 18,
      target_industries: parseCsvList(targetIndustriesText).slice(0, 20),
      target_industry_bonus: 10,
      key_buyer_paths: parseCsvList(keyBuyerPathsText)
        .map((p) => (p.startsWith('/') ? p : `/${p}`))
        .slice(0, 12),
      speed_to_lead_webhooks: speedToLeadWebhooks,
    };
    try {
      const res = await fetch('/api/crm/workspace/gtm-scoring', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        if (res.status === 503 || res.status === 401) {
          setNotice('Previewed 2026-2027 GTM ICP scoring and Viewed/Skipped call-prep rules. Connect live CRM credentials to persist.');
          return;
        }
        setErrorMsg(json?.error?.message ?? `Could not save GTM scoring rules (${res.status}).`);
        return;
      }
      setNotice(
        `Saved GTM ICP scoring rules (Tier 1 >= ${t1}, Tier 2 >= ${t2}, ${payload.key_buyer_paths.length} key buyer pages tracked for Viewed vs. Skipped alerts).`,
      );
    } catch {
      setErrorMsg('Network error saving GTM scoring rules.');
    } finally {
      setSavingGtmRules(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setRevokingId(id);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/crm/portals/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setErrorMsg(json?.error?.message ?? `Could not revoke form (${res.status}).`);
        return;
      }
      setNotice('Revoked portal token immediately.');
      await loadData();
    } finally {
      setRevokingId(null);
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      setErrorMsg('Clipboard access denied. Select and copy the snippet manually.');
    }
  };

  const pipelineOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'Workspace default pipeline' },
      ...pipelines.map((p) => ({
        value: p.slug,
        label: p.is_default ? `${p.name} (Default)` : p.name,
      })),
    ],
    [pipelines],
  );

  const filteredPortals = useMemo(() => {
    if (kindFilter === 'all') return portals;
    if (kindFilter === 'site_tracker') {
      return portals.filter((p) => p.kind === 'lead_form' && (p.config_json ?? {}).mode === 'site_tracker');
    }
    if (kindFilter === 'lead_form') {
      return portals.filter((p) => p.kind === 'lead_form' && (p.config_json ?? {}).mode !== 'site_tracker');
    }
    return portals.filter((p) => p.kind === kindFilter);
  }, [kindFilter, portals]);

  const activeSnippet = useMemo(() => {
    if (!minted) return '';
    if (embedTab === 'hosted') return `${minted.portalUrl}?utm_source=website&utm_medium=cta&utm_campaign=${encodeURIComponent(minted.slug)}`;
    if (embedTab === 'iframe') return buildIframeEmbedSnippet(minted.embedIframeUrl, minted.title);
    if (embedTab === 'html') return buildHeadlessHtmlSnippet(minted.submitUrl, minted.submitLabel);
    if (embedTab === 'tracker') return buildTrackerScriptSnippet(minted.trackerScriptUrl);
    return buildReactEmbedSnippet(minted.submitUrl, minted.submitLabel);
  }, [embedTab, minted]);

  const activeBookingSnippet = useMemo(() => {
    if (!mintedBooking) return '';
    if (bookingEmbedTab === 'direct') return mintedBooking.portalUrl;
    return buildBookingIframeSnippet(mintedBooking.embedIframeUrl, mintedBooking.title);
  }, [bookingEmbedTab, mintedBooking]);

  const activeTrackerSnippet = useMemo(() => {
    if (!mintedTracker) return '';
    if (trackerEmbedTab === 'identify') return buildTrackerIdentifySnippet();
    if (trackerEmbedTab === 'events') return buildTrackerSaasEventsSnippet();
    return buildTrackerScriptSnippet(mintedTracker.scriptUrl);
  }, [mintedTracker, trackerEmbedTab]);

  return (
    <div style={{ display: 'grid', gap: '1rem', minWidth: 0 }}>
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
        <div className="crm-gate-callout" role="alert">
          {errorMsg}
        </div>
      )}

      {/* Section 1: One-Click Vertical Starter Packs */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
              <Rocket size={16} /> One-Click Workspace Starter Packs
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Provision a complete vertical GTM stack in one click: 6-stage pipeline, ICP &amp; qualification Knowledge docs, SLA playbook, and a live website form wired directly to a booking scheduler.
            </p>
          </div>
          <span className="crm-pill crm-pill-agent" style={{ flexShrink: 0 }}>
            <Layers size={12} /> Idempotent &amp; Agent-Ready
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))', gap: '0.75rem' }}>
          {starterPacks.map((pack) => (
            <div
              key={pack.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: '0.75rem',
                padding: '0.875rem',
                borderRadius: '10px',
                border: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-subtle)',
              }}
            >
              <div style={{ display: 'grid', gap: '0.375rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <strong style={{ fontSize: '0.875rem' }}>{pack.name}</strong>
                  {pack.installed ? (
                    <span className="crm-pill crm-pill-ok">Installed</span>
                  ) : (
                    <span className="crm-pill">{pack.stage_names.length} stages</span>
                  )}
                </div>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>{pack.audience}</span>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem', lineHeight: 1.45 }}>
                  {pack.tagline}
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem', paddingTop: '0.125rem' }}>
                  <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>{pack.pipeline_slug}</span>
                  <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>{pack.knowledge_paths.length} KB docs</span>
                  <span className="crm-pill" style={{ fontSize: '0.6875rem' }}>Form + Scheduler</span>
                </div>
              </div>
              <button
                type="button"
                className={pack.installed ? 'crm-btn crm-btn-sm' : 'crm-btn crm-btn-primary crm-btn-sm'}
                disabled={installingPackId !== null}
                onClick={() => void handleInstallStarterPack(pack)}
              >
                <Rocket size={12} />
                {installingPackId === pack.id
                  ? 'Installing pack...'
                  : pack.installed
                    ? 'Mint Fresh Funnel Links'
                    : 'Install Starter Pack'}
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Section 2: Custom Website Lead Forms & Agency Embeds */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
              <Globe size={16} /> Website Lead Forms &amp; Agency Embeds
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Turn any SaaS landing page, Webflow, Framer, WordPress, or agency client site into an instant CRM intake channel with CORS submission, UTM multi-touch attribution, AI qualification on /today, and instant Form-to-Booking handoff.
            </p>
          </div>
          <span className="crm-pill crm-pill-ok" style={{ flexShrink: 0 }}>
            <ShieldCheck size={12} /> CORS + UTM + AI Qualify
          </span>
        </div>

        {/* 1-click GTM presets */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '0.625rem' }}>
          {WEB_FORM_PRESETS.map((p) => {
            const active = presetId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={active}
                onClick={() => applyPreset(p.id)}
                style={{
                  display: 'grid',
                  gap: '0.25rem',
                  padding: '0.75rem',
                  borderRadius: '8px',
                  border: active ? '1px solid var(--ds-brand)' : '1px solid var(--ds-line)',
                  backgroundColor: active
                    ? 'color-mix(in srgb, var(--ds-brand) 8%, var(--ds-card))'
                    : 'var(--ds-subtle)',
                  textAlign: 'left',
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: active ? 'var(--ds-brand)' : 'var(--ds-foreground)' }}>
                  {p.label}
                </span>
                <span className="crm-dim" style={{ lineHeight: 1.35 }}>
                  {p.tagline}
                </span>
              </button>
            );
          })}
        </div>

        <form onSubmit={handleMintForm} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="wf-slug" className="crm-form-label">Form slug</label>
              <input
                id="wf-slug"
                className="crm-input crm-mono"
                required
                placeholder="e.g. saas_demo_request"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-eyebrow" className="crm-form-label">Badge / eyebrow</label>
              <input
                id="wf-eyebrow"
                className="crm-input"
                placeholder="Product Demo"
                value={eyebrow}
                onChange={(e) => setEyebrow(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-title" className="crm-form-label">Form headline</label>
              <input
                id="wf-title"
                className="crm-input"
                required
                placeholder="Book a Live Product Demo"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-cta" className="crm-form-label">Submit button label</label>
              <input
                id="wf-cta"
                className="crm-input"
                required
                placeholder="Request Demo"
                value={submitLabel}
                onChange={(e) => setSubmitLabel(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="wf-desc" className="crm-form-label">Form subtitle</label>
              <input
                id="wf-desc"
                className="crm-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-success" className="crm-form-label">Confirmation message</label>
              <input
                id="wf-success"
                className="crm-input"
                value={successMessage}
                onChange={(e) => setSuccessMessage(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="wf-pipeline" className="crm-form-label">Target pipeline</label>
              <CrmSelect
                id="wf-pipeline"
                ariaLabel="Target pipeline"
                value={pipelineSlug}
                options={pipelineOptions}
                onChange={setPipelineSlug}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-rr" className="crm-form-label">Round-robin owners (optional)</label>
              <input
                id="wf-rr"
                className="crm-input crm-mono"
                placeholder="alice, marcus, priya"
                value={roundRobinPool}
                onChange={(e) => setRoundRobinPool(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-prefix" className="crm-form-label">Deal title prefix</label>
              <input
                id="wf-prefix"
                className="crm-input"
                placeholder="Demo Request"
                value={dealTitlePrefix}
                onChange={(e) => setDealTitlePrefix(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-expiry" className="crm-form-label">Link lifetime</label>
              <CrmSelect
                id="wf-expiry"
                ariaLabel="Link lifetime"
                value={expiresInHours}
                options={EXPIRY_OPTIONS}
                onChange={setExpiresInHours}
              />
            </div>
          </div>

          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="wf-booking-handoff" className="crm-form-label">Form-to-Booking handoff URL (optional HTTPS)</label>
              <input
                id="wf-booking-handoff"
                className="crm-input crm-mono"
                type="url"
                placeholder="https://portals.crm.archwayai.com/book/..."
                value={bookingHandoffUrl}
                onChange={(e) => setBookingHandoffUrl(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-origins" className="crm-form-label">Allowed website origins (optional CORS lock)</label>
              <input
                id="wf-origins"
                className="crm-input crm-mono"
                placeholder="https://yoursite.com, https://client.webflow.io"
                value={allowedOrigins}
                onChange={(e) => setAllowedOrigins(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-redirect" className="crm-form-label">Post-submit redirect URL (optional HTTPS)</label>
              <input
                id="wf-redirect"
                className="crm-input crm-mono"
                type="url"
                placeholder="https://yoursite.com/thank-you"
                value={redirectUrl}
                onChange={(e) => setRedirectUrl(e.target.value)}
              />
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem 1.25rem', alignItems: 'center' }}>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={autoQualify} onChange={(e) => setAutoQualify(e.target.checked)} />
              Auto-enrich &amp; queue AI qualification draft on /today
            </label>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={showBudget} onChange={(e) => setShowBudget(e.target.checked)} />
              Show budget / ACV field
            </label>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={showJobTitle} onChange={(e) => setShowJobTitle(e.target.checked)} />
              Ask for role / job title
            </label>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={showSelfReported} onChange={(e) => setShowSelfReported(e.target.checked)} />
              Ask &ldquo;How did you hear about us?&rdquo; (Dark Social / AI Search)
            </label>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={createDeal} onChange={(e) => setCreateDeal(e.target.checked)} />
              Create deal in pipeline
            </label>
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={sendAutoReply} onChange={(e) => setSendAutoReply(e.target.checked)} />
              Send instant confirmation email
            </label>
          </div>

          <div className="crm-form-footer">
            <span className="crm-dim">
              AI agents can also mint, list, and revoke website forms via MCP <span className="crm-mono">crm_mint_portal_link</span>.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={minting}>
              <Plus size={14} /> {minting ? 'Minting form...' : 'Mint Form & Embed Code'}
            </button>
          </div>
        </form>

        {minted && (
          <div
            style={{
              border: '1px solid var(--ds-line)',
              borderRadius: '10px',
              padding: '0.875rem',
              backgroundColor: 'var(--ds-ground)',
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '0.75rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', fontWeight: 600, fontSize: '0.875rem' }}>
                <Code2 size={15} /> Ready to Embed: <span className="crm-mono">{minted.slug}</span>
                {minted.previewOnly && <span className="crm-pill">Preview snippet</span>}
              </div>
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <a className="crm-btn crm-btn-sm" href={minted.portalUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} /> Open Hosted Form
                </a>
                <button
                  type="button"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  onClick={() => void copyText(`form-${embedTab}`, activeSnippet)}
                >
                  {copiedKey === `form-${embedTab}` ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === `form-${embedTab}` ? 'Copied' : 'Copy Snippet'}
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Website embed formats">
              {(
                [
                  ['iframe', '<iframe> Embed (Webflow / Framer / WP)'],
                  ['html', 'Headless HTML + JS'],
                  ['react', 'Next.js / React'],
                  ['hosted', 'Hosted Link + UTMs'],
                  ['tracker', 'Intent Script (archway.js)'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={embedTab === id}
                  className="crm-chip-toggle"
                  data-active={embedTab === id ? 'true' : undefined}
                  onClick={() => setEmbedTab(id)}
                >
                  {label}
                </button>
              ))}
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
                lineHeight: 1.5,
                overflowX: 'auto',
                maxWidth: '100%',
              }}
            >
              <code>{activeSnippet}</code>
            </pre>
          </div>
        )}
      </section>

      {/* Section 3: Embeddable Booking Scheduler Widget */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
              <CalendarClock size={15} /> Embeddable Website Booking Scheduler
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Embed live Google Calendar and Microsoft 365 free-busy scheduling directly on your pricing page or link it as a zero-friction handoff right after form submission.
            </p>
          </div>
          <span className="crm-pill" style={{ flexShrink: 0 }}>?embed=1 + Prefill Query Params</span>
        </div>

        <form onSubmit={handleMintBooking} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="bk-slug" className="crm-form-label">Scheduler slug</label>
              <input
                id="bk-slug"
                className="crm-input crm-mono"
                required
                value={bookSlug}
                onChange={(e) => setBookSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="bk-title" className="crm-form-label">Headline</label>
              <input
                id="bk-title"
                className="crm-input"
                required
                value={bookTitle}
                onChange={(e) => setBookTitle(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="bk-eyebrow" className="crm-form-label">Badge / eyebrow</label>
              <input
                id="bk-eyebrow"
                className="crm-input"
                value={bookEyebrow}
                onChange={(e) => setBookEyebrow(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="bk-duration" className="crm-form-label">Duration</label>
              <CrmSelect
                id="bk-duration"
                ariaLabel="Meeting duration"
                value={bookDuration}
                options={BOOKING_DURATION_OPTIONS}
                onChange={setBookDuration}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="bk-host" className="crm-form-label">Host owner (optional)</label>
              <input
                id="bk-host"
                className="crm-input crm-mono"
                placeholder="Defaults to you"
                value={bookHostOwner}
                onChange={(e) => setBookHostOwner(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="bk-cta" className="crm-form-label">Confirm button label</label>
              <input
                id="bk-cta"
                className="crm-input"
                value={bookSubmitLabel}
                onChange={(e) => setBookSubmitLabel(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-footer">
            <span className="crm-dim">
              Supports <span className="crm-mono">?embed=1&amp;name=...&amp;email=...&amp;company=...</span> automatic form prefill.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={mintingBooking}>
              <CalendarClock size={14} /> {mintingBooking ? 'Minting scheduler...' : 'Mint Booking Widget'}
            </button>
          </div>
        </form>

        {mintedBooking && (
          <div
            style={{
              border: '1px solid var(--ds-line)',
              borderRadius: '10px',
              padding: '0.875rem',
              backgroundColor: 'var(--ds-ground)',
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '0.75rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', fontWeight: 600, fontSize: '0.875rem' }}>
                <CalendarClock size={15} /> Booking Scheduler: <span className="crm-mono">{mintedBooking.slug}</span>
                {mintedBooking.previewOnly && <span className="crm-pill">Preview snippet</span>}
              </div>
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <a className="crm-btn crm-btn-sm" href={mintedBooking.portalUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} /> Open Scheduler
                </a>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  onClick={() => {
                    setBookingHandoffUrl(mintedBooking.portalUrl);
                    setNotice('Linked booking scheduler into the Form-to-Booking handoff field above.');
                  }}
                >
                  Link to Form Above
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  onClick={() => void copyText(`book-${bookingEmbedTab}`, activeBookingSnippet)}
                >
                  {copiedKey === `book-${bookingEmbedTab}` ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === `book-${bookingEmbedTab}` ? 'Copied' : 'Copy Snippet'}
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Booking embed formats">
              <button
                type="button"
                role="tab"
                aria-selected={bookingEmbedTab === 'iframe'}
                className="crm-chip-toggle"
                data-active={bookingEmbedTab === 'iframe' ? 'true' : undefined}
                onClick={() => setBookingEmbedTab('iframe')}
              >
                &lt;iframe&gt; Booking Widget
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={bookingEmbedTab === 'direct'}
                className="crm-chip-toggle"
                data-active={bookingEmbedTab === 'direct' ? 'true' : undefined}
                onClick={() => setBookingEmbedTab('direct')}
              >
                Direct Scheduler Link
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
                lineHeight: 1.5,
                overflowX: 'auto',
                maxWidth: '100%',
              }}
            >
              <code>{activeBookingSnippet}</code>
            </pre>
          </div>
        )}
      </section>

      {/* Section 3B: Interactive Self-Serve Pricing Estimator -> Instant 1:1 Proposal Room */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Sparkles size={15} />
              <span>Interactive Pricing Estimator &amp; Instant 1:1 Proposal Room</span>
            </h2>
            <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
              Embed a live SaaS seat or agency retainer calculator on your pricing page. Submissions route the lead, create a draft Quote and Mutual Action Plan, and open a 1:1 Proposal Room immediately.
            </p>
          </div>
          <span className="crm-pill crm-pill-agent" style={{ flexShrink: 0 }}>Self-Serve CPQ + ABM</span>
        </div>

        <form onSubmit={handleMintEstimator} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="est-slug" className="crm-form-label">Estimator slug</label>
              <input
                id="est-slug"
                className="crm-input crm-mono"
                required
                value={estSlug}
                onChange={(e) => setEstSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="est-preset" className="crm-form-label">Package catalog preset</label>
              <CrmSelect
                id="est-preset"
                ariaLabel="Estimator catalog preset"
                value={estPreset}
                options={[
                  { value: 'saas_pricing', label: 'SaaS Workspace & Seats' },
                  { value: 'agency_retainer', label: 'Agency Retainer & Launch Pack' },
                ]}
                onChange={(val) => setEstPreset(val === 'agency_retainer' ? 'agency_retainer' : 'saas_pricing')}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="est-title" className="crm-form-label">Calculator headline</label>
              <input
                id="est-title"
                className="crm-input"
                required
                value={estTitle}
                onChange={(e) => setEstTitle(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="est-disc" className="crm-form-label">Annual billing discount (%)</label>
              <input
                id="est-disc"
                type="number"
                min={0}
                max={40}
                className="crm-input crm-mono"
                value={estAnnualDiscount}
                onChange={(e) => setEstAnnualDiscount(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-footer">
            <span className="crm-dim">
              Supports <span className="crm-mono">?embed=1</span> chromeless pricing page embeds and dark-social attribution.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={mintingEst}>
              <Sparkles size={14} /> {mintingEst ? 'Minting estimator...' : 'Mint Pricing Estimator'}
            </button>
          </div>
        </form>

        {mintedEst && (
          <div
            style={{
              border: '1px solid var(--ds-line)',
              borderRadius: '10px',
              padding: '0.875rem',
              backgroundColor: 'var(--ds-ground)',
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '0.625rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', fontWeight: 600, fontSize: '0.875rem' }}>
                <Sparkles size={15} /> Pricing Estimator: <span className="crm-mono">{mintedEst.slug}</span>
                {mintedEst.previewOnly && <span className="crm-pill">Preview snippet</span>}
              </div>
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <a className="crm-btn crm-btn-sm" href={mintedEst.url} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} /> Open Calculator
                </a>
                <button
                  type="button"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  onClick={() =>
                    void copyText(
                      'est-iframe',
                      `<iframe src="${mintedEst.embedUrl}" title="${estTitle}" loading="lazy" style="width:100%;min-height:760px;border:0;border-radius:12px;background:transparent;"></iframe>`,
                    )
                  }
                >
                  {copiedKey === 'est-iframe' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'est-iframe' ? 'Copied' : 'Copy Embed'}
                </button>
              </div>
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
                lineHeight: 1.5,
                overflowX: 'auto',
                maxWidth: '100%',
              }}
            >
              <code>{`<iframe src="${mintedEst.embedUrl}" title="${estTitle}" loading="lazy" style="width:100%;min-height:760px;border:0;border-radius:12px;background:transparent;"></iframe>`}</code>
            </pre>
          </div>
        )}
      </section>

      {/* Section 4: Website & Product Intent Tracker (archway.js) */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
              <Radar size={15} style={{ flexShrink: 0 }} />
              <span>
                Website &amp; Product Intent Tracker (<span className="crm-mono">archway.js</span>)
              </span>
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Drop one script tag on your marketing site or SaaS app to score pricing, security, and product trial milestones in real time and queue warm follow-up drafts onto /today.
            </p>
          </div>
          <span className="crm-pill crm-pill-agent" style={{ flexShrink: 0 }}>DNT-Respecting · Zero Deps</span>
        </div>

        <form onSubmit={handleMintTracker} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="trk-slug" className="crm-form-label">Tracker slug</label>
              <input
                id="trk-slug"
                className="crm-input crm-mono"
                required
                value={trackerSlug}
                onChange={(e) => setTrackerSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="trk-name" className="crm-form-label">Site or product name</label>
              <input
                id="trk-name"
                className="crm-input"
                required
                value={trackerSiteName}
                onChange={(e) => setTrackerSiteName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="trk-origins" className="crm-form-label">Allowed origins (CORS, optional)</label>
              <input
                id="trk-origins"
                className="crm-input crm-mono"
                placeholder="https://acme.com, https://app.acme.com"
                value={trackerOrigins}
                onChange={(e) => setTrackerOrigins(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="trk-paths" className="crm-form-label">High-intent URL paths</label>
              <input
                id="trk-paths"
                className="crm-input crm-mono"
                value={trackerIntentPaths}
                onChange={(e) => setTrackerIntentPaths(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-footer">
            <span className="crm-dim">
              Auto-tracks SPA route changes and deduplicates high-intent <span className="crm-mono">/today</span> outreach drafts per account.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={mintingTracker}>
              <Radar size={14} /> {mintingTracker ? 'Minting tracker...' : 'Mint Intent Tracker Tag'}
            </button>
          </div>
        </form>

        {mintedTracker && (
          <div
            style={{
              border: '1px solid var(--ds-line)',
              borderRadius: '10px',
              padding: '0.875rem',
              backgroundColor: 'var(--ds-ground)',
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '0.75rem',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', fontWeight: 600, fontSize: '0.875rem' }}>
                <Activity size={15} /> Intent Tracker: <span className="crm-mono">{mintedTracker.slug}</span>
                {mintedTracker.previewOnly && <span className="crm-pill">Preview snippet</span>}
              </div>
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={pingingTracker}
                  onClick={() => void handleTestTrackerPing()}
                >
                  <Activity size={12} /> {pingingTracker ? 'Sending...' : 'Send Test High-Intent Ping'}
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  onClick={() => void copyText(`trk-${trackerEmbedTab}`, activeTrackerSnippet)}
                >
                  {copiedKey === `trk-${trackerEmbedTab}` ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === `trk-${trackerEmbedTab}` ? 'Copied' : 'Copy Snippet'}
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Tracker SDK snippets">
              {(
                [
                  ['script', '<script> Tag'],
                  ['identify', 'identify() on Login / Signup'],
                  ['events', 'SaaS Product Events'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={trackerEmbedTab === id}
                  className="crm-chip-toggle"
                  data-active={trackerEmbedTab === id ? 'true' : undefined}
                  onClick={() => setTrackerEmbedTab(id)}
                >
                  {label}
                </button>
              ))}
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
                lineHeight: 1.5,
                overflowX: 'auto',
                maxWidth: '100%',
              }}
            >
              <code>{activeTrackerSnippet}</code>
            </pre>
          </div>
        )}
      </section>

      {/* Section 5: White-Label Agency & SaaS Portal Branding */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
              <Palette size={15} style={{ flexShrink: 0 }} />
              <span>White-Label Portal Branding</span>
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Configure your agency or SaaS brand once. Every hosted Quote Room, Lead Form, and Booking Scheduler reflects your logo, accent color, and support footer automatically.
            </p>
          </div>
          <span
            className="crm-pill"
            style={{
              flexShrink: 0,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.375rem',
            }}
          >
            <span
              style={{
                width: '0.625rem',
                height: '0.625rem',
                borderRadius: '999px',
                backgroundColor: /^#[0-9a-fA-F]{6}$/.test(brandAccent) ? brandAccent : '#0f766e',
                display: 'inline-block',
              }}
            />
            {brandName || 'Archway CRM'}
          </span>
        </div>

        <form onSubmit={handleSaveBranding} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="br-name" className="crm-form-label">Brand / Workspace name</label>
              <input
                id="br-name"
                className="crm-input"
                required
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="br-accent" className="crm-form-label">Accent color (Hex)</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                <input
                  type="color"
                  aria-label="Pick brand accent color"
                  value={/^#[0-9a-fA-F]{6}$/.test(brandAccent) ? brandAccent : '#0f766e'}
                  onChange={(e) => setBrandAccent(e.target.value)}
                  style={{ width: '2.25rem', height: '2.125rem', padding: '0.125rem', borderRadius: '6px', border: '1px solid var(--ds-line)', background: 'var(--ds-card)', cursor: 'pointer', flexShrink: 0 }}
                />
                <input
                  id="br-accent"
                  className="crm-input crm-mono"
                  value={brandAccent}
                  onChange={(e) => setBrandAccent(e.target.value)}
                />
              </div>
            </div>
            <div className="crm-form-field">
              <label htmlFor="br-logo" className="crm-form-label">Logo image URL (https://, optional)</label>
              <input
                id="br-logo"
                type="url"
                className="crm-input crm-mono"
                placeholder="https://cdn.yourcompany.com/logo.svg"
                value={brandLogoUrl}
                onChange={(e) => setBrandLogoUrl(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="br-email" className="crm-form-label">Support email (optional)</label>
              <input
                id="br-email"
                type="email"
                className="crm-input"
                placeholder="deals@yourcompany.com"
                value={brandSupportEmail}
                onChange={(e) => setBrandSupportEmail(e.target.value)}
              />
            </div>
            <div className="crm-form-field" style={{ gridColumn: '1 / -1' }}>
              <label htmlFor="br-footer" className="crm-form-label">Custom portal footer text (optional)</label>
              <input
                id="br-footer"
                className="crm-input"
                placeholder="Acme Studio · Client Deal Room & Onboarding Portal"
                value={brandFooter}
                onChange={(e) => setBrandFooter(e.target.value)}
              />
            </div>
          </div>
          <div className="crm-form-footer">
            <span className="crm-dim">
              Applies instantly to all active <span className="crm-mono">/q/*</span>, <span className="crm-mono">/apply/*</span>, and <span className="crm-mono">/book/*</span> buyer portals.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={savingBranding}>
              <Palette size={14} /> {savingBranding ? 'Saving branding...' : 'Save Portal Branding'}
            </button>
          </div>
        </form>

        {/* Live Branded Portal & Website Embed Preview */}
        <div
          style={{
            border: '1px solid var(--ds-line)',
            borderRadius: '10px',
            padding: '0.875rem',
            backgroundColor: 'var(--ds-ground)',
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gap: '0.75rem',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <strong style={{ fontSize: '0.8125rem' }}>Live Buyer Portal Preview</strong>
            <div style={{ display: 'inline-flex', gap: '0.375rem' }} role="tablist" aria-label="Portal preview mode">
              <button
                type="button"
                role="tab"
                aria-selected={previewMode === 'hosted'}
                className="crm-chip-toggle"
                data-active={previewMode === 'hosted' ? 'true' : undefined}
                onClick={() => setPreviewMode('hosted')}
              >
                Hosted Portal
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={previewMode === 'embed'}
                className="crm-chip-toggle"
                data-active={previewMode === 'embed' ? 'true' : undefined}
                onClick={() => setPreviewMode('embed')}
              >
                Chromeless Embed (?embed=1)
              </button>
            </div>
          </div>

          {(() => {
            const accentHex = /^#[0-9a-fA-F]{6}$/.test(brandAccent) ? brandAccent : '#0f766e';
            const cleanBrand = brandName.trim() || 'Archway CRM';
            return (
              <div
                style={{
                  borderRadius: '10px',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                  overflow: 'hidden',
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr)',
                }}
              >
                {previewMode === 'hosted' && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.625rem 0.875rem',
                      borderBottom: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-subtle)',
                    }}
                  >
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700, fontSize: '0.8125rem' }}>
                      <span
                        style={{
                          width: '1.375rem',
                          height: '1.375rem',
                          borderRadius: '6px',
                          backgroundColor: accentHex,
                          color: '#ffffff',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '0.6875rem',
                          flexShrink: 0,
                        }}
                      >
                        {cleanBrand.slice(0, 1).toUpperCase()}
                      </span>
                      <span>{cleanBrand}</span>
                    </div>
                    <span className="crm-pill">{eyebrow || 'Website Inquiry'}</span>
                  </div>
                )}

                <div style={{ padding: '1rem', display: 'grid', gap: '0.625rem' }}>
                  <div style={{ display: 'grid', gap: '0.1875rem' }}>
                    <strong style={{ fontSize: '0.9375rem' }}>{title || 'Book a Live Product Demo'}</strong>
                    <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                      {description || 'Share a few details and pick a time immediately on the next step.'}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))', gap: '0.5rem' }}>
                    <div style={{ padding: '0.4375rem 0.625rem', borderRadius: '6px', border: '1px solid var(--ds-line)', fontSize: '0.75rem' }} className="crm-dim">
                      First name *
                    </div>
                    <div style={{ padding: '0.4375rem 0.625rem', borderRadius: '6px', border: '1px solid var(--ds-line)', fontSize: '0.75rem' }} className="crm-dim">
                      Work email *
                    </div>
                    {showJobTitle && (
                      <div style={{ padding: '0.4375rem 0.625rem', borderRadius: '6px', border: '1px solid var(--ds-line)', fontSize: '0.75rem' }} className="crm-dim">
                        Job title / Role
                      </div>
                    )}
                    {showBudget && (
                      <div style={{ padding: '0.4375rem 0.625rem', borderRadius: '6px', border: '1px solid var(--ds-line)', fontSize: '0.75rem' }} className="crm-dim">
                        {budgetLabel || 'Expected Budget (USD)'}
                      </div>
                    )}
                    {showSelfReported && (
                      <div style={{ padding: '0.4375rem 0.625rem', borderRadius: '6px', border: '1px solid var(--ds-line)', fontSize: '0.75rem', gridColumn: '1 / -1' }} className="crm-dim">
                        How did you hear about us? (YouTube, X, ChatGPT / Claude, Referral...)
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                      {bookingHandoffUrl.trim() ? 'Instant Booking Scheduler handoff enabled' : 'Routes directly into CRM pipeline'}
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        padding: '0.375rem 0.75rem',
                        borderRadius: '6px',
                        backgroundColor: accentHex,
                        color: '#ffffff',
                        fontWeight: 600,
                        fontSize: '0.75rem',
                      }}
                    >
                      {submitLabel || 'Request Demo'}
                    </span>
                  </div>
                </div>

                {previewMode === 'hosted' && (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.5rem 0.875rem',
                      borderTop: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-subtle)',
                      fontSize: '0.75rem',
                    }}
                    className="crm-dim"
                  >
                    <span>{brandFooter.trim() || `${cleanBrand} · Verified Customer Portal`}</span>
                    <span>{brandSupportEmail.trim() ? `Need help? ${brandSupportEmail.trim()}` : 'Encrypted session · Instant sync'}</span>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      </section>

      {/* Section 5B: 2026-2027 GTM ICP Scoring, Viewed/Skipped Pages & Speed-to-Lead Rules */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ flex: '1 1 20rem', minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <ShieldCheck size={15} />
              <span>GTM ICP Scoring, Viewed vs. Skipped Pages &amp; Speed-to-Lead</span>
            </h2>
            <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
              Configure Tier 1, Tier 2, and Tier 3 qualification cutoffs, key buyer pages for Viewed vs. Skipped call prep, and instant HITL Slack/Webhook alerts.
            </p>
          </div>
          <span className="crm-pill crm-pill-agent" style={{ flexShrink: 0 }}>Human-in-the-Loop Safe</span>
        </div>

        <form onSubmit={handleSaveGtmRules} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="gtm-t1" className="crm-form-label">Tier 1 cutoff (50-99)</label>
              <input
                id="gtm-t1"
                type="number"
                min={50}
                max={99}
                className="crm-input crm-mono"
                value={tier1MinScore}
                onChange={(e) => setTier1MinScore(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-t2" className="crm-form-label">Tier 2 cutoff (20-95)</label>
              <input
                id="gtm-t2"
                type="number"
                min={20}
                max={95}
                className="crm-input crm-mono"
                value={tier2MinScore}
                onChange={(e) => setTier2MinScore(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-work" className="crm-form-label">Work email bonus</label>
              <input
                id="gtm-work"
                type="number"
                min={0}
                max={40}
                className="crm-input crm-mono"
                value={workEmailBonus}
                onChange={(e) => setWorkEmailBonus(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-senior" className="crm-form-label">Senior title bonus</label>
              <input
                id="gtm-senior"
                type="number"
                min={0}
                max={40}
                className="crm-input crm-mono"
                value={seniorTitleBonus}
                onChange={(e) => setSeniorTitleBonus(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-budget" className="crm-form-label">Enterprise budget ($ USD)</label>
              <input
                id="gtm-budget"
                type="number"
                min={0}
                step={5000}
                className="crm-input crm-mono"
                value={enterpriseBudgetUsd}
                onChange={(e) => setEnterpriseBudgetUsd(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="gtm-ind" className="crm-form-label">Target ICP industries (comma-separated)</label>
              <input
                id="gtm-ind"
                className="crm-input"
                placeholder="saas, ecommerce, agency, fintech"
                value={targetIndustriesText}
                onChange={(e) => setTargetIndustriesText(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-paths" className="crm-form-label">Key buyer pages for Viewed vs. Skipped call prep</label>
              <input
                id="gtm-paths"
                className="crm-input crm-mono"
                placeholder="/pricing, /security, /demo, /docs, /case-studies"
                value={keyBuyerPathsText}
                onChange={(e) => setKeyBuyerPathsText(e.target.value)}
              />
            </div>
          </div>

          <label className="crm-checkbox-label">
            <input
              type="checkbox"
              checked={speedToLeadWebhooks}
              onChange={(e) => setSpeedToLeadWebhooks(e.target.checked)}
            />
            Send instant Slack / Webhook Speed-to-Lead alerts on Tier 1 form submissions and hot archway.js bursts (never auto-blasts email without /today approval)
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))', gap: '0.5rem' }}>
            <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
              <strong style={{ fontSize: '0.75rem', color: 'var(--ds-brand)' }}>Tier 1 (Score &gt;= {tier1MinScore})</strong>
              <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Instant Slack/Webhook Speed-to-Lead alert + /today HITL reply draft</span>
            </div>
            <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
              <strong style={{ fontSize: '0.75rem' }}>Tier 2 (Score &gt;= {tier2MinScore})</strong>
              <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Queued personalized draft on /today with Viewed/Skipped brief</span>
            </div>
            <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
              <strong style={{ fontSize: '0.75rem' }}>Tier 3 (Below {tier2MinScore})</strong>
              <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Logged to CRM account timeline &amp; eligible for self-serve nurture</span>
            </div>
          </div>

          <div className="crm-form-footer">
            <span className="crm-dim">
              Stored in <span className="crm-mono">crm_workspace_policies</span> and applied immediately to forms and <span className="crm-mono">archway.js</span>.
            </span>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={savingGtmRules}>
              <ShieldCheck size={14} /> {savingGtmRules ? 'Saving rules...' : 'Save GTM Scoring Rules'}
            </button>
          </div>
        </form>
      </section>

      {/* Section 6: Git-Backed GTM Config-as-Code & Site Dogfood Kit */}
      <GtmGitOpsPanel apiBaseUrl={apiBaseUrl} portalsBaseUrl={portalsBaseUrl} />

      {/* Section 7: Active Forms & Portal Tokens Ledger */}
      <section className="crm-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Link2 size={15} /> Active Forms &amp; Portal Tokens ({filteredPortals.length})
            </h2>
            <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
              Tokens store only SHA-256 hashes in Postgres 18 FORCE RLS. Revoking a form disables submissions immediately.
            </p>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <div style={{ minWidth: '10rem' }}>
              <CrmSelect
                ariaLabel="Filter portal links"
                size="sm"
                value={kindFilter}
                options={KIND_FILTER_OPTIONS}
                onChange={(val) => setKindFilter(val as typeof kindFilter)}
              />
            </div>
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadData()} disabled={loading}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
        </div>

        {filteredPortals.length === 0 ? (
          <div
            style={{
              padding: '1.125rem',
              borderRadius: '8px',
              border: '1px dashed var(--ds-line)',
              backgroundColor: 'var(--ds-subtle)',
              textAlign: 'center',
              fontSize: '0.8125rem',
            }}
            className="crm-muted"
          >
            {loading
              ? 'Loading minted forms and portal links...'
              : 'No forms minted yet. Install a Starter Pack or pick a SaaS, Agency, or Website preset above to generate your first embed snippet.'}
          </div>
        ) : (
          <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Form / Portal</th>
                  <th>Preset &amp; Pipeline</th>
                  <th style={{ textAlign: 'right' }}>Submissions / Views</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Controls</th>
                </tr>
              </thead>
              <tbody>
                {filteredPortals.map((row) => {
                  const cfg = (row.config_json ?? {}) as Record<string, unknown>;
                  const isRevoked = Boolean(row.revoked_at);
                  const isExpired = Boolean(row.expires_at && new Date(row.expires_at).getTime() < Date.now());
                  const statusLabel = isRevoked ? 'Revoked' : isExpired ? 'Expired' : 'Active';
                  const titleText = typeof cfg.title === 'string' && cfg.title ? cfg.title : formatHumanLabel(row.slug ?? row.kind);
                  return (
                    <tr key={row.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{titleText}</div>
                        <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                          {row.slug ?? row.kind} · {row.created_at ? formatRelativeTime(row.created_at) : 'recent'}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                          <span className="crm-pill">
                            {cfg.mode === 'site_tracker' ? 'Intent Tracker' : formatHumanLabel(row.kind)}
                          </span>
                          {typeof cfg.preset === 'string' && (
                            <span className="crm-pill crm-pill-agent">
                              <Sparkles size={10} /> {formatHumanLabel(cfg.preset)}
                            </span>
                          )}
                          {typeof cfg.pipeline_slug === 'string' && cfg.pipeline_slug && (
                            <span className="crm-pill crm-mono">{cfg.pipeline_slug}</span>
                          )}
                          {typeof cfg.booking_url === 'string' && cfg.booking_url && (
                            <span className="crm-pill crm-pill-ok">Booking handoff</span>
                          )}
                        </div>
                      </td>
                      <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {Number(row.access_count ?? 0).toLocaleString()}
                      </td>
                      <td>
                        <span className={`crm-pill ${statusLabel === 'Active' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                          {statusLabel}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {!isRevoked ? (
                          <button
                            type="button"
                            className="crm-btn crm-btn-ghost crm-btn-sm"
                            style={{ color: 'var(--ds-danger)' }}
                            disabled={revokingId === row.id}
                            onClick={() => void handleRevoke(row.id)}
                          >
                            <Trash2 size={12} /> {revokingId === row.id ? 'Revoking...' : 'Revoke'}
                          </button>
                        ) : (
                          <span className="crm-dim">Disabled</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
