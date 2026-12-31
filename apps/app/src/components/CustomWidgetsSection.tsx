'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { slugify } from '@archwayai/crm-contracts';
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
import { SidePanel, Popover, PopoverTrigger, PopoverContent, Button, Chart, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { RecordPanel } from './RecordPanel';
import { InteractiveSvgChart, type InteractiveChartType } from './InteractiveSvgCharts';

const DIGEST_SCHEDULE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'off', label: 'No scheduled digest' },
  { value: 'daily', label: 'Daily Slack digest' },
  { value: 'weekly', label: 'Weekly Slack digest' },
];

const WIDGET_TYPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'bar', label: 'Bar chart' },
  { value: 'stacked_bar', label: 'Stacked Bar (Cohort)' },
  { value: 'line', label: 'Line Chart (Time Series)' },
  { value: 'area', label: 'Area Chart (Time Series)' },
  { value: 'funnel', label: 'Conversion Funnel' },
  { value: 'pivot', label: 'Cross-Object Pivot Table' },
  { value: 'kpi', label: 'KPI Metric Tile' },
  { value: 'table', label: 'Summary Table' },
];

const TIME_BUCKET_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'No time bucket' },
  { value: 'day', label: 'By day' },
  { value: 'week', label: 'By week' },
  { value: 'month', label: 'By month' },
  { value: 'quarter', label: 'By quarter' },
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
  display_order?: number;
  last_digest_at?: string | null;
}

interface AnalyticsRow {
  group_key: string | null;
  series_key?: string | null;
  value: number;
  record_count: number;
  currencies: string[];
}

const GROUP_OPTIONS: Record<string, string[]> = {
  deal: ['stage_slug', 'status', 'pipeline_slug', 'owner_id', 'currency'],
  company: ['industry', 'lifecycle_stage', 'owner_id', 'currency'],
  person: ['title', 'owner_id'],
};

const JOIN_COMPANY_FIELDS = ['industry', 'lifecycle_stage', 'currency', 'owner_id'] as const;

function dashboardPages(pages: ReportDashboard[] | undefined): ReportDashboard[] {
  const known = Array.isArray(pages) ? pages : [];
  return known.some(page => page.slug === 'overview') ? known : [{slug:'overview', name:'Overview'}, ...known];
}

function widgetScope(widget: ReportWidget) {
  const filter = widget.filter_json;
  if (!filter) return 'All time';
  if (filter.op === 'and' && Array.isArray(filter.children) && filter.children.length === 2) {
    const [from, through] = filter.children;
    if (from?.op === 'gte' && through?.op === 'lte' && from.field === through.field &&
        ['created_at', 'close_date'].includes(from.field) &&
        [from.value, through.value].every(value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value))) {
      return (from.field === 'created_at' ? 'Created ' : 'Close date ') +
        from.value.slice(0,10) + ' to ' + through.value.slice(0,10) + (from.field === 'created_at' ? ' UTC' : '');
    }
  }
  return 'Filtered';
}

function figureNote(tile: ReportWidget, row: AnalyticsRow) {
  const scope = widgetScope(tile);
  const count = row.record_count;
  const filter = tile.filter_json;
  if (tile.metric === 'win_rate' && Number.isSafeInteger(count) && count > 0) {
    const wins = row.value * count / 100;
    if (wins >= 0 && wins <= count && Math.abs(wins - Math.round(wins)) < 1e-6) {
      return `${Math.round(wins)} of ${count} closed · ${scope}`;
    }
  }
  if (tile.object_slug === 'company' && tile.metric === 'count' && filter?.op === 'eq' &&
      filter.field === 'lifecycle_stage' && filter.value === 'prospect') return 'Prospects now';

  const currency = tile.metric.endsWith('_cents') && row.currencies?.join(', ');
  if (tile.object_slug === 'deal' && filter?.op === 'and' && Array.isArray(filter.children)) {
    const rules = filter.children;
    const won = rules.find(rule => rule.op === 'eq' && rule.field === 'status' && rule.value === 'won');
    const from = rules.find(rule => rule.op === 'gte' && rule.field === 'close_date');
    const through = rules.find(rule => rule.op === 'lte' && rule.field === 'close_date');
    if (rules.length === 3 && won && from && through) {
      const today = new Date();
      const start = new Date(today);
      start.setUTCFullYear(today.getUTCFullYear() - 1);
      start.setUTCDate(start.getUTCDate() + 1);
      const period = from.value === start.toISOString().slice(0, 10) && through.value === today.toISOString().slice(0, 10)
        ? 'last 12 months'
        : widgetScope({...tile, filter_json:{op:'and', children:[from, through]}});
      return [`Won, ${period}`, currency].filter(Boolean).join(' · ');
    }
  }
  const records = Number.isFinite(count) ? count.toLocaleString() + (count === 1 ? ' record' : ' records') : 'Record count not known';
  return [scope, records, currency].filter(Boolean).join(' · ');
}

