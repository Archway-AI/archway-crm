export interface PublicQuoteData {
  source: 'live' | 'preview';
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
}

export function formatMoney(cents: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: /^[A-Z]{3}$/.test(currency) ? currency : 'USD',
    maximumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format((Number.isFinite(cents) ? cents : 0) / 100);
}

export function getCrmApiUrl(): string {
  return (process.env.CRM_API_URL ?? '').replace(/\/+$/, '');
}

const PREVIEW_QUOTE: PublicQuoteData = {
  source: 'preview',
  quote: {
    id: '01944444-5000-7000-8000-000000000001',
    version_num: 2,
    title: 'Northstar Q1 Regional Wholesale Rollout — Net-30 Tier',
    status: 'sent',
    total_cents: 4_800_000,
    currency: 'USD',
    expires_at: '2027-01-15T23:59:59Z',
  },
  line_items: [
    {
      id: 'li-1',
      name: 'Single-Origin Wholesale Pallet (Case x48)',
      sku: 'SKU-ROAST-48',
      quantity: 20,
      unit_price_cents: 220_000,
      discount_bps: 500,
      line_total_cents: 4_180_000,
      billing_interval: 'one_time',
    },
    {
      id: 'li-2',
      name: 'Cold Chain Regional Delivery & Merchandising Kit',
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
    domain_norm: 'northstarroasters.com',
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
};

export async function fetchPublicQuote(token: string): Promise<{ ok: true; data: PublicQuoteData } | { ok: false; error: string }> {
  const apiUrl = getCrmApiUrl();
  if (apiUrl && token !== 'demo') {
    try {
      const res = await fetch(`${apiUrl}/v1/public/quotes/${encodeURIComponent(token)}`);
      const json = (await res.json()) as Partial<PublicQuoteData> & { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.quote) {
        return { ok: false, error: json.error?.message ?? 'Quote link is invalid or expired.' };
      }
      return {
        ok: true,
        data: {
          source: 'live',
          quote: json.quote,
          line_items: json.line_items ?? [],
          deal: json.deal!,
          company: json.company ?? null,
          documents: json.documents ?? [],
        },
      };
    } catch {
      return { ok: false, error: 'Unable to reach CRM API.' };
    }
  }
  if (token === 'demo') return { ok: true, data: PREVIEW_QUOTE };
  return { ok: false, error: 'Invalid or unrecognized quote link.' };
}
