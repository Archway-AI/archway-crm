import { NextResponse } from 'next/server';
import {
  dealOutcomeReturnStrokeSchema,
  gtmOriginBucketSchema,
} from '@archwayai/crm-contracts';
import {
  DEMO_COMPANIES,
  DEMO_DEALS,
  DEMO_PEOPLE,
} from '@/lib/demo-data';
import { getPreviewCatalogBootstrap } from '@/lib/preview-bootstraps';
import { previewError, type PreviewRequestContext } from '@/lib/preview-simulator/types';

export function handleQuotesAndCommercePreview(ctx: PreviewRequestContext): Response | null {
  const { req, path, joined, parsedBody } = ctx;

  const quoteDecideMatch = joined.match(/^quotes\/([^/]+)\/decide$/);

  if (quoteDecideMatch && req.method === 'POST') {
    const quoteId = quoteDecideMatch[1]!;
    if (parsedBody.decision === 'decline') {
      return NextResponse.json({
        ok: true,
        previewMode: true,
        status: 'superseded',
        quote: { id: quoteId, status: 'superseded' },
      });
    }
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        status: 'pending_approval',
        actionId: `act_preview_${quoteId.slice(0, 8)}`,
        approvalUrl: `https://ledger.archwayai.com/requests/act_preview_${quoteId.slice(0, 8)}`,
      },
      { status: 202 },
    );
  }

  const stageApprovalMatch = joined.match(/^deals\/([^/]+)\/request-stage-approval$/);

  if (stageApprovalMatch && req.method === 'POST') {
    const dealId = stageApprovalMatch[1]!;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        status: 'pending_approval',
        actionId: `act_stage_${dealId.slice(0, 8)}`,
        approvalUrl: `https://ledger.archwayai.com/requests/act_stage_${dealId.slice(0, 8)}`,
      },
      { status: 202 },
    );
  }

  if (joined === 'products' && req.method === 'GET') {
    return NextResponse.json({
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
    });
  }

  if (joined === 'products' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        product: {
          id: `preview-prod-${Date.now()}`,
          sku: String(parsedBody.sku ?? 'SKU-NEW'),
          name: String(parsedBody.name ?? 'New SKU'),
          billing_interval: String(parsedBody.billing_interval ?? 'one_time'),
          default_unit_price_cents: Number(parsedBody.default_unit_price_cents ?? 0),
          currency: String(parsedBody.currency ?? 'USD'),
          volume_tiers_json: Array.isArray(parsedBody.volume_tiers) ? parsedBody.volume_tiers : [],
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'price-books' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      price_books: [
        {
          id: 'pb-1',
          slug: 'wholesale_net30',
          name: 'Wholesale Net-30 Tier',
          currency: 'USD',
          default_discount_bps: 250,
          is_default: false,
        },
      ],
    });
  }

  if (joined === 'price-books' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        price_book: {
          id: `preview-pb-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'custom_book'),
          name: String(parsedBody.name ?? 'Custom Price Book'),
          currency: String(parsedBody.currency ?? 'USD'),
          default_discount_bps: Number(parsedBody.default_discount_bps ?? 0),
          is_default: Boolean(parsedBody.is_default),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'fx-rates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fx_rates: [
        { id: 'fx-1', from_currency: 'USD', to_currency: 'EUR', rate_micros: 920_000, as_of_date: '2026-12-23' },
        { id: 'fx-2', from_currency: 'USD', to_currency: 'GBP', rate_micros: 790_000, as_of_date: '2026-12-23' },
      ],
    });
  }

  if (joined === 'fx-rates' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fx_rate: {
        id: `preview-fx-${Date.now()}`,
        from_currency: String(parsedBody.from_currency ?? 'USD'),
        to_currency: String(parsedBody.to_currency ?? 'EUR'),
        rate_micros: Number(parsedBody.rate_micros ?? 1_000_000),
        as_of_date: new Date().toISOString().slice(0, 10),
      },
    });
  }

  if (joined === 'quotes/price-preview' && req.method === 'POST') {
    const items = Array.isArray(parsedBody.items)
      ? (parsedBody.items as Array<{ sku: string; quantity: number; extra_discount_bps?: number }>)
      : [];
    const targetCurrency = String(parsedBody.target_currency ?? 'USD');
    const fxFactor = targetCurrency === 'EUR' ? 0.92 : targetCurrency === 'GBP' ? 0.79 : 1;
    const bookDiscount = parsedBody.price_book_slug === 'wholesale_net30' ? 250 : 0;
    let subtotalCents = 0;
    let totalCents = 0;
    const lineItems = items.map((item) => {
      const isLog = item.sku === 'SKU-LOG-01';
      const baseUnit = Math.round((isLog ? 620_000 : 220_000) * fxFactor);
      const volDisc = !isLog && item.quantity >= 25 ? 1000 : !isLog && item.quantity >= 10 ? 500 : 0;
      const effDisc = Math.min(10000, bookDiscount + volDisc + Number(item.extra_discount_bps ?? 0));
      const sub = baseUnit * item.quantity;
      const tot = Math.round((sub * (10000 - effDisc)) / 10000);
      subtotalCents += sub;
      totalCents += tot;
      return {
        sku: item.sku,
        name: isLog ? 'Cold Chain Regional Delivery & Merchandising Kit' : 'Single-Origin Wholesale Pallet (Case x48)',
        quantity: item.quantity,
        unit_price_cents: baseUnit,
        volume_discount_bps: volDisc,
        effective_discount_bps: effDisc,
        line_subtotal_cents: sub,
        line_total_cents: tot,
        billing_interval: 'one_time',
      };
    });
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pricing: {
        currency: targetCurrency,
        price_book_slug: parsedBody.price_book_slug ?? null,
        line_items: lineItems,
        subtotal_cents: subtotalCents,
        discount_savings_cents: Math.max(0, subtotalCents - totalCents),
        total_cents: totalCents,
      },
    });
  }

  if (joined === 'calendars' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      calendars: [
        {
          id: 'cal-1',
          provider: 'local',
          calendar_email: 'alice@archwayai.com',
          timezone: 'America/New_York',
          working_hours_json: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 15 },
          meeting_link_template: 'https://meet.google.com/archway-intro',
          status: 'active',
        },
      ],
    });
  }

  if (joined === 'calendars' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      calendar: {
        id: `cal-${Date.now()}`,
        provider: String(parsedBody.provider ?? 'local'),
        calendar_email: String(parsedBody.calendar_email ?? 'rep@archwayai.com'),
        timezone: String(parsedBody.timezone ?? 'America/New_York'),
        working_hours_json: parsedBody.working_hours ?? { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 15 },
        meeting_link_template: parsedBody.meeting_link_template ?? null,
        status: 'active',
      },
    });
  }

  const dealQuotesMatch = joined.match(/^deals\/([^/]+)\/quotes$/);

  if (dealQuotesMatch && req.method === 'POST') {
    const rawItems = Array.isArray(parsedBody.line_items)
      ? (parsedBody.line_items as Array<Record<string, unknown>>)
      : [];
    const lineItems = rawItems.map((li, i) => {
      const qty = Number(li.quantity ?? 1);
      const unit = Number(li.unit_price_cents ?? 0);
      const disc = Number(li.discount_bps ?? 0);
      const tot = Math.round((unit * qty * (10000 - disc)) / 10000);
      return { id: `li-prev-${i}`, ...li, line_total_cents: tot };
    });
    const totalCents = lineItems.reduce((sum, li) => sum + Number(li.line_total_cents ?? 0), 0);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        quote: {
          id: `preview-q-${Date.now()}`,
          deal_id: dealQuotesMatch[1],
          version_num: 3,
          title: String(parsedBody.title ?? 'Draft Quote'),
          status: 'draft',
          total_cents: totalCents,
          currency: String(parsedBody.currency ?? 'USD'),
          synced_to_deal: Boolean(parsedBody.sync_to_deal),
          created_at: new Date().toISOString(),
        },
        line_items: lineItems,
      },
      { status: 201 },
    );
  }

  if (joined === 'portals/tokens' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, portals: [] });
  }

  if (joined === 'portals/tokens' && req.method === 'POST') {
    const kind = String(parsedBody.kind ?? 'quote_room');
    const cfgObj = (parsedBody.config && typeof parsedBody.config === 'object' ? parsedBody.config : {}) as Record<string, unknown>;
    const isEstimator = kind === 'lead_form' && cfgObj.mode === 'pricing_estimator';
    const prefix = kind === 'quote_room' ? '/q/' : isEstimator ? '/estimate/' : kind === 'lead_form' ? '/apply/' : '/book/';
    const portalBase = (
      process.env.CRM_PORTALS_URL ??
      process.env.PORTALS_URL ??
      'https://portals.crm.archwayai.com'
    ).replace(/\/+$/, '');
    const portalPath = `${prefix}demo`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        token: 'demo',
        portal_path: portalPath,
        portal_url: `${portalBase}${portalPath}`,
        ...(kind === 'lead_form'
          ? {
              estimator_url: `${portalBase}/estimate/demo`,
              estimator_embed_url: `${portalBase}/estimate/demo?embed=1`,
            }
          : {}),
        portal: {
          id: `preview-portal-${Date.now()}`,
          kind,
          target_object_slug: parsedBody.target_object_slug ?? null,
          target_record_id: parsedBody.target_record_id ?? null,
          expires_at: new Date(Date.now() + Number(parsedBody.expires_in_hours ?? 168) * 3_600_000).toISOString(),
        },
      },
      { status: 201 },
    );
  }

  const dealMilestonesMatch = joined.match(/^deals\/([^/]+)\/milestones$/);

  if (dealMilestonesMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      milestones: [
        {
          id: 'ms-1',
          title: 'Security & SOC 2 compliance package review',
          owner_side: 'seller',
          owner_label: 'Archway Security',
          due_date: '2026-12-27',
          status: 'completed',
        },
        {
          id: 'ms-2',
          title: 'MSA & Net-30 terms sign-off',
          owner_side: 'buyer',
          owner_label: 'Northstar Legal',
          due_date: '2026-12-29',
          status: 'in_progress',
        },
        {
          id: 'ms-3',
          title: 'Issue PO & reserve initial 20 wholesale pallets',
          owner_side: 'joint',
          owner_label: 'Northstar Finance & Archway Ops',
          due_date: '2027-01-05',
          status: 'pending',
        },
      ],
    });
  }

  if (dealMilestonesMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        milestone: {
          id: `ms-preview-${Date.now()}`,
          title: String(parsedBody.title ?? 'New Milestone'),
          owner_side: String(parsedBody.owner_side ?? 'joint'),
          owner_label: parsedBody.owner_label ? String(parsedBody.owner_label) : null,
          due_date: parsedBody.due_date ? String(parsedBody.due_date) : null,
          status: String(parsedBody.status ?? 'pending'),
        },
      },
      { status: 201 },
    );
  }

  const patchMilestoneMatch = joined.match(/^deals\/([^/]+)\/milestones\/([^/]+)$/);

  if (patchMilestoneMatch && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      milestone: {
        id: patchMilestoneMatch[2],
        ...parsedBody,
      },
    });
  }

  const dealCommentsMatch = joined.match(/^deals\/([^/]+)\/comments$/);

  if (dealCommentsMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      comments: [
        {
          id: 'cm-1',
          author_side: 'buyer',
          author_name: 'Maya Chen',
          body_text: 'Can we split the first 20 pallets across our Portland and Boise warehouses?',
          created_at: new Date(Date.now() - 4 * 3600_000).toISOString(),
        },
        {
          id: 'cm-2',
          author_side: 'seller',
          author_name: 'Deal Team',
          body_text: 'Yes. Regional cold-chain delivery in Quote v2 covers both sites, 12 pallets to Portland and 8 to Boise.',
          created_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (dealCommentsMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        comment: {
          id: `cm-preview-${Date.now()}`,
          author_side: 'seller',
          author_name: String(parsedBody.author_name ?? 'Deal Team'),
          body_text: String(parsedBody.body_text ?? ''),
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  const quoteSignersMatch = joined.match(/^quotes\/([^/]+)\/signers$/);

  if (quoteSignersMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      signers: [
        {
          id: 'sg-1',
          step_order: 1,
          role_label: 'legal',
          signer_name: 'Priya Raman',
          signer_email: 'priya@example.com',
          status: 'signed',
          signed_at: new Date(Date.now() - 36 * 3600_000).toISOString(),
        },
        {
          id: 'sg-2',
          step_order: 2,
          role_label: 'finance',
          signer_name: 'Daniel Ortiz',
          signer_email: 'daniel@example.com',
          status: 'pending',
          signed_at: null,
        },
        {
          id: 'sg-3',
          step_order: 3,
          role_label: 'business',
          signer_name: 'Maya Chen',
          signer_email: 'maya@example.com',
          status: 'pending',
          signed_at: null,
        },
      ],
    });
  }

  if (quoteSignersMatch && req.method === 'PUT') {
    const incoming = Array.isArray(parsedBody.signers) ? (parsedBody.signers as Array<Record<string, unknown>>) : [];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      signers: incoming.map((s, idx) => ({
        id: `sg-preview-${idx + 1}`,
        step_order: Number(s.step_order ?? idx + 1),
        role_label: String(s.role_label ?? 'business'),
        signer_name: String(s.signer_name ?? ''),
        signer_email: String(s.signer_email ?? ''),
        status: 'pending',
        signed_at: null,
      })),
    });
  }

  if (joined === 'catalog/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewCatalogBootstrap());
  }

  if (joined === 'abm/rooms' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        portal_url: 'https://portals.crm.archwayai.com/q/demo',
        embed_iframe_url: 'https://portals.crm.archwayai.com/q/demo?embed=1',
      },
      { status: 201 },
    );
  }

  const dealOutcomeMatch = joined.match(/^deals\/([^/]+)\/outcome$/);

  if (dealOutcomeMatch && req.method === 'POST') {
    const result = dealOutcomeReturnStrokeSchema.safeParse(parsedBody);
    if (!result.success) return previewError(422, 'INVALID_REQUEST', result.error.message);
    const input = result.data;
    const deal = DEMO_DEALS.find(d => d.id === dealOutcomeMatch[1]);
    if (!deal) return previewError(404, 'RECORD_NOT_FOUND', 'Deal not found in preview.');
    // Match forecastOutcome in crm-db, including the precedence of an explicit loss.
    const outcome = deal.status === 'lost' ? 'lost' :
      deal.status === 'won' || deal.forecast_category === 'closed' ? 'won' : 'open';
    if (outcome !== input.deal_outcome) {
      return previewError(409, 'DEAL_OUTCOME_MISMATCH',
        `Move the deal to a ${input.deal_outcome} stage before recording this outcome.`);
    }

    const person = DEMO_PEOPLE.find(p => p.id === deal.primary_person_id);
    const company = DEMO_COMPANIES.find(c => c.id === deal.company_id);
    const fields = [deal, person, company].map(r => (r?.custom_fields ?? {}) as Record<string, unknown>);
    const locked = fields.map(f => f.origin_bucket).find((v): v is string => typeof v === 'string' && !!v.trim());
    const origin = gtmOriginBucketSchema.safeParse(locked?.trim().toLowerCase() ?? input.origin_bucket);
    const firstSeen = fields[1]?.first_seen_at ?? fields[2]?.first_seen_at ?? fields[0]?.first_seen_at ??
      person?.created_at ?? deal.created_at;
    const recordedAt = input.closed_at?.trim() || new Date().toISOString();
    const elapsed = Date.parse(recordedAt) - Date.parse(String(firstSeen));
    return NextResponse.json({
      ok: true,
      previewMode: true,
      deal_id: deal.id,
      return_stroke: {
        deal_outcome: input.deal_outcome,
        reason_for_loss: input.reason_for_loss?.trim() || null,
        win_reason: input.win_reason?.trim() || null,
        origin_bucket: origin.success ? origin.data : 'other',
        origin_locked: Boolean(locked),
        competitor: input.competitor?.trim() || null,
        time_in_motion_days: input.time_in_motion_days ?? (elapsed > 0 ? Math.round(elapsed / 86_400_000) : 0),
        recorded_at: recordedAt,
      },
    });
  }

  if (joined === 'meetings/prep' && (req.method === 'GET' || req.method === 'POST')) {
    const topDeal = DEMO_DEALS[0]!;
    const prep = {
      id: '01890000-0000-7000-8000-000000001701',
      object_slug: String(parsedBody.object_slug ?? 'deal'),
      record_id: String(parsedBody.record_id ?? topDeal.id),
      title: `Meeting Prep · ${String(topDeal.title)}`,
      brief_markdown: `### CRM-First Meeting Brief\n\n- **Deal:** ${String(topDeal.title)} ($48,000, Proposal)\n- **Primary Stakeholder:** Maya Chen (VP of Wholesale Buying, Warmth 86/100)\n- **Open Commitment:** Confirm Net-30 finance approval before Friday close.`,
      attendees_json: [{ name: 'Maya Chen', email: 'maya@example.com', title: 'VP of Wholesale Buying', warmth_band: 'strong', warmth_score: 86 }],
      talking_points_json: [
        'Confirm CFO Daniel Ortiz review on Net-30 terms for 20-pallet Q1 rollout.',
        'Walk through cold-chain dock delivery terms in Buyer Deal Room.',
        'Lock target e-sign date before Friday afternoon.',
      ],
      risk_flags_json: ['Net-30 approval above $40k requires Finance sign-off per ICP & Pricing policy'],
      kb_sources_json: [{ title: 'B2B Wholesale ICP & Net-30 Tier Pricing', path: 'knowledge/workspace/icp-and-pricing.md' }],
      user_corrections_json: [],
      updated_at: new Date().toISOString(),
    };
    return NextResponse.json(
      req.method === 'GET' ? { ok: true, previewMode: true, preps: [prep] } : { ok: true, previewMode: true, prep },
    );
  }

  if (/^meetings\/prep\/[^/]+\/correction$/.test(joined) && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      prep: { id: joined.split('/')[2], user_corrections_json: [String(parsedBody.correction ?? '')] },
    });
  }

  return null;
}
