'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Blocks, BookOpen, Brain, CalendarClock, Coins, GitBranch, Globe, Lock, Package, Plus, RefreshCw, ShieldCheck, Zap } from 'lucide-react';
import { formatCurrencyCents } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const BILLING_INTERVAL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'one_time', label: 'One-time' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'annual', label: 'Annual' },
];

const CALENDAR_PROVIDER_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'local', label: 'Local availability' },
  { value: 'google_calendar', label: 'Google Calendar' },
  { value: 'm365_calendar', label: 'Microsoft 365 Calendar' },
  { value: 'caldav', label: 'CalDAV' },
];

const CaptureRulesStudioPanel = dynamic(
  () => import('./CaptureRulesStudioPanel').then((m) => m.CaptureRulesStudioPanel),
  { ssr: false },
);
const KnowledgeSkillsPanel = dynamic(
  () => import('./KnowledgeSkillsPanel').then((m) => m.KnowledgeSkillsPanel),
  { ssr: false },
);
const PipelineBuilderDrawer = dynamic(
  () => import('./PipelineBuilderDrawer').then((m) => m.PipelineBuilderDrawer),
  { ssr: false },
);
const RolesAndRulesPanel = dynamic(
  () => import('./RolesAndRulesPanel').then((m) => m.RolesAndRulesPanel),
  { ssr: false },
);
const WebFormsStudioPanel = dynamic(
  () => import('./WebFormsStudioPanel').then((m) => m.WebFormsStudioPanel),
  { ssr: false },
);
const TeamAlertsStudioPanel = dynamic(
  () => import('./TeamAlertsStudioPanel').then((m) => m.TeamAlertsStudioPanel),
  { ssr: false },
);
const WorkspaceStudioPanel = dynamic(
  () => import('./WorkspaceStudioPanel').then((m) => m.WorkspaceStudioPanel),
  { ssr: false },
);

type SettingsTab = 'products' | 'price_books' | 'fx_rates' | 'calendars' | 'pipelines' | 'studio' | 'knowledge' | 'capture_rules' | 'forms' | 'playbooks' | 'rbac';

interface VolumeTier {
  min_qty: number;
  discount_bps: number;
}

interface ProductRow {
  id: string;
  sku: string;
  name: string;
  description?: string | null;
  billing_interval: 'one_time' | 'monthly' | 'annual';
  default_unit_price_cents: number;
  currency: string;
  volume_tiers_json?: VolumeTier[];
}

interface PriceBookRow {
  id: string;
  slug: string;
  name: string;
  currency: string;
  default_discount_bps: number;
  is_default?: boolean;
}

interface FxRateRow {
  id: string;
  from_currency: string;
  to_currency: string;
  rate_micros: number;
  as_of_date?: string;
}

interface WorkingHours {
  days: number[];
  startHour: number;
  endHour: number;
  slotMinutes: number;
  bufferMinutes: number;
}

interface CalendarRow {
  id: string;
  provider: 'google_calendar' | 'm365_calendar' | 'caldav' | 'local';
  calendar_email: string;
  timezone: string;
  working_hours_json?: WorkingHours;
  meeting_link_template?: string | null;
  status?: string;
}

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY'] as const;
const WEEKDAYS: Array<{ day: number; label: string }> = [
  { day: 0, label: 'Sun' },
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
];
const TIMEZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'UTC',
] as const;

function normalizeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '');
  if (!cleaned) return '';
  return /^[a-z]/.test(cleaned) ? cleaned.slice(0, 62) : `pb_${cleaned}`.slice(0, 62);
}

const VALID_TABS: readonly SettingsTab[] = [
  'products',
  'price_books',
  'fx_rates',
  'calendars',
  'pipelines',
  'studio',
  'knowledge',
  'capture_rules',
  'forms',
  'playbooks',
  'rbac',
];

function resolveSettingsTab(raw?: string | null): SettingsTab {
  if (raw && (VALID_TABS as readonly string[]).includes(raw)) return raw as SettingsTab;
  return 'products';
}

