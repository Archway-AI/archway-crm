import { sha256Hex } from '@archwayai/crm-contracts/server';
import type { Pool, PoolClient } from 'pg';
import { isPrivateOrBlockedHost } from './enterprise.js';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext, type BeforeRecordCommit } from './repository.js';

const V23_CACHE_TTL_MS = 30_000;
const V23_CACHE_MAX_ORGS = 2_000;

interface V23OrgCacheBucket {
  workspacePolicy?: { value: WorkspacePolicy; expiresAt: number };
  validationRules?: { value: ValidationRuleRow[]; expiresAt: number };
  formulaFields?: { value: FormulaFieldRow[]; expiresAt: number };
}

const v23CacheByPool = new WeakMap<Pool, Map<string, V23OrgCacheBucket>>();

function getV23OrgBucket(pool: Pool, orgId: string): V23OrgCacheBucket {
  let poolMap = v23CacheByPool.get(pool);
  if (!poolMap) {
    poolMap = new Map();
    v23CacheByPool.set(pool, poolMap);
  }
  let bucket = poolMap.get(orgId);
  if (!bucket) {
    if (poolMap.size >= V23_CACHE_MAX_ORGS) {
      const oldest = poolMap.keys().next().value;
      if (oldest !== undefined) poolMap.delete(oldest);
    }
    bucket = {};
    poolMap.set(orgId, bucket);
  }
  return bucket;
}

