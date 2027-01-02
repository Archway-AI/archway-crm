// Realistic fallback dataset used only when CRM_API_URL is unset (standalone UI preview).
// Every screen automatically serves live Postgres 18 data when CRM_API_URL responds.

export const DEMO_OWNERS = {
  alice: { owner_id: 'alice', owner_name: 'Alice Park' },
  marcus: { owner_id: 'marcus', owner_name: 'Marcus Lee' },
} as const;

const additionalAccounts = [
  { company: 'Reed', first: 'Ari', last: 'Shaw', title: 'First order', stage: 'qualification', chance: 1500, amount: 540_000, subject: 'Sample delivery' },
  { company: 'Juniper Table', first: 'Noor', last: 'Rahman', title: 'Plates for three restaurants', stage: 'sample_review', chance: 3500, amount: 1_160_000, subject: 'How did the samples arrive?' },
  { company: 'Cove & Elm', first: 'Lea', last: 'Ortiz', title: 'Spring range', stage: 'proposal', chance: 6000, amount: 4_796_000, subject: 'Quote for the spring range' },
  { company: 'Alder Books', first: 'Kit', last: 'Yu', title: 'New café', stage: 'qualification', chance: 1500, amount: 310_000, subject: 'Opening dates' },
  { company: 'Fieldstone Regional Hospitality Collective', first: 'Samira', last: 'Al-Mansour', title: 'Breakfast service across the regional properties', stage: 'negotiation', chance: 8500, amount: 6_810_000, subject: 'Regional delivery schedule' },
];

function additionalId(kind: 'company' | 'person' | 'deal', index: number) {
  const group = { company: 1, person: 2, deal: 3 }[kind];
  return `01944444-${group}000-7000-8000-${String(index + 4).padStart(12, '0')}`;
}

export const DEMO_COMPANIES: Array<Record<string, unknown>> = [
  {
    id: '01944444-1000-7000-8000-000000000001',
    name: 'Northstar Roasters',
    owner_since: '2026-11-02',
    last_contact_kind: 'Help Desk',
    last_contacted_at: '2026-12-21T12:00:00Z',
    domain_norm: 'example.com',
    industry: 'Specialty Beverage',
    arr_cents: 420_000_00,
    currency: 'USD',
    ...DEMO_OWNERS.alice,
    lifecycle_stage: 'prospect',
    custom_fields: { origin_bucket: 'linkedin_post_engager', gtm_motion_lane: 'HIGH', gtm_promoted: true },
    created_at: '2026-11-01T14:00:00Z',
  },
  {
    id: '01944444-1000-7000-8000-000000000002',
    name: 'Pacific Craft Grocers',
    domain_norm: 'pacificcraft.co',
    industry: 'Regional Retail',
    arr_cents: 1_150_000_00,
    currency: 'USD',
    ...DEMO_OWNERS.alice,
    lifecycle_stage: 'customer',
    custom_fields: { origin_bucket: 'pricing_estimator', gtm_motion_lane: 'HIGH' },
    created_at: '2026-10-12T09:30:00Z',
  },
  {
    id: '01944444-1000-7000-8000-000000000003',
    name: 'Harborline Hospitality',
    domain_norm: 'harborline.io',
    industry: 'Hospitality',
    arr_cents: 680_000_00,
    currency: 'USD',
    ...DEMO_OWNERS.marcus,
    lifecycle_stage: 'prospect',
    custom_fields: { origin_bucket: 'website_form', gtm_motion_lane: 'MID' },
    created_at: '2026-11-28T16:15:00Z',
  },
  ...additionalAccounts.map((account, index) => ({
    id: additionalId('company', index),
    name: account.company,
    domain_norm: `sample-${index + 4}.example.test`,
    industry: 'Hospitality',
    currency: 'USD',
    ...DEMO_OWNERS[index % 2 ? 'alice' : 'marcus'],
    lifecycle_stage: index % 2 ? 'customer' : 'prospect',
    created_at: '2026-12-02T10:00:00Z',
  })),
];

