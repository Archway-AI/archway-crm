import { formatCanonicalMoney, isValidIsoCurrency } from '@archwayai/crm-contracts';

export interface PublicMilestone {
  id: string;
  title: string;
  owner_side: 'buyer' | 'seller' | 'joint';
  owner_name?: string | null;
  due_date?: string | null;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
}

export interface PublicComment {
  id: string;
  author_side: 'buyer' | 'seller';
  author_name: string;
  body_text: string;
  created_at: string;
}

export interface PublicSigner {
  id: string;
  signer_role: 'business' | 'legal' | 'finance' | 'executive';
  signer_name: string;
  signing_order: number;
  status: 'pending' | 'signed' | 'declined';
  signed_at?: string | null;
}

export interface PublicPortalBranding {
  brand_name: string;
  logo_url?: string;
  accent_color?: string;
  support_email?: string;
  footer_text?: string;
}

export interface PublicQuoteData {
  source: 'live' | 'preview';
  portal_booking_url?: string | null;
  abm_headline?: string | null;
  abm_welcome_note?: string | null;
  branding?: PublicPortalBranding | null;
  quote: {
    id: string;
    version_num: number;
    title: string;
    status: string;
    total_cents: number;
    currency: string;
    expires_at?: string | null;
    signed_at?: string | null;
    payment_status?: string | null;
    payment_reference?: string | null;
    payment_checkout_url?: string | null;
  };
  documents?: Array<{
    id: string;
    title: string;
    doc_kind: string;
    storage_ref: string;
    content_type: string;
  }>;
  line_items: Array<{
    id: string;
    name: string;
    sku?: string | null;
    quantity: number;
    unit_price_cents: number;
    discount_bps: number;
    line_total_cents: number;
    billing_interval: string;
  }>;
  deal: {
    id: string;
    title: string;
    stage_slug: string;
  };
  company: {
    name: string;
    domain_norm?: string | null;
    industry?: string | null;
  } | null;
  milestones?: PublicMilestone[];
  comments?: PublicComment[];
  signers?: PublicSigner[];
}

export function formatMoney(cents: number, currency = 'USD'): string {
  if (!Number.isFinite(cents)) return 'Amount unavailable';
  const normalized = (currency ?? '').trim().toUpperCase();
  const code = /^[A-Z]{3}$/.test(normalized) && isValidIsoCurrency(normalized) ? normalized : 'USD';
  return formatCanonicalMoney(cents, code);
}

export function getCrmApiUrl(): string {
  return (process.env.CRM_API_URL ?? '').replace(/\/+$/, '');
}

export const sampleBrand = { brand_name: 'Fieldwork Goods', support_email: 'help@example.test' };

