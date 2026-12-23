import { createHmac, timingSafeEqual } from 'node:crypto';
import type { QueueAgentProposalRequest } from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';
import { cleanGeneratedCopy } from './deal-desk-autopilot.js';

export const TRANSCRIPT_PROVIDERS = ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'] as const;
export type TranscriptProvider = (typeof TRANSCRIPT_PROVIDERS)[number];

export interface TranscriptParticipant {
  name: string | null;
  email: string | null;
}

export interface NormalizedCallTranscript {
  provider: TranscriptProvider;
  externalCallId: string;
  title: string;
  /** Null when the payload has no meeting time. Never the time of receipt. */
  occurredAt: string | null;
  durationMinutes: number | null;
  participants: TranscriptParticipant[];
  /** One `Speaker: text` line per turn. */
  transcriptText: string;
}

function isTranscriptProvider(value: string): value is TranscriptProvider {
  return (TRANSCRIPT_PROVIDERS as readonly string[]).includes(value);
}

/**
 * HMAC-SHA256 over the raw request body, as hex with an optional `sha256=` or `v1=` prefix.
 * Fireflies signs this way. Zoom (`v0=` over `v0:{timestamp}:{body}`) and Recall.ai (Svix, base64)
 * also sign request headers that this function does not receive, so their native signatures are rejected.
 */
export function verifyTranscriptWebhookSignature(input: {
  provider: TranscriptProvider;
  rawBody: string | Uint8Array;
  signatureHeader: string | null | undefined;
  secret: string | null | undefined;
}): boolean {
  if (!isTranscriptProvider(input.provider) || !input.secret || !input.signatureHeader) return false;
  const hex = input.signatureHeader.trim().match(/^(?:sha256=|v1=)?([0-9a-f]{64})$/i)?.[1];
  if (!hex) return false;
  const expected = createHmac('sha256', input.secret).update(input.rawBody).digest();
  return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
}

// ---------------------------------------------------------------------------
// Provider payloads -> NormalizedCallTranscript
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface Utterance {
  speaker: string | null;
  text: string;
}

interface CallFields {
  id: string | null;
  title: string | null;
  occurredAt: string | null;
  durationMinutes: number | null;
  participants: TranscriptParticipant[];
  utterances: Utterance[];
}

const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Ids may be numeric (Zoom meeting ids); names and text may not. */
function firstId(...values: unknown[]): string | null {
  return firstString(...values.map((v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : v)));
}

