'use client';

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Lock, Plus, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const BASE_ROLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'rep', label: 'Rep', hint: 'Standard sales seat' },
  { value: 'read_only', label: 'Read-Only', hint: 'View workspace data only' },
  { value: 'admin', label: 'Admin', hint: 'Full configuration access' },
];

const ROLE_OBJECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'deal', label: 'Deals' },
  { value: 'company', label: 'Companies' },
  { value: 'person', label: 'People' },
  { value: '*', label: 'All objects (*)' },
];

const ROW_SCOPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'owned', label: 'Owned only', hint: 'Records assigned to the user' },
  { value: 'team', label: 'Team and owned', hint: 'User and team territory records' },
  { value: 'all', label: 'All workspace', hint: 'Unrestricted workspace scope' },
];

const TRIGGER_EVENT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'crm_deal_stage_changed', label: 'Deal Stage Changed', hint: 'When a deal moves stages' },
  { value: 'crm_record_created', label: 'Record Created', hint: 'When a new record is added' },
  { value: 'crm_quote_issued', label: 'Quote Issued', hint: 'When a CPQ quote is sent' },
  { value: 'crm_email_received', label: 'Buyer Email Received', hint: 'When an inbound reply arrives' },
];

const ACTION_TYPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'create_task', label: 'Create Task', hint: 'Assign a high-priority follow-up' },
  { value: 'queue_proposal', label: 'Queue Today Proposal', hint: 'Send to the human review queue' },
  { value: 'add_memory', label: 'Add Deal Memory', hint: 'Record a structured commitment' },
  { value: 'emit_webhook', label: 'Emit Signed Webhook', hint: 'Deliver an HMAC-signed event' },
];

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

        <form onSubmit={handleSaveRole} className="crm-form-panel">
          <div className="crm-form-grid">
            <div className="crm-form-field">
              <label htmlFor="rbac-policy-name" className="crm-form-label">Policy name</label>
              <input
                id="rbac-policy-name"
                className="crm-input"
                required
                placeholder="e.g. Regional AE"
                value={roleName}
                onChange={(e) => setRoleName(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-base-role" className="crm-form-label">Base role</label>
              <CrmSelect
                id="rbac-base-role"
                ariaLabel="Base role"
                value={roleBase}
                options={BASE_ROLE_OPTIONS}
                onChange={(val) => setRoleBase(val as 'rep' | 'read_only' | 'admin')}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-target-object" className="crm-form-label">Target object</label>
              <CrmSelect
                id="rbac-target-object"
                ariaLabel="Target object"
                value={roleObject}
                options={ROLE_OBJECT_OPTIONS}
                onChange={setRoleObject}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-row-scope" className="crm-form-label">Row scope</label>
              <CrmSelect
                id="rbac-row-scope"
                ariaLabel="Row scope"
                value={roleScope}
                options={ROW_SCOPE_OPTIONS}
                onChange={(val) => setRoleScope(val as 'all' | 'team' | 'owned')}
              />
            </div>
          </div>

          <div className="crm-form-grid">
            <div className="crm-form-field">
              <label htmlFor="rbac-hidden-fields" className="crm-form-label">Hidden fields (csv)</label>
              <input
                id="rbac-hidden-fields"
                className="crm-input crm-mono"
                placeholder="e.g. margin_bps, cost_cents"
                value={roleHidden}
                onChange={(e) => setRoleHidden(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-readonly-fields" className="crm-form-label">Read-only fields (csv)</label>
              <input
                id="rbac-readonly-fields"
                className="crm-input crm-mono"
                placeholder="e.g. amount_cents"
                value={roleReadonly}
                onChange={(e) => setRoleReadonly(e.target.value)}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-actors" className="crm-form-label">Assigned actor IDs (csv)</label>
              <input
                id="rbac-actors"
                className="crm-input crm-mono"
                placeholder="e.g. usr_east_ae_1, usr_east_ae_2"
                value={roleActors}
                onChange={(e) => setRoleActors(e.target.value)}
              />
            </div>
          </div>

          <div className="crm-form-footer">
            <label className="crm-checkbox-label">
              <input type="checkbox" checked={roleCanDelete} onChange={(e) => setRoleCanDelete(e.target.checked)} />
              Allow archiving records
            </label>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
              <Plus size={14} /> Save Role Policy
            </button>
          </div>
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
                  padding: '0.75rem 0.875rem',
                  border: '1px solid var(--ds-line)',
                  borderRadius: 'var(--ds-radius-sm)',
                  backgroundColor: 'var(--ds-card)',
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
        <div>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Zap size={15} style={{ color: 'var(--ds-brand)' }} /> Declarative Automation Rules
          </h2>
          <p className="crm-dim" style={{ margin: '0.1875rem 0 0' }}>
            Trigger lightweight CRM tasks, proposals, deal memories, or signed webhooks when records change.
          </p>
        </div>
        <a
          href="https://flows.archwayai.com"
          target="_blank"
          rel="noopener noreferrer"
          className="crm-btn crm-btn-sm"
        >
          <ExternalLink size={12} /> Open in Archway Flows
        </a>
      </div>

      {notice && <div className="crm-pill crm-pill-ok" style={{ width: 'fit-content' }}>{notice}</div>}
      {errorMsg && <div className="crm-pill crm-pill-danger" style={{ width: 'fit-content' }}>{errorMsg}</div>}

      <form onSubmit={handleSaveRule} className="crm-form-panel">
        <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(13.5rem, 1fr))' }}>
          <div className="crm-form-field">
            <label htmlFor="rule-name" className="crm-form-label">Rule name</label>
            <input
              id="rule-name"
              className="crm-input"
              required
              placeholder="e.g. Legal Review Alert"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="rule-trigger" className="crm-form-label">When (trigger event)</label>
            <CrmSelect
              id="rule-trigger"
              ariaLabel="Trigger event"
              value={triggerEvent}
              options={TRIGGER_EVENT_OPTIONS}
              onChange={setTriggerEvent}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="rule-action" className="crm-form-label">Do (action)</label>
            <CrmSelect
              id="rule-action"
              ariaLabel="Rule action"
              value={actionType}
              options={ACTION_TYPE_OPTIONS}
              onChange={(val) => setActionType(val as typeof actionType)}
            />
          </div>
        </div>

        <div className="crm-form-grid" style={{ gridTemplateColumns: 'minmax(10rem, 0.85fr) minmax(10rem, 0.85fr) minmax(16rem, 1.8fr) auto' }}>
          <div className="crm-form-field">
            <label htmlFor="rule-if-field" className="crm-form-label">If field</label>
            <input
              id="rule-if-field"
              className="crm-input crm-mono"
              placeholder="e.g. to_stage"
              value={filterField}
              onChange={(e) => setFilterField(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="rule-if-value" className="crm-form-label">Matches value</label>
            <input
              id="rule-if-value"
              className="crm-input"
              placeholder="e.g. negotiation"
              value={filterValue}
              onChange={(e) => setFilterValue(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor="rule-action-text" className="crm-form-label">Action title or summary</label>
            <input
              id="rule-action-text"
              className="crm-input"
              required
              placeholder="Task title or proposal headline"
              value={actionText}
              onChange={(e) => setActionText(e.target.value)}
            />
          </div>
          <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
            <Plus size={14} /> Save Rule
          </button>
        </div>
      </form>

      {rules.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No custom rules created yet. Add event-driven rules above, or open Archway Flows for multi-branch durable workflows.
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
                padding: '0.75rem 0.875rem',
                border: '1px solid var(--ds-line)',
                borderRadius: 'var(--ds-radius-sm)',
                backgroundColor: 'var(--ds-card)',
              }}
            >
              <div>
                <strong style={{ fontSize: '0.875rem' }}>{r.name}</strong>{' '}
                <span className="crm-pill crm-pill-ok" style={{ fontSize: '0.6875rem' }}>
                  <ShieldCheck size={10} /> {r.enabled ? 'Active' : 'Paused'}
                </span>
                <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem', marginTop: '0.2rem' }}>
                  When {formatHumanLabel(r.trigger_event.replace(/^crm_/, ''))} · {r.actions_json.length} {r.actions_json.length === 1 ? 'action' : 'actions'}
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