export const DEMO_PEOPLE: Array<Record<string, unknown>> = [
  {
    id: '01944444-2000-7000-8000-000000000001',
    first_name: 'Maya',
    last_name: 'Chen',
    primary_email_norm: 'maya@example.com',
    title: 'VP of Wholesale Buying',
    company_id: '01944444-1000-7000-8000-000000000001',
    company_name: DEMO_COMPANIES[0]?.name,
    ...DEMO_OWNERS.alice,
    relationship_score: 86,
    owner_since: '2026-11-02',
    last_contact_kind: 'email',
    consent_state: 'granted',
    custom_fields: { origin_bucket: 'linkedin_post_engager', gtm_motion_lane: 'HIGH', gtm_promoted: true },
    last_contacted_at: '2026-12-21T18:10:00Z',
    created_at: '2026-11-01T14:10:00Z',
  },
  {
    id: '01944444-2000-7000-8000-000000000002',
    first_name: 'Devon',
    last_name: 'Patel',
    primary_email_norm: 'devon@pacificcraft.co',
    title: 'Director of Merchandising',
    company_id: '01944444-1000-7000-8000-000000000002',
    company_name: DEMO_COMPANIES[1]?.name,
    ...DEMO_OWNERS.alice,
    relationship_score: 74,
    consent_state: 'granted',
    custom_fields: { origin_bucket: 'website_form', gtm_motion_lane: 'MID' },
    last_contacted_at: '2026-12-19T15:00:00Z',
    created_at: '2026-10-12T10:00:00Z',
  },
  {
    id: '01944444-2000-7000-8000-000000000003',
    first_name: 'Elena',
    last_name: 'Kovacs',
    primary_email_norm: 'elena@harborline.io',
    title: 'Head of Procurement',
    company_id: '01944444-1000-7000-8000-000000000003',
    company_name: DEMO_COMPANIES[2]?.name,
    ...DEMO_OWNERS.marcus,
    relationship_score: 48,
    consent_state: 'granted',
    custom_fields: { origin_bucket: 'cold_outbound', gtm_motion_lane: 'LOW' },
    last_contacted_at: '2026-12-08T11:30:00Z',
    created_at: '2026-11-28T16:20:00Z',
  },
  ...additionalAccounts.map((account, index) => ({
    id: additionalId('person', index),
    first_name: account.first,
    last_name: account.last,
    primary_email_norm: `${account.first.toLowerCase()}@sample-${index + 4}.example.test`,
    title: 'Buyer',
    company_id: additionalId('company', index),
    company_name: account.company,
    ...DEMO_OWNERS[index % 2 ? 'alice' : 'marcus'],
    consent_state: index % 2 ? 'granted' : 'unknown',
    last_contacted_at: '2026-12-18T10:00:00Z',
    created_at: '2026-12-02T10:00:00Z',
  })),
];

export const DEMO_DEALS: Array<Record<string, unknown>> = [
  {
    id: '01944444-3000-7000-8000-000000000001',
    title: 'Northstar Q1 Regional Wholesale Rollout',
    pipeline_slug: 'wholesale',
    stage_slug: 'proposal',
    status: 'open',
    amount_cents: 4_800_000,
    currency: 'USD',
    probability_bps: 6000,
    weighted_cents: 2_880_000,
    close_date: '2026-12-30',
    company_id: '01944444-1000-7000-8000-000000000001',
    company_name: 'Northstar Roasters',
    primary_person_id: '01944444-2000-7000-8000-000000000001',
    ...DEMO_OWNERS.alice,
    days_in_stage: 5,
    rotting_days: 14,
    is_rotting: false,
    linked_count: 2,
    stage_entered_at: '2026-12-17T10:00:00Z',
    created_at: '2026-11-04T09:00:00Z',
  },
  {
    id: '01944444-3000-7000-8000-000000000002',
    custom_fields: { origin_bucket: 'referral', next_step: 'Call the buyer' },
    title: 'Pacific Craft 2027 Annual Private Label Renewal',
    pipeline_slug: 'wholesale',
    stage_slug: 'negotiation',
    status: 'open',
    amount_cents: 12_500_000,
    currency: 'USD',
    probability_bps: 8500,
    weighted_cents: 10_625_000,
    close_date: '2026-12-28',
    company_id: '01944444-1000-7000-8000-000000000002',
    company_name: 'Pacific Craft Grocers',
    primary_person_id: '01944444-2000-7000-8000-000000000002',
    ...DEMO_OWNERS.alice,
    days_in_stage: 19,
    is_rotting: true,
    linked_count: 3,
    stage_entered_at: '2026-12-03T10:00:00Z',
    created_at: '2026-10-20T09:00:00Z',
  },
  {
    id: '01944444-3000-7000-8000-000000000003',
    title: 'Harborline 14-Property Cold Brew Pilot',
    pipeline_slug: 'wholesale',
    stage_slug: 'sample_review',
    status: 'open',
    amount_cents: 3_200_000,
    currency: 'USD',
    probability_bps: 3500,
    weighted_cents: 1_120_000,
    close_date: '2027-01-22',
    company_id: '01944444-1000-7000-8000-000000000003',
    company_name: 'Harborline Hospitality',
    primary_person_id: '01944444-2000-7000-8000-000000000003',
    ...DEMO_OWNERS.marcus,
    days_in_stage: 11,
    is_rotting: false,
    linked_count: 1,
    stage_entered_at: '2026-12-11T10:00:00Z',
    created_at: '2026-12-01T14:00:00Z',
  },
  ...additionalAccounts.map((account, index) => ({
    id: additionalId('deal', index),
    title: account.title,
    pipeline_slug: 'wholesale',
    stage_slug: account.stage,
    status: 'open',
    amount_cents: account.amount,
    currency: index === 3 ? 'GBP' : 'USD',
    probability_bps: account.chance,
    weighted_cents: Math.round(account.amount * account.chance / 10000),
    close_date: '2027-01-20',
    company_id: additionalId('company', index),
    company_name: account.company,
    primary_person_id: additionalId('person', index),
    primary_person_name: `${account.first} ${account.last}`,
    ...DEMO_OWNERS[index % 2 ? 'alice' : 'marcus'],
    custom_fields: {next_step: index === 4 ? 'Confirm the delivery schedule and the purchase quantities for each property' : 'Contact the buyer'},
    days_in_stage: index + 1,
    is_rotting: false,
    linked_count: 1,
    stage_entered_at: '2026-12-18T10:00:00Z',
    created_at: '2026-12-02T10:00:00Z',
  })),
];

