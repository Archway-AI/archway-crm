'use client';

import { accountNames } from './EnterpriseAdminPanel';
import { BuyerLinks, inactiveLinkMessage } from './BuyerLinks';

import { Checkbox, Disclosure, Switch } from '@archwayai/ui/ui';

import { annualDiscount, SAAS_PRICING_PACKAGES, AGENCY_RETAINER_PACKAGES } from '@archwayai/crm-contracts';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@archwayai/ui/ui';
import { SettingsName, SettingsLoading } from './SettingsRows';
import {SettingsPanel,SectionTabs} from './Settings';
import { useSettingsReview } from './SettingsReview';
import {PageActions} from '@archwayai/ui/frame';
import {Button,DataTable,SidePanel} from '@archwayai/ui/ui';
import {mayLeaveDraft,useDraftNavigation} from '@/lib/draft-navigation';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CalendarClock,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Globe,
  Link2,
  Palette,
  Plus,
  Radar,
  RefreshCw,
  ShieldCheck,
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

function formSubtitle(row: PortalTokenRow) {
  if (row.expires_at && Number.isFinite(Date.parse(row.expires_at))) {
    const end = new Date(row.expires_at);
    const days = (end.getTime() - Date.now()) / 86400000;
    if (Math.abs(days - 365) <= 1) return 'Link ends in 1 year';
    return 'Link ends ' + end.toLocaleDateString('en-GB', { dateStyle: 'medium' });
  }
  const origins = row.config_json?.allowed_origins;
  if (Array.isArray(origins) && origins.length === 1 && typeof origins[0] === 'string') {
    return 'On ' + origins[0].replace(/^https?:\/\//, '');
  }
}

function BookingHost({ config }: { config: PortalTokenRow['config_json'] }) {
  const name = config?.host_name || config?.host_email;
  if (typeof name !== 'string' || !name.trim()) return config?.host_owner_id ? '—' : 'Default host';
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  return <><span aria-hidden className="crm-initials crm-booking-host">{initials}</span>{name}</>;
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
  host?: string;
  durationMinutes?: number;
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

const KIND_FILTER_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'lead_form', label: 'Website Forms' },
  { value: 'site_tracker', label: 'Intent Trackers' },
  { value: 'booking_link', label: 'Booking Schedulers' },
  { value: 'all', label: 'All Portal Links' },
  { value: 'quote_room', label: 'Quote Rooms' },
];

type EmbedTab = 'direct' | 'hosted' | 'iframe' | 'html' | 'react' | 'tracker';
const embedOptions = [
  {value:'iframe', label:'Iframe'}, {value:'html', label:'Website form'},
  {value:'react', label:'React component'}, {value:'tracker', label:'Visitor tracking'},
] as const;
type BookingEmbedTab = 'iframe' | 'direct';
type TrackerEmbedTab = 'script' | 'identify' | 'events';

export function numberOrDefault(raw:string, fallback:number) {
  return raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
}

const sections = ['Web forms','Booking','Estimates','Visitor tracking','Buyer links','Buyer pages look','Scoring','Setup'];

export function cutoffError(high: number, medium: number) {
  return medium > high - 5 ? 'Set the medium score at least five points below the high score.' : null;
}

export function WebFormsStudioPanel() {
  const [version,reset] = useState(0);
  return <FormSettings key={version} reset={()=>reset(v=>v+1)}/>;
}

