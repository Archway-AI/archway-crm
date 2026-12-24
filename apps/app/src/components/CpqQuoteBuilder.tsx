'use client';

import Link from 'next/link';
import { useEffect, useId, useMemo, useState } from 'react';
import { Calculator, Plus, Trash2 } from 'lucide-react';
import { formatCurrencyCents } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface CatalogProduct {
  id: string;
  sku: string;
  name: string;
  billing_interval: 'one_time' | 'monthly' | 'annual';
  default_unit_price_cents: number;
  currency: string;
  volume_tiers_json?: Array<{ min_qty: number; discount_bps: number }>;
}

export interface CatalogPriceBook {
  id: string;
  slug: string;
  name: string;
  currency: string;
  default_discount_bps: number;
  is_default?: boolean;
}

interface QuoteDraftLine {
  key: string;
  mode: 'catalog' | 'custom';
  sku: string;
  name: string;
  quantity: number;
  unitDollars: string;
  extraDiscountPct: string;
  billingInterval: 'one_time' | 'monthly' | 'annual';
}

interface PricedPreviewLine {
  sku: string;
  name: string;
  quantity: number;
  unit_price_cents: number;
  volume_discount_bps: number;
  effective_discount_bps: number;
  line_subtotal_cents: number;
  line_total_cents: number;
  billing_interval: string;
}

interface PricedPreview {
  currency: string;
  price_book_slug: string | null;
  line_items: PricedPreviewLine[];
  subtotal_cents: number;
  discount_savings_cents: number;
  total_cents: number;
}

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'] as const;

const CURRENCY_SELECT_OPTIONS: readonly CrmSelectOption[] = CURRENCIES.map((c) => ({
  value: c,
  label: c,
}));

