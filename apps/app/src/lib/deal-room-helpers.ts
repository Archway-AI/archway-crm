/** Field names and values match `packages/db/src/v18-deal-room.ts`, so results can be sent to the API as they are. */

export type MilestoneOwnerSide = 'buyer' | 'seller' | 'joint';
export type MilestoneStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';
export type SignerRole = 'legal' | 'finance' | 'business' | 'executive';

export interface MilestoneInput {
  title: string;
  owner_side: MilestoneOwnerSide;
  owner_name: string | null;
  /** Calendar date as YYYY-MM-DD. */
  due_date: string | null;
}

export interface SignerInput {
  signer_role: SignerRole;
  signer_name: string;
  signer_email: string;
  /** Defaults to the signer's place in the list, as it does in the API. */
  signing_order?: number;
}

export type OrderedSigner = Required<SignerInput>;

export const SIGNER_ROLES: readonly SignerRole[] = ['legal', 'finance', 'business', 'executive'];

const MAX_SIGNERS = 20;
const MAX_NAME_LENGTH = 160;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const ENTERPRISE_MAP_TEMPLATE: ReadonlyArray<Omit<MilestoneInput, 'due_date'> & { due_in_days: number }> = [
  { title: 'Security / SOC 2 Review', owner_side: 'buyer', owner_name: 'Buyer Security', due_in_days: 7 },
  { title: 'MSA & Net-30 Legal Review', owner_side: 'joint', owner_name: 'Legal, both sides', due_in_days: 14 },
  { title: 'Purchase Order Issued', owner_side: 'buyer', owner_name: 'Buyer Procurement', due_in_days: 21 },
  { title: 'Initial Fulfillment Reservation', owner_side: 'seller', owner_name: 'Fulfillment Ops', due_in_days: 28 },
  { title: 'Kickoff & Onboarding', owner_side: 'joint', owner_name: 'Deal Team and Buyer', due_in_days: 35 },
];

export const SAAS_PILOT_MAP_TEMPLATE: ReadonlyArray<Omit<MilestoneInput, 'due_date'> & { due_in_days: number }> = [
  { title: 'Technical Discovery & Sandbox Provisioning', owner_side: 'seller', owner_name: 'Solutions Engineering', due_in_days: 3 },
  { title: 'SSO, API Keys & Data Integration Check', owner_side: 'joint', owner_name: 'Buyer IT & SE', due_in_days: 7 },
  { title: 'Security Questionnaire & DPA Sign-Off', owner_side: 'buyer', owner_name: 'Buyer Security', due_in_days: 14 },
  { title: 'Pilot Success Criteria Review', owner_side: 'joint', owner_name: 'Champion & AE', due_in_days: 21 },
  { title: 'Annual Order Form & Workspace Go-Live', owner_side: 'buyer', owner_name: 'Economic Buyer', due_in_days: 28 },
];

export const AGENCY_LAUNCH_MAP_TEMPLATE: ReadonlyArray<Omit<MilestoneInput, 'due_date'> & { due_in_days: number }> = [
  { title: 'Approve SOW, Scope & 50% Deposit', owner_side: 'buyer', owner_name: 'Client Sponsor', due_in_days: 3 },
  { title: 'Brand Assets, Access & Analytics Handoff', owner_side: 'buyer', owner_name: 'Client Marketing', due_in_days: 7 },
  { title: 'Wireframes & Interactive Design Review', owner_side: 'joint', owner_name: 'Design Lead & Client', due_in_days: 14 },
  { title: 'Staging Site QA, Forms & CRM Capture Check', owner_side: 'seller', owner_name: 'Agency Engineering', due_in_days: 24 },
  { title: 'DNS Cutover, Launch & Post-Launch Training', owner_side: 'joint', owner_name: 'Agency & Client Team', due_in_days: 30 },
];

export const COLLISON_INSTALL_MAP_TEMPLATE: ReadonlyArray<Omit<MilestoneInput, 'due_date'> & { due_in_days: number }> = [
  { title: 'Live 15-Minute Install: Connect API Key & Workspace', owner_side: 'joint', owner_name: 'Founder & Solutions Lead', due_in_days: 0 },
  { title: 'Drop archway.js Tracker & Verify First Live Event', owner_side: 'joint', owner_name: 'Buyer Dev & Deal Team', due_in_days: 0 },
  { title: 'Connect Slack Channel & Approve First Test Card', owner_side: 'buyer', owner_name: 'Buyer Ops Lead', due_in_days: 1 },
  { title: 'Invite Core Team & Sync First Mailbox / Calendar', owner_side: 'buyer', owner_name: 'Buyer Admin', due_in_days: 3 },
  { title: '7-Day Live Production Value Review', owner_side: 'joint', owner_name: 'Deal Team and Buyer', due_in_days: 7 },
];

export type MapTemplateId = 'enterprise' | 'saas_pilot' | 'agency_launch' | 'collison_install';

export const MAP_TEMPLATE_CATALOG: ReadonlyArray<{
  id: MapTemplateId;
  label: string;
  milestones: ReadonlyArray<Omit<MilestoneInput, 'due_date'> & { due_in_days: number }>;
}> = [
  { id: 'enterprise', label: 'Enterprise Procurement MAP', milestones: ENTERPRISE_MAP_TEMPLATE },
  { id: 'saas_pilot', label: 'SaaS Pilot & Security Go-Live', milestones: SAAS_PILOT_MAP_TEMPLATE },
  { id: 'agency_launch', label: 'Agency Website & Sprint Launch', milestones: AGENCY_LAUNCH_MAP_TEMPLATE },
  { id: 'collison_install', label: '15-Minute Live Install Checklist (Collison)', milestones: COLLISON_INSTALL_MAP_TEMPLATE },
];

