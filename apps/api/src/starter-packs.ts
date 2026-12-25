import type { CreatePipelineRequest, UpsertPlaybookRuleInput } from '@archwayai/crm-contracts';

export type StarterPackId = 'saas_gtm' | 'digital_agency' | 'b2b_wholesale';

export interface StarterPackKnowledgeDoc {
  path: string;
  title: string;
  tldr: string;
  content_markdown: string;
}

export interface StarterPackDefinition {
  id: StarterPackId;
  name: string;
  audience: string;
  tagline: string;
  pipeline: CreatePipelineRequest;
  knowledge_files: StarterPackKnowledgeDoc[];
  playbook: UpsertPlaybookRuleInput;
  lead_form: {
    slug: string;
    config: Record<string, unknown>;
  };
  booking_link: {
    slug: string;
    config: Record<string, unknown>;
  };
}

export const WORKSPACE_STARTER_PACKS: readonly StarterPackDefinition[] = [
  {
    id: 'saas_gtm',
    name: 'B2B SaaS GTM',
    audience: 'SaaS Founders & Revenue Teams',
    tagline: '6-stage SaaS pipeline, ICP & MEDDPICC knowledge, instant demo form with booking handoff, and 2-hour SLA automation.',
    pipeline: {
      slug: 'saas_new_business',
      name: 'SaaS New Business',
      description: 'Inbound demo, technical evaluation, security review, and annual subscription close workflow.',
      currency: 'USD',
      is_default: false,
      stages: [
        { slug: 'inbound_mql', name: 'Inbound / MQL', position: 1, probability_bps: 1500, stage_category: 'open', rotting_days: 7 },
        { slug: 'discovery', name: 'Discovery', position: 2, probability_bps: 3000, stage_category: 'open', rotting_days: 10 },
        { slug: 'technical_demo', name: 'Technical Demo', position: 3, probability_bps: 5000, stage_category: 'open', rotting_days: 14 },
        {
          slug: 'security_legal',
          name: 'Security & Legal',
          position: 4,
          probability_bps: 7500,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate: {
            required_fields: ['amount_cents', 'close_date'],
            required_link_roles: ['champion'],
            requires_approval: false,
            rules: [],
          },
        },
        { slug: 'closed_won', name: 'Closed Won', position: 5, probability_bps: 10000, stage_category: 'won' },
        { slug: 'closed_lost', name: 'Closed Lost', position: 6, probability_bps: 0, stage_category: 'lost' },
      ],
    },
    knowledge_files: [
      {
        path: 'knowledge/workspace/icp-saas-gtm.md',
        title: 'B2B SaaS ICP & Qualification Rubric',
        tldr: 'Target ACV tiers, buying committee roles, and MEDDPICC qualification signals for SaaS demos.',
        content_markdown: `# B2B SaaS ICP & Qualification Rubric

## Target Segments
- **Growth ($12k - $48k ARR)**: Seed to Series B teams (15-150 seats) replacing spreadsheets or legacy CRMs.
- **Mid-Market & Enterprise ($48k+ ARR)**: Multi-team revenue orgs requiring SSO, RBAC, SOC 2 review, and audit trails.

## Priority Qualification Signals
1. Work email on an active company domain (not consumer freemail).
2. Buying authority or champion title (Founder, VP, Head of Sales/RevOps/Growth, CTO, Director).
3. Concrete rollout window (Q1/Q2 target, renewal displacement, or compliance deadline).
4. Multi-threaded stakeholders (Economic Buyer + Technical Evaluator + Champion).

## Response SLA
- Grade A leads: reply within 15 minutes with a direct calendar link and tailored workflow preview.
- Grade B leads: reply within 2 business hours with 2 discovery questions and demo link.
`,
      },
      {
        path: 'skills/workspace/saas-inbound-qualification.md',
        title: 'SaaS Inbound Demo Qualification Skill',
        tldr: 'Standard workflow for enriching, grading, and drafting first replies for inbound SaaS demo requests.',
        content_markdown: `# SaaS Inbound Demo Qualification Skill

When a new website demo lead arrives:
1. Verify domain, firmographics, and existing account ownership to avoid duplicates.
2. Assign ICP grade (A/B/C) based on role seniority, expected ACV, and stated use case.
3. Draft a concise, high-signal first reply acknowledging their specific problem statement and offering immediate demo scheduling.
4. Queue the draft onto /today so the account owner can approve or send with one click.
`,
      },
    ],
    playbook: {
      slug: 'saas_demo_fast_track',
      name: 'SaaS Demo 2-Hour SLA Prep',
      trigger_event: 'crm_lead_routed',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [
        {
          type: 'create_task',
          title: 'Review AI qualification brief & send personalized SaaS demo follow-up',
          priority: 'high',
          due_in_hours: 2,
        },
      ],
    },
    lead_form: {
      slug: 'saas_demo_request',
      config: {
        preset: 'saas_demo',
        eyebrow: 'Product Demo',
        title: 'Book a Live Product Demo',
        description: 'See how our platform fits your workflow. Share a few details and pick a time immediately on the next step.',
        submit_label: 'Request Demo',
        success_message: 'Demo request received! Pick a time on our live calendar below to lock in your walkthrough.',
        budget_label: 'Expected Annual Budget / ACV (USD)',
        show_budget: true,
        show_job_title: true,
        show_company_website: true,
        notes_label: 'What are you hoping to solve?',
        notes_placeholder: 'Team size, current tools, target launch timeline, or security requirements...',
        deal_title_prefix: 'Demo Request',
        pipeline_slug: 'saas_new_business',
        auto_qualify: true,
        auto_enrich: true,
      },
    },
    booking_link: {
      slug: 'saas_discovery_call',
      config: {
        eyebrow: '30-Minute Live Walkthrough',
        title: 'Book Your Product Demo',
        description: 'Choose an open slot below for a tailored walkthrough of workflows, integrations, and pricing.',
        duration_minutes: 30,
        submit_label: 'Confirm Product Demo',
        notes_placeholder: 'Team size, stack integrations, or goals for the demo...',
      },
    },
  },
  {
    id: 'digital_agency',
    name: 'Digital Agency & Studio',
    audience: 'Web, Brand & Growth Agencies',
    tagline: 'Project & retainer pipeline, scoping guide, embeddable client project brief form with instant scoping call booking.',
    pipeline: {
      slug: 'agency_projects',
      name: 'Client Projects & Retainers',
      description: 'Inbound client briefs, discovery audits, scoping proposals, SOW signatures, and retainers.',
      currency: 'USD',
      is_default: false,
      stages: [
        { slug: 'new_brief', name: 'New Brief', position: 1, probability_bps: 2000, stage_category: 'open', rotting_days: 5 },
        { slug: 'discovery_audit', name: 'Discovery & Audit', position: 2, probability_bps: 4000, stage_category: 'open', rotting_days: 10 },
        {
          slug: 'proposal_scope',
          name: 'Proposal & Scope',
          position: 3,
          probability_bps: 6500,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate: {
            required_fields: ['amount_cents'],
            required_link_roles: [],
            requires_approval: false,
            rules: [],
          },
        },
        { slug: 'sow_deposit', name: 'SOW & Deposit', position: 4, probability_bps: 8500, stage_category: 'open', rotting_days: 10 },
        { slug: 'closed_won', name: 'Closed Won', position: 5, probability_bps: 10000, stage_category: 'won' },
        { slug: 'closed_lost', name: 'Closed Lost', position: 6, probability_bps: 0, stage_category: 'lost' },
      ],
    },
    knowledge_files: [
      {
        path: 'knowledge/workspace/agency-scoping-guide.md',
        title: 'Agency Scoping, Pricing & Retainer Tiers',
        tldr: 'Standard budget bands for website builds, brand systems, and monthly GTM retainers.',
        content_markdown: `# Agency Scoping, Pricing & Retainer Tiers

## Core Engagement Bands
- **Sprint / Landing Page ($8k - $20k)**: 2-4 week turnaround, conversion architecture, Webflow/Framer/Next.js build.
- **Full Website & Brand System ($25k - $75k)**: Positioning, design system, CMS architecture, analytics & CRM capture.
- **Ongoing Growth & Engineering Retainer ($6k - $20k/mo)**: Dedicated design + dev velocity, CRO experiments, GTM automation.

## Discovery Checklist
1. Target launch date and hard external events (fundraise, conference, product launch).
2. Decision maker and internal content/engineering owners.
3. Existing stack (Webflow, Next.js, Shopify, HubSpot/Archway CRM) and migration constraints.
`,
      },
      {
        path: 'skills/workspace/agency-brief-triage.md',
        title: 'Client Brief Triage & Scoping Skill',
        tldr: 'Summarize incoming agency client briefs, estimate tier fit, and prepare scoping questions.',
        content_markdown: `# Client Brief Triage & Scoping Skill

For every incoming client brief:
1. Extract website domain, desired deliverables, target timeline, and stated budget band.
2. Flag budget-to-scope alignment and suggest the matching engagement tier.
3. Draft a warm, consultative reply confirming receipt and inviting them to book a 30-minute scoping call.
`,
      },
    ],
    playbook: {
      slug: 'agency_brief_response_sla',
      name: 'Agency Brief Same-Day Review',
      trigger_event: 'crm_lead_routed',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [
        {
          type: 'create_task',
          title: 'Audit client website, review project brief, and confirm scoping call',
          priority: 'high',
          due_in_hours: 4,
        },
      ],
    },
    lead_form: {
      slug: 'agency_project_brief',
      config: {
        preset: 'agency_inquiry',
        eyebrow: 'New Client Brief',
        title: 'Start a Project With Our Team',
        description: 'Share your goals, timeline, and estimated budget. After submitting, you can book a 30-minute scoping call right away.',
        submit_label: 'Submit Project Brief',
        success_message: 'Project brief received! Reserve a 30-minute scoping call below so we can walk through your goals.',
        budget_label: 'Estimated Project Budget (USD)',
        show_budget: true,
        show_job_title: true,
        show_company_website: true,
        notes_label: 'Project scope & timeline',
        notes_placeholder: 'Website redesign, Webflow/Next.js build, brand identity, GTM retainer, target launch date...',
        deal_title_prefix: 'Project Brief',
        pipeline_slug: 'agency_projects',
        auto_qualify: true,
        auto_enrich: true,
      },
    },
    booking_link: {
      slug: 'agency_scoping_call',
      config: {
        eyebrow: '30-Minute Project Scoping',
        title: 'Book a Client Scoping Call',
        description: 'Pick a time to discuss deliverables, timeline, budget range, and how our team can help you ship.',
        duration_minutes: 30,
        submit_label: 'Confirm Scoping Call',
        notes_placeholder: 'Links to current website, Figma/deck, or target launch date...',
      },
    },
  },
  {
    id: 'b2b_wholesale',
    name: 'B2B Wholesale & Distribution',
    audience: 'Wholesale, CPG & Supply Chain Teams',
    tagline: 'Sample-to-PO wholesale pipeline, Net-30 credit & MOQ knowledge, partner application portal, and buyer intro booking.',
    pipeline: {
      slug: 'wholesale_distribution',
      name: 'B2B Wholesale & Distribution',
      description: 'Partner qualification, sample fulfillment, tiered quote review, and recurring PO settlement.',
      currency: 'USD',
      is_default: false,
      stages: [
        { slug: 'qualification', name: 'Qualification', position: 1, probability_bps: 1500, stage_category: 'open', rotting_days: 10 },
        { slug: 'sample_review', name: 'Sample Review', position: 2, probability_bps: 3500, stage_category: 'open', rotting_days: 14 },
        {
          slug: 'proposal',
          name: 'Proposal',
          position: 3,
          probability_bps: 6000,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate: {
            required_fields: ['amount_cents'],
            required_link_roles: ['champion'],
            requires_approval: false,
            rules: [],
          },
        },
        {
          slug: 'negotiation',
          name: 'Negotiation',
          position: 4,
          probability_bps: 8500,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate: {
            required_fields: ['amount_cents', 'close_date'],
            required_link_roles: ['champion'],
            requires_approval: true,
            rules: [],
          },
        },
        { slug: 'closed_won', name: 'Closed Won', position: 5, probability_bps: 10000, stage_category: 'won' },
        { slug: 'closed_lost', name: 'Closed Lost', position: 6, probability_bps: 0, stage_category: 'lost' },
      ],
    },
    knowledge_files: [
      {
        path: 'knowledge/workspace/wholesale-terms-icp.md',
        title: 'Wholesale Volume Tiers & Net-30 Terms',
        tldr: 'MOQ pallets, regional freight guidelines, and Net-30 credit approval thresholds.',
        content_markdown: `# Wholesale Volume Tiers & Net-30 Terms

## Volume Discount Schedule
- **10+ pallets / quarter**: 5% volume tier discount.
- **25+ pallets / quarter**: 10% volume tier discount + priority cold-chain dispatch.

## Credit & Approval Guardrails
- Standard first order: prepaid ACH/card or 50% deposit.
- Net-30 terms above $40,000 require Finance approval via Action Ledger warrant.
`,
      },
    ],
    playbook: {
      slug: 'wholesale_intake_sla',
      name: 'Wholesale Partner Vetting SLA',
      trigger_event: 'crm_lead_routed',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [
        {
          type: 'create_task',
          title: 'Verify retail locations, send sample kit options, and confirm wholesale intro call',
          priority: 'high',
          due_in_hours: 4,
        },
      ],
    },
    lead_form: {
      slug: 'wholesale_intake',
      config: {
        preset: 'wholesale_intake',
        eyebrow: 'Partner & Wholesale Intake',
        title: 'Apply for B2B Wholesale & Partnerships',
        description: 'Share details about your locations and expected order volume. Applications route directly to your regional lead.',
        submit_label: 'Submit Application',
        success_message: 'Wholesale application received! Pick a time below for a quick intro with your regional lead.',
        budget_label: 'Estimated Annual Volume (USD)',
        show_budget: true,
        show_job_title: false,
        show_company_website: true,
        notes_label: 'Additional Notes',
        notes_placeholder: 'Store locations, preferred delivery cadence, or Net-30 terms...',
        deal_title_prefix: 'Wholesale Application',
        pipeline_slug: 'wholesale_distribution',
        auto_qualify: true,
        auto_enrich: true,
      },
    },
    booking_link: {
      slug: 'wholesale_intro_call',
      config: {
        eyebrow: '30-Minute Partner Intro',
        title: 'Book a Wholesale Intro Call',
        description: 'Choose an open slot to review SKU catalog tiers, samples, and regional fulfillment terms.',
        duration_minutes: 30,
        submit_label: 'Confirm Intro Call',
        notes_placeholder: 'SKU categories, store count, or target launch date...',
      },
    },
  },
];

