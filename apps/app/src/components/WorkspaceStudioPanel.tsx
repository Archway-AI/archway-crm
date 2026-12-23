'use client';

import { useCallback, useEffect, useState } from 'react';
import { Blocks, CheckCircle2, GitBranch, Layers, Plus, ShieldCheck, Zap } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

interface FieldMeta {
  slug: string;
  label: string;
  field_type: string;
  is_required?: boolean;
  is_unique?: boolean;
  is_indexed?: boolean;
}

interface ObjectMeta {
  slug: string;
  singular_name: string;
  plural_name: string;
  kind: 'standard' | 'custom';
  fields?: FieldMeta[];
}

interface StageMeta {
  slug: string;
  name: string;
  position: number;
  probability_bps: number;
  stage_category: 'open' | 'won' | 'lost';
  rotting_days?: number | null;
  stage_gate_json?: {
    required_fields?: string[];
    required_link_roles?: string[];
    requires_approval?: boolean;
  };
}

interface PipelineMeta {
  slug: string;
  name: string;
  is_default?: boolean;
  stages: StageMeta[];
}

interface PlaybookDef {
  slug: string;
  name: string;
  description: string;
  event_names: string[];
}

interface PlaybookRun {
  id: string;
  playbook_slug: string;
  trigger_event_name: string;
  status: string;
  started_at: string;
}

function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!cleaned) return '';
  return /^[a-z]/.test(cleaned) ? cleaned.slice(0, 62) : `x_${cleaned}`.slice(0, 62);
}

