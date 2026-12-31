import { Notice } from './Notice';
import { Disclosure } from '@archwayai/ui/ui';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';

type Fields = Record<string, unknown>;
const hidden = new Set([
  'id',
  'record_id',
  'object_slug',
  'thread_key',
  'cadence_run_id',
  'trace',
  'record_title',
  'record_name',
]);
const references = new Map([
  ['stage_slug', 'stage'],
  ['stage_id', 'stage'],
  ['target_stage', 'stage'],
  ['owner_id', 'owner'],
  ['company_id', 'company'],
  ['person_id', 'person'],
  ['contact_id', 'person'],
  ['primary_person_id', 'person'],
  ['assignee_id', 'assignee'],
  ['assignee_actor_id', 'assignee'],
]);

const knownFields = new Set([
  'reason',
  'summary',
  'priority',
  'assignee_id',
  'assignee_actor_id',
  'apply_fields',
  'body_text',
  'currency',
  'title',
  'name',
  'owner_name',
  'stage_name',
  'company_name',
  'person_name',
  'close_date',
  'due_date',
  'first_name',
  'last_name',
  'object_slug',
]);
const knownStages = new Set(['qualification', 'sample_review', 'proposal', 'negotiation', 'closed_won', 'closed_lost']);

function fieldLabel(key: string) {
  const reference = references.get(key);
  if (reference) return formatHumanLabel(reference);
  if (key === 'close_date') return 'Expected close';
  if (key === 'probability_bps') return 'Chance';
  if (key.endsWith('_cents')) return formatHumanLabel(key.slice(0, -6));
  return formatHumanLabel(knownFields.has(key) ? key : key.replace(/_(id|slug)$/, ''));
}

type Names = Map<string, string>;
type Action = {
  id?: string;
  title?: string;
  rationale?: string;
  kind: string;
  payload: Fields;
  record_id?: string | null;
  object_slug?: string | null;
};
type Context = {
  sessionOnly?: boolean;
  id?: string;
  sessionRecord?: string | null;
  recordObjectSlug?: string | null;
  citations?: { href: string; label: string }[];
  recordId?: string | null;
  recordTitle?: string | null;
};

function recordSummary(value: unknown, names: Names) {
  const items = Array.isArray(value) ? value : [value];
  const labels = items.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Fields;
    const id = row.record_id ?? row.id;
    return id == null ? [] : [names.get(String(id)) || 'name unavailable'];
  });
  if (!labels.length || labels.length !== items.length) return '';
  return labels.length + (labels.length === 1 ? ' record' : ' records') + ' · ' + labels.join(', ');
}

function describe(key: string, value: unknown, fields: Fields, currency: string, names: Names): string {
  const reference = references.get(key);
  const label = fieldLabel(key);
  const line = (text: string) => label + ' · ' + text;
  if (value == null || value === '') return line('Empty');
  const summary = recordSummary(value, names);
  const onlyReferences =
    summary && [value].flat().every((item) => Object.keys(item as Fields).every((k) => hidden.has(k) || k === 'name'));
  if (onlyReferences) return line(summary);
  if (Array.isArray(value)) {
    const items = value.map((item) => describe(key, item, fields, currency, names)).filter(Boolean);
    return value.length ? items.join(', ') : line('[]');
  }
  if (typeof value === 'object') {
    if (!Object.keys(value).length) return line('{}');
    const items = rows(value as Fields, currency, names);
    return items.length ? line([summary, ...items].filter(Boolean).join(', ')) : '';
  }
  if (reference) {
    if (value === 'You') return line('You');
    const name = names.get(String(value));
    if (name) return line(name);
    if (reference === 'stage' && knownStages.has(String(value))) {
      return line(formatHumanLabel(String(value)));
    }
    return line('Name unavailable');
  }
  if (key.endsWith('_cents') && Number.isFinite(Number(value))) {
    return line(formatCurrencyCents(Number(value), /^[a-z]{3}$/i.test(currency) ? currency : ''));
  }
  if (key === 'probability_bps' && Number.isFinite(Number(value))) return line(Number(value) / 100 + '%');
  if (typeof value === 'string' && /(_date|_at|_on|^date)$/.test(key) && /^\d{4}-\d\d-\d\d(T|$)/.test(value)) {
    return line(formatShortDate(value.slice(0, 10)) + (value.includes('T') && Number.isFinite(Date.parse(value)) ? ' at ' + new Date(value).toLocaleTimeString('en-GB', {hour:'2-digit',minute:'2-digit',timeZone:'UTC'}) + ' UTC' : ''));
  }
  if (/_id$/.test(key)) return line('Identifier available under For developers');
  return line(typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value));
}

