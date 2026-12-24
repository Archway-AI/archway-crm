import { DEMO_DEALS, DEMO_METADATA, DEMO_PEOPLE } from './demo-data';

export function getPreviewGovernanceBootstrap() {
  const now = Date.now();
  return {
    ok: true,
    previewMode: true,
    principals: [] as Array<Record<string, unknown>>,
    subscriptions: [] as Array<Record<string, unknown>>,
    deliveries: [] as Array<Record<string, unknown>>,
    runs: [
      {
        id: '01890000-0000-7000-8000-000000001401',
        playbook_slug: 'Rotting High Value Deal',
        trigger_event_name: 'crm_deal_rotting',
        status: 'completed',
        actions_executed_json: ['create_task'],
        started_at: new Date(now - 3_600_000).toISOString(),
      },
    ],
    leases: [] as Array<Record<string, unknown>>,
    agent_runs: [] as Array<Record<string, unknown>>,
    integrations: {
      oauth: {
        vault_configured: true,
        archway_connect_configured: false,
        providers: {
          google: { configured: false, redirect_uri: null },
          microsoft: { configured: false, redirect_uri: null, tenant_id: 'common' },
        },
      },
      mail_transport: {
        provider: 'sandbox',
        from: 'quotes@archwayai.com',
        reply_to_domain: 'inbound.crm.archwayai.com',
        cloudflare_bcc_ready: true,
      },
      bindings: [],
      mailboxes: [
        {
          id: '01890000-0000-7000-8000-000000000901',
          email_address: 'alice@archwayai.com',
          provider: 'bcc',
          privacy_tier: 'metadata_only',
          status: 'active',
          bcc_address: 'bcc+org_demo.01890000-0000-7000-8000-000000000901.preview0000000000@inbound.crm.archwayai.com',
        },
      ],
      calendars: [
        {
          id: '01890000-0000-7000-8000-000000000902',
          provider: 'local',
          calendar_email: 'alice@archwayai.com',
          timezone: 'America/New_York',
          status: 'active',
        },
      ],
    },
    worker_status: {
      ok: true,
      heartbeat: {
        status: 'healthy',
        worker_version: '2.3.5',
        shadow_mode: false,
        last_tick_at: new Date(now - 120_000).toISOString(),
        webhooks_delivered: 2,
        rotting_escalated: 1,
        mailboxes_polled: 3,
        cadences_advanced: 4,
        last_error: null,
      },
    },
    governance_policy: {
      ok: true,
      policies: [
        { domain: 'data_model', channel: 'in_app', level: 'owners_and_admins' },
        { domain: 'data_model', channel: 'agents', level: 'owners_only' },
        { domain: 'data_model', channel: 'api', level: 'owners_and_admins' },
        { domain: 'playbooks', channel: 'in_app', level: 'owners_and_admins' },
        { domain: 'playbooks', channel: 'agents', level: 'owners_only' },
        { domain: 'playbooks', channel: 'api', level: 'owners_and_admins' },
        { domain: 'connectors', channel: 'in_app', level: 'owners_and_admins' },
        { domain: 'connectors', channel: 'agents', level: 'no_one' },
        { domain: 'connectors', channel: 'api', level: 'owners_only' },
        { domain: 'deletion', channel: 'in_app', level: 'owners_and_admins' },
        { domain: 'deletion', channel: 'agents', level: 'no_one' },
        { domain: 'deletion', channel: 'api', level: 'owners_only' },
      ],
    },
    agent_settings: {
      ok: true,
      settings: {
        record_edits: 'ask',
        external_calls: 'ask',
        delete_always_confirms: true,
      },
    },
    mcp_connectors: {
      ok: true,
      connectors: [
        {
          slug: 'archway_kb',
          name: 'Archway Knowledge (archway.kb.v1)',
          endpoint_url: 'https://kb.archwayai.com/mcp',
          transport: 'archway_estate',
          credential_ref: 'connect:estate/archway-kb',
          discovered_tool_count: 4,
          allow_in_playbooks: true,
        },
      ],
    },
    deleted_items: {
      ok: true,
      items: [
        {
          id: '01890000-0000-7000-8000-000000001301',
          object_slug: 'company',
          title: 'Legacy Test Distributor LLC',
          archived_at: new Date(now - 86_400_000).toISOString(),
        },
      ],
    },
    transcript_config: {
      ok: true,
      providers: [
        {
          provider: 'granola',
          public_webhook_url: 'https://api.crm.archwayai.com/v1/public/webhooks/transcripts/org_demo/granola',
          signature_headers: ['x-archway-signature', 'x-hub-signature-256'],
          signing_secret_prefix: 'preview_hm...',
        },
      ],
    },
    eval_runs: [
      {
        id: '01890000-0000-7000-8000-000000001201',
        agent_slug: 'hermes-sdr',
        model_label: 'deterministic',
        dataset_name: 'reply_intent_golden',
        case_count: 10,
        accuracy_bps: 9400,
        opt_out_compliance_bps: 10000,
        stage_gate_violation_count: 0,
        avg_latency_ms: 14,
        passed_promotion_gate: true,
        created_at: new Date(now - 1_800_000).toISOString(),
      },
    ],
  };
}