export function CatalogSettingsView({
  initialData = null,
  initialTab,
}: {
  initialData?: Record<string, unknown> | null;
  initialTab?: string | null;
}) {
  const hasInitial = Boolean(initialData?.ok && Array.isArray(initialData.products));
  const initialCalendars =
    hasInitial && Array.isArray(initialData!.calendars) ? (initialData!.calendars as CalendarRow[]) : [];
  const firstCal = initialCalendars[0];

  const [tab, setTabState] = useState<SettingsTab>(() => resolveSettingsTab(initialTab));

  useEffect(() => {
    if (initialTab) setTabState(resolveSettingsTab(initialTab));
  }, [initialTab]);

  const setTab = useCallback((next: SettingsTab) => {
    setTabState(next);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', next);
      window.history.replaceState(null, '', url.pathname + url.search);
    }
  }, []);
  const [products, setProducts] = useState<ProductRow[]>(
    hasInitial ? (initialData!.products as ProductRow[]) : [],
  );
  const [priceBooks, setPriceBooks] = useState<PriceBookRow[]>(
    hasInitial && Array.isArray(initialData!.price_books) ? (initialData!.price_books as PriceBookRow[]) : [],
  );
  const [fxRates, setFxRates] = useState<FxRateRow[]>(
    hasInitial && Array.isArray(initialData!.fx_rates) ? (initialData!.fx_rates as FxRateRow[]) : [],
  );
  const [calendars, setCalendars] = useState<CalendarRow[]>(initialCalendars);
  const [loading, setLoading] = useState(!hasInitial);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [sku, setSku] = useState('');
  const [prodName, setProdName] = useState('');
  const [billingInterval, setBillingInterval] = useState<'one_time' | 'monthly' | 'annual'>('one_time');
  const [unitDollars, setUnitDollars] = useState('250.00');
  const [prodCurrency, setProdCurrency] = useState('USD');
  const [tierMinQty, setTierMinQty] = useState('');
  const [tierDiscountPct, setTierDiscountPct] = useState('');
  const [savingProduct, setSavingProduct] = useState(false);

  const [pbName, setPbName] = useState('');
  const [pbSlug, setPbSlug] = useState('');
  const [pbCurrency, setPbCurrency] = useState('USD');
  const [pbDiscountPct, setPbDiscountPct] = useState('0');
  const [pbDefault, setPbDefault] = useState(false);
  const [savingBook, setSavingBook] = useState(false);

  const [fxFrom, setFxFrom] = useState('USD');
  const [fxTo, setFxTo] = useState('EUR');
  const [fxDecimal, setFxDecimal] = useState('0.9200');
  const [savingFx, setSavingFx] = useState(false);

  const [calProvider, setCalProvider] = useState<'local' | 'google_calendar' | 'm365_calendar' | 'caldav'>(
    firstCal?.provider ?? 'local',
  );
  const [calEmail, setCalEmail] = useState(firstCal?.calendar_email ?? '');
  const [calTimezone, setCalTimezone] = useState(firstCal?.timezone || 'America/New_York');
  const [calDays, setCalDays] = useState<number[]>(firstCal?.working_hours_json?.days ?? [1, 2, 3, 4, 5]);
  const [calStartHour, setCalStartHour] = useState(firstCal?.working_hours_json?.startHour ?? 9);
  const [calEndHour, setCalEndHour] = useState(firstCal?.working_hours_json?.endHour ?? 17);
  const [calSlotMinutes, setCalSlotMinutes] = useState(firstCal?.working_hours_json?.slotMinutes ?? 30);
  const [calBufferMinutes, setCalBufferMinutes] = useState(firstCal?.working_hours_json?.bufferMinutes ?? 15);
  const [calMeetingLink, setCalMeetingLink] = useState(firstCal?.meeting_link_template ?? '');
  const [savingCal, setSavingCal] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const bootRes = await fetch('/api/crm/catalog/bootstrap')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      let loadedProducts: ProductRow[] | null = null;
      let loadedPriceBooks: PriceBookRow[] | null = null;
      let loadedFxRates: FxRateRow[] | null = null;
      let loadedCalendars: CalendarRow[] | null = null;

      if (bootRes?.ok && Array.isArray(bootRes.products)) {
        loadedProducts = bootRes.products;
        loadedPriceBooks = Array.isArray(bootRes.price_books) ? bootRes.price_books : [];
        loadedFxRates = Array.isArray(bootRes.fx_rates) ? bootRes.fx_rates : [];
        loadedCalendars = Array.isArray(bootRes.calendars) ? bootRes.calendars : [];
      } else {
        const [pRes, pbRes, fxRes, calRes] = await Promise.all([
          fetch('/api/crm/products').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('/api/crm/price-books').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('/api/crm/fx-rates').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('/api/crm/calendars').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (Array.isArray(pRes?.products)) loadedProducts = pRes.products;
        if (Array.isArray(pbRes?.price_books)) loadedPriceBooks = pbRes.price_books;
        if (Array.isArray(fxRes?.fx_rates)) loadedFxRates = fxRes.fx_rates;
        if (Array.isArray(calRes?.calendars)) loadedCalendars = calRes.calendars;
      }

      if (loadedProducts) setProducts(loadedProducts);
      if (loadedPriceBooks) setPriceBooks(loadedPriceBooks);
      if (loadedFxRates) setFxRates(loadedFxRates);
      if (loadedCalendars) {
        setCalendars(loadedCalendars);
        const first = loadedCalendars[0] as CalendarRow | undefined;
        if (first) {
          setCalEmail((currentEmail) => {
            if (currentEmail) return currentEmail;
            setCalProvider(first.provider);
            setCalTimezone(first.timezone || 'America/New_York');
            if (first.working_hours_json) {
              setCalDays(first.working_hours_json.days ?? [1, 2, 3, 4, 5]);
              setCalStartHour(first.working_hours_json.startHour ?? 9);
              setCalEndHour(first.working_hours_json.endHour ?? 17);
              setCalSlotMinutes(first.working_hours_json.slotMinutes ?? 30);
              setCalBufferMinutes(first.working_hours_json.bufferMinutes ?? 15);
            }
            setCalMeetingLink(first.meeting_link_template ?? '');
            return first.calendar_email;
          });
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load catalog settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (hasInitial) return;
    void loadAll();
  }, [hasInitial, loadAll]);

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sku.trim() || !prodName.trim()) return;
    setSavingProduct(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const tiers: VolumeTier[] = [];
      const minQtyNum = Math.round(Number(tierMinQty));
      const discPctNum = Number(tierDiscountPct);
      if (minQtyNum >= 1 && discPctNum > 0) {
        tiers.push({
          min_qty: minQtyNum,
          discount_bps: Math.min(10000, Math.round(discPctNum * 100)),
        });
      }
      const res = await fetch('/api/crm/products', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sku: sku.trim(),
          name: prodName.trim(),
          billing_interval: billingInterval,
          default_unit_price_cents: Math.max(0, Math.round((Number(unitDollars) || 0) * 100)),
          currency: prodCurrency,
          volume_tiers: tiers,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; product?: ProductRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.product) {
        setErrorMsg(json.error?.message ?? `Could not save product (${res.status}).`);
        return;
      }
      setProducts((prev) => [json.product!, ...prev.filter((p) => p.sku !== json.product!.sku)]);
      setSku('');
      setProdName('');
      setTierMinQty('');
      setTierDiscountPct('');
      setFeedback(`Saved product ${json.product.sku}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error saving product.');
    } finally {
      setSavingProduct(false);
    }
  };

  const handleCreatePriceBook = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedSlug = normalizeSlug(pbSlug || pbName);
    if (!pbName.trim() || resolvedSlug.length < 2) {
      setErrorMsg('Provide a price book name and valid lowercase slug.');
      return;
    }
    setSavingBook(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch('/api/crm/price-books', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: resolvedSlug,
          name: pbName.trim(),
          currency: pbCurrency,
          default_discount_bps: Math.min(10000, Math.max(0, Math.round((Number(pbDiscountPct) || 0) * 100))),
          entries: [],
          is_default: pbDefault,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; price_book?: PriceBookRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.price_book) {
        setErrorMsg(json.error?.message ?? `Could not save price book (${res.status}).`);
        return;
      }
      setPriceBooks((prev) => [json.price_book!, ...prev.filter((b) => b.slug !== json.price_book!.slug)]);
      setPbName('');
      setPbSlug('');
      setPbDiscountPct('0');
      setPbDefault(false);
      setFeedback(`Saved price book ${json.price_book.slug}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error saving price book.');
    } finally {
      setSavingBook(false);
    }
  };

  const handleUpsertFx = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedRate = Number(fxDecimal);
    if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
      setErrorMsg('FX rate must be a positive decimal.');
      return;
    }
    if (fxFrom === fxTo) {
      setErrorMsg('Source and target currencies must differ.');
      return;
    }
    setSavingFx(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const rateMicros = Math.max(1, Math.round(parsedRate * 1_000_000));
      const res = await fetch('/api/crm/fx-rates', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          from_currency: fxFrom,
          to_currency: fxTo,
          rate_micros: rateMicros,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; fx_rate?: FxRateRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.fx_rate) {
        setErrorMsg(json.error?.message ?? `Could not save FX rate (${res.status}).`);
        return;
      }
      setFxRates((prev) => [
        json.fx_rate!,
        ...prev.filter((r) => !(r.from_currency === json.fx_rate!.from_currency && r.to_currency === json.fx_rate!.to_currency)),
      ]);
      setFeedback(`Updated ${fxFrom} to ${fxTo} at ${parsedRate.toFixed(4)} (${rateMicros} micros).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error updating FX rate.');
    } finally {
      setSavingFx(false);
    }
  };

  const toggleDay = (day: number) => {
    setCalDays((prev) => {
      if (prev.includes(day)) {
        return prev.length <= 1 ? prev : prev.filter((d) => d !== day);
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  };

  const handleSaveCalendar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!calEmail.trim() || calEndHour <= calStartHour) {
      setErrorMsg('Enter a valid calendar email and ensure end hour is after start hour.');
      return;
    }
    setSavingCal(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch('/api/crm/calendars', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: calProvider,
          calendar_email: calEmail.trim(),
          timezone: calTimezone,
          working_hours: {
            days: calDays,
            startHour: calStartHour,
            endHour: calEndHour,
            slotMinutes: calSlotMinutes,
            bufferMinutes: calBufferMinutes,
          },
          ...(calMeetingLink.trim() ? { meeting_link_template: calMeetingLink.trim() } : {}),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; calendar?: CalendarRow; error?: { message?: string } };
      if (!res.ok || !json.ok || !json.calendar) {
        setErrorMsg(json.error?.message ?? `Could not save calendar (${res.status}).`);
        return;
      }
      setCalendars((prev) => [
        json.calendar!,
        ...prev.filter((c) => c.calendar_email !== json.calendar!.calendar_email),
      ]);
      setFeedback(`Saved availability for ${json.calendar.calendar_email}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error saving calendar.');
    } finally {
      setSavingCal(false);
    }
  };

  return (
    <div className="crm-page crm-page-wide">
      <div className="crm-settings-shell">
        <aside className="crm-settings-nav" aria-label="Catalog and settings sections">
          <div className="crm-settings-group">
            <div className="crm-settings-group-label">Workspace &amp; AI</div>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'knowledge'}
              data-active={tab === 'knowledge'}
              className="crm-settings-nav-item"
              onClick={() => setTab('knowledge')}
            >
              <span className="crm-settings-nav-item-left"><Brain size={14} /> Knowledge &amp; Skills</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'capture_rules'}
              data-active={tab === 'capture_rules'}
              className="crm-settings-nav-item"
              onClick={() => setTab('capture_rules')}
            >
              <span className="crm-settings-nav-item-left"><ShieldCheck size={14} /> Capture &amp; Rules</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'forms'}
              data-active={tab === 'forms'}
              className="crm-settings-nav-item"
              onClick={() => setTab('forms')}
            >
              <span className="crm-settings-nav-item-left"><Globe size={14} /> Web Forms &amp; Embeds</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'playbooks'}
              data-active={tab === 'playbooks'}
              className="crm-settings-nav-item"
              onClick={() => setTab('playbooks')}
            >
              <span className="crm-settings-nav-item-left"><Zap size={14} /> Playbooks</span>
            </button>
          </div>

          <div className="crm-settings-group">
            <div className="crm-settings-group-label">CRM Structure</div>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'pipelines'}
              data-active={tab === 'pipelines'}
              className="crm-settings-nav-item"
              onClick={() => setTab('pipelines')}
            >
              <span className="crm-settings-nav-item-left"><GitBranch size={14} /> Pipelines</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'studio'}
              data-active={tab === 'studio'}
              className="crm-settings-nav-item"
              onClick={() => setTab('studio')}
            >
              <span className="crm-settings-nav-item-left"><Blocks size={14} /> Data Model</span>
            </button>
          </div>

          <div className="crm-settings-group">
            <div className="crm-settings-group-label">Commercial Catalog</div>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'products'}
              data-active={tab === 'products'}
              className="crm-settings-nav-item"
              onClick={() => setTab('products')}
            >
              <span className="crm-settings-nav-item-left"><Package size={14} /> Products</span>
              <span className="crm-settings-nav-count">{products.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'price_books'}
              data-active={tab === 'price_books'}
              className="crm-settings-nav-item"
              onClick={() => setTab('price_books')}
            >
              <span className="crm-settings-nav-item-left"><BookOpen size={14} /> Price Books</span>
              <span className="crm-settings-nav-count">{priceBooks.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'fx_rates'}
              data-active={tab === 'fx_rates'}
              className="crm-settings-nav-item"
              onClick={() => setTab('fx_rates')}
            >
              <span className="crm-settings-nav-item-left"><Coins size={14} /> FX Rates</span>
              <span className="crm-settings-nav-count">{fxRates.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'calendars'}
              data-active={tab === 'calendars'}
              className="crm-settings-nav-item"
              onClick={() => setTab('calendars')}
            >
              <span className="crm-settings-nav-item-left"><CalendarClock size={14} /> Calendar</span>
              <span className="crm-settings-nav-count">{calendars.length}</span>
            </button>
          </div>

          <div className="crm-settings-group">
            <div className="crm-settings-group-label">Access &amp; Governance</div>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'rbac'}
              data-active={tab === 'rbac'}
              className="crm-settings-nav-item"
              onClick={() => setTab('rbac')}
            >
              <span className="crm-settings-nav-item-left"><Lock size={14} /> Roles &amp; RBAC</span>
            </button>
            <Link href="/governance" className="crm-settings-nav-item">
              <span className="crm-settings-nav-item-left"><ArrowRight size={14} /> Agents &amp; Mailboxes</span>
            </Link>
          </div>
        </aside>

        <div className="crm-settings-body">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div className="crm-dim" style={{ fontSize: '0.8125rem' }}>
              Workspace configuration synced to Postgres 18 FORCE RLS
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
              <Link href="/governance" className="crm-btn crm-btn-sm">
                Mailboxes &amp; OAuth <ArrowRight size={12} />
              </Link>
              <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadAll()} disabled={loading}>
                <RefreshCw size={12} /> {loading ? 'Loading...' : 'Refresh'}
              </button>
            </div>
          </div>

      {feedback && (
        <div
          className="crm-card"
          style={{
            padding: '0.625rem 0.875rem',
            borderColor: 'color-mix(in oklch, var(--ds-success) 35%, var(--ds-line))',
            backgroundColor: 'color-mix(in oklch, var(--ds-success) 6%, var(--ds-card))',
            fontSize: '0.8125rem',
          }}
        >
          {feedback}
        </div>
      )}
      {errorMsg && (
        <div className="crm-gate-callout" style={{ padding: '0.625rem 0.875rem', fontSize: '0.8125rem' }}>
          {errorMsg}
        </div>
      )}

      {tab === 'products' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <form className="crm-card" onSubmit={handleCreateProduct} style={{ display: 'grid', gap: '0.875rem' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Add Catalog SKU</h2>
            <div className="crm-form-panel">
              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="cat-sku" className="crm-form-label">SKU</label>
                  <input
                    id="cat-sku"
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. SKU-ROAST-96"
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-prod-name" className="crm-form-label">Product name</label>
                  <input
                    id="cat-prod-name"
                    className="crm-input"
                    required
                    placeholder="e.g. Wholesale Espresso Blend"
                    value={prodName}
                    onChange={(e) => setProdName(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-billing" className="crm-form-label">Billing interval</label>
                  <CrmSelect
                    id="cat-billing"
                    ariaLabel="Billing interval"
                    value={billingInterval}
                    options={BILLING_INTERVAL_OPTIONS}
                    onChange={(val) => setBillingInterval(val as 'one_time' | 'monthly' | 'annual')}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-price" className="crm-form-label">Unit price</label>
                  <input
                    id="cat-price"
                    aria-label="Unit price"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    step="0.01"
                    required
                    placeholder="0.00"
                    value={unitDollars}
                    onChange={(e) => setUnitDollars(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-currency" className="crm-form-label">Currency</label>
                  <CrmSelect
                    id="cat-currency"
                    ariaLabel="Product currency"
                    mono
                    value={prodCurrency}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={setProdCurrency}
                  />
                </div>
              </div>
              <div className="crm-form-footer">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                  <span className="crm-form-label">Optional volume tier</span>
                  <input
                    aria-label="Volume tier minimum quantity"
                    className="crm-input crm-num"
                    style={{ width: '7.5rem', minHeight: '2rem' }}
                    type="number"
                    min="1"
                    placeholder="Min qty (10)"
                    value={tierMinQty}
                    onChange={(e) => setTierMinQty(e.target.value)}
                  />
                  <input
                    aria-label="Volume tier discount percent"
                    className="crm-input crm-num"
                    style={{ width: '7.5rem', minHeight: '2rem' }}
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    placeholder="Disc % (5)"
                    value={tierDiscountPct}
                    onChange={(e) => setTierDiscountPct(e.target.value)}
                  />
                </div>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={savingProduct}>
                  <Plus size={14} /> {savingProduct ? 'Saving...' : 'Save SKU'}
                </button>
              </div>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th>Billing</th>
                  <th style={{ textAlign: 'right' }}>List Price</th>
                  <th>Volume Tiers</th>
                </tr>
              </thead>
              <tbody>
                {products.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No catalog SKUs yet. Add your first SKU above to enable live CPQ quote pricing.
                    </td>
                  </tr>
                ) : (
                  products.map((p) => (
                    <tr key={p.id || p.sku}>
                      <td className="crm-mono" style={{ fontWeight: 600 }}>{p.sku}</td>
                      <td>{p.name}</td>
                      <td>
                        <span className="crm-pill">{p.billing_interval.replace('_', ' ')}</span>
                      </td>
                      <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {formatCurrencyCents(p.default_unit_price_cents, p.currency)}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                          {(p.volume_tiers_json ?? []).length === 0 ? (
                            <span className="crm-dim">None</span>
                          ) : (
                            (p.volume_tiers_json ?? []).map((t, i) => (
                              <span key={i} className="crm-pill crm-mono">
                                {t.min_qty}+ units (-{(t.discount_bps / 100).toFixed(1)}%)
                              </span>
                            ))
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'price_books' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <form className="crm-card" onSubmit={handleCreatePriceBook} style={{ display: 'grid', gap: '0.875rem' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Create Price Book</h2>
            <div className="crm-form-panel">
              <div className="crm-form-grid">
                <div className="crm-form-field">
                  <label htmlFor="pb-name" className="crm-form-label">Price book name</label>
                  <input
                    id="pb-name"
                    className="crm-input"
                    required
                    placeholder="e.g. EMEA Enterprise"
                    value={pbName}
                    onChange={(e) => {
                      setPbName(e.target.value);
                      if (!pbSlug) setPbSlug(normalizeSlug(e.target.value));
                    }}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="pb-slug" className="crm-form-label">Slug</label>
                  <input
                    id="pb-slug"
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. emea_enterprise"
                    value={pbSlug}
                    onChange={(e) => setPbSlug(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="pb-currency" className="crm-form-label">Currency</label>
                  <CrmSelect
                    id="pb-currency"
                    ariaLabel="Price book currency"
                    mono
                    value={pbCurrency}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={setPbCurrency}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="pb-discount" className="crm-form-label">Default discount %</label>
                  <input
                    id="pb-discount"
                    aria-label="Default discount percent"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    placeholder="0"
                    value={pbDiscountPct}
                    onChange={(e) => setPbDiscountPct(e.target.value)}
                  />
                </div>
              </div>
              <div className="crm-form-footer">
                <label className="crm-checkbox-label">
                  <input
                    type="checkbox"
                    checked={pbDefault}
                    onChange={(e) => setPbDefault(e.target.checked)}
                  />
                  Default workspace price book
                </label>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={savingBook}>
                  <Plus size={14} /> {savingBook ? 'Saving...' : 'Save Price Book'}
                </button>
              </div>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Slug</th>
                  <th>Name</th>
                  <th>Currency</th>
                  <th style={{ textAlign: 'right' }}>Default Discount</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {priceBooks.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No regional or tiered price books configured yet.
                    </td>
                  </tr>
                ) : (
                  priceBooks.map((pb) => (
                    <tr key={pb.id || pb.slug}>
                      <td className="crm-mono" style={{ fontWeight: 600 }}>{pb.slug}</td>
                      <td>{pb.name}</td>
                      <td className="crm-mono">{pb.currency}</td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>
                        {(pb.default_discount_bps / 100).toFixed(2)}%
                      </td>
                      <td>
                        <span className={`crm-pill ${pb.is_default ? 'crm-pill-ok' : ''}`}>
                          {pb.is_default ? 'Default' : 'Active'}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'fx_rates' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <form className="crm-card" onSubmit={handleUpsertFx} style={{ display: 'grid', gap: '0.875rem' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Upsert FX Conversion Pair</h2>
              <p className="crm-dim" style={{ margin: '0.1875rem 0 0' }}>
                Stored as exact integer rate_micros (1,000,000 equals 1.0000) for zero floating-point drift during quote pricing.
              </p>
            </div>
            <div className="crm-form-panel">
              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="fx-from" className="crm-form-label">From currency</label>
                  <CrmSelect
                    id="fx-from"
                    ariaLabel="From currency"
                    mono
                    value={fxFrom}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={setFxFrom}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="fx-to" className="crm-form-label">To currency</label>
                  <CrmSelect
                    id="fx-to"
                    ariaLabel="To currency"
                    mono
                    value={fxTo}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={setFxTo}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="fx-rate" className="crm-form-label">Exchange rate</label>
                  <input
                    id="fx-rate"
                    aria-label="Decimal exchange rate"
                    className="crm-input crm-num"
                    type="number"
                    min="0.0001"
                    step="0.0001"
                    required
                    placeholder="e.g. 0.9200"
                    value={fxDecimal}
                    onChange={(e) => setFxDecimal(e.target.value)}
                  />
                </div>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={savingFx}>
                  <Plus size={14} /> {savingFx ? 'Saving...' : 'Save FX Rate'}
                </button>
              </div>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Pair</th>
                  <th style={{ textAlign: 'right' }}>Rate</th>
                  <th style={{ textAlign: 'right' }}>Rate Micros</th>
                  <th>Effective Date</th>
                </tr>
              </thead>
              <tbody>
                {fxRates.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No FX rates stored yet. Add USD to EUR or GBP pairs to price multi-currency quotes.
                    </td>
                  </tr>
                ) : (
                  fxRates.map((fx) => (
                    <tr key={fx.id || `${fx.from_currency}-${fx.to_currency}`}>
                      <td className="crm-mono" style={{ fontWeight: 600 }}>
                        {fx.from_currency} → {fx.to_currency}
                      </td>
                      <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {(fx.rate_micros / 1_000_000).toFixed(4)}
                      </td>
                      <td className="crm-mono crm-num" style={{ textAlign: 'right' }}>
                        {fx.rate_micros.toLocaleString()}
                      </td>
                      <td className="crm-mono crm-muted">{fx.as_of_date ?? 'Today'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'calendars' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <form className="crm-card" onSubmit={handleSaveCalendar} style={{ display: 'grid', gap: '0.875rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div>
                <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Rep Booking Calendar &amp; Working Hours</h2>
                <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
                  Controls buyer booking slots on portals.crm.archwayai.com and free-busy checks for connected OAuth calendars.
                </p>
              </div>
              <Link href="/governance" className="crm-btn crm-btn-ghost crm-btn-sm">
                Connect Google / M365 OAuth <ArrowRight size={13} />
              </Link>
            </div>

            <div className="crm-form-panel">
              <div className="crm-form-grid">
                <div className="crm-form-field">
                  <label htmlFor="cal-provider" className="crm-form-label">Calendar provider</label>
                  <CrmSelect
                    id="cal-provider"
                    ariaLabel="Calendar provider"
                    value={calProvider}
                    options={CALENDAR_PROVIDER_OPTIONS}
                    onChange={(val) => setCalProvider(val as CalendarRow['provider'])}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-email" className="crm-form-label">Calendar email</label>
                  <input
                    id="cal-email"
                    aria-label="Calendar email"
                    className="crm-input"
                    type="email"
                    required
                    placeholder="rep@company.com"
                    value={calEmail}
                    onChange={(e) => setCalEmail(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-tz" className="crm-form-label">Timezone</label>
                  <CrmSelect
                    id="cal-tz"
                    ariaLabel="Timezone"
                    value={calTimezone}
                    options={TIMEZONES.map((tz) => ({ value: tz, label: tz }))}
                    onChange={setCalTimezone}
                  />
                </div>
              </div>

              <div className="crm-form-field">
                <span className="crm-form-label">Working days</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                  {WEEKDAYS.map((d) => {
                    const active = calDays.includes(d.day);
                    return (
                      <button
                        key={d.day}
                        type="button"
                        className="crm-chip-toggle"
                        data-active={active ? 'true' : undefined}
                        aria-pressed={active}
                        onClick={() => toggleDay(d.day)}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="cal-start" className="crm-form-label">Start hour (0-23)</label>
                  <input
                    id="cal-start"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    max="23"
                    value={calStartHour}
                    onChange={(e) => setCalStartHour(Math.max(0, Math.min(23, Number(e.target.value) || 0)))}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-end" className="crm-form-label">End hour (1-24)</label>
                  <input
                    id="cal-end"
                    className="crm-input crm-num"
                    type="number"
                    min="1"
                    max="24"
                    value={calEndHour}
                    onChange={(e) => setCalEndHour(Math.max(1, Math.min(24, Number(e.target.value) || 17)))}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-slot" className="crm-form-label">Slot (mins)</label>
                  <input
                    id="cal-slot"
                    className="crm-input crm-num"
                    type="number"
                    min="15"
                    max="120"
                    step="15"
                    value={calSlotMinutes}
                    onChange={(e) => setCalSlotMinutes(Math.max(15, Math.min(120, Number(e.target.value) || 30)))}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-buffer" className="crm-form-label">Buffer (mins)</label>
                  <input
                    id="cal-buffer"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    max="60"
                    step="5"
                    value={calBufferMinutes}
                    onChange={(e) => setCalBufferMinutes(Math.max(0, Math.min(60, Number(e.target.value) || 0)))}
                  />
                </div>
              </div>

              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="cal-link" className="crm-form-label">Meeting link template</label>
                  <input
                    id="cal-link"
                    aria-label="Meeting link template"
                    className="crm-input"
                    placeholder="e.g. https://meet.google.com/archway-intro"
                    value={calMeetingLink}
                    onChange={(e) => setCalMeetingLink(e.target.value)}
                  />
                </div>
                <button type="submit" className="crm-btn crm-btn-primary" disabled={savingCal}>
                  <Plus size={14} /> {savingCal ? 'Saving...' : 'Save Availability'}
                </button>
              </div>
            </div>
          </form>

          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Calendar</th>
                  <th>Provider</th>
                  <th>Timezone</th>
                  <th>Hours</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {calendars.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                      No rep calendars configured yet.
                    </td>
                  </tr>
                ) : (
                  calendars.map((c) => {
                    const wh = c.working_hours_json;
                    const dayNames = (wh?.days ?? [1, 2, 3, 4, 5])
                      .map((d) => WEEKDAYS.find((w) => w.day === d)?.label ?? '')
                      .filter(Boolean)
                      .join(', ');
                    return (
                      <tr key={c.id || c.calendar_email}>
                        <td style={{ fontWeight: 600 }}>{c.calendar_email}</td>
                        <td>
                          <span className="crm-pill crm-mono">{c.provider}</span>
                        </td>
                        <td className="crm-mono">{c.timezone}</td>
                        <td className="crm-muted" style={{ fontSize: '0.75rem' }}>
                          {dayNames} · {wh?.startHour ?? 9}:00-{wh?.endHour ?? 17}:00 ({wh?.slotMinutes ?? 30}m)
                        </td>
                        <td>
                          <span className={`crm-pill ${c.status === 'active' || !c.status ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                            {c.status ?? 'active'}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {tab === 'pipelines' && <PipelineBuilderDrawer mode="embedded" />}
      {tab === 'studio' && <WorkspaceStudioPanel mode="studio" />}
      {tab === 'knowledge' && <KnowledgeSkillsPanel />}
      {tab === 'capture_rules' && <CaptureRulesStudioPanel />}
      {tab === 'forms' && <WebFormsStudioPanel />}
      {tab === 'playbooks' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <TeamAlertsStudioPanel />
          <RolesAndRulesPanel mode="rules" />
          <WorkspaceStudioPanel mode="playbooks" />
        </div>
      )}
      {tab === 'rbac' && <RolesAndRulesPanel mode="rbac" />}
        </div>
      </div>
    </div>
  );
}
