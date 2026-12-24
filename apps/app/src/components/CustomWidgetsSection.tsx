'use client';

import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Plus, Trash2 } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';

interface ReportWidget {
  slug: string;
  title: string;
  widget_type: 'kpi' | 'bar' | 'funnel' | 'table';
  object_slug: string;
  metric: 'count' | 'sum_amount_cents' | 'avg_amount_cents' | 'sum_arr_cents';
  group_by: string | null;
  filter_json?: Record<string, unknown> | null;
}

interface AnalyticsRow {
  group_key: string | null;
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
  const [showBuilder, setShowBuilder] = useState(false);
  const [title, setTitle] = useState('');
  const [widgetType, setWidgetType] = useState<'kpi' | 'bar' | 'funnel' | 'table'>('bar');
  const [objectSlug, setObjectSlug] = useState('deal');
  const [metric, setMetric] = useState<'count' | 'sum_amount_cents' | 'avg_amount_cents' | 'sum_arr_cents'>('sum_amount_cents');
  const [groupBy, setGroupBy] = useState('stage_slug');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWidgets = useCallback(async () => {
    const [wRes, mRes] = await Promise.all([
      fetch('/api/crm/reports/widgets').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/metadata').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (Array.isArray(mRes?.objects) && mRes.objects.length > 0) {
      setObjects(
        mRes.objects.map((o: Record<string, unknown>) => ({
          slug: String(o.slug),
          plural_name: String(o.plural_name ?? o.slug),
        })),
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
            filter_json: w.filter_json ?? null,
            limit: 12,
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
    if (Array.isArray(initialWidgets)) {
      setWidgets(initialWidgets);
      if (initialResults) setResults(initialResults);
      if (Array.isArray(initialObjects) && initialObjects.length > 0) setObjects(initialObjects);
      return;
    }
    if (deferLoad) return;
    void loadWidgets();
  }, [loadWidgets, initialWidgets, initialResults, initialObjects, deferLoad]);

  const handleCreateWidget = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(title);
    if (!slug) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/reports/widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          title: title.trim(),
          widget_type: widgetType,
          object_slug: objectSlug,
          metric,
          group_by: widgetType === 'kpi' ? null : groupBy || null,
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
    await fetch(`/api/crm/reports/widgets/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    await loadWidgets();
  };

  const formatMetricVal = (m: ReportWidget['metric'], val: number, currencies: string[]) => {
    if (m === 'count') return val.toLocaleString();
    return formatCurrencyCents(val, currencies[0] || 'USD');
  };

  const groupChoices = GROUP_OPTIONS[objectSlug] ?? ['owner_id'];

  return (
    <div className="crm-card" style={{ gap: '0.875rem' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <BarChart3 size={15} /> Custom Object &amp; Metric Widgets
        </h2>
        <button
          type="button"
          className="crm-btn crm-btn-secondary crm-btn-sm"
          onClick={() => setShowBuilder((v) => !v)}
        >
          <Plus size={13} /> {showBuilder ? 'Close Builder' : 'Add Custom Widget'}
        </button>
      </div>

      {notice && (
        <div className="crm-pill crm-pill-ok" style={{ width: 'fit-content' }}>
          {notice}
        </div>
      )}

      {showBuilder && (
        <form
          onSubmit={handleCreateWidget}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
            gap: '0.5rem',
            padding: '0.75rem',
            borderRadius: '0.5rem',
            backgroundColor: 'var(--ds-subtle)',
          }}
        >
          <input
            className="crm-input"
            required
            placeholder="Widget title (e.g. ARR by Industry)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <select
            aria-label="Widget type"
            className="crm-input"
            value={widgetType}
            onChange={(e) => setWidgetType(e.target.value as ReportWidget['widget_type'])}
          >
            <option value="bar">Bar Chart</option>
            <option value="kpi">KPI Metric Tile</option>
            <option value="funnel">Funnel</option>
            <option value="table">Summary Table</option>
          </select>
          <select
            aria-label="Object"
            className="crm-input"
            value={objectSlug}
            onChange={(e) => {
              const nextObj = e.target.value;
              setObjectSlug(nextObj);
              setGroupBy((GROUP_OPTIONS[nextObj] ?? ['owner_id'])[0] ?? 'owner_id');
              if (nextObj === 'company') setMetric('sum_arr_cents');
              else if (nextObj === 'deal') setMetric('sum_amount_cents');
              else setMetric('count');
            }}
          >
            {objects.map((o) => (
              <option key={o.slug} value={o.slug}>
                {o.plural_name}
              </option>
            ))}
          </select>
          <select
            aria-label="Metric"
            className="crm-input"
            value={metric}
            onChange={(e) => setMetric(e.target.value as ReportWidget['metric'])}
          >
            <option value="count">Record Count</option>
            <option value="sum_amount_cents">Sum Deal Value</option>
            <option value="avg_amount_cents">Avg Deal Value</option>
            <option value="sum_arr_cents">Sum Company ARR</option>
          </select>
          {widgetType !== 'kpi' && (
            <select
              aria-label="Group by field"
              className="crm-input"
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value)}
            >
              {groupChoices.map((g) => (
                <option key={g} value={g}>
                  Group by {formatHumanLabel(g)}
                </option>
              ))}
            </select>
          )}
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={saving}>
            {saving ? 'Saving...' : 'Save Widget'}
          </button>
        </form>
      )}

      {widgets.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No custom widgets saved yet. Add a KPI tile, grouped bar chart, or summary table over any standard or custom CRM object using bounded crm-kernel analytics queries.
        </p>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(17rem, 1fr))', gap: '0.75rem' }}>
          {widgets.map((w) => {
            const rows = results[w.slug] ?? [];
            const maxVal = Math.max(1, ...rows.map((r) => r.value));
            return (
              <div
                key={w.slug}
                style={{
                  border: '1px solid var(--ds-border)',
                  borderRadius: '0.5rem',
                  padding: '0.75rem',
                  display: 'grid',
                  gap: '0.5rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <div>
                    <strong style={{ fontSize: '0.875rem' }}>{w.title}</strong>
                    <div className="crm-dim crm-mono" style={{ fontSize: '0.6875rem' }}>
                      {w.object_slug} · {w.metric}{w.group_by ? ` · by ${w.group_by}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete widget ${w.title}`}
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    onClick={() => void handleDelete(w.slug)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>

                {rows.length === 0 ? (
                  <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>No matching records</span>
                ) : w.widget_type === 'kpi' ? (
                  <div className="crm-num" style={{ fontSize: '1.375rem', fontWeight: 700 }}>
                    {formatMetricVal(w.metric, rows[0]!.value, rows[0]!.currencies)}
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: '0.375rem' }}>
                    {rows.slice(0, 6).map((row, idx) => {
                      const pct = Math.max(4, Math.round((row.value / maxVal) * 100));
                      return (
                        <div key={`${row.group_key ?? 'none'}-${idx}`} style={{ display: 'grid', gap: '0.1875rem' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem' }}>
                            <span>{row.group_key ? formatHumanLabel(row.group_key) : 'Unassigned'}</span>
                            <span className="crm-num">
                              {formatMetricVal(w.metric, row.value, row.currencies)} ({row.record_count})
                            </span>
                          </div>
                          <div style={{ height: '0.375rem', borderRadius: '999px', backgroundColor: 'var(--ds-subtle)', overflow: 'hidden' }}>
                            <div style={{ width: `${pct}%`, height: '100%', backgroundColor: 'var(--ds-brand)' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
