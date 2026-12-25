import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatWebhookBodyForTarget } from '@archwayai/crm-db';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';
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
});
