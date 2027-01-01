'use client';

import { calendarStatus } from '@/lib/calendar-status';
import { Notice } from './Notice';

import {useSettingsReview} from './SettingsReview';
import { Card, CardHeader, CardTitle, Checkbox } from '@archwayai/ui/ui';




import { SettingsLoading, SettingsName } from './SettingsRows';
import {mayLeaveDraft, useDraftNavigation} from '@/lib/draft-navigation';


import Link from 'next/link';
import dynamic from 'next/dynamic';
import {PageActions} from '@archwayai/ui/frame';
import {Button, DataTable} from '@archwayai/ui/ui';
import {SettingsPanel, SettingsTabs} from './Settings';
import {formatShortDate, formatHumanLabel} from '@/lib/format';
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Blocks, BookOpen, Brain, CalendarClock, Coins, GitBranch, Globe, Lock, Package, Plus, RefreshCw, ShieldCheck, Zap } from 'lucide-react';
import { formatCurrencyCents } from '@/lib/format';
import { getCurrencyMinorUnitExponent, parseCanonicalMoney } from '@archwayai/crm-contracts';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const BILLING_INTERVAL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'one_time', label: 'One time' },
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
const RoleSettings = dynamic(
  () => import('./RoleSettings').then((m) => m.RoleSettings),
  { ssr: false },
);
const WebFormsStudioPanel = dynamic(
  () => import('./WebFormsStudioPanel').then((m) => m.WebFormsStudioPanel),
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

export function priceListTaken(books:Pick<PriceBookRow,'slug'>[],slug:string) {
  return books.some(book=>book.slug?.toLowerCase()===slug.toLowerCase());
}

export function validRate(value:number) {
  return Number.isFinite(value) && value>=0.0001 && Number.isSafeInteger(Math.round(value*1_000_000));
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
  connect_binding_ref?: string | null;
  timezone: string;
  working_hours_json?: WorkingHours;
  meeting_link_template?: string | null;
  status?: string;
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
] as const;

export function catalogUnitMinorUnits(price: string, currency = 'USD'): number | null {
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
  return 'pipelines';
}

export function CatalogSettingsView({
  initialData = null,
  initialTab, view,
}: {
  initialData?: Record<string, unknown> | null;
  view?:string;
  initialTab?: string | null;
}) {
  const hasInitial = Boolean(initialData?.ok && Array.isArray(initialData.products));
  const initialCalendars =
    hasInitial && Array.isArray(initialData!.calendars) ? (initialData!.calendars as CalendarRow[]) : [];
  const firstCal = initialCalendars[0];
  const tab = resolveSettingsTab(initialTab);
  const [adding, setAdding] = useState(false);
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
  const [booksLoaded,setBooksLoaded] = useState(hasInitial && Array.isArray(initialData?.price_books));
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
        loadedPriceBooks = Array.isArray(bootRes.price_books) ? bootRes.price_books : null;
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

      if (!loadedProducts || !loadedPriceBooks || !loadedFxRates || !loadedCalendars) {
        throw new Error('Could not load all catalog settings.');
      }
      if (loadedProducts) setProducts(loadedProducts);
      if (loadedPriceBooks) {setPriceBooks(loadedPriceBooks);setBooksLoaded(true);}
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
    if (hasInitial && (tab !== 'price_books' || booksLoaded)) return;
    void loadAll();
  }, [hasInitial, loadAll, tab, booksLoaded]);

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
      const unitMinorUnits = catalogUnitMinorUnits(unitDollars, prodCurrency);
      if (unitMinorUnits === null) {
        const exp = getCurrencyMinorUnitExponent(prodCurrency);
        setErrorMsg(
          exp === 0
            ? `Enter a whole-number ${prodCurrency} price with no decimal places.`
            : `Enter a valid ${prodCurrency} price with at most ${exp} decimal places.`,
        );
        return;
      }
      const res = await fetch('/api/crm/products', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sku: sku.trim(),
          name: prodName.trim(),
          billing_interval: billingInterval,
          default_unit_price_cents: unitMinorUnits,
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
      setAdding(false);
      setFeedback(`Saved product ${json.product.name}.`);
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
      setErrorMsg('Provide a price list name and valid short name.');
      return;
    }
    if (!booksLoaded) return setErrorMsg('Could not check existing short names. Reload the list first.');
    if (priceListTaken(priceBooks,resolvedSlug)) {
      setErrorMsg('This short name is already in use. Choose a different one.');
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
      setPriceBooks((prev) => [json.price_book!, ...prev.filter((b) => b.slug !== json.price_book!.slug).map(b => json.price_book!.is_default ? {...b, is_default:false} : b)]);
      setPbName('');
      setPbSlug('');
      setPbDiscountPct('0');
      setPbDefault(false);
      setAdding(false);
      setFeedback(`Saved price list ${json.price_book.name}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error saving price book.');
    } finally {
      setSavingBook(false);
    }
  };

  const handleUpsertFx = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedRate = Number(fxDecimal);
    if (!validRate(parsedRate)) {
      setErrorMsg('Enter a rate of at least 0.0001 that fits in whole millionths.');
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
      setAdding(false);
      setFeedback(`Updated ${fxFrom} to ${fxTo} at ${parsedRate}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error updating FX rate.');
    } finally {
      setSavingFx(false);
    }
  };

  const toggleDay = (day: number) => {
    setCalChanged(true);
    setCalDays((prev) => {
      if (prev.includes(day)) {
        return prev.length <= 1 ? prev : prev.filter((d) => d !== day);
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  };

  const [calChanged,setCalChanged] = useState(false);
  const {review, dialog} = useSettingsReview();
  const [editAccount, setEditAccount] = useState(false);
  const connected = calendars.find(c=>c.calendar_email===calEmail && c.provider===calProvider &&
    c.status==='active' && c.provider!=='local' && c.connect_binding_ref);
  const disconnectCalendar = async () => {
    if (!connected?.connect_binding_ref || savingCal || calChanged) return;
    if (!await review('Disconnect account')([
      'Disconnect ' + connected.calendar_email + '?',
      'CRM will pause its mailbox and calendar. Check which booking links rely on this calendar.',
      'Connected account · ' + connected.calendar_email,
      'Provider · ' + formatHumanLabel(connected.provider),
    ].join('\n'))) return;
    setSavingCal(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const response = await fetch('/api/crm/oauth/bindings/revoke', {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({binding_ref:connected.connect_binding_ref}),
      });
      const result = await response.json();
      if (!response.ok || !result?.ok) {
        setErrorMsg(result?.error?.message || 'Could not disconnect this account.');
        return;
      }
      setFeedback('Disconnected the account and paused its mailbox and calendar.');
      await loadAll();
    } catch {
      setErrorMsg('Could not confirm the result. Refresh before trying again.');
    } finally {
      setSavingCal(false);
    }
  };
  useDraftNavigation(calChanged);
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
      setCalChanged(false);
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

  const duplicate = tab === 'price_books' && booksLoaded && pbSlug
    ? priceBooks.find(book => book.slug?.toLowerCase() === normalizeSlug(pbSlug).toLowerCase())
    : undefined;
  const shortNameError = duplicate ? duplicate.name + ' already uses this short name. Choose another short name.'
    : errorMsg?.includes('short name') ? errorMsg : null;
  const money = ['products','price_books','fx_rates'].includes(tab);
  const count = (items: unknown[]) => loading || (errorMsg && !adding) ? '···' : String(items.length);
  const action = tab === 'products' ? 'Add product' : tab === 'price_books' ? 'New price list' : 'Add rate';
  const dirty = tab === 'products' ? Boolean(sku || prodName || tierMinQty || tierDiscountPct || unitDollars !== '250.00' || prodCurrency !== 'USD' || billingInterval !== 'one_time')
    : tab === 'price_books' ? Boolean(pbName || pbSlug || pbCurrency !== 'USD' || pbDefault || pbDiscountPct !== '0')
    : fxFrom !== 'USD' || fxTo !== 'EUR' || fxDecimal !== '0.9200';
  const reset = () => {
    setAdding(false); setErrorMsg(null);
    setSku(''); setProdName(''); setUnitDollars('250.00'); setProdCurrency('USD'); setBillingInterval('one_time');
    setTierMinQty(''); setTierDiscountPct('');
    setPbName(''); setPbSlug(''); setPbCurrency('USD'); setPbDefault(false); setPbDiscountPct('0');
    setFxFrom('USD'); setFxTo('EUR'); setFxDecimal('0.9200');
  };

  return <div className="crm-setting-stack">
    {feedback && <p role="status">{feedback}</p>}
    {!adding && errorMsg && <div role="alert">{errorMsg} <Button variant="secondary" onClick={()=>void loadAll()}>Try again</Button></div>}
    {money && <>
      <PageActions title="Products and prices">
        <Button variant={adding ? 'secondary' : 'ink'} disabled={adding || loading || (tab==='price_books' && !booksLoaded)} onClick={()=>{reset();setAdding(true);setFeedback(null);}}>{action}</Button>
      </PageActions>
      <SettingsTabs value={tab} title="Products and prices" items={[
        ['products','Products ' + count(products)], ['price_books','Price lists ' + count(priceBooks)], ['fx_rates','Exchange rates ' + count(fxRates)],
      ]}/>
      {loading ? <SettingsLoading label="Prices" /> : !errorMsg || adding ? <>
        {tab === 'products' && (products.length ? <DataTable label="Products" rows={products} rowId={p=>p.id} columns={[
          {id:'name',label:'Product',width:'35%',phone:'primary',cell:p=><SettingsName name={p.name} />},
          {id:'code',label:'Code',phone:'secondary',cell:p=>p.sku},
          {id:'billing',label:'Billing', phone:'extra',cell:p=>p.billing_interval === 'one_time' ? 'One time' : formatHumanLabel(p.billing_interval)},
          {id:'tier',label:'Volume price', phone:'extra',cell:p=>p.volume_tiers_json?.map(t=>t.min_qty+' or more, '+t.discount_bps/100+'% off').join(', ') || 'None'},
          {id:'price',label:'List price',phone:'value',align:'right',cell:p=>Number.isFinite(p.default_unit_price_cents) ? formatCurrencyCents(p.default_unit_price_cents,p.currency,true)+' '+p.currency : '—'},
        ]}/> : <p>No products yet</p>)}
        {tab === 'price_books' && (priceBooks.length ? <DataTable label="Price lists" rows={priceBooks} rowId={p=>p.id} columns={[
          {id:'name',label:'Price list',width:'30%',phone:'primary',cell:p=><div><SettingsName name={p.name} />{p.is_default && <small className="crm-help">Used unless another is chosen</small>}</div>},
          {id:'slug',label:'Short name',phone:'secondary',cell:p=><span style={{display:'block',whiteSpace:'normal',overflowWrap:'anywhere'}}>{p.slug ? p.slug.replaceAll('_','-') : '—'}</span>},
          {id:'currency',label:'Currency',phone:'state',cell:p=>p.currency},
          {id:'discount',label:'Off list price',phone:'value',align:'right',cell:p=>p.default_discount_bps/100+'%'},
          {id:'default',label:'State', phone:'extra',cell:p=>p.is_default ? <span className="crm-state">Default</span> : '—'},
        ]}/> : <p>No price lists yet</p>)}
        {tab === 'fx_rates' && (fxRates.length ? <DataTable label="Exchange rates" rows={fxRates} rowId={r=>r.id} columns={[
          {id:'from',label:'From',phone:'primary',cell:r=>r.from_currency},
          {id:'to',label:'To',phone:'extra',cell:r=>r.to_currency},
          {id:'rate',label:'Rate',phone:'value',align:'right',cell:r=>r.rate_micros == null ? 'Unknown' : (r.rate_micros/1000000).toLocaleString("en-US",{minimumFractionDigits:4,maximumFractionDigits:6})},
          {id:'date',label:'Since', phone:'extra',align:'right',cell:r=>r.as_of_date ? formatShortDate(r.as_of_date) : 'Unknown'},
        ]}/> : <p>No exchange rates yet</p>)}
        <p className="crm-dim">{tab === 'fx_rates' ? 'A new rate replaces the rate for that pair as soon as you save.' : tab === 'products' ? 'These prices are used in quotes. Store prices are set in Commerce.' : 'New prices apply to new quotes.'} Saved quotes keep their prices.</p>
      </> : null}
      {adding && <SettingsPanel stackActions={tab==='products'} title={action} submitDisabled={!!duplicate} action={tab === 'fx_rates' ? 'Save rate' : tab === 'products' ? 'Add product' : 'Create price list'} dirty={dirty} close={reset} error={tab === 'price_books' && errorMsg?.includes('short name') ? null : errorMsg}
        busy={savingProduct || savingBook || savingFx}
        submit={tab === 'products' ? handleCreateProduct : tab === 'price_books' ? handleCreatePriceBook : handleUpsertFx}>
        {tab === 'products' ? <>            <div className="crm-setting-stack">
              <div className="crm-setting-stack">
                <div className="crm-form-field">
                  <label htmlFor="cat-prod-name" className="crm-form-label">Name</label>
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
                  <label htmlFor="cat-sku" className="crm-form-label">Product code</label>
                  <input
                    id="cat-sku"
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. SKU-ROAST-96"
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                  />
                </div>
                <div className="crm-pairs">
                <div className="crm-form-field">
                  <label htmlFor="cat-price" className="crm-form-label">Price</label>
                  <div className="crm-price-field">
                    <span aria-hidden="true">{new Intl.NumberFormat('en-US', {style:'currency', currency:prodCurrency}).formatToParts(0).find(part=>part.type==='currency')?.value}</span>
                  <input
                    id="cat-price"
                    aria-label="Unit price"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    step={
                      getCurrencyMinorUnitExponent(prodCurrency) === 0
                        ? '1'
                        : getCurrencyMinorUnitExponent(prodCurrency) === 3
                          ? '0.001'
                          : '0.01'
                    }
                    required
                    placeholder={
                      getCurrencyMinorUnitExponent(prodCurrency) === 0
                        ? '0'
                        : getCurrencyMinorUnitExponent(prodCurrency) === 3
                          ? '0.000'
                          : '0.00'
                    }
                    value={unitDollars}
                    onChange={(e) => setUnitDollars(e.target.value)}
                  /></div>
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-currency" className="crm-form-label">Currency</label>
                  <CrmSelect
                    id="cat-currency"
                    ariaLabel="Product currency"
                    mono
                    value={prodCurrency}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={(next) => {
                      setProdCurrency(next);
                      if (getCurrencyMinorUnitExponent(next) === 0 && unitDollars === '250.00') {
                        setUnitDollars('250');
                      }
                    }}
                  />
                </div>
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cat-billing" className="crm-form-label">Billing</label>
                  <CrmSelect
                    id="cat-billing"
                    ariaLabel="Billing interval"
                    value={billingInterval}
                    options={BILLING_INTERVAL_OPTIONS}
                    onChange={(val) => setBillingInterval(val as 'one_time' | 'monthly' | 'annual')}
                  />
                </div>
              </div>
              <div className="crm-pairs" style={{alignItems:"start"}}>
                <div className="crm-form-field">
                  <label className="crm-form-label" htmlFor="tier-min">Minimum quantity</label>
                  <input
                    id="tier-min" aria-label="Volume tier minimum quantity"
                    className="crm-input crm-num"
                    type="number"
                    min="1"
                    placeholder="1 or more"
                    value={tierMinQty}
                    onChange={(e) => setTierMinQty(e.target.value)}
                  />
                </div>
                <div className="crm-form-field">
                  <label className="crm-form-label" htmlFor="tier-off">Discount</label>
                  <div className="crm-discount-field"><input
                    id="tier-off" aria-label="Volume tier discount percent"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    placeholder="0–100%"
                    value={tierDiscountPct}
                    onChange={(e) => setTierDiscountPct(e.target.value)}
                  /><span aria-hidden="true">%</span></div>
                  <small className="crm-dim">0–100%</small>
                </div>

              </div>
            </div></> : tab === 'price_books' ? <>            <div className="crm-setting-stack">
              <div className="crm-form-grid">
                <div className="crm-form-field">
                  <label htmlFor="pb-name" className="crm-form-label">Name</label>
                  <input
                    id="pb-name"
                    className="crm-input"
                    required
                    placeholder="e.g. EMEA Enterprise"
                    value={pbName}
                    onChange={(e) => {
                      setPbName(e.target.value);
                      if (!pbSlug || pbSlug === normalizeSlug(pbName)) setPbSlug(normalizeSlug(e.target.value));
                    }}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="pb-slug" className="crm-form-label">Short name</label>
                  <input
                    id="pb-slug" style={shortNameError ? {borderColor:"var(--ds-danger)"} : undefined}
                    aria-invalid={!!shortNameError || undefined}
                    aria-describedby={shortNameError ? 'pb-conflict' : undefined}
                    className="crm-input crm-mono"
                    required
                    placeholder="e.g. trade-europe"
                    value={pbSlug.replaceAll('_','-')}
                    onChange={(e) => { setPbSlug(e.target.value); if (errorMsg?.includes('short name')) setErrorMsg(null); }}
                  />
                  {shortNameError && <><small id="pb-conflict" style={{color:"var(--ds-danger)"}} role="alert">{shortNameError}</small></>}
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
                  <label htmlFor="pb-discount" className="crm-form-label">Off list price (%)</label>
                  <input
                    id="pb-discount"
                    aria-describedby="pb-discount-hint"
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    placeholder="0"
                    value={pbDiscountPct}
                    onChange={(e) => setPbDiscountPct(e.target.value)}
                  />
                  <small id="pb-discount-hint">0–100%. A blank discount means 0%.</small>
                </div>
              </div>
              <div className="crm-form-footer">
                <label className="crm-checkbox-label">
                  <Checkbox
                    checked={pbDefault}
                    onCheckedChange={checked => setPbDefault(checked === true)}
                  />
                  Use as default
                </label>
                {shortNameError && <small className="crm-help">Saving a new list leaves the existing list and prices in place.</small>}

              </div></div></> : <>

                      <div className="crm-setting-stack">
              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="fx-from" className="crm-form-label">From</label>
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
                  <label htmlFor="fx-to" className="crm-form-label">To</label>
                  <CrmSelect
                    id="fx-to"
                    ariaLabel="To currency"
                    mono
                    value={fxTo}
                    options={CURRENCIES.map((c) => ({ value: c, label: c }))}
                    onChange={setFxTo}
                  />
                </div>
                <div className="crm-form-field" style={{gridColumn:"1/-1"}}>
                  <label htmlFor="fx-rate" className="crm-form-label">Rate</label>
                  <input
                    id="fx-rate"
                    aria-label="Decimal exchange rate"
                    className="crm-input crm-num"
                    type="number"
                    min="0.0001"
                    step="0.000001"
                    required
                    placeholder="e.g. 0.9200"
                    value={fxDecimal}
                    onChange={(e) => setFxDecimal(e.target.value)}
                  />
                  <small>At least 0.0001, up to 6 decimal places.</small>
                  <Notice warning title="Saving replaces the current rate immediately."/>
                  <small>Existing quotes keep their prices.</small>
                </div>

              </div>
            </div></>}
      </SettingsPanel>}
    </>}
      {tab === 'calendars' && (
        <div style={{ display: 'grid', gap: '1rem' }}>
          {dialog}
          <PageActions title="Calendar">
            {calChanged && <Button variant="secondary" onClick={()=>{setCalChanged(false);setCalEmail('');void loadAll();}}>Discard</Button>}
            <Button type="submit" form="hours" variant="ink" disabled={savingCal || loading}>Save</Button>
          </PageActions>
          <div className="crm-brand-review">
          <form id="hours" className="crm-setting-stack" onSubmit={handleSaveCalendar} onChange={()=>setCalChanged(true)}>
            <Card>
              <CardHeader><CardTitle>Calendar account</CardTitle></CardHeader>
              {connected && !editAccount ? <div className="crm-calendar-row">
                <button type="button" className="crm-role-name" onClick={()=>setEditAccount(true)}>
                  {connected.calendar_email}
                  <small>{formatHumanLabel(connected.provider)}. Bookings require a successful calendar check.</small>
                </button>
                <Button type="button" variant="secondary" disabled={calChanged || savingCal || loading}
                  onClick={()=>void disconnectCalendar()}>Disconnect</Button>
              </div> : <div className="crm-setting-stack" style={{padding:'1rem'}}>
            <Link href="/governance?section=mailboxes">Connect a calendar</Link>
            <p className="crm-help">Saving hours does not connect an account. If no account has ever been connected, booking can use working hours and CRM bookings alone. Failed or uncertain calendar checks block booking.</p>
            <div className="crm-setting-stack">
                <div className="crm-form-field">
                  <label htmlFor="cal-provider" className="crm-form-label">Calendar provider</label>
                  <CrmSelect
                    id="cal-provider"
                    ariaLabel="Calendar provider"
                    value={calProvider}
                    options={CALENDAR_PROVIDER_OPTIONS}
                    onChange={val=>{setCalChanged(true);setCalProvider(val as CalendarRow['provider']);}}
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
                    placeholder="rep@example.com"
                    value={calEmail}
                    onChange={(e) => setCalEmail(e.target.value)}
                  />
                </div>
                </div>              </div>}
            </Card>
            <div className="crm-card crm-setting-stack"><strong className="font-medium">Booking hours</strong>
              <div className="crm-form-field">
                <span className="crm-help" style={{fontWeight:400}}>Working days</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                  {[...WEEKDAYS.slice(1), WEEKDAYS[0]!].map((d) => {
                    const active = calDays.includes(d.day);
                    return (
                      <button
                        key={d.day}
                        type="button"
                        className={active ? "crm-btn crm-btn-primary" : "crm-btn"}
                        style={{fontWeight:400, color:active ? undefined : 'var(--ds-muted)'}}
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
                  <label htmlFor="cal-start" className="crm-form-label">From</label>
                  <CrmSelect id="cal-start" ariaLabel="Start hour" value={String(calStartHour)}
                    options={Array.from({length:24},(_,i)=>({value:String(i+0),label:(i+0)+':00'}))}
                    onChange={value=>{setCalChanged(true);setCalStartHour(Number(value));}}/>
                </div>
                <div className="crm-form-field">
                  <label htmlFor="cal-end" className="crm-form-label">To</label>
                  <CrmSelect id="cal-end" ariaLabel="End hour" value={String(calEndHour)}
                    options={Array.from({length:24},(_,i)=>({value:String(i+1),label:(i+1)+':00'}))}
                    onChange={value=>{setCalChanged(true);setCalEndHour(Number(value));}}/>
                </div>
              <div className="crm-form-field">
                  <label htmlFor="cal-tz" className="crm-form-label">Time zone</label>
                  <CrmSelect
                    id="cal-tz"
                    ariaLabel="Timezone"
                    value={calTimezone}
                    options={TIMEZONES.map((tz) => ({ value: tz, label: tz }))}
                    onChange={v=>{setCalChanged(true);setCalTimezone(v);}}
                  />
                </div>

              </div>
              <div className="crm-pairs">
                <div className="crm-form-field">
                  <label className="crm-form-label" htmlFor="cal-slot">Meeting length</label>
                  <CrmSelect id="cal-slot" ariaLabel="Meeting length" value={String(calSlotMinutes)}
                    options={Array.from({length:8},(_,i)=>({value:String(15*(i+1)),label:15*(i+1)+' minutes'}))}
                    onChange={value=>{setCalChanged(true);setCalSlotMinutes(Number(value));}}/>
                </div>
                <div className="crm-form-field">
                  <label className="crm-form-label" htmlFor="cal-buffer">Gap between meetings</label>
                  <CrmSelect id="cal-buffer" ariaLabel="Gap between meetings" value={String(calBufferMinutes)}
                    options={Array.from({length:13},(_,i)=>({value:String(5*i),label:5*i+' minutes'}))}
                    onChange={value=>{setCalChanged(true);setCalBufferMinutes(Number(value));}}/>
                </div>
              </div>
              <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
                <div className="crm-form-field">
                  <label htmlFor="cal-link" className="crm-form-label">Meeting link</label>
                  <input
                    id="cal-link"
                    aria-label="Meeting link template"
                    className="crm-input"
                    placeholder="e.g. https://meet.google.com/team-intro"
                    value={calMeetingLink}
                    onChange={(e) => setCalMeetingLink(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </form>
          <Card>
            <CardHeader><CardTitle>Team calendars</CardTitle></CardHeader>
            {calendars.length ? calendars.map(c=>{
              const hours=c.working_hours_json;
              return <div className="crm-calendar-row" key={c.id}>
                <span className="crm-brand-avatar" aria-hidden="true">{c.calendar_email.slice(0,2).toUpperCase()}</span>
                <span style={{flex:1}}>{c.calendar_email}
                  <small className="crm-dim" style={{display:'block'}}>
                    {hours ? (hours.days.join() === '1,2,3,4,5' ? 'Mon to Fri' : hours.days.map(day=>WEEKDAYS[day]?.label).join(', ')) + ', ' + hours.startHour + ':00 to ' + hours.endHour + ':00' : 'Working hours only'} · {c.timezone}
                  </small>
                </span>
                <small className="crm-help">
                  {c.provider !== 'local' && (c.provider === 'google_calendar' ? 'Google' : formatHumanLabel(c.provider)) + ' · '}
                  {calendarStatus(c)}
                </small>
              </div>;
            }) : !errorMsg && !loading && <p>No calendars yet</p>}
          </Card>
          </div>
        </div>
      )}
      {tab === 'pipelines' && <PipelineBuilderDrawer mode="embedded" />}
      {tab === 'studio' && <WorkspaceStudioPanel />}
      {tab === 'knowledge' && <KnowledgeSkillsPanel initial={view}/>}
      {tab === 'capture_rules' && <CaptureRulesStudioPanel initial={view==='routing'?'Who gets new leads':view}/>}
      {tab === 'forms' && <WebFormsStudioPanel />}
      {tab === 'playbooks' && <TeamAlertsStudioPanel />}
      {tab === 'rbac' && <RoleSettings initial={view}/>}
  </div>;
}