export function invalidateV23OrgCache(
  pool: Pool,
  orgId: string,
  key?: keyof V23OrgCacheBucket,
): void {
  const poolMap = v23CacheByPool.get(pool);
  if (!poolMap) return;
  if (!key) {
    poolMap.delete(orgId);
    return;
  }
  const bucket = poolMap.get(orgId);
  if (bucket) delete bucket[key];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WorkspaceFileRoot = 'knowledge' | 'skills';
export type WorkspaceFileScope = 'workspace' | 'user' | 'system';

export interface VirtualPath {
  root: WorkspaceFileRoot;
  scope: WorkspaceFileScope;
  /** `<root>/<scope>/<rest>`. */
  normalizedPath: string;
}

export interface WorkspaceFileEntry {
  /** Null for built-in system skills, which are not stored. */
  id: string | null;
  root: WorkspaceFileRoot;
  scope: WorkspaceFileScope;
  /** The virtual path. User files never show whose they are, because only their owner can see them. */
  path: string;
  title: string;
  tldr: string | null;
  etag: string;
  size_bytes: number;
  read_only: boolean;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface WorkspaceFile extends WorkspaceFileEntry {
  content_markdown: string;
  frontmatter_json: Record<string, unknown>;
}

export interface WorkspaceFileHit {
  root: WorkspaceFileRoot;
  scope: WorkspaceFileScope;
  path: string;
  title: string;
  tldr: string | null;
  snippet: string;
  score: number;
}

export interface PutWorkspaceFileInput {
  path: string;
  content_markdown: string;
  /** Defaults to the first heading, then to the file name. */
  title?: string;
  tldr?: string | null;
  frontmatter?: Record<string, unknown>;
  /** Refuses the write unless the stored file still has this etag. Null means the file must not exist yet. */
  expected_etag?: string | null;
}

export type UserMemoryKind = 'preference' | 'follow_up' | 'correction' | 'context';

export interface UserAgentMemoryRow {
  id: string;
  org_id: string;
  actor_id: string;
  kind: UserMemoryKind;
  content: string;
  source_session_id: string | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface UserPreferenceCandidate {
  kind: Exclude<UserMemoryKind, 'context'>;
  content: string;
}

export type PolicyChannel = 'in_app' | 'agents' | 'api';
export type PolicyDomain = 'data_model' | 'playbooks' | 'connectors' | 'deletion';
export type PolicyAccess = 'owners_only' | 'owners_and_admins' | 'no_one';
export type WorkspacePolicy = Record<PolicyChannel, Record<PolicyDomain, PolicyAccess>>;
export type WorkspacePolicyPatch = Partial<Record<PolicyChannel, Partial<Record<PolicyDomain, PolicyAccess>>>>;

/**
 * `ActorContext` has no owner role. A caller that can tell owners from admins sets `workspaceOwner`; without
 * it every admin counts as an owner.
 */
export type PolicyActor = ActorContext & { workspaceOwner?: boolean };

export type AgentPermissionMode = 'ask_every_time' | 'always_allow' | 'never';

export interface UserAgentSettings {
  record_writes: AgentPermissionMode;
  external_http: AgentPermissionMode;
  /** Cannot be turned off. */
  delete_always_confirms: true;
}

export type ExclusionSourceKind = 'email' | 'calendar' | 'booking' | 'transcript';

export interface ExclusionCategory {
  slug: string;
  name: string;
  description: string;
  applies_to: ExclusionSourceKind[];
  enabled: boolean;
  /** Whole words or phrases that exclude an item on their own. */
  keywords?: string[];
}

export type CaptureMode = 'off' | 'on_reply' | 'on_outbound' | 'always';

export interface EffectiveCapturePolicy {
  mailbox_key: string;
  capture_mode: CaptureMode;
  exclusion_categories_json: ExclusionCategory[];
  /** Where the values came from: this mailbox, the org default, or the built-in default. */
  source: 'mailbox' | 'org_default' | 'built_in';
  updated_by: string | null;
  updated_at: Date | null;
}

export interface UpsertCapturePolicyInput {
  /** Defaults to the org-wide policy. */
  mailbox_key?: string;
  capture_mode?: CaptureMode;
  /** Replaces the whole list. An empty list excludes nothing. */
  exclusion_categories?: ExclusionCategory[];
}

export interface ExcludedActivityRow {
  id: string;
  org_id: string;
  source_kind: ExclusionSourceKind;
  category_slug: string;
  category_name: string;
  subject: string;
  sender_email: string | null;
  snippet: string | null;
  payload_json: Record<string, unknown>;
  status: 'quarantined' | 'restored';
  restored_by: string | null;
  restored_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface QuarantineActivityInput {
  source_kind: ExclusionSourceKind;
  category_slug: string;
  category_name: string;
  subject: string;
  sender_email?: string | null;
  snippet?: string | null;
  payload?: Record<string, unknown>;
  /** Stable id of the source item. With it, repeated sweeps return the first row, even after a restore. */
  source_ref?: string;
}

export interface DeletedItem {
  object_slug: string;
  id: string;
  title: string;
  owner_id: string | null;
  archived_at: Date;
}

export type McpConnectorTransport = 'streamable_http' | 'archway_estate';
export type McpConnectorAuthMode = 'none' | 'sealed_vault_ref' | 'connect_binding_ref' | 'estate_oidc';
export type McpConnectorStatus = 'active' | 'paused' | 'error';

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  readOnlyHint: boolean;
  inputSchema: Record<string, unknown>;
}

export interface McpConnectorRow {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  endpoint_url: string;
  transport: McpConnectorTransport;
  auth_mode: McpConnectorAuthMode;
  credential_ref: string | null;
  allow_in_playbooks: boolean;
  allow_writes: boolean;
  status: McpConnectorStatus;
  discovered_tools_json: DiscoveredMcpTool[];
  last_discovered_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** On update, omitted optional fields keep their stored value. */
export interface UpsertMcpConnectorInput {
  slug: string;
  name: string;
  endpoint_url: string;
  transport?: McpConnectorTransport;
  auth_mode?: McpConnectorAuthMode;
  /** `vault:...` or `connect:<profile>/<binding>`, matching `auth_mode`. Never a raw secret. */
  credential_ref?: string | null;
  allow_in_playbooks?: boolean;
  allow_writes?: boolean;
  status?: McpConnectorStatus;
}

export interface ValidationRuleRow {
  id: string;
  org_id: string;
  object_slug: string;
  slug: string;
  name: string;
  description: string | null;
  enabled: boolean;
  conditions_json: Record<string, unknown>;
  requirements_json: Record<string, unknown>;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** On update, omitted optional fields keep their stored value and a null description clears it. */
export interface UpsertValidationRuleInput {
  object_slug: string;
  slug: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  conditions?: Record<string, unknown>;
  requirements?: Record<string, unknown>;
}

export type FormulaOutputType = 'number' | 'currency' | 'text' | 'boolean';

export interface FormulaFieldRow {
  id: string;
  org_id: string;
  object_slug: string;
  slug: string;
  label: string;
  description: string | null;
  output_type: FormulaOutputType;
  expression: string;
  enabled: boolean;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** On update, omitted optional fields keep their stored value and a null description clears it. */
export interface UpsertFormulaFieldInput {
  object_slug: string;
  slug: string;
  label: string;
  expression: string;
  description?: string | null;
  output_type?: FormulaOutputType;
  enabled?: boolean;
}

export type PlaybookRunStatus = 'queued' | 'running' | 'held' | 'completed' | 'failed' | 'skipped' | 'dismissed';

export interface PlaybookRunRow {
  id: string;
  org_id: string;
  playbook_slug: string;
  trigger_event_id: string;
  trigger_event_name: string;
  status: PlaybookRunStatus;
  actions_executed_json: unknown[];
  completed_steps_json: Array<{ step_index: number; completed_at: string; result: unknown }>;
  resume_from_step: number;
  held_reason: string | null;
  error_message: string | null;
  started_at: Date;
  finished_at: Date | null;
}

export interface MeetingPrepCorrection {
  text: string;
  section: string | null;
  actor_id: string;
  created_at: string;
}

export interface MeetingPrepRow {
  id: string;
  org_id: string;
  booking_id: string | null;
  object_slug: string;
  record_id: string;
  title: string;
  brief_markdown: string;
  attendees_json: unknown[];
  talking_points_json: unknown[];
  risk_flags_json: unknown[];
  kb_sources_json: unknown[];
  user_corrections_json: MeetingPrepCorrection[];
  generated_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertMeetingPrepInput {
  /** Updates this prep. Without it, the prep for `booking_id` is updated, or a new one is created. */
  id?: string;
  booking_id?: string | null;
  object_slug: string;
  record_id: string;
  title: string;
  brief_markdown: string;
  attendees?: unknown[];
  talking_points?: unknown[];
  risk_flags?: unknown[];
  kb_sources?: unknown[];
  generated_by?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const FILE_ROOTS: readonly WorkspaceFileRoot[] = ['knowledge', 'skills'];
const FILE_SCOPES: readonly WorkspaceFileScope[] = ['workspace', 'user', 'system'];
const MEMORY_KINDS: readonly UserMemoryKind[] = ['preference', 'follow_up', 'correction', 'context'];
const POLICY_CHANNELS: readonly PolicyChannel[] = ['in_app', 'agents', 'api'];
const POLICY_DOMAINS: readonly PolicyDomain[] = ['data_model', 'playbooks', 'connectors', 'deletion'];
const POLICY_ACCESS: readonly PolicyAccess[] = ['owners_only', 'owners_and_admins', 'no_one'];
const PERMISSION_MODES: readonly AgentPermissionMode[] = ['ask_every_time', 'always_allow', 'never'];
const EXCLUSION_SOURCES: readonly ExclusionSourceKind[] = ['email', 'calendar', 'booking', 'transcript'];
const CAPTURE_MODES: readonly CaptureMode[] = ['off', 'on_reply', 'on_outbound', 'always'];
const CONNECTOR_TRANSPORTS: readonly McpConnectorTransport[] = ['streamable_http', 'archway_estate'];
const CONNECTOR_AUTH_MODES: readonly McpConnectorAuthMode[] = ['none', 'sealed_vault_ref', 'connect_binding_ref', 'estate_oidc'];
const CONNECTOR_STATUSES: readonly McpConnectorStatus[] = ['active', 'paused', 'error'];
const FORMULA_OUTPUTS: readonly FormulaOutputType[] = ['number', 'currency', 'text', 'boolean'];
const RUN_STATUSES: readonly PlaybookRunStatus[] = ['queued', 'running', 'held', 'completed', 'failed', 'skipped', 'dismissed'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;
const DASHED_SLUG_RE = /^[a-z0-9_-]{2,64}$/;
const FIELD_SLUG_RE = /^[a-z0-9_]{2,64}$/;
/** The same body the vault, mailbox, and contract schemas accept. */
const VAULT_REF_RE = /^vault:[A-Za-z][A-Za-z0-9._/-]{1,160}$/;
const CONNECT_REF_RE = /^connect:[A-Za-z][A-Za-z0-9._-]*\/[A-Za-z0-9._/-]{1,120}$/;
const SECRET_PARAM_RE = /key|token|secret|passw|auth|signature|credential/i;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_FILES = 500;
const MAX_PATH = 400;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_NAME = 200;
const MAX_TEXT = 2000;
const MAX_MEMORY = 1000;
const MAX_BRIEF = 60_000;
const MAX_EXPRESSION = 1000;
const MAX_CATEGORIES = 50;
const MAX_TOOLS = 500;
const MAX_SEARCH_TERMS = 12;

const GOVERNANCE_KEY = 'governance';
const DEFAULT_MAILBOX_KEY = 'default';
/** `crm_audit_events.record_id` is required, and org-level settings have no record. */
const ORG_LEVEL_AUDIT_ID = '00000000-0000-0000-0000-000000000000';

/** Agents start with no more than they could already do: change the data model, when they act as an admin. */
export const DEFAULT_WORKSPACE_POLICY: Readonly<WorkspacePolicy> = {
  in_app: {
    data_model: 'owners_and_admins',
    playbooks: 'owners_and_admins',
    connectors: 'owners_and_admins',
    deletion: 'owners_and_admins',
  },
  agents: { data_model: 'owners_and_admins', playbooks: 'no_one', connectors: 'no_one', deletion: 'no_one' },
  api: {
    data_model: 'owners_and_admins',
    playbooks: 'owners_and_admins',
    connectors: 'owners_and_admins',
    deletion: 'owners_and_admins',
  },
};

export const DEFAULT_USER_AGENT_SETTINGS: Readonly<UserAgentSettings> = {
  record_writes: 'ask_every_time',
  external_http: 'ask_every_time',
  delete_always_confirms: true,
};

/** `evaluateExclusionCategories` in crm-workers knows these slugs. */
export const DEFAULT_EXCLUSION_CATEGORIES: readonly ExclusionCategory[] = [
  {
    slug: 'cold_sales_pitches',
    name: 'Cold sales pitches',
    description: 'Unsolicited outreach from vendors, agencies, and recruiters who want to sell to your team.',
    applies_to: ['email', 'calendar', 'booking'],
    enabled: true,
  },
  {
    slug: 'mass_advertising',
    name: 'Mass advertising',
    description: 'Newsletters, discount campaigns, and other bulk marketing with an unsubscribe link.',
    applies_to: ['email'],
    enabled: true,
  },
  {
    slug: 'promotional_events',
    name: 'Promotional events',
    description: 'Webinars, conferences, and virtual summits promoted to a mailing list.',
    applies_to: ['email', 'calendar'],
    enabled: true,
  },
  {
    slug: 'personal',
    name: 'Personal',
    description: 'Medical appointments, family plans, school, and other private matters.',
    applies_to: ['email', 'calendar', 'booking', 'transcript'],
    enabled: true,
  },
  {
    slug: 'automated_noise',
    name: 'Automated noise',
    description: 'Password resets, sign-in codes, delivery failures, build alerts, and out-of-office replies.',
    applies_to: ['email', 'calendar'],
    enabled: true,
  },
];

export interface SystemSkill extends WorkspaceFile {
  slug: string;
  scope: 'system';
  root: 'skills';
}

function fileEtag(title: string, tldr: string | null, content: string, frontmatter: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify([title, tldr, content, frontmatter]));
}

function systemSkill(slug: string, title: string, tldr: string, useWhen: string, body: string): SystemSkill {
  const content = `# ${title}\n\n${body.trim()}\n`;
  const frontmatter = Object.freeze({ name: slug, use_when: useWhen });
  return Object.freeze({
    id: null,
    slug,
    root: 'skills' as const,
    scope: 'system' as const,
    path: `skills/system/${slug}.md`,
    title,
    tldr,
    etag: fileEtag(title, tldr, content, frontmatter),
    size_bytes: Buffer.byteLength(content),
    read_only: true,
    updated_by: null,
    updated_at: null,
    content_markdown: content,
    frontmatter_json: frontmatter,
  });
}

/** Built into the release, so they are the same in every org and cannot be edited or shadowed. */
export const SYSTEM_SKILLS: readonly SystemSkill[] = Object.freeze([
  systemSkill(
    'meddicc-qualification',
    'MEDDICC qualification',
    'Scores a deal on the seven MEDDICC elements from CRM evidence and names the next question to ask.',
    'A rep asks whether a deal is qualified, what is missing, or whether it belongs in the forecast.',
    `
Judge the deal on what the CRM records, not on how confident the notes sound.

## Gather

1. Read the deal, its company, and its contacts with \`crm_get_record\`.
2. Read the timeline with \`crm_get_record_history\` and saved facts with \`crm_list_deal_memories\`.
3. Note the date and author of anything you plan to cite.

## Score each element

Give 0 when nothing is recorded, 1 when only our side has said it, and 2 when the buyer said or did it.

| Element | What earns a 2 |
| --- | --- |
| Metrics | The buyer stated a number they need to move and what it is worth |
| Economic buyer | The person who can release the budget is a named contact and has spoken with us |
| Decision criteria | The buyer listed how they will compare options |
| Decision process | Steps, approvers, and dates are known up to signature |
| Identify pain | The buyer described the problem and what happens if they do nothing |
| Champion | A named contact has acted for us when we were not in the room |
| Competition | We know the alternatives, including doing nothing |

## Read the total

- **11 to 14:** qualified. Check that the close date matches the decision process.
- **7 to 10:** promising, with gaps. Keep it out of commit until the gaps close.
- **0 to 6:** not qualified yet. Recommend one discovery call or an honest exit.

A deal with no economic buyer or no champion is never better than promising, whatever its total.

## Answer

1. One sentence with the verdict and the total out of 14.
2. A table with the element, the score, and the evidence with its date. Write "nothing recorded" for gaps.
3. The two gaps that matter most, each with a question the rep can ask word for word.

Offer to create a task for each question with \`crm_create_task\`. Do not change the stage or amount yourself.
`,
  ),
  systemSkill(
    'discovery-followup',
    'Discovery follow-up',
    'Turns a discovery call into a short recap email, dated next steps, and saved facts.',
    'A discovery or demo call just ended and the rep needs a follow-up.',
    `
The follow-up should prove we listened and make the next step easy to accept.

## Gather

1. Read the meeting transcript or notes in \`crm_get_record_history\`.
2. Read the deal and every attendee with \`crm_get_record\`.
3. Check the knowledge folder for approved wording on pricing, security, and delivery times.

## Pull out

- The problem, in the buyer's own words
- Numbers and dates the buyer gave
- Questions we did not answer
- Promises, with who made each one and by when
- People who were mentioned but did not attend

Leave out anything you cannot point to in the notes. If two sources disagree, ask the rep.

## Draft the email

- Keep it under 150 words, with a subject that names the buyer's goal.
- Open with their problem. Do not open with thanks.
- List what each side agreed to do, with dates.
- Answer open questions only when the knowledge folder has the answer. Otherwise say who will reply and when.
- End with one next step and a proposed time.

## Finish

1. Show the draft. An email leaves the CRM only after a person approves it.
2. Offer a \`crm_create_task\` for each promise our side made, due on the date we gave.
3. Offer to save lasting facts, such as a budget cycle or a named approver, with \`crm_add_deal_memory\`.
`,
  ),
  systemSkill(
    'stale-deal-rescue',
    'Stale deal rescue',
    'Finds out why a deal stopped moving and recommends one of three plays: revive, re-plan, or close.',
    'A deal is past its stage limit, the buyer went quiet, or the close date has slipped.',
    `
Decide whether the deal is alive before writing another check-in email.

## Diagnose

1. Read the deal with \`crm_get_record\`. Note days in stage, the stage limit, the close date, and the amount.
2. Read the timeline with \`crm_get_record_history\`. Find the last thing the buyer did. Our own emails do not count.
3. Look for a cause:
   - **Lost contact:** our champion changed jobs, or we only ever had one contact.
   - **Lost priority:** the buyer named a freeze, a reorganisation, or another project.
   - **Lost fit:** an objection or a missing feature was raised and never answered.
   - **Our turn:** we owe the buyer something. Check open tasks before blaming the buyer.
4. Check for an open support escalation. Pause sales outreach until it is resolved.

## Choose one play

| Situation | Play |
| --- | --- |
| The buyer acted in the last 30 days, or we owe them something | **Revive:** deliver what we owe, or bring one new and relevant fact |
| The need is real but the date is not | **Re-plan:** agree a new date with the buyer and work back from it |
| No buyer action in 60 days after three tries through two contacts | **Close:** send a polite last note and record the loss reason |

Between 30 and 60 days, try a second contact at the company before choosing.

## Answer

1. The cause, with the evidence and its date.
2. The play, and why the other two do not fit.
3. A message of at most 90 words that gives the buyer a reason to reply. Never write "just checking in".
4. The next date to look again, and what would change the decision.

Offer to create the follow-up task. Closing the deal, moving its stage, and sending the message each need the rep's approval.
`,
  ),
  systemSkill(
    'executive-qbr-brief',
    'Executive QBR brief',
    'Prepares a one-page quarterly business review for a customer executive or for our own leadership.',
    'Someone is preparing a quarterly business review, a board update, or an executive meeting.',
    `
An executive reads the first three lines. Put the result and the request there.

## Ask first

Is this for the customer's executive or for our own leadership? The two briefs use different facts, and internal
notes, margins, and forecast categories must never reach a customer.

## Gather

- Customer brief: the account and its deals with \`crm_get_record\`, history with \`crm_get_record_history\`, and
  commitments with \`crm_list_deal_memories\`.
- Leadership brief: \`crm_get_revenue_report\`, \`crm_get_forecast\`, and \`crm_get_pipeline_board\`.

Use the same quarter for every figure and write its dates. When a figure is missing, say so. Do not estimate it.

## Write one page

1. **Headline:** the most important result this quarter, with a number, a comparison, and the period.
2. **What we agreed last quarter:** each commitment, marked done, late, or dropped, with one line on why.
3. **Results:** three to five measures. Give each its target and the previous quarter.
4. **Risks:** at most three. Give each an owner and the next action.
5. **Next quarter:** two or three outcomes with dates.
6. **Request:** the one decision you need from the reader, and by when.

## Check before you share

- Every number has a source record and a date.
- Bad news appears in the headline or in the risks, not in a footnote.
- Nothing internal appears in a customer brief.

Show the brief to the account owner. Sharing it outside the company needs their approval.
`,
  ),
]);

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function invalid(code: string, message: string): CrmDomainError {
  return new CrmDomainError(422, code, message);
}

/** Postgres refuses NUL in text and jsonb, and email content can carry it. */
function clean(value: unknown): string {
  return typeof value === 'string' ? value.replaceAll('\0', '').trim() : '';
}

function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? v.replaceAll('\0', '') : v));
}

function requiredText(value: unknown, max: number, code: string, field: string): string {
  const s = clean(value);
  if (!s || s.length > max) throw invalid(code, `${field} is required and must be at most ${max} characters`);
  return s;
}

function optionalText(value: unknown, max: number, code: string, field: string): string | null {
  const s = clean(value);
  if (s.length > max) throw invalid(code, `${field} must be at most ${max} characters`);
  return s || null;
}

/** For text from outside the CRM, which is shortened rather than refused. */
function shorten(value: unknown, max: number): string | null {
  const s = clean(value);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s || null;
}

function requiredUuid(value: unknown, code: string, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw invalid(code, `${field} must be a UUID`);
  return value;
}

function optionalUuid(value: string | null | undefined, code: string, field: string): string | null {
  return value ? requiredUuid(value, code, field) : null;
}

function requiredMatch(value: unknown, pattern: RegExp, code: string, field: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid(code, `${field} must match ${pattern.source}`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], code: string, field: string): T {
  if (!allowed.includes(value as T)) throw invalid(code, `${field} must be one of ${allowed.join(', ')}`);
  return value as T;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalObject(value: unknown, code: string, field: string): string | null {
  if (value === undefined) return null;
  if (!isObject(value)) throw invalid(code, `${field} must be an object`);
  return toJson(value);
}

function clampLimit(value: number | undefined, max: number = MAX_LIMIT, fallback: number = DEFAULT_LIMIT): number {
  const requested = Math.trunc(Number(value ?? fallback));
  return Number.isNaN(requested) ? fallback : Math.min(max, Math.max(1, requested));
}

function isAgent(ctx: ActorContext): boolean {
  return ctx.actorKind === 'agent' || Boolean(ctx.agentPrincipal);
}

function assertCanWrite(ctx: ActorContext, action: string): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot ${action}`);
  }
}

/** Settings that limit agents cannot be changed by one, even one that acts as an admin. */
function assertNotAgent(ctx: ActorContext, action: string): void {
  if (isAgent(ctx)) throw new CrmDomainError(403, 'HUMAN_REQUIRED', `Agents cannot ${action}`);
}

function assertAdmin(ctx: ActorContext, action: string): void {
  if (ctx.role !== 'admin') throw new CrmDomainError(403, 'FORBIDDEN', `Only admins can ${action}`);
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '23505';
}

async function appendAudit(
  client: PoolClient,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  action: string,
  changes: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      ctx.orgId,
      objectSlug,
      recordId,
      action,
      ctx.sourceKind,
      ctx.actorKind,
      ctx.actorId,
      ctx.ledgerReceiptId ?? null,
      toJson(changes),
    ],
  );
}

// ---------------------------------------------------------------------------
// Virtual paths
// ---------------------------------------------------------------------------

/** Parses `<knowledge|skills>/<workspace|user|system>/<file>`. Throws `INVALID_PATH` for anything else. */
export function normalizeVirtualPath(raw: string): VirtualPath {
  const code = 'INVALID_PATH';
  if (typeof raw !== 'string') throw invalid(code, 'path must be a string');
  const trimmed = raw.trim().normalize('NFC');
  if (/[\p{Cc}\\]/u.test(raw)) throw invalid(code, 'path must not contain control characters or backslashes');
  if (trimmed.startsWith('/')) throw invalid(code, 'path must not start with a slash');
  if (trimmed.includes('..')) throw invalid(code, "path must not contain '..'");
  if (trimmed.length > MAX_PATH) throw invalid(code, `path must be at most ${MAX_PATH} characters`);

  const [rawRoot, rawScope, ...rest] = trimmed.replace(/\/{2,}/g, '/').split('/').map((segment) => segment.trim());
  const root = oneOf(rawRoot, FILE_ROOTS, code, 'The first folder');
  const scope = oneOf(rawScope, FILE_SCOPES, code, 'The second folder');
  if (rest.length === 0 || rest.some((segment) => !segment || segment === '.')) {
    throw invalid(code, `path must name a file inside ${root}/${scope}/`);
  }
  return { root, scope, normalizedPath: [root, scope, ...rest].join('/') };
}

/** `UNIQUE (org_id, path)` spans users, so a user's files are stored under a folder that names them. */
function userFolder(root: WorkspaceFileRoot, actorId: string): string {
  return `${root}/user/${encodeURIComponent(actorId)}/`;
}

function toStoredPath(ctx: ActorContext, file: VirtualPath): string {
  return file.scope === 'user'
    ? userFolder(file.root, ctx.actorId) + file.normalizedPath.slice(`${file.root}/user/`.length)
    : file.normalizedPath;
}

function toVirtualPath(ctx: ActorContext, row: { root: WorkspaceFileRoot; scope: WorkspaceFileScope; path: string }): string {
  return row.scope === 'user' ? `${row.root}/user/${row.path.slice(userFolder(row.root, ctx.actorId).length)}` : row.path;
}

function assertFileWritable(ctx: ActorContext, file: VirtualPath): void {
  assertCanWrite(ctx, 'change files');
  if (file.scope === 'system') {
    throw new CrmDomainError(403, 'SYSTEM_FILE_READ_ONLY', 'Built-in system files cannot be changed');
  }
  if (file.scope === 'workspace') assertAdmin(ctx, 'change workspace files');
}

function defaultTitle(file: VirtualPath, content: string): string {
  const heading = /^#\s+(.+)$/m.exec(content)?.[1];
  const name = file.normalizedPath.slice(file.normalizedPath.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
  return shorten(heading ?? name, MAX_NAME) ?? name;
}

const FILE_COLUMNS = 'id, root, scope, path, title, tldr, etag, size_bytes, updated_by, updated_at';
/** RLS separates orgs. This separates people: $1 is always the actor. */
const VISIBLE_FILES = `(scope = 'workspace' OR (scope = 'user' AND owner_actor_id = $1))`;

type StoredFile = Omit<WorkspaceFile, 'read_only'>;

function hydrateFile<T extends Omit<WorkspaceFileEntry, 'read_only'>>(ctx: ActorContext, row: T): T & { read_only: boolean } {
  return { ...row, path: toVirtualPath(ctx, row), read_only: row.scope === 'workspace' && ctx.role !== 'admin' };
}

const STOP_WORDS = new Set(
  ('about and are can does for from has have how into our should that the their them then there this was what when ' +
    'where which who why will with you your').split(' '),
);

/** Only letters and digits survive, so a term is safe inside a regular expression. */
function searchTerms(query: string): string[] {
  const words = clean(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const useful = words.filter((word) => word.length > 2 && !STOP_WORDS.has(word));
  return [...new Set(useful.length > 0 ? useful : words)].slice(0, MAX_SEARCH_TERMS);
}

// ---------------------------------------------------------------------------
// Governance policy
// ---------------------------------------------------------------------------

function channelOf(ctx: ActorContext): PolicyChannel {
  if (isAgent(ctx)) return 'agents';
  return ctx.sourceKind === 'api' ? 'api' : 'in_app';
}

function meetsAccess(access: PolicyAccess, ctx: PolicyActor): boolean {
  if (ctx.role !== 'admin') return false;
  return access === 'owners_and_admins' || (access === 'owners_only' && ctx.workspaceOwner !== false);
}

/** Throws `WORKSPACE_POLICY_DENIED` when the org's policy keeps this actor out of `domain` on their channel. */
export function assertChannelPolicyAllowed(policy: WorkspacePolicy, ctx: PolicyActor, domain: PolicyDomain): void {
  const channel = channelOf(ctx);
  const access = policy[channel]?.[domain] ?? 'no_one';
  if (meetsAccess(access, ctx)) return;
  throw new CrmDomainError(
    403,
    'WORKSPACE_POLICY_DENIED',
    `Workspace policy limits ${domain} changes through ${channel} to ${access}`,
    { channel, domain, access },
  );
}

/** Reads what is valid in `stored` and takes the rest from the defaults. */
function readPolicy(stored: unknown): WorkspacePolicy {
  const source = isObject(stored) ? stored : {};
  const policy = structuredClone(DEFAULT_WORKSPACE_POLICY) as WorkspacePolicy;
  for (const channel of POLICY_CHANNELS) {
    const domains = source[channel];
    if (!isObject(domains)) continue;
    for (const domain of POLICY_DOMAINS) {
      if (POLICY_ACCESS.includes(domains[domain] as PolicyAccess)) policy[channel][domain] = domains[domain] as PolicyAccess;
    }
  }
  return policy;
}

function applyPolicyPatch(current: WorkspacePolicy, patch: unknown): WorkspacePolicy {
  const code = 'INVALID_WORKSPACE_POLICY';
  if (!isObject(patch)) throw invalid(code, 'policy must be an object');
  const next = structuredClone(current);
  for (const [rawChannel, domains] of Object.entries(patch)) {
    const channel = oneOf(rawChannel, POLICY_CHANNELS, code, 'policy channel');
    if (!isObject(domains)) throw invalid(code, `policy.${channel} must be an object`);
    for (const [rawDomain, access] of Object.entries(domains)) {
      const domain = oneOf(rawDomain, POLICY_DOMAINS, code, 'policy domain');
      next[channel][domain] = oneOf(access, POLICY_ACCESS, code, `policy.${channel}.${domain}`);
    }
  }
  return next;
}

async function loadPolicy(client: PoolClient, lock = ''): Promise<WorkspacePolicy> {
  const res = await client.query<{ policy_json: unknown }>(
    `SELECT policy_json FROM public.crm_workspace_policies WHERE policy_key = $1 ${lock}`,
    [GOVERNANCE_KEY],
  );
  return readPolicy(res.rows[0]?.policy_json);
}

async function requireDomain(client: PoolClient, ctx: ActorContext, domain: PolicyDomain): Promise<void> {
  assertChannelPolicyAllowed(await loadPolicy(client), ctx, domain);
}

async function savePolicyRow(client: PoolClient, ctx: ActorContext, key: string, value: unknown): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_workspace_policies (org_id, policy_key, policy_json, updated_by)
     VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (org_id, policy_key) DO UPDATE SET
       policy_json = EXCLUDED.policy_json, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [ctx.orgId, key, toJson(value), ctx.actorId],
  );
}

function agentSettingsKey(ctx: ActorContext): string {
  return `agent_settings:${ctx.actorId}`;
}

function readAgentSettings(stored: unknown): UserAgentSettings {
  const source = isObject(stored) ? stored : {};
  const mode = (field: 'record_writes' | 'external_http'): AgentPermissionMode =>
    PERMISSION_MODES.includes(source[field] as AgentPermissionMode)
      ? (source[field] as AgentPermissionMode)
      : DEFAULT_USER_AGENT_SETTINGS[field];
  return { record_writes: mode('record_writes'), external_http: mode('external_http'), delete_always_confirms: true };
}

// ---------------------------------------------------------------------------
// Preference extraction
// ---------------------------------------------------------------------------

const LEAD_IN_RE = /^(?:(?:hey|hi|ok(?:ay)?|also|and|but|so|please|thanks|btw|by the way)[\s,:-]+)+/i;
const PREFERENCE_RES = [
  /^(?:you should |you must |remember to |be sure to |make sure (?:to|you) )?(?:always|never)\s+\p{L}/iu,
  /^(?:please )?(?:do not|don['’]t)\s+(?:ever\s+)?(?:include|use|add|show|send|mention|write|say|give|put|start|end|ask|suggest|call me|format)\b/i,
  /^(?:i|we)\s+(?:always\s+|really\s+)?(?:prefer|would rather|like it when|want you to|don['’]t (?:like|want))\b/i,
  /^(?:i|we)['’]d (?:rather|prefer|like you to)\b/i,
  /^(?:from now on|going forward|in (?:the )?future)\b/i,
  /^avoid\s+\p{L}/iu,
  /^stop\s+\p{L}+ing\b/iu,
  /^keep\s+(?:it(?! up)|them|this|your|the|all|every|answers?|replies|responses?|emails?|drafts?|summaries)\b/i,
  /^remember (?:that )?(?:i|we)\s+(?:prefer|like|want|need)\b/i,
];
const CORRECTION_RES = [
  /^(?:no|nope|actually|correction)\s*[,:]\s*(?!thank|problem|worries)\S/i,
  /^(?:that|this|it)(?:['’]s| is| was)\s+(?:wrong|incorrect|not right|not correct|not what i)\b/i,
  /^i (?:meant|said)\b/i,
  /^you (?:got|have|had)\b.*\bwrong\b/i,
];
const FOLLOW_UP_RES = [/^(?:remember|don['’]t forget|do not forget|be sure) to\s+\p{L}/iu, /^remind me\b/i, /^follow up\b/i];

/** Finds lasting instructions in what a user typed. Quoted lines, questions, and remarks about others are ignored. */
export function extractUserPreferenceCandidates(text: string): UserPreferenceCandidate[] {
  const found = new Map<string, UserPreferenceCandidate>();
  const lines = clean(text).slice(0, 20_000).split(/\n+/).filter((line) => !/^\s*>/.test(line));
  for (const sentence of lines.flatMap((line) => line.split(/(?<=[.!?])\s+/))) {
    const content = sentence.replace(/^[\s*•-]+/, '').replace(LEAD_IN_RE, '').replace(/[\s.!]+$/, '');
    if (!content || content.length > MAX_MEMORY || content.endsWith('?')) continue;
    const matches = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(content));
    // "Remember to always ..." is a preference, so preferences are tried before follow-ups.
    const kind = matches(PREFERENCE_RES)
      ? 'preference'
      : matches(FOLLOW_UP_RES)
        ? 'follow_up'
        : matches(CORRECTION_RES)
          ? 'correction'
          : null;
    if (kind && !found.has(content.toLowerCase())) found.set(content.toLowerCase(), { kind, content });
  }
  return [...found.values()].slice(0, 10);
}

// ---------------------------------------------------------------------------
// Capture policy, connectors, deleted items, and playbook runs
// ---------------------------------------------------------------------------

function parseExclusionCategories(input: unknown): ExclusionCategory[] {
  const code = 'INVALID_CAPTURE_POLICY';
  if (!Array.isArray(input) || input.length > MAX_CATEGORIES) {
    throw invalid(code, `exclusion_categories must be a list of at most ${MAX_CATEGORIES} categories`);
  }
  const categories = input.map((raw: unknown): ExclusionCategory => {
    if (!isObject(raw)) throw invalid(code, 'Each exclusion category must be an object');
    const appliesTo = raw.applies_to ?? EXCLUSION_SOURCES;
    if (!Array.isArray(appliesTo) || appliesTo.length === 0) throw invalid(code, 'applies_to must list at least one source');
    const keywords = raw.keywords ?? [];
    if (!Array.isArray(keywords) || keywords.length > 50) throw invalid(code, 'keywords must be a list of at most 50 phrases');
    return {
      slug: requiredMatch(raw.slug, FIELD_SLUG_RE, code, 'category slug'),
      name: requiredText(raw.name, MAX_NAME, code, 'category name'),
      description: optionalText(raw.description, MAX_TEXT, code, 'category description') ?? '',
      applies_to: [...new Set(appliesTo.map((kind: unknown) => oneOf(kind, EXCLUSION_SOURCES, code, 'applies_to')))],
      enabled: raw.enabled !== false,
      ...(keywords.length > 0 ? { keywords: keywords.map((word: unknown) => requiredText(word, 100, code, 'keyword')) } : {}),
    };
  });
  if (new Set(categories.map((category) => category.slug)).size !== categories.length) {
    throw invalid(code, 'Each exclusion category needs its own slug');
  }
  return categories;
}

/** The worker checks the address again on every call, because DNS can change after a connector is saved. */
function parseConnectorUrl(raw: unknown): string {
  const code = 'INVALID_CONNECTOR_URL';
  let url: URL;
  try {
    url = new URL(requiredText(raw, 2048, code, 'endpoint_url'));
  } catch (err) {
    if (err instanceof CrmDomainError) throw err;
    throw invalid(code, 'endpoint_url is not a valid URL');
  }
  if (url.protocol !== 'https:') throw invalid(code, 'endpoint_url must use https');
  const host = url.hostname.replace(/\.$/, '');
  if (isPrivateOrBlockedHost(host) || !/[.:]/.test(host)) throw invalid(code, 'endpoint_url must be a public address');
  if (url.username || url.password || [...url.searchParams.keys()].some((name) => SECRET_PARAM_RE.test(name))) {
    throw invalid(code, 'endpoint_url must not contain a secret; store it behind credential_ref');
  }
  url.hash = '';
  return url.toString();
}

/**
 * `env:` refs are refused here. They would let an org admin send the server's own secrets to any endpoint
 * they choose.
 */
function parseCredentialRef(authMode: McpConnectorAuthMode, raw: string | null): string | null {
  const code = 'INVALID_CREDENTIAL_REF';
  const ref = clean(raw) || null;
  if (authMode === 'none' || (authMode === 'estate_oidc' && !ref)) return null;
  if (authMode === 'sealed_vault_ref') {
    if (!ref || !VAULT_REF_RE.test(ref)) throw invalid(code, 'sealed_vault_ref needs a credential_ref like vault:<provider>/<name>');
  } else if (!ref || !CONNECT_REF_RE.test(ref)) {
    throw invalid(code, `${authMode} needs a credential_ref like connect:<profile>/<binding>`);
  }
  return ref;
}

function parseDiscoveredTools(tools: unknown): DiscoveredMcpTool[] {
  const code = 'INVALID_CONNECTOR_TOOLS';
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) throw invalid(code, `tools must be a list of at most ${MAX_TOOLS}`);
  return tools.map((raw: unknown) => {
    if (!isObject(raw)) throw invalid(code, 'Each tool must be an object');
    return {
      name: requiredText(raw.name, 128, code, 'tool name'),
      description: shorten(raw.description, MAX_TEXT) ?? '',
      readOnlyHint: raw.readOnlyHint === true,
      inputSchema: isObject(raw.inputSchema) ? raw.inputSchema : {},
    };
  });
}

/** `crm-kernel` applies the same rule to live records. $1 is-admin, $2 actor, $3 teams. */
const RECORD_VISIBLE = `($1::boolean OR r.visibility_scope = 'org' OR r.owner_id = $2
  OR (r.visibility_scope = 'team' AND r.team_id = ANY($3::uuid[])))`;
/** Merging archives the losing record. It lives on in the winner, so it is not a deleted item. */
const notMergedAs = (slug: string) =>
  `NOT EXISTS (SELECT 1 FROM public.crm_record_redirects m WHERE m.object_slug = ${slug} AND m.merged_from_id = r.id)`;

/** Fixed SQL per storage table. An object slug from a request only ever selects an entry or is a parameter. */
const CORE_RECORDS: Record<string, { table: string; title: string }> = {
  company: { table: 'public.crm_companies', title: 'r.name' },
  person: {
    table: 'public.crm_people',
    title: `COALESCE(NULLIF(btrim(concat_ws(' ', r.first_name, r.last_name)), ''), r.primary_email_norm, 'Unnamed person')`,
  },
  deal: { table: 'public.crm_deals', title: 'r.title' },
};

const DELETED_ITEMS = [
  ...Object.entries(CORE_RECORDS).map(
    ([slug, { table, title }]) =>
      `SELECT '${slug}' AS object_slug, r.id, ${title} AS title, r.owner_id, r.archived_at FROM ${table} r
       WHERE r.archived_at IS NOT NULL AND ${RECORD_VISIBLE} AND ${notMergedAs(`'${slug}'`)}`,
  ),
  `SELECT o.slug AS object_slug, r.id, r.display_name AS title, r.owner_id, r.archived_at
   FROM public.crm_custom_records r
   JOIN public.crm_object_definitions o ON o.org_id = r.org_id AND o.id = r.object_id
   WHERE r.archived_at IS NOT NULL AND ${RECORD_VISIBLE} AND ${notMergedAs('o.slug')}`,
].join('\nUNION ALL\n');

function visibilityParams(ctx: ActorContext): [boolean, string, string[]] {
  return [ctx.role === 'admin', ctx.actorId, (ctx.teamIds ?? []).filter((id) => UUID_RE.test(id))];
}

/** Every legal way a person or worker moves a run. `$3` is the reason, where there is one. */
const RUN_TRANSITIONS = {
  hold: { from: ['queued', 'running', 'held'], set: `status = 'held', held_reason = $3, finished_at = NULL` },
  release: { from: ['held'], set: `status = 'queued', held_reason = NULL, finished_at = NULL` },
  dismiss: { from: ['held'], set: `status = 'dismissed', finished_at = now()` },
  retry: { from: ['failed'], set: `status = 'queued', error_message = NULL, finished_at = NULL` },
} satisfies Record<string, { from: PlaybookRunStatus[]; set: string }>;

async function rejectRun(client: PoolClient, runId: string, action: string): Promise<never> {
  const res = UUID_RE.test(runId)
    ? await client.query<{ status: string }>(`SELECT status FROM public.crm_playbook_runs WHERE id = $1`, [runId])
    : null;
  const status = res?.rows[0]?.status;
  if (!status) throw new CrmDomainError(404, 'PLAYBOOK_RUN_NOT_FOUND', `Playbook run '${runId}' not found`);
  throw new CrmDomainError(409, 'PLAYBOOK_RUN_STATE', `Cannot ${action} a playbook run that is ${status}`, { status });
}

async function moveRun(
  client: PoolClient,
  runId: string,
  action: keyof typeof RUN_TRANSITIONS,
  reason?: string,
): Promise<PlaybookRunRow> {
  const { from, set } = RUN_TRANSITIONS[action];
  const res = UUID_RE.test(runId)
    ? await client.query<PlaybookRunRow>(
        `UPDATE public.crm_playbook_runs SET ${set} WHERE id = $1 AND status = ANY($2::text[]) RETURNING *`,
        reason === undefined ? [runId, from] : [runId, from, reason],
      )
    : null;
  return res?.rows[0] ?? rejectRun(client, runId, action);
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class CrmV23Repository {
  constructor(private readonly pool: Pool) {}

  // Virtual filesystem

  /** Workspace files, the actor's own files, and the built-in skills, by path. */
  async listFilesystemEntries(
    ctx: ActorContext,
    opts: { root?: WorkspaceFileRoot; scope?: WorkspaceFileScope; limit?: number } = {},
  ): Promise<WorkspaceFileEntry[]> {
    if (opts.root) oneOf(opts.root, FILE_ROOTS, 'INVALID_PATH', 'root');
    if (opts.scope) oneOf(opts.scope, FILE_SCOPES, 'INVALID_PATH', 'scope');
    const limit = clampLimit(opts.limit, MAX_FILES, MAX_FILES);
    const storedRes = await withOrgReadQuery<Omit<WorkspaceFileEntry, 'read_only'>>(
      this.pool,
      ctx.orgId,
      `SELECT ${FILE_COLUMNS} FROM public.crm_workspace_files
       WHERE ${VISIBLE_FILES} AND ($2::text IS NULL OR root = $2) AND ($3::text IS NULL OR scope = $3)
       ORDER BY path
       LIMIT $4`,
      [ctx.actorId, opts.root ?? null, opts.scope ?? null, limit],
    );
    const stored = storedRes.rows.map((row) => hydrateFile(ctx, row));
    const builtIn = SYSTEM_SKILLS.filter(
      (skill) => (!opts.root || skill.root === opts.root) && (!opts.scope || skill.scope === opts.scope),
    ).map(({ slug: _slug, content_markdown: _content, frontmatter_json: _frontmatter, ...entry }) => entry);
    return [...builtIn, ...stored].sort((a, b) => (a.path < b.path ? -1 : 1)).slice(0, limit);
  }

  /** Null when there is no such file. */
  async readFilesystemFile(ctx: ActorContext, path: string): Promise<WorkspaceFile | null> {
    const file = normalizeVirtualPath(path);
    if (file.scope === 'system') return SYSTEM_SKILLS.find((skill) => skill.path === file.normalizedPath) ?? null;
    const res = await withOrgReadQuery<StoredFile>(
      this.pool,
      ctx.orgId,
      `SELECT ${FILE_COLUMNS}, content_markdown, frontmatter_json FROM public.crm_workspace_files
       WHERE ${VISIBLE_FILES} AND path = $2`,
      [ctx.actorId, toStoredPath(ctx, file)],
    );
    return res.rows[0] ? hydrateFile(ctx, res.rows[0]) : null;
  }

  /** Creates or replaces a file. Workspace files need an admin, and `user` files belong to the actor. */
  async putFilesystemFile(ctx: ActorContext, input: PutWorkspaceFileInput): Promise<WorkspaceFile> {
    const code = 'INVALID_FILE';
    const file = normalizeVirtualPath(input.path);
    assertFileWritable(ctx, file);
    if (typeof input.content_markdown !== 'string') throw invalid(code, 'content_markdown is required');
    const content = input.content_markdown.replaceAll('\0', '');
    const size = Buffer.byteLength(content);
    if (size > MAX_FILE_BYTES) {
      throw new CrmDomainError(413, 'FILE_TOO_LARGE', `A file can hold at most ${MAX_FILE_BYTES / 1024} KiB`);
    }
    const title = optionalText(input.title, MAX_NAME, code, 'title') ?? defaultTitle(file, content);
    const tldr = optionalText(input.tldr, MAX_TEXT, code, 'tldr');
    const frontmatter = input.frontmatter ?? {};
    if (!isObject(frontmatter)) throw invalid(code, 'frontmatter must be an object');
    const expected = input.expected_etag;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<StoredFile & { created: boolean }>(
        `INSERT INTO public.crm_workspace_files AS f
          (org_id, root, scope, owner_actor_id, path, title, tldr, content_markdown, frontmatter_json, etag, size_bytes, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT (org_id, path) DO UPDATE SET
           title = EXCLUDED.title,
           tldr = EXCLUDED.tldr,
           content_markdown = EXCLUDED.content_markdown,
           frontmatter_json = EXCLUDED.frontmatter_json,
           etag = EXCLUDED.etag,
           size_bytes = EXCLUDED.size_bytes,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         WHERE f.owner_actor_id IS NOT DISTINCT FROM EXCLUDED.owner_actor_id
           AND (NOT $13::boolean OR f.etag = $14::text)
         RETURNING ${FILE_COLUMNS}, content_markdown, frontmatter_json, (xmax = 0) AS created`,
        [
          ctx.orgId,
          file.root,
          file.scope,
          file.scope === 'user' ? ctx.actorId : null,
          toStoredPath(ctx, file),
          title,
          tldr,
          content,
          toJson(frontmatter),
          fileEtag(title, tldr, content, frontmatter),
          size,
          ctx.actorId,
          expected !== undefined,
          expected ?? null,
        ],
      );
      const row = res.rows[0];
      // An insert means the version the caller edited has been deleted.
      if (!row || (row.created && typeof expected === 'string')) {
        throw new CrmDomainError(409, 'FILE_CHANGED', `'${file.normalizedPath}' has changed since you opened it`);
      }
      const { created, ...saved } = row;
      if (file.scope === 'workspace') {
        await appendAudit(client, ctx, 'workspace_file', saved.id!, created ? 'file.created' : 'file.updated', {
          path: file.normalizedPath,
          etag: saved.etag,
        });
      }
      return hydrateFile(ctx, saved);
    });
  }

  /** Never overwrites. Moving into or out of the workspace folder needs an admin. */
  async moveFilesystemFile(ctx: ActorContext, fromPath: string, toPath: string): Promise<WorkspaceFileEntry> {
    const from = normalizeVirtualPath(fromPath);
    const to = normalizeVirtualPath(toPath);
    assertFileWritable(ctx, from);
    assertFileWritable(ctx, to);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client
        .query<Omit<WorkspaceFileEntry, 'read_only'>>(
          `UPDATE public.crm_workspace_files
           SET root = $3, scope = $4, owner_actor_id = $5, path = $6, updated_by = $1, updated_at = now()
           WHERE ${VISIBLE_FILES} AND path = $2
           RETURNING ${FILE_COLUMNS}`,
          [
            ctx.actorId,
            toStoredPath(ctx, from),
            to.root,
            to.scope,
            to.scope === 'user' ? ctx.actorId : null,
            toStoredPath(ctx, to),
          ],
        )
        .catch((err: unknown) => {
          if (!isUniqueViolation(err)) throw err;
          throw new CrmDomainError(409, 'FILE_EXISTS', `'${to.normalizedPath}' already exists`);
        });
      const row = res.rows[0];
      if (!row) throw new CrmDomainError(404, 'FILE_NOT_FOUND', `'${from.normalizedPath}' not found`);
      if (from.scope === 'workspace' || to.scope === 'workspace') {
        // A private file's name stays out of the shared audit trail.
        const shown = (file: VirtualPath) => (file.scope === 'workspace' ? file.normalizedPath : `${file.root}/user/…`);
        await appendAudit(client, ctx, 'workspace_file', row.id!, 'file.moved', { path: { before: shown(from), after: shown(to) } });
      }
      return hydrateFile(ctx, row);
    });
  }

  async deleteFilesystemFile(ctx: ActorContext, path: string): Promise<{ path: string; deleted: boolean }> {
    const file = normalizeVirtualPath(path);
    assertFileWritable(ctx, file);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ id: string; etag: string }>(
        `DELETE FROM public.crm_workspace_files WHERE ${VISIBLE_FILES} AND path = $2 RETURNING id, etag`,
        [ctx.actorId, toStoredPath(ctx, file)],
      );
      const row = res.rows[0];
      if (row && file.scope === 'workspace') {
        await appendAudit(client, ctx, 'workspace_file', row.id, 'file.deleted', { path: file.normalizedPath, etag: row.etag });
      }
      return { path: file.normalizedPath, deleted: Boolean(row) };
    });
  }

  /** Ranks by how many words of the query appear, and where: title first, then summary, then body. */
  async searchFilesystem(
    ctx: ActorContext,
    query: string,
    opts: { root?: WorkspaceFileRoot; scope?: WorkspaceFileScope; limit?: number } = {},
  ): Promise<WorkspaceFileHit[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const builtIn = SYSTEM_SKILLS.map(({ root, scope, path, title, tldr, content_markdown }) => ({
      root, scope, path, title, tldr, content_markdown,
    }));
    const res = await withOrgReadQuery<WorkspaceFileHit>(
      this.pool,
      ctx.orgId,
      `WITH files AS (
         SELECT root, scope, path, title, tldr, content_markdown FROM public.crm_workspace_files WHERE ${VISIBLE_FILES}
         UNION ALL
         SELECT * FROM jsonb_to_recordset($2::jsonb)
           AS s(root text, scope text, path text, title text, tldr text, content_markdown text)
       ), scored AS (
         SELECT f.*, m.score, m.first_match
         FROM files f
         CROSS JOIN LATERAL (
           SELECT sum(5 * (f.title ~* ('\\m' || term))::int
                    + 3 * (COALESCE(f.tldr, '') ~* ('\\m' || term))::int
                    + (f.content_markdown ~* ('\\m' || term))::int)::int AS score,
                  min(NULLIF(regexp_instr(f.content_markdown, '\\m' || term, 1, 1, 0, 'i'), 0)) AS first_match
           FROM unnest($3::text[]) AS term
         ) m
         WHERE ($4::text IS NULL OR f.root = $4) AND ($5::text IS NULL OR f.scope = $5)
       )
       SELECT root, scope, path, title, tldr, score,
              btrim(substr(content_markdown, GREATEST(1, COALESCE(first_match, 1) - 60), 280)) AS snippet
       FROM scored
       WHERE score > 0
       ORDER BY score DESC, path
       LIMIT $6`,
      [ctx.actorId, JSON.stringify(builtIn), terms, opts.root ?? null, opts.scope ?? null, clampLimit(opts.limit, MAX_LIMIT, 10)],
    );
    return res.rows.map((row) => ({ ...row, path: toVirtualPath(ctx, row) }));
  }

  // Memories. Only the person they are about can list or delete them, whatever anyone's role.

  async listUserMemories(ctx: ActorContext): Promise<UserAgentMemoryRow[]> {
    const res = await withOrgReadQuery<UserAgentMemoryRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_user_agent_memories
       WHERE actor_id = $1 AND active
       ORDER BY created_at DESC, id
       LIMIT ${MAX_LIMIT}`,
      [ctx.actorId],
    );
    return res.rows;
  }

  /** Remembering the same thing twice returns the first memory. */
  async addUserMemory(
    ctx: ActorContext,
    input: { content: string; kind?: UserMemoryKind; source_session_id?: string | null },
  ): Promise<UserAgentMemoryRow> {
    const code = 'INVALID_MEMORY';
    const content = requiredText(input.content, MAX_MEMORY, code, 'content');
    const kind = oneOf(input.kind ?? 'preference', MEMORY_KINDS, code, 'kind');
    const sessionId = optionalUuid(input.source_session_id, code, 'source_session_id');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const known = await client.query<UserAgentMemoryRow>(
        `SELECT * FROM public.crm_user_agent_memories
         WHERE actor_id = $1 AND kind = $2 AND lower(content) = lower($3) AND active
         LIMIT 1`,
        [ctx.actorId, kind, content],
      );
      if (known.rows[0]) return known.rows[0];
      const res = await client.query<UserAgentMemoryRow>(
        `INSERT INTO public.crm_user_agent_memories (org_id, actor_id, kind, content, source_session_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [ctx.orgId, ctx.actorId, kind, content, sessionId],
      );
      return res.rows[0]!;
    });
  }

  /** Erases the memory rather than hiding it. */
  async deleteUserMemory(ctx: ActorContext, id: string): Promise<{ id: string; deleted: boolean }> {
    if (!UUID_RE.test(id)) return { id, deleted: false };
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(`DELETE FROM public.crm_user_agent_memories WHERE id = $1 AND actor_id = $2`, [
        id,
        ctx.actorId,
      ]);
      return { id, deleted: (res.rowCount ?? 0) > 0 };
    });
  }

  // Governance

  async getWorkspacePolicy(ctx: ActorContext): Promise<WorkspacePolicy> {
    const bucket = getV23OrgBucket(this.pool, ctx.orgId);
    if (bucket.workspacePolicy && bucket.workspacePolicy.expiresAt > Date.now()) {
      return structuredClone(bucket.workspacePolicy.value);
    }
    const res = await withOrgReadQuery<{ policy_json: unknown }>(
      this.pool,
      ctx.orgId,
      `SELECT policy_json FROM public.crm_workspace_policies WHERE policy_key = $1`,
      [GOVERNANCE_KEY],
    );
    const policy = readPolicy(res.rows[0]?.policy_json);
    bucket.workspacePolicy = { value: policy, expiresAt: Date.now() + V23_CACHE_TTL_MS };
    return structuredClone(policy);
  }

  /**
   * Changes only the settings given. The stored policy never applies to this method, so admins can always undo
   * a `no_one`.
   */
  async upsertWorkspacePolicy(ctx: ActorContext, policy: WorkspacePolicyPatch): Promise<WorkspacePolicy> {
    assertAdmin(ctx, 'change the workspace policy');
    assertNotAgent(ctx, 'change the workspace policy');
    const saved = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const before = await loadPolicy(client, 'FOR UPDATE');
      const after = applyPolicyPatch(before, policy);
      await savePolicyRow(client, ctx, GOVERNANCE_KEY, after);
      await appendAudit(client, ctx, 'workspace_policy', ORG_LEVEL_AUDIT_ID, 'policy.updated', { before, after });
      return after;
    });
    invalidateV23OrgCache(this.pool, ctx.orgId, 'workspacePolicy');
    return saved;
  }

  async getUserAgentSettings(ctx: ActorContext): Promise<UserAgentSettings> {
    const res = await withOrgReadQuery<{ policy_json: unknown }>(
      this.pool,
      ctx.orgId,
      `SELECT policy_json FROM public.crm_workspace_policies WHERE policy_key = $1`,
      [agentSettingsKey(ctx)],
    );
    return readAgentSettings(res.rows[0]?.policy_json);
  }

  /** Changes the actor's own settings. `delete_always_confirms` stays true whatever is passed. */
  async upsertUserAgentSettings(
    ctx: ActorContext,
    settings: { record_writes?: AgentPermissionMode; external_http?: AgentPermissionMode; delete_always_confirms?: boolean },
  ): Promise<UserAgentSettings> {
    assertNotAgent(ctx, 'change agent permissions');
    const code = 'INVALID_AGENT_SETTINGS';
    if (!isObject(settings)) throw invalid(code, 'settings must be an object');
    const patch: Record<string, AgentPermissionMode> = {};
    for (const field of ['record_writes', 'external_http'] as const) {
      if (settings[field] !== undefined) patch[field] = oneOf(settings[field], PERMISSION_MODES, code, field);
    }
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ policy_json: unknown }>(
        `SELECT policy_json FROM public.crm_workspace_policies WHERE policy_key = $1 FOR UPDATE`,
        [agentSettingsKey(ctx)],
      );
      const next = { ...readAgentSettings(res.rows[0]?.policy_json), ...patch };
      await savePolicyRow(client, ctx, agentSettingsKey(ctx), next);
      return next;
    });
  }

  // Deleted items

  /** Most recently deleted first. Follows record visibility and leaves out merged duplicates. */
  async listDeletedItems(ctx: ActorContext, opts: { objectSlug?: string; limit?: number } = {}): Promise<DeletedItem[]> {
    const res = await withOrgReadQuery<DeletedItem>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM (${DELETED_ITEMS}) deleted
       WHERE ($4::text IS NULL OR object_slug = $4)
       ORDER BY archived_at DESC, id
       LIMIT $5`,
      [...visibilityParams(ctx), opts.objectSlug ?? null, clampLimit(opts.limit)],
    );
    return res.rows;
  }

  async restoreDeletedRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    beforeCommit?: BeforeRecordCommit<{ id: string; object_slug: string }>,
  ): Promise<{ id: string; object_slug: string }> {
    assertCanWrite(ctx, 'restore records');
    const notFound = () => new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
    if (!UUID_RE.test(recordId)) throw notFound();
    const core = Object.hasOwn(CORE_RECORDS, objectSlug) ? CORE_RECORDS[objectSlug] : undefined;
    const table = core?.table ?? 'public.crm_custom_records';
    const isObjectType = core
      ? '$5::text IS NOT NULL'
      : `r.object_id = (SELECT id FROM public.crm_object_definitions WHERE slug = $5 AND kind = 'custom')`;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const found = await client.query<{ archived_at: Date | null }>(
        `SELECT r.archived_at FROM ${table} r WHERE ${RECORD_VISIBLE} AND r.id = $4 AND ${isObjectType} FOR UPDATE`,
        [...visibilityParams(ctx), recordId, objectSlug],
      );
      if (!found.rows[0]) throw notFound();
      const deletedAt = found.rows[0].archived_at;
      if (!deletedAt) throw new CrmDomainError(409, 'RECORD_NOT_DELETED', `This ${objectSlug} is not deleted`);

      const merged = await client.query<{ merged_into_id: string }>(
        `SELECT merged_into_id FROM public.crm_record_redirects WHERE object_slug = $1 AND merged_from_id = $2`,
        [objectSlug, recordId],
      );
      if (merged.rows[0]) {
        throw new CrmDomainError(409, 'RECORD_MERGED', `This ${objectSlug} was merged into another record`, {
          merged_into_id: merged.rows[0].merged_into_id,
        });
      }

      await client.query(`UPDATE ${table} SET archived_at = NULL, updated_at = now() WHERE id = $1`, [recordId]).catch((err: unknown) => {
        if (!isUniqueViolation(err)) throw err;
        throw new CrmDomainError(409, 'RESTORE_CONFLICT', `Another ${objectSlug} now uses the same email or domain`);
      });
      await appendAudit(client, ctx, objectSlug, recordId, 'record.restored', { archived_at: { before: deletedAt, after: null } });
      const restored = { id: recordId, object_slug: objectSlug };
      await beforeCommit?.(client, restored);
      return restored;
    });
  }

  // Capture policies and excluded activities

  /** The mailbox's own policy, else the org default, else the built-in one. */
  async getCapturePolicy(ctx: ActorContext, mailboxKey: string = DEFAULT_MAILBOX_KEY): Promise<EffectiveCapturePolicy> {
    const key = clean(mailboxKey).toLowerCase() || DEFAULT_MAILBOX_KEY;
    const res = await withOrgReadQuery<Omit<EffectiveCapturePolicy, 'source'>>(
      this.pool,
      ctx.orgId,
      `SELECT mailbox_key, capture_mode, exclusion_categories_json, updated_by, updated_at
       FROM public.crm_capture_policies
       WHERE mailbox_key IN ($1, $2)
       ORDER BY (mailbox_key = $1) DESC
       LIMIT 1`,
      [key, DEFAULT_MAILBOX_KEY],
    );
    const row = res.rows[0];
    if (!row) {
      return {
        mailbox_key: key,
        capture_mode: 'on_outbound',
        exclusion_categories_json: structuredClone(DEFAULT_EXCLUSION_CATEGORIES) as ExclusionCategory[],
        source: 'built_in',
        updated_by: null,
        updated_at: null,
      };
    }
    return { ...row, source: row.mailbox_key === DEFAULT_MAILBOX_KEY ? 'org_default' : 'mailbox', mailbox_key: key };
  }

  /** The org default needs an admin. A mailbox's own policy can also be changed by the mailbox's owner. */
  async upsertCapturePolicy(ctx: ActorContext, input: UpsertCapturePolicyInput): Promise<EffectiveCapturePolicy> {
    const code = 'INVALID_CAPTURE_POLICY';
    assertCanWrite(ctx, 'change capture policies');
    assertNotAgent(ctx, 'change capture policies');
    const key = (optionalText(input.mailbox_key, 320, code, 'mailbox_key') ?? DEFAULT_MAILBOX_KEY).toLowerCase();
    if (input.capture_mode !== undefined) oneOf(input.capture_mode, CAPTURE_MODES, code, 'capture_mode');
    const categories = input.exclusion_categories === undefined ? null : parseExclusionCategories(input.exclusion_categories);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (ctx.role !== 'admin') {
        const owned = await client.query(
          `SELECT 1 FROM public.crm_mailboxes WHERE owner_id = $1 AND (lower(email_address) = $2 OR id::text = $2)`,
          [ctx.actorId, key],
        );
        if (!owned.rows[0]) throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins and the mailbox owner can change this policy');
      }
      // A mailbox's first policy starts from what applied to it before.
      const current = await this.loadCapturePolicy(client, key);
      await client.query(
        `INSERT INTO public.crm_capture_policies (org_id, mailbox_key, capture_mode, exclusion_categories_json, updated_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (org_id, mailbox_key) DO UPDATE SET
           capture_mode = EXCLUDED.capture_mode,
           exclusion_categories_json = EXCLUDED.exclusion_categories_json,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          ctx.orgId,
          key,
          input.capture_mode ?? current.capture_mode,
          toJson(categories ?? current.exclusion_categories_json),
          ctx.actorId,
        ],
      );
      return this.loadCapturePolicy(client, key);
    });
  }

  private async loadCapturePolicy(client: PoolClient, key: string): Promise<EffectiveCapturePolicy> {
    const res = await client.query<Omit<EffectiveCapturePolicy, 'source'>>(
      `SELECT mailbox_key, capture_mode, exclusion_categories_json, updated_by, updated_at
       FROM public.crm_capture_policies
       WHERE mailbox_key IN ($1, $2)
       ORDER BY (mailbox_key = $1) DESC
       LIMIT 1`,
      [key, DEFAULT_MAILBOX_KEY],
    );
    const row = res.rows[0];
    if (!row) {
      return {
        mailbox_key: key,
        capture_mode: 'on_outbound',
        exclusion_categories_json: structuredClone(DEFAULT_EXCLUSION_CATEGORIES) as ExclusionCategory[],
        source: 'built_in',
        updated_by: null,
        updated_at: null,
      };
    }
    return { ...row, source: row.mailbox_key === DEFAULT_MAILBOX_KEY ? 'org_default' : 'mailbox', mailbox_key: key };
  }

  /** Lists quarantined activities unless `status` says otherwise, newest first. */
  async listExcludedActivities(
    ctx: ActorContext,
    opts: { status?: ExcludedActivityRow['status'] | 'all'; category_slug?: string; limit?: number } = {},
  ): Promise<ExcludedActivityRow[]> {
    const status = oneOf(opts.status ?? 'quarantined', ['quarantined', 'restored', 'all'], 'INVALID_EXCLUDED_ACTIVITY', 'status');
    const res = await withOrgReadQuery<ExcludedActivityRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_excluded_activities
       WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR category_slug = $2)
       ORDER BY created_at DESC, id
       LIMIT $3`,
      [status === 'all' ? null : status, opts.category_slug ?? null, clampLimit(opts.limit)],
    );
    return res.rows;
  }

  async quarantineActivity(ctx: ActorContext, input: QuarantineActivityInput): Promise<ExcludedActivityRow> {
    const code = 'INVALID_EXCLUDED_ACTIVITY';
    assertCanWrite(ctx, 'exclude activities');
    const sourceKind = oneOf(input.source_kind, EXCLUSION_SOURCES, code, 'source_kind');
    const categorySlug = requiredMatch(input.category_slug, FIELD_SLUG_RE, code, 'category_slug');
    const sourceRef = optionalText(input.source_ref, 1000, code, 'source_ref');
    const payload = input.payload ?? {};
    if (!isObject(payload)) throw invalid(code, 'payload must be an object');
    const { source_ref: _ignored, ...rest } = payload;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<ExcludedActivityRow>(
        `INSERT INTO public.crm_excluded_activities
          (org_id, source_kind, category_slug, category_name, subject, sender_email, snippet, payload_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (org_id, source_kind, (payload_json ->> 'source_ref')) WHERE payload_json ->> 'source_ref' IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          ctx.orgId,
          sourceKind,
          categorySlug,
          requiredText(input.category_name, MAX_NAME, code, 'category_name'),
          shorten(input.subject, 500) ?? '(no subject)',
          shorten(input.sender_email, 320)?.toLowerCase() ?? null,
          shorten(input.snippet, 500),
          toJson(sourceRef ? { ...rest, source_ref: sourceRef } : rest),
        ],
      );
      if (res.rows[0]) return res.rows[0];
      const known = await client.query<ExcludedActivityRow>(
        `SELECT * FROM public.crm_excluded_activities WHERE source_kind = $1 AND payload_json ->> 'source_ref' = $2`,
        [sourceKind, sourceRef],
      );
      return known.rows[0]!;
    });
  }

  /** Marks the activity as wanted. The caller adds it to the timeline from `payload_json`. Repeating it is harmless. */
  async restoreExcludedActivity(ctx: ActorContext, id: string): Promise<ExcludedActivityRow> {
    assertCanWrite(ctx, 'restore excluded activities');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const found = UUID_RE.test(id)
        ? await client.query<ExcludedActivityRow>(`SELECT * FROM public.crm_excluded_activities WHERE id = $1 FOR UPDATE`, [id])
        : null;
      const row = found?.rows[0];
      if (!row) throw new CrmDomainError(404, 'EXCLUDED_ACTIVITY_NOT_FOUND', `Excluded activity '${id}' not found`);
      if (row.status === 'restored') return row;
      const res = await client.query<ExcludedActivityRow>(
        `UPDATE public.crm_excluded_activities
         SET status = 'restored', restored_by = $2, restored_at = now(), updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [id, ctx.actorId],
      );
      await appendAudit(client, ctx, 'excluded_activity', id, 'capture.restored', {
        source_kind: row.source_kind,
        category_slug: row.category_slug,
      });
      return res.rows[0]!;
    });
  }

  // Outbound MCP connectors

  async listMcpConnectors(ctx: ActorContext): Promise<McpConnectorRow[]> {
    const res = await withOrgReadQuery<McpConnectorRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_mcp_connectors ORDER BY slug`,
    );
    return res.rows;
  }

  async getMcpConnector(ctx: ActorContext, slug: string): Promise<McpConnectorRow | null> {
    const res = await withOrgReadQuery<McpConnectorRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_mcp_connectors WHERE slug = $1`,
      [slug],
    );
    return res.rows[0] ?? null;
  }

  /** Writes stay off until someone turns them on. A new address forgets the tools found at the old one. */
  async upsertMcpConnector(ctx: ActorContext, input: UpsertMcpConnectorInput): Promise<McpConnectorRow> {
    const code = 'INVALID_CONNECTOR';
    const slug = requiredMatch(input.slug, DASHED_SLUG_RE, code, 'slug');
    const name = requiredText(input.name, MAX_NAME, code, 'name');
    const endpointUrl = parseConnectorUrl(input.endpoint_url);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'connectors');
      const stored = await client.query<McpConnectorRow>(
        `SELECT * FROM public.crm_mcp_connectors WHERE slug = $1 FOR UPDATE`,
        [slug],
      );
      const before = stored.rows[0];
      const authMode = oneOf(input.auth_mode ?? before?.auth_mode ?? 'none', CONNECTOR_AUTH_MODES, code, 'auth_mode');
      if (authMode === 'none' && clean(input.credential_ref)) {
        throw invalid('INVALID_CREDENTIAL_REF', 'Set auth_mode to use a credential_ref');
      }
      const credentialRef = parseCredentialRef(
        authMode,
        input.credential_ref === undefined ? (before?.credential_ref ?? null) : input.credential_ref,
      );
      if (authMode === 'sealed_vault_ref' && credentialRef !== before?.credential_ref) {
        // Vault bindings hold people's mailbox tokens, so nobody may point a connector at someone else's.
        const others = await client.query(
          `SELECT 1 FROM public.crm_oauth_sealed_bindings WHERE binding_ref = $1 AND owner_id <> $2`,
          [credentialRef, ctx.actorId],
        );
        if (others.rows[0]) throw new CrmDomainError(403, 'CREDENTIAL_NOT_OWNED', 'That vault binding belongs to someone else');
      }
      const res = await client.query<McpConnectorRow>(
        `INSERT INTO public.crm_mcp_connectors AS c
          (org_id, slug, name, endpoint_url, transport, auth_mode, credential_ref, allow_in_playbooks, allow_writes, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           endpoint_url = EXCLUDED.endpoint_url,
           transport = EXCLUDED.transport,
           auth_mode = EXCLUDED.auth_mode,
           credential_ref = EXCLUDED.credential_ref,
           allow_in_playbooks = EXCLUDED.allow_in_playbooks,
           allow_writes = EXCLUDED.allow_writes,
           status = EXCLUDED.status,
           discovered_tools_json = CASE WHEN c.endpoint_url = EXCLUDED.endpoint_url THEN c.discovered_tools_json ELSE '[]'::jsonb END,
           last_discovered_at = CASE WHEN c.endpoint_url = EXCLUDED.endpoint_url THEN c.last_discovered_at END,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          slug,
          name,
          endpointUrl,
          oneOf(input.transport ?? before?.transport ?? 'streamable_http', CONNECTOR_TRANSPORTS, code, 'transport'),
          authMode,
          credentialRef,
          input.allow_in_playbooks ?? before?.allow_in_playbooks ?? false,
          input.allow_writes ?? before?.allow_writes ?? false,
          oneOf(input.status ?? before?.status ?? 'active', CONNECTOR_STATUSES, code, 'status'),
          ctx.actorId,
        ],
      );
      const after = res.rows[0]!;
      await appendAudit(client, ctx, 'mcp_connector', after.id, before ? 'connector.updated' : 'connector.created', {
        slug,
        endpoint_url: { before: before?.endpoint_url ?? null, after: after.endpoint_url },
        credential_ref: { before: before?.credential_ref ?? null, after: after.credential_ref },
        allow_writes: { before: before?.allow_writes ?? null, after: after.allow_writes },
        allow_in_playbooks: { before: before?.allow_in_playbooks ?? null, after: after.allow_in_playbooks },
      });
      return after;
    });
  }

  async deleteMcpConnector(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'connectors');
      const res = await client.query<{ id: string; endpoint_url: string }>(
        `DELETE FROM public.crm_mcp_connectors WHERE slug = $1 RETURNING id, endpoint_url`,
        [slug],
      );
      const row = res.rows[0];
      if (row) await appendAudit(client, ctx, 'mcp_connector', row.id, 'connector.deleted', { slug, endpoint_url: row.endpoint_url });
      return { slug, deleted: Boolean(row) };
    });
  }

  /**
   * Stores the outcome of a discovery. `readOnlyHint` decides which calls need a warrant, so agents and
   * non-admins cannot write it. Without `status`, a paused connector stays paused and others become active.
   */
  async updateConnectorDiscoveredTools(
    ctx: ActorContext,
    slug: string,
    tools: DiscoveredMcpTool[],
    status?: McpConnectorStatus,
  ): Promise<McpConnectorRow> {
    assertAdmin(ctx, 'update connector tools');
    assertNotAgent(ctx, 'update connector tools');
    const parsed = parseDiscoveredTools(tools);
    if (status !== undefined) oneOf(status, CONNECTOR_STATUSES, 'INVALID_CONNECTOR', 'status');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<McpConnectorRow>(
        `UPDATE public.crm_mcp_connectors
         SET discovered_tools_json = $2::jsonb,
             status = COALESCE($3::text, CASE WHEN status = 'paused' THEN 'paused' ELSE 'active' END),
             last_discovered_at = now(),
             updated_at = now()
         WHERE slug = $1
         RETURNING *`,
        [slug, toJson(parsed), status ?? null],
      );
      if (!res.rows[0]) throw new CrmDomainError(404, 'CONNECTOR_NOT_FOUND', `Connector '${slug}' not found`);
      return res.rows[0];
    });
  }

  // Validation rules and formula fields

  async listValidationRules(ctx: ActorContext, objectSlug?: string): Promise<ValidationRuleRow[]> {
    const bucket = getV23OrgBucket(this.pool, ctx.orgId);
    let allRules: ValidationRuleRow[];
    if (bucket.validationRules && bucket.validationRules.expiresAt > Date.now()) {
      allRules = bucket.validationRules.value;
    } else {
      const res = await withOrgReadQuery<ValidationRuleRow>(
        this.pool,
        ctx.orgId,
        `SELECT * FROM public.crm_validation_rules ORDER BY object_slug, slug`,
      );
      allRules = res.rows;
      bucket.validationRules = { value: allRules, expiresAt: Date.now() + V23_CACHE_TTL_MS };
    }
    return objectSlug ? allRules.filter((r) => r.object_slug === objectSlug) : [...allRules];
  }

  async upsertValidationRule(ctx: ActorContext, input: UpsertValidationRuleInput): Promise<ValidationRuleRow> {
    const code = 'INVALID_VALIDATION_RULE';
    const objectSlug = requiredMatch(input.object_slug, OBJECT_SLUG_RE, code, 'object_slug');
    const slug = requiredMatch(input.slug, DASHED_SLUG_RE, code, 'slug');
    const values = [
      ctx.orgId,
      objectSlug,
      slug,
      requiredText(input.name, MAX_NAME, code, 'name'),
      optionalText(input.description, MAX_TEXT, code, 'description'),
      input.enabled ?? null,
      optionalObject(input.conditions, code, 'conditions'),
      optionalObject(input.requirements, code, 'requirements'),
      ctx.actorId,
      input.description !== undefined,
    ];
    const saved = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'data_model');
      const res = await client.query<ValidationRuleRow>(
        `INSERT INTO public.crm_validation_rules AS r
          (org_id, object_slug, slug, name, description, enabled, conditions_json, requirements_json, created_by)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::boolean, true), COALESCE($7::jsonb, '{}'::jsonb), COALESCE($8::jsonb, '{}'::jsonb), $9)
         ON CONFLICT (org_id, object_slug, slug) DO UPDATE SET
           name = EXCLUDED.name,
           description = CASE WHEN $10::boolean THEN EXCLUDED.description ELSE r.description END,
           enabled = COALESCE($6::boolean, r.enabled),
           conditions_json = COALESCE($7::jsonb, r.conditions_json),
           requirements_json = COALESCE($8::jsonb, r.requirements_json),
           updated_at = now()
         RETURNING *`,
        values,
      );
      const row = res.rows[0]!;
      await appendAudit(client, ctx, 'validation_rule', row.id, 'validation_rule.saved', {
        object_slug: objectSlug,
        slug,
        enabled: row.enabled,
        conditions: row.conditions_json,
        requirements: row.requirements_json,
      });
      return row;
    });
    invalidateV23OrgCache(this.pool, ctx.orgId, 'validationRules');
    return saved;
  }

  async deleteValidationRule(ctx: ActorContext, objectSlug: string, slug: string): Promise<{ slug: string; deleted: boolean }> {
    const out = await this.deleteDataModelRow(ctx, 'public.crm_validation_rules', 'validation_rule', objectSlug, slug);
    invalidateV23OrgCache(this.pool, ctx.orgId, 'validationRules');
    return out;
  }

  async deleteValidationRuleById(ctx: ActorContext, id: string): Promise<{ id: string; deleted: boolean }> {
    if (!UUID_RE.test(id)) return { id, deleted: false };
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'data_model');
      const res = await client.query<{ id: string }>(
        `DELETE FROM public.crm_validation_rules WHERE id = $1 RETURNING id`,
        [id],
      );
      return { id, deleted: (res.rowCount ?? 0) > 0 };
    });
    invalidateV23OrgCache(this.pool, ctx.orgId, 'validationRules');
    return out;
  }

  async listFormulaFields(ctx: ActorContext, objectSlug?: string): Promise<FormulaFieldRow[]> {
    const bucket = getV23OrgBucket(this.pool, ctx.orgId);
    let allFields: FormulaFieldRow[];
    if (bucket.formulaFields && bucket.formulaFields.expiresAt > Date.now()) {
      allFields = bucket.formulaFields.value;
    } else {
      const res = await withOrgReadQuery<FormulaFieldRow>(
        this.pool,
        ctx.orgId,
        `SELECT * FROM public.crm_formula_fields ORDER BY object_slug, slug`,
      );
      allFields = res.rows;
      bucket.formulaFields = { value: allFields, expiresAt: Date.now() + V23_CACHE_TTL_MS };
    }
    return objectSlug ? allFields.filter((f) => f.object_slug === objectSlug) : [...allFields];
  }

  /** Stores the expression as text. It is never run as SQL. */
  async upsertFormulaField(ctx: ActorContext, input: UpsertFormulaFieldInput): Promise<FormulaFieldRow> {
    const code = 'INVALID_FORMULA_FIELD';
    const objectSlug = requiredMatch(input.object_slug, OBJECT_SLUG_RE, code, 'object_slug');
    const slug = requiredMatch(input.slug, FIELD_SLUG_RE, code, 'slug');
    if (input.output_type !== undefined) oneOf(input.output_type, FORMULA_OUTPUTS, code, 'output_type');
    const values = [
      ctx.orgId,
      objectSlug,
      slug,
      requiredText(input.label, MAX_NAME, code, 'label'),
      optionalText(input.description, MAX_TEXT, code, 'description'),
      input.output_type ?? null,
      requiredText(input.expression, MAX_EXPRESSION, code, 'expression'),
      input.enabled ?? null,
      ctx.actorId,
      input.description !== undefined,
    ];
    const saved = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'data_model');
      const res = await client.query<FormulaFieldRow>(
        `INSERT INTO public.crm_formula_fields AS f
          (org_id, object_slug, slug, label, description, output_type, expression, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::text, 'number'), $7, COALESCE($8::boolean, true), $9)
         ON CONFLICT (org_id, object_slug, slug) DO UPDATE SET
           label = EXCLUDED.label,
           description = CASE WHEN $10::boolean THEN EXCLUDED.description ELSE f.description END,
           output_type = COALESCE($6::text, f.output_type),
           expression = EXCLUDED.expression,
           enabled = COALESCE($8::boolean, f.enabled),
           updated_at = now()
         RETURNING *`,
        values,
      );
      const row = res.rows[0]!;
      await appendAudit(client, ctx, 'formula_field', row.id, 'formula_field.saved', {
        object_slug: objectSlug,
        slug,
        output_type: row.output_type,
        expression: row.expression,
        enabled: row.enabled,
      });
      return row;
    });
    invalidateV23OrgCache(this.pool, ctx.orgId, 'formulaFields');
    return saved;
  }

  async deleteFormulaField(ctx: ActorContext, objectSlug: string, slug: string): Promise<{ slug: string; deleted: boolean }> {
    const out = await this.deleteDataModelRow(ctx, 'public.crm_formula_fields', 'formula_field', objectSlug, slug);
    invalidateV23OrgCache(this.pool, ctx.orgId, 'formulaFields');
    return out;
  }

  async deleteFormulaFieldById(ctx: ActorContext, id: string): Promise<{ id: string; deleted: boolean }> {
    if (!UUID_RE.test(id)) return { id, deleted: false };
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'data_model');
      const res = await client.query<{ id: string }>(
        `DELETE FROM public.crm_formula_fields WHERE id = $1 RETURNING id`,
        [id],
      );
      return { id, deleted: (res.rowCount ?? 0) > 0 };
    });
    invalidateV23OrgCache(this.pool, ctx.orgId, 'formulaFields');
    return out;
  }

  private async deleteDataModelRow(
    ctx: ActorContext,
    table: 'public.crm_validation_rules' | 'public.crm_formula_fields',
    kind: 'validation_rule' | 'formula_field',
    objectSlug: string,
    slug: string,
  ): Promise<{ slug: string; deleted: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'data_model');
      const res = await client.query<{ id: string }>(`DELETE FROM ${table} WHERE object_slug = $1 AND slug = $2 RETURNING id`, [
        objectSlug,
        slug,
      ]);
      const row = res.rows[0];
      if (row) await appendAudit(client, ctx, kind, row.id, `${kind}.deleted`, { object_slug: objectSlug, slug });
      return { slug, deleted: Boolean(row) };
    });
  }

  // Playbook runs

  /**
   * For the playbook worker, after a step finishes. Reporting a step again changes nothing, and
   * `resume_from_step` only moves forward, so a restarted run skips the steps it already did.
   */
  async checkpointPlaybookStep(orgId: string, runId: string, stepIndex: number, stepResult: unknown): Promise<PlaybookRunRow> {
    if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 10_000) {
      throw invalid('INVALID_PLAYBOOK_STEP', 'stepIndex must be a whole number from 0 to 10000');
    }
    const step = toJson({ step_index: stepIndex, completed_at: new Date().toISOString(), result: stepResult ?? null });
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = UUID_RE.test(runId)
        ? await client.query<PlaybookRunRow>(
            `UPDATE public.crm_playbook_runs
             SET completed_steps_json = CASE
                   WHEN completed_steps_json @> jsonb_build_array(jsonb_build_object('step_index', $2::int)) THEN completed_steps_json
                   ELSE completed_steps_json || jsonb_build_array($3::jsonb)
                 END,
                 resume_from_step = GREATEST(resume_from_step, $2::int + 1)
             WHERE id = $1 AND status = 'running'
             RETURNING *`,
            [runId, stepIndex, step],
          )
        : null;
      return res?.rows[0] ?? rejectRun(client, runId, 'checkpoint');
    });
  }

  /** For the playbook worker. Parks a run until a person releases or dismisses it. */
  async holdPlaybookRun(orgId: string, runId: string, reason: string): Promise<PlaybookRunRow> {
    const text = shorten(reason, MAX_TEXT);
    if (!text) throw invalid('INVALID_PLAYBOOK_HOLD', 'reason is required');
    return withOrgTx(this.pool, orgId, (client) => moveRun(client, runId, 'hold', text));
  }

  /** Held runs unless `status` says otherwise, newest first. */
  async listPlaybookRunsByStatus(
    ctx: ActorContext,
    opts: { status?: PlaybookRunStatus | PlaybookRunStatus[]; limit?: number } = {},
  ): Promise<PlaybookRunRow[]> {
    const statuses = [opts.status ?? 'held'].flat();
    for (const status of statuses) oneOf(status, RUN_STATUSES, 'INVALID_PLAYBOOK_STATUS', 'status');
    const res = await withOrgReadQuery<PlaybookRunRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_playbook_runs WHERE status = ANY($1::text[]) ORDER BY started_at DESC, id LIMIT $2`,
      [statuses, clampLimit(opts.limit)],
    );
    return res.rows;
  }

  /** Queues a held run to continue from its last checkpoint. */
  async releaseHeldPlaybookRun(ctx: ActorContext, runId: string): Promise<PlaybookRunRow> {
    return this.decideRun(ctx, runId, 'release');
  }

  async dismissHeldPlaybookRun(ctx: ActorContext, runId: string): Promise<PlaybookRunRow> {
    return this.decideRun(ctx, runId, 'dismiss');
  }

  /** Queues a failed run to continue from its last checkpoint. */
  async retryPlaybookRun(ctx: ActorContext, runId: string): Promise<PlaybookRunRow> {
    return this.decideRun(ctx, runId, 'retry');
  }

  private async decideRun(ctx: ActorContext, runId: string, action: 'release' | 'dismiss' | 'retry'): Promise<PlaybookRunRow> {
    // A hold waits for a person, so an agent may not lift it even where policy lets agents manage playbooks.
    if (action !== 'retry') assertNotAgent(ctx, `${action} held playbook runs`);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      await requireDomain(client, ctx, 'playbooks');
      const run = await moveRun(client, runId, action);
      await appendAudit(client, ctx, 'playbook_run', run.id, `playbook_run.${action}`, {
        playbook_slug: run.playbook_slug,
        status: run.status,
        resume_from_step: run.resume_from_step,
      });
      return run;
    });
  }

  // Meeting preps

  async listMeetingPreps(
    ctx: ActorContext,
    opts: { object_slug?: string; record_id?: string; booking_id?: string; limit?: number } = {},
  ): Promise<MeetingPrepRow[]> {
    const code = 'INVALID_MEETING_PREP';
    const res = await withOrgReadQuery<MeetingPrepRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_meeting_preps
       WHERE ($1::text IS NULL OR object_slug = $1)
         AND ($2::uuid IS NULL OR record_id = $2)
         AND ($3::uuid IS NULL OR booking_id = $3)
       ORDER BY created_at DESC, id
       LIMIT $4`,
      [
        opts.object_slug ?? null,
        optionalUuid(opts.record_id, code, 'record_id'),
        optionalUuid(opts.booking_id, code, 'booking_id'),
        clampLimit(opts.limit),
      ],
    );
    return res.rows;
  }

  /** Take the three most recently corrected briefs, even if newer ones have no feedback. */
  async listMeetingPrepCorrections(ctx: ActorContext, objectSlug: string, recordId: string): Promise<MeetingPrepCorrection[]> {
    const res = await withOrgReadQuery<Pick<MeetingPrepRow, 'user_corrections_json'>>(
      this.pool,
      ctx.orgId,
      `SELECT user_corrections_json FROM public.crm_meeting_preps
       WHERE object_slug = $1 AND record_id = $2 AND user_corrections_json <> '[]'::jsonb
       ORDER BY user_corrections_json -> -1 ->> 'created_at' DESC NULLS LAST, updated_at DESC, id
       LIMIT 3`,
      [objectSlug, requiredUuid(recordId, 'INVALID_MEETING_PREP', 'record_id')],
    );
    return res.rows.flatMap((row) => row.user_corrections_json);
  }

  async getMeetingPrep(ctx: ActorContext, id: string): Promise<MeetingPrepRow | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await withOrgReadQuery<MeetingPrepRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_meeting_preps WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  /** Regenerating a prep replaces its content and keeps the corrections people made. */
  async upsertMeetingPrep(ctx: ActorContext, input: UpsertMeetingPrepInput): Promise<MeetingPrepRow> {
    const code = 'INVALID_MEETING_PREP';
    assertCanWrite(ctx, 'save meeting preps');
    const id = optionalUuid(input.id, code, 'id');
    const bookingId = optionalUuid(input.booking_id, code, 'booking_id');
    const list = (value: unknown, field: string): string => {
      if (value !== undefined && !Array.isArray(value)) throw invalid(code, `${field} must be a list`);
      return toJson(value ?? []);
    };
    const values = [
      requiredMatch(input.object_slug, OBJECT_SLUG_RE, code, 'object_slug'),
      requiredUuid(input.record_id, code, 'record_id'),
      requiredText(input.title, 500, code, 'title'),
      requiredText(input.brief_markdown, MAX_BRIEF, code, 'brief_markdown'),
      list(input.attendees, 'attendees'),
      list(input.talking_points, 'talking_points'),
      list(input.risk_flags, 'risk_flags'),
      list(input.kb_sources, 'kb_sources'),
      optionalText(input.generated_by, MAX_NAME, code, 'generated_by') ?? 'deterministic',
    ];
    const recordConflict = () => new CrmDomainError(
      409,
      'MEETING_PREP_RECORD_CONFLICT',
      'This brief belongs to a different record. Open the original record or prepare a separate brief without this booking.',
    );
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (id) {
        const res = await client.query<MeetingPrepRow>(
          `UPDATE public.crm_meeting_preps
           SET title = $3, brief_markdown = $4, attendees_json = $5::jsonb,
               talking_points_json = $6::jsonb, risk_flags_json = $7::jsonb, kb_sources_json = $8::jsonb,
               generated_by = $9, updated_at = now()
           WHERE id = $10 AND object_slug = $1 AND record_id = $2
           RETURNING *`,
          [...values, id],
        );
        if (res.rows[0]) return res.rows[0];
        const existing = await client.query('SELECT 1 FROM public.crm_meeting_preps WHERE id = $1', [id]);
        if (existing.rowCount) throw recordConflict();
        throw new CrmDomainError(404, 'MEETING_PREP_NOT_FOUND', `Meeting prep '${id}' not found`);
      }
      const res = await client.query<MeetingPrepRow>(
        `INSERT INTO public.crm_meeting_preps
          (object_slug, record_id, title, brief_markdown, attendees_json, talking_points_json, risk_flags_json,
           kb_sources_json, generated_by, org_id, booking_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11)
         ON CONFLICT (org_id, booking_id) WHERE booking_id IS NOT NULL DO UPDATE SET
           title = EXCLUDED.title,
           brief_markdown = EXCLUDED.brief_markdown,
           attendees_json = EXCLUDED.attendees_json,
           talking_points_json = EXCLUDED.talking_points_json,
           risk_flags_json = EXCLUDED.risk_flags_json,
           kb_sources_json = EXCLUDED.kb_sources_json,
           generated_by = EXCLUDED.generated_by,
           updated_at = now()
         WHERE crm_meeting_preps.object_slug = EXCLUDED.object_slug
           AND crm_meeting_preps.record_id = EXCLUDED.record_id
         RETURNING *`,
        [...values, ctx.orgId, bookingId],
      );
      if (!res.rows[0]) throw recordConflict();
      return res.rows[0];
    });
  }

  async saveMeetingPrepCorrection(
    ctx: ActorContext,
    id: string,
    correction: string | { text: string; section?: string | null },
  ): Promise<MeetingPrepRow> {
    const code = 'INVALID_MEETING_PREP';
    assertCanWrite(ctx, 'correct meeting preps');
    const { text, section } = typeof correction === 'string' ? { text: correction, section: null } : (correction ?? {});
    const entry: MeetingPrepCorrection = {
      text: requiredText(text, MAX_TEXT, code, 'correction'),
      section: optionalText(section, MAX_NAME, code, 'section'),
      actor_id: ctx.actorId,
      created_at: new Date().toISOString(),
    };
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = UUID_RE.test(id)
        ? await client.query<MeetingPrepRow>(
            `UPDATE public.crm_meeting_preps
             SET user_corrections_json = user_corrections_json || jsonb_build_array($2::jsonb), updated_at = now()
             WHERE id = $1
             RETURNING *`,
            [id, toJson(entry)],
          )
        : null;
      if (!res?.rows[0]) throw new CrmDomainError(404, 'MEETING_PREP_NOT_FOUND', `Meeting prep '${id}' not found`);
      return res.rows[0];
    });
  }
}