export const DEMO_ADDITIONAL_THREADS = DEMO_DEALS.slice(1).map((deal, index) => {
  const person = DEMO_PEOPLE[index + 1];
  const subject = additionalAccounts[index - 2]?.subject ?? ['Delivery dates', 'Samples for the pilot'][index];
  const occurredAt = '2026-12-20T10:00:00Z';
  const direction = index % 2 ? 'outbound' : 'inbound';
  return {
    thread_key: `deal:${deal.id}`,
    object_slug: 'deal',
    record_id: deal.id,
    record_title: `${person?.first_name} ${person?.last_name}`,
    contact_email: person?.primary_email_norm,
    latest_direction: direction,
    latest_subject: subject,
    latest_occurred_at: occurredAt,
    message_count: 1,
    messages: [{
      id: `sample-message-${index + 2}`,
      direction,
      summary: subject,
      body_text: direction === 'inbound'
        ? 'Could we review the details on a quick call next week?'
        : 'I’ll send over the details we discussed this week.',
      actor_id: direction === 'inbound' ? person?.id : deal.owner_id,
      actor_kind: direction === 'inbound' ? 'sync' : 'user',
      occurred_at: occurredAt,
    }],
  };
});

export const DEMO_CUSTOM_CONTRACTS: Array<Record<string, unknown>> = [
  {
    id: '01944444-4000-7000-8000-000000000001',
    display_name: 'DEP-2026-014 · Pacific Craft Production Cluster',
    ...DEMO_OWNERS.alice,
    values_json: {
      deployment_code: 'DEP-2026-014',
      region: 'us_east',
      environment_tier: 'enterprise',
      seat_capacity: 120,
      go_live_date: '2026-06-15T00:00:00Z',
      active: true,
    },
    created_at: '2026-10-15T12:00:00Z',
  },
  {
    id: '01944444-4000-7000-8000-000000000002',
    display_name: 'DEP-2026-015 · Reed Growth Cluster',
    ...DEMO_OWNERS.marcus,
    values_json: {
      deployment_code: 'DEP-2026-015',
      region: 'eu_central',
      environment_tier: 'growth',
      seat_capacity: 35,
      go_live_date: '2026-08-12T00:00:00Z',
      active: true,
    },
    created_at: '2026-10-19T12:00:00Z',
  },
  {
    id: '01944444-4000-7000-8000-000000000003',
    display_name: 'DEP-2026-016 · Northstar Enterprise Cluster',
    ...DEMO_OWNERS.alice,
    values_json: {
      deployment_code: 'DEP-2026-016',
      region: 'us_west',
      environment_tier: 'enterprise',
      seat_capacity: 80,
      go_live_date: '2026-09-24T00:00:00Z',
      active: true,
    },
    created_at: '2026-10-21T12:00:00Z',
  },
];