export function findStarterPack(id: string): StarterPackDefinition | null {
  return WORKSPACE_STARTER_PACKS.find((p) => p.id === id) ?? null;
}

import type { GtmScoringPolicy } from '@archwayai/crm-contracts';

const FREEMAIL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
  'proton.me',
  'aol.com',
]);

const SENIOR_TITLE_REGEX = /\b(ceo|cto|cfo|cro|cmo|coo|founder|co-founder|vp|vice president|head of|director|partner|managing|owner|chief)\b/i;
const HIGH_INTENT_NOTES_REGEX = /\b(demo|pricing|budget|timeline|launch|q[1-4]|soc\s*2|security|migrat|redesign|retainer|urgent|rollout|seats|contract|sow|rfp)\b/i;

export interface WebLeadQualificationResult {
  grade: 'A' | 'B' | 'C';
  gtmTier: 'tier_1' | 'tier_2' | 'tier_3';
  score: number;
  confidenceBps: number;
  signals: string[];
  selfReportedBucket: string | null;
  rationale: string;
  draftSubject: string;
  draftReplyText: string;
  slackAlertText: string;
}

export function normalizeSelfReportedSource(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim().toLowerCase();
  if (/\b(youtube|yt|video|walkthrough)\b/.test(s)) return 'YouTube';
  if (/\b(twitter|x\.com|\bx\b|tweet)\b/.test(s)) return 'X / Twitter';
  if (/\b(chatgpt|claude|perplexity|gemini|mcp|ai search|llm|openai|anthropic)\b/.test(s)) return 'AI Search / MCP';
  if (/\b(linkedin|li)\b/.test(s)) return 'LinkedIn';
  if (/\b(refer|friend|colleague|investor|founder|agency|word of mouth|intro)\b/.test(s)) return 'Referral';
  if (/\b(podcast|slack|discord|community|newsletter|substack|hacker news|hn|reddit)\b/.test(s)) return 'Community / Podcast';
  if (/\b(github|open source|oss|npm|repo)\b/.test(s)) return 'GitHub / OSS';
  if (/\b(google|bing|search|seo|blog)\b/.test(s)) return 'Search / Organic';
  return 'Other';
}

