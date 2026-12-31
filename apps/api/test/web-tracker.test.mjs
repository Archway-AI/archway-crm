import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatWebhookBodyForTarget } from '@archwayai/crm-db';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';
import { diffGtmConfigBundles, hashGtmConfigBundle } from '../dist/gtm-config-bundle.js';
import {
  AGENCY_RETAINER_PACKAGES,
  computeEstimatorTotals,
  extractViewedSkippedCallPrepContext,
  SAAS_PRICING_PACKAGES,
} from '../dist/pricing-estimator.js';
import { buildRenewalCheckinProposal, computeRenewalRadar } from '../dist/renewal-radar.js';
import { computeWebLeadQualification, normalizeSelfReportedSource } from '../dist/starter-packs.js';
import { computeWebIntentSignal, parseTrackerEvents, renderArchwayTrackerScript } from '../dist/web-tracker.js';

describe('Wave I website and product intent tracker (archway.js)', () => {
  it('parses single tracker events and event batches strictly', () => {
    const single = parseTrackerEvents({ event: 'page_view', path: '/pricing', email: 'maya@northstar.io' });
    assert.equal(single.length, 1);
    assert.equal(single[0].path, '/pricing');

    const batch = parseTrackerEvents({
      events: [
        { event: 'page_view', path: '/pricing' },
        { event: 'trial_activated', properties: { seats: 20 } },
      ],
    });
    assert.equal(batch.length, 2);

    assert.throws(() => parseTrackerEvents({ events: [] }));
    assert.throws(() => parseTrackerEvents({ event: 'identify', email: 'not-an-email' }));
  });

  it('scores pricing, security, and SaaS product milestones as hot intent with personalized draft', () => {
    const res = computeWebIntentSignal(
      [
        { event: 'page_view', path: '/pricing' },
        { event: 'page_view', path: '/security/soc2' },
        { event: 'trial_activated' },
      ],
      {
        firstName: 'Elena',
        companyName: 'Velocity Cloud',
        siteName: 'Archway Cloud',
        assignedOwnerId: 'alice',
        bookingUrl: 'https://portals.crm.archwayai.com/book/demo',
      },
    );
    assert.equal(res.tier, 'hot');
    assert.ok(res.score >= 85);
    assert.ok(res.matchedSignals.some((s) => s.includes('pricing')));
    assert.ok(res.matchedSignals.some((s) => s.includes('security')));
    assert.ok(res.draftReplyText.includes('Velocity Cloud'));
    assert.ok(res.draftReplyText.includes('https://portals.crm.archwayai.com/book/demo'));
  });

  it('supports custom high-intent paths and keeps ambient homepage visits low', () => {
    const ambient = computeWebIntentSignal([{ event: 'page_view', path: '/' }]);
    assert.equal(ambient.tier, 'ambient');
    assert.ok(ambient.score < 35);

    const custom = computeWebIntentSignal([{ event: 'page_view', path: '/roi-calculator' }], {
      customHighIntentPaths: ['/roi-calculator'],
    });
    assert.equal(custom.tier, 'warm');
    assert.ok(custom.matchedSignals.some((s) => s.includes('custom intent')));
  });

  it('renders XSS-safe, DNT-respecting archway.js SDK with SPA navigation hooks', () => {
    const js = renderArchwayTrackerScript({
      ingestUrl: 'https://api.crm.archwayai.com/v1/public/tracker/tok_123/events',
      siteName: 'Acme </script><script>alert(1)</script>',
      autoPageView: true,
    });
    assert.ok(js.includes('w.archway=api'));
    assert.ok(js.includes('doNotTrack'));
    assert.ok(js.includes('history.pushState'));
    assert.ok(js.includes('https://api.crm.archwayai.com/v1/public/tracker/tok_123/events'));
    assert.equal(js.includes('</script>'), false);
    assert.ok(js.includes('\\u003c/script>'));
  });

  it('formats Slack and Discord webhook payloads natively while preserving generic JSON webhooks', () => {
    const base = { schema: 'archway.webhook.v1', event_name: 'crm_intent_signal_detected', properties: { company_name: 'Velocity Cloud', score: 92 } };
    const slack = JSON.parse(formatWebhookBodyForTarget('https://hooks.slack.com/services/T1/B1/X1', base, 'crm_intent_signal_detected', base.properties));
    assert.ok(slack.text.includes('[Archway CRM]'));
    assert.ok(slack.text.includes('Velocity Cloud'));

    const discord = JSON.parse(formatWebhookBodyForTarget('https://discord.com/api/webhooks/123/abc', base, 'crm_intent_signal_detected', base.properties));
    assert.ok(discord.content.includes('[Archway CRM]'));

    const generic = JSON.parse(formatWebhookBodyForTarget('https://hooks.zapier.com/hooks/catch/1/2/', base, 'crm_intent_signal_detected', base.properties));
    assert.equal('text' in generic, false);
    assert.equal('content' in generic, false);
  });

  it('keeps unknown currencies explicit through Slack and webhook delivery', () => {
    for (const currency of [undefined, '', 'invalid']) {
      const digest = buildExecutivePipelineDigest({
        quarter: '2026-Q4', currency,
        measures: { closed_won_revenue_cents: 34200000, weighted_pipeline_cents: 14625000 },
        board: { columns: [{ deals: [{ id: 'd1', title: 'Renewal', is_rotting: true, amount_cents: 12500000 }] }] },
      });
      const properties = { headline: digest.headline, message: digest.slack_summary };
      const deliver = target => JSON.parse(formatWebhookBodyForTarget(
        target, { properties }, 'crm_executive_digest_published', properties,
      ));
      const slack = deliver('https://hooks.slack.com/services/example').text;
      const webhook = deliver('https://example.test/receive').properties.message;
      for (const text of [slack, webhook, digest.markdown]) {
        assert.match(text, /146,250 · Currency unavailable/);
        assert.match(text, /125,000 · Currency unavailable/);
        assert.doesNotMatch(text, /USD|\$/);
      }
      assert.equal(digest.currency, null);
    }
  });

  it('builds a board-ready executive pipeline digest with at-risk deals and weekly actions', () => {
    const digest = buildExecutivePipelineDigest({
      quarter: '2026-Q4',
      currency: 'USD',
      measures: {
        open_pipeline_cents: 20_500_000,
        weighted_pipeline_cents: 14_625_000,
        closed_won_revenue_cents: 34_200_000,
        win_rate_bps: 7140,
        quote_acceptance_rate_bps: 6670,
      },
      board: {
        columns: [
          {
            stage: { slug: 'negotiation', name: 'Negotiation', stage_category: 'open' },
            deals: [
              { id: 'd1', title: 'Pacific Craft Renewal', amount_cents: 12_500_000, days_in_stage: 19, is_rotting: true, linked_count: 1, close_date: '2026-12-28' },
            ],
          },
        ],
      },
      funnel: {
        qualified_web_leads: 14,
        grade_a_leads: 6,
        hot_intent_signals: 4,
        bookings_confirmed: 8,
      },
      attribution: {
        by_channel: [
          { channel: 'linkedin', deal_count: 5, closed_won_credit_cents: 18_500_000, open_pipeline_credit_cents: 6_000_000 },
        ],
      },
    });
    assert.ok(digest.headline.includes('2026-Q4'));
    assert.ok(digest.headline.includes('$342,000'));
    assert.equal(digest.at_risk_deals.length, 1);
    assert.equal(digest.at_risk_deals[0].id, 'd1');
    assert.ok(digest.markdown.includes('Pacific Craft Renewal'));
    assert.ok(digest.slack_summary.includes('6 Grade A leads'));
    assert.ok(digest.recommended_actions.length >= 2);
  });

  it('computes Viewed vs. Skipped pages, Stuck signals, and Tier 1 Speed-to-Lead briefs (Wave M)', () => {
    const res = computeWebIntentSignal(
      [
        { event: 'page_view', path: '/pricing' },
        { event: 'page_view', path: '/pricing' },
        { event: 'page_view', path: '/docs/api' },
      ],
      {
        firstName: 'Sam',
        companyName: 'Cobalt Commerce',
        siteName: 'Archway',
        assignedOwnerId: 'alice',
        keyBuyerPaths: ['/pricing', '/security', '/demo', '/docs', '/case-studies'],
        tier1MinScore: 75,
        tier2MinScore: 55,
      },
    );
    assert.equal(res.tier, 'hot');
    assert.equal(res.gtmTier, 'tier_1');
    assert.ok(res.skippedKeyPaths.includes('/security'));
    assert.ok(res.skippedKeyPaths.includes('/demo'));
    assert.ok(res.skippedKeyPaths.includes('/case-studies'));
    assert.equal(res.skippedKeyPaths.includes('/pricing'), false);
    assert.equal(res.skippedKeyPaths.includes('/docs'), false);
    assert.ok(res.stuckSignal && res.stuckSignal.includes('2x'));
    assert.ok(res.slackAlertText.includes('Skipped key pages:'));
  });

  it('normalizes self-reported dark social sources and applies custom GTM ICP scoring rules (Wave M)', () => {
    assert.equal(normalizeSelfReportedSource('Found your YouTube build walkthrough'), 'YouTube');
    assert.equal(normalizeSelfReportedSource('Asked Claude / ChatGPT for an OSS CRM'), 'AI Search / MCP');
    assert.equal(normalizeSelfReportedSource('Saw a thread on x.com'), 'X / Twitter');
    assert.equal(normalizeSelfReportedSource('Founder referral from Maya'), 'Referral');
    assert.equal(normalizeSelfReportedSource('GitHub trending repo'), 'GitHub / OSS');

    const qual = computeWebLeadQualification({
      firstName: 'Devon',
      email: 'devon@acme-saas.io',
      companyName: 'Acme SaaS',
      industry: 'B2B SaaS',
      title: 'VP of Revenue',
      estimatedAnnualCents: 6_000_000,
      heardAboutUs: 'YouTube lo-fi walkthrough',
      assignedOwnerId: 'alice',
      scoringPolicy: {
        tier1_min_score: 80,
        tier2_min_score: 60,
        work_email_bonus: 15,
        senior_title_bonus: 18,
        enterprise_budget_cents: 5_000_000,
        enterprise_budget_bonus: 20,
        target_industries: ['saas'],
        target_industry_bonus: 12,
        key_buyer_paths: ['/pricing', '/security'],
        speed_to_lead_webhooks: true,
      },
    });
    assert.equal(qual.gtmTier, 'tier_1');
    assert.equal(qual.grade, 'A');
    assert.equal(qual.selfReportedBucket, 'YouTube');
    assert.ok(qual.signals.some((s) => s.includes('Target ICP industry')));
    assert.ok(qual.slackAlertText.includes('Heard via: YouTube'));
  });

  it('computes SaaS ARR, MRR, expansion pipeline, and 30/60/90-day renewal radar with HITL drafts (Wave M)', () => {
    const radar = computeRenewalRadar({
      nowIso: '2026-12-24T00:00:00Z',
      companies: [
        {
          id: 'co_1',
          name: 'Northstar Roasters',
          arr_cents: 12_000_000,
          currency: 'USD',
          owner_id: 'alice',
          lifecycle_stage: 'customer',
          custom_fields: { renewal_date: '2027-01-10' },
          updated_at: '2026-11-01T00:00:00Z',
        },
        {
          id: 'co_2',
          name: 'Cobalt Cloud',
          arr_cents: 24_000_000,
          currency: 'USD',
          owner_id: 'marcus',
          lifecycle_stage: 'customer',
          custom_fields: { renewal_date: '2026-12-10' },
          updated_at: '2026-12-20T00:00:00Z',
        },
      ],
      deals: [
        {
          id: 'd_exp',
          title: 'Northstar Seat Expansion',
          stage_slug: 'proposal',
          status: 'open',
          amount_cents: 4_800_000,
          currency: 'USD',
          company_id: 'co_1',
          owner_id: 'alice',
        },
        {
          id: 'd_ren',
          title: 'Cobalt Annual Renewal',
          stage_slug: 'negotiation',
          status: 'open',
          amount_cents: 24_000_000,
          currency: 'USD',
          close_date: '2026-12-10',
          company_id: 'co_2',
          owner_id: 'marcus',
        },
      ],
    });
    assert.equal(radar.active_arr_cents, 36_000_000);
    assert.equal(radar.implied_mrr_cents, 3_000_000);
    assert.equal(radar.expansion_pipeline_cents, 4_800_000);
    assert.equal(radar.counts.overdue, 1);
    assert.equal(radar.counts.next_30d, 1);
    assert.equal(radar.upcoming_renewals[0].company_name, 'Cobalt Cloud');
    assert.equal(radar.upcoming_renewals[0].window, 'overdue');
    assert.equal(radar.upcoming_renewals[1].risk_level, 'high');

    const draft = buildRenewalCheckinProposal(radar.upcoming_renewals[1]);
    assert.ok(draft.headline.includes('Northstar Roasters'));
    assert.ok(draft.rationale.includes('Human approval required'));
  });

  it('computes self-serve pricing estimator totals with annual discount and one-time add-ons (Wave N)', () => {
    const annual = computeEstimatorTotals(
      SAAS_PRICING_PACKAGES,
      [
        { package_id: 'platform_core', quantity: 1 },
        { package_id: 'revenue_seats', quantity: 10 },
        { package_id: 'onboarding_migration', quantity: 1 },
      ],
      'annual',
      15,
    );
    assert.equal(annual.line_items.length, 3);
    assert.equal(annual.one_time_cents, 350_000);
    // (99_000 + 95_000) * 12 * 0.85 = 1_978_800
    assert.equal(annual.annual_recurring_cents, 1_978_800);
    assert.equal(annual.quote_total_cents, 1_978_800 + 350_000);

    const agencyMonthly = computeEstimatorTotals(
      AGENCY_RETAINER_PACKAGES,
      [{ package_id: 'growth_retainer', quantity: 1 }],
      'monthly',
      15,
    );
    assert.equal(agencyMonthly.monthly_recurring_cents, 650_000);
    assert.equal(agencyMonthly.quote_total_cents, 650_000);
  });

  it('extracts Viewed, Skipped, Stuck, and Dark Social attribution for Meeting Prep call briefs (Wave N)', () => {
    const ctx = extractViewedSkippedCallPrepContext([
      {
        details_json: {
          paths: ['/pricing', '/docs'],
          skipped_paths: ['/pricing', '/security', '/case-studies'],
          stuck_signal: 'Repeated 2x views on /pricing without completing step',
          self_reported_bucket: 'YouTube',
          self_reported_source: 'YouTube build walkthrough',
          gtm_tier: 'tier_1',
          score: 88,
        },
      },
    ]);
    assert.ok(ctx);
    assert.deepEqual(ctx.viewedPaths, ['/pricing', '/docs']);
    assert.deepEqual(ctx.skippedPaths, ['/security', '/case-studies']);
    assert.ok(ctx.stuckSignal?.includes('2x'));
    assert.ok(ctx.selfReportedSource?.includes('YouTube'));
    assert.equal(ctx.gtmTier, 'tier_1');
    assert.equal(ctx.latestScore, 88);
  });

  it('hashes and diffs versioned archway.gtm.bundle.v1 GitOps configs deterministically (Wave O)', () => {
    const base = {
      schema: 'archway.gtm.bundle.v1',
      portal_branding: {
        brand_name: 'Archway CRM',
        logo_url: '',
        accent_color: '#0f766e',
        support_email: '',
        footer_text: '',
      },
      gtm_scoring_rules: {
        tier1_min_score: 78,
        tier2_min_score: 58,
        work_email_bonus: 14,
        senior_title_bonus: 16,
        enterprise_budget_cents: 5_000_000,
        enterprise_budget_bonus: 18,
        target_industries: ['saas'],
        target_industry_bonus: 10,
        key_buyer_paths: ['/pricing', '/security'],
        speed_to_lead_webhooks: true,
      },
      knowledge_files: [],
    };
    const next = {
      ...base,
      portal_branding: { ...base.portal_branding, brand_name: 'Archway AI', accent_color: '#2563eb' },
      knowledge_files: [
        {
          path: 'knowledge/workspace/icp.md',
          title: 'ICP Guide',
          content_markdown: '# ICP\nFocus on B2B SaaS and agencies.',
        },
      ],
    };
    assert.equal(hashGtmConfigBundle({ ...base, exported_at: '2026-01-01' }), hashGtmConfigBundle({ ...base, exported_at: '2026-12-25' }));
    const diff = diffGtmConfigBundles(base, next);
    assert.equal(diff.has_changes, true);
    assert.equal(diff.summary.added, 1);
    assert.equal(diff.summary.updated, 1);
    assert.equal(diff.summary.unchanged, 1);

    const noDrift = diffGtmConfigBundles(next, next);
    assert.equal(noDrift.has_changes, false);
    assert.equal(noDrift.changes.length, 0);
  });
});