function FormSettings({reset}:{reset:()=>void}) {
  const [section,setSection] = useState(sections[0]!);
  const [revoking, setRevoking] = useState<PortalTokenRow | null>(null);
  const [filter, setFilter] = useState('All');
  const [editing,setEditing] = useState(false);
  const [dirty,setDirty] = useState(false);
  useDraftNavigation(dirty);
  const [unavailable,setUnavailable] = useState(false);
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
  const [previewForm, setPreviewForm] = useState(false);
  const [offerMeeting, setOfferMeeting] = useState(false);
  const [bookingHandoffUrl, setBookingHandoffUrl] = useState('');
  const [expiresInHours, setExpiresInHours] = useState('8760');

  // Booking Scheduler Builder state
  const [bookSlug, setBookSlug] = useState('saas_discovery_call');
  const [bookEyebrow, setBookEyebrow] = useState('30-Minute Live Walkthrough');
  const [bookTitle, setBookTitle] = useState('Book Your Product Demo');
  const [bookDuration, setBookDuration] = useState('30 minutes');
  const [hosts, setHosts] = useState(new Map<string, string>());
  useEffect(() => {
    if (!editing || section !== 'Booking') return;
    let current = true;
    void accountNames().then(names => {
      if (current) setHosts(names);
    }).catch(() => { if (current) setHosts(new Map()); });
    return () => { current = false; };
  }, [editing, section]);
  const [bookHostOwner, setBookHostOwner] = useState('');
  const [bookSubmitLabel, setBookSubmitLabel] = useState('Confirm 30-Minute Call');
  const [mintingBooking, setMintingBooking] = useState(false);
  const [mintedBooking, setMintedBooking] = useState<MintedBookingResult | null>(null);
  const [bookingEmbedTab, setBookingEmbedTab] = useState<BookingEmbedTab>('direct');

  // Interactive Pricing Estimator -> Instant 1:1 Proposal Room state
  const [estSlug, setEstSlug] = useState('first-order');
  const [estPreset, setEstPreset] = useState<'saas_pricing' | 'agency_retainer'>('saas_pricing');
  const [estTitle, setEstTitle] = useState('Price your first order');
  const [estAnnualDiscount, setEstAnnualDiscount] = useState('15');
  const [mintingEst, setMintingEst] = useState(false);
  const [estimateFormat,setEstimateFormat] = useState("iframe");
  const [mintedEst, setMintedEst] = useState<{ slug: string; url: string; embedUrl: string; previewOnly?: boolean } | null>(null);

  // Website & Product Intent Tracker state
  const [trackerSlug, setTrackerSlug] = useState('marketing_site');
  const [trackerSiteName, setTrackerSiteName] = useState('Marketing Site & SaaS App');
  const [trackerOrigins, setTrackerOrigins] = useState('');
  const [trackerIntentPaths, setTrackerIntentPaths] = useState('/pricing, /enterprise, /security, /demo');
  const [mintingTracker, setMintingTracker] = useState(false);
  const [pingingTracker, setPingingTracker] = useState(false);
  const [lastTest, setLastTest] = useState<Date | null>(null);
  const [showTracker, setShowTracker] = useState(false);
  const [showEstimate, setShowEstimate] = useState(false);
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
  const { review, dialog } = useSettingsReview();
  const [budgetBonus, setBudgetBonus] = useState(18);
  const [industryBonus, setIndustryBonus] = useState(10);
  const titleBonus = Math.max(0, Math.min(40, numberOrDefault(seniorTitleBonus, 16)));
  const companyBonus = Math.max(0, Math.min(40, numberOrDefault(workEmailBonus, 14)));
  const highScore = numberOrDefault(tier1MinScore, 78);
  const mediumScore = numberOrDefault(tier2MinScore, 58);
  const routingHigh = Math.max(60, Math.min(98, highScore));
  const routingMedium = Math.max(30, Math.min(routingHigh - 8, mediumScore));
  const routingWarning = routingHigh !== highScore || routingMedium !== mediumScore
    ? 'Lead routing uses different cutoffs. High starts at ' + routingHigh + ' and medium starts at ' + routingMedium + '.'
    : '';
  const [speedToLeadWebhooks, setSpeedToLeadWebhooks] = useState(true);
  const [savingGtmRules, setSavingGtmRules] = useState(false);

  // Workspace Starter Packs state
  const [starterPacks, setStarterPacks] = useState<StarterPackCatalogItem[]>([...FALLBACK_STARTER_PACKS]);
  const [installingPackId, setInstallingPackId] = useState<string | null>(null);

  const [pipelines, setPipelines] = useState<PipelineOptionRow[]>([]);
  const [buyerCount,setBuyerCount] = useState<number>();
  const [portals, setPortals] = useState<PortalTokenRow[]>([]);
  const [portalsBaseUrl, setPortalsBaseUrl] = useState('https://portals.crm.archwayai.com');
  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.crm.archwayai.com');
  const [loading, setLoading] = useState(true);
  const [minting, setMinting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const invalidRedirect = Boolean(redirectUrl.trim() && !redirectUrl.trim().startsWith('https://'));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [minted, setMinted] = useState<MintedFormResult | null>(null);
  const [embedTab, setEmbedTab] = useState<EmbedTab>('direct');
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
        if (typeof g.enterprise_budget_bonus === 'number') setBudgetBonus(g.enterprise_budget_bonus);
        if (typeof g.target_industry_bonus === 'number') setIndustryBonus(g.target_industry_bonus);
        if (typeof g.enterprise_budget_cents === 'number') {
          setEnterpriseBudgetUsd(String(g.enterprise_budget_cents / 100));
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
      setUnavailable(!tokRes?.ok || !Array.isArray(tokRes.portals));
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
    if (!window.confirm('Install '+pack.name+'? This can create pipelines and public forms.')) return;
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
        setErrorMsg(json?.error?.message ?? `Could not install starter pack (${res.status}).`);
        return;
      }

      if (json.lead_form) {
        setDirty(false);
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
        setDirty(false);
        setMintedBooking({
          slug: json.booking_link.slug,
          title: `${pack.name} Call`,
          portalUrl: json.booking_link.portal_url,
          embedIframeUrl: json.booking_link.embed_iframe_url,
        });
        setOfferMeeting(true); setBookingHandoffUrl(json.booking_link.portal_url);
      }
      if (json.pipeline_slug) setPipelineSlug(json.pipeline_slug);
      setNotice(
        `Installed "${pack.name}" (${json.pipeline_created ? 'created pipeline' : 'pipeline ready'}, ${json.knowledge_files_written?.length ?? 'Unknown number of'} knowledge files, live form linked to booking scheduler).`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error installing starter pack.');
    } finally {
      setInstallingPackId(null);
    }
  };

  const formOptions = useRef<HTMLDetailsElement>(null);
  const handleMintForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setMinting(true);
    setNotice(null);
    setErrorMsg(null);

    const cleanSlug = normalizeFormSlug(slug || title);
    const pool = parseCsvList(roundRobinPool);
    const origins = parseAllowedOrigins(allowedOrigins);
    const cleanRedirect = redirectUrl.trim();
    const cleanBookingUrl = offerMeeting ? bookingHandoffUrl.trim() : '';
    if (invalidRedirect) {
      if (formOptions.current) formOptions.current.open = true;
      setErrorMsg('Post-submit redirect URL must start with https://');
      setMinting(false);
      return;
    }
    if (offerMeeting && !cleanBookingUrl.startsWith('https://')) {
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
        setErrorMsg(json?.error?.message ?? `Could not mint website form (${res.status}).`);
        return;
      }

      setDirty(false);
      setEditing(false);
      setEmbedTab('direct');
      setMinted({
        slug: cleanSlug,
        title: title.trim() || 'Talk to Our Team',
        submitLabel: submitLabel.trim() || 'Submit Inquiry',
        previewOnly: 'previewMode' in json && json.previewMode === true,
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
      setNotice(null);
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
    const durationMin = Number(bookDuration.replace(/ minutes$/, ''));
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
        setErrorMsg(json?.error?.message ?? `Could not mint booking scheduler (${res.status}).`);
        return;
      }

      setDirty(false);
      setMintedBooking({
        slug: cleanSlug,
        host: bookHostOwner.trim() ? hosts.get(bookHostOwner.trim()) : 'You',
        durationMinutes: durationMin,
        title: bookTitle.trim() || 'Book a Discovery Call',
        previewOnly: 'previewMode' in json && json.previewMode === true,
        portalUrl: json.portal_url,
        embedIframeUrl: json.embed_iframe_url ?? `${json.portal_url}?embed=1`,
      });
      setOfferMeeting(true); setBookingHandoffUrl(json.portal_url);
      setNotice('previewMode' in json && json.previewMode ? 'Preview only. No booking page was published.' : `Booking page ready. The meeting link is also filled in on the form.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error minting booking scheduler.');
    } finally {
      setMintingBooking(false);
    }
  };

  const handleMintEstimator = async (e: React.FormEvent) => {
    e.preventDefault();
    if (discountDiffers || loading || saving) return;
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
            annual_discount_pct: annualDiscount(estAnnualDiscount),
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
        setErrorMsg(json?.error?.message ?? `Could not mint pricing estimator (${res.status}).`);
        return;
      }
      const url =
        json.estimator_url ??
        (json.portal_url && json.portal_url.includes('/estimate/') ? json.portal_url : null);
      if (!url) { setErrorMsg('No estimate link was returned. Check saved pages before retrying.'); return; }
      const embedUrl = json.estimator_embed_url ?? `${url}?embed=1`;
      setDirty(false);
      setShowEstimate(true);
      setEstimateFormat("iframe");
      setMintedEst({ slug: cleanSlug, url, embedUrl, previewOnly: Boolean((json as { previewMode?: boolean }).previewMode) });
      setNotice('previewMode' in json && json.previewMode ? 'Preview only. No page was published.' : null);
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
        setErrorMsg(json?.error?.message ?? `Could not mint intent tracker (${res.status}).`);
        return;
      }

      setDirty(false);
      setLastTest(null);
      setShowTracker(true);
      setTrackerEmbedTab("script");
      setMintedTracker({
        previewOnly: 'previewMode' in json && json.previewMode === true,
        slug: cleanSlug,
        siteName: trackerSiteName.trim() || 'Website & App',
        scriptUrl:
          json.tracker_script_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token)}/archway.js`,
        eventsUrl:
          json.tracker_events_url ??
          `${apiBaseUrl}/v1/public/tracker/${encodeURIComponent(json.token)}/events`,
      });
      setNotice('previewMode' in json && json.previewMode ? 'Preview only. Tracking is off.' : null);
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
              email: 'sample@example.test',
              first_name: 'Jordan',
              company_name: 'Sample company',
            },
            {
              event: 'security_review',
              path: '/security',
              email: 'sample@example.test',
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
      if (json.accepted && json.accepted > 0) setLastTest(new Date());
      setNotice(
        [
          json.accepted == null ? 'Test received. Event count unavailable.' : `${json.accepted} test events accepted.`,
          json.high_intent_recorded === true ? 'Intent recorded.' :
            json.high_intent_recorded === false ? 'No intent recorded.' : 'Intent status unavailable.',
        ].join(' '),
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
        setErrorMsg(json?.error?.message ?? `Could not save portal branding (${res.status}).`);
        return;
      }
      setDirty(false);
      setNotice(`Saved white-label portal branding for "${brandName.trim()}". All hosted Quote Rooms, Forms, and Booking Schedulers update automatically.`);
    } catch {
      setErrorMsg('Network error saving portal branding.');
    } finally {
      setSavingBranding(false);
    }
  };

  const scoringOptions = useRef<HTMLDetailsElement>(null);
  const handleSaveGtmRules = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    setErrorMsg(null);
    const conflict = cutoffError(highScore, mediumScore);
    if (conflict) {
      setErrorMsg(conflict);
      return;
    }
    const payload = {
      tier1_min_score: highScore,
      tier2_min_score: mediumScore,
      work_email_bonus: companyBonus,
      senior_title_bonus: titleBonus,
      enterprise_budget_cents: Math.max(0, Math.round(numberOrDefault(enterpriseBudgetUsd, 50000) * 100)),
      enterprise_budget_bonus: budgetBonus,
      target_industries: parseCsvList(targetIndustriesText),
      target_industry_bonus: industryBonus,
      key_buyer_paths: parseCsvList(keyBuyerPathsText)
        .map((p) => (p.startsWith('/') ? p : `/${p}`)),
      speed_to_lead_webhooks: speedToLeadWebhooks,
    };
    if (payload.target_industries.length > 20 || payload.key_buyer_paths.length > 12) {
      if (payload.target_industries.length > 20 && scoringOptions.current) scoringOptions.current.open = true;
      setErrorMsg('Enter up to 20 industries and 12 buyer pages.');
      return;
    }
    const approved = await review('Save scoring')([
      'Review scoring?',
      'High · ' + highScore + ' or more',
      'Medium · ' + mediumScore + ' or more',
      routingWarning,
      'Work email · ' + payload.work_email_bonus,
      'Senior title · ' + payload.senior_title_bonus,
      'Budget · $' + (payload.enterprise_budget_cents / 100).toLocaleString('en-US',{minimumFractionDigits:2, maximumFractionDigits:2}) + ' adds ' + budgetBonus,
      'Industries (+' + industryBonus + ') · ' + (payload.target_industries.join(', ') || 'None'),
      'Buyer pages · ' + (payload.key_buyer_paths.join(', ') || 'None'),
      speedToLeadWebhooks ? 'Send instant alerts for qualifying leads.' : 'Instant alerts off.',
      'Changes apply immediately to forms and website activity.',
    ].join('\n'));
    if (!approved) return;
    setSavingGtmRules(true);
    try {
      const res = await fetch('/api/crm/workspace/gtm-scoring', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? `Could not save GTM scoring rules (${res.status}).`);
        return;
      }
      setDirty(false);
      setNotice('Saved scoring. High starts at ' + highScore + ' and medium starts at ' + mediumScore + '.');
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
      if (res.status === 404) {
        setNotice(inactiveLinkMessage);
        await loadData();
        return;
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setErrorMsg(json?.error?.message ?? `Could not revoke form (${res.status}).`);
        return;
      }
      setNotice('Link and embeds revoked. Recorded submissions are unchanged.');
      await loadData();
    } catch {
      setErrorMsg('Could not confirm revocation. Refresh the list before trying again.');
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
        label: p.name,
      })),
    ],
    [pipelines],
  );


  const activeSnippet = useMemo(() => {
    if (!minted) return '';
    if (embedTab === 'direct') return minted.portalUrl;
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

  const index = sections.indexOf(section);
  const create = ['New form','New booking page','New estimate page','New tracker'][index];
  const titleFor = (row: PortalTokenRow) => String(row.config_json?.title || formatHumanLabel(row.slug ?? row.kind));
  const stateFor = (row: PortalTokenRow) => row.revoked_at ? 'Revoked' :
    row.expires_at && Date.parse(row.expires_at) < Date.now() ? 'Expired' : 'Live';
  const discount = annualDiscount(estAnnualDiscount);
  const discountDiffers = estAnnualDiscount.trim() !== '' && Number(estAnnualDiscount) !== discount;
  const editingEstimate = !mintedEst || dirty;
  const packages = estPreset === 'agency_retainer' ? AGENCY_RETAINER_PACKAGES : SAAS_PRICING_PACKAGES;
  const yearly = packages.reduce((sum, item) => item.included_by_default && item.billing_interval === 'monthly'
    ? sum + Math.round(item.unit_price_cents * item.default_qty * 12 * (100 - discount) / 100) : sum, 0);
  const estimateOptions = <>
            <div className="crm-form-field">
              <label htmlFor="est-slug" className="crm-form-label">Short name</label>
              <input
                id="est-slug"
                className="crm-input"
                placeholder={normalizeFormSlug(estTitle)}
                value={estSlug}
                onChange={(e) => setEstSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="est-preset" className="crm-form-label">Start from</label>
              <CrmSelect
                id="est-preset"
                ariaLabel="Estimator catalog preset"
                value={estPreset}
                options={[
                  { value: 'saas_pricing', label: 'SaaS Workspace & Seats' },
                  { value: 'agency_retainer', label: 'Agency retainer and launch' },
                ]}
                onChange={val=>{setDirty(true);setEstPreset(val==='agency_retainer'?'agency_retainer':'saas_pricing');}}
              />
            </div>
  </>;
  const estimateLines = <DataTable label="Packages" rows={[...packages]} rowId={row => row.id} columns={[
            {id:'name',label:'Line the buyer can pick',width:'62%',phone:'primary',cell:row=>row.name},
            {id:'price',label:'Price',align:'right',phone:'value',cell:row=>(row.unit_price_cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'})},
            {id:'billing',label:'Billed',phone:'secondary',cell:row=>row.billing_interval === 'monthly' ? 'Monthly' : 'One time'},
            {id:'included',label:'Starts at',align:'right',phone:'extra',cell:row=>row.included_by_default ? row.default_qty : 0},
          ]} />;
  const portalSection = (row: PortalTokenRow) => {
    if (row.kind === 'booking_link') return 1;
    if (row.kind !== 'lead_form') return -1;
    const mode = row.config_json?.mode;
    return mode === 'pricing_estimator' ? 2 : mode === 'site_tracker' ? 3 : 0;
  };
  const sample = portals.find(row => portalSection(row) === 0 && stateFor(row) === 'Live')?.config_json;
  const counts = loading || unavailable ? undefined : [0,1,2,3].map(tab =>
    portals.filter(row => portalSection(row) === tab).length);
  if (counts && buyerCount !== undefined) counts.push(buyerCount);
  const selected = portals.filter(row => portalSection(row) === index && (filter === 'All' || stateFor(row) === filter));
  const saving = minting || mintingBooking || mintingEst || mintingTracker || savingBranding || savingGtmRules;
  const editor = editing || section === 'Buyer pages look' || section === 'Scoring';
  const change = (next:string) => {
    if (dirty) void loadData();
    setMintedEst(null);
    setMintedTracker(null);
    setFilter('All'); setSection(next); setEditing(false); setDirty(false); setNotice(null); setErrorMsg(null);
  };
  const back = (editing || dirty) && <Button variant="secondary" disabled={saving} onClick={()=>{
          if(!mayLeaveDraft()) return;
          if (dirty) reset(); else change(section);
        }}>{dirty ? 'Discard':'Back'}</Button>;
  return <div className="crm-setting-stack">
    {dialog}
    <PageActions title="Forms">
      {index === 2 && mintedEst && !dirty ? (
        <Button variant="ink" onClick={() => { setMintedEst(null); setNotice(null); }}>New estimate page</Button>
      ) : editor && section === 'Scoring' ? back : editor && index!==1 ? <>
        {index === 0
          ? <Button variant="secondary" onClick={() => setPreviewForm(true)}>Open the page</Button>
          : index !== 2 && index !== 3 && back}
        {index!==2 && <Button variant="ink" type="submit" form="form-settings" disabled={saving || loading}>{saving?'Saving…':'Save'}</Button>}
      </> : !editing && create && <Button variant="ink" onClick={()=>setEditing(true)}>{create}</Button>}
    </PageActions>
    {(!editing || index!==0) && <SectionTabs label="Forms" items={index >= 6 ? sections : sections.slice(0,6)} counts={counts} value={section} select={change}/>}
    {notice && <p role="status">{notice}</p>}
    {errorMsg && <p role="alert">{errorMsg}</p>}
    {unavailable && <p role="alert">Could not load public links. <Button variant="secondary" onClick={()=>void loadData()}>Try again</Button></p>}
    {revoking && <Dialog open onOpenChange={open => { if (!open) setRevoking(null); }}>
      <DialogContent><DialogHeader>
        <DialogTitle>Revoke {titleFor(revoking)}?</DialogTitle>
        <DialogDescription>This link and all its embeds stop working immediately. Recorded submissions stay in CRM.</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="secondary" onClick={() => setRevoking(null)}>Cancel</Button>
        <Button variant="danger" onClick={() => { void handleRevoke(revoking.id); setRevoking(null); }}>Revoke link</Button>
      </DialogFooter></DialogContent>
    </Dialog>}
    {!editor && index < 4 && !unavailable && (loading ? <SettingsLoading label="Links" /> : selected.length ? <DataTable label={section} rows={selected} rowId={row=>row.id} columns={[
      {id:'title',width:index===1?'39%':'33%',label:index===1?'Booking page':index===0?'Form':'Name',phone:'primary',cell:row=><>
        {index === 1 ? titleFor(row) : <SettingsName name={titleFor(row)} />}
        {index === 0 && !row.revoked_at && <small className="crm-help" title={row.expires_at || undefined}>{formSubtitle(row)}</small>}
      </>},
      {id:'pipeline',label:index===1?'Host':'Sends deals to',phone:'secondary',cell:row=>index===1 ?
        <BookingHost config={row.config_json}/> :
        index === 0 && row.config_json?.create_deal === false ? 'No deal' :
        pipelines.find(p=>p.slug===row.config_json?.pipeline_slug)?.name || '—'},
      {id:'views',width:'14%',align:index===0?'right':'left',label:index===1?'Length':index===0?'Sent in 30 days':'Views',phone:'value',cell:row=>index===1 ?
        (typeof row.config_json?.duration_minutes === 'number' ? row.config_json.duration_minutes + ' minutes' : '—') : index===0 ? '—' : typeof row.access_count==='number'?row.access_count.toLocaleString():'—'},
      {id:'state',label:'State',phone:'state',cell:row=><span className="crm-state" data-live={stateFor(row) === "Live"}>{stateFor(row)}</span>},
    ]} rowActions={row => !row.revoked_at && (
      <Button variant="secondary" size="sm" disabled={!!revokingId} onClick={()=>setRevoking(row)}>Revoke</Button>
    )}/> : <p>{filter === 'All' ? 'No links yet' : 'No matching links'}</p>)}
    {!editor && index===0 && <small className="crm-form-note crm-muted">Ready sets of a form and a booking page: Wholesale, Agency, Software.</small>}
    {!editor && index===1 && <small className="crm-form-note crm-muted">Free times come from each host’s calendar.</small>}
    {minted && index === 0 && <SidePanel title={minted.title} onClose={()=>setMinted(null)}
      footer={<div className="crm-panel-buttons">
        <Button variant="ink" onClick={()=>void copyText('form-'+embedTab,activeSnippet)}>
          {copiedKey === 'form-'+embedTab ? 'Copied' : embedTab==='direct'||embedTab==='hosted' ? 'Copy link' : 'Copy embed'}
        </Button>
        <Button variant="secondary" onClick={()=>setMinted(null)}>Done</Button>
      </div>}>
      <div className="crm-setting-stack">
        <div className="crm-form-field">
          <strong style={{fontWeight:500}}>Public link</strong>
          <span className="crm-dim">{minted.previewOnly ? 'Preview only. No form was published.' : 'Anyone with this link can submit.'}</span>
        </div>
        <div className="crm-form-field">
        <label className="crm-form-label" htmlFor="form-format">Format</label>
        <CrmSelect id="form-format" ariaLabel="Format" value={embedTab} onChange={v=>setEmbedTab(v as EmbedTab)}
          options={[
            {value:'direct',label:'Hosted page'}, {value:'hosted',label:'Link with campaign tracking'},
            ...embedOptions,
          ]}/>
        </div>
        <label className="crm-form-field">Address<input style={{width:"100%"}} className="crm-input" readOnly value={embedTab==='hosted'?activeSnippet:minted.portalUrl} onFocus={event=>event.target.select()}/></label>
        <a className="crm-btn" href={minted.portalUrl} target="_blank" rel="noreferrer">Open hosted page</a>
        <div className="crm-embed-choice">
          <label htmlFor="form-embed">Embed</label>
          <CrmSelect id="form-embed" ariaLabel="Embed" variant="subtle" size="sm"
            value={embedTab === 'hosted' || embedTab === 'direct' ? 'iframe' : embedTab}
            options={embedOptions} onChange={v => setEmbedTab(v as EmbedTab)} />
        </div>
        <details><summary className="crm-help">For developers</summary><pre><code>{activeSnippet}</code></pre></details>
        {errorMsg && <p role="alert">{errorMsg}</p>}
        <p className="crm-dim">Copy the address now. The list cannot show this address again after you close the panel.</p>
      </div>
    </SidePanel>}
    {editor && <div className="crm-setting-stack" onChange={()=>setDirty(true)}>
{index === 0 && <>
        <p className="crm-help">Saving creates a new link. Copy the link or embed code before leaving.</p>
        <div className="crm-setting-columns crm-web-editor">
        <form id="form-settings" onSubmit={handleMintForm} className="crm-setting-stack crm-card">
          <div className="crm-paired-fields">
            <div className="crm-form-field">
              <label htmlFor="wf-title" className="crm-form-label">Headline</label>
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
              <label htmlFor="wf-slug" className="crm-form-label">Short name</label>
              <input
                id="wf-slug"
                className="crm-input"
                required
                placeholder="e.g. wholesale-application"
                value={slug.replaceAll('_','-')}
                onChange={(e) => setSlug(e.target.value)}
              />
            </div>
            <div className="crm-form-field" style={{gridColumn:"1/-1"}}>
              <label htmlFor="wf-desc" className="crm-form-label">Text under the headline</label>
              <textarea
                id="wf-desc"
                className="crm-textarea"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-cta" className="crm-form-label">Button</label>
              <input
                id="wf-cta"
                className="crm-input"
                required
                placeholder="Request Demo"
                value={submitLabel}
                onChange={(e) => setSubmitLabel(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-success" className="crm-form-label">After sending, show</label>
              <input
                id="wf-success"
                className="crm-input"
                value={successMessage}
                onChange={(e) => setSuccessMessage(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-pipeline" className="crm-form-label">Pipeline</label>
              <CrmSelect
                id="wf-pipeline"
                ariaLabel="Pipeline"
                value={pipelineSlug}
                options={pipelineOptions}
                onChange={value=>{setDirty(true);setPipelineSlug(value);}}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-rr" className="crm-form-label">Owners, in turn</label>
              <input
                id="wf-rr"
                className="crm-input"
                placeholder="alice, marcus, priya"
                value={roundRobinPool}
                onChange={(e) => setRoundRobinPool(e.target.value)}
              />
            </div>
            <div className="crm-form-field" style={{gridColumn:"1/-1"}}>
              <label htmlFor="wf-origins" className="crm-form-label">Allowed website addresses</label>
              <input
                id="wf-origins"
                className="crm-input"
                placeholder="https://yoursite.com, https://client.webflow.io"
                value={allowedOrigins}
                onChange={(e) => setAllowedOrigins(e.target.value)}
              />
              <small>Leave empty to allow any.</small>
            </div>
          </div>
        </form>

        <div className="crm-setting-stack">
          <div className="crm-form-choices crm-card">
            <strong>Ask for</strong>
            <label className="crm-checkbox-label">
              <Switch checked={showBudget} onCheckedChange={checked => {setDirty(true); setShowBudget(checked);}} />
              {presetId === 'wholesale_intake' ? 'Yearly order amount (USD)' : budgetLabel}
            </label>
            <label className="crm-checkbox-label">
              <Switch checked={showJobTitle} onCheckedChange={checked => {setDirty(true); setShowJobTitle(checked);}} />
              Job title
            </label>
            <label className="crm-checkbox-label">
              <Switch checked={showSelfReported} onCheckedChange={checked => {setDirty(true); setShowSelfReported(checked);}} />
              How they heard of you
            </label>
            </div><div className="crm-form-choices crm-card"><strong>When it arrives</strong>
            <label className="crm-checkbox-label">
              <Switch checked={createDeal} onCheckedChange={checked => {setDirty(true); setCreateDeal(checked);}} />
              Make a deal
            </label>
            <label className="crm-checkbox-label">
              <Switch checked={sendAutoReply} onCheckedChange={checked => {setDirty(true); setSendAutoReply(checked);}} />
              Send a confirmation email
            </label>
            <label className="crm-checkbox-label">
              <Switch checked={offerMeeting} onCheckedChange={checked => { setDirty(true); setOfferMeeting(checked); }} />
              Offer a meeting time
            </label>
            {offerMeeting && <div className="crm-form-field">
              <label htmlFor="wf-booking-handoff">Meeting address (HTTPS)</label>
              <input id="wf-booking-handoff" form="form-settings" className="crm-input" type="url" required
                placeholder="https://portals.crm.archwayai.com/book/..."
                value={bookingHandoffUrl} onChange={e => setBookingHandoffUrl(e.target.value)} />
            </div>}
          </div>
        </div>
        </div>
        <details ref={formOptions} className="crm-form-tools" onInvalid={e => { e.currentTarget.open = true; }}>
          <summary>More</summary>
          <div className="crm-paired-fields">
        <label>Start from<CrmSelect id="form-preset" ariaLabel="Start from" value={presetId}
          options={WEB_FORM_PRESETS.map(p=>({value:p.id,label:p.label,hint:p.tagline}))}
          onChange={id=>{if(mayLeaveDraft()){applyPreset(id as WebFormPresetId);setDirty(true);}}}/></label>
            <label className="crm-checkbox-label">
              <Switch checked={autoQualify} onCheckedChange={checked => {setDirty(true); setAutoQualify(checked);}} />
              Add details and draft a review in Today
            </label>
            <div className="crm-form-field">
              <label htmlFor="wf-eyebrow" className="crm-form-label">Label above headline</label>
              <input form="form-settings"
                id="wf-eyebrow"
                className="crm-input"
                placeholder="Product Demo"
                value={eyebrow}
                onChange={(e) => setEyebrow(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-prefix" className="crm-form-label">Deal title prefix</label>
              <input form="form-settings"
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
                onChange={value=>{setDirty(true);setExpiresInHours(value);}}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="wf-redirect" className="crm-form-label">After sending, go to (optional HTTPS address)</label>
              <input form="form-settings"
                id="wf-redirect"
                className="crm-input"
                type="url"
                placeholder="https://yoursite.com/thank-you"
                aria-invalid={invalidRedirect}
                aria-describedby={invalidRedirect ? 'wf-redirect-error' : undefined}
                value={redirectUrl}
                onChange={(e) => {
                  setRedirectUrl(e.target.value);
                  if (errorMsg === 'Post-submit redirect URL must start with https://') setErrorMsg(null);
                }}
              />
              {invalidRedirect && <small id="wf-redirect-error" className="crm-help">Start this address with https://</small>}
            </div>
          </div>
          {back}
        </details>
        {previewForm && <SidePanel title="As a buyer sees it" onClose={() => setPreviewForm(false)}>
          <div className="crm-setting-stack">
          <small>Preview only. Saving creates a new link.</small>
          <span>{eyebrow}</span><h2>{title}</h2><p>{description}</p>
          {['Name', 'Email', 'Company', showJobTitle && 'Job title', showBudget && budgetLabel,
            showSelfReported && 'How did you hear about us?', notesLabel].filter(Boolean).map((label, i) =>
            <label key={i}>{label}<input className="crm-input" disabled /></label>)}
          <button className="crm-btn" disabled>{submitLabel}</button>
          <p className="crm-dim">After sending · {successMessage}</p>
          </div>
        </SidePanel>}
</>}
{index === 1 && <>
        {!mintedBooking && <SettingsPanel inlineActions stackActions title="New booking link" action="Create booking link" busy={saving||loading}
          dirty={dirty} error={errorMsg} submit={handleMintBooking} close={()=>{if(dirty)reset();else change(section);}}>
          <div className="crm-setting-stack" onChange={()=>setDirty(true)}>
<div className="crm-form-field">
              <label htmlFor="bk-title" className="crm-form-label">Title</label>
              <input
                id="bk-title"
                className="crm-input"
                required
                value={bookTitle}
                onChange={(e) => setBookTitle(e.target.value)}
              />
            </div><div className="crm-form-field">
              <label htmlFor="bk-host" className="crm-form-label">Host</label>
              <CrmSelect id="bk-host" ariaLabel="Host" value={bookHostOwner}
                options={[{value:'', label:'You'}, ...Array.from(hosts, ([value,label]) => ({value,label}))]}
                onChange={value => { setDirty(true); setBookHostOwner(value); }} />

            </div><div className="crm-form-field">
              <label htmlFor="bk-duration" className="crm-form-label">Length</label>
              <input id="bk-duration" className="crm-input" required
                inputMode="numeric" pattern="(15|30|45|60)( minutes)?"
                title="15, 30, 45 or 60 minutes" value={bookDuration}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setBookDuration(event.target.value)}
                onBlur={() => {
                  if (/^(15|30|45|60)$/.test(bookDuration)) setBookDuration(bookDuration + ' minutes');
                }} />
            </div>
          <Disclosure summary="More" openOnError>
          <div className="crm-form-field">
              <label htmlFor="bk-slug" className="crm-form-label">Short name</label>
              <input
                id="bk-slug" placeholder={normalizeFormSlug(bookTitle)}
                className="crm-input"
                value={bookSlug.replaceAll('_','-')}
                onChange={(e) => setBookSlug(e.target.value)}
              />
            </div>
<label>Host account ID
                  <input className="crm-input" placeholder="Defaults to you" value={bookHostOwner}
                    onChange={event => setBookHostOwner(event.target.value)} />
                </label>
              <div className="crm-form-field">
              <label htmlFor="bk-eyebrow" className="crm-form-label">Label above headline</label>
              <input
                id="bk-eyebrow"
                className="crm-input"
                value={bookEyebrow}
                onChange={(e) => setBookEyebrow(e.target.value)}
              />
            </div><div className="crm-form-field">
              <label htmlFor="bk-cta" className="crm-form-label">Confirm button label</label>
              <input
                id="bk-cta"
                className="crm-input"
                value={bookSubmitLabel}
                onChange={(e) => setBookSubmitLabel(e.target.value)}
              />
            </div></Disclosure>

          </div>
        </SettingsPanel>}
        {mintedBooking && (
          <SidePanel title="Booking address" onClose={() => {setMintedBooking(null);change(section);}}
            footer={<Button variant="secondary" onClick={()=>{setMintedBooking(null);change(section);}}>Done</Button>}>
            <p>{mintedBooking.previewOnly?'Preview only. No booking page was published.':'Copy this address before closing. You cannot retrieve it later.'}</p>
            <dl className="crm-plain-facts">
              <dt>Booking</dt><dd>{mintedBooking.title}</dd>
              <dt>Host</dt><dd>{mintedBooking.host || 'Not known'}</dd>
              <dt>Length</dt><dd>{mintedBooking.durationMinutes ? mintedBooking.durationMinutes + ' minutes' : 'Not known'}</dd>
            </dl>
            <label>Page address<textarea className="crm-textarea" rows={3} readOnly value={mintedBooking.portalUrl} onFocus={event => event.target.select()} /></label>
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
                <CalendarClock size={15} /> <span>{mintedBooking.title}</span>
                {mintedBooking.previewOnly && <span className="crm-pill">Preview snippet</span>}
              </div>
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                <a className="crm-btn crm-btn-sm" href={mintedBooking.portalUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} /> Open hosted page
                </a>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  onClick={() => {
                    setOfferMeeting(true); setBookingHandoffUrl(mintedBooking.portalUrl);
                    setNotice('Booking address added to the form draft.');
                  }}
                >
                  Use on form
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-primary crm-btn-sm"
                  onClick={() => void copyText(`book-${bookingEmbedTab}`, activeBookingSnippet)}
                >
                  {copiedKey === `book-${bookingEmbedTab}` ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === `book-${bookingEmbedTab}` ? 'Copied' : bookingEmbedTab==='direct'?'Copy link':'Copy embed'}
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
                Embed booking page
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={bookingEmbedTab === 'direct'}
                className="crm-chip-toggle"
                data-active={bookingEmbedTab === 'direct' ? 'true' : undefined}
                onClick={() => setBookingEmbedTab('direct')}
              >
                Hosted page
              </button>
            </div>

            <details><summary>For developers</summary><pre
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
            </pre></details>
          </div>
          </SidePanel>
        )}
</>}
{index === 2 && <>
        <form id="form-settings" onSubmit={handleMintEstimator} className="crm-setting-stack" style={{maxWidth:"100%"}}>
          <div className={editingEstimate ? "crm-setting-stack crm-card" : "crm-paired-fields crm-card"}
            style={{alignItems:"start", ...(editingEstimate && {maxWidth:450, gap:10})}}>
            <div className="crm-form-field">
              <label htmlFor="est-title" className="crm-form-label">Headline</label>
              <input
                id="est-title"
                className="crm-input"
                required
                value={estTitle}
                onChange={(e) => setEstTitle(e.target.value)}
              />
            </div>
            {!editingEstimate && estimateOptions}
            <div className="crm-form-field">
              <label htmlFor="est-disc" className="crm-form-label">Discount for yearly billing</label>
              <div className="crm-discount-field"><input
                id="est-disc" placeholder="15" aria-describedby="yearly-limit"
                type="number"
                min={0}
                max={40}
                className="crm-input"
                value={estAnnualDiscount}
                onChange={(e) => setEstAnnualDiscount(e.target.value)}
              /><span aria-hidden="true">%</span></div>
              <small id="yearly-limit">0–40%. Blank uses 15%.</small>
            </div>
            {editingEstimate && <>
              <div className="crm-help" aria-live="polite" style={{display:'flex',justifyContent:'space-between',padding:'12px 16px'}}>
                Effective yearly discount <span style={{color:'var(--ds-foreground)'}}>{discount}%</span>
              </div>
              {discountDiffers && <p role="status" className="crm-help">The effective discount differs from the value you entered.</p>}
              <Button variant={discountDiffers ? 'secondary' : 'ink'} type="submit" disabled={saving || loading || discountDiffers}>{saving?'Saving…':'Publish'}</Button>
              <Button type="button" variant="secondary" onClick={event=>{
                const valid = event.currentTarget.form?.reportValidity();
                if (valid && (discountDiffers || !estAnnualDiscount.trim())) {
                  setEstAnnualDiscount(String(discount));
                  setDirty(true);
                }
                setNotice(valid ? 'Values checked. Nothing was published.' : null);
              }}>Check values</Button>
            </>}
          </div>
          {!editingEstimate && estimateLines}
          <p className="crm-help" style={editingEstimate ? {maxWidth:450} : undefined}>
            Default selection · {(yearly / 100).toLocaleString('en-US', {style:'currency', currency:'USD'})} per year after {discount}% off.
            {' '}Submission creates a draft quote, plan and proposal room. Embeds can record referrals.
          </p>
          {mintedEst && !dirty && <div className="crm-panel-buttons">
            <Button type="button" variant="secondary" onClick={() => void copyText('estimate-link', mintedEst.url)}>
              {copiedKey === 'estimate-link' ? 'Copied' : 'Copy link'}
            </Button>
            <Button type="button" variant="secondary" onClick={() => { setEstimateFormat('iframe'); setShowEstimate(true); }}>Embed</Button>
          </div>}
          <Disclosure summary="More" openOnError>
            {editingEstimate && <div className="crm-setting-stack">
              <div className="crm-paired-fields">{estimateOptions}</div>
              {estimateLines}
            </div>}
            {back}
            {mintedEst && !dirty && <a className="crm-btn" href={mintedEst.url} target="_blank" rel="noreferrer">Open hosted page</a>}
          </Disclosure>
        </form>

        {mintedEst && showEstimate && (
          <SidePanel title="Copy estimate embed" onClose={() => setShowEstimate(false)}>
            <div className="crm-setting-stack">
              <label className="crm-form-field">Estimator<input className="crm-input" readOnly value={estTitle}/></label>
              {mintedEst.previewOnly && <p>Preview only. No page was published.</p>}
              <label className="crm-form-label" htmlFor="estimate-format">Format</label>
              <CrmSelect id="estimate-format" ariaLabel="Format" value={estimateFormat} onChange={setEstimateFormat}
                options={[{value:"iframe",label:"Iframe"},{value:"link",label:"Hosted page"}]}/>
              <label className="crm-form-field">Address<input className="crm-input" readOnly
                value={estimateFormat==="iframe"?mintedEst.embedUrl:mintedEst.url} onFocus={event=>event.target.select()}/></label>
              <small className="crm-help">Copy this address before you close the panel.</small>
              <Button variant="ink" onClick={()=>void copyText("estimate-"+estimateFormat,estimateFormat==="iframe"
                ? buildBookingIframeSnippet(mintedEst.embedUrl,estTitle) : mintedEst.url)}>
                {copiedKey==="estimate-"+estimateFormat?"Copied":estimateFormat==="iframe"?"Copy embed":"Copy link"}
              </Button>
              <Button variant="secondary" onClick={()=>setShowEstimate(false)}>Done</Button>
              {errorMsg && <p role="alert">{errorMsg}</p>}
            </div>
          </SidePanel>
        )}
</>}
{index === 3 && <>
        <form id="form-settings" onSubmit={handleMintTracker} className="crm-setting-stack" style={{maxWidth:760}}>
          <div className="crm-setting-stack">
            <div className="crm-form-field">
              <label htmlFor="trk-name" className="crm-form-label">Website name</label>
              <input
                id="trk-name"
                className="crm-input"
                required
                value={trackerSiteName}
                onChange={(e) => setTrackerSiteName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="trk-origins" className="crm-form-label">Allowed addresses</label>
              <input
                id="trk-origins"
                className="crm-input"
                placeholder="https://acme.com, https://app.acme.com"
                value={trackerOrigins}
                onChange={(e) => setTrackerOrigins(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="trk-paths" className="crm-form-label">Pages that show interest</label>
              <input
                id="trk-paths"
                className="crm-input"
                value={trackerIntentPaths}
                onChange={(e) => setTrackerIntentPaths(e.target.value)}
              />
            </div>
          </div>

          <span className="crm-dim">A visit by a known contact puts a draft on Today. Visits are grouped by account.</span>
          {mintedTracker && !dirty && <>
            <strong className="crm-form-label">For developers</strong>
            <pre style={{whiteSpace:'pre-wrap',background:'var(--ds-subtle)',padding:'1rem'}}>{buildTrackerScriptSnippet(mintedTracker.scriptUrl)}</pre>
            <Button type="button" variant="secondary" className="w-full" onClick={() => setShowTracker(true)}>Check visitor tracking</Button>
          </>}
          <span className="crm-dim">It follows the browser’s “Do not track” setting.</span>
          <div className="crm-form-field">
              <label htmlFor="trk-slug" className="crm-form-label">Short name</label>
              <input
                id="trk-slug" required
                className="crm-input"
                value={trackerSlug.replaceAll('_','-')}
                onChange={(e) => setTrackerSlug(e.target.value)}
              />
            </div>
          <details onInvalidCapture={event => { event.currentTarget.open = true; }}>
            <summary>More</summary>

            {back}
          </details>
        </form>

        {mintedTracker && showTracker && (
          <SidePanel title="Check visitor tracking" onClose={()=>setShowTracker(false)}>
          <div className="crm-setting-stack">
            <label className="crm-form-field">Website<input className="crm-input" readOnly value={mintedTracker.siteName}/></label>
            <label htmlFor="tracker-show">Show</label>
            <CrmSelect id="tracker-show" ariaLabel="Show" value={trackerEmbedTab}
              onChange={value => setTrackerEmbedTab(value as TrackerEmbedTab)}
              options={[{value:'script',label:'Script'},{value:'identify',label:'Identify on login'},{value:'events',label:'Product events'}]}/>
            <div><span>Last test</span>
              <p className="crm-dim">{lastTest ? 'Seen ' + (lastTest.toDateString() === new Date().toDateString()
                ? 'today, ' + lastTest.toLocaleTimeString('en-GB',{hour:'numeric',minute:'2-digit'})
                : lastTest.toLocaleString('en-GB',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'})) : 'Not known'}</p>
            </div>
            <Button variant="secondary" onClick={()=>void copyText('trk-'+trackerEmbedTab, activeTrackerSnippet)}>
              {copiedKey==='trk-'+trackerEmbedTab?'Copied':'Copy snippet'}
            </Button>
            <Button variant="ink" disabled={pingingTracker || mintedTracker.previewOnly} onClick={()=>void handleTestTrackerPing()}>
              {pingingTracker?'Sending…':'Send test event'}
            </Button>
            <details><summary>For developers</summary>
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
            </pre></details>
            <p>Copy the snippet before closing.</p>
            {notice && <p role="status">{notice}</p>}
            {errorMsg && <p role="alert">{errorMsg}</p>}
          </div></SidePanel>
        )}
</>}
{section === 'Buyer pages look' && <>
      <p className="crm-help">Changes apply immediately to active quotes, forms and booking pages.</p>
      <div className="crm-brand-review">
        <form id="form-settings" onSubmit={handleSaveBranding} className="crm-setting-stack">
          <label className="crm-form-field">Name shown
            <input id="br-name" className="crm-input" required value={brandName} onChange={e => setBrandName(e.target.value)} />
          </label>
          <div className="crm-form-field">
            <label htmlFor="br-logo">Logo web address</label>
            <input id="br-logo" className="crm-input" type="url" aria-describedby="br-logo-hint"
              value={brandLogoUrl} onChange={e => setBrandLogoUrl(e.target.value)} />
            <small id="br-logo-hint" className="crm-dim">Optional</small>
          </div>
          <div className="crm-paired-fields">
            <label className="crm-form-field">Accent color
              <input id="br-accent" className="crm-input" placeholder="#1C1917"
                value={brandAccent} onChange={e => setBrandAccent(e.target.value)} />
            </label>
            <label className="crm-form-field">Help email
              <input id="br-email" type="email" className="crm-input"
                value={brandSupportEmail} onChange={e => setBrandSupportEmail(e.target.value)} />
            </label>
          </div>
          <label className="crm-form-field">Line at the bottom
            <input id="br-footer" className="crm-input" value={brandFooter} onChange={e => setBrandFooter(e.target.value)} />
          </label>
        </form>
        <section className="crm-brand-sample" aria-label="As a buyer sees it">
          <span>As a buyer sees it</span>
          {previewMode === 'hosted' && <strong>{brandName.trim() || 'Archway CRM'}</strong>}
          <h2>{String(sample?.title || title)}</h2>
          <div className="crm-input">First name</div>
          <div className="crm-input">Work email</div>
          <span className="crm-sample-action" style={{backgroundColor:/^#[0-9a-f]{6}$/i.test(brandAccent) ? brandAccent : '#0f766e'}}>
            {String(sample?.submit_label || submitLabel)}
          </span>
          {previewMode === 'hosted' && <footer>
            {brandFooter.trim() || brandName.trim() || 'Archway CRM'}
            {brandSupportEmail.trim() && ' · Need help? ' + brandSupportEmail.trim()}
          </footer>}
        </section>
</div></>}
{section === 'Scoring' && <>
        <form id="form-settings" onSubmit={handleSaveGtmRules} className="crm-setting-stack crm-card" style={{maxWidth:450,gap:10}}>
          <h2>Score incoming leads</h2>
          <div className="crm-paired-fields">
            <div className="crm-form-field">
              <label htmlFor="gtm-t1" className="crm-form-label">High score</label>
              <input placeholder="50–99, blank uses 78"
                id="gtm-t1"
                type="number"
                min={50}
                max={99}
                className="crm-input"
                value={tier1MinScore}
                onChange={(e) => setTier1MinScore(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-t2" className="crm-form-label">Medium score</label>
              <input placeholder="20–95, blank uses 58"
                id="gtm-t2"
                type="number"
                min={20}
                max={95}
                className="crm-input"
                value={tier2MinScore}
                onChange={(e) => setTier2MinScore(e.target.value)}
              />
            </div>
          </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-work" className="crm-form-label">Bonus for a company address</label>
              <input placeholder="0–40, blank uses 14"
                id="gtm-work"
                type="number"
                min={0}
                max={40}
                className="crm-input"
                value={workEmailBonus}
                onChange={(e) => setWorkEmailBonus(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-senior" className="crm-form-label">Senior title bonus</label>
              <input placeholder="0–40, blank uses 16"
                id="gtm-senior"
                type="number"
                min={0}
                max={40}
                className="crm-input"
                value={seniorTitleBonus}
                onChange={(e) => setSeniorTitleBonus(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-paths" className="crm-form-label">Key pages</label>
              <input placeholder="up to 12, comma-separated"
                id="gtm-paths"
                className="crm-input"

                value={keyBuyerPathsText}
                onChange={(e) => setKeyBuyerPathsText(e.target.value)}
              />
            </div>
          <div className="crm-help" style={{padding:"12px 16px",display:"grid",gap:12}} aria-live="polite">
            <div style={{display:"flex",justifyContent:"space-between"}}>Effective company bonus <span style={{fontSize:14,color:"var(--ds-foreground)"}}>{companyBonus}</span></div>
            <div style={{display:"flex",justifyContent:"space-between"}}>Effective senior title bonus <span style={{fontSize:14,color:"var(--ds-foreground)"}}>{titleBonus}</span></div>
          </div>
          <label className="crm-checkbox-label">
            <Checkbox
              checked={speedToLeadWebhooks}
              onCheckedChange={checked => { setDirty(true); setSpeedToLeadWebhooks(checked === true); }}
            />
            <span>Send score alerts<small className="crm-dim" style={{display:"block"}}>By Slack or webhook for high-scoring forms and surges in website activity</small></span>
          </label>
          <Button type="submit" variant="ink" disabled={saving || loading}>{saving?'Saving…':'Review scoring'}</Button>
          <div className="crm-help">
            {routingWarning && <div role="status">{routingWarning}</div>}
            <div style={{display:'flex',gap:12,flexWrap:'wrap'}}>
              <span>Tier 1 · {highScore} and above</span>
              <span>Tier 2 · {mediumScore}–{highScore - 1}</span>
              <span>Tier 3 · Below {mediumScore}</span>
            </div>
            <p>High 50–99 (default 78), medium 20–95 (58). Bonuses 0–40 (14 and 16). Up to 12 key pages, comma-separated.</p>
            <span className="crm-dim">Changes apply immediately to forms and website activity. Replies need approval in Today.</span>
          </div>
          <Disclosure ref={scoringOptions} summary="More" openOnError>
            <div>Tier 1 · {speedToLeadWebhooks ? 'Instant alert and reply draft' : 'Reply draft without an alert'}</div>
            <div>Tier 2 · Reply draft with pages viewed or skipped</div>
            <div>Tier 3 · Logged on the account timeline for follow-up</div>

            <div className="crm-form-field">
              <label htmlFor="gtm-budget" className="crm-form-label">Enterprise budget (USD, blank uses $50,000)</label>
              <input
                id="gtm-budget"
                type="number"
                min={0}
                step={0.01}
                className="crm-input"
                value={enterpriseBudgetUsd}
                onChange={(e) => setEnterpriseBudgetUsd(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="gtm-ind" className="crm-form-label">Target industries (up to 20, comma-separated)</label>
              <input
                id="gtm-ind"
                className="crm-input"
                placeholder="saas, ecommerce, agency, fintech"
                value={targetIndustriesText}
                onChange={(e) => setTargetIndustriesText(e.target.value)}
              />
            </div>
          </Disclosure>
        </form>
</>}
    </div>}
    {section === 'Buyer links' && <BuyerLinks onCount={setBuyerCount} />}
    {section === 'Setup' && <>
      <section className="crm-settings-rows">
        <strong id="starter-packs">Starter packs</strong>
        {starterPacks.map(pack => (
          <div key={pack.id}>
            <span>
              {pack.id === 'saas_gtm' ? 'Software sales' : pack.name}
              <small>{pack.installed ? 'Installed · ' : ''}{pack.stage_names.length} stages · {pack.knowledge_paths.length} {pack.knowledge_paths.length === 1 ? 'guide' : 'guides'} · Public form and booking page</small>
              <details><summary>For developers</summary><code>{pack.pipeline_slug}</code></details>
            </span>
            <Button variant="secondary" disabled={installingPackId !== null} onClick={() => void handleInstallStarterPack(pack)}>
              {installingPackId === pack.id ? 'Installing…' : pack.installed ? 'Create new links' : 'Install pack'}
            </Button>
          </div>
        ))}
      </section>
      <GtmGitOpsPanel apiBaseUrl={apiBaseUrl} portalsBaseUrl={portalsBaseUrl} />
    </>}
    {!editing && index < 6 && <details key={section} className="crm-form-tools">
      <summary>More</summary>
      <div className="crm-panel-buttons">
        {section === 'Buyer pages look' && <>
          <label>Pick brand accent color <input type="color"
            value={/^#[0-9a-f]{6}$/i.test(brandAccent) ? brandAccent : '#0f766e'}
            onChange={e => { setBrandAccent(e.target.value); setDirty(true); }} /></label>
          <Button variant="secondary" aria-pressed={previewMode === 'hosted'} onClick={() => setPreviewMode('hosted')}>Hosted page</Button>
          <Button variant="secondary" aria-pressed={previewMode === 'embed'} onClick={() => setPreviewMode('embed')}>Embedded</Button>
        </>}
        {index < 4 && !unavailable && <CrmSelect ariaLabel="Filter by state" value={filter} onChange={setFilter}
          options={['All','Live','Revoked','Expired'].map(value=>({value,label:value==='All'?'All states':value}))}/>}
        {sections.slice(6).map(tool => <Button key={tool} variant="secondary" onClick={() => {
          if (mayLeaveDraft()) change(tool);
        }}>{tool}</Button>)}
      </div>
    </details>}
  </div>;
}
