'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, ChevronLeft, ChevronRight, GripVertical, Plus, RotateCcw, Send, Trash2 } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import {
  applyWidgetOrder,
  hasServerWidgetOrder,
  readWidgetOrder,
  reorderKeys,
  writeWidgetOrder,
} from '@/lib/power-user';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { InteractiveSvgChart, type InteractiveChartType } from './InteractiveSvgCharts';

const DIGEST_SCHEDULE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'off', label: 'No scheduled digest' },
  { value: 'daily', label: 'Daily Slack digest' },
  { value: 'weekly', label: 'Weekly Slack digest' },
];

const WIDGET_TYPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'bar', label: 'Bar Chart (SVG)' },
  { value: 'stacked_bar', label: 'Stacked Bar (Cohort)' },
  { value: 'line', label: 'Line Chart (Time Series)' },
  { value: 'area', label: 'Area Chart (Time Series)' },
  { value: 'funnel', label: 'Conversion Funnel (SVG)' },
  { value: 'pivot', label: 'Cross-Object Pivot Table' },
  { value: 'kpi', label: 'KPI Metric Tile' },
  { value: 'table', label: 'Summary Table' },
];

const TIME_BUCKET_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'No time bucket' },
  { value: 'day', label: 'By Day' },
  { value: 'week', label: 'By Week' },
  { value: 'month', label: 'By Month' },
  { value: 'quarter', label: 'By Quarter' },
];

interface ReportWidget {
  slug: string;
  title: string;
  dashboard_slug?: string;
  widget_type: 'kpi' | 'bar' | 'stacked_bar' | 'line' | 'area' | 'funnel' | 'table' | 'pivot';
  object_slug: string;
  metric: 'count' | 'sum_amount_cents' | 'avg_amount_cents' | 'sum_arr_cents' | 'win_rate';
  group_by: string | null;
  time_bucket?: 'day' | 'week' | 'month' | 'quarter' | null;
  time_field?: 'created_at' | 'close_date' | 'updated_at' | null;
  join_object?: 'company' | null;
  join_field?: 'industry' | 'lifecycle_stage' | 'currency' | 'owner_id' | 'domain_norm' | null;
  filter_json?: Record<string, unknown> | null;
  display_order?: number;
}

interface ReportDashboard {
  slug: string;
  name: string;
  description?: string | null;
  digest_schedule?: 'off' | 'daily' | 'weekly';
  digest_channel?: 'slack' | 'email' | 'webhook';
  digest_target?: string | null;
  last_digest_at?: string | null;
}

interface AnalyticsRow {
  group_key: string | null;
  series_key?: string | null;
  value: number;
  record_count: number;
  currencies: string[];
}

function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!s) return '';
  return /^[a-z]/.test(s) ? s.slice(0, 62) : `w_${s}`.slice(0, 62);
}

const GROUP_OPTIONS: Record<string, string[]> = {
  deal: ['stage_slug', 'status', 'pipeline_slug', 'owner_id', 'currency'],
  company: ['industry', 'lifecycle_stage', 'owner_id', 'currency'],
  person: ['title', 'owner_id'],
};

const JOIN_COMPANY_FIELDS = ['industry', 'lifecycle_stage', 'currency', 'owner_id'] as const;