export const DEMO_METADATA = {
  objects: [
    { slug: 'deal', singular_name: 'Deal', plural_name: 'Deals', kind: 'standard', fields: [] },
    { slug: 'company', singular_name: 'Company', plural_name: 'Companies', kind: 'standard', fields: [] },
    { slug: 'person', singular_name: 'Person', plural_name: 'People', kind: 'standard', fields: [] },
    {
      slug: 'workspace_deployment',
      singular_name: 'Workspace Deployment',
      plural_name: 'Workspace Deployments',
      kind: 'custom',
      fields: [
        { slug: 'deployment_code', label: 'Deployment Code', field_type: 'text', is_required: true, is_unique: true, is_indexed: true },
        { slug: 'region', label: 'Region', field_type: 'select', is_required: false, is_unique: false, is_indexed: true },
        { slug: 'environment_tier', label: 'Environment Tier', field_type: 'select', is_required: true, is_unique: false, is_indexed: true },
        { slug: 'seat_capacity', label: 'Seat Capacity', field_type: 'number', is_required: false, is_unique: false, is_indexed: true },
        { slug: 'go_live_date', label: 'Go-Live Date', field_type: 'timestamptz', is_required: false, is_unique: false, is_indexed: true },
        { slug: 'active', label: 'Active', field_type: 'boolean', is_required: false, is_unique: false, is_indexed: true },
      ],
    },
  ],
  relations: [
    {
      slug: 'deal_buying_committee',
      source_object_slug: 'deal',
      target_object_slug: 'person',
      cardinality: 'N:M',
      role_enum_json: ['champion', 'economic_buyer', 'technical_evaluator', 'legal_reviewer'],
    },
  ],
  pipelines: [
    {
      slug: 'wholesale',
      name: 'B2B Wholesale',
      is_default: true,
      stages: [
        { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 1500, stage_category: 'open', rotting_days: 10, stage_gate_json: {} },
        { slug: 'sample_review', name: 'Sample Review', position: 1, probability_bps: 3500, stage_category: 'open', rotting_days: 14, stage_gate_json: {} },
        {
          slug: 'proposal',
          name: 'Proposal',
          position: 2,
          probability_bps: 6000,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate_json: {
            required_fields: ['close_date', 'amount_cents'],
            required_link_roles: ['champion'],
            rules: [{ id: 'min_deal_value', field: 'amount_cents', expr: 'amount_cents >= 100000', message: 'Proposal stage requires deal amount >= $1,000' }],
            requires_approval: false,
          },
        },
        {
          slug: 'negotiation',
          name: 'Negotiation',
          position: 3,
          probability_bps: 8500,
          stage_category: 'open',
          rotting_days: 14,
          stage_gate_json: {
            required_fields: ['close_date'],
            required_link_roles: ['champion'],
            requires_approval: true,
          },
        },
        { slug: 'closed_won', name: 'Closed Won', position: 4, probability_bps: 10000, stage_category: 'won', rotting_days: null, stage_gate_json: { required_fields: ['close_date', 'purchase_order_number'] } },
      ],
    },
  ],
  views: [
    {
      id: 'view-1',
      slug: 'enterprise_prospects',
      name: 'Enterprise Prospects',
      object_slug: 'company',
      view_type: 'table',
      filter_ast_json: { op: 'eq', field: 'lifecycle_stage', value: 'prospect' },
      sort_json: { field: 'arr_cents', direction: 'desc', query: 'prospect companies' },
      visibility: 'workspace',
    },
    {
      id: 'view-2',
      slug: 'late_stage_deals',
      name: 'Late-Stage Pipeline',
      object_slug: 'deal',
      view_type: 'table',
      filter_ast_json: { op: 'gte', field: 'amount_cents', value: 4_000_000 },
      sort_json: { field: 'amount_cents', direction: 'desc', query: 'deals >= $40k' },
      visibility: 'workspace',
    },
    {
      id: 'view-3',
      slug: 'warm_contacts',
      name: 'Warm Champions',
      object_slug: 'person',
      view_type: 'table',
      filter_ast_json: { op: 'gte', field: 'relationship_score', value: 70 },
      sort_json: { field: 'relationship_score', direction: 'desc', query: 'warm intros' },
      visibility: 'workspace',
    },
  ] as Array<Record<string, unknown>>,
  lists: [
    {
      id: 'list-1',
      slug: 'q1_target_accounts',
      name: 'Q1 Target Wholesale Accounts',
      target_object_slug: 'company',
      entry_count: 3,
      columns: ['List tier', 'Outreach status', 'Sample box'],
      entries: [
        {
          record_id: '01944444-1000-7000-8000-000000000002',
          label: 'Pacific Craft Grocers',
          owner: 'Alice', type: 'Customer',
          sublabel: 'pacificcraft.co · Regional Retail',
          warmth: 74,
          arr_cents: 1_150_000_00,
          values: { 'List tier': 'Tier 1', 'Outreach status': 'Contract review', 'Sample box': 'Delivered' },
        },
        {
          record_id: '01944444-1000-7000-8000-000000000001',
          label: 'Northstar Roasters',
          owner: 'Alice', type: 'Prospect',
          sublabel: 'example.com · Specialty Beverage',
          warmth: 86,
          arr_cents: 420_000_00,
          values: { 'List tier': 'Tier 1', 'Outreach status': 'Quote sent', 'Sample box': 'Approved' },
        },
        {
          record_id: '01944444-1000-7000-8000-000000000003',
          label: 'Harborline Hospitality',
          owner: 'Marcus', type: 'Prospect',
          sublabel: 'harborline.io · Hospitality',
          warmth: 48,
          arr_cents: 680_000_00,
          values: { 'List tier': 'Tier 2', 'Outreach status': 'Tasting scheduled', 'Sample box': 'In transit' },
        },
      ],
    },
    {
      id: 'list-2',
      slug: 'cdp_high_intent_buyers',
      name: 'CDP High-Intent Buyers',
      target_object_slug: 'person',
      entry_count: 2,
      columns: ['Intent signal', 'Outreach status'],
      entries: [
        {
          record_id: '01944444-2000-7000-8000-000000000001',
          label: 'Maya Chen',
          sublabel: 'maya@example.com · VP Wholesale Buying',
          warmth: 86,
          values: { 'Intent signal': 'Viewed Quote v2 (3×)', 'Outreach status': 'Call booked' },
        },
        {
          record_id: '01944444-2000-7000-8000-000000000002',
          label: 'Devon Patel',
          sublabel: 'devon@pacificcraft.co · Director of Merchandising',
          warmth: 74,
          values: { 'Intent signal': 'Downloaded PDF Spec', 'Outreach status': 'Negotiating' },
        },
      ],
    },
    {
      id: 'list-3',
      slug: 'april_renewals',
      name: 'Renewals before April',
      target_object_slug: 'deal',
      entry_count: 0,
      columns: [],
      entries: [],
    },
  ],
  teams: [{ id: 'team-1', slug: 'wholesale_west', name: 'Wholesale West', territory_filter_ast_json: { op: 'eq', field: 'industry', value: 'Specialty Beverage' } }],
};

