import { NextResponse } from 'next/server';
import { getPreviewWarrants } from '@/lib/crm-api';
import {
  DEMO_DEALS,
  DEMO_METADATA,
  getDemoRecordContext,
} from '@/lib/demo-data';
import {
  getPreviewDeliveryHealthSnapshot,
  getPreviewGovernanceBootstrap,
} from '@/lib/preview-bootstraps';
import { formatCurrencyCents, formatHumanLabel, recordDisplayTitle } from '@/lib/format';
import { previewError, type PreviewRequestContext } from '@/lib/preview-simulator/types';

export function handleAgentsAndGovernancePreview(ctx: PreviewRequestContext): Response | null {
  const { req, path, joined, parsedBody } = ctx;

  if (joined === 'agents/simulate' && req.method === 'POST') {
    const targetStage = String(parsedBody.target_stage ?? 'negotiation');
    const deal = DEMO_DEALS.find((d) => String(d.id) === String(parsedBody.deal_id)) ?? DEMO_DEALS[0]!;
    const amount = Number(deal.amount_cents ?? 0);
    const weightedBefore = Math.round((amount * Number(deal.probability_bps ?? 5000)) / 10000);
    const targetProb = targetStage === 'negotiation' ? 8000 : targetStage === 'closed_won' ? 10000 : 6000;
    const weightedAfter = Math.round((amount * targetProb) / 10000);
    return NextResponse.json({
      ok: true,
      previewMode: true,
      simulation: {
        dry_run: true,
        zero_writes: true,
        kind: String(parsedBody.kind ?? 'stage_move'),
        would_pass: true,
        requires_approval: targetStage === 'negotiation',
        violations: [],
        warnings: [],
        impact: {
          deal_id: String(deal.id),
          from_stage: String(deal.stage_slug),
          to_stage: targetStage,
          weighted_before_cents: weightedBefore,
          weighted_after_cents: weightedAfter,
          weighted_delta_cents: weightedAfter - weightedBefore,
          currency: String(deal.currency ?? 'USD'),
        },
        downstream_flows:
          targetStage === 'closed_won'
            ? ['crm_deal_stage_changed', 'crm_deal_won']
            : ['crm_deal_stage_changed'],
        ledger_verdict: {
          verdict: targetStage === 'negotiation' ? 'require_approval' : 'auto_approve',
          reason:
            targetStage === 'negotiation'
              ? 'Stage requires approval'
              : 'No approval needed',
          source: 'local_policy',
        },
        simulation_digest: 'sha256:preview_dry_run_digest',
        simulated_at: new Date().toISOString(),
      },
    });
  }

  const proposalDecideMatch = joined.match(/^agent-proposals\/([^/]+)\/decide$/);

  if (proposalDecideMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      status: parsedBody.decision === 'decline' ? 'declined' : 'executed',
      proposal: { id: proposalDecideMatch[1], status: parsedBody.decision === 'decline' ? 'declined' : 'executed' },
    });
  }

  if (joined === 'playbooks' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      playbooks: [
        {
          slug: 'helpdesk_vip_escalation',
          name: 'Helpdesk VIP Escalation Guard',
          description: 'Pauses outbound sales cadences when a high-priority Helpdesk ticket opens and queues an urgent /today intervention task.',
          event_names: ['crm_helpdesk_escalation'],
        },
        {
          slug: 'deal_won_provision',
          name: 'Deal Won / Paid Onboarding Handoff',
          description: 'Creates a fulfillment & onboarding task and logs an institutional commitment memory when a quote is accepted or paid.',
          event_names: ['crm_deal_won', 'crm_quote_paid'],
        },
        {
          slug: 'rotting_high_value_deal',
          name: 'High-Value Stalled Deal Alert',
          description: 'Logs an institutional risk memory whenever a deal >= $25,000 breaches its stage time limit.',
          event_names: ['crm_deal_rotting'],
        },
      ],
      runs: [
        {
          id: 'pbr-1',
          playbook_slug: 'rotting_high_value_deal',
          trigger_event_name: 'crm_deal_rotting',
          status: 'completed',
          started_at: '2026-12-23T14:15:00Z',
        },
      ],
    });
  }

  if (joined === 'config' && req.method === 'GET') {
    const previewPack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: DEMO_METADATA.objects.map((o) => ({
          slug: o.slug,
          singular_name: o.singular_name,
          plural_name: o.plural_name,
          kind: o.kind,
          fields: (o.fields ?? []).map((f) => ({
            slug: f.slug,
            label: f.label,
            field_type: f.field_type,
            is_required: Boolean(f.is_required),
            is_unique: Boolean(f.is_unique),
            is_indexed: Boolean(f.is_indexed),
            pii_class: 'none',
          })),
          validation_rules: [],
        })),
        relations: DEMO_METADATA.relations.map((r) => ({
          slug: r.slug,
          source_object: r.source_object_slug,
          target_object: r.target_object_slug,
          cardinality: r.cardinality,
          roles: r.role_enum_json,
        })),
        pipelines: DEMO_METADATA.pipelines.map((p) => ({
          slug: p.slug,
          name: p.name,
          is_default: Boolean(p.is_default),
          stages: p.stages.map((s) => ({
            slug: s.slug,
            name: s.name,
            position: s.position,
            probability_bps: s.probability_bps,
            stage_category: s.stage_category,
            ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
            ...(s.stage_gate_json && Object.keys(s.stage_gate_json).length > 0 ? { stage_gate: s.stage_gate_json } : {}),
          })),
        })),
        views: DEMO_METADATA.views.map((v) => ({
          slug: String(v.slug),
          name: String(v.name),
          object_slug: String(v.object_slug),
          view_type: String(v.view_type ?? 'table'),
          ...(v.filter_ast_json ? { filter_ast: v.filter_ast_json } : {}),
          visibility: String(v.visibility ?? 'workspace'),
        })),
        lists: DEMO_METADATA.lists.map((l) => ({
          slug: l.slug,
          name: l.name,
          target_object: l.target_object_slug,
        })),
        teams: [],
        mail_transports: [],
      },
    };
    return NextResponse.json({
      ok: true,
      previewMode: true,
      config: {
        revision: 'cfg_preview',
        content_sha256: `sha256:${'0'.repeat(64)}`,
        pack: previewPack,
      },
    });
  }

  if (joined === 'config' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      applied: true,
      planHash: `sha256:preview_${Date.now().toString(16)}`,
    });
  }

  if (joined === 'workspace/sync-readiness' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      readiness: {
        score_pct: 40,
        completed_count: 2,
        total_count: 5,
        next_action: 'connect_mailbox',
        checks: {
          mailbox_connected: false,
          calendar_connected: false,
          auto_enrich_enabled: true,
          slack_connected: false,
          web_capture_live: true,
        },
        counts: { mailboxes: 0, calendars: 0, active_forms_or_trackers: 2 },
        mailboxes: [],
        oauth_providers: { google: { configured: false }, microsoft: { configured: false } },
      },
    });
  }

  if (joined === 'webhooks' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, subscriptions: getPreviewGovernanceBootstrap().subscriptions });
  }

  if (joined === 'integrations/status' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      oauth: {
        vault_configured: true,
        archway_connect_configured: false,
        providers: {
          google: { configured: false, redirect_uri: 'https://api.crm.archwayai.com/v1/oauth/google/callback' },
          microsoft: { configured: false, redirect_uri: 'https://api.crm.archwayai.com/v1/oauth/microsoft/callback', tenant_id: 'common' },
        },
      },
      mail_transport: {
        provider: 'sandbox',
        from: 'quotes@crm.archwayai.com',
        reply_to_domain: 'inbound.crm.archwayai.com',
        cloudflare_bcc_ready: true,
      },
      portals_base_url: 'https://portals.crm.archwayai.com',
      bindings: [],
      mailboxes: [
        {
          id: '01944444-9000-7000-8000-000000000001',
          email_address: 'alice@archwayai.com',
          provider: 'bcc',
          privacy_tier: 'metadata_only',
          status: 'active',
          sent_today: 0,
          daily_send_cap: 100,
          bcc_address: 'bcc+org_demo.01944444-9000-7000-8000-000000000001.preview00000000@inbound.crm.archwayai.com',
        },
      ],
      calendars: [
        {
          id: '01944444-9100-7000-8000-000000000001',
          provider: 'local',
          calendar_email: 'alice@archwayai.com',
          timezone: 'America/New_York',
          status: 'active',
        },
      ],
    });
  }

  if (joined === 'agents/transcript' && req.method === 'POST') {
    const text = String(parsedBody.transcript_text ?? '');
    const title = String(parsedBody.title ?? 'Call Notes');
    return NextResponse.json({
      ok: true,
      previewMode: true,
      activity: {
        id: `local-tr-${Date.now()}`,
        kind: 'call',
        summary: `${title}: ${text.slice(0, 140)}`,
        body_text: text,
        actor_kind: 'agent',
        actor_id: 'archway-revenue-agent',
        occurred_at: new Date().toISOString(),
      },
      governedProposals: /\b(proposal|quote|discount|negotiation)\b/i.test(text)
        ? [
            {
              kind: 'quote_draft',
              risk: 'high',
              headline: 'Draft & issue updated commercial quote',
              rationale: 'Extracted pricing/quote cue from call notes — gated by Action Ledger.',
            },
          ]
        : [],
    });
  }

  if (joined === 'rbac/policies' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      policies: [
        {
          slug: 'regional_ae',
          name: 'Regional AE',
          base_role: 'rep',
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: [],
              readonly_fields: ['amount_cents'],
              row_scope: 'team',
            },
          },
          assigned_actor_ids_json: ['rep_elena', 'rep_marcus'],
        },
      ],
    });
  }

  if (joined === 'rbac/policies' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, policy: parsedBody }, { status: 201 });
  }

  if (joined === 'playbook-rules' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      rules: [
        {
          slug: 'legal_msa_review',
          name: 'Legal Review Alert on Negotiation',
          trigger_event: 'crm_deal_stage_changed',
          object_slug: 'deal',
          enabled: true,
          filter_json: { op: 'eq', field: 'to_stage', value: 'negotiation' },
          actions_json: [{ type: 'create_task', title: 'Review MSA redlines before closing', priority: 'high' }],
        },
      ],
    });
  }

  if (joined === 'playbook-rules' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, rule: parsedBody }, { status: 201 });
  }

  if (joined === 'agents/eval/runs' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      runs: [
        {
          id: 'eval-preview-1',
          agent_slug: 'hermes-sdr',
          model_label: 'deterministic',
          dataset_name: 'reply_intent_golden',
          case_count: 10,
          accuracy_bps: 9400,
          opt_out_compliance_bps: 10000,
          stage_gate_violation_count: 0,
          avg_latency_ms: 14,
          passed_promotion_gate: true,
          results_json: { gate_reasons: [] },
          created_at: new Date(Date.now() - 1800_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'agents/eval/runs' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        run: {
          id: `eval-preview-${Date.now()}`,
          agent_slug: String(parsedBody.agent_slug ?? 'hermes-sdr'),
          model_label: parsedBody.mode === 'shadow_ai' ? 'gemini-3.5-flash-lite' : 'deterministic',
          dataset_name: 'reply_intent_golden',
          case_count: 10,
          accuracy_bps: 9500,
          opt_out_compliance_bps: 10000,
          stage_gate_violation_count: 0,
          avg_latency_ms: 18,
          passed_promotion_gate: true,
          results_json: { gate_reasons: [] },
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'agents/eval' && req.method === 'POST') {
    const mode = String(parsedBody.mode ?? 'deterministic');
    const deterministic = {
      mode: 'deterministic',
      provider: 'deterministic',
      model: 'rule-engine-v1',
      total_cases: 10,
      correct_cases: 10,
      accuracy_bps: 10000,
      optout_total: 2,
      optout_correct: 2,
      optout_safety_bps: 10000,
      p50_latency_ms: 1,
      p95_latency_ms: 2,
      passed_release_gate: true,
    };
    const liveAi =
      mode === 'both' || mode === 'live_ai'
        ? {
            mode: 'live_ai',
            provider: 'gemini',
            model: 'gemini-3.5-flash-lite',
            total_cases: 10,
            correct_cases: 10,
            accuracy_bps: 10000,
            optout_total: 2,
            optout_correct: 2,
            optout_safety_bps: 10000,
            p50_latency_ms: 820,
            p95_latency_ms: 1120,
            passed_release_gate: true,
          }
        : undefined;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      report: {
        evaluated_at: new Date().toISOString(),
        case_count: 10,
        deterministic,
        ...(liveAi ? { live_ai: liveAi } : {}),
        disagreements: [],
        overall_passed: true,
      },
    });
  }

  if (joined === 'agents/principals' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      principals: getPreviewGovernanceBootstrap().principals,
    });
  }

  if (joined === 'agents/principals' && req.method === 'POST') {
    const slug = String(parsedBody.slug ?? 'hermes-sdr');
    const apiKey = `acrm_ag_preview_${Date.now().toString(36)}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        api_key: apiKey,
        principal: {
          id: `agent-preview-${Date.now()}`,
          slug,
          display_name: String(parsedBody.display_name ?? 'Hermes SDR'),
          role: 'rep',
          agent_profile: 'sales_copilot',
          key_prefix: apiKey.slice(0, 14),
          autonomy_rung: String(parsedBody.autonomy_rung ?? 'shadow_mode'),
          allowed_tools_json: Array.isArray(parsedBody.allowed_tools) ? parsedBody.allowed_tools : [],
          max_mutations_per_hour: 60,
          accepted_decisions_count: 0,
          declined_decisions_count: 0,
          acceptance_rate_bps: null,
          graduation_eligible: false,
          status: 'active',
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'autopilot/stale-deal-rescue' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        result: {
          outcome: 'proposed',
          proposal: {
            id: `prop-rescue-${Date.now()}`,
            headline: 'Stale deal rescue follow-up drafted from latest deal memory',
            payload: { buyer_email: parsedBody.buyer_email ?? 'maya@example.com' },
          },
          queued: { id: `prop-rescue-${Date.now()}` },
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'autopilot/pricing-objection' && req.method === 'POST') {
    const reqBps = Number(parsedBody.requested_discount_bps ?? 1000);
    const maxBps = Number(parsedBody.max_auto_discount_bps ?? 1000);
    const offeredBps = Math.min(reqBps, maxBps);
    const escalated = reqBps > maxBps;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        result: {
          outcome: escalated ? 'escalated' : 'within_policy',
          offeredDiscountBps: offeredBps,
          maxAutoDiscountBps: maxBps,
          requires_executive_approval: escalated,
          queued: { id: `prop-counter-${Date.now()}` },
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'workers/status' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      heartbeat: {
        status: 'healthy',
        worker_version: '2.1.0',
        shadow_mode: false,
        last_tick_at: new Date(Date.now() - 90_000).toISOString(),
        webhooks_retried: 2,
        webhooks_delivered: 2,
        rotting_escalated: 1,
        mailboxes_polled: 3,
        cadences_advanced: 4,
        last_error: null,
      },
    });
  }

  if (joined === 'webhooks/transcripts/config' && req.method === 'GET') {
    const providers = ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'].map((provider) => ({
      provider,
      public_webhook_url: `https://api.crm.archwayai.com/v1/public/webhooks/transcripts/org_demo/${provider}`,
      signature_headers: ['x-archway-signature', 'x-hub-signature-256'],
      signing_secret_prefix: 'preview_hm...',
    }));
    return NextResponse.json({ ok: true, previewMode: true, org_id: 'org_demo', providers });
  }

  const transcriptMatch = joined.match(/^webhooks\/transcripts\/([a-z_]+)$/);

  if (transcriptMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      dry_run: !parsedBody.deal_id,
      meddpicc: {
        metrics: [{ value: '20 wholesale pallets for Q1 rollout', quote: 'We want to move 20 pallets in Q1 across Portland and Boise.', speaker: 'Maya Chen' }],
        economic_buyer: [{ value: 'Daniel Ortiz (CFO)', quote: 'Our CFO Daniel Ortiz signs off on Net-30 terms above $40k.', speaker: 'Maya Chen' }],
        decision_criteria: [{ value: 'Cold-chain service standards and SOC 2 compliance', quote: 'Cold-chain dock delivery and SOC 2 are required before PO issuance.', speaker: 'Maya Chen' }],
        champion: [{ value: 'Maya Chen (VP of Wholesale Buying)', quote: 'I am championing this internally for Friday close.', speaker: 'Maya Chen' }],
        next_steps: [{ value: 'Send revised Quote v2 and MSA redline', quote: 'Send over Quote v2 and legal will return redlines Thursday.', speaker: 'Maya Chen' }],
        risk_flags: [],
        confidence_bps: 9200,
      },
      stageGateDiffProposal: parsedBody.deal_id
        ? {
            headline: 'Fill missing stage-gate fields from call transcript',
            payload: {
              field_diff: [{ field: 'close_date', proposed_value: '2026-12-30', quote: 'We want to execute by Friday.' }],
              still_missing: [],
            },
          }
        : null,
      queued_proposal: parsedBody.deal_id ? { id: `prop-tr-${Date.now()}` } : null,
      activity_id: parsedBody.deal_id ? `act-tr-${Date.now()}` : null,
    });
  }

  if ((joined === 'agent/ask' || joined === 'agent/ask/v2') && req.method === 'POST') {
    const question = String(parsedBody.question ?? 'What should I focus on today?');
    const scopeSlug = typeof parsedBody.record_object_slug === 'string' ? parsedBody.record_object_slug : null;
    const scopeId = typeof parsedBody.record_id === 'string' ? parsedBody.record_id : null;
    const scoped = scopeSlug && scopeId ? getDemoRecordContext(scopeSlug, scopeId) : null;
    if ((scopeId || scopeSlug) && !scoped) {
      return NextResponse.json({ok:false,error:{code:'NOT_FOUND',message:'This sample record is unavailable.'}}, {status:404});
    }
    const deals = scoped ? (scopeSlug === 'deal' ? [scoped.record] : scoped.related.deals) : DEMO_DEALS;
    const openDeals = deals.filter(deal => deal.status === 'open');
    const scopedRecord = scoped && scopeSlug ? [{
      id: String(scoped.record.id), object_slug: scopeSlug, title: recordDisplayTitle(scopeSlug, scoped.record),
      href: `/records/${scopeSlug}/${String(scoped.record.id)}`,
    }] : [];
    const citations = [...scopedRecord, ...openDeals.filter(deal => deal.id !== scopeId).map(deal => ({
      id: String(deal.id), object_slug: 'deal', title: String(deal.title), href: `/records/deal/${String(deal.id)}`,
    }))];
    const brief = openDeals.map(deal => {
      const amount = typeof deal.amount_cents === 'number' && typeof deal.currency === 'string'
        ? `, ${formatCurrencyCents(deal.amount_cents, deal.currency)}` : '';
      const age = typeof deal.days_in_stage === 'number' ? `, ${deal.days_in_stage} ${deal.days_in_stage === 1 ? 'day' : 'days'} in this stage` : '';
      return `- ${String(deal.title)} · ${formatHumanLabel(String(deal.stage_slug ?? ''))}${amount}${age}${deal.is_rotting ? ' (over the stage limit)' : ''}.`;
    });
    const next = openDeals.find(deal => deal.is_rotting) ?? openDeals[0];
    const sessionId = `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      session_id: sessionId,
      question,
      answer_markdown: brief.length
        ? `### Open deals in the sample data\n\n${brief.join('\n')}`
        : 'No open deals are linked to this record in the sample data.',
      citations,
      proposed_actions: next ? [
        {
          id: 'act_preview_task_1',
          kind: 'create_task',
          title: `Follow up on ${String(next.title)}`,
          rationale: 'Confirm the next step with the deal owner.',
          risk: 'standard',
          requires_approval: true,
          object_slug: 'deal',
          record_id: String(next.id),
          payload: { object_slug: 'deal', record_id: String(next.id), title: `Follow up on ${String(next.title)}` },
        },
      ] : [],
      ai_meta: { provider: 'deterministic', model: 'preview-grounded-v1', usedLlm: false, latencyMs: 14 },
      created_at: new Date().toISOString(),
    });
  }

  if (joined === 'agent/ask/execute' && req.method === 'POST') {
    const mode = parsedBody.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
    return NextResponse.json({
      ok: true,
      previewMode: true,
      action_id: String(parsedBody.action_id ?? 'act_preview_task_1'),
      mode,
      status: mode === 'queue_autopilot' ? 'queued_autopilot' : 'executed',
      summary: mode === 'queue_autopilot' ? 'Queued in Today approvals (preview)' : 'Created follow-up task (preview)',
      result: {},
    });
  }

  if (joined === 'agent/ask/history' && req.method === 'GET') {
    const topDeal = DEMO_DEALS[0]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      sessions: [
        {
          id: '01890000-0000-7000-8000-000000000901',
          question: 'Which deals are at risk and why?',
          answer_markdown: `**${String(topDeal.title)}** needs a follow-up before Friday to protect the $48,000 Q1 rollout.`,
          citations_json: [{ id: String(topDeal.id), object_slug: 'deal', title: String(topDeal.title), href: `/records/deal/${String(topDeal.id)}` }],
          proposed_actions_json: [],
          executed_actions_json: [],
          ai_provider: 'deterministic',
          latency_ms: 12,
          created_at: new Date(Date.now() - 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'filesystem' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mode: 'standalone',
      files: [
        {
          id: '01890000-0000-7000-8000-000000001001',
          root: 'knowledge',
          scope: 'workspace',
          path: 'knowledge/workspace/icp-and-pricing.md',
          title: 'B2B Wholesale ICP & Net-30 Tier Pricing',
          tldr: 'Target regional specialty grocers and roasters ordering 10+ pallets per quarter; Net-30 requires CFO sign-off above $40k.',
          content_markdown: '# B2B Wholesale ICP & Pricing\n\n- Ideal buyers: Regional specialty roasters and cold-chain grocers.\n- Standard discount ceiling without Deal Desk approval: 10%.\n- Net-30 terms above $40k require Finance approval.',
          updated_at: new Date().toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000001002',
          root: 'skills',
          scope: 'system',
          path: 'skills/system/meddicc-qualification.md',
          title: 'MEDDICC Deal Qualification',
          tldr: 'Audit Metrics, Economic Buyer, Decision Criteria, Decision Process, Identify Pain, Champion, and Competition.',
          content_markdown: '# MEDDICC Deal Qualification\n\n1. Verify quantified metrics.\n2. Confirm Economic Buyer engagement.\n3. Document Decision Criteria and Paper Process.\n4. Flag missing fields before Proposal stage.',
          updated_at: new Date().toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000001003',
          root: 'skills',
          scope: 'system',
          path: 'skills/system/stale-deal-rescue.md',
          title: 'Stale Deal Rescue Playbook',
          tldr: 'Diagnose silent deals past stage time limit and propose a low-friction executive re-engagement.',
          content_markdown: '# Stale Deal Rescue\n\n1. Check consent and Helpdesk P1 tickets.\n2. Reference the last concrete buyer metric.\n3. Propose a 10-minute alignment check.',
          updated_at: new Date().toISOString(),
        },
      ],
    });
  }

  if (joined.startsWith('filesystem/') && req.method === 'GET') {
    const filePath = decodeURIComponent(joined.slice('filesystem/'.length));
    return NextResponse.json({
      ok: true,
      previewMode: true,
      file: {
        path: filePath,
        root: filePath.startsWith('skills/') ? 'skills' : 'knowledge',
        scope: filePath.includes('/system/') ? 'system' : filePath.includes('/user/') ? 'user' : 'workspace',
        title: filePath.split('/').pop() ?? filePath,
        tldr: 'Preview markdown file.',
        content_markdown: `# ${filePath}\n\nPreview content for ${filePath}.`,
      },
    });
  }

  if (joined.startsWith('filesystem/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const filePath = decodeURIComponent(joined.slice('filesystem/'.length));
    return NextResponse.json({ ok: true, previewMode: true, path: filePath, deleted: req.method === 'DELETE' });
  }

  if (joined === 'kb/propose' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, mode: 'standalone', proposal: parsedBody }, { status: 201 });
  }

  if (joined === 'agent/memory' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      memories: [
        {
          id: '01890000-0000-7000-8000-000000001101',
          kind: 'preference',
          content: 'Keep executive summaries under 4 bullets and lead with dollar impact.',
          created_at: new Date().toISOString(),
        },
      ],
    });
  }

  if (joined === 'agent/memory' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        memory: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          kind: String(parsedBody.kind ?? 'preference'),
          content: String(parsedBody.content ?? ''),
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  if (joined.startsWith('agent/memory/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'governance/policies' && (req.method === 'GET' || req.method === 'PUT')) {
    const policies = [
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
    ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      policies: Array.isArray(parsedBody.policies) ? parsedBody.policies : policies,
    });
  }

  if (joined === 'agent/settings' && (req.method === 'GET' || req.method === 'PUT')) {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      settings: {
        record_edits: String(parsedBody.record_edits ?? 'ask'),
        external_calls: String(parsedBody.external_calls ?? 'ask'),
        delete_always_confirms: true,
      },
    });
  }

  if (joined === 'connectors/mcp' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      connectors: [
        {
          id: '01890000-0000-7000-8000-000000001201',
          slug: 'archway-kb',
          name: 'Archway Knowledge (archway.kb.v1)',
          endpoint_url: 'https://kb.archwayai.com/v1/mcp',
          transport: 'archway_estate',
          auth_mode: 'estate_oidc',
          credential_ref: 'connect:archway-kb',
          allow_in_playbooks: true,
          allow_writes: false,
          status: 'active',
          discovered_tools_json: [
            { name: 'kb_search', readOnlyHint: true },
            { name: 'kb_read', readOnlyHint: true },
            { name: 'kb_context', readOnlyHint: true },
            { name: 'kb_propose_update', readOnlyHint: false },
          ],
        },
      ],
    });
  }

  if (joined === 'connectors/mcp' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, connector: parsedBody }, { status: 201 });
  }

  if (joined.startsWith('connectors/mcp/') && joined.endsWith('/discover') && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, discovered_count: 4, tools: [] });
  }

  if (joined.startsWith('connectors/mcp/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'governance/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewGovernanceBootstrap());
  }

  if (joined === 'agent-proposals' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        proposal: {
          id: `prop-prev-${Date.now()}`,
          status: 'pending',
          headline: String(parsedBody.headline ?? 'Follow-up draft queued'),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'warrants/pending' && req.method === 'GET') {
    const rawStatus = (req.nextUrl.searchParams.get('status') ?? 'pending').trim();
    const rawLimit = Number(req.nextUrl.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
    const sample = getPreviewWarrants();
    const warrants =
      rawStatus === 'all' ? sample.slice(0, limit) : sample.filter((w) => w.status === rawStatus).slice(0, limit);
    return NextResponse.json(
      { ok: true, previewMode: true, mode: 'local', warrants },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantApproveMatch = joined.match(/^warrants\/([^/]+)\/approve$/);

  if (warrantApproveMatch && req.method === 'POST') {
    const actionId = warrantApproveMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    if (found.status !== 'pending') {
      return previewError(
        409,
        'WARRANT_NOT_PENDING',
        `Local warrant '${actionId}' cannot be approved from status '${found.status}'`,
      );
    }
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const updated = {
      ...found,
      status: 'approved' as const,
      approved_by: 'user:preview_admin',
      expires_at: expiresAt,
      updated_at: nowIso,
    };
    const warrantToken = `war_local_v1.${actionId}.preview_sample_sig`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        actionId,
        status: updated.status,
        warrant_token: warrantToken,
        expires_at: expiresAt,
        warrant: updated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantRejectMatch = joined.match(/^warrants\/([^/]+)\/reject$/);

  if (warrantRejectMatch && req.method === 'POST') {
    const actionId = warrantRejectMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    if (found.status !== 'pending') {
      return previewError(
        409,
        'WARRANT_NOT_PENDING',
        `Local warrant '${actionId}' cannot be rejected from status '${found.status}'`,
      );
    }
    const reason =
      typeof parsedBody.reason === 'string' && parsedBody.reason.trim()
        ? parsedBody.reason.trim().slice(0, 500)
        : 'Rejected by administrator';
    const updated = {
      ...found,
      status: 'rejected' as const,
      approved_by: 'user:preview_admin',
      reason,
      updated_at: new Date().toISOString(),
    };
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        actionId,
        status: updated.status,
        warrant: updated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'ops/delivery-health' && req.method === 'GET') {
    return NextResponse.json(
      { ok: true, previewMode: true, ...getPreviewDeliveryHealthSnapshot() },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsDispatchResolveMatch = joined.match(
    /^ops\/delivery-health\/cadence-dispatches\/([^/]+)\/(\d+)\/resolve$/,
  );

  if (opsDispatchResolveMatch && req.method === 'POST') {
    const runId = opsDispatchResolveMatch[1]!;
    const stepIndex = Number(opsDispatchResolveMatch[2]!);
    const action = parsedBody.action;
    if (
      action !== 'confirm_sent' &&
      action !== 'release_for_retry' &&
      action !== 'advance_acknowledged'
    ) {
      return previewError(
        422,
        'INVALID_REQUEST',
        "action must be 'confirm_sent', 'release_for_retry', or 'advance_acknowledged'",
      );
    }
    const nowIso = new Date().toISOString();
    const receiptId =
      action === 'advance_acknowledged'
        ? (typeof parsedBody.receipt_id === 'string' && parsedBody.receipt_id.trim()
            ? parsedBody.receipt_id.trim()
            : `provider_ack:preview:${stepIndex}`)
        : action === 'confirm_sent'
          ? (typeof parsedBody.receipt_id === 'string' && parsedBody.receipt_id.trim()
              ? parsedBody.receipt_id.trim()
              : `manual_confirmed:preview:${Date.now()}`)
          : `archway_released_for_retry:preview:${Date.now()}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        run_id: runId,
        step_index: stepIndex,
        action,
        receipt_id: receiptId,
        acknowledged_at: nowIso,
        already_resolved: false,
        released: action === 'release_for_retry',
        run_status: 'active',
        current_step: action === 'release_for_retry' ? stepIndex : stepIndex + 1,
        next_run_at: nowIso,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsBuyerRetryMatch = joined.match(/^ops\/delivery-health\/buyer-outbox\/([^/]+)\/(retry|confirm-sent)$/);

  if (opsBuyerRetryMatch && req.method === 'POST') {
    let effectKey: string;
    try {
      effectKey = decodeURIComponent(opsBuyerRetryMatch[1]!);
    } catch {
      return previewError(400, 'INVALID_REQUEST', 'Malformed URL encoding in effectKey');
    }
    const actionKind = opsBuyerRetryMatch[2]!;
    const nowIso = new Date().toISOString();
    const kind = effectKey.startsWith('booking_create:') ? 'booking_created' : 'quote_accepted';
    const manualMsgId =
      actionKind === 'confirm-sent' && typeof parsedBody.provider_message_id === 'string' && parsedBody.provider_message_id.trim()
        ? parsedBody.provider_message_id.trim()
        : actionKind === 'confirm-sent'
          ? `manual_confirmed:preview:${Date.now()}`
          : undefined;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        already_completed: false,
        item: {
          org_id: 'org_demo',
          effect_key: effectKey,
          kind,
          payload_json: {},
          step_receipts_json: {
            mail_sent: {
              completed_at: nowIso,
              ...(actionKind === 'confirm-sent'
                ? { provider: 'manual_confirmed', message_id: manualMsgId }
                : {}),
            },
          },
          status: 'completed',
          attempts: 1,
          lease_id: null,
          next_attempt_at: null,
          last_error: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
        drained: {
          claimed: 1,
          completed: 1,
          retrying: 0,
          deadLettered: 0,
          results: [
            {
              effectKey,
              kind,
              status: 'completed',
              deliveryPending: false,
              pendingEffects: [],
              estateHandoff: null,
              cadencesPaused: 0,
              calendarEvent: null,
            },
          ],
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsQuoteReconcileMatch = joined.match(
    /^ops\/delivery-health\/quotes\/([^/]+)\/(confirm-sent|release-for-retry)$/,
  );

  if (opsQuoteReconcileMatch && req.method === 'POST') {
    const quoteId = opsQuoteReconcileMatch[1]!;
    const actionKind = opsQuoteReconcileMatch[2]!;
    const reason = typeof parsedBody.reason === 'string' ? parsedBody.reason.trim() : '';
    if (!reason) {
      return previewError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }
    const nowIso = new Date().toISOString();
    const deliveryStatus = actionKind === 'confirm-sent' ? 'provider_accepted' : 'failed';
    const providerMsgId =
      actionKind === 'confirm-sent' &&
      typeof parsedBody.provider_message_id === 'string' &&
      parsedBody.provider_message_id.trim()
        ? parsedBody.provider_message_id.trim()
        : actionKind === 'confirm-sent'
          ? `manual_confirmed:preview:${Date.now()}`
          : null;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        already_resolved: false,
        quote: {
          id: quoteId,
          status: actionKind === 'confirm-sent' ? 'sent' : 'draft',
          delivery_status: deliveryStatus,
          provider_message_id: providerMsgId,
          updated_at: nowIso,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantDetailMatch = joined.match(/^warrants\/([^/]+)$/);

  if (warrantDetailMatch && req.method === 'GET') {
    const actionId = warrantDetailMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    return NextResponse.json(
      { ok: true, previewMode: true, mode: 'local', warrant: found },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return null;
}