export function getPreviewInboxBootstrap() {
  return {
    ok: true,
    previewMode: true,
    threads: [
      {
        thread_key: 'deal:01944444-3000-7000-8000-000000000001',
        object_slug: 'deal',
        record_id: '01944444-3000-7000-8000-000000000001',
        record_title: 'Northstar Q1 Regional Wholesale Rollout',
        contact_email: 'maya@northstarroasters.com',
        latest_direction: 'inbound',
        latest_subject: 'Inbound reply from maya@northstarroasters.com: Re: Quote v2 Net-30 terms',
        latest_occurred_at: '2026-12-23T16:40:00Z',
        message_count: 2,
        messages: [
          {
            id: 'im-1',
            direction: 'outbound',
            summary: 'Email to maya@northstarroasters.com: Quote v2 Net-30 terms',
            body_text: 'Hi Maya, attached is Quote v2 with 5% volume tier savings on 20 pallets.',
            actor_id: 'alice',
            actor_kind: 'user',
            occurred_at: '2026-12-23T14:20:00Z',
          },
          {
            id: 'im-2',
            direction: 'inbound',
            summary: 'Inbound reply from maya@northstarroasters.com: Re: Quote v2 Net-30 terms',
            body_text: 'Looks great on our end. Send the Buyer Quote Room link so I can e-sign with PO-2026-884.',
            actor_id: 'cloudflare-reply-worker',
            actor_kind: 'sync',
            occurred_at: '2026-12-23T16:40:00Z',
          },
        ],
      },
    ],
    templates: [
      {
        id: 'tpl-1',
        slug: 'quote_followup',
        name: 'Quote Room Follow-Up',
        category: 'closing',
        subject_template: 'Quote ready for {{deal.title}}',
        body_template: 'Hi {{person.first_name}},\n\nYour quote for {{deal.title}} is ready for review.',
        variables_json: ['person.first_name', 'deal.title'],
      },
    ],
    cadences: [] as Array<Record<string, unknown>>,
    mailboxes: [
      {
        id: '01890000-0000-7000-8000-000000000901',
        email_address: 'alice@archwayai.com',
        provider: 'bcc',
        privacy_tier: 'metadata_only',
        status: 'active',
      },
    ],
    people: DEMO_PEOPLE,
    deals: DEMO_DEALS,
    sequence_templates: [] as Array<Record<string, unknown>>,
  };
}

export function getPreviewCatalogBootstrap() {
  return {
    ok: true,
    previewMode: true,
    products: [
      {
        id: 'prod-1',
        sku: 'SKU-ROAST-48',
        name: 'Single-Origin Wholesale Pallet (Case x48)',
        billing_interval: 'one_time',
        default_unit_price_cents: 220_000,
        currency: 'USD',
        volume_tiers_json: [
          { min_qty: 10, discount_bps: 500 },
          { min_qty: 25, discount_bps: 1000 },
        ],
      },
      {
        id: 'prod-2',
        sku: 'SKU-LOG-01',
        name: 'Cold Chain Regional Delivery & Merchandising Kit',
        billing_interval: 'one_time',
        default_unit_price_cents: 620_000,
        currency: 'USD',
        volume_tiers_json: [],
      },
    ],
    price_books: [
      {
        id: 'pb-1',
        slug: 'wholesale_net30',
        name: 'Wholesale Net-30 Tier',
        currency: 'USD',
        default_discount_bps: 500,
        is_default: true,
        entries_json: [],
      },
    ],
    fx_rates: [
      { id: 'fx-1', from_currency: 'EUR', to_currency: 'USD', rate_micros: 1_085_000, as_of_date: '2026-12-23' },
    ],
    calendars: [
      {
        id: 'cal-1',
        provider: 'local',
        calendar_email: 'alice@archwayai.com',
        timezone: 'America/New_York',
        status: 'active',
        working_hours_json: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 15 },
        meeting_link_template: null,
      },
    ],
  };
}