export function CustomWidgetsSection({
  initialWidgets,
  initialResults,
  initialObjects,
  deferLoad = false,
  visible = true,
}: {
  initialWidgets?: ReportWidget[] | null;
  initialResults?: Record<string, AnalyticsRow[]> | null;
  initialObjects?: Array<{ slug: string; plural_name: string }> | null;
  deferLoad?: boolean;
  visible?: boolean;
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
    { slug: 'overview', name: 'Overview' },
  ]);
  const [activeDashboard, setActiveDashboard] = useState('overview');
  const [scheduleRecord, setScheduleRecord] = useState<ReportDashboard | null>(null);
  const [schedule, setSchedule] = useState<NonNullable<ReportDashboard['digest_schedule']>>('off');
  const [dashboardName, setDashboardName] = useState('');
  const [manageOpen, setManageOpen] = useState(false);
  const [showDashForm, setShowDashForm] = useState(false);
  const [newDashName, setNewDashName] = useState('');
  const [newDashSchedule, setNewDashSchedule] = useState<'off' | 'daily' | 'weekly'>('weekly');
  const [showBuilder, setShowBuilder] = useState(false);
  const [title, setTitle] = useState('');
  const [widgetType, setWidgetType] = useState<ReportWidget['widget_type']>('bar');
  const [objectSlug, setObjectSlug] = useState('deal');
  const [metric, setMetric] = useState<ReportWidget['metric']>('sum_amount_cents');
  const [groupBy, setGroupBy] = useState('stage_slug');
  const [period, setPeriod] = useState('all');
  const [from, setFrom] = useState('');
  const [through, setThrough] = useState('');
  const invalidPeriod = period === 'custom' && (!from || !through || from > through);
  const [timeBucket, setTimeBucket] = useState<'' | 'day' | 'week' | 'month' | 'quarter'>('');
  const [joinField, setJoinField] = useState<'' | 'industry' | 'lifecycle_stage' | 'currency' | 'owner_id'>('');
  const changed = period !== 'all' || !!title || widgetType !== 'bar' || objectSlug !== 'deal' || metric !== 'sum_amount_cents' ||
    groupBy !== 'stage_slug' || !!timeBucket || !!joinField;
  function closeBuilder() {
    setShowBuilder(false);
    setPeriod('all');
    setFrom('');
    setThrough('');
    setTitle('');
    setWidgetType('bar');
    setObjectSlug('deal');
    setMetric('sum_amount_cents');
    setGroupBy('stage_slug');
    setTimeBucket('');
    setJoinField('');
  }
  const [saving, setSaving] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [readingDigest, setReadingDigest] = useState(false);
  const [digestPreview, setDigestPreview] = useState<{slug: string; headline: string; body: string} | null>(null);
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
    setDashboards(dashboardPages(dRes?.dashboards));
    if (!Array.isArray(wRes?.widgets)) {
      setNotice('Could not load charts. Refresh to try again.');
      return;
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

  // The report bootstrap includes the charts but not their delivery settings.
  useEffect(() => {
    if (!visible || initialKey === null || manageOpen) return;
    const controller = new AbortController();
    fetch('/api/crm/reports/dashboards', {signal:controller.signal, cache:'no-store'})
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
      .then(data => {
        if (!controller.signal.aborted && data?.ok) setDashboards(dashboardPages(data.dashboards));
      });
    return () => controller.abort();
  }, [visible, initialKey, manageOpen]);

  const handleCreateDashboard = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(newDashName, { prefix: 'w', maxLength: 62 });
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

  async function editDashboard() {
    setNotice(null);
    setScheduleRecord(null);
    setManageOpen(true);
    setSaving(true);
    try {
      const response = await fetch('/api/crm/reports/dashboards', {cache:'no-store'});
      const data = await response.json();
      const current: ReportDashboard | undefined = data.dashboards?.find((row: ReportDashboard) => row.slug === activeDashboard);
      if (!response.ok || !data.ok || !current?.digest_schedule || !current.digest_channel ||
        current.display_order == null || current.digest_target === undefined || current.description === undefined) throw Error();
      setDashboards(previous => previous.map(row => row.slug === current.slug ? current : row));
      setScheduleRecord(current);
      setDashboardName(current.name);
      setSchedule(current.digest_schedule);
    } catch {
      setNotice('The saved schedule and destination are unavailable. You can still arrange charts.');
    } finally {
      setSaving(false);
    }
  }

  async function saveSchedule() {
    if (saving || !scheduleRecord || scheduleRecord.slug !== activeDashboard) return;
    const {slug, description, digest_channel, digest_target, display_order} = scheduleRecord;
    const name = dashboardName === scheduleRecord.name ? dashboardName : dashboardName.trim();
    if (!name) return;
    setSaving(true);
    try {
      const response = await fetch('/api/crm/reports/dashboards', {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({slug,name,description,digest_schedule:schedule,digest_channel,digest_target,display_order}),
      });
      const data = await response.json();
      if (!response.ok || !data.ok || data.dashboard?.slug !== slug || data.dashboard.name !== name || data.dashboard.digest_schedule !== schedule) throw Error();
      setDashboards(previous => previous.map(row => row.slug === slug ? data.dashboard : row));
      setScheduleRecord(data.dashboard);
      setNotice('Schedule saved.');
    } catch {
      setNotice('Schedule change unconfirmed. Reopen the dashboard before retrying.');
      setScheduleRecord(null);
    } finally {
      setSaving(false);
    }
  }

  async function previewDigest() {
    setDigestPreview(null);
    setReadingDigest(true);
    setNotice(null);
    try {
      const preview = await readDigestPreview(activeDashboard);
      setDigestPreview({slug:activeDashboard, ...preview});
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not preview this summary. Try again before sending.');
    } finally {
      setReadingDigest(false);
    }
  }

  const handleSendDigest = async ({slug, headline, body}: NonNullable<typeof digestPreview>) => {
    setSendingDigest(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/crm/reports/dashboards/${encodeURIComponent(slug)}/send-digest`, {
        method: 'POST',
        headers: {'content-type':'application/json'},
        body: JSON.stringify({expected_preview:{headline, body}}),
      });
      if (res.ok) {
        const json = await res.json();
        const status = json.ok && json.delivery?.status;
        const refused = status === 'failed' && typeof json.delivery.error_message === 'string' &&
          /^(slack_api:|slack_http_)/.test(json.delivery.error_message);
        setNotice(status === 'sent' ? 'Summary sent to Slack.' : status === 'simulated' ? 'Test completed. Slack received no message.' :
          refused ? 'Slack could not accept this summary.' : 'Delivery unconfirmed.');
      } else if (res.status === 403) setNotice('Your role does not allow report delivery.');
      else if (res.status === 409) setNotice('This summary changed. Preview it again before sending.');
      else setNotice('Delivery unconfirmed.');
    } catch {
      setNotice('Delivery unconfirmed.');
    } finally {
      setSendingDigest(false);
    }
  };

  const handleCreateWidget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (invalidPeriod) return;
    const field = objectSlug === 'deal' ? 'close_date' : 'created_at';
    const slug = slugify(title, { prefix: 'w', maxLength: 62 });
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
          filter_json: period === 'custom' ? {op:'and', children:[
            {op:'gte',field,value:field === 'created_at' ? from + 'T00:00:00.000Z' : from},
            {op:'lte',field,value:field === 'created_at' ? through + 'T23:59:59.999Z' : through},
          ]} : null,
        }),
      });
      if (res.ok) {
        closeBuilder();
        setNotice(`Saved custom widget "${title.trim()}".`);
        await loadWidgets();
      } else setNotice('Chart could not be saved.');
    } catch {
      setNotice('Chart save unconfirmed. Check the page before trying again.');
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
    if (m === 'win_rate') return `${Math.round(val)}%`;
    return currencies?.length === 1 ? formatCurrencyCents(val, currencies[0]) : (val / 100).toLocaleString() + ' (currency mixed or unavailable)';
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

  const dashboardChanged = !!scheduleRecord && (scheduleRecord.digest_schedule !== schedule || scheduleRecord.name !== dashboardName && scheduleRecord.name !== dashboardName.trim());
  const closeDashboard = () => {
    if (!saving && (!dashboardChanged || window.confirm('Discard dashboard and schedule changes?'))) setManageOpen(false);
  };
  const handleResetOrder = useCallback(() => {
    persistWidgetOrder(activeDashboard, []);
  }, [activeDashboard, persistWidgetOrder]);

  const current = dashboards.find(page => page.slug === activeDashboard);
  const delivery = current?.digest_schedule === 'off' ? 'Off' : current?.digest_schedule && current.digest_channel
    ? `Send to ${current.digest_channel === 'slack' ? 'Slack' : current.digest_channel} ${current.digest_schedule}` : 'Not known';

  return (
    <div className="crm-runs">
      <div className="crm-panel-buttons crm-chart-pages">
        {dashboards.map(page => <Button key={page.slug} variant="ghost" size="sm"
          aria-pressed={page.slug === activeDashboard} disabled={manageOpen || showBuilder || readingDigest || sendingDigest}
          onClick={() => setActiveDashboard(page.slug)}>{page.name}</Button>)}
        <Button variant="ghost" size="sm" onClick={() => setShowDashForm(value => !value)}><Plus size={14} aria-hidden/>New page</Button>
        <Button variant="secondary" size="sm" style={{marginInlineStart:'auto'}} aria-label="Edit dashboard"
          disabled={saving || showBuilder} onClick={() => void editDashboard()}><span className="crm-select-prefix">Send</span>{delivery}<ChevronDown className="crm-dim" size={14} aria-hidden/></Button>
        <Button variant={showBuilder || manageOpen ? 'secondary' : 'ink'} size="sm" disabled={saving} onClick={() => {
          if (!showBuilder) setShowBuilder(true);
          else if (!changed || window.confirm('Discard your unsaved changes?')) closeBuilder();
        }}>{showBuilder ? 'Close editor' : 'Add a chart'}</Button>
      </div>

      {manageOpen && <SidePanel title="Sales dashboard" onClose={closeDashboard}
        footer={<div className="crm-panel-buttons">
          <Button variant="ink" disabled={saving || !dashboardChanged || !dashboardName.trim()} onClick={() => void saveSchedule()}>Save dashboard</Button>
          <Button variant="secondary" disabled={saving} onClick={closeDashboard}>Cancel</Button>
        </div>}>
        <div className="crm-runs crm-dashboard-settings">
          {scheduleRecord?.slug === activeDashboard && <>
            <label className="crm-form-field">Name<input className="crm-input" disabled={saving} value={dashboardName} onChange={event => setDashboardName(event.target.value)}/></label>
            <label className="crm-form-field">Send summary
              <CrmSelect ariaLabel="Summary schedule" disabled={saving} value={schedule}
                options={DIGEST_SCHEDULE_OPTIONS.map(option => ({...option, label:option.label.split(' ')[0] === 'No' ? 'Off' : option.label.split(' ')[0]!}))}
                onChange={value => setSchedule(value as typeof schedule)}/>
            </label>
            <dl className="crm-plain-facts"><dt>{scheduleRecord.digest_channel === 'slack' ? 'Slack channel' : 'Delivery'}</dt>
              <dd>{scheduleRecord.digest_channel === 'slack' ? /^#[a-z0-9_-]+$/i.test(scheduleRecord.digest_target ?? '') ? scheduleRecord.digest_target : 'Slack channel' : scheduleRecord.digest_channel}</dd>
            </dl>
          </>}
          <div className="crm-table-wrap"><table className="crm-table crm-chart-order"><thead><tr><th>Chart</th><th>Position</th><th aria-label="Actions"/></tr></thead>
            <tbody>{orderedWidgets.map((widget,index) => <tr key={widget.slug}>
              <td>{widget.title}</td><td>{index+1}</td>
              <td><Popover><PopoverTrigger asChild><Button size="sm" variant="secondary">Move</Button></PopoverTrigger>
                <PopoverContent className="crm-view-options">
                  <Button variant="ghost" disabled={!index} onClick={() => handleMoveWidget(widget.slug,-1)}>Up</Button>
                  <Button variant="ghost" disabled={index === orderedWidgets.length-1} onClick={() => handleMoveWidget(widget.slug,1)}>Down</Button>
                </PopoverContent></Popover></td>
            </tr>)}</tbody>
          </table></div>
          <Button variant="secondary" disabled={!widgetOrder.length && !serverOrdered} onClick={handleResetOrder}>Reset order</Button>
          <Popover>
            <PopoverTrigger asChild><Button variant="secondary" disabled={saving || !orderedWidgets.length}>Remove chart</Button></PopoverTrigger>
            <PopoverContent className="crm-view-options">
              {orderedWidgets.map(widget => <Button key={widget.slug} variant="ghost" onClick={() => {
                if (window.confirm('Remove ' + widget.title + '? Its records will remain.')) void handleDelete(widget.slug);
              }}>{widget.title}</Button>)}
            </PopoverContent>
          </Popover>
          {orderedWidgets.some(widget => results[widget.slug]?.length) && <a className="crm-btn" download="charts.json"
            href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(orderedWidgets.map(widget => ({
              chart:widget.title, metric:widget.metric, rows:results[widget.slug] ?? null,
            }))))}>Download chart data</a>}
          <Button variant="ghost" disabled={readingDigest || sendingDigest} onClick={() => void previewDigest()}>
            {readingDigest ? 'Loading summary…' : 'Preview summary'}
          </Button>
          <p className="crm-help">A digest includes up to 8 charts and 5 groups per chart.</p>
          {notice && <p role="status">{notice}</p>}
        </div>
      </SidePanel>}

      {notice && !manageOpen && (
        <div role="status" style={{ width: 'fit-content' }}>
          {notice}
        </div>
      )}
      <Dialog open={digestPreview !== null} onOpenChange={open => {if (!open && !sendingDigest) setDigestPreview(null);}}>
        {digestPreview && <DialogContent>
          <DialogTitle>{digestPreview.headline}</DialogTitle>
          <DialogDescription>Review this summary before sending it to the dashboard’s configured Slack destination.</DialogDescription>
          <pre className="crm-preserve-lines crm-summary-preview">{digestPreview.body}</pre>
          <DialogFooter>
            <Button variant="secondary" disabled={sendingDigest} onClick={() => setDigestPreview(null)}>Cancel</Button>
            <Button variant="ink" disabled={sendingDigest} onClick={() => {
              setDigestPreview(null);
              void handleSendDigest(digestPreview);
            }}>Send to Slack</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>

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
        <RecordPanel title="Add a chart" submit="Add chart" busy={saving} blocked={invalidPeriod}
          onSubmit={handleCreateWidget} changed={changed} onClose={closeBuilder}>
          <p className="crm-help">It goes on the page “{dashboards.find(d => d.slug === activeDashboard)?.name ?? activeDashboard}”.</p>
          {notice && <p role="status">{notice}</p>}
            <div className="crm-form-field">
              <label htmlFor="widget-title" className="crm-form-label">Title</label>
              <input
                id="widget-title"
                className="crm-input"
                required
                placeholder="e.g. Deals by Company Industry"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
          <div className="crm-field-pair">
            <div className="crm-form-field">
              <label htmlFor="widget-type" className="crm-form-label">Kind</label>
              <CrmSelect
                id="widget-type"
                ariaLabel="Widget type"
                value={widgetType}
                options={WIDGET_TYPE_OPTIONS}
                onChange={(val) => setWidgetType(val as ReportWidget['widget_type'])}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="widget-object" className="crm-form-label">About</label>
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
              <label htmlFor="widget-metric" className="crm-form-label">Shows</label>
              <CrmSelect
                id="widget-metric"
                ariaLabel="Metric"
                value={metric}
                options={[
                  { value: 'count', label: 'Record count' },
                  { value: 'sum_amount_cents', label: 'Sum of amount' },
                  { value: 'avg_amount_cents', label: 'Average deal amount' },
                  { value: 'sum_arr_cents', label: 'Total annual recurring revenue' },
                  ...(objectSlug === 'deal' ? [{ value: 'win_rate', label: 'Win rate (%)' }] : []),
                ]}
                onChange={(val) => setMetric(val as ReportWidget['metric'])}
              />
            </div>
            {widgetType !== 'kpi' && (
                <div className="crm-form-field">
                  <label htmlFor="widget-group-by" className="crm-form-label">Split by</label>
                  {joinField ? <input id="widget-group-by" className="crm-input" readOnly
                    value={'Company · ' + formatHumanLabel(joinField)} /> : <CrmSelect
                    id="widget-group-by"
                    ariaLabel="Group by field"
                    value={groupBy}
                    options={groupChoices.map((g) => ({ value: g, label: formatHumanLabel(g.replace(/_(slug|id)$/, "")) }))}
                    onChange={setGroupBy}
                  />}
                </div>
            )}
          <label className="crm-form-field"><span className="crm-form-label">Period</span>
            <CrmSelect ariaLabel="Period" options={[{value:'all',label:'All time'},{value:'custom',label:'Custom dates'}]}
              value={period} onChange={setPeriod}/>
          </label>
          </div>
          {period === 'custom' && <>
            <p>{objectSlug === 'deal' ? 'Expected close date' : 'Created date (UTC)'}</p>
            <div className="crm-field-pair">
              <label>From<input className="crm-input" type="date" required value={from} onChange={e => setFrom(e.target.value)}/></label>
              <label>Through<input className="crm-input" type="date" required value={through} onChange={e => setThrough(e.target.value)}/></label>
            </div>
            {from && through && from > through && <p role="alert">The end date must be on or after the start date.</p>}
          </>}
          <div className="crm-runs">
            {widgetType !== 'kpi' && (
              <>
                <div className="crm-form-field">
                  <label htmlFor="widget-time-bucket" className="crm-form-label">Over time</label>
                  <CrmSelect
                    id="widget-time-bucket"
                    ariaLabel="Time bucket"
                    value={timeBucket}
                    options={TIME_BUCKET_OPTIONS}
                    onChange={(val) => setTimeBucket(val as typeof timeBucket)}
                  />
                </div>
                {(objectSlug === 'deal' || objectSlug === 'person') && (
                  <div className="crm-form-field">
                    <label htmlFor="widget-join-company" className="crm-form-label">Company details</label>
                    <CrmSelect
                      id="widget-join-company"
                      ariaLabel="Cross-object company join"
                      value={joinField}
                      options={[
                        { value: '', label: 'None' },
                        ...JOIN_COMPANY_FIELDS.map((jf) => ({
                          value: jf,
                          label: `Company · ${formatHumanLabel(jf)}`,
                        })),
                      ]}
                      onChange={(val) => setJoinField(val as typeof joinField)}
                    />
                    {joinField && <small className="crm-help">Choose None to split by a field on the record instead.</small>}
                  </div>
                )}
              </>
            )}
          </div>
        </RecordPanel>
      )}

      {orderedWidgets.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No charts on this page yet.
        </p>
      ) : (
        <div className="crm-widget-grid">
          {orderedWidgets.reduce<ReportWidget[][]>((groups, widget) => {
            const last = groups.at(-1);
            if (widget.widget_type === 'kpi' && last?.[0]?.widget_type === 'kpi') last.push(widget);
            else groups.push([widget]);
            return groups;
          }, []).map(group => {
            const w = group[0]!;
            if (w.widget_type === 'kpi') return <div className="crm-widget-figures" key={w.slug}>
              {group.map(tile => {
                const row = results[tile.slug]?.[0];
                return <div key={tile.slug}>
                  <div className="crm-muted">{tile.title}</div>
                  <div className="crm-num">{row ? formatMetricVal(tile.metric, row.value, row.currencies) : '—'}</div>
                  <div className="crm-muted">{row
                    ? figureNote(tile, row)
                    : 'No results returned. Data may be unavailable.'}</div>
                </div>;
              })}
            </div>;
            const idx = orderedWidgets.indexOf(w);
            const rows = results[w.slug] ?? [];
            const currencies = [...new Set(rows.flatMap(row => row.currencies ?? []))];
            const chartTitle = w.title.replace(/\bARR\b/g,'annual recurring revenue');
            const money = w.metric.endsWith('_cents');
            return (
              <div
                key={w.slug}
                className="crm-widget-card"
                data-kind={w.widget_type}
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
                    <div style={{ minWidth: 0 }}>
                      <span className="crm-widget-title">{chartTitle}</span>
                      <div className="crm-help">
                        {w.metric === 'sum_amount_cents' ? 'Sum of deal amount'
                          : w.metric === 'avg_amount_cents' ? 'Average deal amount'
                          : w.metric === 'sum_arr_cents' ? 'Annual recurring revenue'
                          : w.metric === 'win_rate' ? 'Win rate'
                          : 'Number of ' + (objects.find(o => o.slug === w.object_slug)?.plural_name ??
                            ({deal:'Deals', company:'Companies', person:'People'}[w.object_slug] ?? formatHumanLabel(w.object_slug))).toLowerCase()}
                        {' · ' + widgetScope(w)}
                        {money && ' · ' + (currencies.join(', ') || 'Currency unknown')}
                      </div>
                    </div>
                  </div>
                  <Popover>
                    <PopoverTrigger asChild><Button variant="ghost" size="sm" aria-label={'Actions for ' + chartTitle}>…</Button></PopoverTrigger>
                    <PopoverContent align="end" className="crm-view-options">
                      <Button variant="secondary" disabled={!idx} onClick={() => handleMoveWidget(w.slug,-1)}>Move earlier</Button>
                      <Button variant="secondary" disabled={idx === orderedWidgets.length - 1} onClick={() => handleMoveWidget(w.slug,1)}>Move later</Button>
                      <Button variant="danger" onClick={() => {
                        if (window.confirm('Remove ' + chartTitle + '? Its records will remain.')) void handleDelete(w.slug);
                      }}>Remove chart</Button>
                    </PopoverContent>
                  </Popover>
                </div>


                {rows.length === 0 ? (
                  <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>No results returned. Data may be unavailable.</span>
                ) : w.widget_type === 'bar' && w.metric === 'count' && !w.time_bucket &&
                    rows.every(row => !row.series_key && row.value >= 0) ? (
                  <ul aria-label={chartTitle} className="crm-category-counts">
                    {rows.map((row,index) => <li key={index}>
                      <span>{row.group_key ? formatHumanLabel(row.group_key) : 'Unassigned'}</span>
                      <span aria-hidden="true" style={{width:100 * row.value / Math.max(1,...rows.map(item => item.value)) + '%'}} />
                      <span className="crm-num">{row.value.toLocaleString()}</span>
                    </li>)}
                  </ul>
                ) : (w.widget_type === 'bar' || w.widget_type === 'line') && rows.every(row => !row.series_key && row.value >= 0) && (!money || currencies.length === 1) ? (
                  <Chart label={chartTitle} className={w.time_bucket === 'month' && rows.length === 12 ? 'crm-year-chart' : undefined} kind={w.widget_type === 'bar' ? 'bars' : 'line'}
                    data={rows.map(row => ({ label: row.group_key ? formatHumanLabel(row.group_key) : 'Unassigned', value: row.value }))}
                    formatValue={value => formatMetricVal(w.metric, value, currencies)} />
                ) : w.widget_type === 'table' || (money && currencies.length !== 1) ? (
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
                    title={chartTitle}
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

export async function readDigestPreview(slug: string): Promise<{headline:string; body:string}> {
  const response = await fetch(`/api/crm/reports/dashboards/${encodeURIComponent(slug)}/preview-digest`, {cache:'no-store'});
  if (response.status === 403) throw new Error('Your role does not allow report delivery.');
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok || result.previewOnly !== true ||
      typeof result.preview?.headline !== 'string' || typeof result.preview.body !== 'string') {
    throw new Error('The server did not confirm a preview. Try again before sending.');
  }
  return {headline:result.preview.headline, body:result.preview.body};
}