export function WorkspaceStudioPanel({ mode }: { mode: 'studio' | 'playbooks' }) {
  const [objects, setObjects] = useState<ObjectMeta[]>([]);
  const [pipelines, setPipelines] = useState<PipelineMeta[]>([]);
  const [playbooks, setPlaybooks] = useState<PlaybookDef[]>([]);
  const [runs, setRuns] = useState<PlaybookRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [objSingular, setObjSingular] = useState('');
  const [objPlural, setObjPlural] = useState('');
  const [objSlug, setObjSlug] = useState('');

  const [targetObjSlug, setTargetObjSlug] = useState('');
  const [fieldLabel, setFieldLabel] = useState('');
  const [fieldSlug, setFieldSlug] = useState('');
  const [fieldType, setFieldType] = useState('text');
  const [fieldRequired, setFieldRequired] = useState(false);
  const [fieldIndexed, setFieldIndexed] = useState(true);

  const [stageName, setStageName] = useState('');
  const [stageProbPct, setStageProbPct] = useState('50');
  const [stageRottingDays, setStageRottingDays] = useState('14');
  const [stageRequiresApproval, setStageRequiresApproval] = useState(false);

  const loadData = useCallback(async () => {
    const [mRes, pbRes] = await Promise.all([
      fetch('/api/crm/metadata').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/playbooks').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (Array.isArray(mRes?.objects)) {
      setObjects(mRes.objects);
      const firstCustom = (mRes.objects as ObjectMeta[]).find((o) => o.kind === 'custom');
      if (firstCustom && !targetObjSlug) setTargetObjSlug(firstCustom.slug);
    }
    if (Array.isArray(mRes?.pipelines)) setPipelines(mRes.pipelines);
    if (Array.isArray(pbRes?.playbooks)) setPlaybooks(pbRes.playbooks);
    if (Array.isArray(pbRes?.runs)) setRuns(pbRes.runs);
  }, [targetObjSlug]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const applyPackPatch = async (pack: Record<string, unknown>, successMsg: string) => {
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pack, dryRun: false, prune: false }),
      });
      const json = (await res.json()) as { ok?: boolean; planHash?: string; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorMsg(json.error?.message ?? `Schema update rejected (${res.status}).`);
        return false;
      }
      setNotice(`${successMsg}${json.planHash ? ` (plan ${json.planHash.slice(0, 14)})` : ''}`);
      await loadData();
      return true;
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCustomObject = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(objSlug || objSingular);
    if (!objSingular.trim() || slug.length < 2) {
      setErrorMsg('Enter a singular name and valid lowercase slug.');
      return;
    }
    const plural = objPlural.trim() || `${objSingular.trim()}s`;
    const newObj: ObjectMeta = {
      slug,
      singular_name: objSingular.trim(),
      plural_name: plural,
      kind: 'custom',
      fields: [{ slug: 'name', label: 'Name', field_type: 'text', is_required: true, is_indexed: true }],
    };
    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: [
          {
            slug: newObj.slug,
            singular_name: newObj.singular_name,
            plural_name: newObj.plural_name,
            kind: 'custom',
            fields: [
              {
                slug: 'name',
                label: 'Name',
                field_type: 'text',
                is_required: true,
                is_unique: false,
                is_indexed: true,
                pii_class: 'none',
              },
            ],
            validation_rules: [],
          },
        ],
        relations: [],
        pipelines: [],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    const ok = await applyPackPatch(pack, `Created custom object "${plural}"`);
    if (ok) {
      setObjects((prev) => [...prev.filter((o) => o.slug !== newObj.slug), newObj]);
      setTargetObjSlug(newObj.slug);
      setObjSingular('');
      setObjPlural('');
      setObjSlug('');
    }
  };

  const handleAddField = async (e: React.FormEvent) => {
    e.preventDefault();
    const obj = objects.find((o) => o.slug === targetObjSlug);
    const fSlug = slugify(fieldSlug || fieldLabel);
    if (!obj || !fieldLabel.trim() || fSlug.length < 2) {
      setErrorMsg('Select a custom object and provide a valid field label and slug.');
      return;
    }
    const existingFields = (obj.fields ?? []).map((f) => ({
      slug: f.slug,
      label: f.label,
      field_type: f.field_type,
      is_required: Boolean(f.is_required),
      is_unique: Boolean(f.is_unique),
      is_indexed: Boolean(f.is_indexed),
      pii_class: 'none',
    }));
    const nextFields = [
      ...existingFields.filter((f) => f.slug !== fSlug),
      {
        slug: fSlug,
        label: fieldLabel.trim(),
        field_type: fieldType,
        is_required: fieldRequired,
        is_unique: false,
        is_indexed: fieldIndexed,
        pii_class: 'none',
      },
    ];
    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: [
          {
            slug: obj.slug,
            singular_name: obj.singular_name,
            plural_name: obj.plural_name,
            kind: obj.kind,
            fields: nextFields,
            validation_rules: [],
          },
        ],
        relations: [],
        pipelines: [],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    const ok = await applyPackPatch(pack, `Added field "${fieldLabel.trim()}" to ${obj.plural_name}`);
    if (ok) {
      setObjects((prev) => prev.map((o) => (o.slug === obj.slug ? { ...o, fields: nextFields } : o)));
      setFieldLabel('');
      setFieldSlug('');
    }
  };

  const activePipeline = pipelines[0] ?? null;

  const handleAddStage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePipeline || !stageName.trim()) return;
    const newStageSlug = slugify(stageName);
    if (newStageSlug.length < 2) return;
    const probBps = Math.min(10000, Math.max(0, Math.round((Number(stageProbPct) || 50) * 100)));
    const rottingDays = Math.max(1, Math.min(365, Math.round(Number(stageRottingDays) || 14)));

    const stagesPayload = [
      ...activePipeline.stages.map((s) => ({
        slug: s.slug,
        name: s.name,
        position: s.position,
        probability_bps: s.probability_bps,
        stage_category: s.stage_category,
        ...(s.rotting_days ? { rotting_days: s.rotting_days } : {}),
        ...(s.stage_gate_json
          ? {
              stage_gate: {
                required_fields: s.stage_gate_json.required_fields ?? [],
                required_link_roles: s.stage_gate_json.required_link_roles ?? [],
                rules: [],
                requires_approval: Boolean(s.stage_gate_json.requires_approval),
              },
            }
          : {}),
      })),
      {
        slug: newStageSlug,
        name: stageName.trim(),
        position: activePipeline.stages.length,
        probability_bps: probBps,
        stage_category: 'open' as const,
        rotting_days: rottingDays,
        stage_gate: {
          required_fields: [],
          required_link_roles: [],
          rules: [],
          requires_approval: stageRequiresApproval,
        },
      },
    ];

    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: [],
        relations: [],
        pipelines: [
          {
            slug: activePipeline.slug,
            name: activePipeline.name,
            is_default: Boolean(activePipeline.is_default),
            stages: stagesPayload,
          },
        ],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    const ok = await applyPackPatch(pack, `Added pipeline stage "${stageName.trim()}"`);
    if (ok) {
      setPipelines((prev) =>
        prev.map((p) =>
          p.slug === activePipeline.slug
            ? {
                ...p,
                stages: [
                  ...p.stages,
                  {
                    slug: newStageSlug,
                    name: stageName.trim(),
                    position: p.stages.length,
                    probability_bps: probBps,
                    stage_category: 'open',
                    rotting_days: rottingDays,
                    stage_gate_json: { requires_approval: stageRequiresApproval },
                  },
                ],
              }
            : p,
        ),
      );
      setStageName('');
      setStageRequiresApproval(false);
    }
  };

  if (mode === 'playbooks') {
    return (
      <div style={{ display: 'grid', gap: '1rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(18rem, 1fr))', gap: '0.875rem' }}>
          {playbooks.map((pb) => (
            <div key={pb.slug} className="crm-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem' }}>
                  <Zap size={14} style={{ color: 'var(--ds-brand)' }} />
                  {pb.name}
                </strong>
                <span className="crm-pill crm-pill-ok">Active</span>
              </div>
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                {pb.description}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                {pb.event_names.map((ev) => (
                  <span key={ev} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                    {ev}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div className="crm-table-wrap">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Playbook</th>
                <th>Trigger Event</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Executed</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={4} className="crm-muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                    No playbook executions recorded yet. Playbooks run automatically on Helpdesk escalations, Won/Paid deals, and rotting SLA breaches.
                  </td>
                </tr>
              ) : (
                runs.map((r) => (
                  <tr key={r.id}>
                    <td className="crm-mono" style={{ fontWeight: 600 }}>{r.playbook_slug}</td>
                    <td className="crm-mono">{r.trigger_event_name}</td>
                    <td>
                      <span className={`crm-pill ${r.status === 'completed' ? 'crm-pill-ok' : 'crm-pill-warn'}`}>
                        {formatHumanLabel(r.status)}
                      </span>
                    </td>
                    <td className="crm-dim" style={{ textAlign: 'right' }}>{formatRelativeTime(r.started_at)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const customObjects = objects.filter((o) => o.kind === 'custom');

  return (
    <div style={{ display: 'grid', gap: '1rem' }}>
      {notice && (
        <div className="crm-subtle-banner" style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <CheckCircle2 size={14} /> {notice}
          </span>
        </div>
      )}
      {errorMsg && <div className="crm-gate-callout">{errorMsg}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(20rem, 1fr))', gap: '1rem' }}>
        <form className="crm-card" onSubmit={handleCreateCustomObject}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Blocks size={15} /> Create Custom Object
          </h2>
          <p className="crm-dim" style={{ margin: 0 }}>
            Compiles directly to an <span className="crm-mono">archway.crm.config.v1</span> revision under FORCE RLS.
          </p>
          <input
            className="crm-input"
            required
            placeholder="Singular name (e.g. Distributor Agreement)"
            value={objSingular}
            onChange={(e) => {
              setObjSingular(e.target.value);
              if (!objSlug) setObjSlug(slugify(e.target.value));
            }}
          />
          <input
            className="crm-input"
            placeholder="Plural name (e.g. Distributor Agreements)"
            value={objPlural}
            onChange={(e) => setObjPlural(e.target.value)}
          />
          <input
            className="crm-input crm-mono"
            required
            placeholder="slug (e.g. distributor_agreement)"
            value={objSlug}
            onChange={(e) => setObjSlug(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
              <Plus size={13} /> Add Custom Object
            </button>
          </div>
        </form>

        <form className="crm-card" onSubmit={handleAddField}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Layers size={15} /> Add Custom Field
          </h2>
          <select
            aria-label="Target custom object"
            className="crm-select"
            value={targetObjSlug}
            onChange={(e) => setTargetObjSlug(e.target.value)}
          >
            {customObjects.length === 0 && <option value="">Create a custom object first</option>}
            {customObjects.map((o) => (
              <option key={o.slug} value={o.slug}>
                {o.plural_name} ({o.slug})
              </option>
            ))}
          </select>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
            <input
              className="crm-input"
              required
              placeholder="Field label (e.g. Renewal Value)"
              value={fieldLabel}
              onChange={(e) => {
                setFieldLabel(e.target.value);
                if (!fieldSlug) setFieldSlug(slugify(e.target.value));
              }}
            />
            <input
              className="crm-input crm-mono"
              required
              placeholder="slug (e.g. renewal_value)"
              value={fieldSlug}
              onChange={(e) => setFieldSlug(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <select
              aria-label="Field type"
              className="crm-select"
              value={fieldType}
              onChange={(e) => setFieldType(e.target.value)}
            >
              <option value="text">Text</option>
              <option value="money">Money (cents)</option>
              <option value="number">Number</option>
              <option value="select">Select</option>
              <option value="date">Date</option>
              <option value="boolean">Boolean</option>
              <option value="email">Email</option>
              <option value="url">URL</option>
            </select>
            <div style={{ display: 'inline-flex', gap: '0.625rem', fontSize: '0.75rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                <input type="checkbox" checked={fieldRequired} onChange={(e) => setFieldRequired(e.target.checked)} />
                Required
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                <input type="checkbox" checked={fieldIndexed} onChange={(e) => setFieldIndexed(e.target.checked)} />
                Indexed
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy || !targetObjSlug}>
              <Plus size={13} /> Add Field
            </button>
          </div>
        </form>
      </div>

      <div className="crm-table-wrap">
        <table className="crm-table">
          <thead>
            <tr>
              <th>Object</th>
              <th>Kind</th>
              <th>Custom Fields</th>
            </tr>
          </thead>
          <tbody>
            {objects.map((o) => (
              <tr key={o.slug}>
                <td>
                  <strong>{o.plural_name}</strong>
                  <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{o.slug}</div>
                </td>
                <td>
                  <span className={`crm-pill ${o.kind === 'custom' ? 'crm-pill-agent' : ''}`}>{o.kind}</span>
                </td>
                <td>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                    {(o.fields ?? []).length === 0 ? (
                      <span className="crm-dim">Standard schema</span>
                    ) : (
                      (o.fields ?? []).map((f) => (
                        <span key={f.slug} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                          {f.slug}:{f.field_type}
                        </span>
                      ))
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {activePipeline && (
        <div className="crm-card" style={{ gap: '0.875rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <GitBranch size={15} /> Pipeline Stages &amp; Stage-Gate Blueprints ({activePipeline.name})
            </h2>
            <span className="crm-dim crm-mono">{activePipeline.stages.length} stages</span>
          </div>

          <div className="crm-table-wrap" style={{ boxShadow: 'none' }}>
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th style={{ textAlign: 'right' }}>Win Prob</th>
                  <th style={{ textAlign: 'right' }}>Rotting SLA</th>
                  <th>Stage Gate &amp; Warrant</th>
                </tr>
              </thead>
              <tbody>
                {activePipeline.stages.map((st) => {
                  const reqFields = st.stage_gate_json?.required_fields ?? [];
                  const reqRoles = st.stage_gate_json?.required_link_roles ?? [];
                  const warrant = Boolean(st.stage_gate_json?.requires_approval);
                  return (
                    <tr key={st.slug}>
                      <td>
                        <strong>{st.name}</strong>
                        <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{st.slug}</div>
                      </td>
                      <td className="crm-num" style={{ textAlign: 'right' }}>
                        {Math.round(st.probability_bps / 100)}%
                      </td>
                      <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                        {st.rotting_days ? `${st.rotting_days}d` : 'None'}
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
                          {reqFields.map((f) => (
                            <span key={f} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                              req:{f}
                            </span>
                          ))}
                          {reqRoles.map((r) => (
                            <span key={r} className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                              role:{r}
                            </span>
                          ))}
                          {warrant && (
                            <span className="crm-pill crm-pill-warn" style={{ fontSize: '0.6875rem' }}>
                              <ShieldCheck size={11} /> Action Ledger Warrant
                            </span>
                          )}
                          {reqFields.length === 0 && reqRoles.length === 0 && !warrant && (
                            <span className="crm-dim">Open transition</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <form
            onSubmit={handleAddStage}
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(9rem, 1fr))', gap: '0.5rem', alignItems: 'center' }}
          >
            <input
              className="crm-input"
              required
              placeholder="New stage name (e.g. Security Review)"
              value={stageName}
              onChange={(e) => setStageName(e.target.value)}
            />
            <input
              aria-label="Stage win probability percent"
              className="crm-input crm-num"
              type="number"
              min="0"
              max="100"
              placeholder="Prob %"
              value={stageProbPct}
              onChange={(e) => setStageProbPct(e.target.value)}
            />
            <input
              aria-label="Stage rotting days"
              className="crm-input crm-num"
              type="number"
              min="1"
              max="365"
              placeholder="Rotting days"
              value={stageRottingDays}
              onChange={(e) => setStageRottingDays(e.target.value)}
            />
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem' }}>
              <input
                type="checkbox"
                checked={stageRequiresApproval}
                onChange={(e) => setStageRequiresApproval(e.target.checked)}
              />
              Require warrant
            </label>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
              <Plus size={13} /> Add Stage
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
