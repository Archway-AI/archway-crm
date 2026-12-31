'use client';

import { Notice } from './Notice';
import { Checkbox, Disclosure, Switch } from '@archwayai/ui/ui';

import { ReviewLines, useSettingsReview } from './SettingsReview';
import { SettingsName } from './SettingsRows';
import {accountNames} from './EnterpriseAdminPanel';
import {PageActions} from '@archwayai/ui/frame';
import {Button, DataTable, Popover, PopoverContent, PopoverTrigger, SidePanel} from '@archwayai/ui/ui';
import {SectionTabs, SettingsPanel} from './Settings';
import {mayLeaveDraft, useDraftNavigation} from '@/lib/draft-navigation';


import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ExternalLink, Lock, Plus, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { slugify } from '@archwayai/crm-contracts';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const BASE_ROLE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'rep', label: 'Sales', hint: 'Standard sales seat' },
  { value: 'read_only', label: 'Read-Only', hint: 'View workspace data only' },
  { value: 'admin', label: 'Admin', hint: 'Full configuration access' },
];

const ROLE_OBJECT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'deal', label: 'Deals' },
  { value: 'company', label: 'Companies' },
  { value: 'person', label: 'People' },
  { value: '*', label: 'Everything' },
];

const ROW_SCOPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'owned', label: 'Only their own', hint: 'Records assigned to the user' },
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

export function NamedChoices({rawLabel, label, value, choices, change, people=false}:{
  rawLabel?:string; label:string; value:string; choices:Map<string,string>; change:(value:string)=>void; people?:boolean
}) {
  const selected = value.split(',').map(id=>id.trim()).filter(Boolean);
  const options = new Map(choices);
  for (const id of selected) if (!options.has(id)) options.set(id,people?'Unknown account (' + id + ')':fieldName(id));
  return <div className="crm-form-field">
    <span className="crm-form-label">{label}</span>
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="crm-input crm-role-choice" aria-label={label}>
          <span>{selected.map(id=>options.get(id)).join(', ')}</span>
          <ChevronDown size={14} aria-hidden="true"/>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="crm-role-options">
      {[...options].map(([id,name])=><label key={id}>
        <Checkbox checked={selected.includes(id)} onCheckedChange={checked=>
          change((checked ? [...selected,id] : selected.filter(item=>item!==id)).join(', '))}/>
        {name}
      </label>)}
      {!options.size && <p>Choices unavailable. Enter {people ? 'account numbers' : 'field keys'} below.</p>}
      <details><summary>For developers</summary>
        <label className="crm-form-field">{rawLabel}
          <input className="crm-input" value={value} onChange={e => change(e.target.value)}/>
        </label>
      </details>
      </PopoverContent>
    </Popover>
  </div>;
}

function fieldName(field: string) {
  return formatHumanLabel(field.replace(/_(cents|bps)$/, ''));
}

function roleLimits(role:RolePolicyRow, includeHidden = true) {
  return Object.entries(role.rules_json).map(([name,rule])=>[
    name==='*'?'All records':formatHumanLabel(name),
    rule.row_scope==='owned'?'Only their own':rule.row_scope==='team'?'Team and owned':'All',
    includeHidden && rule.hidden_fields?.length?'Hidden fields · '+rule.hidden_fields.map(fieldName).join(', '):'',
    rule.readonly_fields?.length?'Cannot change · '+rule.readonly_fields.map(fieldName).join(', '):'',
    ...Object.entries(rule.object_access ?? {}).filter(([,value])=>value===false).map(([key])=>'Cannot '+(key==='delete'?'archive':key)),
  ].filter(Boolean).join(' · ')).join(' / ');
}

function hiddenFields(row:RolePolicyRow) {
  return Object.entries(row.rules_json).flatMap(([object,rule]) =>
    (rule.hidden_fields ?? []).map(field => (Object.keys(row.rules_json).length>1 ? formatHumanLabel(object)+' · ' : '')+fieldName(field))
  ).join(', ') || 'Nothing hidden';
}

