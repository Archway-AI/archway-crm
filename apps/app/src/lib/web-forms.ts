export type WebFormPresetId = 'saas_demo' | 'agency_inquiry' | 'website_contact' | 'wholesale_intake';

export interface WebFormPreset {
  id: WebFormPresetId;
  label: string;
  tagline: string;
  slug: string;
  eyebrow: string;
  title: string;
  description: string;
  submitLabel: string;
  successMessage: string;
  budgetLabel: string;
  showBudget: boolean;
  showJobTitle: boolean;
  showCompanyWebsite: boolean;
  notesLabel: string;
  notesPlaceholder: string;
  dealTitlePrefix: string;
}

export const WEB_FORM_PRESETS: readonly WebFormPreset[] = [
  {
    id: 'saas_demo',
    label: 'SaaS Demo Request',
    tagline: 'Capture product demo requests with role, expected ACV, and UTM attribution.',
    slug: 'saas_demo_request',
    eyebrow: 'Product Demo',
    title: 'Book a Live Product Demo',
    description:
      'See how our platform fits your workflow. Tell us about your team and an account specialist will follow up with tailored next steps.',
    submitLabel: 'Request Demo',
    successMessage: 'Thanks for requesting a demo. Your account specialist will follow up shortly.',
    budgetLabel: 'Expected Annual Budget / ACV (USD)',
    showBudget: true,
    showJobTitle: true,
    showCompanyWebsite: true,
    notesLabel: 'What are you hoping to solve?',
    notesPlaceholder: 'Team size, current tools, target launch timeline, or security requirements...',
    dealTitlePrefix: 'Demo Request',
  },
  {
    id: 'agency_inquiry',
    label: 'Agency Project Brief',
    tagline: 'Intake client website, brand, or retainer briefs directly into your agency pipeline.',
    slug: 'agency_project_brief',
    eyebrow: 'New Client Brief',
    title: 'Start a Project With Our Team',
    description:
      'Share your goals, timeline, and estimated budget. We review every brief directly and respond within one business day.',
    submitLabel: 'Submit Project Brief',
    successMessage: 'Brief received. Our strategy lead is reviewing your scope and will reply shortly.',
    budgetLabel: 'Estimated Project Budget (USD)',
    showBudget: true,
    showJobTitle: true,
    showCompanyWebsite: true,
    notesLabel: 'Project scope & timeline',
    notesPlaceholder: 'Website redesign, Webflow/Next.js build, GTM retainer, target launch date...',
    dealTitlePrefix: 'Project Brief',
  },
  {
    id: 'website_contact',
    label: 'Website Contact Form',
    tagline: 'Lightweight marketing site contact form without budget friction.',
    slug: 'website_contact',
    eyebrow: 'Contact Us',
    title: 'Talk to Our Team',
    description: 'Have a question about pricing, partnerships, or onboarding? Send us a quick note below.',
    submitLabel: 'Send Message',
    successMessage: 'Message received. Someone from our team will get back to you soon.',
    budgetLabel: 'Estimated Budget (USD)',
    showBudget: false,
    showJobTitle: false,
    showCompanyWebsite: true,
    notesLabel: 'How can we help?',
    notesPlaceholder: 'Tell us what you are working on and the best way to reach you...',
    dealTitlePrefix: 'Website Inquiry',
  },
  {
    id: 'wholesale_intake',
    label: 'B2B Wholesale Intake',
    tagline: 'Partner and wholesale distribution application with volume qualification.',
    slug: 'wholesale_intake',
    eyebrow: 'Partner & Wholesale Intake',
    title: 'Apply for B2B Wholesale & Partnerships',
    description:
      'Share details about your locations and expected order volume. Applications route directly to your regional lead.',
    submitLabel: 'Submit Application',
    successMessage: 'Application received. Your regional wholesale lead will follow up within 2 business hours.',
    budgetLabel: 'Estimated Annual Volume (USD)',
    showBudget: true,
    showJobTitle: false,
    showCompanyWebsite: true,
    notesLabel: 'Additional Notes',
    notesPlaceholder: 'Store locations, preferred delivery cadence, or Net-30 terms...',
    dealTitlePrefix: 'Wholesale Application',
  },
];

export function findWebFormPreset(id: string): WebFormPreset {
  return WEB_FORM_PRESETS.find((p) => p.id === id) ?? WEB_FORM_PRESETS[0]!;
}

