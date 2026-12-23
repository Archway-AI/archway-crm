import type { Pool, PoolClient } from 'pg';
import { withOrgRead, withOrgTx } from '@archwayai/crm-db';

export interface CapturedParticipant {
  email: string;
  fullName?: string;
  jobTitle?: string;
}

type SourceKind = 'email' | 'calendar' | 'transcript' | 'booking';

/** The columns a scan writes. */
interface SuggestionDraft {
  dedupe_key: string;
  entity_kind: 'person' | 'person_and_company';
  action_kind: 'create' | 'enrich';
  source_kind: SourceKind;
  source_ref: string;
  source_snippet: string | null;
  email_norm: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  job_title: string | null;
  company_name: string | null;
  company_domain: string | null;
  matched_person_id: string | null;
  matched_company_id: string | null;
  confidence: number;
  metadata_json: Record<string, unknown>;
}

export interface AutoCaptureSuggestion extends SuggestionDraft {
  id: string;
  status: 'pending';
  created_at: Date;
  updated_at: Date;
}

export interface AutoCaptureScanResult {
  scannedActivities: number;
  scannedBookings: number;
  scannedSyncEvents: number;
  suggestionsCreated: number;
  suggestionsUpdated: number;
  /** Only the suggestions this scan created or changed, most confident first. */
  suggestions: AutoCaptureSuggestion[];
}

export interface AutoCaptureScanOptions {
  /** Added to the domains of the org's connected mailboxes. */
  internalDomains?: string[];
  /** 1 to 365. Defaults to 30. */
  lookbackDays?: number;
  /** The most suggestions one scan writes, 1 to 500. Defaults to 100. */
  limit?: number;
}

const FREEMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
  'proton.me',
  'protonmail.com',
  'me.com',
  'aol.com',
  'live.com',
]);

/** Documentation domains, and the domain Archway CRM sends from by default. Subdomains count too. */
const NEVER_CAPTURED_DOMAINS = ['example.com', 'example.org', 'example.net', 'archway.local'];
const NEVER_CAPTURED_ADDRESSES = new Set(['support@google.com']);
/** Matches whole words, so `drive-noreply@` is a machine and `bouncer@` is not. */
const MACHINE_LOCAL_RE =
  /(?:^|[._+-])(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon|postmaster|notifications?|bounces?)(?:$|[._+=\d-])/;
/** `buildSignedRecordReplyTo` in crm-mail issues these on whatever domain the deployment uses. */
const SIGNED_REPLY_RE = /^reply\+/;