function roleReview(before: RolePolicyRow | null, after: RolePolicyRow | null, names: Map<string,string>) {
  const people = (row: RolePolicyRow) => row.assigned_actor_ids_json
    .map(id => names.get(id) || 'Unknown account (' + id + ')').join(', ') || 'Nobody';
  if (before && !after) return <ReviewLines lines={[
    'Role · ' + before.name,
    'People · ' + (before.assigned_actor_ids_json.map(id => names.has(id) ? names.get(id) + ' (' + id + ')' : id).join(', ') || 'Nobody'),
    'Currently hidden · ' + hiddenFields(before),
  ]}/>;
  const rows = [
    {label:'People', value:people},
    ...(before?.base_role !== after?.base_role ? [{label:'Starts from', value:(row: RolePolicyRow) => formatHumanLabel(row.base_role)}] : []),
    {label:'Records', value:(row:RolePolicyRow)=>roleLimits(row, false)},
    {label:after ? 'Hidden':'Currently hidden',value:hiddenFields},
  ];
  return <div className="crm-role-changes"><table className="crm-role-review" aria-label="Role changes">
    <thead><tr><th scope="col">Role</th>{before && <th scope="col">Before</th>}{after && <th scope="col">After</th>}</tr></thead>
    <tbody>{rows.map(({label,value}) => <tr key={label}>
      <th scope="row">{label}</th>
      {before && <td>{value(before)}</td>}
      {after && <td>{value(after)}</td>}
    </tr>)}</tbody>
  </table></div>;
}

export function assignmentChanges(before:string[],after:string[],names:Map<string,string>) {
  const describe=(ids:string[],verb:string)=>ids.length ?
    ids.length+(ids.length===1?' person '+verb+'s':' people '+verb)+' this role · '+
    ids.map(id=>names.has(id)?names.get(id)+' ('+id+')':id).join(', ') : '';
  return [describe(before.filter(id=>!after.includes(id)),'lose'),
    describe(after.filter(id=>!before.includes(id)),'gain')].filter(Boolean).join('\n');
}

class RoleConflict extends Error {
  override name = 'RoleConflict';
}

class ChangedRole extends RoleConflict {}

export async function saveCurrentRole(
  opened: RolePolicyRow | null,
  draft: RolePolicyRow,
  request = fetch,
  names: ReadonlyMap<string, string> = new Map(),
) {
  const path='/api/crm/rbac/policies';
  const response=await request(path,{cache:'no-store'});
  const data=await response.json();
  if (!response.ok || !data.ok || !Array.isArray(data.policies)) throw Error('Could not check the current role. Nothing saved.');
  const latest:RolePolicyRow|undefined=data.policies.find((p:RolePolicyRow)=>p.slug===draft.slug);
  if (opened && !latest) throw Error('This role was deleted. Nothing saved.');
  if (!opened && latest) throw Error('This role already exists. Nothing saved.');
  if (opened && latest) {
    const labels:Record<string,string>={id:'role identity',created_at:'creation date',name:'name',description:'description',base_role:'starting role',
      assigned_actor_ids_json:'people',rules_json:'record restrictions',updated_at:'last update'};
    const changed=Object.keys(labels).filter(key=>JSON.stringify(Reflect.get(opened,key))!==JSON.stringify(Reflect.get(latest,key)));
    if (changed.length) {
      const people = latest.assigned_actor_ids_json.map(id => names.get(id) ?? id + ' (name unknown)');
      throw new ChangedRole(opened.name + ' changed while you were editing. Role changed (' + changed.map(key => labels[key]).join(', ') + '). Now · ' +
        latest.name + ' · ' + formatHumanLabel(latest.base_role) + ' · ' + roleLimits(latest) +
        ' · People · ' + (people.join(', ') || 'None') + '. Your edits are still here. Reload the role to check the current people and restrictions before saving.');
    }
  }
  return request(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(draft)});
}