export function CustomWidgetsSection({
  initialWidgets,
  initialResults,
  initialObjects,
  deferLoad = false,
}: {
  initialWidgets?: ReportWidget[] | null;
  initialResults?: Record<string, AnalyticsRow[]> | null;
  initialObjects?: Array<{ slug: string; plural_name: string }> | null;
  deferLoad?: boolean;
} = {}) {
  const initialKey = Array.isArray(initialWidgets)
    ? stableInitialJsonKey('reports/widgets', {
        widgets: initialWidgets,
        results: initialResults ?? null,
        objects: initialObjects ?? null,
      })
    : null;
  const [widgets, setWidgets] = useState<ReportWidget[]>(() => (Array.isArray(initialWidgets) ? initialWidgets : []));
  const [results, setResults] = useState<Record<string, AnalyticsRow[]>>(() => initialResults ?? {});
  const [objects, setObjects] = useState<Array<{ slug: string; plural_name: string }>>(() =>
    Array.isArray(initialObjects) && initialObjects.length > 0
      ? initialObjects
      : [
          { slug: 'deal', plural_name: 'Deals' },
          { slug: 'company', plural_name: 'Companies' },
          { slug: 'person', plural_name: 'People' },
        ],
  );
  const initialRef = useRef({ widgets: initialWidgets, results: initialResults, objects: initialObjects });
  initialRef.current = { widgets: initialWidgets, results: initialResults, objects: initialObjects };
  const appliedInitialKey = useRef<string | null>(initialKey);
  const [dashboards, setDashboards] = useState<ReportDashboard[]>([
    { slug: 'overview', name: 'Overview', digest_schedule: 'off', digest_channel: 'slack' },
  ]);
  const [activeDashboard, setActiveDashboard] = useState('overview');
  const [showDashForm, setShowDashForm] = useState(false);
  const [newDashName, setNewDashName] = useState('');
  const [newDashSchedule, setNewDashSchedule] = useState<'off' | 'daily' | 'weekly'>('weekly');
  const [showBuilder, setShowBuilder] = useState(false);
  const [title, setTitle] = useState('');
  const [widgetType, setWidgetType] = useState<ReportWidget['widget_type']>('bar');
  const [objectSlug, setObjectSlug] = useState('deal');
  const [metric, setMetric] = useState<ReportWidget['metric']>('sum_amount_cents');
  const [groupBy, setGroupBy] = useState('stage_slug');
  const [timeBucket, setTimeBucket] = useState<'' | 'day' | 'week' | 'month' | 'quarter'>('');
  const [joinField, setJoinField] = useState<'' | 'industry' | 'lifecycle_stage' | 'currency' | 'owner_id'>('');
  const [saving, setSaving] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [widgetOrder, setWidgetOrder] = useState<string[]>([]);
  const [draggingSlug, setDraggingSlug] = useState<string | null>(null);
  const [dropSlug, setDropSlug] = useState<string | null>(null);

  const loadWidgets = useCallback(async () => {
    const [wRes, mRes, dRes] = await Promise.all([
      fetch('/api/crm/reports/widgets').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/metadata').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/reports/dashboards').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (Array.isArray(mRes?.objects) && mRes.objects.length > 0) {
      setObjects(
        mRes.objects.map((o: Record<string, unknown>) => ({
          slug: String(o.slug),
          plural_name: String(o.plural_name ?? o.slug),
        })),
      );
    }
    if (Array.isArray(dRes?.dashboards) && dRes.dashboards.length > 0) {
      const hasOverview = dRes.dashboards.some((d: ReportDashboard) => d.slug === 'overview');
      setDashboards(
        hasOverview
          ? dRes.dashboards
          : [{ slug: 'overview', name: 'Overview', digest_schedule: 'off', digest_channel: 'slack' }, ...dRes.dashboards],
      );
    }
    const list: ReportWidget[] = Array.isArray(wRes?.widgets) ? wRes.widgets : [];
    setWidgets(list);

    const queried: Record<string, AnalyticsRow[]> = {};
    await Promise.all(
      list.map(async (w) => {
        const res = await fetch('/api/crm/analytics/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            object_slug: w.object_slug,
            metric: w.metric,
            group_by: w.group_by,
            time_bucket: w.time_bucket ?? null,
            time_field: w.time_field ?? null,
            join_object: w.join_object ?? null,
            join_field: w.join_field ?? null,
            filter_json: w.filter_json ?? null,
            limit: 24,
          }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        queried[w.slug] = Array.isArray(res?.result?.rows) ? res.result.rows : [];
      }),
    );
    setResults(queried);
  }, []);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && Array.isArray(initialRef.current.widgets)) {
        appliedInitialKey.current = initialKey;
        setWidgets(initialRef.current.widgets);
        if (initialRef.current.results) setResults(initialRef.current.results);
        if (Array.isArray(initialRef.current.objects) && initialRef.current.objects.length > 0) {
          setObjects(initialRef.current.objects);
        }
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad) return;
    void loadWidgets();
  }, [loadWidgets, initialKey, deferLoad]);

  const handleCreateDashboard = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(newDashName);
    if (!slug) return;
    setSaving(true);
    try {
      const res = await fetch('/api/crm/reports/dashboards', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          name: newDashName.trim(),
          digest_schedule: newDashSchedule,
          digest_channel: 'slack',
        }),
      });
      if (res.ok) {
        setNewDashName('');
        setShowDashForm(false);
        setActiveDashboard(slug);
        setNotice(`Created dashboard tab "${newDashName.trim()}".`);
        await loadWidgets();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSendDigest = async () => {
    setSendingDigest(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/crm/reports/dashboards/${encodeURIComponent(activeDashboard)}/send-digest`, {
        method: 'POST',
      });
      if (res.ok) {
        const json = await res.json();
        setNotice(`Dispatched "${activeDashboard}" digest (${json.widget_count ?? 0} widgets, status: ${json.delivery?.status ?? 'sent'}).`);
      }
    } finally {
      setSendingDigest(false);
    }
  };

  const handleCreateWidget = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(title);
    if (!slug) return;
    setSaving(true);
    setNotice(null);
    try {
      const canJoinCompany = objectSlug === 'deal' || objectSlug === 'person';
      const res = await fetch('/api/crm/reports/widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          title: title.trim(),
          dashboard_slug: activeDashboard,
          widget_type: widgetType,
          object_slug: objectSlug,
          metric,
          group_by: widgetType === 'kpi' ? null : groupBy || null,
          time_bucket: widgetType === 'kpi' ? null : timeBucket || null,
          time_field: timeBucket ? (objectSlug === 'deal' ? 'close_date' : 'created_at') : null,
          join_object: canJoinCompany && joinField ? 'company' : null,
          join_field: canJoinCompany && joinField ? joinField : null,
          filter_json: null,
        }),
      });
      if (res.ok) {
        setTitle('');
        setShowBuilder(false);
        setNotice(`Saved custom widget "${title.trim()}".`);
        await loadWidgets();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (slug: string) => {
    const dashboardSlug = activeDashboard;
    await fetch(`/api/crm/reports/widgets/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    if (widgetOrder.includes(slug)) {
      const pruned = widgetOrder.filter((s) => s !== slug);
      setWidgetOrder(pruned);
      writeWidgetOrder(dashboardSlug, pruned.length > 0 ? pruned : null);
    }
    await loadWidgets();
  };

  const formatMetricVal = (m: ReportWidget['metric'], val: number, currencies: string[]) => {
    if (m === 'count') return val.toLocaleString();
    if (m === 'win_rate') return `${val}%`;
    return formatCurrencyCents(val, currencies[0] || 'USD');
  };

  const groupChoices = GROUP_OPTIONS[objectSlug] ?? ['owner_id'];
  const visibleWidgets = useMemo(
    () => widgets.filter((w) => (w.dashboard_slug ?? 'overview') === activeDashboard),
    [widgets, activeDashboard],
  );
  const serverOrdered = useMemo(() => hasServerWidgetOrder(visibleWidgets), [visibleWidgets]);
  const orderedWidgets = useMemo(
    () => applyWidgetOrder(visibleWidgets, widgetOrder),
    [visibleWidgets, widgetOrder],
  );

  useEffect(() => {
    const serverTabWidgets = widgets.filter((w) => (w.dashboard_slug ?? 'overview') === activeDashboard);
    const nextOrder = hasServerWidgetOrder(serverTabWidgets)
      ? [...serverTabWidgets]
          .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0) || a.slug.localeCompare(b.slug))
          .map((w) => w.slug)
      : readWidgetOrder(activeDashboard);
    if (hasServerWidgetOrder(serverTabWidgets)) {
      writeWidgetOrder(activeDashboard, nextOrder);
    }
    setWidgetOrder((prev) => (prev.join('|') === nextOrder.join('|') ? prev : nextOrder));
    setDraggingSlug(null);
    setDropSlug(null);
  }, [activeDashboard, widgets]);

  const persistWidgetOrder = useCallback(
    (dashboardSlug: string, nextOrder: string[]) => {
      setWidgetOrder(nextOrder);
      writeWidgetOrder(dashboardSlug, nextOrder.length > 0 ? nextOrder : null);
      setWidgets((prev) =>
        prev.map((w) => {
          if ((w.dashboard_slug ?? 'overview') !== dashboardSlug) return w;
          if (nextOrder.length === 0) return { ...w, display_order: 0 };
          const pos = nextOrder.indexOf(w.slug);
          return { ...w, display_order: pos >= 0 ? pos + 1 : nextOrder.length + 1 };
        }),
      );
      void fetch('/api/crm/reports/widgets/reorder', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dashboard_slug: dashboardSlug, slugs: nextOrder }),
      }).catch(() => null);
    },
    [],
  );

  const handleMoveWidget = useCallback(
    (slug: string, delta: -1 | 1) => {
      const slugs = orderedWidgets.map((x) => x.slug);
      const idx = slugs.indexOf(slug);
      if (idx < 0) return;
      const targetSlug = slugs[idx + delta];
      if (!targetSlug) return;
      const nextOrder = reorderKeys(slugs, slug, targetSlug);
      persistWidgetOrder(activeDashboard, nextOrder);
    },
    [activeDashboard, orderedWidgets, persistWidgetOrder],
  );

  const handleResetOrder = useCallback(() => {
    persistWidgetOrder(activeDashboard, []);
  }, [activeDashboard, persistWidgetOrder]);

  return (
    <div className="crm-card" style={{ gap: '0.875rem' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <BarChart3 size={15} /> Interactive Dashboards &amp; Cross-Object Charts
        </h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
          {(widgetOrder.length > 0 || serverOrdered) && (
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              onClick={handleResetOrder}
            >
              <RotateCcw size={12} /> Reset order
            </button>
          )}
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={sendingDigest}
            onClick={() => void handleSendDigest()}
          >
            <Send size={12} /> {sendingDigest ? 'Sending...' : 'Send Digest'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => setShowDashForm((v) => !v)}
          >
            <Plus size={12} /> New Tab
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-primary crm-btn-sm"
            onClick={() => setShowBuilder((v) => !v)}
          >
            <Plus size={13} /> {showBuilder ? 'Close Builder' : 'Add Chart Widget'}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', borderBottom: '1px solid var(--ds-line)', paddingBottom: '0.5rem' }} role="tablist" aria-label="Report dashboard tabs">
        {dashboards.map((d) => (
          <button
            key={d.slug}
            type="button"
            role="tab"
            aria-selected={activeDashboard === d.slug}
            className={`crm-btn crm-btn-sm ${activeDashboard === d.slug ? 'crm-btn-primary' : 'crm-btn-ghost'}`}
            onClick={() => setActiveDashboard(d.slug)}
          >
            {d.name}
          </button>
        ))}
      </div>

      {notice && (
        <div className="crm-pill crm-pill-ok" style={{ width: 'fit-content' }}>
          {notice}
        </div>
      )}

      {showDashForm && (
        <form onSubmit={handleCreateDashboard} className="crm-form-panel">
          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}>
            <div className="crm-form-field">
              <label htmlFor="new-dash-name" className="crm-form-label">Dashboard name</label>
              <input
                id="new-dash-name"
                className="crm-input"
                required
                placeholder="e.g. Q1 Board Deck"
                value={newDashName}
                onChange={(e) => setNewDashName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="new-dash-schedule" className="crm-form-label">Scheduled digest</label>
              <CrmSelect
                id="new-dash-schedule"
                ariaLabel="Digest schedule"
                value={newDashSchedule}
                options={DIGEST_SCHEDULE_OPTIONS}
                onChange={(val) => setNewDashSchedule(val as 'off' | 'daily' | 'weekly')}
              />
            </div>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={saving}>
              Save Dashboard Tab
            </button>
          </div>
        </form>
      )}

      {showBuilder && (
        <form onSubmit={handleCreateWidget} className="crm-form-panel">
          <div className="crm-form-grid">
            <div className="crm-form-field">
              <label htmlFor="widget-title" className="crm-form-label">Widget title</label>
              <input
                id="widget-title"
                className="crm-input"
                required
                placeholder="e.g. Deals by Company Industry"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="widget-type" className="crm-form-label">Visualization</label>
              <CrmSelect
                id="widget-type"
                ariaLabel="Widget type"
                value={widgetType}
                options={WIDGET_TYPE_OPTIONS}
                onChange={(val) => setWidgetType(val as ReportWidget['widget_type'])}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="widget-object" className="crm-form-label">Object</label>
              <CrmSelect
                id="widget-object"
                ariaLabel="Object"
                value={objectSlug}
                options={objects.map((o) => ({ value: o.slug, label: o.plural_name }))}
                onChange={(nextObj) => {
                  setObjectSlug(nextObj);
                  setGroupBy((GROUP_OPTIONS[nextObj] ?? ['owner_id'])[0] ?? 'owner_id');
                  if (nextObj === 'company') {
                    setMetric('sum_arr_cents');
                    setJoinField('');
                  } else if (nextObj === 'deal') setMetric('sum_amount_cents');
                  else setMetric('count');
                }}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="widget-metric" className="crm-form-label">Metric</label>
              <CrmSelect
                id="widget-metric"
                ariaLabel="Metric"
                value={metric}
                options={[
                  { value: 'count', label: 'Record Count' },
                  { value: 'sum_amount_cents', label: 'Sum Deal Value' },
                  { value: 'avg_amount_cents', label: 'Avg Deal Value' },
                  { value: 'sum_arr_cents', label: 'Sum Company ARR' },
                  ...(objectSlug === 'deal' ? [{ value: 'win_rate', label: 'Win Rate (%)' }] : []),
                ]}
                onChange={(val) => setMetric(val as ReportWidget['metric'])}
              />
            </div>
          </div>

          <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))' }}>
            {widgetType !== 'kpi' && (
              <>
                <div className="crm-form-field">
                  <label htmlFor="widget-time-bucket" className="crm-form-label">Time bucket</label>
                  <CrmSelect
                    id="widget-time-bucket"
                    ariaLabel="Time bucket"
                    value={timeBucket}
                    options={TIME_BUCKET_OPTIONS}
                    onChange={(val) => setTimeBucket(val as typeof timeBucket)}
                  />
                </div>
                <div className="crm-form-field">
                  <label htmlFor="widget-group-by" className="crm-form-label">Group by</label>
                  <CrmSelect
                    id="widget-group-by"
                    ariaLabel="Group by field"
                    value={groupBy}
                    options={groupChoices.map((g) => ({ value: g, label: formatHumanLabel(g) }))}
                    onChange={setGroupBy}
                  />
                </div>
                {(objectSlug === 'deal' || objectSlug === 'person') && (
                  <div className="crm-form-field">
                    <label htmlFor="widget-join-company" className="crm-form-label">Cross-object join</label>
                    <CrmSelect
                      id="widget-join-company"
                      ariaLabel="Cross-object company join"
                      value={joinField}
                      options={[
                        { value: '', label: 'No company join' },
                        ...JOIN_COMPANY_FIELDS.map((jf) => ({
                          value: jf,
                          label: `Company · ${formatHumanLabel(jf)}`,
                        })),
                      ]}
                      onChange={(val) => setJoinField(val as typeof joinField)}
                    />
                  </div>
                )}
              </>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" className="crm-btn crm-btn-primary" disabled={saving}>
                {saving ? 'Saving...' : 'Save Widget'}
              </button>
            </div>
          </div>
        </form>
      )}

      {orderedWidgets.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No custom widgets on this tab yet. Add an interactive SVG time-series chart, stacked cohort bar, funnel, or cross-object pivot powered by bounded crm-kernel analytics.
        </p>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 20rem), 1fr))', gap: '0.75rem' }}>
          {orderedWidgets.map((w, idx) => {
            const rows = results[w.slug] ?? [];
            return (
              <div
                key={w.slug}
                className="crm-widget-card"
                draggable
                data-dragging={draggingSlug === w.slug ? 'true' : undefined}
                data-drop-target={dropSlug === w.slug ? 'true' : undefined}
                onDragStart={(e) => {
                  setDraggingSlug(w.slug);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', w.slug);
                }}
                onDragOver={(e) => {
                  if (!draggingSlug || draggingSlug === w.slug) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropSlug !== w.slug) setDropSlug(w.slug);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropSlug === w.slug) {
                    setDropSlug(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const sourceSlug = draggingSlug || e.dataTransfer.getData('text/plain');
                  setDropSlug(null);
                  setDraggingSlug(null);
                  if (!sourceSlug || sourceSlug === w.slug) return;
                  const nextOrder = reorderKeys(
                    orderedWidgets.map((x) => x.slug),
                    sourceSlug,
                    w.slug,
                  );
                  persistWidgetOrder(activeDashboard, nextOrder);
                }}
                onDragEnd={() => {
                  setDraggingSlug(null);
                  setDropSlug(null);
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.375rem', minWidth: 0 }}>
                    <span
                      className="crm-widget-drag-handle"
                      title="Drag to reorder widget"
                      aria-hidden="true"
                    >
                      <GripVertical size={13} />
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ fontSize: '0.875rem' }}>{w.title}</strong>
                      <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                        {objects.find((o) => o.slug === w.object_slug)?.plural_name ?? formatHumanLabel(w.object_slug)} ·{' '}
                        {w.metric === 'sum_amount_cents'
                          ? 'Deal value'
                          : w.metric === 'avg_amount_cents'
                            ? 'Avg deal value'
                            : w.metric === 'sum_arr_cents'
                              ? 'Company ARR'
                              : w.metric === 'win_rate'
                                ? 'Win rate'
                                : 'Count'}
                        {w.time_bucket ? ` · by ${w.time_bucket}` : ''}
                        {w.join_field
                          ? ` · Company ${formatHumanLabel(w.join_field)}`
                          : w.group_by
                            ? ` · by ${formatHumanLabel(w.group_by.replace(/_slug$/, ''))}`
                            : ''}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.125rem', flexShrink: 0 }}>
                    {orderedWidgets.length > 1 && (
                      <>
                        <button
                          type="button"
                          aria-label={`Move widget ${w.title} left`}
                          title="Move earlier"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: '1.625rem', width: '1.625rem' }}
                          disabled={idx === 0}
                          onClick={() => handleMoveWidget(w.slug, -1)}
                        >
                          <ChevronLeft size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move widget ${w.title} right`}
                          title="Move later"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: '1.625rem', width: '1.625rem' }}
                          disabled={idx === orderedWidgets.length - 1}
                          onClick={() => handleMoveWidget(w.slug, 1)}
                        >
                          <ChevronRight size={12} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      aria-label={`Delete widget ${w.title}`}
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      style={{ padding: '0.25rem', minHeight: '1.625rem', width: '1.625rem' }}
                      onClick={() => void handleDelete(w.slug)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                {rows.length === 0 ? (
                  <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>No matching records</span>
                ) : w.widget_type === 'kpi' ? (
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700 }}>
                    {formatMetricVal(w.metric, rows[0]!.value, rows[0]!.currencies)}
                  </div>
                ) : w.widget_type === 'table' ? (
                  <div className="crm-table-wrap">
                    <table className="crm-table">
                      <thead>
                        <tr>
                          <th>Group</th>
                          <th style={{ textAlign: 'right' }}>Value</th>
                          <th style={{ textAlign: 'right' }}>Records</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.slice(0, 12).map((row, idx) => (
                          <tr key={`${row.group_key ?? 'none'}-${idx}`}>
                            <td>{row.group_key ? formatHumanLabel(row.group_key) : 'Unassigned'}</td>
                            <td className="crm-num" style={{ textAlign: 'right' }}>{formatMetricVal(w.metric, row.value, row.currencies)}</td>
                            <td className="crm-num" style={{ textAlign: 'right' }}>{row.record_count}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <InteractiveSvgChart
                    chartType={w.widget_type as InteractiveChartType}
                    rows={rows}
                    metric={w.metric}
                    title={w.title}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