const EMAIL_RE = /[a-z0-9._%+'-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}/gi;
const HEADER_LABEL_RE =
  /^\s*(?:from|to|cc|bcc|reply-to|sender|attendees?|participants?|guests?|invitees?|organi[sz]er|host|with|e-?mail|e)\s*:\s*/i;
const EDGE_PUNCTUATION_RE = /^[\s<>()[\]{}.,;:|*•–—-]+|[\s<>()[\]{},;:|*•–—-]+$/g;
const SEGMENT_SPLIT_RE = /\s*[,;|()]\s*|\s+[–—-]\s+/;
const NAME_WORD_RE = /^\p{Lu}[\p{L}'’.-]*$/u;
const NAME_PARTICLES = new Set(['al', 'bin', 'da', 'de', 'del', 'der', 'di', 'la', 'le', 'van', 'von']);
const NOT_NAME_WORDS = new Set(
  ('and attendees best call cheers contact dear email from fwd hello hey hi inbound meeting outbound re regards ' +
    'reply sales sincerely support team thanks the to with').split(' '),
);
const TITLE_RE =
  /\b(?:C[EFIMOPRT]O|[SE]?VP|President|(?:Co-?)?Founder|Owner|Partner|Principal|Chair(?:man|woman|person)?|Director|Head|Manager|Lead|Buyer|Engineer|Developer|Analyst|Coordinator|Specialist|Consultant|Architect|Designer|Officer|Executive|Administrator|Assistant|Associate|Counsel|Controller)\b/i;

const MAX_TEXT = 50_000;
const MAX_NAME_WORDS = 5;
const MAX_TITLE = 80;
const MAX_SNIPPET = 240;
const SIGNATURE_LINES = 5;
const MAX_ACTIVITIES = 500;
const MAX_BOOKINGS = 500;
const MAX_CORRESPONDENTS = 1000;

const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1);
const words = (value: string): string[] => value.split(/\s+/).filter(Boolean);

function isWithinDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** True for machine senders, reserved domains, CRM reply addresses, coworkers, and anything that is not an email. */
export function isExcludedCaptureEmail(email: string, internalDomains: string[] = []): boolean {
  const address = email.trim().toLowerCase();
  const local = address.slice(0, Math.max(0, address.lastIndexOf('@')));
  const host = domainOf(address);
  if (!local || !host.includes('.')) return true;
  if (NEVER_CAPTURED_ADDRESSES.has(address) || MACHINE_LOCAL_RE.test(local) || SIGNED_REPLY_RE.test(local)) return true;
  const internal = internalDomains.map((domain) => domain.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  return [...NEVER_CAPTURED_DOMAINS, ...internal].some((domain) => isWithinDomain(host, domain));
}

export function isFreemailDomain(domain: string): boolean {
  return FREEMAIL_DOMAINS.has(domain.trim().toLowerCase());
}

/** `northstar-roasters.co` becomes `Northstar Roasters`. Subdomains and suffixes such as `.co.uk` are dropped. */
export function inferCompanyNameFromDomain(domain: string): string {
  const labels = domain.trim().toLowerCase().split('.').filter(Boolean);
  const hasTwoPartSuffix = labels.length > 2 && /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/.test(labels.slice(-2).join('.'));
  const label = labels.at(hasTwoPartSuffix ? -3 : -2) ?? labels[0] ?? '';
  return label
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ');
}

function isJobTitle(value: string): boolean {
  return value.length <= MAX_TITLE && /^\p{Lu}/u.test(value) && TITLE_RE.test(value);
}

function isPersonName(parts: string[]): boolean {
  return (
    parts.length > 0 &&
    parts.length <= MAX_NAME_WORDS &&
    NAME_WORD_RE.test(parts[0]!) &&
    NAME_WORD_RE.test(parts.at(-1)!) &&
    parts.every((part) => NAME_WORD_RE.test(part) || NAME_PARTICLES.has(part)) &&
    !parts.some((part) => NOT_NAME_WORDS.has(part.toLowerCase())) &&
    !isJobTitle(parts.join(' '))
  );
}

/** Whether the mailbox name looks like it belongs to this person: `maya@`, `mchen@`, `mc@`. */
function nameFitsEmail(parts: string[], email: string): boolean {
  const letters = (value: string) => value.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '');
  const local = letters(email.slice(0, email.indexOf('@')));
  const names = parts.map(letters).filter(Boolean);
  return (
    names.some((name) => name.length >= 3 && local.includes(name)) ||
    local === names.join('') ||
    local === names.map((name) => name[0]).join('')
  );
}

/** Prose such as "Met with Maya Chen" only yields a name that fits the email. The shortest fit wins. */
function trailingName(segment: string, email: string): string | undefined {
  const parts = words(segment);
  for (let count = 2; count <= Math.min(MAX_NAME_WORDS, parts.length); count += 1) {
    const candidate = parts.slice(-count);
    if (isPersonName(candidate) && nameFitsEmail(candidate, email)) return candidate.join(' ');
  }
  return undefined;
}

/**
 * Reads the name and job title from the text beside an email. `isDisplayName` marks text from
 * `Name <email>`, which is trusted even when the name does not resemble the address.
 */
function parseDescription(raw: string, email: string, isDisplayName: boolean): Omit<CapturedParticipant, 'email'> {
  const description = raw.replace(/mailto:$/i, '').replace(HEADER_LABEL_RE, '').replace(EDGE_PUNCTUATION_RE, '');
  const lastFirst = isDisplayName ? /"([^",]+),\s*([^",]+)"$/.exec(description) : null;
  if (lastFirst && isPersonName(words(`${lastFirst[2]} ${lastFirst[1]}`))) {
    return { fullName: words(`${lastFirst[2]} ${lastFirst[1]}`).join(' ') };
  }
  const segments = description.replaceAll('"', '').split(SEGMENT_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  // The closest name wins, because a list may name people whose emails are missing.
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const parts = words(segments[i]!);
    const fullName = isDisplayName && isPersonName(parts) ? parts.join(' ') : trailingName(segments[i]!, email);
    if (fullName) return { fullName, jobTitle: segments.slice(i + 1).find(isJobTitle) };
  }
  return {};
}

/** Looks for a signature block above an email that sits on its own line. */
function parseSignature(lines: string[], emailLine: number, email: string): Omit<CapturedParticipant, 'email'> {
  for (let i = emailLine - 1; i >= Math.max(0, emailLine - SIGNATURE_LINES); i -= 1) {
    const found = parseDescription(lines[i]!, email, false);
    if (!found.fullName) continue;
    const nextLine = i + 1 < emailLine ? lines[i + 1]!.trim() : '';
    return { ...found, jobTitle: found.jobTitle ?? (isJobTitle(nextLine) ? nextLine : undefined) };
  }
  return {};
}

function moreCompleteName(a: string | undefined, b: string | undefined): string | undefined {
  return b && words(b).length > words(a ?? '').length ? b : a;
}

/**
 * Finds every email in the text with the name and job title written beside it: `Name <email>`, header and
 * attendee lists, `Name, Title (email)`, `email (Name)`, and signature blocks. One entry per email.
 */
export function extractParticipantsFromText(text: string): CapturedParticipant[] {
  const found = new Map<string, CapturedParticipant>();
  const lines = text.slice(0, MAX_TEXT).split(/\r?\n/);
  lines.forEach((line, lineIndex) => {
    let previousEnd = 0;
    for (const match of line.matchAll(EMAIL_RE)) {
      const email = match[0].toLowerCase().replace(/^['.]+/, '');
      const before = line.slice(previousEnd, match.index);
      const end = match.index + match[0].length;
      previousEnd = end;
      if (email.startsWith('@')) continue;

      let details = parseDescription(before, email, /<\s*(?:mailto:)?$/i.test(before));
      const comment = /^\s*\(([^)]{2,120})\)/.exec(line.slice(end, end + 130));
      if (!details.fullName && comment) details = parseDescription(comment[1]!, email, true);
      const standsAlone = !before.replace(HEADER_LABEL_RE, '').replace(EDGE_PUNCTUATION_RE, '');
      if (!details.fullName && standsAlone) details = parseSignature(lines, lineIndex, email);

      const known = found.get(email);
      const fullName = moreCompleteName(known?.fullName, details.fullName);
      const jobTitle = known?.jobTitle ?? details.jobTitle;
      found.set(email, { email, ...(fullName && { fullName }), ...(jobTitle && { jobTitle }) });
    }
  });
  return [...found.values()];
}

/** Everything the scan learned about one email address. */
interface Contact extends CapturedParticipant {
  companyName: string | null;
  source: { kind: SourceKind; ref: string; snippet: string | null; metadata: Record<string, unknown> };
  interactions: number;
  /** Whether mail went both ways. */
  isTwoWay: boolean;
}

type Sighting = Omit<Contact, 'interactions' | 'isTwoWay'> & Partial<Pick<Contact, 'interactions' | 'isTwoWay'>>;

/** The first sighting of an email provides the source, so callers add the strongest sources first. */
function addSighting(contacts: Map<string, Contact>, sighting: Sighting): void {
  const known = contacts.get(sighting.email);
  const interactions = sighting.interactions ?? 1;
  if (!known) {
    contacts.set(sighting.email, { ...sighting, interactions, isTwoWay: sighting.isTwoWay ?? false });
    return;
  }
  known.fullName = moreCompleteName(known.fullName, sighting.fullName);
  known.jobTitle ??= sighting.jobTitle;
  known.companyName ??= sighting.companyName;
  known.interactions += interactions;
  known.isTwoWay ||= sighting.isTwoWay ?? false;
}

const SOURCE_CONFIDENCE: Record<SourceKind, number> = { booking: 0.86, transcript: 0.74, calendar: 0.74, email: 0.7 };

/** 0.70 for a bare address seen once, up to 0.96. */
function scoreConfidence(contact: Contact, companyIsKnown: boolean): number {
  const score =
    SOURCE_CONFIDENCE[contact.source.kind] +
    (words(contact.fullName ?? '').length >= 2 ? 0.08 : 0) +
    (contact.jobTitle ? 0.04 : 0) +
    (isFreemailDomain(domainOf(contact.email)) ? 0 : 0.04) +
    (companyIsKnown ? 0.04 : 0) +
    (contact.interactions >= 3 ? 0.04 : 0) +
    (contact.isTwoWay ? 0.04 : 0);
  return Math.round(Math.min(0.96, score) * 1000) / 1000;
}

interface KnownPerson {
  id: string;
  primary_email_norm: string;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  company_id: string | null;
  archived: boolean;
}

interface KnownCompany {
  id: string;
  name: string;
  domain_norm: string;
}

/** Null when the CRM already has everything the scan could add. */
function draftSuggestion(
  contact: Contact,
  person: KnownPerson | undefined,
  company: KnownCompany | undefined,
): SuggestionDraft | null {
  // Someone archived this person, or merged them into another record. Suggesting them again would undo that.
  if (person?.archived) return null;

  const host = domainOf(contact.email);
  const companyDomain = isFreemailDomain(host) ? null : host;
  const companyName = company?.name ?? contact.companyName ?? (companyDomain && inferCompanyNameFromDomain(companyDomain));
  const needsCompany = !person?.company_id && Boolean(companyName);
  const [firstName = null, ...otherNames] = words(contact.fullName ?? '');
  const lastName = otherNames.join(' ') || null;
  const jobTitle = contact.jobTitle ?? null;

  if (person) {
    const fillsGap =
      (firstName && !person.first_name?.trim()) ||
      (lastName && !person.last_name?.trim()) ||
      (jobTitle && !person.title?.trim()) ||
      needsCompany;
    if (!fillsGap) return null;
  }

  return {
    // The same key as `buildCaptureDedupeKey` in crm-db. A test compares the two.
    dedupe_key: `email:${contact.email}`,
    entity_kind: needsCompany && !company ? 'person_and_company' : 'person',
    action_kind: person ? 'enrich' : 'create',
    source_kind: contact.source.kind,
    source_ref: contact.source.ref,
    source_snippet: contact.source.snippet,
    email_norm: contact.email,
    full_name: contact.fullName ?? null,
    first_name: firstName,
    last_name: lastName,
    job_title: jobTitle,
    company_name: needsCompany ? companyName : null,
    company_domain: needsCompany ? companyDomain : null,
    matched_person_id: person?.id ?? null,
    matched_company_id: person?.company_id ?? company?.id ?? null,
    confidence: scoreConfidence(contact, Boolean(person?.company_id ?? company)),
    metadata_json: { ...contact.source.metadata, interactions: contact.interactions },
  };
}

type StoredSuggestion = Omit<
  SuggestionDraft,
  'source_kind' | 'source_ref' | 'source_snippet' | 'email_norm' | 'metadata_json'
> & { status: 'pending' | 'accepted' | 'dismissed' };

/** Skips rewriting a pending suggestion on every scan when nothing about the contact changed. */
function isWorthWriting(draft: SuggestionDraft, stored: StoredSuggestion | undefined): boolean {
  if (!stored) return true;
  if (stored.status !== 'pending') return false;
  return (
    draft.confidence > stored.confidence ||
    (['entity_kind', 'action_kind', 'matched_person_id', 'matched_company_id'] as const).some(
      (field) => draft[field] !== stored[field],
    ) ||
    (['full_name', 'job_title', 'company_name', 'company_domain'] as const).some(
      (field) => draft[field] !== null && draft[field] !== stored[field],
    )
  );
}

interface ActivityRow {
  id: string;
  kind: 'email' | 'call' | 'meeting';
  summary: string;
  body_text: string | null;
  object_slug: string;
  record_id: string;
}

interface BookingRow {
  id: string;
  guest_email_norm: string;
  guest_name: string;
  company_name: string | null;
}

interface CorrespondentRow {
  email: string;
  events: number;
  /** Events without a timeline activity. The others are counted from their activity. */
  unlogged_events: number;
  is_two_way: boolean;
  latest_message_id: string;
}

// Call transcripts are stored as `call` activities.
const ACTIVITY_SOURCE: Record<ActivityRow['kind'], SourceKind> = {
  email: 'email',
  call: 'transcript',
  meeting: 'calendar',
};

function snippetAround(text: string, email: string): string | null {
  const line = text.split(/\r?\n/).find((candidate) => candidate.toLowerCase().includes(email));
  return line?.trim().slice(0, MAX_SNIPPET) || null;
}

async function readSources(client: PoolClient, lookbackDays: number) {
  const mailboxes = await client.query<{ email_address: string }>(`SELECT email_address FROM public.crm_mailboxes`);
  const bookings = await client.query<BookingRow>(
    `SELECT id, guest_email_norm, guest_name, company_name
     FROM public.crm_bookings
     WHERE status <> 'cancelled' AND created_at >= now() - make_interval(days => $1::int)
     ORDER BY created_at DESC, id DESC
     LIMIT ${MAX_BOOKINGS}`,
    [lookbackDays],
  );
  // The body of a metadata-only or subject-only activity stays unread, and private activities are skipped.
  const activities = await client.query<ActivityRow>(
    `SELECT id, kind, summary, object_slug, record_id,
            CASE WHEN visibility_level IN ('workspace', 'full_content') THEN body_text END AS body_text
     FROM public.crm_activities
     WHERE kind IN ('email', 'call', 'meeting') AND visibility_level <> 'private'
       AND occurred_at >= now() - make_interval(days => $1::int)
     ORDER BY occurred_at DESC, id DESC
     LIMIT ${MAX_ACTIVITIES}`,
    [lookbackDays],
  );
  // Mail with someone outside the CRM leaves no activity, so this table is the only trace of a new contact.
  const correspondents = await client.query<CorrespondentRow>(
    `SELECT lower(counterparty_email_norm) AS email,
            count(*)::int AS events,
            (count(*) FILTER (WHERE activity_id IS NULL))::int AS unlogged_events,
            bool_or(direction = 'inbound') AND bool_or(direction = 'outbound') AS is_two_way,
            (array_agg(external_message_id ORDER BY occurred_at DESC))[1] AS latest_message_id
     FROM public.crm_mailbox_sync_events
     WHERE occurred_at >= now() - make_interval(days => $1::int)
     GROUP BY lower(counterparty_email_norm)
     ORDER BY max(occurred_at) DESC
     LIMIT ${MAX_CORRESPONDENTS}`,
    [lookbackDays],
  );
  return {
    mailboxes: mailboxes.rows,
    bookings: bookings.rows,
    activities: activities.rows,
    correspondents: correspondents.rows,
  };
}

type Sources = Awaited<ReturnType<typeof readSources>>;

function collectContacts(sources: Sources, internalDomains: string[]): Map<string, Contact> {
  const ownAddresses = new Set(sources.mailboxes.map((mailbox) => mailbox.email_address.trim().toLowerCase()));
  // A rep on Gmail must not make every Gmail user a coworker.
  const ownDomains = [...ownAddresses].map(domainOf).filter((domain) => !isFreemailDomain(domain));
  const excluded = [...new Set([...internalDomains, ...ownDomains])];

  const contacts = new Map<string, Contact>();
  const add = (sighting: Sighting) => {
    const isInternal = ownAddresses.has(sighting.email) || isExcludedCaptureEmail(sighting.email, excluded);
    if (!isInternal) addSighting(contacts, sighting);
  };

  for (const booking of sources.bookings) {
    const guest = booking.guest_name.trim();
    const company = booking.company_name?.trim() || null;
    add({
      email: booking.guest_email_norm.trim().toLowerCase(),
      fullName: guest || undefined,
      companyName: company,
      source: {
        kind: 'booking',
        ref: booking.id,
        snippet: `Meeting booked by ${guest}${company ? ` (${company})` : ''}`.slice(0, MAX_SNIPPET),
        metadata: {},
      },
    });
  }
  for (const activity of sources.activities) {
    const text = `${activity.summary}\n${activity.body_text ?? ''}`;
    for (const participant of extractParticipantsFromText(text)) {
      add({
        ...participant,
        companyName: null,
        source: {
          kind: ACTIVITY_SOURCE[activity.kind],
          ref: activity.id,
          snippet: snippetAround(text, participant.email),
          metadata: { object_slug: activity.object_slug, record_id: activity.record_id },
        },
      });
    }
  }
  for (const correspondent of sources.correspondents) {
    add({
      email: correspondent.email,
      companyName: null,
      source: { kind: 'email', ref: correspondent.latest_message_id, snippet: null, metadata: {} },
      interactions: correspondent.unlogged_events,
      isTwoWay: correspondent.is_two_way,
    });
  }
  return contacts;
}

async function draftSuggestions(client: PoolClient, contacts: Contact[]): Promise<SuggestionDraft[]> {
  const emails = contacts.map((contact) => contact.email);
  // Active records sort last, so they replace an archived one with the same email in the map.
  const people = await client.query<KnownPerson>(
    `SELECT id, primary_email_norm, first_name, last_name, title, company_id, archived_at IS NOT NULL AS archived
     FROM public.crm_people
     WHERE primary_email_norm = ANY($1::text[])
     ORDER BY archived_at IS NULL`,
    [emails],
  );
  const companies = await client.query<KnownCompany>(
    `SELECT id, name, domain_norm FROM public.crm_companies
     WHERE domain_norm = ANY($1::text[]) AND archived_at IS NULL`,
    [[...new Set(emails.map(domainOf).filter((domain) => !isFreemailDomain(domain)))]],
  );
  const stored = await client.query<StoredSuggestion>(
    `SELECT dedupe_key, status, entity_kind, action_kind, full_name, first_name, last_name, job_title, company_name,
            company_domain, matched_person_id, matched_company_id, confidence::float8 AS confidence
     FROM public.crm_capture_suggestions
     WHERE dedupe_key = ANY($1::text[])`,
    [emails.map((email) => `email:${email}`)],
  );
  const personByEmail = new Map(people.rows.map((person) => [person.primary_email_norm, person]));
  const companyByDomain = new Map(companies.rows.map((company) => [company.domain_norm, company]));
  const storedByKey = new Map(stored.rows.map((suggestion) => [suggestion.dedupe_key, suggestion]));

  return contacts
    .map((contact) =>
      draftSuggestion(contact, personByEmail.get(contact.email), companyByDomain.get(domainOf(contact.email))),
    )
    .filter((draft): draft is SuggestionDraft => draft !== null)
    .filter((draft) => isWorthWriting(draft, storedByKey.get(draft.dedupe_key)));
}

/** The conflict clause must match `CrmV22Repository.upsertCaptureSuggestion`, which writes the same rows. */
async function writeSuggestions(
  client: PoolClient,
  orgId: string,
  drafts: SuggestionDraft[],
): Promise<Array<AutoCaptureSuggestion & { inserted: boolean }>> {
  const res = await client.query<AutoCaptureSuggestion & { inserted: boolean }>(
    `INSERT INTO public.crm_capture_suggestions AS s
      (org_id, dedupe_key, entity_kind, action_kind, source_kind, source_ref, source_snippet, email_norm, full_name,
       first_name, last_name, job_title, company_name, company_domain, matched_person_id, matched_company_id,
       confidence, metadata_json)
     SELECT $1::text, d.dedupe_key, d.entity_kind, d.action_kind, d.source_kind, d.source_ref, d.source_snippet,
            d.email_norm, d.full_name, d.first_name, d.last_name, d.job_title, d.company_name, d.company_domain,
            d.matched_person_id, d.matched_company_id, d.confidence, d.metadata_json
     FROM jsonb_to_recordset($2::jsonb) AS d(
       dedupe_key text, entity_kind text, action_kind text, source_kind text, source_ref text, source_snippet text,
       email_norm text, full_name text, first_name text, last_name text, job_title text, company_name text,
       company_domain text, matched_person_id uuid, matched_company_id uuid, confidence numeric, metadata_json jsonb
     )
     ON CONFLICT (org_id, dedupe_key) DO UPDATE SET
       entity_kind = EXCLUDED.entity_kind,
       action_kind = EXCLUDED.action_kind,
       source_kind = EXCLUDED.source_kind,
       source_ref = EXCLUDED.source_ref,
       source_snippet = EXCLUDED.source_snippet,
       full_name = COALESCE(EXCLUDED.full_name, s.full_name),
       first_name = COALESCE(EXCLUDED.first_name, s.first_name),
       last_name = COALESCE(EXCLUDED.last_name, s.last_name),
       job_title = COALESCE(EXCLUDED.job_title, s.job_title),
       company_name = COALESCE(EXCLUDED.company_name, s.company_name),
       company_domain = COALESCE(EXCLUDED.company_domain, s.company_domain),
       matched_person_id = EXCLUDED.matched_person_id,
       matched_company_id = EXCLUDED.matched_company_id,
       confidence = GREATEST(EXCLUDED.confidence, s.confidence),
       metadata_json = s.metadata_json || EXCLUDED.metadata_json,
       updated_at = now()
     WHERE s.status = 'pending'
     RETURNING id, dedupe_key, entity_kind, action_kind, source_kind, source_ref, source_snippet, email_norm, full_name,
       first_name, last_name, job_title, company_name, company_domain, matched_person_id, matched_company_id,
       confidence::float8 AS confidence, metadata_json, status, created_at, updated_at, (xmax = 0) AS inserted`,
    [orgId, JSON.stringify(drafts)],
  );
  return res.rows;
}

function clamp(value: number | undefined, fallback: number, max: number): number {
  const requested = Math.trunc(value ?? fallback);
  return Number.isNaN(requested) ? fallback : Math.min(max, Math.max(1, requested));
}

/**
 * Suggests people and companies found in recent mail, calls, meetings, and bookings that the CRM is missing
 * or has incomplete. It only writes pending suggestions. A person decides whether to accept them, and a
 * dismissed one is never raised again.
 */
export async function scanOrgAutoCaptureSuggestions(
  pool: Pool,
  orgId: string,
  opts: AutoCaptureScanOptions = {},
): Promise<AutoCaptureScanResult> {
  const lookbackDays = clamp(opts.lookbackDays, 30, 365);
  const limit = clamp(opts.limit, 100, 500);

  const { sources, drafts } = await withOrgRead(pool, orgId, async (client) => {
    const read = await readSources(client, lookbackDays);
    const contacts = [...collectContacts(read, opts.internalDomains ?? []).values()];
    return { sources: read, drafts: contacts.length > 0 ? await draftSuggestions(client, contacts) : [] };
  });
  const chosen = drafts.sort((a, b) => b.confidence - a.confidence).slice(0, limit);
  const written =
    chosen.length > 0 ? await withOrgTx(pool, orgId, (client) => writeSuggestions(client, orgId, chosen)) : [];
  const created = written.filter((row) => row.inserted).length;

  return {
    scannedActivities: sources.activities.length,
    scannedBookings: sources.bookings.length,
    scannedSyncEvents: sources.correspondents.reduce((total, row) => total + row.events, 0),
    suggestionsCreated: created,
    suggestionsUpdated: written.length - created,
    suggestions: written
      .map(({ inserted: _inserted, ...suggestion }) => suggestion)
      .sort((a, b) => b.confidence - a.confidence),
  };
}