export function RolesAndRulesPanel({ mode, sectionPicker }: { mode: 'rbac' | 'rules'; sectionPicker?: React.ReactNode }) {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (mode !== 'rbac') return;
    const query = window.matchMedia('(max-width: 600px)');
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [mode]);
  const { review, dialog } = useSettingsReview();
  const [fields,setFields] = useState<Record<string,Map<string,string>>>({});
  const [names,setNames]=useState(new Map<string,string>());
  const [inspected, setInspected] = useState<RolePolicyRow | null>(null);
  const [editing,setEditing] = useState<RolePolicyRow|null>(null);
  const [loaded,setLoaded] = useState(false);
  const [roleConflict, setRoleConflict] = useState(false);
  const [policies, setPolicies] = useState<RolePolicyRow[]>([]);
  const [adding,setAdding] = useState(false);
  const [selectedRule, setSelectedRule] = useState<PlaybookRuleRow | null>(null);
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
      void fetch('/api/crm/metadata').then(res=>res.json()).then(({objects})=>{
        if (Array.isArray(objects)) setFields(Object.fromEntries(objects.map(object=>[
          object.slug,new Map(object.fields.map((field:{slug:string;label:string})=>[field.slug,field.label]))
        ])));
      }).catch(()=>{});
      void accountNames().then(setNames).catch(()=>{});
      const res = await fetch('/api/crm/rbac/policies').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (Array.isArray(res?.policies)) {setPolicies(res.policies);setLoaded(true);}
      else setErrorMsg('Could not read roles.');
    } else {
      const res = await fetch('/api/crm/playbook-rules').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (Array.isArray(res?.rules)) setRules(res.rules); else setErrorMsg('Could not read rules.');
    }
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveRole = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = editing?.slug ?? slugify(roleName,{prefix:'r',maxLength:62});
    if(!slug || !loaded || busy || roleConflict) return;
    if(!editing && policies.some(p=>p.slug===slug)) return setErrorMsg('This role already exists. Edit it from the list.');
    const split = (text:string)=>[...new Set(text.split(',').map(x=>x.trim()).filter(Boolean))];
    const prev = editing?.rules_json[roleObject];
    const role:RolePolicyRow = {
      slug,name:roleName.trim(),base_role:roleBase,description:editing?.description ?? undefined,
      assigned_actor_ids_json:split(roleActors),
      rules_json:{[roleObject]:{
        ...prev,object_access:{...(prev?.object_access ?? {read:true,create:true,update:true}),delete:roleCanDelete},
        hidden_fields:split(roleHidden),readonly_fields:split(roleReadonly),row_scope:roleScope,
      }},
    };
    const was = editing?.assigned_actor_ids_json ?? [];

    if (!await review('Save role')([
      'Save changes to '+role.name+'?',
      'Other roles and base administrator access stay in place.',
      assignmentChanges(was,role.assigned_actor_ids_json,names).replaceAll(' · ', ' — '),
      roleBase==='read_only' && 'Read-only prevents changes for non-admins. Only roles starting from Admin restrict admins.',
    ].filter(Boolean).join('\n'), roleReview(editing, role, names)))return;
    setBusy(true);setNotice(null);setErrorMsg(null);
    try {
      const res = await saveCurrentRole(editing, role, fetch, names);
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (editing && (res.status === 409 || res.status === 412)) {
        throw new RoleConflict(json?.error?.message || editing.name + ' changed while you were editing. Your edits are still here.');
      }
      if (!res.ok || !json?.ok) {
        setErrorMsg(json?.error?.message ?? 'Could not save role policy.');
      } else {
        setAdding(false); setEditing(null); setRoleName('');
        setNotice(`Saved role policy "${roleName.trim()}".`);
        await load();
      }
    } catch (error) {
      if (error instanceof RoleConflict) setRoleConflict(true);
      await load();
      setErrorMsg(error instanceof ChangedRole ? null : error instanceof Error ? error.message : 'Could not confirm the save. Check the list before trying again.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(ruleName, { prefix: 'r', maxLength: 62 });
    if (!slug) return;
    if (rules.some(r=>r.slug===slug)) return setErrorMsg('This rule name is already used. Choose another.');
    if (!await review('Turn on')('Turn on '+ruleName+'? When '+formatHumanLabel(triggerEvent.replace(/^crm_/,''))+' on deals '+(filterField.trim() && filterValue.trim() ? 'where '+formatHumanLabel(filterField)+' is '+filterValue : 'with no filter')+', automatically '+formatHumanLabel(actionType)+' · '+actionText)) return;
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
        setAdding(false);
        setRuleName('');
        setNotice(`Saved automation rule "${ruleName.trim()}".`);
        await load();
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'Could not confirm the save. Check the list before trying again.');
    } finally {
      setBusy(false);
    }
  };

  async function toggleRule(rule: PlaybookRuleRow, enabled: boolean) {
    const action = enabled ? 'Turn on' : 'Turn off';
    const effect = enabled ? 'It will run when its conditions match.' : 'It will no longer run.';
    if (!await review(action)(action + ' ' + rule.name + '? ' + effect)) return;

    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const read = await fetch('/api/crm/playbook-rules');
      if (!read.ok) throw new Error();
      const latest = (await read.json()).rules.find((row: PlaybookRuleRow) => row.slug === rule.slug);
      if (JSON.stringify(latest) !== JSON.stringify(rule)) {
        setErrorMsg('The rule changed. Check it before trying again.');
        await load();
        return;
      }
      const {slug, name, trigger_event, object_slug, filter_json, actions_json} = rule;
      const response = await fetch('/api/crm/playbook-rules', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({slug, name, trigger_event, object_slug, filter_json, actions_json, enabled}),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        setErrorMsg(result.error?.message || 'Could not change the rule.');
        return;
      }
      await load();
    } catch {
      setErrorMsg('Could not confirm the change. Check the rule before trying again.');
    } finally {
      setBusy(false);
    }
  }

  if(mode==='rbac') {
    const choices = new Map(fields[roleObject]);
    if (roleObject==='deal') for (const key of ['margin_bps','cost_cents','amount_cents']) {
      if (!choices.has(key)) choices.set(key,fieldName(key));
    }
    const open = (policy:RolePolicyRow|null) => {
      const key = Object.keys(policy?.rules_json ?? {})[0] ?? 'deal';
      const rule = policy?.rules_json[key];
      setRoleConflict(false);
      setEditing(policy);setAdding(true);setErrorMsg(null);setNotice(null);
      setRoleName(policy?.name ?? '');setRoleBase(policy?.base_role ?? 'rep');setRoleObject(key);
      setRoleScope(rule?.row_scope ?? 'owned');setRoleHidden(rule?.hidden_fields?.join(', ') ?? '');
      setRoleReadonly(rule?.readonly_fields?.join(', ') ?? (policy?'':'amount_cents'));
      setRoleActors(policy?.assigned_actor_ids_json.join(', ') ?? '');setRoleCanDelete(rule?.object_access?.delete ?? false);
    };
    const reloadRole = async () => {
      if (!editing || busy || (adding && dirty && !mayLeaveDraft())) return;
      setBusy(true);
      try {
        const response = await fetch('/api/crm/rbac/policies', {cache:'no-store'});
        const data = await response.json();
        if (!response.ok || !data.ok || !Array.isArray(data.policies)) throw new Error();
        const latest = data.policies.find((policy:RolePolicyRow) => policy.slug === editing.slug);
        setPolicies(data.policies);
        if (latest) open(latest);
        else setErrorMsg('This role was deleted. Nothing saved.');
      } catch {
        setErrorMsg(adding ? 'Could not reload the role. Your edits are still here.' : 'Could not reload the role. Try again.');
      } finally {
        setBusy(false);
      }
    };
    const startObject = Object.keys(editing?.rules_json ?? {})[0] ?? 'deal';
    const startRule = editing?.rules_json[startObject];
    const dirty = roleName !== (editing?.name ?? '') || roleBase !== (editing?.base_role ?? 'rep') ||
      roleObject !== startObject || roleScope !== (startRule?.row_scope ?? 'owned') ||
      roleCanDelete !== (startRule?.object_access?.delete ?? false) ||
      roleActors !== (editing?.assigned_actor_ids_json.join(', ') ?? '') ||
      roleHidden !== (startRule?.hidden_fields?.join(', ') ?? '') ||
      roleReadonly !== (startRule?.readonly_fields?.join(', ') ?? (editing?'':'amount_cents'));
    const remove = async (role:RolePolicyRow)=>{
      setInspected(null);
      const count = role.assigned_actor_ids_json.length;
      const effect = count ? (count === 1 ? 'One person loses' : count + ' people lose') +
        ' this role and may see or change more records. ' : '';
      if (!await review('Remove policy', true)('Remove the ' + role.name + ' policy?\nRemoving this policy removes its restrictions. ' +
        effect + 'Other roles and base administrator access stay in place.',
        roleReview(role, null, names))) return;
      setBusy(true);
      try {
        const response=await fetch('/api/crm/rbac/policies/'+encodeURIComponent(role.slug),{method:'DELETE'});
        const result=await response.json();
        if(!response.ok || !result.deleted) throw new Error();
        setInspected(null);setNotice('Deleted '+role.name);await load();
      }catch{setErrorMsg('Could not confirm deletion.');}finally{setBusy(false);}
    };
    const roleNameInput = <div className="crm-form-field">
              <label htmlFor="rbac-policy-name" className="crm-form-label">Name</label>
              <input
                id="rbac-policy-name"
                className="crm-input"
                required
                placeholder="e.g. Regional AE"
                value={roleName}
                onChange={(e) => setRoleName(e.target.value)}
              />
            </div>;
    const scopeInput = <div className="crm-form-field">
              <label htmlFor="rbac-row-scope" className="crm-form-label">Which ones</label>
              <CrmSelect
                id="rbac-row-scope"
                ariaLabel="Which ones"
                value={roleScope}
                options={ROW_SCOPE_OPTIONS}
                onChange={(val) => setRoleScope(val as 'all' | 'team' | 'owned')}
              />
            </div>;
    const archiveInput = <div className="crm-form-footer">
            <label className="crm-checkbox-label">
              <Checkbox checked={roleCanDelete} onCheckedChange={checked => setRoleCanDelete(checked === true)} />
              May archive records
            </label>

          </div>;
    const readOnlyInput = <NamedChoices label="Fields they cannot change" rawLabel="Read-only field keys"
      choices={choices} value={roleReadonly} change={setRoleReadonly}/>;
    return <>
      {dialog}
      <PageActions title="Roles"><Button variant={adding?'secondary':'ink'} disabled={!loaded||adding||busy} onClick={()=>open(null)}>New role</Button></PageActions>
      {notice && <p role="status">{notice}</p>}
      {roleConflict && editing && <div className={adding ? "crm-role-conflict-wide" : undefined}><Notice error title={editing.name + ' changed while you were editing.'}
        action={<Button variant="secondary" disabled={busy} onClick={() => void reloadRole()}>Reload role</Button>}>
        Reload the role to check the current people and restrictions before saving.
      </Notice></div>}
      {!adding && errorMsg && <p role="alert">{errorMsg}</p>}
      {adding && <SettingsPanel inlineActions={phone && !!editing} stackActions={phone && !!editing} title={editing?'Edit '+editing.name:'New role'} action={editing?'Review changes':'Create role'} busy={busy} submitDisabled={roleConflict} error={roleConflict ? null : errorMsg} submit={handleSaveRole}
        close={()=>{setAdding(false);setErrorMsg(null);}} dirty={dirty}>
          {roleConflict && editing && <div className="crm-role-conflict-phone"><Notice error title={editing.name + ' changed while you were editing.'}
            action={<Button type="button" variant="secondary" disabled={busy} onClick={() => void reloadRole()}>Reload role</Button>}>
            Reload the role to check the current people and restrictions before saving.
          </Notice></div>}
          {roleConflict && errorMsg && <p role="alert">{errorMsg}</p>}
          <div className="crm-pairs crm-role-editor">
            {roleNameInput}
            <div className="crm-form-field">
              <label htmlFor="rbac-base-role" className="crm-form-label">Starts from</label>
              <CrmSelect
                id="rbac-base-role"
                ariaLabel="Starts from"
                value={roleBase}
                options={BASE_ROLE_OPTIONS}
                onChange={(val) => setRoleBase(val as 'rep' | 'read_only' | 'admin')}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="rbac-target-object" className="crm-form-label crm-setting-label">Records</label>
              <CrmSelect
                id="rbac-target-object"
                ariaLabel="Records"
                value={roleObject}
                options={ROLE_OBJECT_OPTIONS}
                onChange={setRoleObject}
              />
            </div>
            {!(phone && editing) && scopeInput}
          </div>
          <NamedChoices label={phone && editing ? 'Cannot see' : 'Hidden fields'} rawLabel="Hidden field keys"
            choices={choices} value={roleHidden} change={setRoleHidden}/>
          {!(phone && editing) && readOnlyInput}
          <NamedChoices label={phone && editing ? 'Person' : 'People with this role'} people rawLabel="Account numbers, comma separated"
            choices={names} value={roleActors} change={setRoleActors}/>
          {phone && editing ? <Disclosure summary="More" openOnError>
            <div className="crm-setting-stack">{scopeInput}{readOnlyInput}{archiveInput}</div>
          </Disclosure> : archiveInput}
      </SettingsPanel>}
      {inspected && <SidePanel title={phone ? 'Roles' : inspected.name} onClose={()=>setInspected(null)}>
        <div className="crm-setting-stack">
          {phone && <>{sectionPicker}<strong>{inspected.name}</strong></>}
          <ReviewLines lines={[
            'People · ' + (inspected.assigned_actor_ids_json.map(id=>names.get(id) || 'Unknown account (' + id + ')').join(', ') || 'None'),
            'Records · ' + roleLimits(inspected, false),
            'Cannot see · ' + hiddenFields(inspected),
          ]}/>
          {Object.keys(inspected.rules_json).length===1 && <Button variant="secondary" onClick={()=>{open(inspected);setInspected(null);}}>Edit role</Button>}
          <details className="crm-form-tools">
            <summary>More</summary>
            <p>Starts from {formatHumanLabel(inspected.base_role)}</p>
            <Button variant="secondary" disabled={busy} onClick={()=>void remove(inspected)}>Delete role</Button>
          </details>
        </div>
      </SidePanel>}
      {loaded && (policies.length ? <DataTable label="Roles" rows={policies} rowId={p=>p.slug} columns={[
        {id:'name',label:'Role',width:'24%',phone:'primary',cell:p=>
          <button className="crm-role-name" disabled={busy} onClick={() => setInspected(p)}>
            {p.name}
            <small className="crm-help block">{p.assigned_actor_ids_json.map(id => names.get(id) || 'Not known').join(', ') || 'Nobody yet'}</small>
          </button>},
        {id:'base',label:'Starts from', phone:'extra',width:'13%',cell:p=>p.base_role==='rep'?'Sales':formatHumanLabel(p.base_role)},
        {id:'records',label:'Records',width:'13%',phone:'value',cell:p=>Object.keys(p.rules_json).map(key=>ROLE_OBJECT_OPTIONS.find(o=>o.value===key)?.label || formatHumanLabel(key)).join(', ')},
        {id:'scope',label:'Sees', phone:'extra',cell:p=>Object.values(p.rules_json).map(rule=>rule.row_scope==='owned'?'Only their own':rule.row_scope==='team'?'Team and owned':'All').join(', ')},
        {id:'hidden',label:'Cannot see', phone:'extra',cell:p=>hiddenFields(p)},
      ]} rowActions={role => (<>
        {!adding && Object.keys(role.rules_json).length===1 && <Button variant="secondary" disabled={busy} onClick={()=>open(role)}>Edit</Button>}
      </>
      )}/> : <p>No custom roles yet</p>)}
      <p className="crm-dim">A person without a role here follows their base role: admin, sales or read only.</p>
    </>;
  }
  return <>
    {dialog}
      <PageActions title="Rules">
      <a className="crm-btn" href="https://flows.archwayai.com" target="_blank" rel="noopener noreferrer">Open in Automations</a>
      <Button variant={adding?'secondary':'ink'} disabled={adding} onClick={()=>setAdding(true)}>Add a rule</Button>
    </PageActions>
    {notice && <p role="status">{notice}</p>}
    {!adding && errorMsg && <p role="alert">{errorMsg}</p>}
    {adding && <SettingsPanel title="Add a rule" dirty={Boolean(ruleName || triggerEvent!=='crm_deal_stage_changed' || filterField!=='to_stage' || filterValue!=='negotiation' || actionType!=='create_task' || actionText!=='Review legal MSA redlines before closing')} busy={busy} error={errorMsg}
      submit={handleSaveRule} close={()=>{setAdding(false);setRuleName('');setFilterValue('negotiation');setFilterField('to_stage');setActionType('create_task');setTriggerEvent('crm_deal_stage_changed');setActionText('Review legal MSA redlines before closing');}} action="Turn on">
        <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))' }}>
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

        <div className="crm-form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))' }}>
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
        </div>
    </SettingsPanel>}
    {rules.length ? <DataTable label="Rules" rows={rules} rowId={r=>r.slug} columns={[
      {id:'name',label:'Rule',width:'29%',phone:'primary',cell:r=>r.name},
      {id:'when',label:'When',phone:'secondary',cell:r=>r.trigger_event.replace(/^crm_/,'')==='deal_stage_changed'?'A deal changes stage':formatHumanLabel(r.trigger_event.replace(/^crm_/,''))},
      {id:'if',label:'Only if',phone:'extra',cell:r=>{
        const filter = r.filter_json;
        if (!filter) return 'Always';
        if (filter.op === 'eq' && filter.field === 'to_stage' && typeof filter.value === 'string' && Object.keys(filter).length === 3) {
          return 'Moves to ' + formatHumanLabel(filter.value);
        }
        return Object.entries(filter).map(([k,v])=>formatHumanLabel(k)+' '+String(v)).join(', ');
      }},
      {id:'then',label:'Then',phone:'value',cell:r=>r.actions_json.map(a=>(a.type==='create_task'?'Make a task · ':formatHumanLabel(String(a.type))+' · ')+String(a.title ?? a.summary ?? a.headline ?? a.event_type ?? '')).join(', ')},
      {id:'status',label:'On',align:'right',width:'5rem',phone:'state',cell:r=>typeof r.enabled === 'boolean'
        ? <Switch aria-label={r.name} checked={r.enabled} disabled={busy} onCheckedChange={enabled => void toggleRule(r, enabled)} />
        : '—'},
    ]} onOpen={setSelectedRule} rowLabel={r=>r.name}/> : !errorMsg && <p>No custom rules yet</p>}
    {selectedRule && <SidePanel title={selectedRule.name} onClose={() => setSelectedRule(null)}>
      <div className="crm-setting-stack">
        <p>{formatHumanLabel(selectedRule.object_slug)} · {formatHumanLabel(selectedRule.trigger_event.replace(/^crm_/,''))}</p>
        <Button variant="secondary" disabled={busy} onClick={async()=>{
          setSelectedRule(null);
          if(!await review('Delete rule', true)('Delete '+selectedRule.name+'? It will no longer run.'))return;
          setBusy(true);
          try {
            const response = await fetch('/api/crm/playbook-rules/'+encodeURIComponent(selectedRule.slug),{method:'DELETE'});
            if(!response.ok) throw new Error();
            await load();
          } catch {setErrorMsg('Could not confirm deletion.');} finally {setBusy(false);}
        }}>Delete</Button>
      </div>
    </SidePanel>}
  </>;
}