it('keeps an explicit zero yearly discount through pricing and defaults only missing values', async () => {
  const { annualDiscount } = await import('@archwayai/crm-contracts');
  for (const value of [0, '0']) {
    const item = SAAS_PRICING_PACKAGES[0];
    const result = computeEstimatorTotals([item], [{ package_id: item.id, quantity: 1 }], 'annual', annualDiscount(value));
    assert.equal(result.quote_total_cents, item.unit_price_cents * 12);
  }
  for (const missing of ['', undefined, null, 'invalid']) assert.equal(annualDiscount(missing), 15);
});

const account = {id:'active', name:'Active', arr_cents:10000, currency:'USD'};
const lost = {id:'lost', title:'Renewal', stage_slug:'lost', status:'lost', amount_cents:10000, currency:'USD'};
for (const [name, companies, deals, expected] of [
  ['no accounts', [], [], null],
  ['no starting amount', [{...account,arr_cents:0}], [], null],
  ['expansion without a base', [], [{...lost, title:'Expansion',status:'won'}], null],
  ['growth on existing revenue', [], [{...lost,title:'Initial',status:'won'}, {...lost,id:'more',title:'Expansion',status:'won',amount_cents:2500}], 12500],
  ['one active account', [account], [], 10000],
  ['mixed currencies', [account, {...account,id:'second',currency:'CAD'}], [], null],
  ['mixed churn currency', [account], [{...lost,currency:'CAD'}], null],
  ['only account left', [], [lost], 0],
  ['one of two accounts left', [account], [lost], 5000],
]) {
  it('retention with ' + name, () => {
    assert.equal(computeRenewalRadar({companies,deals}).net_dollar_retention_bps, expected);
  });
}

it('reports unavailable rates without routed leads or closed deals', async () => {
  const {computeOriginBucketAnalytics} = await import('../dist/gtm-router.js');
  const report = computeOriginBucketAnalytics({companies:[],people:[],deals:[],activities:[]});
  assert.equal(report.totals.overall_win_rate_bps, null);
  assert.equal(report.motion_lanes.high_share_pct, null);
});