function rows(fields: Fields, fallback = '', names: Names = new Map()): string[] {
  const currency = String(fields.currency ?? fields.currency_code ?? fallback);
  return Object.entries(fields)
    .filter(([key]) => !hidden.has(key))
    .flatMap(([key, value]) => {
      if (
        ['patch', 'fields', 'record', 'after'].includes(key) &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        return rows(value as Fields, currency, names);
      }
      return describe(key, value, fields, currency, names);
    })
    .filter(Boolean);
}

export function confirmedRecord(reply: Fields, expectedId?: string | null) {
  if (reply.applied === false || (reply.status != null &&
      !['executed', 'applied', 'completed', 'created', 'updated', 'success'].includes(String(reply.status)))) return null;
  const id = object(reply.record).id;
  return reply.ok === true && typeof id === 'string' && id.trim() && (!expectedId || expectedId === id) ? id : null;
}

export type ProposalRequest = { path: string; method: 'POST' | 'PATCH'; body: Fields };

export function sendProposal<T>(
  request: ProposalRequest,
  send: (path: string, method: 'POST' | 'PATCH', body: Fields) => Promise<T>,
) {
  return send(request.path, request.method, request.body);
}

function object(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

export function reviewProposal(action: Action, context: Context = {}) {
  const { kind, payload: p, record_id, object_slug } = action;
  const names: Names = new Map();
  const citedObjects = new Map<string, string>();
  for (const { href, label } of context.citations ?? []) {
    const match = href.match(/^\/records\/([^/]+)\/([^/?#]+)/);
    if (match && typeof label === 'string' && label.trim() && label !== href && label !== match[2]) {
      names.set(match[2], label);
      citedObjects.set(match[2], match[1]);
    }
  }
  if (context.recordId && context.recordTitle?.trim() && context.recordTitle !== context.recordId && context.recordTitle !== 'Record name unavailable') names.set(context.recordId, context.recordTitle);
  const text = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v.trim()) ?? '';
  const queue: ProposalRequest = {
    path: 'agent/ask/execute',
    method: 'POST',
    body: { session_id: context.id, action_id: action.id, mode: 'queue_autopilot' },
  };
  let request: ProposalRequest = { ...queue, body: { ...queue.body, mode: 'execute' } };
  const slug = object_slug || 'deal';
  // Ask queues the stored action by ID. Its target order differs from task and note execution.
  const queueId = record_id || (typeof p.deal_id === 'string' ? p.deal_id : '') || context.sessionRecord || '';
  const queued = kind === 'stage_move' || kind === 'queue_autopilot_proposal';
  const recordWrite = kind === 'update_record' || kind === 'create_record';
  const thread =
    typeof p.thread_key === 'string' ? p.thread_key : object_slug && record_id ? object_slug + ':' + record_id : '';
  const run = kind === 'pause_cadence';
  const recordAction = kind === 'create_task' || kind === 'log_note';
  let target = record_id || '';
  let targetSlug = slug;
  let problem = '';
  const { before, ...stored } = p;
  let changes: Fields = stored;
  const path = 'objects/' + encodeURIComponent(slug);
  if (queued) {
    request = queue;
    target = queueId;
    changes = Object.fromEntries(Object.entries(stored).filter(([key]) => key !== 'deal_id'));
  } else if (recordAction) {
    target = String(p.record_id ?? record_id ?? '');
    targetSlug = String(p.object_slug ?? object_slug ?? 'deal');
    changes =
      kind === 'create_task'
        ? {
            title: String(p.title ?? action.title ?? ''),
            priority: p.priority === 'urgent' || p.priority === 'high' ? p.priority : 'normal',
            ...(typeof p.due_at === 'string' ? { due_at: p.due_at } : {}),
            assignee_id: typeof p.assignee_id === 'string' ? p.assignee_id : 'You',
          }
        : {
            summary: String(p.summary ?? action.title ?? ''),
            body_text: String(p.body_text ?? action.rationale ?? ''),
          };
  } else if (run) {
    target = String(p.cadence_run_id ?? record_id ?? '');
    changes = { reason: typeof p.reason === 'string' ? p.reason : 'Paused via Revenue Agent Ask' };
    if (!target.trim() || (p.cadence_run_id != null && typeof p.cadence_run_id !== 'string')) {
      problem = 'Missing or unreadable sequence run ID.';
      target = '';
    }
  } else if (kind === 'assign_thread') {
    const split = thread.indexOf(':');
    targetSlug = split > 0 ? thread.slice(0, split) : '';
    target = split > 0 ? thread.slice(split + 1) : '';
    changes = text(p.assignee_actor_id) ? { assignee_actor_id: text(p.assignee_actor_id).trim() } : {};
    if (!target.trim()) problem = 'Missing or unreadable thread key.';
  } else if (recordWrite) {
    const edit = kind === 'update_record';
    const fields = Object.entries(object(edit ? (p.patch ?? p.fields) : (p.fields ?? p.record)));
    changes = Object.fromEntries(fields.filter(([key]) => !hidden.has(key)));
    request = {
      method: edit ? 'PATCH' : 'POST',
      path: path + '/records' + (edit ? '/' + encodeURIComponent(target) : ''),
      body: changes,
    };
    if (!edit) target = '';
    if (!object_slug || (edit && !record_id)) problem = 'Missing record type or ID.';
    if (fields.length !== Object.keys(changes).length) {
      problem = 'This edit contains hidden record information. Ask again before approving.';
    }
  } else if (kind === 'enrich_record') {
    changes = { record_ids: [target], apply_fields: p.apply_fields !== false };
    request = { path: path + '/enrich-batch', method: 'POST', body: changes };
    if (!object_slug || !record_id) problem = 'Missing record type or ID.';
  } else if (kind === 'propose_schema_field' || kind === 'start_field_backfill') {
    const schema = kind === 'propose_schema_field';
    targetSlug = text(p.object_slug, object_slug) || (schema ? '' : 'deal');
    target = '';
    changes = {
      object_slug: targetSlug,
      field_slug: text(p.field_slug),
      ...(schema
        ? {
            label: text(p.label, p.field_slug),
            field_type: text(p.field_type) || 'text',
            ...(Array.isArray(p.options) ? { options: p.options } : {}),
            run_backfill: false,
          }
        : {
            prompt: text(p.prompt, action.rationale),
            mode: p.mode === 'apply' ? 'apply' : 'propose',
            max_records: typeof p.max_records === 'number' ? p.max_records : 50,
          }),
    };
    request = { path: schema ? 'agent/ask/apply-schema' : 'agents/backfill-field', method: 'POST', body: changes };
  }
  const expected = context.recordId || record_id || (names.size === 1 ? names.keys().next().value : '');
  if (context.sessionOnly && request.path !== 'agent/ask/execute') {
    request = queue;
    target = queueId;
    targetSlug = slug;
  }
  const ids = [record_id, p.record_id, p.deal_id, target].filter((id) => id != null && id !== '');
  const threadConflict = p.thread_key != null && p.thread_key !== targetSlug + ':' + (record_id || target);
  const targetType = citedObjects.get(target);
  const mismatch =
    new Set(ids).size > 1 ||
    threadConflict ||
    (targetType && targetType !== targetSlug && !run) ||
    (object_slug && p.object_slug && object_slug !== p.object_slug) ||
    (kind === 'assign_thread' && p.object_slug && p.object_slug !== targetSlug) ||
    (target &&
      !run &&
      ((expected && target !== expected) || (context.recordObjectSlug && targetSlug !== context.recordObjectSlug))) ||
    (kind === 'assign_thread' && object_slug && object_slug !== targetSlug);
  const label = (id: string) => names.get(id) || 'Record name unavailable';
  if (!problem && (queued || recordAction) && !target.trim()) problem = 'The target record is unavailable.';
  const unreadable = !run && target && !names.has(target);
  if (!problem && unreadable) problem = 'The record could not be read.';
  if (mismatch) {
    const conflict = threadConflict
      ? 'The linked thread'
      : p.deal_id && p.deal_id !== record_id
        ? label(String(p.deal_id))
        : 'The proposed target';
    problem =
      'This would change a different record. ' + conflict + ' does not match ' + label(expected || target) + '.';
  }
  const address = run
    ? target
      ? 'Target · Selected sequence run'
      : ''
    : kind === 'assign_thread'
      ? 'Thread · ' + label(target)
      : target
        ? 'Target · ' + label(target) + ' · ' + formatHumanLabel(targetSlug)
        : targetSlug && action.id
          ? 'Target · ' + formatHumanLabel(targetSlug)
          : '';
  const heading = [problem, address].filter(Boolean).join(' ');
  const previous = object(before);
  const next = rows(changes, String(previous.currency ?? previous.currency_code ?? ''), names);
  if (kind === 'assign_thread' && !text(p.assignee_actor_id)) next.push('Assigns it to you');
  const queueTarget = queueId ? formatHumanLabel(slug) + ' · ' + label(queueId) : 'No linked record';
  const queueProblem =
    !problem && queueId && target && !run && (queueId !== target || targetSlug !== slug)
      ? 'The queue points to a different record.'
      : !run && queueId && !names.has(queueId) ? 'The record could not be read.' : '';
  const queueAllowed = !queueProblem && !problem && next.length > 0;
  return {
    heading,
    conflict: mismatch ? {expected:label(expected || ''), proposed:label(ids.find(id => typeof id === 'string' && id !== expected) as string || target)} : null,
    task: kind === 'create_task' ? {
      target: label(target), type: formatHumanLabel(targetSlug), title: String(changes.title),
      assignee: changes.assignee_id === 'You' ? 'You' : names.get(String(changes.assignee_id)) || 'Name unavailable',
      due: changes.due_at ? describe('due_at', changes.due_at, changes, '', names).split(' · ').slice(1).join(' · ') : null,
      priority: formatHumanLabel(String(changes.priority)),
    } : null,
    next,
    allowed: !problem && next.length > 0,
    names,
    request,
    queue,
    unreadableId: unreadable ? target : !run && queueId && !names.has(queueId) ? queueId : null,
    queueTarget,
    queueProblem,
    queueAllowed,
  };
}

export function hasProposalChanges(payload: Fields) {
  return reviewProposal({ kind: '', payload }).allowed;
}

export function ProposalChanges({
  kind,
  inline = false,
  payload,
  review = reviewProposal({ kind, payload }),
}: Action & { inline?: boolean; review?: ReturnType<typeof reviewProposal> }) {
  const { next, heading, names, task } = review;
  const before =
    payload.before && typeof payload.before === 'object'
      ? rows(payload.before as Fields, String(payload.currency ?? ''), names)
      : [];
  const [field, ...after] = (next[0] ?? '').split(' · ');
  const prior = before.find(line => line.startsWith(field + ' · '));
  const creates = ['create_record', 'create_task', 'log_note', 'create_pipeline', 'add_stage'].includes(kind);
  return (
    <div className="crm-changes">
      {review.conflict ? <>
        <Notice error title="The target changed." />
        <div className="crm-target"><span>Expected</span><p>{review.conflict.expected === 'Record name unavailable' ? 'Not known' : review.conflict.expected}</p></div>
        <div className="crm-target"><span>Proposed target</span><p>{review.conflict.proposed === 'Record name unavailable' ? 'Not known' : review.conflict.proposed}</p></div>
      </> : task && !review.allowed && <strong role="alert">{heading}</strong>}
      {review.conflict && next.length === 1 && after.length ? <dl className="crm-plain-facts">
        <dt>Field</dt><dd>{field}</dd>
        <dt>Before</dt><dd>{prior ? prior.slice(field.length + 3) : 'Not known'}</dd>
        <dt>After</dt><dd>{after.join(' · ')}</dd>
      </dl> : task ? <dl className="crm-plain-facts">
        <dt>{task.type}</dt><dd>{task.target}</dd>
        <dt>Task</dt><dd>{task.title}</dd>
        <dt>Assigned to</dt><dd>{task.assignee}</dd>
        <dt>Due</dt><dd>{task.due ?? 'No due date'}</dd>
        {task.priority !== 'Normal' && <><dt>Priority</dt><dd>{task.priority}</dd></>}
      </dl> : <>
        {!review.conflict && heading && <strong>{heading}</strong>}
        <dl className="crm-change-values">
          {!creates && <div>
            <dt>Before</dt>
            <dd>{before.length ? <ul>{before.map((value, index) => <li key={index}>{value}</li>)}</ul>
              : 'Current values unavailable'}</dd>
          </div>}
          <div>
            <dt>{creates ? 'New item' : 'After'}</dt>
            <dd>{next.length ? <ul>{next.map((value, index) => <li key={index}>{value}</li>)}</ul>
              : 'No changes available to review'}</dd>
          </div>
        </dl>
      </>}
      {review.conflict && <p className="crm-muted">Ask again to review a change to the right {review.request.path.includes('/deal/') || task?.type === 'Deal' ? 'deal' : 'record'}.</p>}
      {!review.conflict && review.request === review.queue && <span>Queues this proposal for review.</span>}
      {Boolean(review.queue.body.action_id) && review.request !== review.queue && review.allowed &&
        <span>{review.queueProblem || (task ? 'Request approval places this exact task in Today for review.' : 'Queue for later · ' + review.queueTarget)}</span>}
      <Disclosure summary={inline ? 'Request details' : 'For developers'}>
        {review.conflict && <p>{heading}</p>}
        {review.unreadableId && <span>Record ({review.unreadableId})</span>}
        {Boolean(review.queue.body.action_id) && review.request !== review.queue &&
          <pre>{JSON.stringify(review.queue, null, 2)}</pre>}
        <pre>{JSON.stringify(review.queue.body.action_id ? review.request : payload, null, 2)}</pre>
      </Disclosure>
    </div>
  );
}