function addDays(baseIso: string, days: number): string {
  const date = new Date(`${baseIso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`Expected an ISO date, got '${baseIso}'`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Dates the selected MAP template from `baseIso`, which may be a calendar date or a full ISO timestamp. */
export function buildMapFromTemplate(templateId: MapTemplateId, baseIso: string): MilestoneInput[] {
  const tpl = MAP_TEMPLATE_CATALOG.find((t) => t.id === templateId) ?? MAP_TEMPLATE_CATALOG[0]!;
  return tpl.milestones.map(({ due_in_days, ...milestone }) => ({
    ...milestone,
    due_date: addDays(baseIso, due_in_days),
  }));
}

/** Dates the enterprise procurement template from `baseIso`. */
export function buildEnterpriseMap(baseIso: string): MilestoneInput[] {
  return buildMapFromTemplate('enterprise', baseIso);
}

export function buildSaasPilotMap(baseIso: string): MilestoneInput[] {
  return buildMapFromTemplate('saas_pilot', baseIso);
}

export function buildAgencyLaunchMap(baseIso: string): MilestoneInput[] {
  return buildMapFromTemplate('agency_launch', baseIso);
}

export function buildCollisonInstallMap(baseIso: string): MilestoneInput[] {
  return buildMapFromTemplate('collison_install', baseIso);
}

export const DEFAULT_SIGNER_CHAIN_PRESET: readonly SignerRole[] = ['legal', 'finance', 'business'];

/** Keeps anyone already entered for a preset role, and suggests the primary contact as the business signer. */
export function buildDefaultSignerChain(
  current: readonly SignerInput[] = [],
  primaryContact: { name?: string; email?: string } = {},
): OrderedSigner[] {
  return DEFAULT_SIGNER_CHAIN_PRESET.map((role, index) => {
    const entered = current.find((s) => s.signer_role === role);
    const suggested = role === 'business' ? primaryContact : {};
    return {
      signer_role: role,
      signer_name: entered?.signer_name || suggested.name || '',
      signer_email: entered?.signer_email || suggested.email || '',
      signing_order: index + 1,
    };
  });
}

/** An empty chain is valid: saving it returns the quote to a single signature. */
export function normalizeSignerSequence(signers: readonly SignerInput[]): {
  valid: boolean;
  signers: OrderedSigner[];
  errors: string[];
} {
  const ordered = signers
    .map((s, index) => ({
      signer_role: s.signer_role,
      signer_name: s.signer_name.replace(/\s+/g, ' ').trim(),
      signer_email: s.signer_email.trim().toLowerCase(),
      signing_order: s.signing_order ?? index + 1,
    }))
    .sort((a, b) => a.signing_order - b.signing_order)
    .map((s, index) => ({ ...s, signing_order: index + 1 }));

  const errors: string[] = [];
  if (ordered.length > MAX_SIGNERS) errors.push(`A quote can have at most ${MAX_SIGNERS} signers.`);

  const firstStepByEmail = new Map<string, number>();
  for (const { signer_role, signer_name, signer_email, signing_order: step } of ordered) {
    if (!SIGNER_ROLES.includes(signer_role)) errors.push(`Step ${step}: choose a role.`);
    if (!signer_name) errors.push(`Step ${step}: enter the signer's name.`);
    else if (signer_name.length > MAX_NAME_LENGTH) {
      errors.push(`Step ${step}: keep the name under ${MAX_NAME_LENGTH + 1} characters.`);
    }
    if (!EMAIL_RE.test(signer_email)) {
      errors.push(`Step ${step}: enter a valid email address.`);
      continue;
    }
    const firstStep = firstStepByEmail.get(signer_email);
    if (firstStep === undefined) firstStepByEmail.set(signer_email, step);
    else errors.push(`Step ${step}: ${signer_email} is already the signer for step ${firstStep}.`);
  }

  return { valid: errors.length === 0, signers: ordered, errors };
}

export function computeMapProgress(milestones: ReadonlyArray<{ status: MilestoneStatus }>): {
  total: number;
  done: number;
  blocked: number;
  pct: number | null;
} {
  const total = milestones.length;
  const done = milestones.filter((m) => m.status === 'completed').length;
  const blocked = milestones.filter((m) => m.status === 'blocked').length;
  return { total, done, blocked, pct: total === 0 ? null : Math.round((done / total) * 100) };
}

/** These openings are written by `CrmDealRoomRepository.addComment`. Emails on the same deal never use them. */
const DEAL_ROOM_SUMMARY_RE = /^(Inbound deal room Q&A|Deal room reply) from /i;

export function isDealRoomActivity(activity: { summary: string; actor_kind?: string }): boolean {
  return activity.actor_kind === 'buyer' || DEAL_ROOM_SUMMARY_RE.test(activity.summary);
}

/** True when a deal's inbox thread holds any Deal Room Q&A, even if an email arrived after it. */
export function isDealRoomThread(thread: {
  object_slug: string;
  latest_subject: string;
  messages: ReadonlyArray<{ summary: string; actor_kind?: string }>;
}): boolean {
  if (thread.object_slug !== 'deal') return false;
  return DEAL_ROOM_SUMMARY_RE.test(thread.latest_subject) || thread.messages.some(isDealRoomActivity);
}