export function getDemoTodayBriefing() {
  const { totals } = getDemoPipelineBoard();
  return {
    source: 'preview' as const,
    generatedAt: '2026-12-22T12:00:00Z',
    summary: {
      openDealsCount: totals.dealCount,
      openPipelineCents: totals.rawCents,
      weightedPipelineCents: totals.weightedCents,
      rottingDealsCount: 1,
      openTasksCount: 3,
      pendingDecisionsCount: 2,
      currency: totals.currency,
    },
    onboardingCounts: {
      mailboxCount: 0,
      agentCount: 0,
      evalRunCount: 0,
      companyCount: 0,
      personCount: 0,
      dealCount: 0,
      taskCount: 0,
      proposalCount: 0,
    },
    pendingCaptureCount: 2,
    pendingCaptures: [
      {
        id: '01890000-0000-7000-8000-000000001001',
        status: 'pending',
        source_kind: 'email',
        confidence: 0.94,
        full_name: 'Elena Vance',
        company_name: 'Cascade Foods',
        email_norm: 'elena@cascadefoods.co',
        company_domain: 'cascadefoods.co',
        job_title: 'Director of Regional Ops',
        source_snippet: 'From: Elena Vance <elena@cascadefoods.co> — "Looping in our regional ops lead for the Q1 cold-chain rollout."',
      },
      {
        id: '01890000-0000-7000-8000-000000001002',
        status: 'pending',
        source_kind: 'calendar',
        confidence: 0.87,
        full_name: 'Marcus Lin',
        company_name: 'Pacific Roast',
        email_norm: 'mlin@pacificroast.io',
        company_domain: 'pacificroast.io',
        job_title: 'Head of Procurement',
        source_snippet: 'Attendee on "Wholesale Pricing Walkthrough": Marcus Lin <mlin@pacificroast.io>',
      },
    ],
    meetingPreps: [
      {
        id: '01890000-0000-7000-8000-000000001501',
        booking_id: '01944444-7000-7000-8000-000000000001',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000001',
        title: 'Northstar Q1 Regional Wholesale Rollout',
        brief_markdown:
          '### CRM-First Meeting Brief\n- **Deal:** Northstar Q1 Regional Wholesale Rollout ($48,000, Proposal)\n- **Primary Stakeholder:** Maya Chen (VP of Wholesale Buying, Warmth 86/100)\n- **Open Commitment:** Confirm Net-30 finance approval before Friday close.',
        attendees_json: [{ name: 'Maya Chen', warmth_band: 'strong' }],
        risk_flags_json: ['Net-30 approval above $40k requires Finance sign-off per ICP & Pricing policy'],
        talking_points_json: [
          'Confirm CFO Daniel Ortiz review on Net-30 terms for 20-pallet Q1 rollout.',
          'Walk through cold-chain dock delivery terms in Buyer Deal Room.',
          'Lock target e-sign date before Friday afternoon.',
        ],
        kb_sources_json: [{ label: 'B2B Wholesale ICP & Net-30 Tier Pricing', href: '/catalog' }],
        user_corrections_json: [],
        updated_at: '2026-12-23T12:00:00Z',
      },
    ],
    agentProposals: [] as Array<Record<string, unknown>>,
    pendingQuotes: [
      {
        id: '01944444-5000-7000-8000-000000000001',
        deal_id: '01944444-3000-7000-8000-000000000001',
        version_num: 2,
        title: 'Northstar Q1 Regional Wholesale Rollout — Net-30 Tier',
        status: 'pending_approval',
        total_cents: 4_800_000,
        discount_bps: 438,
        currency: 'USD',
        recipient_email: 'maya@example.com',
        deal_title: 'Northstar Q1 Regional Wholesale Rollout',
        deal_owner_id: DEMO_DEALS[0].owner_id,
        stage_slug: 'proposal',
        company_name: 'Northstar Roasters',
        created_at: '2026-12-22T09:15:00Z',
      },
    ],
    rottingDeals: [
      {
        ...DEMO_DEALS[1],
        stage_name: 'Negotiation',
        rotting_days: 14,
      },
    ],
    openTasks: [
      {
        id: '01944444-6000-7000-8000-000000000001',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000002',
        company_name: 'Pacific Craft Grocers',
        title: 'Confirm revised pallet schedule with Devon Patel before Friday close',
        status: 'open',
        priority: 'urgent',
        assignee_id: 'alice',
        due_at: '2026-12-23T17:00:00Z',
      },
      {
        id: '01944444-6000-7000-8000-000000000002',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000001',
        company_name: 'Northstar Roasters',
        title: 'Attach finalized B2B Price List PDF to Northstar Quote v2',
        status: 'open',
        priority: 'high',
        assignee_id: 'alice',
        due_at: '2026-12-24T15:00:00Z',
      },
      {
        id: '01944444-6000-7000-8000-000000000003',
        object_slug: 'person',
        record_id: '01944444-2000-7000-8000-000000000003',
        company_name: 'Harborline Hospitality',
        title: 'Follow up with Elena Kovacs on cold brew sample tasting notes',
        status: 'open',
        priority: 'normal',
        assignee_id: 'marcus',
        due_at: '2026-12-26T18:00:00Z',
      },
    ],
    recentActivities: [
      {
        id: '01944444-7000-7000-8000-000000000001',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000001',
        kind: 'stage_change',
        summary: 'Stage requirements met (champion linked, amount >= $1,000) — moved to Proposal',
        actor_kind: 'flow',
        actor_id: 'crm-deal-stage-guard',
        ledger_receipt_id: 'rcpt_01944444_northstar_proposal',
        occurred_at: '2026-12-22T09:05:00Z',
      },
      {
        id: '01944444-7000-7000-8000-000000000002',
        object_slug: 'person',
        record_id: '01944444-2000-7000-8000-000000000001',
        kind: 'note',
        summary: 'Routed inbound lead (wholesale_form) to alice via existing_account_owner',
        actor_kind: 'flow',
        actor_id: 'crm-inbound-lead-routing',
        ledger_receipt_id: null,
        occurred_at: '2026-12-21T18:10:00Z',
      },
      {
        id: '01944444-7000-7000-8000-000000000003',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000002',
        kind: 'quote_sent',
        summary: 'Issued Quote v1: Pacific Craft 2027 Renewal ($125,000.00) via Lane 2 Resend',
        actor_kind: 'agent',
        actor_id: 'archway-revenue-agent',
        ledger_receipt_id: 'rcpt_01944444_pacific_quote_v1',
        occurred_at: '2026-12-19T14:22:00Z',
      },
    ],
    upcomingBookings: [
      {
        id: '01944444-8000-7000-8000-000000000001',
        host_owner_id: 'alice',
        guest_name: 'Maya Chen',
        guest_email_norm: 'maya@example.com',
        company_name: 'Northstar Roasters',
        person_id: '01944444-2000-7000-8000-000000000001',
        deal_id: '01944444-3000-7000-8000-000000000001',
        slot_start_at: '2026-12-23T15:00:00Z',
        timezone: 'America/New_York',
        status: 'confirmed',
        notes: '30m Wholesale Discovery · Brief ready',
      },
      {
        id: '01944444-8000-7000-8000-000000000002',
        host_owner_id: 'marcus',
        guest_name: 'Elena Kovacs',
        guest_email_norm: 'elena@harborline.io',
        company_name: 'Harborline Hospitality',
        person_id: '01944444-2000-7000-8000-000000000003',
        deal_id: '01944444-3000-7000-8000-000000000003',
        slot_start_at: '2026-12-23T18:30:00Z',
        timezone: 'America/New_York',
        status: 'confirmed',
        notes: '30m Cold Brew Sample Debrief',
      },
    ],
  };
}