export function normalizeFormSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!cleaned) return 'website_lead_form';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `form_${cleaned}`;
  return prefixed.length >= 2 ? prefixed.slice(0, 62) : `${prefixed}_form`;
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseAllowedOrigins(raw: string): string[] {
  const out: string[] = [];
  for (const item of parseCsvList(raw)) {
    try {
      const u = new URL(item.startsWith('http://') || item.startsWith('https://') ? item : `https://${item}`);
      if (u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
        out.push(u.origin);
      }
    } catch {
      // Skip malformed origin entries
    }
  }
  return Array.from(new Set(out));
}

export function buildIframeEmbedSnippet(embedUrl: string, title: string): string {
  const safeTitle = title.replace(/"/g, '&quot;');
  return `<iframe
  src="${embedUrl}"
  title="${safeTitle}"
  loading="lazy"
  style="width:100%;min-height:680px;border:0;border-radius:12px;background:transparent;"
></iframe>`;
}

export function buildBookingIframeSnippet(embedUrl: string, title: string): string {
  const safeTitle = title.replace(/"/g, '&quot;');
  return `<iframe
  src="${embedUrl}"
  title="${safeTitle}"
  loading="lazy"
  style="width:100%;min-height:720px;border:0;border-radius:12px;background:transparent;"
></iframe>`;
}

export function buildTrackerScriptSnippet(scriptUrl: string): string {
  return `<!-- Archway CRM Website & Product Intent SDK (place in <head>) -->
<script src="${scriptUrl}" defer></script>`;
}

export function buildTrackerIdentifySnippet(): string {
  return `// Call after signup, login, or newsletter/form capture to link visitor sessions to CRM records
window.archway?.identify({
  email: user.email,
  first_name: user.firstName,
  last_name: user.lastName,
  company_name: user.companyName,
  domain: user.companyDomain,
  job_title: user.role,
});`;
}

export function buildTrackerSaasEventsSnippet(): string {
  return `// Trigger real-time buying intent alerts & /today agent drafts on key SaaS product milestones
window.archway?.track('trial_activated', { plan: 'growth', seats: 12 });
window.archway?.track('pricing_view', { tier: 'enterprise' });
window.archway?.track('usage_limit_hit', { metric: 'seats', pct: 100 });`;
}

export interface StarterPackCatalogItem {
  id: 'saas_gtm' | 'digital_agency' | 'b2b_wholesale';
  name: string;
  audience: string;
  tagline: string;
  installed: boolean;
  pipeline_slug: string;
  pipeline_name: string;
  stage_names: string[];
  knowledge_paths: string[];
  playbook_slug: string;
  form_slug: string;
  booking_slug: string;
}

export const FALLBACK_STARTER_PACKS: readonly StarterPackCatalogItem[] = [
  {
    id: 'saas_gtm',
    name: 'B2B SaaS GTM',
    audience: 'SaaS Founders & Revenue Teams',
    tagline: '6-stage SaaS pipeline, ICP & MEDDPICC knowledge, instant demo form with booking handoff, and 2-hour SLA automation.',
    installed: false,
    pipeline_slug: 'saas_new_business',
    pipeline_name: 'SaaS New Business',
    stage_names: ['Inbound / MQL', 'Discovery', 'Technical Demo', 'Security & Legal', 'Closed Won', 'Closed Lost'],
    knowledge_paths: ['knowledge/workspace/icp-saas-gtm.md', 'skills/workspace/saas-inbound-qualification.md'],
    playbook_slug: 'saas_demo_fast_track',
    form_slug: 'saas_demo_request',
    booking_slug: 'saas_discovery_call',
  },
  {
    id: 'digital_agency',
    name: 'Digital Agency & Studio',
    audience: 'Web, Brand & Growth Agencies',
    tagline: 'Project & retainer pipeline, scoping guide, embeddable client project brief form with instant scoping call booking.',
    installed: false,
    pipeline_slug: 'agency_projects',
    pipeline_name: 'Client Projects & Retainers',
    stage_names: ['New Brief', 'Discovery & Audit', 'Proposal & Scope', 'SOW & Deposit', 'Closed Won', 'Closed Lost'],
    knowledge_paths: ['knowledge/workspace/agency-scoping-guide.md', 'skills/workspace/agency-brief-triage.md'],
    playbook_slug: 'agency_brief_response_sla',
    form_slug: 'agency_project_brief',
    booking_slug: 'agency_scoping_call',
  },
  {
    id: 'b2b_wholesale',
    name: 'B2B Wholesale & Distribution',
    audience: 'Wholesale, CPG & Supply Chain Teams',
    tagline: 'Sample-to-PO wholesale pipeline, Net-30 credit & MOQ knowledge, partner application portal, and buyer intro booking.',
    installed: false,
    pipeline_slug: 'wholesale_distribution',
    pipeline_name: 'B2B Wholesale & Distribution',
    stage_names: ['Qualification', 'Sample Review', 'Proposal', 'Negotiation', 'Closed Won', 'Closed Lost'],
    knowledge_paths: ['knowledge/workspace/wholesale-terms-icp.md'],
    playbook_slug: 'wholesale_intake_sla',
    form_slug: 'wholesale_intake',
    booking_slug: 'wholesale_intro_call',
  },
];

export function buildHeadlessHtmlSnippet(submitUrl: string, submitLabel: string): string {
  const safeBtn = submitLabel.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<form id="archway-lead-form">
  <input name="first_name" placeholder="First name" required />
  <input name="last_name" placeholder="Last name" />
  <input name="email" type="email" placeholder="Work email" required />
  <input name="company_name" placeholder="Company" />
  <textarea name="notes" placeholder="How can we help?"></textarea>
  <input name="website_hp" style="display:none" tabindex="-1" autocomplete="off" />
  <button type="submit">${safeBtn}</button>
</form>
<script>
document.getElementById('archway-lead-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const params = new URLSearchParams(window.location.search);
  const data = Object.fromEntries(new FormData(e.target).entries());
  const res = await fetch('${submitUrl}', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...data,
      utm_source: params.get('utm_source') || undefined,
      utm_medium: params.get('utm_medium') || undefined,
      utm_campaign: params.get('utm_campaign') || undefined,
      referrer_url: document.referrer || undefined,
      page_url: window.location.href,
    }),
  });
  const json = await res.json();
  if (json.redirect_url) window.location.href = json.redirect_url;
  else if (json.booking_handoff_url) window.location.href = json.booking_handoff_url;
  else if (json.ok) e.target.innerHTML = '<p>' + (json.success_message || 'Thanks! We received your inquiry.') + '</p>';
});
</script>`;
}

export function buildReactEmbedSnippet(submitUrl: string, submitLabel: string): string {
  const safeBtn = submitLabel.replace(/'/g, "\\'");
  return `'use client';