export function CpqQuoteBuilder({
  dealId,
  dealTitle,
  defaultCurrency = 'USD',
  nextVersionNum,
  onCreated,
}: {
  dealId: string;
  dealTitle: string;
  defaultCurrency?: string;
  nextVersionNum: number;
  onCreated: (quote: Record<string, unknown>) => void;
}) {
  const fieldId = useId();
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [priceBooks, setPriceBooks] = useState<CatalogPriceBook[]>([]);
  const [quoteTitle, setQuoteTitle] = useState('');
  const [priceBookSlug, setPriceBookSlug] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency.toUpperCase() || 'USD');
  const [lines, setLines] = useState<QuoteDraftLine[]>([
    {
      key: 'line-1',
      mode: 'custom',
      sku: '',
      name: 'Annual Wholesale Package',
      quantity: 1,
      unitDollars: '12000',
      extraDiscountPct: '0',
      billingInterval: 'one_time',
    },
  ]);
  const [preview, setPreview] = useState<PricedPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('/api/crm/products').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/price-books').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([pJson, pbJson]) => {
      if (cancelled) return;
      const loadedProducts: CatalogProduct[] = Array.isArray(pJson?.products) ? pJson.products : [];
      const loadedBooks: CatalogPriceBook[] = Array.isArray(pbJson?.price_books) ? pbJson.price_books : [];
      setProducts(loadedProducts);
      setPriceBooks(loadedBooks);
      const defaultBook = loadedBooks.find((b) => b.is_default);
      if (defaultBook) setPriceBookSlug(defaultBook.slug);
      if (loadedProducts.length > 0) {
        const first = loadedProducts[0]!;
        setLines((cur) =>
          cur.length === 1 && cur[0]?.name === 'Annual Wholesale Package' && cur[0]?.mode === 'custom'
            ? [
                {
                  key: 'line-1',
                  mode: 'catalog',
                  sku: first.sku,
                  name: first.name,
                  quantity: 10,
                  unitDollars: String((first.default_unit_price_cents / 100).toFixed(2)),
                  extraDiscountPct: '0',
                  billingInterval: first.billing_interval ?? 'one_time',
                },
              ]
            : cur,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const catalogLines = useMemo(
    () => lines.filter((l) => l.mode === 'catalog' && l.sku.trim().length > 0),
    [lines],
  );

  const priceBookOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'Standard List Price' },
      ...priceBooks.map((pb) => ({
        value: pb.slug,
        label: `${pb.name} (${pb.currency})`,
      })),
    ],
    [priceBooks],
  );

  const productSkuOptions = useMemo<CrmSelectOption[]>(
    () => [
      ...products.map((p) => ({
        value: p.sku,
        label: `${p.sku} · ${p.name}`,
      })),
      { value: '__custom__', label: 'Custom line item...' },
    ],
    [products],
  );

  useEffect(() => {
    if (catalogLines.length === 0) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setPricingBusy(true);
      setPreviewError(null);
      try {
        const res = await fetch('/api/crm/quotes/price-preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            ...(priceBookSlug ? { price_book_slug: priceBookSlug } : {}),
            target_currency: currency,
            items: catalogLines.map((l) => ({
              sku: l.sku,
              quantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
              extra_discount_bps: Math.min(
                10000,
                Math.max(0, Math.round((Number(l.extraDiscountPct) || 0) * 100)),
              ),
            })),
          }),
        });
        const json = (await res.json()) as {
          ok?: boolean;
          pricing?: PricedPreview;
          error?: { message?: string };
        };
        if (!res.ok || !json.ok || !json.pricing) {
          setPreview(null);
          setPreviewError(json.error?.message ?? 'Unable to compute CPQ preview (check FX rate for target currency).');
          return;
        }
        setPreview(json.pricing);
      } catch {
        // Aborted or offline
      } finally {
        if (!controller.signal.aborted) setPricingBusy(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [catalogLines, currency, priceBookSlug]);

  const computedSummary = useMemo(() => {
    let subtotalCents = 0;
    let totalCents = 0;
    let catalogIdx = 0;
    const resolvedItems: Array<{
      name: string;
      sku?: string;
      quantity: number;
      unit_price_cents: number;
      discount_bps: number;
      line_total_cents: number;
      billing_interval: 'one_time' | 'monthly' | 'annual';
      volume_discount_bps?: number;
    }> = [];

    for (const line of lines) {
      const qty = Math.max(1, Math.round(Number(line.quantity) || 1));
      if (line.mode === 'catalog' && line.sku && preview?.line_items[catalogIdx]) {
        const p = preview.line_items[catalogIdx]!;
        catalogIdx += 1;
        subtotalCents += p.line_subtotal_cents;
        totalCents += p.line_total_cents;
        resolvedItems.push({
          name: p.name,
          sku: p.sku,
          quantity: p.quantity,
          unit_price_cents: p.unit_price_cents,
          discount_bps: p.effective_discount_bps,
          line_total_cents: p.line_total_cents,
          billing_interval: (p.billing_interval as 'one_time' | 'monthly' | 'annual') || 'one_time',
          volume_discount_bps: p.volume_discount_bps,
        });
      } else {
        const unitCents = Math.max(0, Math.round((Number(line.unitDollars) || 0) * 100));
        const discBps = Math.min(10000, Math.max(0, Math.round((Number(line.extraDiscountPct) || 0) * 100)));
        const sub = unitCents * qty;
        const tot = Math.round((sub * (10000 - discBps)) / 10000);
        subtotalCents += sub;
        totalCents += tot;
        resolvedItems.push({
          name: line.name.trim() || 'Line Item',
          ...(line.sku.trim() ? { sku: line.sku.trim() } : {}),
          quantity: qty,
          unit_price_cents: unitCents,
          discount_bps: discBps,
          line_total_cents: tot,
          billing_interval: line.billingInterval,
        });
      }
    }

    return {
      subtotalCents,
      savingsCents: Math.max(0, subtotalCents - totalCents),
      totalCents,
      resolvedItems,
    };
  }, [lines, preview]);

  const handleSelectSku = (key: string, sku: string) => {
    if (sku === '__custom__') {
      setLines((prev) =>
        prev.map((l) => (l.key === key ? { ...l, mode: 'custom', sku: '' } : l)),
      );
      return;
    }
    const prod = products.find((p) => p.sku === sku);
    if (!prod) return;
    setLines((prev) =>
      prev.map((l) =>
        l.key === key
          ? {
              ...l,
              mode: 'catalog',
              sku: prod.sku,
              name: prod.name,
              unitDollars: (prod.default_unit_price_cents / 100).toFixed(2),
              billingInterval: prod.billing_interval ?? 'one_time',
            }
          : l,
      ),
    );
  };

  const addLine = () => {
    const first = products[0];
    setLines((prev) => [
      ...prev,
      first
        ? {
            key: `line-${Date.now()}-${prev.length}`,
            mode: 'catalog',
            sku: first.sku,
            name: first.name,
            quantity: 1,
            unitDollars: (first.default_unit_price_cents / 100).toFixed(2),
            extraDiscountPct: '0',
            billingInterval: first.billing_interval ?? 'one_time',
          }
        : {
            key: `line-${Date.now()}-${prev.length}`,
            mode: 'custom',
            sku: '',
            name: '',
            quantity: 1,
            unitDollars: '0',
            extraDiscountPct: '0',
            billingInterval: 'one_time',
          },
    ]);
  };

  const removeLine = (key: string) => {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.key !== key)));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (computedSummary.resolvedItems.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const finalTitle = quoteTitle.trim() || `${dealTitle} · Quote v${nextVersionNum}`;
      const res = await fetch(`/api/crm/deals/${encodeURIComponent(dealId)}/quotes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: finalTitle,
          currency,
          sync_to_deal: true,
          line_items: computedSummary.resolvedItems.map((li) => ({
            name: li.name,
            ...(li.sku ? { sku: li.sku } : {}),
            quantity: li.quantity,
            unit_price_cents: li.unit_price_cents,
            discount_bps: li.discount_bps,
            billing_interval: li.billing_interval,
          })),
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        quote?: Record<string, unknown>;
        line_items?: Array<Record<string, unknown>>;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setSaveError(json.error?.message ?? `Could not create draft quote (${res.status}).`);
        return;
      }
      const created = json.quote ?? {
        id: `local-q-${Date.now()}`,
        version_num: nextVersionNum,
        title: finalTitle,
        status: 'draft',
        total_cents: computedSummary.totalCents,
        currency,
        synced_to_deal: true,
        created_at: new Date().toISOString(),
      };
      onCreated({
        ...created,
        line_items: json.line_items ?? computedSummary.resolvedItems,
      });
      setQuoteTitle('');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Network error creating quote.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="crm-card" onSubmit={handleSubmit} style={{ display: 'grid', gap: '0.875rem' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Calculator size={14} /> Interactive CPQ Quote Builder
          </h3>
          <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
            Combine catalog SKUs, volume tiers, price books, and BigInt FX conversion.
          </p>
        </div>
        <Link href="/catalog" className="crm-btn crm-btn-ghost crm-btn-sm">
          Manage Catalog &amp; FX →
        </Link>
      </div>

      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div className="crm-form-field">
          <label htmlFor={`${fieldId}-quote-title`} className="crm-form-label">Quote title</label>
          <input
            id={`${fieldId}-quote-title`}
            className="crm-input"
            placeholder={`${dealTitle} · Quote v${nextVersionNum}`}
            value={quoteTitle}
            onChange={(e) => setQuoteTitle(e.target.value)}
          />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 7.5rem', gap: '0.75rem' }}>
          <div className="crm-form-field">
            <label htmlFor={`${fieldId}-price-book`} className="crm-form-label">Price book</label>
            <CrmSelect
              id={`${fieldId}-price-book`}
              ariaLabel="Price book"
              value={priceBookSlug}
              options={priceBookOptions}
              onChange={setPriceBookSlug}
              style={{ width: '100%' }}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor={`${fieldId}-currency`} className="crm-form-label">Currency</label>
            <CrmSelect
              id={`${fieldId}-currency`}
              ariaLabel="Quote currency"
              value={currency}
              options={CURRENCY_SELECT_OPTIONS}
              onChange={setCurrency}
              mono
              align="right"
              style={{ width: '100%' }}
            />
          </div>
        </div>
      </div>

      <div style={{ display: 'grid', gap: '0.5rem' }}>
        {lines.map((line, idx) => {
          const resolved = computedSummary.resolvedItems[idx];
          return (
            <div
              key={line.key}
              style={{
                display: 'grid',
                gap: '0.5rem',
                minWidth: 0,
                padding: '0.6875rem 0.75rem',
                borderRadius: '8px',
                border: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-subtle)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                {products.length > 0 ? (
                  <CrmSelect
                    ariaLabel={`Line ${idx + 1} catalog SKU`}
                    size="sm"
                    value={line.mode === 'catalog' ? line.sku : '__custom__'}
                    options={productSkuOptions}
                    onChange={(val) => handleSelectSku(line.key, val)}
                    style={{ flex: 1, minWidth: 0, width: '100%' }}
                  />
                ) : (
                  <input
                    className="crm-input"
                    style={{ flex: 1, minWidth: 0, width: '100%', minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                    required
                    placeholder="Line item description"
                    value={line.name}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l) => (l.key === line.key ? { ...l, name: e.target.value } : l)),
                      )
                    }
                  />
                )}
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  disabled={lines.length <= 1}
                  aria-label="Remove line item"
                  onClick={() => removeLine(line.key)}
                >
                  <Trash2 size={12} />
                </button>
              </div>

              {products.length > 0 && line.mode === 'custom' && (
                <input
                  className="crm-input"
                  style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                  required
                  placeholder="Line item description"
                  value={line.name}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((l) => (l.key === line.key ? { ...l, name: e.target.value } : l)),
                    )
                  }
                />
              )}

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 0.7fr) minmax(0, 1fr) minmax(0, 0.75fr) minmax(5.5rem, auto)',
                  gap: '0.5rem',
                  alignItems: 'end',
                }}
              >
                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-qty-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Qty
                  </label>
                  <input
                    id={`${fieldId}-qty-${line.key}`}
                    aria-label={`Line ${idx + 1} quantity`}
                    className="crm-input crm-num"
                    style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', padding: '0.25rem 0.5rem', backgroundColor: 'var(--ds-card)' }}
                    type="number"
                    min="1"
                    value={line.quantity}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l) =>
                          l.key === line.key ? { ...l, quantity: Math.max(1, Number(e.target.value) || 1) } : l,
                        ),
                      )
                    }
                  />
                </div>

                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-unit-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Unit ({currency})
                  </label>
                  <input
                    id={`${fieldId}-unit-${line.key}`}
                    aria-label={`Line ${idx + 1} unit price`}
                    className="crm-input crm-num"
                    style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', padding: '0.25rem 0.5rem', backgroundColor: 'var(--ds-card)' }}
                    type="number"
                    min="0"
                    step="0.01"
                    disabled={line.mode === 'catalog' && Boolean(preview)}
                    value={
                      line.mode === 'catalog' && resolved
                        ? (resolved.unit_price_cents / 100).toFixed(2)
                        : line.unitDollars
                    }
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l) => (l.key === line.key ? { ...l, unitDollars: e.target.value } : l)),
                      )
                    }
                  />
                </div>

                <div className="crm-form-field">
                  <label htmlFor={`${fieldId}-disc-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Extra %
                  </label>
                  <input
                    id={`${fieldId}-disc-${line.key}`}
                    aria-label={`Line ${idx + 1} extra discount percent`}
                    className="crm-input crm-num"
                    style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', padding: '0.25rem 0.5rem', backgroundColor: 'var(--ds-card)' }}
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    placeholder="0"
                    title="Extra discount %"
                    value={line.extraDiscountPct}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l) => (l.key === line.key ? { ...l, extraDiscountPct: e.target.value } : l)),
                      )
                    }
                  />
                </div>

                <div style={{ textAlign: 'right', paddingBottom: '0.25rem' }}>
                  <div className="crm-num" style={{ fontSize: '0.8125rem', fontWeight: 600, whiteSpace: 'nowrap' }}>
                    {formatCurrencyCents(resolved?.line_total_cents ?? 0, currency)}
                  </div>
                  {Boolean(resolved?.volume_discount_bps) && (
                    <div className="crm-mono" style={{ fontSize: '0.6875rem', color: 'var(--ds-success)', whiteSpace: 'nowrap' }}>
                      -{(resolved!.volume_discount_bps! / 100).toFixed(1)}% tier
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {previewError && (
        <div className="crm-gate-callout" style={{ padding: '0.5rem 0.75rem', fontSize: '0.75rem' }}>
          {previewError}
        </div>
      )}
      {saveError && (
        <div className="crm-gate-callout" style={{ padding: '0.5rem 0.75rem', fontSize: '0.75rem' }}>
          {saveError}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', paddingTop: '0.25rem', borderTop: '1px solid var(--ds-line)' }}>
        <button type="button" className="crm-btn crm-btn-sm" onClick={addLine}>
          <Plus size={12} /> Add Line Item
        </button>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.875rem' }}>
          <div style={{ textAlign: 'right', fontSize: '0.75rem' }}>
            {computedSummary.savingsCents > 0 && (
              <div style={{ color: 'var(--ds-success)' }} className="crm-num">
                Savings −{formatCurrencyCents(computedSummary.savingsCents, currency)}
              </div>
            )}
            <div style={{ fontWeight: 600, fontSize: '0.9375rem' }} className="crm-num">
              {pricingBusy ? 'Pricing...' : formatCurrencyCents(computedSummary.totalCents, currency)}
            </div>
          </div>
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={saving || Boolean(previewError)}>
            <Plus size={13} /> {saving ? 'Creating...' : `Create Quote v${nextVersionNum}`}
          </button>
        </div>
      </div>
    </form>
  );
}
