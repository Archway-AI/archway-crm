'use client';

import { Checkbox, Disclosure } from '@archwayai/ui/ui';
import {
  calculateQuotePricing,
  getCurrencyMinorUnitExponent,
  isValidIsoCurrency,
  minorUnitsToMajorString,
  parseCanonicalMoney,
} from '@archwayai/crm-contracts';
import { Notice } from './Notice';
import { useDraftNavigation, mayLeaveDraft } from '@/lib/draft-navigation';
import Link from 'next/link';
import { useEffect, useId, useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { formatCurrencyCents } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { PageActions } from '@archwayai/ui/frame';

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

const CURRENCIES = [
  'USD',
  'EUR',
  'GBP',
  'CAD',
  'AUD',
  'JPY',
  'KRW',
  'KWD',
  'BHD',
  'OMR',
  'JOD',
  'CHF',
  'SGD',
  'INR',
  'AED',
  'SAR',
  'CNY',
  'HKD',
  'NZD',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
  'BRL',
  'MXN',
] as const;

const currencyNames = new Intl.DisplayNames(['en'], { type: 'currency' });

function buildCurrencyOptions(activeCurrency: string): CrmSelectOption[] {
  const normalized = activeCurrency.trim().toUpperCase();
  const codes: string[] = [...CURRENCIES];
  if (normalized && isValidIsoCurrency(normalized) && !codes.includes(normalized)) {
    codes.unshift(normalized);
  }
  return codes.map((c) => ({
    value: c,
    label: `${c === 'USD' ? 'US dollar' : (currencyNames.of(c) ?? c)} (${c})`,
  }));
}

export function customUnitCents(price: string, currency = 'USD'): number | null {
  const trimmed = price.trim();
  if (!trimmed) return null;
  const parsed = parseCanonicalMoney({
    rawAmount: trimmed,
    rawCurrency: currency,
    numberFormat: 'us',
  });
  if (!parsed.ok || parsed.amountOmitted || parsed.minorUnits === undefined) return null;
  return parsed.minorUnits;
}

export function CpqQuoteBuilder({
  dealId,
  dealTitle,
  defaultCurrency = 'USD',
  nextVersionNum,
  onCreated,
  onCheckQuotes,
  onCancel,
}: {
  dealId: string;
  dealTitle: string;
  defaultCurrency?: string;
  nextVersionNum: number;
  onCancel: () => void;
  onCheckQuotes: () => Promise<Array<Record<string, unknown>>>;
  onCreated: (quote: Record<string, unknown>) => void;
}) {
  const [dirty, setDirty] = useState(false);
  useDraftNavigation(dirty);
  const fieldId = useId();
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [priceBooks, setPriceBooks] = useState<CatalogPriceBook[]>([]);
  const [quoteTitle, setQuoteTitle] = useState('');
  const [priceBookSlug, setPriceBookSlug] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency.toUpperCase() || 'USD');
  const [syncToDeal, setSyncToDeal] = useState(false);
  const [lines, setLines] = useState<QuoteDraftLine[]>([
    {
      key: 'line-1',
      mode: 'custom',
      sku: '',
      name: 'Annual Platform Subscription',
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
  const [unconfirmed, setUnconfirmed] = useState<{title: string; version: number} | null>(null);
  const [checkingQuotes, setCheckingQuotes] = useState(false);
  const [checkNotice, setCheckNotice] = useState<string | null>(null);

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
          cur.length === 1 && cur[0]?.name === 'Annual Platform Subscription' && cur[0]?.mode === 'custom'
            ? [
                {
                  key: 'line-1',
                  mode: 'catalog',
                  sku: first.sku,
                  name: first.name,
                  quantity: 10,
                  unitDollars: minorUnitsToMajorString(first.default_unit_price_cents, first.currency),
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

  const currencySelectOptions = useMemo<CrmSelectOption[]>(
    () => buildCurrencyOptions(currency),
    [currency],
  );
  const currencyExponent = getCurrencyMinorUnitExponent(currency);
  const unitPriceStep = currencyExponent === 0 ? '1' : currencyExponent === 3 ? '0.001' : '0.01';

  const priceBookOptions = useMemo<CrmSelectOption[]>(
    () => [
      { value: '', label: 'List price' },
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
        label: p.name, hint: formatCurrencyCents(p.default_unit_price_cents, p.currency),
      })),
      { value: '__custom__', label: 'Custom line item...' },
    ],
    [products],
  );

  useEffect(() => {
    setPreview(null);
    setPricingBusy(catalogLines.length > 0);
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
        if (controller.signal.aborted) return;
        if (!res.ok || !json.ok || !json.pricing || !Number.isFinite(json.pricing.total_cents) ||
            !Array.isArray(json.pricing.line_items) || json.pricing.line_items.length !== catalogLines.length ||
            json.pricing.line_items.some(line => !line || ![line.unit_price_cents, line.line_subtotal_cents,
              line.line_total_cents, line.effective_discount_bps].every(Number.isFinite))) {
          setPreview(null);
          setPreviewError(json.error?.message ?? 'Unable to compute CPQ preview (check FX rate for target currency).');
          return;
        }
        setPreview(json.pricing);
      } catch {
        if (!controller.signal.aborted) setPreviewError('Pricing unavailable. Check your connection and try again.');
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
        const unitCents = customUnitCents(line.unitDollars, currency);
        if (unitCents === null) return null;
        const discBps = Math.min(10000, Math.max(0, Math.round((Number(line.extraDiscountPct) || 0) * 100)));
        const pricedLine = calculateQuotePricing({
          targetCurrency: currency,
          items: [
            {
              name: line.name.trim() || 'Line Item',
              ...(line.sku.trim() ? { sku: line.sku.trim() } : {}),
              quantity: qty,
              unit_price_cents: unitCents,
              discount_bps: discBps,
              billing_interval: line.billingInterval,
            },
          ],
        }).line_items[0]!;
        subtotalCents += pricedLine.line_subtotal_cents;
        totalCents += pricedLine.line_total_cents;
        resolvedItems.push({
          name: pricedLine.name,
          ...(pricedLine.sku ? { sku: pricedLine.sku } : {}),
          quantity: pricedLine.quantity,
          unit_price_cents: pricedLine.unit_price_cents,
          discount_bps: pricedLine.effective_discount_bps,
          line_total_cents: pricedLine.line_total_cents,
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
  }, [lines, preview, currency]);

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
              unitDollars: minorUnitsToMajorString(prod.default_unit_price_cents, prod.currency),
              billingInterval: prod.billing_interval ?? 'one_time',
            }
          : l,
      ),
    );
  };

  const addLine = (custom: boolean) => {
    const first = custom ? undefined : products[0];
    setLines((prev) => [
      ...prev,
      first
        ? {
            key: `line-${Date.now()}-${prev.length}`,
            mode: 'catalog',
            sku: first.sku,
            name: first.name,
            quantity: 1,
            unitDollars: minorUnitsToMajorString(first.default_unit_price_cents, first.currency),
            extraDiscountPct: '0',
            billingInterval: first.billing_interval ?? 'one_time',
          }
        : {
            key: `line-${Date.now()}-${prev.length}`,
            mode: 'custom',
            sku: '',
            name: '',
            quantity: 1,
            unitDollars: '',
            extraDiscountPct: '0',
            billingInterval: 'one_time',
          },
    ]);
  };

  const removeLine = (key: string) => {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.key !== key)));
  };

  const currencySign = /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat('en', {style:'currency',currency}).formatToParts(0).find(part=>part.type==='currency')?.value
    : currency;
  const blocked = !computedSummary || saving || Boolean(unconfirmed) || pricingBusy || (catalogLines.length > 0 && !preview) || !lines.length;
  const checkQuotes = async () => {
    if (!unconfirmed || checkingQuotes) return;
    setCheckingQuotes(true);
    setCheckNotice(null);
    try {
      const versions = await onCheckQuotes();
      const possible = versions.find(quote =>
        Number(quote.version_num) >= unconfirmed.version && quote.title === unconfirmed.title,
      );
      if (possible) {
        setSaveError(`Quote ${String(possible.version_num)} already uses the submitted title. Open Quotes to check its contents before creating another draft.`);
      } else {
        setUnconfirmed(null);
        setSaveError(null);
        setCheckNotice('Quotes refreshed. No new version matched this draft’s title. You can try saving again.');
      }
    } catch {
      setSaveError('Could not check Quotes. Your draft is still here. Refresh Quotes before trying to save again.');
    } finally {
      setCheckingQuotes(false);
    }
  };
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocked || computedSummary.resolvedItems.length === 0) return;
    setSaving(true);
    setSaveError(null);
    setCheckNotice(null);
    const finalTitle = quoteTitle.trim() || `${dealTitle} · Quote v${nextVersionNum}`;
    try {
      const res = await fetch(`/api/crm/deals/${encodeURIComponent(dealId)}/quotes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: finalTitle,
          currency,
          ...(priceBookSlug ? { price_list_ref: priceBookSlug } : {}),
          sync_to_deal: syncToDeal,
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
      if (!res.ok || !json.ok || !json.quote?.id || json.quote.deal_id !== dealId || json.quote.total_cents == null) {
        if (res.ok || res.status >= 500) setUnconfirmed({title:finalTitle,version:nextVersionNum});
        setSaveError(json.error?.message === 'Could not reach Archway CRM API.'
          ? 'Could not reach Archway CRM.'
          : json.error?.message ?? 'Draft unconfirmed. Check Quotes before trying again.');
        return;
      }
      onCreated({ ...json.quote, line_items: json.line_items });
      setQuoteTitle('');
    } catch (err) {
      setUnconfirmed({title:finalTitle,version:nextVersionNum});
      setSaveError('Draft unconfirmed. Check Quotes before trying again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form id={fieldId} className="crm-quote-form" onSubmit={handleSubmit} onChange={() => setDirty(true)}
      onClick={event => {
        if ((event.target as Element).closest('[role=option],button[type=button]:not([data-cancel])')) setDirty(true);
      }}>
      <PageActions title={`Quote ${nextVersionNum}`} back={{label:dealTitle, href:`/records/deal/${encodeURIComponent(dealId)}?tab=timeline`}}>
          <button type="submit" form={fieldId} className={blocked ? 'crm-btn' : 'crm-btn crm-btn-primary crm-quote-save'} disabled={blocked}>{saving ? 'Saving…' : 'Save draft'}</button>

      </PageActions>
      <div className="crm-quote-editor">
        <div className="crm-runs">

      {saveError && !unconfirmed && <p role="alert">{saveError}</p>}
      {unconfirmed && <Notice error title="Save is unconfirmed." action={<button type="button" className="crm-btn" disabled={checkingQuotes} onClick={() => void checkQuotes()}>
        {checkingQuotes ? 'Checking…' : 'Check Quotes'}
      </button>}>Check Quotes for quote {unconfirmed.version} before trying again. {saveError}</Notice>}
      {checkNotice && <p role="status">{checkNotice}</p>}
      {previewError && <p role="alert">{previewError}</p>}
      <div className="crm-card" style={{ display: 'grid', gap: '0.75rem' }}>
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
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0, 1fr))', gap: '0.75rem' }}>
          <div className="crm-form-field">
            <label htmlFor={`${fieldId}-price-book`} className="crm-form-label">Price list</label>
            <CrmSelect
              id={`${fieldId}-price-book`}
              ariaLabel="Price list"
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
              options={currencySelectOptions}
              onChange={setCurrency}
              align="right"
              style={{ width: '100%' }}
            />
          </div>
        </div>
      </div>

      <div className="crm-card crm-quote-lines">
        <table aria-label="Quote lines">
          <thead>
            <tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Off %</th><th>Line total</th><th aria-label="Remove" /></tr>
          </thead>
          <tbody>
        {lines.map((line, idx) => {
          const resolved = computedSummary?.resolvedItems[idx];
          return (
            <tr key={line.key}>
              <td>
              <div className="crm-product-name">
                {products.length > 0 ? (
                  <CrmSelect
                    ariaLabel={`Line ${idx + 1} catalog SKU`}
                    size="sm" variant="subtle"
                    className={line.mode === 'custom' ? 'crm-custom-product' : 'crm-catalog-product'}
                    value={line.mode === 'catalog' ? line.sku : '__custom__'}
                    options={productSkuOptions}
                    onChange={(val) => handleSelectSku(line.key, val)}
                    style={line.mode === 'custom' ? {width:'1.75rem', padding:0} : {flex:1, minWidth:0, width:'100%', paddingInline:0}}
                  />
                ) : (
                  <input
                    className="crm-input"
                    style={{ flex: 1, minWidth: 0, width: '100%', minHeight: 'var(--crm-ctrl-sm)', backgroundColor: 'var(--ds-card)' }}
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

              {products.length > 0 && line.mode === 'custom' && (
                <input
                  className="crm-input"
                  style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', backgroundColor: 'var(--ds-card)' }}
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
              </div>
              {line.sku && <small className="crm-muted">{line.sku}</small>}
              </td>
              <td>
                  <label htmlFor={`${fieldId}-qty-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Qty
                  </label>
                  <input
                    id={`${fieldId}-qty-${line.key}`}
                    aria-label={`Line ${idx + 1} quantity`}
                    className="crm-input crm-num"
                    style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', padding: '0.25rem 0.5rem', backgroundColor: 'var(--ds-card)' }}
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
              </td>

              <td>
                  <label htmlFor={`${fieldId}-unit-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Unit price
                  </label>
                  <div className="crm-unit-price">
                    <span aria-hidden="true">{currencySign}</span>
                    <input
                      id={`${fieldId}-unit-${line.key}`}
                      aria-label={`Line ${idx + 1} unit price`} aria-description={currency}
                      className="crm-input crm-num"
                      style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', padding: '0.25rem 0.5rem', paddingInlineStart: `calc(.55rem + ${currencySign?.length ?? 0}ch)`, backgroundColor: 'var(--ds-card)' }}
                      type="number"
                      min="0"
                      step={unitPriceStep}
                      required readOnly={line.mode === 'catalog'}
                      title={line.mode === 'catalog' ? 'Set by the price list' : undefined}
                      value={
                        line.mode === 'catalog' && resolved
                          ? minorUnitsToMajorString(resolved.unit_price_cents, currency)
                          : line.unitDollars
                      }
                      onChange={(e) =>
                        setLines((prev) =>
                          prev.map((l) => (l.key === line.key ? { ...l, unitDollars: e.target.value } : l)),
                        )
                      }
                    />
                  </div>
              </td>

              <td>
                  <label htmlFor={`${fieldId}-disc-${line.key}`} className="crm-form-label" style={{ fontSize: '0.6875rem' }}>
                    Extra discount (0–100%)
                  </label>
                  <input
                    id={`${fieldId}-disc-${line.key}`}
                    aria-label={`Line ${idx + 1} extra discount percent`}
                    className="crm-input crm-num"
                    style={{ width: '100%', minWidth: 0, minHeight: 'var(--crm-ctrl-sm)', padding: '0.25rem 0.5rem', backgroundColor: 'var(--ds-card)' }}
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
              </td>

              <td style={{textAlign:"right"}}>
                  <div className="crm-num" style={{ whiteSpace: 'nowrap' }}>
                    {(line.mode === 'catalog' && !preview) || resolved?.line_total_cents == null ? '—' : formatCurrencyCents(resolved.line_total_cents, currency, true)}
                  </div>
              </td>
              <td>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  disabled={lines.length <= 1}
                  aria-label="Remove line item"
                  onClick={() => removeLine(line.key)}
                >
                  <Trash2 size={12} />
                </button>
              </td>
            </tr>
          );
        })}
          </tbody>
        </table>
      </div>

      <div className="crm-panel-buttons">
        {products.length > 0 && <button type="button" className="crm-btn" onClick={() => addLine(false)}>+ Add a product</button>}
        <button type="button" className="crm-btn crm-btn-ghost" onClick={() => addLine(true)}>Add your own line</button>
      </div>
        </div>
        <aside className="crm-runs">
          <section className="crm-card"><strong>Total</strong>
          {computedSummary && (!catalogLines.length || preview) && <dl className="crm-plain-facts">
            <dt>At list price</dt><dd>{formatCurrencyCents(computedSummary.subtotalCents, currency, true)}</dd>
            <dt>Discount{computedSummary.subtotalCents > 0 && `, ${Number((100 * computedSummary.savingsCents / computedSummary.subtotalCents).toFixed(2))}%`}</dt><dd>{computedSummary.savingsCents > 0 && '−'}{formatCurrencyCents(computedSummary.savingsCents, currency, true)}</dd>
          </dl>}
        <div className="crm-section-head"><span className="crm-help">Quote total</span><strong aria-live="polite">
          {computedSummary && (!catalogLines.length || preview) ? formatCurrencyCents(computedSummary.totalCents, currency, true) :
            pricingBusy ? 'Checking prices…' : 'Total unavailable'}
        </strong></div>
          </section>
          <section className="crm-card"><strong>Approval</strong>
            <label className="crm-checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.25rem' }}>
              <Checkbox
                checked={syncToDeal}
                onCheckedChange={(checked) => setSyncToDeal(checked === true)}
              />
              <span>Update deal amount and currency when saving draft</span>
            </label>
            <p className="crm-help">
              {syncToDeal
                ? 'Saving updates the deal amount and currency. It sends no email. Earlier links still show their original quote until they expire.'
                : 'Saving keeps the deal amount unchanged unless checked above. It sends no email. Earlier links still show their original quote until they expire.'}
            </p>
            <p className="crm-help">Save draft does not send the quote for approval. Review this version in Quotes when it’s ready.</p>
          </section>
          <section className="crm-card"><strong><Link href="/catalog" title="Prices and exchange rates">Volume prices</Link></strong>
            {products.filter(product => lines.some(line => line.mode==='catalog' && line.sku===product.sku))
              .map(product => product.volume_tiers_json?.map(tier =>
                <div className="crm-volume-tier" key={product.id+':'+tier.min_qty}>
                  <span>{product.name}, {tier.min_qty} or more</span>
                  <span>{tier.discount_bps / 100}% off</span>
                </div>))}
          </section>
          <Disclosure summary="More"><button type="button" data-cancel className="crm-btn crm-btn-ghost" disabled={saving}
            onClick={() => { if (mayLeaveDraft()) onCancel(); }}>Discard draft</button></Disclosure>
        </aside>
      </div>
    </form>
  );
}