export function computeWebLeadQualification(input: {
  firstName: string;
  lastName?: string;
  email: string;
  companyName: string;
  domain?: string;
  title?: string;
  industry?: string;
  estimatedAnnualCents?: number;
  notes?: string;
  heardAboutUs?: string;
  utmSource?: string;
  utmCampaign?: string;
  formTitle?: string;
  assignedOwnerId: string;
  bookingUrl?: string | null;
  scoringPolicy?: Partial<GtmScoringPolicy> | null;
}): WebLeadQualificationResult {
  const tier1Min = input.scoringPolicy?.tier1_min_score ?? 78;
  const tier2Min = input.scoringPolicy?.tier2_min_score ?? 58;
  const workEmailBonus = input.scoringPolicy?.work_email_bonus ?? 14;
  const seniorTitleBonus = input.scoringPolicy?.senior_title_bonus ?? 16;
  const enterpriseBudgetCents = input.scoringPolicy?.enterprise_budget_cents ?? 5_000_000;
  const enterpriseBudgetBonus = input.scoringPolicy?.enterprise_budget_bonus ?? 18;
  const targetIndustries = (input.scoringPolicy?.target_industries ?? ['saas', 'software', 'ecommerce', 'agency', 'fintech'])
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const targetIndustryBonus = input.scoringPolicy?.target_industry_bonus ?? 10;

  let score = 46;
  const signals: string[] = [];

  const emailDomain = (input.email.split('@')[1] ?? '').trim().toLowerCase();
  const hasWorkEmail = Boolean(emailDomain && !FREEMAIL_DOMAINS.has(emailDomain));
  if (hasWorkEmail) {
    score += workEmailBonus;
    signals.push(`Verified corporate domain (${emailDomain})`);
  } else {
    signals.push('Personal email domain (verify company fit)');
  }

  if (input.domain?.trim()) {
    score += 4;
  }

  if (input.industry?.trim()) {
    const indLower = input.industry.trim().toLowerCase();
    if (targetIndustries.some((t) => indLower.includes(t) || t.includes(indLower))) {
      score += targetIndustryBonus;
      signals.push(`Target ICP industry (${input.industry.trim()})`);
    }
  }

  if (input.title?.trim()) {
    if (SENIOR_TITLE_REGEX.test(input.title)) {
      score += seniorTitleBonus;
      signals.push(`Senior decision-maker role (${input.title.trim()})`);
    } else {
      score += Math.min(6, seniorTitleBonus);
      signals.push(`Role provided (${input.title.trim()})`);
    }
  }

  const annualCents = Number(input.estimatedAnnualCents ?? 0);
  if (enterpriseBudgetCents > 0 && annualCents >= enterpriseBudgetCents) {
    score += enterpriseBudgetBonus;
    signals.push(`Enterprise budget tier ($${Math.round(annualCents / 100).toLocaleString()})`);
  } else if (annualCents >= Math.max(1_000_000, Math.round(enterpriseBudgetCents * 0.3))) {
    score += Math.min(12, enterpriseBudgetBonus);
    signals.push(`Growth budget tier ($${Math.round(annualCents / 100).toLocaleString()})`);
  } else if (annualCents > 0) {
    score += 6;
    signals.push(`Stated budget ($${Math.round(annualCents / 100).toLocaleString()})`);
  }

  if (input.notes?.trim()) {
    if (HIGH_INTENT_NOTES_REGEX.test(input.notes)) {
      score += 12;
      signals.push('High buying intent signals in inquiry notes');
    } else if (input.notes.trim().length >= 25) {
      score += 6;
      signals.push('Detailed project context provided');
    }
  }

  const selfReportedBucket = normalizeSelfReportedSource(input.heardAboutUs);
  if (input.heardAboutUs?.trim()) {
    signals.push(`Self-reported source: ${selfReportedBucket ?? 'Other'} ("${input.heardAboutUs.trim().slice(0, 60)}")`);
  }

  if (input.utmSource?.trim()) {
    signals.push(`Attributed channel (${input.utmSource.trim()}${input.utmCampaign ? ` / ${input.utmCampaign.trim()}` : ''})`);
  }

  score = Math.max(20, Math.min(98, score));
  const grade: 'A' | 'B' | 'C' = score >= tier1Min ? 'A' : score >= tier2Min ? 'B' : 'C';
  const gtmTier: 'tier_1' | 'tier_2' | 'tier_3' = score >= tier1Min ? 'tier_1' : score >= tier2Min ? 'tier_2' : 'tier_3';
  const confidenceBps = Math.min(9600, Math.max(6200, Math.round(score * 96)));

  const formContext = input.formTitle?.trim() || 'your inquiry';
  const notesPreview = input.notes?.trim()
    ? ` I saw your note about "${input.notes.trim().slice(0, 140)}${input.notes.trim().length > 140 ? '...' : ''}" and already pulled together a few tailored ideas.`
    : '';
  const bookingLine = input.bookingUrl
    ? `\n\nIf you have not picked a time yet, you can grab any open 30-minute window directly here: ${input.bookingUrl}`
    : `\n\nWould you have 20-30 minutes tomorrow or later this week to walk through next steps?`;

  const draftSubject = `Re: ${formContext} — ${input.companyName}`;
  const draftReplyText = `Hi ${input.firstName},\n\nThanks for reaching out regarding ${input.companyName}.${notesPreview}${bookingLine}\n\nBest,\n${input.assignedOwnerId}`;

  const tierLabel = gtmTier === 'tier_1' ? 'Tier 1' : gtmTier === 'tier_2' ? 'Tier 2' : 'Tier 3';
  const rationale = `${tierLabel} · Grade ${grade} (${score}/100) inbound website lead for ${input.companyName}. ${signals.join(' · ')}.`;
  const slackAlertText = [
    `Speed-to-Lead (${tierLabel}, ${score}/100): ${input.firstName}${input.lastName ? ` ${input.lastName}` : ''} at ${input.companyName}`,
    `Owner: ${input.assignedOwnerId} | Form: ${formContext}${selfReportedBucket ? ` | Heard via: ${selfReportedBucket}` : ''}`,
    `Signals: ${signals.slice(0, 4).join(' · ')}`,
    'Draft reply queued on /today for human approval.',
  ].join('\n');

  return {
    grade,
    gtmTier,
    score,
    confidenceBps,
    signals,
    selfReportedBucket,
    rationale,
    draftSubject,
    draftReplyText,
    slackAlertText,
  };
}