import { useState, type FormEvent } from 'react';

export function ArchwayLeadForm() {
  const [status, setStatus] = useState<'idle' | 'sending' | 'done' | 'error'>('idle');

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setStatus('sending');
    const fd = new FormData(e.currentTarget);
    const params = new URLSearchParams(window.location.search);
    const res = await fetch('${submitUrl}', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        first_name: String(fd.get('first_name') ?? ''),
        last_name: String(fd.get('last_name') ?? '') || undefined,
        email: String(fd.get('email') ?? ''),
        company_name: String(fd.get('company_name') ?? '') || undefined,
        notes: String(fd.get('notes') ?? '') || undefined,
        website_hp: String(fd.get('website_hp') ?? '') || undefined,
        utm_source: params.get('utm_source') || undefined,
        utm_medium: params.get('utm_medium') || undefined,
        utm_campaign: params.get('utm_campaign') || undefined,
        referrer_url: document.referrer || undefined,
        page_url: window.location.href,
      }),
    });
    const json = await res.json();
    if (res.ok && json.ok) {
      if (json.redirect_url) window.location.assign(json.redirect_url);
      else if (json.booking_handoff_url) window.location.assign(json.booking_handoff_url);
      else setStatus('done');
    } else {
      setStatus('error');
    }
  }

  if (status === 'done') return <p>Thanks! Our team will be in touch shortly.</p>;
  return (
    <form onSubmit={onSubmit} className="grid gap-3">
      <input name="first_name" placeholder="First name" required />
      <input name="last_name" placeholder="Last name" />
      <input name="email" type="email" placeholder="Work email" required />
      <input name="company_name" placeholder="Company" />
      <textarea name="notes" placeholder="How can we help?" />
      <input name="website_hp" hidden tabIndex={-1} autoComplete="off" />
      <button type="submit" disabled={status === 'sending'}>
        {status === 'sending' ? 'Sending...' : '${safeBtn}'}
      </button>
    </form>
  );
}`;
}