export function getPreviewReportsBootstrap(quarter = '2026-Q4') {
  return {
    ok: true,
    previewMode: true,
    measures: {
      open_pipeline_cents: 20_500_000,
      weighted_pipeline_cents: 14_625_000,
      closed_won_revenue_cents: 34_200_000,
      deals_created: 12,
      deals_won: 5,
      deals_lost: 2,
      win_rate_bps: 7140,
      quotes_issued: 9,
      quotes_accepted: 6,
      quote_acceptance_rate_bps: 6667,
      bookings_confirmed: 11,
    },
    board: {
      stages: [
        { slug: 'qualification', name: 'Qualification', probability_bps: 1500, deal_count: 2, raw_cents: 4_500_000, weighted_cents: 675_000 },
        { slug: 'sample_review', name: 'Sample Review', probability_bps: 3500, deal_count: 1, raw_cents: 3_200_000, weighted_cents: 1_120_000 },
        { slug: 'proposal', name: 'Proposal', probability_bps: 6000, deal_count: 1, raw_cents: 4_800_000, weighted_cents: 2_880_000 },
        { slug: 'negotiation', name: 'Negotiation', probability_bps: 8500, deal_count: 1, raw_cents: 12_500_000, weighted_cents: 10_625_000 },
        { slug: 'closed_won', name: 'Closed Won', probability_bps: 10000, deal_count: 5, raw_cents: 34_200_000, weighted_cents: 34_200_000 },
      ],
    },
    forecast: {
      quarter,
      currency: 'USD',
      totals: {
        quota_cents: 60_000_000,
        closed_won_cents: 34_200_000,
        commit_cents: 12_500_000,
        best_case_cents: 4_800_000,
        pipeline_cents: 3_200_000,
        weighted_pipeline_cents: 14_625_000,
      },
      reps: [
        { owner_id: 'alice', quota_cents: 40_000_000, closed_won_cents: 24_000_000, commit_cents: 12_500_000, best_case_cents: 4_800_000, weighted_pipeline_cents: 13_505_000, deal_count: 5 },
        { owner_id: 'marcus', quota_cents: 20_000_000, closed_won_cents: 10_200_000, commit_cents: 0, best_case_cents: 0, weighted_pipeline_cents: 1_120_000, deal_count: 3 },
      ],
    },
    attribution: {
      currency: 'USD',
      by_channel: [
        { channel: 'warm_intro', touch_count: 8, deal_count: 4, closed_won_credit_cents: 18_500_000, open_pipeline_credit_cents: 9_600_000 },
        { channel: 'trade_show', touch_count: 6, deal_count: 3, closed_won_credit_cents: 10_200_000, open_pipeline_credit_cents: 6_400_000 },
        { channel: 'inbound_portal', touch_count: 5, deal_count: 3, closed_won_credit_cents: 5_500_000, open_pipeline_credit_cents: 4_500_000 },
      ],
    },
    widgets: [
      {
        slug: 'open_pipeline_by_stage',
        title: 'Open Pipeline by Stage',
        widget_type: 'bar',
        object_slug: 'deal',
        metric: 'sum_amount_cents',
        group_by: 'stage_slug',
        filter_json: null,
      },
      {
        slug: 'account_arr_by_industry',
        title: 'Account ARR by Industry',
        widget_type: 'bar',
        object_slug: 'company',
        metric: 'sum_arr_cents',
        group_by: 'industry',
        filter_json: null,
      },
    ],
    widget_results: {
      open_pipeline_by_stage: [
        { group_key: 'proposal', value: 14_800_000, record_count: 4, currencies: ['USD'] },
        { group_key: 'negotiation', value: 9_600_000, record_count: 2, currencies: ['USD'] },
        { group_key: 'qualified', value: 5_200_000, record_count: 3, currencies: ['USD'] },
      ],
      account_arr_by_industry: [
        { group_key: 'Specialty Beverage', value: 18_400_000, record_count: 4, currencies: ['USD'] },
        { group_key: 'Cold Chain Logistics', value: 11_200_000, record_count: 3, currencies: ['USD'] },
        { group_key: 'Organic Retail', value: 6_500_000, record_count: 2, currencies: ['USD'] },
      ],
    },
    objects: DEMO_METADATA.objects.map((o) => ({ slug: String(o.slug), plural_name: String(o.plural_name) })),
  };
}
