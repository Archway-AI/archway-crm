import { NextResponse } from 'next/server';
import {
  gtmCaptureRequestSchema,
  gtmConfigBundleSchema,
} from '@archwayai/crm-contracts';
import {
  DEMO_COMPANIES,
  DEMO_DEALS,
  DEMO_METADATA,
  DEMO_OWNERS,
  getDemoPipelineBoard,
} from '@/lib/demo-data';
import { getPreviewReportsBootstrap } from '@/lib/preview-bootstraps';
import { getCurrentQuarter } from '@/lib/quarters';
import { previewError, type PreviewRequestContext } from '@/lib/preview-simulator/types';

export function handleAnalyticsAndSubscriptionsPreview(ctx: PreviewRequestContext): Response | null {
  const { req, path, joined, parsedBody, actorId } = ctx;

  if (joined === 'analytics/revenue' && req.method === 'GET') {
    const { measures } = getPreviewReportsBootstrap();
    return NextResponse.json({ ok: true, previewMode: true, measures });
  }

  const buildPreviewTotalsByCurrency = (deals: Array<Record<string, unknown>>) => {
    const map: Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount: number }> = {};
    for (const d of deals) {
      const ccy = typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
      const entry = map[ccy] ?? { dealCount: 0, rawCents: 0, weightedCents: 0, rottingCount: 0 };
      entry.dealCount += 1;
      entry.rawCents += Number(d.amount_cents ?? 0);
      entry.weightedCents += Number(d.weighted_cents ?? 0);
      if (d.is_rotting) entry.rottingCount += 1;
      map[ccy] = entry;
    }
    return map;
  };

  const filterAndSortPreviewDeals = (
    deals: Array<Record<string, unknown>>,
    searchParams: URLSearchParams,
  ) => {
    const ownerId = searchParams.get('owner_id')?.trim() || '';
    const q = searchParams.get('q')?.trim().toLowerCase() || '';
    const rottingOnly = ['true', '1'].includes((searchParams.get('rotting_only') ?? '').trim().toLowerCase());
    const sort = searchParams.get('sort') === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const filtered = deals.filter((d) => {
      if (ownerId && String(d.owner_id ?? '') !== ownerId) return false;
      if (rottingOnly && !d.is_rotting) return false;
      if (q) {
        const title = String(d.title ?? '').toLowerCase();
        const company = String(d.company_name ?? '').toLowerCase();
        if (!title.includes(q) && !company.includes(q)) return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      if (sort === 'updated_desc') {
        const cmp = String(b.updated_at ?? b.stage_entered_at ?? '').localeCompare(
          String(a.updated_at ?? a.stage_entered_at ?? ''),
        );
        if (cmp !== 0) return cmp;
      } else {
        const cmp = Number(b.amount_cents ?? 0) - Number(a.amount_cents ?? 0);
        if (cmp !== 0) return cmp;
      }
      return String(b.id ?? '').localeCompare(String(a.id ?? ''));
    });
    return { filtered, sort };
  };

  const summarizePreviewTotals = (
    totalsByCurrency: Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount: number }>,
  ) => {
    const codes = Object.keys(totalsByCurrency);
    if (codes.length === 0) {
      return { rawCents: 0 as number | null, weightedCents: 0 as number | null, currency: 'USD' as string | null };
    }
    if (codes.length === 1) {
      const only = totalsByCurrency[codes[0]!]!;
      return { rawCents: only.rawCents as number | null, weightedCents: only.weightedCents as number | null, currency: codes[0]! as string | null };
    }
    return { rawCents: null as number | null, weightedCents: null as number | null, currency: null as string | null };
  };

  const boardSlugMatch = /^pipelines\/([^/]+)\/board$/.exec(joined);

  if ((joined === 'pipelines/board' || boardSlugMatch) && req.method === 'GET') {
    const base = getDemoPipelineBoard();
    const sp = req.nextUrl.searchParams;
    const rawLimit = sp.get('stage_limit');
    const stageLimit =
      rawLimit !== null && /^\d+$/.test(rawLimit) ? Math.max(0, Math.min(200, Number(rawLimit))) : 25;
    const allBaseDeals = base.columns.flatMap((c) => c.deals as Array<Record<string, unknown>>);
    const availableOwners = Array.from(
      new Set(allBaseDeals.map((d) => (typeof d.owner_id === 'string' ? d.owner_id : '')).filter(Boolean)),
    ).sort();
    const sort = sp.get('sort') === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const allFiltered: Array<Record<string, unknown>> = [];
    const columns = base.columns.map((col) => {
      const { filtered } = filterAndSortPreviewDeals(col.deals as Array<Record<string, unknown>>, sp);
      allFiltered.push(...filtered);
      const totalsByCurrency = buildPreviewTotalsByCurrency(filtered);
      const colSummary = summarizePreviewTotals(totalsByCurrency);
      const page = stageLimit === 0 ? [] : filtered.slice(0, stageLimit);
      const hasMore = stageLimit === 0 ? filtered.length > 0 : filtered.length > stageLimit;
      const nextCursor =
        hasMore && stageLimit > 0
          ? Buffer.from(JSON.stringify({ s: sort, offset: stageLimit }), 'utf8').toString('base64url')
          : null;
      return {
        ...col,
        dealCount: filtered.length,
        rottingCount: filtered.filter((d) => Boolean(d.is_rotting)).length,
        rawCents: colSummary.rawCents,
        weightedCents: colSummary.weightedCents,
        totalsByCurrency,
        nextCursor,
        hasMore,
        deals: page,
      };
    });
    const openFiltered = allFiltered.filter((d) => d.status === 'open');
    const allTotalsByCurrency = buildPreviewTotalsByCurrency(allFiltered);
    const allSummary = summarizePreviewTotals(allTotalsByCurrency);
    return NextResponse.json({
      ok: true,
      previewMode: true,
      ...base,
      sqlScopedAggregates: false,
      paginated: true,
      stageLimit,
      sort,
      availableOwners,
      totals: {
        ...base.totals,
        dealCount: allFiltered.length,
        openDealCount: openFiltered.length,
        rottingCount: allFiltered.filter((d) => Boolean(d.is_rotting)).length,
        rawCents: allSummary.rawCents,
        weightedCents: allSummary.weightedCents,
        currency: allSummary.currency,
        totalsByCurrency: allTotalsByCurrency,
        openTotalsByCurrency: buildPreviewTotalsByCurrency(openFiltered),
      },
      columns,
    });
  }

  const stageDealsMatch = /^pipelines\/([^/]+)\/stages\/([^/]+)\/deals$/.exec(joined);

  if (stageDealsMatch && req.method === 'GET') {
    const [, pipelineSlug, stageSlug] = stageDealsMatch;
    const base = getDemoPipelineBoard();
    const col = base.columns.find((c) => String(c.stage.slug) === stageSlug);
    if (!col) {
      return previewError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
    }
    const sp = req.nextUrl.searchParams;
    const rawLimit = sp.get('limit');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Math.max(1, Math.min(200, Number(rawLimit))) : 25;
    const { filtered, sort } = filterAndSortPreviewDeals(col.deals as Array<Record<string, unknown>>, sp);
    let offset = 0;
    const rawCursor = sp.get('cursor')?.trim();
    if (rawCursor) {
      try {
        const parsed = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')) as {
          s?: string;
          offset?: number;
        };
        if (parsed.s !== sort || typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
          return previewError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
        }
        offset = parsed.offset;
      } catch {
        return previewError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
      }
    }
    const page = filtered.slice(offset, offset + limit);
    const hasMore = offset + limit < filtered.length;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ s: sort, offset: offset + limit }), 'utf8').toString('base64url')
      : null;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pipeline_slug: pipelineSlug,
      stage_slug: stageSlug,
      deals: page,
      next_cursor: nextCursor,
      has_more: hasMore,
    });
  }

  if (joined === 'pipelines' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pipelines: DEMO_METADATA.pipelines.map(pipeline => {
        const deals = DEMO_DEALS.filter(deal => deal.pipeline_slug === pipeline.slug);
        return {
          ...pipeline, id: pipeline.slug, currency: 'USD', deal_count: deals.length,
          open_deal_count: deals.filter(deal => deal.status === 'open').length,
          stages: pipeline.stages.map(stage => {
            const inStage = deals.filter(deal => deal.stage_slug === stage.slug);
            return {...stage, deal_count:inStage.length, open_deal_count:inStage.filter(deal => deal.status === 'open').length};
          }),
        };
      }),
    });
  }

  if (joined === 'forecast' && req.method === 'GET') {
    const q = req.nextUrl.searchParams.get('quarter') || getCurrentQuarter();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      forecast: {
        quarter: q,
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
          { ...DEMO_OWNERS.alice, quota_cents: 40_000_000, closed_won_cents: 24_000_000, commit_cents: 12_500_000, best_case_cents: 4_800_000, weighted_pipeline_cents: 13_505_000, deal_count: 5 },
          { ...DEMO_OWNERS.marcus, quota_cents: 20_000_000, closed_won_cents: 10_200_000, commit_cents: 0, best_case_cents: 0, weighted_pipeline_cents: 1_120_000, deal_count: 3 },
        ],
      },
    });
  }

  if (joined === 'analytics/attribution' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      attribution: {
        currency: 'USD',
        by_channel: [
          { channel: 'warm_intro', touch_count: 8, deal_count: 4, closed_won_credit_cents: 18_500_000, open_pipeline_credit_cents: 9_600_000 },
          { channel: 'trade_show', touch_count: 6, deal_count: 3, closed_won_credit_cents: 10_200_000, open_pipeline_credit_cents: 6_400_000 },
          { channel: 'inbound_portal', touch_count: 5, deal_count: 3, closed_won_credit_cents: 5_500_000, open_pipeline_credit_cents: 4_500_000 },
        ],
      },
    });
  }

  if (joined === 'analytics/snapshots' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true });
  }

  if (joined === 'reports/widgets' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      widgets: [
        {
          slug: 'pipeline_by_stage',
          title: 'Open Pipeline by Stage',
          widget_type: 'bar',
          object_slug: 'deal',
          metric: 'sum_amount_cents',
          group_by: 'stage_slug',
          filter_json: null,
        },
        {
          slug: 'arr_by_industry',
          title: 'Account ARR by Industry',
          widget_type: 'bar',
          object_slug: 'company',
          metric: 'sum_arr_cents',
          group_by: 'industry',
          filter_json: null,
        },
      ],
    });
  }

  if (joined === 'reports/widgets' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, widget: parsedBody }, { status: 201 });
  }

  if (joined === 'analytics/query' && req.method === 'POST') {
    const objSlug = String(parsedBody.object_slug ?? 'deal');
    const groupBy = parsedBody.group_by ? String(parsedBody.group_by) : null;
    const rows =
      objSlug === 'company'
        ? [
            { group_key: 'Specialty Beverage', value: 18_400_000, record_count: 4, currencies: ['USD'] },
            { group_key: 'Cold-Chain Logistics', value: 11_200_000, record_count: 3, currencies: ['USD'] },
            { group_key: 'Organic Retail', value: 6_500_000, record_count: 2, currencies: ['USD'] },
          ]
        : [
            { group_key: 'proposal', value: 14_800_000, record_count: 4, currencies: ['USD'] },
            { group_key: 'negotiation', value: 9_600_000, record_count: 2, currencies: ['USD'] },
            { group_key: 'qualified', value: 5_200_000, record_count: 3, currencies: ['USD'] },
          ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      result: {
        object_slug: objSlug,
        metric: String(parsedBody.metric ?? 'count'),
        group_by: groupBy,
        rows: groupBy ? rows : [{ group_key: null, value: rows.reduce((s, r) => s + r.value, 0), record_count: 9, currencies: ['USD'] }],
        truncated: false,
      },
    });
  }

  if (joined === 'estate/signals' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      currency: 'USD',
      excluded_currencies: [],
      commerce_orders_count: 3,
      commerce_gmv_cents: 14_200_000,
      subscription_mrr_cents: 1_850_000,
      subscription_risk_band: 'watch',
      open_critical_tickets: 1,
      campaign_touches_count: 4,
      upsell_blocked: true,
      upsell_blocked_reason: 'Open critical Helpdesk ticket requires resolution before issuing upsell or renewal expansion quotes.',
      signals: [
        {
          source: 'helpdesk',
          severity: 'critical',
          headline: 'P1 Cold-chain pallet delivery exception',
          detail: 'Ticket #HD-4921 escalated for Northstar Roasters.',
          occurred_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
        {
          source: 'commerce',
          severity: 'info',
          headline: 'Wholesale Order #ORD-8821 ($48,000)',
          detail: 'Paid via Net-30 ACH settlement.',
          occurred_at: new Date(Date.now() - 36 * 3600_000).toISOString(),
        },
        {
          source: 'subscriptions',
          severity: 'warning',
          headline: 'Annual replenishment contract renewal in 42 days',
          detail: '$18,500/mo recurring wholesale tier.',
          occurred_at: new Date(Date.now() - 72 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'reports/bootstrap' && req.method === 'GET') {
    const q = req.nextUrl.searchParams.get('quarter') || getCurrentQuarter();
    return NextResponse.json(getPreviewReportsBootstrap(q));
  }

  if (joined === 'analytics/origin-buckets' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap(getCurrentQuarter());
    return NextResponse.json({ ok: true, previewMode: true, origin_buckets: boot.origin_buckets });
  }

  if (joined === 'analytics/revival-radar' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap(getCurrentQuarter());
    return NextResponse.json({ ok: true, previewMode: true, revival_radar: boot.revival_radar });
  }

  if (joined === 'revivals/queue-proposals' && req.method === 'POST') {
    const explicit = Array.isArray(parsedBody.deal_ids) ? parsedBody.deal_ids.length : 0;
    const queued = explicit > 0 ? explicit : 2;
    return NextResponse.json({ ok: true, previewMode: true, queued, skipped: 0, eligible_count: queued });
  }

  if (joined === 'reports/executive-digest' && req.method === 'POST') {
    const quarter = typeof parsedBody.quarter === 'string' ? parsedBody.quarter : getCurrentQuarter();
    const { measures, origin_buckets, revival_radar, threading_gaps } = getPreviewReportsBootstrap(quarter);
    const headline = `${quarter} · ${revival_radar.counts.ready_now} deals ready for follow-up`;
    return NextResponse.json({
      ok: true, previewMode: true, webhooks_dispatched: false,
      digest: {
        quarter, currency: null, generated_at: new Date().toISOString(), headline,
        kpis: { open_pipeline_cents: measures.open_pipeline_cents, weighted_pipeline_cents: measures.weighted_pipeline_cents },
        at_risk_deals: [],
        gtm_command_center: {
          high_lane_share_pct: origin_buckets.motion_lanes.high_share_pct,
          top_origin_bucket: origin_buckets.buckets[0]?.label ?? null,
          revivable_pipeline_cents: revival_radar.total_revivable_pipeline_cents,
          ready_revivals: revival_radar.counts.ready_now,
          single_threaded_deals: threading_gaps.single_threaded_count,
          threading_at_risk_cents: threading_gaps.at_risk_pipeline_cents,
          dreaming_has_drift: true,
        },
        recommended_actions: ['Review lost deals that are ready for follow-up.'],
        markdown: headline, slack_summary: headline,
      },
    });
  }

  if (joined === 'reports/evidence-drop' && req.method === 'POST') {
    const q = typeof parsedBody.quarter === 'string' && parsedBody.quarter.trim() ? parsedBody.quarter.trim() : getCurrentQuarter();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      evidence_drop: {
        generated_at: new Date().toISOString(),
        quarter: q,
        zero_pii_verified: true,
        headline: `GTM Evidence Drop (${q}): LinkedIn Post Engager converts at 100% across 50 routed leads`,
        stats: {
          sample_leads: 50,
          active_buckets: 4,
          decided_deals: 7,
          overall_win_rate_pct: 71,
          quote_acceptance_pct: 67,
          high_lane_share_pct: 6,
          dynamic_promotions: 4,
          revival_opportunities: 2,
          top_bucket_label: 'LinkedIn Post Engager',
          top_bucket_win_rate_pct: 100,
          top_bucket_avg_motion_days: 19,
        },
        bucket_benchmarks: [
          { bucket_label: 'LinkedIn Post Engager', category: 'linkedin_profile', leads_count: 14, win_rate_pct: 100, avg_won_days_in_motion: 19, high_lane_share_pct: 14 },
          { bucket_label: 'Interactive Pricing Estimator', category: 'website', leads_count: 6, win_rate_pct: 50, avg_won_days_in_motion: 14, high_lane_share_pct: 17 },
          { bucket_label: 'Website Lead Form', category: 'website', leads_count: 12, win_rate_pct: 100, avg_won_days_in_motion: 31, high_lane_share_pct: 0 },
          { bucket_label: 'Outbound Sequence', category: 'product_other', leads_count: 18, win_rate_pct: 0, avg_won_days_in_motion: null, high_lane_share_pct: 0 },
        ],
        loss_themes: [
          { theme: 'Incumbent Contract Lock-in', count: 1, share_pct: 50 },
          { theme: 'Budget Freeze or Pricing Fit', count: 1, share_pct: 50 },
        ],
        linkedin_post: `We pulled 50 routed leads and 7 decided deals from our ${q} GTM telemetry (zero customer PII).\n\nThree numbers stood out:\n1. Top origin bucket: LinkedIn Post Engager at 100% win rate (19d avg cycle).\n2. Manual focus discipline: 6% of leads reached the HIGH manual lane, including 4 leads promoted automatically after a second intent touch.\n3. Top loss driver: Incumbent Contract Lock-in accounted for 50% of recorded closed-lost reasons. 2 closed-lost accounts now sit on timed revival alerts.\n\nLocking immutable first-touch origin buckets on Day 1 changes where you spend GTM hours.`,
        markdown: `# GTM Evidence Drop (${q}): LinkedIn Post Engager converts at 100% across 50 routed leads\n\nAggregated from anonymized CRM pipeline telemetry with zero customer PII.\n\n## Key findings\n- Routed lead sample: 50 deduplicated contacts across 4 active origin buckets.\n- Overall win rate: 71% across 7 decided opportunities (quote acceptance 67%).\n- Manual HIGH lane share: 6% of routed leads against a 5% focus target (4 dynamic promotions).`,
      },
    });
  }

  const gtmJourneyMatch = joined.match(/^records\/(person|company|deal)\/([^/]+)\/gtm-journey$/);

  if (gtmJourneyMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      journey: {
        object_slug: gtmJourneyMatch[1],
        record_id: gtmJourneyMatch[2],
        origin_bucket: 'linkedin_post_engager',
        origin_label: 'LinkedIn Post Engager',
        origin_captured_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
        first_seen_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
        last_seen_at: new Date(Date.now() - 3_600_000 * 4).toISOString(),
        motion_lane: 'MID',
        previous_motion_lane: 'LOW',
        promoted: true,
        gtm_score: 74,
        fit_score: 36,
        intent_score: 26,
        capture_event_count: 3,
        distinct_bucket_count: 2,
        heard_about_us: 'YouTube + Claude search',
        viewed_paths: ['/pricing', '/docs'],
        skipped_paths: ['/security', '/case-studies'],
        stuck_signal: 'Repeated 2x views on /pricing without completing step',
        return_stroke: null,
        touches: [
          {
            bucket: 'linkedin_post_engager',
            bucket_label: 'LinkedIn Post Engager',
            event: 'commented_on_post',
            signal_score: 48,
            captured_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
            source_url: 'https://www.linkedin.com/in/maya-chen',
          },
          {
            bucket: 'website_intent',
            bucket_label: 'Website Intent (archway.js)',
            event: 'archway_js_intent_burst',
            signal_score: 74,
            captured_at: new Date(Date.now() - 3_600_000 * 4).toISOString(),
            source_url: 'https://www.archwayai.com/pricing',
          },
        ],
      },
    });
  }

  const promoteLaneMatch = joined.match(/^records\/(person|company|deal)\/([^/]+)\/promote-lane$/);

  if (promoteLaneMatch && req.method === 'POST') {
    const lane = String(parsedBody.target_lane ?? 'HIGH').toUpperCase();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      object_slug: promoteLaneMatch[1],
      record_id: promoteLaneMatch[2],
      previous_lane: 'MID',
      motion_lane: lane,
      promoted: lane === 'HIGH',
      origin_bucket: 'linkedin_post_engager',
      proposal_queued: lane === 'HIGH',
    });
  }

  if (joined === 'gtm/capture' && req.method === 'POST') {
    const capture = gtmCaptureRequestSchema.safeParse(parsedBody);
    if (!capture.success) return previewError(422, 'INVALID_REQUEST', capture.error.message);
    if (!capture.data.person && !capture.data.company) {
      return previewError(422, 'INVALID_CAPTURE', 'GTM capture payload must include at least a person or company');
    }
    const consentState = capture.data.person
      ? capture.data.person.consent_state === 'withdrawn'
        ? 'withdrawn'
        : capture.data.person.consent_state === 'granted'
          ? 'granted'
          : 'unknown'
      : null;
    const isWithdrawn = consentState === 'withdrawn';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        origin_bucket: capture.data.origin_bucket,
        origin_locked: false,
        router: {
          fit_score: 41,
          intent_score: 28,
          recency_bonus: 14,
          total_score: 83,
          motion_lane: 'HIGH',
          previous_motion_lane: 'LOW',
          promoted: true,
        },
        consent_state: consentState,
        suppressed_contacts: isWithdrawn ? 1 : 0,
        proposal_queued: false,
        notification_status: 'skipped',
      },
      { status: 201 },
    );
  }

  if (joined === 'gtm/dream' && req.method === 'POST') {
    const apply = parsedBody.apply === true;
    const contentMarkdown = [
      '# Workspace GTM Learnings (Dreaming Loop)',
      '',
      `Updated ${new Date().toISOString().slice(0, 10)} from live CRM origin-bucket telemetry, closed-deal return strokes, and multi-threading diagnostics.`,
      '',
      '## 1. Highest-Efficiency Origin Buckets',
      '',
      '- **Interactive Pricing Estimator** (`pricing_estimator`): 6 leads, 1W/1L (50% win rate), $15,833/lead, 14d avg win cycle.',
      '- **LinkedIn Post Engager** (`linkedin_post_engager`): 14 leads, 3W/0L (100% win rate), $13,714/lead, 19d avg win cycle.',
      '',
      '## 2. Buying Committee Multi-Threading Standards',
      '',
      '- Require at least 2 linked contacts (Champion + Economic Buyer) on deals >= $25,000 before Proposal.',
      '- Coaching watch: Pacific Craft 2027 Annual Private Label Renewal ($125,000) is single-threaded.',
    ].join('\n');
    return NextResponse.json({
      ok: true,
      previewMode: true,
      applied: apply,
      file: apply
        ? {
            path: 'knowledge/workspace/gtm-learnings.md',
            title: 'Workspace GTM Learnings (Auto-Synthesized)',
            content_markdown: contentMarkdown,
          }
        : null,
      proposal: {
        generated_at: new Date().toISOString(),
        target_path: 'knowledge/workspace/gtm-learnings.md',
        title: 'Workspace GTM Learnings (Auto-Synthesized)',
        tldr: 'Interactive Pricing Estimator leads conversion efficiency ($15,833/lead) with 14d win cycles.',
        changed: true,
        lines_added: 12,
        lines_removed: 0,
        diff_preview: contentMarkdown
          .split('\n')
          .slice(0, 12)
          .map((l) => `+ ${l}`)
          .join('\n'),
        content_markdown: contentMarkdown,
        highlights: [
          'Top origin bucket: Interactive Pricing Estimator (6 leads, 1 won, $15,833/lead).',
          'Motion lane calibration: HIGH lane holds 6% of routed leads against the 5% manual focus target.',
          'Multi-threading risk: 2 high-value open deals are single-threaded ($173,000 at risk).',
        ],
      },
    });
  }

  if (joined === 'analytics/threading-gaps' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      threading_gaps: boot.threading_gaps,
    });
  }

  if (joined === 'analytics/threading-gaps/queue-proposals' && req.method === 'POST') {
    const ids = Array.isArray(parsedBody.deal_ids) ? parsedBody.deal_ids : [];
    const queued = ids.length > 0 ? ids.length : 2;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      queued,
      skipped: 0,
      eligible_count: queued,
    });
  }

  if (joined === 'gtm/command-sweep' && req.method === 'POST') {
    const dryRun = parsedBody.dry_run === true;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      sweep: {
        generated_at: new Date().toISOString(),
        dry_run: dryRun,
        counts: {
          revivals_ready_now: 1,
          revivals_total: 2,
          single_threaded_deals: 2,
          threading_at_risk_cents: 17_300_000,
          renewals_upcoming_90d: 1,
          dreaming_has_drift: true,
          dreaming_lines_added: 12,
        },
        cadence_health: {
          total: 2,
          active: 1,
          paused: 0,
          stopped_reply: 1,
          stopped_deal_closed: 0,
          stopped_consent: 0,
          completed: 0,
          reply_pause_rate_pct: 50,
        },
        queued: {
          revival_drafts: dryRun ? 0 : 1,
          threading_drafts: dryRun ? 0 : 2,
          total_queued: dryRun ? 0 : 3,
        },
        top_actions: [
          {
            code: 'MULTI_THREAD_DEALS',
            label: 'Multi-thread 2 high-value deals',
            detail: 'Pacific Craft Grocers (125,000 USD) needs champion and economic_buyer.',
            href: '/reports',
          },
          {
            code: 'REVIVE_CLOSED_LOST',
            label: '1 closed-lost account is ready to revive',
            detail: 'Redwood Supply Co (Buyer cited February 2027).',
            href: '/reports',
          },
          {
            code: 'APPROVE_GTM_DREAMING',
            label: 'Review +12 GTM Knowledge Dreaming lines',
            detail: 'Approve synthesized origin-bucket efficiency and loss objection rules in Knowledge Studio.',
            href: '/catalog?tab=knowledge',
          },
          {
            code: 'REVIEW_SEQUENCES',
            label: '1 active sequence · 1 auto-paused on reply',
            detail: 'Inspect sequence health across inboxes and reply handoffs in Inbox Sequences.',
            href: '/inbox?tab=sequences',
          },
        ],
      },
    });
  }

  if (joined === 'gtm/config/diff' && req.method === 'POST') {
    const parsed = gtmConfigBundleSchema.safeParse(parsedBody.bundle);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: { message: 'Check the settings file before previewing.' } }, { status: 400 });
    }
    // Sample rooms start without custom settings. Never authorize applying this preview.
    const changes = Object.entries(parsed.data).flatMap(([section, value]) => {
      if (typeof value !== 'object') return [];
      return (Array.isArray(value) ? value : [value]).map((item, index) => ({
        section, key: String(index), action: 'add',
        summary: 'name' in item ? item.name : 'title' in item ? item.title : 'New sample setting',
      }));
    });
    return NextResponse.json({ ok: true, previewMode: true, diff: {
      sample: true, has_changes: changes.length > 0, changes,
      summary: { added: changes.length, updated: 0, unchanged: 0 },
    } });
  }

  if (joined === 'gtm/simulate-journey' && req.method === 'POST') {
    const companyName =
      typeof parsedBody.company_name === 'string' && parsedBody.company_name.trim()
        ? parsedBody.company_name.trim()
        : 'Acme Demo Cloud';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        person_id: '01944444-0000-7000-8000-000000000101',
        company_id: '01944444-0000-7000-8000-000000000001',
        email: 'jordan.rivera@acme-demo.io',
        company_name: companyName,
        origin_bucket: 'linkedin_post_engager',
        origin_locked: true,
        initial_lane: 'LOW',
        motion_lane: 'HIGH',
        promoted: true,
        score: 91,
        proposal_queued: false,
        webhook_emitted: false,
        notification_status: 'skipped',
        record_url: '/records/person/01944444-0000-7000-8000-000000000101',
        steps: [
          {
            step: 1,
            title: 'Capture LinkedIn Post Engager',
            status: 'passed',
            detail: 'Locked immutable origin_bucket=linkedin_post_engager in LOW lane (38/100).',
          },
          {
            step: 2,
            title: 'Detect /pricing + /security intent burst',
            status: 'passed',
            detail: `Promoted ${companyName} from LOW to HIGH lane (91/100) with origin preserved.`,
          },
          {
            step: 3,
            title: 'Queue Today draft and speed-to-lead alert',
            status: 'passed',
            detail: 'Preview of the /today draft and simulated crm_lead_scored_v1 notification.',
          },
        ],
      },
      { status: 201 },
    );
  }

  if (joined === 'subscriptions' && req.method === 'GET') {
    const companyFilter = req.nextUrl.searchParams.get('company_id');
    const subs = DEMO_COMPANIES.filter(
      (c) => Number(c.arr_cents ?? 0) > 0 && (!companyFilter || String(c.id ?? '') === companyFilter),
    ).map((c) => {
      const arr = Number(c.arr_cents ?? 0);
      const cid = String(c.id ?? '');
      const cname = String(c.name ?? 'Company');
      return {
        id: `00000000-0000-4000-8000-${cid.replace(/[^a-f0-9]/gi, '').slice(-12).padStart(12, '0')}`,
        org_id: 'org_demo',
        company_id: cid,
        company_name: cname,
        plan_name: `${cname} Annual Plan`,
        currency: String(c.currency ?? 'USD'),
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: arr,
        current_mrr_cents: Math.round(arr / 12),
        seat_count: null,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2027-01-01',
        auto_renew: true,
        churned_on: null,
        churn_reason_code: null,
        scheduled_revision: null,
      };
    });
    const statusFilter = req.nextUrl.searchParams.get('status')?.trim();
    const filteredSubs = statusFilter ? subs.filter((s) => s.status === statusFilter) : subs;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscriptions: filteredSubs,
        next_cursor: null,
        has_more: false,
        total_count: filteredSubs.length,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const subDetailMatch = joined.match(/^subscriptions\/([^/]+)$/);

  if (subDetailMatch && req.method === 'GET') {
    const subId = subDetailMatch[1]!;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: {
          id: subId,
          org_id: 'org_demo',
          company_id: DEMO_COMPANIES[0]?.id ?? 'comp_1',
          plan_name: 'Annual Platform Plan',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 1200000,
          current_mrr_cents: 100000,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
          auto_renew: true,
        },
        revisions: [
          {
            id: '00000000-0000-4000-8000-000000000901',
            revision_num: 1,
            event_type: 'new',
            effective_from: '2026-01-01',
            effective_to: null,
            currency: 'USD',
            previous_arr_cents: 0,
            new_arr_cents: 1200000,
            delta_arr_cents: 1200000,
            one_time_cents: 0,
            notes: 'Preview subscription',
            created_by: 'operator',
            created_at: new Date().toISOString(),
          },
        ],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'subscriptions' && req.method === 'POST') {
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const arr = Number(parsedBody.current_arr_cents ?? 0);
    const mrr = Number(parsedBody.current_mrr_cents ?? Math.round(arr / 12));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: { ...parsedBody, id, org_id: 'org_demo', current_arr_cents: arr, current_mrr_cents: mrr, created_at: nowIso, updated_at: nowIso },
        revision: { id: crypto.randomUUID(), subscription_id: id, revision_num: 1, event_type: 'new', effective_from: String(parsedBody.started_on ?? nowIso.slice(0, 10)), effective_to: null, currency: String(parsedBody.currency ?? 'USD'), previous_arr_cents: 0, new_arr_cents: arr, delta_arr_cents: arr, one_time_cents: 0, created_by: actorId, created_at: nowIso },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const subRevMatch = joined.match(/^subscriptions\/([^/]+)\/revisions$/);

  if (subRevMatch && req.method === 'POST') {
    const subId = subRevMatch[1]!;
    const nowIso = new Date().toISOString();
    const newArr = Number(parsedBody.new_arr_cents ?? 0);
    const newMrr = Number(parsedBody.new_mrr_cents ?? Math.round(newArr / 12));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: { id: subId, status: parsedBody.event_type === 'churn' ? 'churned' : 'active', current_arr_cents: newArr, current_mrr_cents: newMrr, updated_at: nowIso },
        revision: { ...parsedBody, id: crypto.randomUUID(), subscription_id: subId, revision_num: 2, previous_arr_cents: 0, delta_arr_cents: newArr, created_by: actorId, created_at: nowIso },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'analytics/saas-metrics' && req.method === 'GET') {
    const today = new Date().toISOString().slice(0, 10);
    const startDate = req.nextUrl.searchParams.get('start_date') || `${today.slice(0, 4)}-01-01`;
    const endDate = req.nextUrl.searchParams.get('end_date') || today;
    const grain = req.nextUrl.searchParams.get('cohort_grain') === 'month' ? 'month' : 'quarter';
    const totalArr = DEMO_COMPANIES.reduce((s, c) => s + Number(c.arr_cents ?? 0), 0);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        metrics: {
          generated_at: new Date().toISOString(),
          start_date: startDate,
          end_date: endDate,
          cohort_grain: grain,
          target_currency: null,
          fx_conversion_complete: true,
          missing_fx_pairs: [],
          data_source: 'canonical_subscriptions',
          by_currency: [
            {
              currency: 'USD',
              active_subscriptions: DEMO_COMPANIES.filter((c) => Number(c.arr_cents ?? 0) > 0).length,
              active_customers: DEMO_COMPANIES.filter((c) => Number(c.arr_cents ?? 0) > 0).length,
              active_arr_cents: totalArr,
              active_mrr_cents: Math.round(totalArr / 12),
              arpa_cents: totalArr > 0 ? Math.round(totalArr / Math.max(1, DEMO_COMPANIES.length)) : 0,
              beginning_arr_cents: totalArr,
              new_arr_cents: 0,
              expansion_arr_cents: 0,
              reactivation_arr_cents: 0,
              contraction_arr_cents: 0,
              churn_arr_cents: 0,
              net_new_arr_cents: 0,
              ending_arr_cents: totalArr,
              new_business_mrr_cents: 0,
              expansion_mrr_cents: 0,
              reactivation_mrr_cents: 0,
              contraction_mrr_cents: 0,
              churn_mrr_cents: 0,
              cohort_starting_arr_cents: totalArr,
              cohort_ending_arr_cents: totalArr,
              customer_cohort_ending_arr_cents: totalArr,
              subscription_cohort_ending_arr_cents: totalArr,
              ndr_bps: totalArr > 0 ? 10000 : null,
              grr_bps: totalArr > 0 ? 10000 : null,
              customer_cohort_nrr_bps: totalArr > 0 ? 10000 : null,
              customer_cohort_nrr_pct: totalArr > 0 ? 100 : null,
              subscription_cohort_retention_bps: totalArr > 0 ? 10000 : null,
              subscription_cohort_retention_pct: totalArr > 0 ? 100 : null,
              gross_retention_pct: totalArr > 0 ? 100 : null,
              logo_retention_bps: totalArr > 0 ? 10000 : null,
              customer_logo_retention_bps: totalArr > 0 ? 10000 : null,
              unavailable_reason: totalArr > 0 ? null : 'no_starting_cohort',
              recurring_bookings_cents: totalArr,
              one_time_bookings_cents: 0,
            },
          ],
          consolidated: null,
          cohorts: [],
          consolidated_cohorts: null,
          upcoming_renewals: { overdue: 0, next_30d: 0, next_60d: 0, next_90d: 0, total_upcoming: 0, by_currency: [], items: [] },
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return null;
}