/** Accepts ISO 8601 strings and epoch milliseconds. */
function toIso(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

function toMinutes(minutes: unknown): number | null {
  return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
    ? Math.max(1, Math.round(minutes))
    : null;
}

function minutesBetween(start: string | null, end: string | null): number | null {
  return start && end ? toMinutes((Date.parse(end) - Date.parse(start)) / 60_000) : null;
}

const NAME_PARTICLE = /^(?:de|da|del|della|di|der|den|la|le|van|von|bin|al)$/;
const SECTION_LABEL =
  /^(?:next steps?|action(?: items?)?|to-?do|follow[\s-]?ups?|metrics?|budget|pain(?: points?)?|champion|economic buyer|decision (?:criteria|process)|competit(?:ion|ors?)|timeline|notes?|summary)$/i;

/** Splits a leading `Speaker: ` label from a line. A label that does not look like a name stays in the text. */
function splitSpeaker(line: string): Utterance {
  const match = line.match(/^([^:\n]{1,60}):\s+(?=\S)/);
  const label = match?.[1]?.trim();
  if (!match || !label || SECTION_LABEL.test(label)) return { speaker: null, text: line };
  const words = label.split(/\s+/);
  const looksLikeName =
    words.length <= 5 &&
    (/^\S+@\S+$/.test(label) ||
      (!NAME_PARTICLE.test(words[0]!) && words.every((w) => /^[\p{Lu}\p{Lo}\d(]/u.test(w) || NAME_PARTICLE.test(w))));
  return looksLikeName ? { speaker: label, text: line.slice(match[0].length) } : { speaker: null, text: line };
}

function parseVtt(raw: string): Utterance[] {
  const utterances: Utterance[] = [];
  for (const block of raw.split(/\r?\n[ \t]*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const timing = lines.findIndex((line) => line.includes('-->'));
    if (timing === -1) continue;
    const text = lines
      .slice(timing + 1)
      .join(' ')
      .replace(/<v(?:\.[^\s>]+)?\s+([^>]+)>/g, '$1: ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (text) utterances.push(splitSpeaker(text));
  }
  return utterances;
}

function parseTranscriptString(raw: string): Utterance[] {
  if (/^\uFEFF?WEBVTT/.test(raw) || raw.includes('-->')) return parseVtt(raw);
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(splitSpeaker);
}

const speakerOf = (item: Json): string | null =>
  firstString(item.speaker_name, item.speakerName, item.speaker, obj(item.speaker).name, obj(item.participant).name);

function parseUtteranceList(items: Json[], resolveSpeaker: (item: Json) => string | null = speakerOf): Utterance[] {
  return items.map((item) => ({
    speaker: resolveSpeaker(item),
    text: firstString(item.text, item.raw_text) ?? '',
  }));
}

/** Uses the first candidate that has text, since callers attach a downloaded transcript in different places. */
function firstTranscript(...candidates: unknown[]): Utterance[] {
  for (const candidate of candidates) {
    const utterances =
      typeof candidate === 'string' ? parseTranscriptString(candidate) : parseUtteranceList(objects(candidate));
    if (utterances.some((u) => u.text.trim())) return utterances;
  }
  return [];
}

/** Joins caption fragments by the same speaker until a sentence ends, so quotes are whole sentences. */
function renderTranscript(utterances: Utterance[]): string {
  const turns: Utterance[] = [];
  for (const utterance of utterances) {
    const text = utterance.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const speaker = utterance.speaker?.replace(/[:\s]+/g, ' ').trim() || null;
    const last = turns.at(-1);
    if (last && last.speaker === speaker && !/[.!?]["'”’)]?$/.test(last.text)) last.text += ` ${text}`;
    else turns.push({ speaker, text });
  }
  return turns.map((t) => (t.speaker ? `${t.speaker}: ${t.text}` : t.text)).join('\n');
}

const PLACEHOLDER_SPEAKER = /^(?:me|them|you|unknown|microphone|(?:speaker|participant|guest)(?:\s+\w{1,3})?)$/i;

function collectParticipants(listed: TranscriptParticipant[], utterances: Utterance[]): TranscriptParticipant[] {
  const speakers = utterances
    .filter((u) => u.speaker && !PLACEHOLDER_SPEAKER.test(u.speaker))
    .map((u) => ({ name: u.speaker, email: null }));
  const participants: TranscriptParticipant[] = [];
  for (const { name, email } of [...listed, ...speakers]) {
    if (!name && !email) continue;
    const known = participants.find(
      (p) =>
        (email !== null && p.email === email.toLowerCase()) ||
        (name !== null && p.name?.toLowerCase() === name.toLowerCase() && (!email || !p.email)),
    );
    if (known) {
      known.name ??= name;
      known.email ??= email?.toLowerCase() ?? null;
    } else {
      participants.push({ name, email: email?.toLowerCase() ?? null });
    }
  }
  return participants;
}

const person = (value: Json): TranscriptParticipant => ({
  name: firstString(value.name, value.displayName, value.display_name),
  email: firstString(value.email),
});

function readGranola(payload: Json): CallFields {
  const note = { ...obj(obj(payload.data).note), ...obj(payload.note) };
  const root = Object.keys(note).length > 0 ? note : payload;
  const owner = person(obj(root.owner));
  const event = obj(root.calendar_event);
  const transcript = payload.transcript ?? root.transcript;
  const items = objects(transcript);
  const start = toIso(items[0]?.start_time);

  return {
    id: firstId(root.id, payload.note_id, payload.id),
    title: firstString(root.title, payload.title, event.event_title),
    occurredAt: toIso(start, event.scheduled_start_time, root.created_at),
    durationMinutes:
      minutesBetween(start, toIso(items.at(-1)?.end_time)) ??
      minutesBetween(toIso(event.scheduled_start_time), toIso(event.scheduled_end_time)),
    participants: [owner, ...objects(root.attendees).map(person)],
    utterances:
      typeof transcript === 'string'
        ? parseTranscriptString(transcript)
        : parseUtteranceList(items, (item) => {
            // `source: microphone` is not the owner: phone recordings report it for everyone.
            const speaker = obj(item.speaker);
            const named = firstString(item.speaker, speaker.name, speaker.diarization_label);
            if (named) return named;
            if (speaker.attribution === 'me') return owner.name ?? 'Me';
            return speaker.attribution === 'them' || speaker.source === 'speaker' ? 'Them' : null;
          }),
  };
}

function readFireflies(payload: Json): CallFields {
  const nested = { ...obj(obj(payload.data).transcript), ...obj(payload.transcript) };
  const root = Object.keys(nested).length > 0 ? nested : payload;
  const emails = Array.isArray(root.participants) ? root.participants : [];
  return {
    id: firstId(payload.meetingId, payload.meeting_id, root.meetingId, root.id),
    title: firstString(root.title, payload.title),
    occurredAt: toIso(root.date, root.dateString),
    durationMinutes: toMinutes(root.duration),
    participants: [
      ...objects(root.meeting_attendees).map(person),
      ...emails.map((email) => ({ name: null, email: firstString(email) })),
    ],
    utterances: firstTranscript(root.sentences, payload.sentences, payload.transcript),
  };
}

function readZoom(payload: Json): CallFields {
  const meeting = { ...obj(payload.object), ...obj(obj(payload.payload).object) };
  const file = objects(meeting.recording_files).find(
    (f) => f.file_type === 'TRANSCRIPT' || f.recording_type === 'audio_transcript',
  );
  return {
    // A recurring meeting reuses `id`; `uuid` identifies the single occurrence.
    id: firstId(meeting.uuid, meeting.id),
    title: firstString(meeting.topic),
    occurredAt: toIso(meeting.start_time, file?.recording_start),
    durationMinutes:
      toMinutes(meeting.duration) ?? minutesBetween(toIso(file?.recording_start), toIso(file?.recording_end)),
    participants: [{ name: null, email: firstString(meeting.host_email) }, ...objects(meeting.participants).map(person)],
    utterances: firstTranscript(
      payload.transcript,
      payload.transcript_text,
      payload.transcript_vtt,
      meeting.transcript,
      meeting.transcript_text,
      meeting.transcript_vtt,
      file?.transcript,
      file?.transcript_text,
      file?.content,
    ),
  };
}

function readGoogleMeet(payload: Json): CallFields {
  const record = typeof payload.conferenceRecord === 'string' ? {} : obj(payload.conferenceRecord);
  const people = objects(payload.participants).map((p) => ({
    resource: firstString(p.name),
    ...person({ ...obj(p.phoneUser), ...obj(p.anonymousUser), ...obj(p.signedinUser), email: p.email }),
  }));
  const names = new Map(people.map((p) => [p.resource, p.name]));
  const transcript = payload.transcript;
  const entries = objects(payload.entries ?? obj(transcript).entries ?? payload.transcriptEntries);
  const start = toIso(record.startTime, entries[0]?.startTime);

  return {
    id: firstId(payload.conferenceRecord, record.name),
    title: firstString(payload.title, record.title),
    occurredAt: start,
    durationMinutes: minutesBetween(start, toIso(record.endTime, entries.at(-1)?.endTime)),
    participants: people.map(({ name, email }) => ({ name, email })),
    utterances:
      entries.length > 0
        ? parseUtteranceList(entries, (entry) => {
            const speaker = firstString(entry.participant);
            // An unresolved resource name is an id, not something to show as a speaker.
            if (speaker) return names.get(speaker) ?? (speaker.includes('/') ? null : speaker);
            return person(obj(entry.participant)).name ?? speakerOf(entry);
          })
        : firstTranscript(transcript),
  };
}

function relativeSeconds(...values: unknown[]): number | null {
  for (const value of values) {
    const seconds = typeof value === 'number' ? value : obj(value).relative;
    if (typeof seconds === 'number' && Number.isFinite(seconds)) return seconds;
  }
  return null;
}

function readRecall(payload: Json): CallFields {
  const data = obj(payload.data);
  const bot = { ...obj(data.bot), ...obj(payload.bot) };
  const metadata = obj(bot.metadata);
  const recording = { ...obj(data.recording), ...obj(payload.recording) };

  // Downloads are a list of segments; real-time events and older payloads are a single one.
  const segments =
    [payload.transcript, data.transcript, data.data]
      .map((candidate) => (Array.isArray(candidate) ? objects(candidate) : [obj(candidate)]))
      .find((candidate) => candidate.some((segment) => objects(segment.words).length > 0)) ?? [];

  const utterances: Utterance[] = [];
  let lastSecond = 0;
  for (const segment of segments) {
    let current: Utterance | null = null;
    for (const word of objects(segment.words)) {
      const speaker = speakerOf(word) ?? speakerOf(segment);
      const text = firstString(word.text, word.word) ?? '';
      if (current && current.speaker === speaker) current.text += ` ${text}`;
      else utterances.push((current = { speaker, text }));
      lastSecond = Math.max(lastSecond, relativeSeconds(word.end_timestamp, word.end_time, word.end) ?? 0);
    }
  }

  const start = toIso(
    recording.started_at,
    payload.started_at,
    bot.join_at,
    obj(objects(segments[0]?.words)[0]?.start_timestamp).absolute,
  );
  return {
    id: firstId(payload.bot_id, bot.id, data.bot_id),
    title: firstString(payload.title, payload.meeting_title, metadata.title),
    occurredAt: start,
    durationMinutes: minutesBetween(start, toIso(recording.completed_at)) ?? toMinutes(lastSecond / 60),
    participants: [
      ...objects(payload.participants).map(person),
      ...segments.map((segment) => person(obj(segment.participant))),
    ],
    utterances: utterances.length > 0 ? utterances : firstTranscript(payload.transcript),
  };
}

const READERS: Record<TranscriptProvider, { label: string; read: (payload: Json) => CallFields }> = {
  granola: { label: 'Granola', read: readGranola },
  fireflies: { label: 'Fireflies', read: readFireflies },
  zoom: { label: 'Zoom', read: readZoom },
  google_meet: { label: 'Google Meet', read: readGoogleMeet },
  recall_ai: { label: 'Recall.ai', read: readRecall },
};

/**
 * Most providers' webhooks carry only an id or download URL, so the caller fetches the transcript
 * with its own credentials and merges it into the payload first. This function never fetches, and
 * throws `TRANSCRIPT_TEXT_MISSING` rather than return an empty transcript.
 */
export function normalizeCallTranscriptWebhook(
  provider: TranscriptProvider,
  payload: unknown,
): NormalizedCallTranscript {
  if (!isTranscriptProvider(provider)) {
    throw new CrmDomainError(422, 'UNKNOWN_TRANSCRIPT_PROVIDER', `Unknown transcript provider '${String(provider)}'`);
  }
  const { label, read } = READERS[provider];
  const fields = read(obj(payload));
  if (!fields.id) {
    throw new CrmDomainError(422, 'TRANSCRIPT_ID_MISSING', `${label} payload has no call identifier`);
  }
  const transcriptText = renderTranscript(fields.utterances);
  if (!transcriptText) {
    throw new CrmDomainError(
      422,
      'TRANSCRIPT_TEXT_MISSING',
      `${label} payload for '${fields.id}' has no transcript text; fetch the transcript and merge it into the payload first`,
    );
  }
  return {
    provider,
    externalCallId: fields.id,
    title: fields.title ?? `${label} call ${fields.id}`,
    occurredAt: fields.occurredAt,
    durationMinutes: fields.durationMinutes,
    participants: collectParticipants(fields.participants, fields.utterances),
    transcriptText,
  };
}

// ---------------------------------------------------------------------------
// MEDDPICC extraction
// ---------------------------------------------------------------------------

export interface MeddpiccItem {
  /** A person or company for `economic_buyer`, `champion` and `competition`; otherwise the quote. */
  value: string;
  /** Exact substring of the transcript. */
  quote: string;
  speaker: string | null;
}

export const MEDDPICC_FIELDS = [
  'metrics',
  'economic_buyer',
  'decision_criteria',
  'decision_process',
  'identify_pain',
  'champion',
  'competition',
] as const;
export type MeddpiccField = (typeof MEDDPICC_FIELDS)[number];

export type TranscriptRiskFlag =
  | 'pricing_objection'
  | 'budget_risk'
  | 'timeline_slip'
  | 'legal_or_security_review'
  | 'leaning_to_competitor'
  | 'no_champion'
  | 'stakeholder_change';

export interface MeddpiccSignals extends Record<MeddpiccField, MeddpiccItem[]> {
  next_steps: MeddpiccItem[];
  risk_flags: Array<{ flag: TranscriptRiskFlag; quote: string; speaker: string | null }>;
  /** Grows with the number of MEDDPICC fields that have evidence; 0 when none do. */
  confidence_bps: number;
  citations: Array<{ field: MeddpiccField | 'next_steps' | 'risk_flags'; quote: string; speaker: string | null }>;
}

const MAX_ITEMS_PER_FIELD = 5;
const MAX_QUOTE_LENGTH = 320;

/** The `.` in "vs. Salesforce" or "Dr. Lee" does not end a sentence. */
const SENTENCE_RE = /\S.*?(?:(?<!\b(?:vs|Mr|Mrs|Ms|Dr|Inc|Ltd))[.!?]+["'”’)]?(?=\s|$)|$)/g;

function splitSentences(transcript: string): Utterance[] {
  return transcript.split(/\r?\n/).flatMap((line) => {
    const { speaker, text } = splitSpeaker(line.trim());
    return [...text.matchAll(SENTENCE_RE)].map((match) => ({ speaker, text: match[0].trim() }));
  });
}

/** Cuts an overlong sentence to a window around the evidence. The result is still an exact substring. */
function quoteAround(text: string, index: number): string {
  if (text.length <= MAX_QUOTE_LENGTH) return text;
  const space = index > 100 ? text.indexOf(' ', index - 100) : -1;
  const from = index <= 100 ? 0 : space === -1 || space > index ? index : space + 1;
  return text.slice(from, from + MAX_QUOTE_LENGTH).trim();
}

/** True when the clause leading up to the match negates it, as in "we are not evaluating Salesforce". */
function isNegated(text: string, index: number): boolean {
  const clause = text.slice(0, index).split(/[,;:]|\bbut\b/i).at(-1)!;
  return /\b(?:no|not|never|nobody|cannot|without)\b|n['’]t\b/i.test(clause);
}

const NOT_A_NAME = new Set(
  (
    'the our we they he she it this that these those there here and but so then if when once while yes no my your you ' +
    'any every all after before also well okay ok right sure actually honestly basically anything everything everyone ' +
    'nobody because since as at in on for from with to by of or just look legal procurement finance security final not ' +
    'only both what who how why which let maybe today tomorrow next last budget monday tuesday wednesday thursday ' +
    'friday saturday sunday january february march april may june july august september october november december'
  ).split(' '),
);

const TITLE_RE =
  /\b(?:C[EFOTIRMP]O|chief \p{L}+ officer|(?:S?VP|vice president)(?: of \p{L}+)?|(?:head|director) of \p{L}+|president|founder|business owner|managing director|general manager|controller)\b|(?<=\b(?:the|our) )board\b/iu;

/** Names and titles in reading order, such as "Dana Lee (CFO)". */
function findPerson(text: string, pick: 'first' | 'last'): string | null {
  const title = text.match(TITLE_RE)?.[0] ?? null;
  const names: string[] = [];
  for (const run of text.replace(new RegExp(TITLE_RE, 'giu'), ',').matchAll(/\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)*/gu)) {
    const words = run[0]
      .split(' ')
      .map((word) => word.replace(/['’](?:s|re|ll|ve|m|d)$/, ''))
      .filter((word) => !NOT_A_NAME.has(word.toLowerCase()) && word !== 'I' && word !== word.toUpperCase());
    if (words.length > 0) names.push(words.slice(0, 3).join(' '));
  }
  const name = names.at(pick === 'first' ? 0 : -1) ?? null;
  return name && title ? `${name} (${title})` : (name ?? title);
}

const namedSpeaker = (speaker: string | null) =>
  speaker && !PLACEHOLDER_SPEAKER.test(speaker) && !speaker.includes('@') ? speaker : null;

/** Resolves who a cue such as "final sign-off" refers to. Returns null rather than guess. */
function personForCue(sentence: Utterance, cue: RegExpMatchArray, self: RegExp): string | null {
  const { text, speaker } = sentence;
  if (self.test(text)) {
    const name = namedSpeaker(speaker);
    const title = text.match(TITLE_RE)?.[0];
    return name && title ? `${name} (${title})` : name;
  }
  const after = text.slice(cue.index! + cue[0].length);
  return /^(?:\s*:|\s+(?:is|will be|would be|from|by|comes from|sits with|rests with)\b)/i.test(after)
    ? findPerson(after, 'first')
    : findPerson(text.slice(0, cue.index), 'last');
}

const ECONOMIC_BUYER_CUE =
  /\b(?:economic buyer|budget (?:owner|holder|authority)|(?:signing|signature) authority|final (?:say|approval|sign[\s-]?off|decision)|signs? off|sign[\s-]?off|(?:controls?|owns?|holds?) the budget|makes the (?:final )?(?:call|decision)|(?:needs?|has|have) to (?:approve|sign)|approves? (?:any|every|all|the|purchases|contracts?|spend|deals?|budgets?)\w*)\b/i;
const ECONOMIC_BUYER_SELF =
  /\bI(?:['’]m| am)? (?:(?:also|personally) )?(?:have (?:the )?(?:final|budget|signing|signature)|make the (?:final )?(?:call|decision)|(?:own|control|hold) the budget|sign off|approve|the (?:economic buyer|budget (?:owner|holder)))\b/;

const CHAMPION_CUE = /\b(?:champion(?:s|ing)?|(?:internal|executive) sponsor|sponsor(?:s|ing)|advocat(?:e|es|ing) for)\b/i;
const CHAMPION_SELF =
  /\bI(?:['’]ll| will| can| would| want to|['’]m going to| am going to)? (?:be (?:your|the|our) (?:internal )?champion|champion|sponsor|advocate for|push (?:this|it) (?:through|internally)|sell (?:this|it) internally|go to bat|make the case)\b|\bI(?:['’]m| am) (?:happy to be )?(?:championing|sponsoring)\b/;

const COMPANY = String.raw`\p{Lu}[\p{L}\d&.'’-]*(?: \p{Lu}[\p{L}\d&.'’-]*){0,2}`;
const COMPETITION_RE = new RegExp(
  String.raw`\b(?:[Ee]valuating|[Cc]onsidering|[Ll]ooking at|[Cc]ompar(?:e|ed|ing) (?:(?:you|this|it) )?(?:to|with|against)|[Vv]ersus|[Vv]s\.?|[Ii]ncumbent(?: vendor)? is|[Cc]ompetitors? (?:is|are|like|such as)|[Cc]urrently (?:on|using|with)|(?:[Cc]ompeting|[Oo]ther|[Aa]nother) (?:quote|proposal|bid) from|[Ss]hortlist(?:ed)?(?: includes| is)?|(?:[Ss]witching|[Mm]igrating|[Mm]oving) from|[Ll]eaning towards?)` +
    String.raw` (?:(?:both|either|also) )?(${COMPANY}(?:(?:, (?:and |or )?| (?:and|or|&) )${COMPANY})*)`,
  'gu',
);
const NOT_A_COMPANY = /^(?:Q[1-4]|SOC|SSO|GDPR|HIPAA|ISO|SLA|PO|NDA|MSA|DPA|ROI|Net|I)\b/;

const IMPACT_VERB =
  /\b(?:reduc|cut|sav(?:e|ing)|increas|grow|improv|boost|lower|decreas|spend|cost|los(?:e|ing)|wast|drop|doubl|tripl|target|goal)\w*/i;
const QUANTITY =
  /\$\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|m|bn|thousand|million|billion)\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|(?:basis points|bps|minutes?|hours?|days?|weeks?|months?|x|orders|tickets|headcount|ftes?)\b)/i;

const QUOTE_RULES: Array<{ field: 'decision_criteria' | 'decision_process' | 'identify_pain'; pattern: RegExp }> = [
  {
    field: 'decision_criteria',
    pattern:
      /\b(?:(?:decision|evaluation|selection|buying) criteria|must[\s-]haves?|deal[\s-]?breaker|non[\s-]negotiable|(?:key|hard|main|core|biggest) requirements?|requirements? (?:is|are|include)|most important (?:thing|factor)|matters most|(?:must|needs? to|has to|have to) (?:support|integrate|include|comply|meet)|(?:need|require)s? [^.!?]{0,40}\b(?:SOC ?2|SSO|HIPAA|GDPR|ISO ?27001|SLA|uptime|integrations?))\b/i,
  },
  {
    field: 'decision_process',
    pattern:
      /\b(?:(?:decision|approval|procurement|buying|purchasing|review)(?:[\s-]making)? process|(?:legal|security|procurement|infosec|finance|board) (?:review|approval|sign[\s-]?off)|(?:goes?|going) (?:to|through) (?:the |our )?(?:board|legal|procurement|security|finance|(?:\w+ )?committee)|(?:steering|buying) committee|board meeting|vendor onboarding)\b/i,
  },
  {
    field: 'identify_pain',
    pattern:
      /\b(?:struggl(?:e|es|ed|ing)|pain points?|painful|frustrat(?:ed|ing|ion)|bottlenecks?|(?:biggest|main|real|core) (?:problem|issue|challenge|headache|pain)|(?:problem|issue|challenge) is|too (?:slow|manual)|(?:keep|are|['’]re) (?:losing|missing|wasting)|takes? (?:us )?(?:too long|forever)|falling through the cracks|error[\s-]prone|can['’]?t (?:see|track|report on|keep up)|outgrown)\b/i,
  },
];

const NEXT_STEP_RE =
  /^(?:next steps?|action items?|to-?do|follow[\s-]?up)\s*[:-]|\bnext steps? (?:is|are|would be)\b|\b(?:I|we)(?:['’]ll| will) (?:send|share|schedule|set up|follow up|circle back|get back|introduce|loop in|book|prepare|draft|review)\b|\blet['’]?s (?:schedule|set up|book|plan|meet|reconnect)\b|\b(?:can|could) you (?:please )?(?:send|share)\b/i;

const RISK_RULES: Array<{ flag: TranscriptRiskFlag; pattern: RegExp; inQuestions?: boolean }> = [
  {
    flag: 'pricing_objection',
    pattern: /\b(?:too (?:expensive|pricey)|(?:price|cost|quote)\w* (?:is|are|seems?|feels?) (?:\w+ )?(?:high|steep)|over budget|discount|cheaper|sticker shock)\b/i,
    inQuestions: true,
  },
  {
    flag: 'budget_risk',
    pattern:
      /\b(?:budget (?:freeze|cuts?)|budget (?:is|was|got) (?:\w+ )?(?:frozen|cut|tight|on hold)|no budget|(?:don['’]t|do not) have (?:the |any )?budget|hiring freeze)\b/i,
  },
  {
    flag: 'timeline_slip',
    pattern: /\b(?:push(?:ed|ing)? (?:this |it |that )?(?:back|out)|on hold|hold off|not until|delay(?:ed|s|ing)?|slipp(?:ed|ing))\b/i,
  },
  {
    flag: 'legal_or_security_review',
    pattern: /\b(?:(?:security|legal|infosec) (?:review|questionnaire|concerns?)|redlines?)\b/i,
  },
  { flag: 'leaning_to_competitor', pattern: /\b(?:leaning towards?|prefer(?:red)? to go with)\s+(?!you\b)/i },
  { flag: 'no_champion', pattern: /\b(?:(?:don['’]t|do not) have|no) (?:an? )?(?:internal |clear )?champion\b/i },
  {
    flag: 'stakeholder_change',
    pattern: /\b(?:(?:leaving|left) the company|re-?org(?:anization)?|layoffs?|new (?:CFO|CEO|COO|CTO|CIO|VP))\b/i,
  },
];

function competitorsIn(text: string): Array<{ name: string; index: number }> {
  return [...text.matchAll(COMPETITION_RE)]
    .filter((match) => !isNegated(text, match.index))
    .flatMap((match) =>
      match[1]!.split(/,\s*(?:and |or )?| (?:and|or|&) /).map((raw) => ({ name: raw.replace(/[.,]+$/, ''), index: match.index })),
    )
    .filter(({ name }) => {
      const isPossessive = /['’]s$/.test(name);
      return name && !isPossessive && !NOT_A_COMPANY.test(name) && !NOT_A_NAME.has(name.split(' ')[0]!.toLowerCase());
    });
}

/**
 * Rule-based MEDDPICC extraction. It prefers missing a signal to inventing one, because the results
 * can fill stage-gate fields: questions, negated statements and unidentified people are skipped.
 */
export function extractMeddpiccSignals(transcriptText: string): MeddpiccSignals {
  const signals: MeddpiccSignals = {
    metrics: [],
    economic_buyer: [],
    decision_criteria: [],
    decision_process: [],
    identify_pain: [],
    champion: [],
    competition: [],
    next_steps: [],
    risk_flags: [],
    confidence_bps: 0,
    citations: [],
  };

  for (const sentence of splitSentences(transcriptText)) {
    const { text, speaker } = sentence;
    const isQuestion = /\?["'”’)]?$/.test(text);

    const add = (field: MeddpiccField | 'next_steps', index: number, value?: string) => {
      const quote = quoteAround(text, index);
      const item = { value: value ?? quote, quote, speaker };
      const isDuplicate = signals[field].some((i) => i.value.toLowerCase() === item.value.toLowerCase());
      if (!isDuplicate && signals[field].length < MAX_ITEMS_PER_FIELD) signals[field].push(item);
    };

    for (const { flag, pattern, inQuestions } of RISK_RULES) {
      const match = text.match(pattern);
      if (!match || (isQuestion && !inQuestions) || isNegated(text, match.index!)) continue;
      if (!signals.risk_flags.some((r) => r.flag === flag)) {
        signals.risk_flags.push({ flag, quote: quoteAround(text, match.index!), speaker });
      }
    }

    // A buyer asking "how do you compare to X?" names a competitor; "are you looking at X?" does not.
    if (!isQuestion || /\bcompare (?:to|with|against)\b/i.test(text)) {
      for (const { name, index } of competitorsIn(text)) add('competition', index, name);
    }

    const nextStep = text.match(NEXT_STEP_RE);
    if (nextStep) add('next_steps', nextStep.index!);

    if (isQuestion) continue;

    const quantity = text.match(QUANTITY);
    if (quantity && IMPACT_VERB.test(text) && !/\bdiscount|\bnet[\s-]?\d{2}\b/i.test(text)) {
      add('metrics', quantity.index!);
    }

    for (const { field, pattern } of QUOTE_RULES) {
      const match = text.match(pattern);
      if (match && !isNegated(text, match.index!)) add(field, match.index!);
    }

    for (const [field, cuePattern, self] of [
      ['economic_buyer', ECONOMIC_BUYER_CUE, ECONOMIC_BUYER_SELF],
      ['champion', CHAMPION_CUE, CHAMPION_SELF],
    ] as const) {
      const cue = text.match(cuePattern) ?? text.match(self);
      if (!cue || isNegated(text, cue.index!)) continue;
      const who = personForCue(sentence, cue, self);
      if (who) add(field, cue.index!, who);
    }
  }

  const found = MEDDPICC_FIELDS.filter((field) => signals[field].length > 0).length;
  signals.confidence_bps = found === 0 ? 0 : 4500 + found * 700;
  signals.citations = [
    ...[...MEDDPICC_FIELDS, 'next_steps' as const].flatMap((field) =>
      signals[field].map(({ quote, speaker }) => ({ field, quote, speaker })),
    ),
    ...signals.risk_flags.map(({ quote, speaker }) => ({ field: 'risk_flags' as const, quote, speaker })),
  ];
  return signals;
}

// ---------------------------------------------------------------------------
// Memories and stage-gate auto-fill
// ---------------------------------------------------------------------------

type FillableField = MeddpiccField | 'next_steps';

/** Categories are limited to the values the `crm_account_memories` CHECK constraint allows. */
type MemoryCategory = 'objection' | 'competitor' | 'commitment' | 'stakeholder_preference' | 'enrichment';

const MEMORY_RULES: Record<FillableField, { category: MemoryCategory; label: string }> = {
  metrics: { category: 'enrichment', label: 'Metric' },
  economic_buyer: { category: 'stakeholder_preference', label: 'Economic buyer' },
  decision_criteria: { category: 'stakeholder_preference', label: 'Decision criterion' },
  decision_process: { category: 'enrichment', label: 'Decision process' },
  identify_pain: { category: 'enrichment', label: 'Pain' },
  champion: { category: 'stakeholder_preference', label: 'Champion' },
  competition: { category: 'competitor', label: 'Competitor' },
  next_steps: { category: 'commitment', label: 'Next step' },
};

const STAGE_FIELD_ALIASES: Record<string, FillableField> = {
  metric: 'metrics',
  success_metrics: 'metrics',
  budget_owner: 'economic_buyer',
  budget_holder: 'economic_buyer',
  approval_process: 'decision_process',
  procurement_process: 'decision_process',
  requirements: 'decision_criteria',
  pain: 'identify_pain',
  pain_point: 'identify_pain',
  pain_points: 'identify_pain',
  identified_pain: 'identify_pain',
  internal_champion: 'champion',
  competitor: 'competition',
  competitors: 'competition',
  next_step: 'next_steps',
};

/** Matches the input of `CrmWorkspaceRepository.createAccountMemory`. */
export interface TranscriptMemoryInput {
  object_slug: 'deal';
  record_id: string;
  category: MemoryCategory;
  summary: string;
  details: Record<string, unknown>;
  confidence_bps: number;
}

export interface StageGateFieldFill {
  field: string;
  current_value: null;
  proposed_value: string;
  meddpicc_field: FillableField;
  quote: string;
  speaker: string | null;
}

export interface ProcessProviderTranscriptInput {
  provider: TranscriptProvider;
  payload: unknown;
  dealId: string;
  dealTitle?: string;
  /** Field slugs the next stage's blueprint still needs, such as `economic_buyer`. */
  missingStageGateFields?: string[];
  targetStage?: string;
}

export interface ProcessProviderTranscriptResult {
  normalized: NormalizedCallTranscript;
  meddpicc: MeddpiccSignals;
  memoriesToCreate: TranscriptMemoryInput[];
  /** A `/today` card, or null when the call fills none of the missing fields. */
  stageGateDiffProposal: QueueAgentProposalRequest | null;
}

function fillStageGateField(field: string, signals: MeddpiccSignals): StageGateFieldFill | null {
  const slug = field.trim().toLowerCase().replace(/^(?:deal\.)?(?:custom_fields\.)?/, '').replace(/[\s-]+/g, '_');
  const source = Object.hasOwn(STAGE_FIELD_ALIASES, slug)
    ? STAGE_FIELD_ALIASES[slug]!
    : Object.hasOwn(MEMORY_RULES, slug)
      ? (slug as FillableField)
      : null;
  const evidence = source ? signals[source][0] : undefined;
  if (!source || !evidence) return null;
  return {
    field,
    current_value: null,
    proposed_value: cleanGeneratedCopy(
      source === 'competition' ? signals.competition.map((item) => item.value).join(', ') : evidence.value,
    ),
    meddpicc_field: source,
    quote: evidence.quote,
    speaker: evidence.speaker,
  };
}

/** Pure: the caller persists `memoriesToCreate` and queues `stageGateDiffProposal`. */
export function processProviderTranscript(input: ProcessProviderTranscriptInput): ProcessProviderTranscriptResult {
  const normalized = normalizeCallTranscriptWebhook(input.provider, input.payload);
  const meddpicc = extractMeddpiccSignals(normalized.transcriptText);
  const source = {
    provider: normalized.provider,
    external_call_id: normalized.externalCallId,
    call_title: normalized.title,
    occurred_at: normalized.occurredAt,
  };

  const toMemory = (
    category: MemoryCategory,
    summary: string,
    details: Record<string, unknown>,
  ): TranscriptMemoryInput => ({
    object_slug: 'deal',
    record_id: input.dealId,
    category,
    summary: cleanGeneratedCopy(summary, 500),
    details: { ...details, ...source },
    confidence_bps: meddpicc.confidence_bps || 6000,
  });

  const memoriesToCreate = [
    ...(Object.keys(MEMORY_RULES) as FillableField[]).flatMap((field) =>
      meddpicc[field].map((item) =>
        toMemory(MEMORY_RULES[field].category, `${MEMORY_RULES[field].label}: ${item.value}`, {
          meddpicc_field: field,
          ...item,
        }),
      ),
    ),
    ...meddpicc.risk_flags.map((risk) =>
      toMemory(
        risk.flag === 'pricing_objection' ? 'objection' : 'enrichment',
        `Risk (${risk.flag.replace(/_/g, ' ')}): ${risk.quote}`,
        { ...risk },
      ),
    ),
  ];

  const missing = [...new Set(input.missingStageGateFields ?? [])];
  const fills = missing.flatMap((field) => fillStageGateField(field, meddpicc) ?? []);
  const stillMissing = missing.filter((field) => !fills.some((fill) => fill.field === field));

  const stageGateDiffProposal: QueueAgentProposalRequest | null =
    fills.length === 0
      ? null
      : {
          kind: 'stage_move',
          intent: 'stage_gate_autofill',
          risk: 'standard',
          confidence_bps: meddpicc.confidence_bps || 6000,
          object_slug: 'deal',
          record_id: input.dealId,
          deal_id: input.dealId,
          headline: cleanGeneratedCopy(
            `Fill ${fills.length} of ${missing.length} missing stage-gate fields${input.dealTitle ? ` on ${input.dealTitle}` : ''} from "${normalized.title}"`,
            200,
          ),
          rationale: cleanGeneratedCopy(
            [
              ...fills.map((fill) => `${fill.field}: ${fill.proposed_value} (heard: "${fill.quote}").`),
              stillMissing.length > 0 ? `Still missing: ${stillMissing.join(', ')}.` : '',
            ]
              .filter(Boolean)
              .join(' '),
            4000,
          ),
          payload: {
            autopilot: 'stage_gate_autofill',
            target_stage: input.targetStage ?? null,
            field_diff: fills,
            still_missing: stillMissing,
            ...source,
          },
        };

  return { normalized, meddpicc, memoriesToCreate, stageGateDiffProposal };
}