export function getDemoPipelineBoard() {
  const pip = DEMO_METADATA.pipelines[0]!;
  const currency = 'USD';
  const open = DEMO_DEALS.filter(deal => deal.pipeline_slug === pip.slug && deal.status === 'open');
  function summarize(deals: typeof DEMO_DEALS) {
    const priced = deals.filter(deal => deal.currency === currency);
    return {
      dealCount: deals.length,
      rawCents: priced.reduce((sum, deal) => sum + Number(deal.amount_cents ?? 0), 0),
      weightedCents: priced.reduce((sum, deal) => sum + Number(deal.weighted_cents ?? 0), 0),
    };
  }
  return {
    source: 'preview' as const,
    pipeline: { slug: pip.slug, name: pip.name, is_default: true },
    availablePipelines: [{ slug: pip.slug, name: pip.name, is_default: true }],
    totals: { ...summarize(open), currency },
    columns: pip.stages.map((stage) => {
      const deals = open.filter(deal => deal.stage_slug === stage.slug);
      return { stage, ...summarize(deals), deals };
    }),
  };
}

export function getDemoRecordContext(slug: string, id: string) {
  const pool =
    slug === 'company'
      ? DEMO_COMPANIES
      : slug === 'person'
        ? DEMO_PEOPLE
        : slug === 'deal'
          ? DEMO_DEALS
          : DEMO_CUSTOM_CONTRACTS;
  const record = pool.find((r) => String(r.id) === id);
  if (!record || !DEMO_METADATA.objects.some(o => o.slug === slug)) return null;
  const defaultPlural: Record<string, string> = {
    company: 'Companies',
    person: 'People',
    deal: 'Deals',
  };
  const object =
    DEMO_METADATA.objects.find((o) => o.slug === slug) ?? {
      slug,
      singular_name: slug.charAt(0).toUpperCase() + slug.slice(1),
      plural_name: defaultPlural[slug] ?? `${slug}s`,
      kind: 'custom',
      fields: [],
    };

  const company =
    slug === 'company'
      ? null
      : DEMO_COMPANIES.find((c) => c.id === record.company_id) ?? null;

  const people: Array<Record<string, unknown>> =
    slug === 'deal'
      ? DEMO_PEOPLE.filter(person => person.id === record.primary_person_id).map(person => ({
          ...person, committee_role: 'champion',
        }))
      : slug === 'company'
        ? DEMO_PEOPLE.filter((p) => p.company_id === record.id)
        : [];

  const deals =
    slug === 'company'
      ? DEMO_DEALS.filter((d) => d.company_id === record.id)
      : slug === 'person'
        ? DEMO_DEALS.filter((d) => d.primary_person_id === record.id)
        : [];

  const today = getDemoTodayBriefing();
  const primaryDeal = slug === 'deal' && record.id === DEMO_DEALS[0]?.id;
  const relatedIds = new Set([id, ...deals.map(deal => String(deal.id)), ...people.map(person => String(person.id))]);
  const quotes =
    primaryDeal
      ? [
          {
            id: '01944444-5000-7000-8000-000000000001',
            deal_id: record.id,
            version_num: 2,
            title: `${String(record.title)} — Net-30 Tier`,
            status: 'pending_approval',
            requested_by_name: 'Alice',
            discount_bps: 438,
            requested_at: '2026-12-22T09:15:00Z',
            expires_at: '2027-01-21T09:15:00Z',
            total_cents: Number(record.amount_cents),
            currency: 'USD',
            recipient_email: 'maya@example.com',
            synced_to_deal: true,
            ledger_action_id: 'act_01944444_quote_v2',
            ledger_receipt_id: null,
            line_items: [
              { id: 'li-1', name: 'Single-Origin Wholesale Pallet (Case x48)', sku: 'SKU-ROAST-48', quantity: 20, unit_price_cents: 220_000, discount_bps: 500, line_total_cents: 4_180_000, billing_interval: 'one_time' },
              { id: 'li-2', name: 'Cold Chain Regional Delivery & Merchandising Kit', sku: 'SKU-LOG-01', quantity: 1, unit_price_cents: 620_000, discount_bps: 0, line_total_cents: 620_000, billing_interval: 'one_time' },
            ],
            created_at: '2026-12-22T09:15:00Z',
          },
          {
            id: '01944444-5000-7000-8000-000000000000',
            deal_id: record.id,
            version_num: 1,
            title: `${String(record.title)} — Initial Estimate`,
            status: 'sent',
            created_by_name: 'Alice',
            expires_at: '2027-01-16T09:15:00Z',
            total_cents: 4_400_000,
            currency: 'USD',
            recipient_email: 'maya@example.com',
            synced_to_deal: false,
            ledger_action_id: 'act_01944444_quote_v1',
            ledger_receipt_id: 'rcpt_01944444_quote_v1',
            line_items: [
              { id: 'li-0', name: 'Single-Origin Wholesale Pallet (Case x48)', sku: 'SKU-ROAST-48', quantity: 20, unit_price_cents: 220_000, discount_bps: 0, line_total_cents: 4_400_000, billing_interval: 'one_time' },
            ],
            created_at: '2026-12-14T11:00:00Z',
          },
        ]
      : [];

  return {
    source: 'preview' as const,
    object,
    record,
    redirectedFrom: null,
    links: [],
    related: { company, people, deals, quotes },
    activities: today.recentActivities.filter(activity => relatedIds.has(activity.record_id)),
    tasks: [
      ...today.openTasks.filter(task => relatedIds.has(task.record_id)),
      ...(slug === 'deal' ? [
        {id: '01944444-6000-7000-8000-000000000050', record_id:id, title:'Prepare order terms', assignee_id:'alice', status:'completed', due_at:'2026-12-16'},
        {id: '01944444-6000-7000-8000-000000000051', record_id:id, title:'Check delivery date', assignee_id:'marcus', status:'open', due_at:'2026-12-29'},
      ] : []),
    ],
    history: [
      ...(primaryDeal ? [{
        id: 'hist-2',
        action: 'deal.stage_changed',
        source_kind: 'flow',
        actor_kind: 'flow',
        actor_id: 'crm-deal-stage-guard',
        ledger_receipt_id: 'rcpt_01944444_northstar_proposal',
        field_changes_json: {
          stage_slug: { before: 'sample_review', after: 'proposal' },
          probability_bps: { before: 3500, after: 6000 },
        },
        occurred_at: '2026-12-22T09:05:00Z',
      }] : []),
      {
        id: 'hist-1',
        action: 'record.created',
        source_kind: 'api',
        actor_kind: 'person',
        actor_id: record.owner_id ?? null,
        ledger_receipt_id: null,
        field_changes_json: {
          ...(record.amount_cents == null ? {} : {amount_cents: { before: null, after: record.amount_cents }}),
        },
        occurred_at: String(record.created_at),
      },
    ],
    memories: [],
    documents: slug === 'deal' ? [
      {id:'01944444-7000-7000-8000-000000000051', title:'Spring order.pdf', doc_kind:'proposal',
        byte_size:48000, created_by_name:'Alice', created_at:'2026-12-14', storage_ref:'blob:sample-order', share_with_buyer_portal:false},
      {id:'01944444-7000-7000-8000-000000000052', title:'Delivery schedule.pdf', doc_kind:'other',
        byte_size:72000, created_by_name:'Marcus', created_at:'2026-12-10', storage_ref:'blob:sample-schedule', share_with_buyer_portal:true},
    ] : [],
    meetingPreps: [],
    relationshipBreakdown: slug === 'person' && typeof record.relationship_score === 'number'
      ? { score: record.relationship_score, band: record.relationship_score >= 80 ? 'strong' : record.relationship_score >= 60 ? 'warm' : 'cooling' }
      : null,
  };
}