const PREVIEW_QUOTE: PublicQuoteData = {
  branding: sampleBrand,
  source: 'preview',
  portal_booking_url: '/book/demo?company=Northstar%20Roasters',
  quote: {
    id: '01944444-5000-7000-8000-000000000001',
    version_num: 2,
    title: 'Winter coffee selection',
    status: 'sent',
    total_cents: 4_800_000,
    currency: 'USD',
    expires_at: '2027-01-15T23:59:59Z',
  },
  line_items: [
    {
      id: 'li-1',
      name: 'House blend, 48 cases',
      sku: 'SKU-ROAST-48',
      quantity: 20,
      unit_price_cents: 220_000,
      discount_bps: 500,
      line_total_cents: 4_180_000,
      billing_interval: 'one_time',
    },
    {
      id: 'li-2',
      name: 'Refrigerated delivery and displays',
      sku: 'SKU-LOG-01',
      quantity: 1,
      unit_price_cents: 620_000,
      discount_bps: 0,
      line_total_cents: 620_000,
      billing_interval: 'one_time',
    },
  ],
  deal: {
    id: '01944444-3000-7000-8000-000000000001',
    title: 'Northstar Q1 Regional Wholesale Rollout',
    stage_slug: 'proposal',
  },
  company: {
    name: 'Northstar Roasters',
    domain_norm: 'example.com',
    industry: 'Specialty Beverage',
  },
  documents: [
    {
      id: '01944444-9000-7000-8000-000000000001',
      title: 'Archway MSA & Net-30 Terms',
      doc_kind: 'msa',
      storage_ref: 'blob:01944444-9000-7000-8000-000000000001',
      content_type: 'application/pdf',
    },
  ],
  milestones: [
    {
      id: '01944444-a000-7000-8000-000000000001',
      title: 'Approve cold chain delivery schedule',
      owner_side: 'joint',
      owner_name: 'Maya Chen and Archway Ops',
      due_date: '2026-12-18',
      status: 'completed',
    },
    {
      id: '01944444-a000-7000-8000-000000000002',
      title: 'Complete MSA and Net-30 terms review',
      owner_side: 'buyer',
      owner_name: 'Northstar Legal',
      due_date: '2026-12-22',
      status: 'completed',
    },
    {
      id: '01944444-a000-7000-8000-000000000003',
      title: 'Issue purchase order',
      owner_side: 'buyer',
      owner_name: 'Northstar Finance',
      due_date: '2027-01-08',
      status: 'in_progress',
    },
    {
      id: '01944444-a000-7000-8000-000000000004',
      title: 'Reserve first 20 pallets',
      owner_side: 'seller',
      owner_name: 'Archway Fulfillment',
      due_date: '2027-01-12',
      status: 'pending',
    },
    {
      id: '01944444-a000-7000-8000-000000000005',
      title: 'Onboarding kickoff call',
      owner_side: 'joint',
      due_date: '2027-01-19',
      status: 'pending',
    },
  ],
  comments: [
    {
      id: '01944444-b000-7000-8000-000000000001',
      author_side: 'buyer',
      author_name: 'Maya Chen',
      body_text: 'Can we split the first 20 pallets across our Portland and Boise warehouses?',
      created_at: '2026-12-21T16:20:00Z',
    },
    {
      id: '01944444-b000-7000-8000-000000000002',
      author_side: 'seller',
      author_name: 'Archway Deal Team',
      body_text: 'Yes. Regional delivery in this quote covers both sites, 12 pallets to Portland and 8 to Boise.',
      created_at: '2026-12-21T18:05:00Z',
    },
  ],
  signers: [
    {
      id: '01944444-c000-7000-8000-000000000001',
      signer_role: 'legal',
      signer_name: 'Priya Raman, General Counsel',
      signing_order: 1,
      status: 'signed',
      signed_at: '2026-12-21T19:30:00Z',
    },
    {
      id: '01944444-c000-7000-8000-000000000002',
      signer_role: 'finance',
      signer_name: 'Daniel Ortiz, CFO',
      signing_order: 2,
      status: 'signed',
      signed_at: '2026-12-22T15:10:00Z',
    },
    {
      id: '01944444-c000-7000-8000-000000000003',
      signer_role: 'business',
      signer_name: 'Maya Chen, VP of Wholesale Buying',
      signing_order: 3,
      status: 'pending',
    },
  ],
};

export async function fetchPublicQuote(token: string): Promise<
  { ok: true; data: PublicQuoteData } | { ok: false; error: string; issue: 'expired' | 'unavailable' }
> {
  const apiUrl = getCrmApiUrl();
  if (apiUrl && token !== 'demo') {
    try {
      const res = await fetch(`${apiUrl}/v1/public/quotes/${encodeURIComponent(token)}`);
      const json = (await res.json()) as Partial<PublicQuoteData> & { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.quote) {
        const issue = res.status === 401 || res.status === 404 ? 'expired' : 'unavailable';
        return {
          ok: false,
          issue,
          error: issue === 'expired' ? 'Quote link is no longer available.' : 'Could not load the quote.',
        };
      }
      return {
        ok: true,
        data: {
          source: 'live',
          portal_booking_url: json.portal_booking_url ?? null,
          abm_headline: json.abm_headline ?? null,
          abm_welcome_note: json.abm_welcome_note ?? null,
          branding: json.branding ?? null,
          quote: json.quote,
          line_items: json.line_items ?? [],
          deal: json.deal!,
          company: json.company ?? null,
          documents: json.documents ?? [],
          milestones: json.milestones ?? [],
          comments: json.comments ?? [],
          signers: json.signers ?? [],
        },
      };
    } catch {
      return { ok: false, error: 'Could not load the quote.', issue: 'unavailable' };
    }
  }
  if (token === 'demo') return { ok: true, data: PREVIEW_QUOTE };
  return { ok: false, error: 'Could not load the quote.', issue: 'unavailable' };
}

/** Posts a buyer action to the CRM API. `path` is appended to the quote URL and must already be encoded. */
export async function postToDealRoom(
  token: string,
  path: string,
  body: Record<string, unknown>,
  fallbackError: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${getCrmApiUrl()}/v1/public/quotes/${encodeURIComponent(token)}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
    return res.ok && json.ok ? { ok: true } : { ok: false, error: json.error?.message ?? fallbackError };
  } catch {
    return { ok: false, error: fallbackError };
  }
}
