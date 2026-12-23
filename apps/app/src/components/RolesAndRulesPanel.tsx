'use client';

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Lock, Plus, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

interface RolePolicyRow {
  slug: string;
  name: string;
  description?: string | null;
  base_role: 'admin' | 'rep' | 'read_only';
  rules_json: Record<
    string,
    {
      object_access?: { read?: boolean; create?: boolean; update?: boolean; delete?: boolean };
      hidden_fields?: string[];
      readonly_fields?: string[];
      row_scope?: 'all' | 'team' | 'owned';
    }
  >;
  assigned_actor_ids_json: string[];
}

interface PlaybookRuleRow {
  slug: string;
  name: string;
  trigger_event: string;
  object_slug: string;
  enabled: boolean;
  filter_json?: Record<string, unknown> | null;
  actions_json: Array<Record<string, unknown>>;
}

function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!s) return '';
  return /^[a-z]/.test(s) ? s.slice(0, 62) : `r_${s}`.slice(0, 62);
}

export function RolesAndRulesPanel({ mode }: { mode: 'rbac' | 'rules' }) {
  const [policies, setPolicies] = useState<RolePolicyRow[]>([]);
  const [rules, setRules] = useState<PlaybookRuleRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [roleName, setRoleName] = useState('');
  const [roleBase, setRoleBase] = useState<'rep' | 'read_only' | 'admin'>('rep');
  const [roleObject, setRoleObject] = useState('deal');
  const [roleScope, setRoleScope] = useState<'all' | 'team' | 'owned'>('owned');
  const [roleHidden, setRoleHidden] = useState('');
  const [roleReadonly, setRoleReadonly] = useState('amount_cents');
  const [roleCanDelete, setRoleCanDelete] = useState(false);
  const [roleActors, setRoleActors] = useState('');

  const [ruleName, setRuleName] = useState('');
  const [triggerEvent, setTriggerEvent] = useState('crm_deal_stage_changed');
  const [filterField, setFilterField] = useState('to_stage');
  const [filterValue, setFilterValue] = useState('negotiation');
  const [actionType, setActionType] = useState<'create_task' | 'queue_proposal' | 'add_memory' | 'emit_webhook'>('create_task');
  const [actionText, setActionText] = useState('Review legal MSA redlines before closing');

  const load = useCallback(async () => {
    if (mode === 'rbac') {
      const res = await fetch('/api/crm/rbac/policies').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (Array.isArray(res?.policies)) setPolicies(res.policies);
    } else {
      const res = await fetch('/api/crm/playbook-rules').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (Array.isArray(res?.rules)) setRules(res.rules);
    }
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveRole = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(roleName);
    if (!slug) return;
    setBusy(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const splitCsv = (s: string) =>
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      const res = await fetch('/api/crm/rbac/policies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          name: roleName.trim(),
          base_role: roleBase,
          rules_json: {
            [roleObject]: {
              object_access: { read: true, create: true, update: true, delete: roleCanDelete },
              hidden_fields: splitCsv(roleHidden),
              readonly_fields: splitCsv(roleReadonly),
              row_scope: roleScope,
            },
          },
          assigned_actor_ids_json: splitCsv(roleActors),
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? 'Could not save role policy.');
      } else {
        setRoleName('');
        setNotice(`Saved role policy "${roleName.trim()}".`);
        await load();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(ruleName);
    if (!slug) return;
    setBusy(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const filter =
        filterField.trim() && filterValue.trim()
          ? { op: 'eq', field: filterField.trim(), value: filterValue.trim() }
          : null;
      const action =
        actionType === 'create_task'
          ? { type: 'create_task', title: actionText.trim(), priority: 'high', due_in_hours: 24 }
          : actionType === 'queue_proposal'
            ? {
                type: 'queue_proposal',
                kind: 'stage_move',
                risk: 'standard',
                headline: actionText.trim(),
                rationale: `Triggered automatically by rule ${slug}`,
                payload: {},
              }
            : actionType === 'add_memory'
              ? { type: 'add_memory', category: 'commitment', summary: actionText.trim(), confidence_bps: 9000 }
              : { type: 'emit_webhook', event_type: `crm_rule_${slug}`, payload: { note: actionText.trim() } };

      const res = await fetch('/api/crm/playbook-rules', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug,
          name: ruleName.trim(),
          trigger_event: triggerEvent,
          object_slug: 'deal',
          enabled: true,
          filter_json: filter,
          actions_json: [action],
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? 'Could not save automation rule.');
      } else {
        setRuleName('');
        setNotice(`Saved automation rule "${ruleName.trim()}".`);
        await load();
      }
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'rbac') {
    return (
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Lock size={15} /> Custom Human RBAC Policies (Object, Field &amp; Row Scope)
          </h2>
          <span className="crm-dim crm-mono">Enforced at API + Postgres 18 FORCE RLS</span>
        </div>

        {notice && <div className="crm-pill crm-pill-ok" style={{ width: 'fit-content' }}>{notice}</div>}
        {errorMsg && <div className="crm-pill crm-pill-danger" style={{ width: 'fit-content' }}>{errorMsg}</div>}

        <form
          onSubmit={handleSaveRole}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(10.5rem, 1fr))',
            gap: '0.5rem',
            padding: '0.75rem',
            borderRadius: '0.5rem',
            backgroundColor: 'var(--ds-subtle)',
          }}
        >
          <input
            className="crm-input"
            required
            placeholder="Policy name (e.g. Regional AE)"
            value={roleName}
            onChange={(e) => setRoleName(e.target.value)}
          />
          <select aria-label="Base role" className="crm-input" value={roleBase} onChange={(e) => setRoleBase(e.target.value as 'rep' | 'read_only' | 'admin')}>
            <option value="rep">Base: Rep</option>
            <option value="read_only">Base: Read-Only</option>
            <option value="admin">Base: Admin</option>
          </select>
          <select aria-label="Target object" className="crm-input" value={roleObject} onChange={(e) => setRoleObject(e.target.value)}>
            <option value="deal">Object: Deals</option>
            <option value="company">Object: Companies</option>
            <option value="person">Object: People</option>
            <option value="*">Object: All (*)</option>
          </select>
          <select aria-label="Row scope" className="crm-input" value={roleScope} onChange={(e) => setRoleScope(e.target.value as 'all' | 'team' | 'owned')}>
            <option value="owned">Row Scope: Owned Only</option>
            <option value="team">Row Scope: Team + Owned</option>
            <option value="all">Row Scope: All Workspace</option>
          </select>
          <input
            className="crm-input crm-mono"
            placeholder="Hidden fields (csv)"
            value={roleHidden}
            onChange={(e) => setRoleHidden(e.target.value)}
          />
          <input
            className="crm-input crm-mono"
            placeholder="Read-only fields (csv)"
            value={roleReadonly}
            onChange={(e) => setRoleReadonly(e.target.value)}
          />
          <input
            className="crm-input crm-mono"
            placeholder="Assigned actor IDs (csv)"
            value={roleActors}
            onChange={(e) => setRoleActors(e.target.value)}
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem' }}>
            <input type="checkbox" checked={roleCanDelete} onChange={(e) => setRoleCanDelete(e.target.checked)} />
            Allow archive
          </label>
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
            <Plus size={13} /> Save Role Policy
          </button>
        </form>

        {policies.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No custom human role policies configured yet. All users inherit their workspace base role (admin, rep, or read_only).
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            {policies.map((p) => (
              <div
                key={p.slug}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '0.5rem',
                  padding: '0.625rem 0.75rem',
                  border: '1px solid var(--ds-border)',
                  borderRadius: '0.5rem',
                }}
              >
                <div>
                  <strong style={{ fontSize: '0.875rem' }}>{p.name}</strong>{' '}
                  <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>{p.base_role}</span>
                  <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem', marginTop: '0.2rem' }}>
                    {Object.entries(p.rules_json).map(([obj, r]) => (
                      <span key={obj} style={{ marginRight: '0.75rem' }}>
                        {obj}: scope={r.row_scope ?? 'all'}
                        {(r.readonly_fields?.length ?? 0) > 0 ? ` readonly=[${r.readonly_fields!.join(',')}]` : ''}
                        {(r.hidden_fields?.length ?? 0) > 0 ? ` hidden=[${r.hidden_fields!.join(',')}]` : ''}
                      </span>
                    ))}
                    {p.assigned_actor_ids_json.length > 0 && (
                      <span>actors=[{p.assigned_actor_ids_json.join(', ')}]</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  onClick={async () => {
                    await fetch(`/api/crm/rbac/policies/${encodeURIComponent(p.slug)}`, { method: 'DELETE' });
                    await load();
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="crm-card" style={{ gap: '0.875rem' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
          <Zap size={15} /> Declarative Automation Rules (When -&gt; If -&gt; Do)
        </h2>
        <a
          href="https://flows.archwayai.com"
          target="_blank"
          rel="noopener noreferrer"
          className="crm-btn crm-btn-secondary crm-btn-sm"
        >
          <ExternalLink size={12} /> Open in Archway Flows
        </a>
      </div>

      {notice && <div className="crm-pill crm-pill-ok" style={{ width: 'fit-content' }}>{notice}</div>}
      {errorMsg && <div className="crm-pill crm-pill-danger" style={{ width: 'fit-content' }}>{errorMsg}</div>}

      <form
        onSubmit={handleSaveRule}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(10.5rem, 1fr))',
          gap: '0.5rem',
          padding: '0.75rem',
          borderRadius: '0.5rem',
          backgroundColor: 'var(--ds-subtle)',
        }}
      >
        <input
          className="crm-input"
          required
          placeholder="Rule name (e.g. Legal Review Alert)"
          value={ruleName}
          onChange={(e) => setRuleName(e.target.value)}
        />
        <select aria-label="Trigger event" className="crm-input" value={triggerEvent} onChange={(e) => setTriggerEvent(e.target.value)}>
          <option value="crm_deal_stage_changed">When: Deal Stage Changed</option>
          <option value="crm_record_created">When: Record Created</option>
          <option value="crm_quote_issued">When: Quote Issued</option>
          <option value="crm_email_received">When: Buyer Email Received</option>
        </select>
        <input
          className="crm-input crm-mono"
          placeholder="If field (e.g. to_stage)"
          value={filterField}
          onChange={(e) => setFilterField(e.target.value)}
        />
        <input
          className="crm-input"
          placeholder="Equals value (e.g. negotiation)"
          value={filterValue}
          onChange={(e) => setFilterValue(e.target.value)}
        />
        <select
          aria-label="Rule action"
          className="crm-input"
          value={actionType}
          onChange={(e) => setActionType(e.target.value as typeof actionType)}
        >
          <option value="create_task">Do: Create Task</option>
          <option value="queue_proposal">Do: Queue /today Proposal</option>
          <option value="add_memory">Do: Add Deal Memory</option>
          <option value="emit_webhook">Do: Emit Signed Webhook</option>
        </select>
        <input
          className="crm-input"
          required
          placeholder="Task title / proposal headline"
          value={actionText}
          onChange={(e) => setActionText(e.target.value)}
        />
        <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
          <Plus size={13} /> Save Rule
        </button>
      </form>

      {rules.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No custom rules created yet. Add lightweight When -&gt; If -&gt; Do rules here, or open Archway Flows for multi-branch durable workflows.
        </p>
      ) : (
        <div style={{ display: 'grid', gap: '0.5rem' }}>
          {rules.map((r) => (
            <div
              key={r.slug}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.625rem 0.75rem',
                border: '1px solid var(--ds-border)',
                borderRadius: '0.5rem',
              }}
            >
              <div>
                <strong style={{ fontSize: '0.875rem' }}>{r.name}</strong>{' '}
                <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.6875rem' }}>
                  <ShieldCheck size={10} /> {r.enabled ? 'Active' : 'Paused'}
                </span>
                <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem', marginTop: '0.2rem' }}>
                  WHEN {formatHumanLabel(r.trigger_event)} · {r.actions_json.length} action(s)
                </div>
              </div>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                onClick={async () => {
                  await fetch(`/api/crm/playbook-rules/${encodeURIComponent(r.slug)}`, { method: 'DELETE' });
                  await load();
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
