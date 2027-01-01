import { createHash } from 'node:crypto';
import { MailPolicyError } from './index.js';

export type ExternalCalendarProvider = 'google_calendar' | 'm365_calendar';
export type CalendarAvailabilityStatus = 'verified' | 'local_only' | 'unavailable';
export type CalendarConferenceStatus = 'ready' | 'pending' | 'unavailable';

export class CalendarProviderError extends Error {
  readonly provider: ExternalCalendarProvider;
  readonly code: string;
  readonly calendarId: string;

  constructor(
    provider: ExternalCalendarProvider,
    code: string,
    calendarId: string,
    message: string,
  ) {
    super(message);
    this.name = 'CalendarProviderError';
    this.provider = provider;
    this.code = code;
    this.calendarId = calendarId;
  }
}

export interface CalendarBusyInterval {
  start: string;
  end: string;
}

export interface CalendarEventInput {
  calendarEmail: string;
  summary: string;
  description?: string;
  startAt: string;
  endAt: string;
  attendeeEmail: string;
  attendeeName: string;
  timezone?: string;
  createConferenceLink?: boolean;
  /** Stable booking identifier used for retry-idempotent provider keys and reconciliation. */
  bookingId?: string;
  /** Tenant organization identifier used with bookingId to derive deterministic provider event IDs. */
  orgId?: string;
}

export interface CalendarEventResult {
  provider: ExternalCalendarProvider;
  externalEventId: string;
  /** Calendar event detail page URL (Google `htmlLink` or M365 `webLink`). Never a video join URL. */
  calendarEventUrl: string | null;
  /** Video conferencing join URL (`hangoutLink` / video entryPoint for Google; `onlineMeeting.joinUrl` for M365). Never falls back to `htmlLink`/`webLink`. */
  meetingJoinUrl: string | null;
  /** Asynchronous conference provisioning state. */
  conferenceStatus: CalendarConferenceStatus;
  /** Back-compat alias for `calendarEventUrl`. */
  htmlLink: string | null;
  /** Back-compat alias for `meetingJoinUrl` (strictly null when no video join URL exists). */
  meetingLink: string | null;
}

interface GoogleEventResponseShape {
  id?: string;
  status?: string;
  htmlLink?: string;
  hangoutLink?: string;
  conferenceData?: {
    createRequest?: {
      status?: { statusCode?: string };
    };
    entryPoints?: Array<{
      entryPointType?: string;
      uri?: string;
    }>;
  };
}

interface M365EventResponseShape {
  id: string;
  webLink?: string;
  isOnlineMeeting?: boolean;
  onlineMeeting?: { joinUrl?: string | null } | null;
  onlineMeetingUrl?: string | null;
}

function readNonEmptyUrl(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function buildGoogleCalendarEventResult(
  event: GoogleEventResponseShape & { id: string },
  conferenceRequested: boolean,
): CalendarEventResult {
  const calendarEventUrl = readNonEmptyUrl(event.htmlLink);
  const videoEntryUrl = Array.isArray(event.conferenceData?.entryPoints)
    ? readNonEmptyUrl(
        event.conferenceData.entryPoints.find(
          (ep) => ep?.entryPointType === 'video' && typeof ep.uri === 'string' && ep.uri.trim().length > 0,
        )?.uri,
      )
    : null;
  const meetingJoinUrl = readNonEmptyUrl(event.hangoutLink) ?? videoEntryUrl;
  const createStatusCode = event.conferenceData?.createRequest?.status?.statusCode?.trim().toLowerCase() ?? '';
  let conferenceStatus: CalendarConferenceStatus;
  if (meetingJoinUrl) {
    conferenceStatus = 'ready';
  } else if (createStatusCode === 'pending' || (conferenceRequested && createStatusCode !== 'failure')) {
    conferenceStatus = 'pending';
  } else {
    conferenceStatus = 'unavailable';
  }
  return {
    provider: 'google_calendar',
    externalEventId: event.id,
    calendarEventUrl,
    meetingJoinUrl,
    conferenceStatus,
    htmlLink: calendarEventUrl,
    meetingLink: meetingJoinUrl,
  };
}

function buildM365CalendarEventResult(
  event: M365EventResponseShape,
  conferenceRequested: boolean,
): CalendarEventResult {
  const calendarEventUrl = readNonEmptyUrl(event.webLink);
  const meetingJoinUrl =
    readNonEmptyUrl(event.onlineMeeting?.joinUrl) ?? readNonEmptyUrl(event.onlineMeetingUrl);
  let conferenceStatus: CalendarConferenceStatus;
  if (meetingJoinUrl) {
    conferenceStatus = 'ready';
  } else if (conferenceRequested || event.isOnlineMeeting === true) {
    conferenceStatus = 'pending';
  } else {
    conferenceStatus = 'unavailable';
  }
  return {
    provider: 'm365_calendar',
    externalEventId: event.id,
    calendarEventUrl,
    meetingJoinUrl,
    conferenceStatus,
    htmlLink: calendarEventUrl,
    meetingLink: meetingJoinUrl,
  };
}

export interface ExternalCalendarAdapter {
  readonly provider: ExternalCalendarProvider;
  fetchFreeBusy(opts: {
    calendarEmail: string;
    timeMin: string;
    timeMax: string;
    timezone?: string;
    accessToken?: string;
  }): Promise<CalendarBusyInterval[]>;
  createEvent(
    input: CalendarEventInput,
    opts?: { accessToken?: string },
  ): Promise<CalendarEventResult>;
}

const UTC_TIMEZONE_NAMES = new Set(['utc', 'etc/utc', 'gmt']);

function isAllowedUtcTimeZone(rawTimeZone: unknown): boolean {
  if (rawTimeZone === undefined || rawTimeZone === null) return true;
  if (typeof rawTimeZone !== 'string') return false;
  const trimmed = rawTimeZone.trim();
  if (!trimmed) return true;
  return UTC_TIMEZONE_NAMES.has(trimmed.toLowerCase());
}

function normalizeCalendarTimestamp(
  raw: unknown,
  opts: { allowUtcZoneless: boolean; timeZone?: unknown },
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/i.test(trimmed)) {
    return null;
  }
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed);
  if (!hasZone) {
    if (!opts.allowUtcZoneless) return null;
    if (!isAllowedUtcTimeZone(opts.timeZone)) return null;
  }
  const candidate = hasZone ? trimmed : `${trimmed}Z`;
  const parsedMs = Date.parse(candidate);
  if (!Number.isFinite(parsedMs)) return null;
  return candidate;
}

function validateBusyInterval(
  provider: ExternalCalendarProvider,
  calendarId: string,
  rawStart: unknown,
  rawEnd: unknown,
  opts: { allowUtcZoneless: boolean; startTimeZone?: unknown; endTimeZone?: unknown },
): CalendarBusyInterval {
  const start = normalizeCalendarTimestamp(rawStart, {
    allowUtcZoneless: opts.allowUtcZoneless,
    timeZone: opts.startTimeZone,
  });
  const end = normalizeCalendarTimestamp(rawEnd, {
    allowUtcZoneless: opts.allowUtcZoneless,
    timeZone: opts.endTimeZone,
  });
  if (!start || !end) {
    throw new CalendarProviderError(
      provider,
      'INVALID_BUSY_INTERVAL',
      calendarId,
      `${provider} returned malformed busy interval missing valid start/end timestamps for '${calendarId}'`,
    );
  }
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new CalendarProviderError(
      provider,
      'INVALID_BUSY_INTERVAL',
      calendarId,
      `${provider} returned invalid busy interval (end <= start) for '${calendarId}'`,
    );
  }
  return { start, end };
}

function deterministicCalendarFallbackDigest(input: CalendarEventInput): string {
  return createHash('sha256')
    .update(
      [
        input.calendarEmail.trim().toLowerCase(),
        input.startAt.trim(),
        input.endAt.trim(),
        input.attendeeEmail.trim().toLowerCase(),
        input.summary.trim(),
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 32);
}

const BASE32HEX_ALPHABET = '0123456789abcdefghijklmnopqrstuv';

function encodeBase32HexLower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32HEX_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function computeDeterministicGoogleCalendarEventId(orgId: string, bookingId: string): string {
  const normalizedOrg = orgId.trim();
  const normalizedBooking = bookingId.trim();
  if (!normalizedOrg || !normalizedBooking) {
    throw new Error('orgId and bookingId are required to compute a deterministic Google Calendar event id');
  }
  const digest = createHash('sha256')
    .update(`archway:gcal:v1:${normalizedOrg}:${normalizedBooking}`)
    .digest();
  return `acrm${encodeBase32HexLower(digest).slice(0, 32)}`;
}

function deriveGoogleConferenceRequestId(input: CalendarEventInput): string {
  const bookingId = input.bookingId?.trim();
  if (bookingId) {
    const safe = bookingId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
    return `archway-booking-${safe}`;
  }
  return `archway-evt-${deterministicCalendarFallbackDigest(input)}`;
}

function deriveM365TransactionId(input: CalendarEventInput): string {
  const bookingId = input.bookingId?.trim();
  if (bookingId) {
    const safe = bookingId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128);
    return `archway_booking_${safe}`;
  }
  return `archway_evt_${deterministicCalendarFallbackDigest(input)}`;
}

export class GoogleCalendarAdapter implements ExternalCalendarAdapter {
  readonly provider = 'google_calendar' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://www.googleapis.com/calendar/v3').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async fetchFreeBusy(opts: {
    calendarEmail: string;
    timeMin: string;
    timeMax: string;
    timezone?: string;
    accessToken?: string;
  }): Promise<CalendarBusyInterval[]> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Google Calendar free-busy requires an OAuth access token');
    }
    const calendarKey = opts.calendarEmail.trim() || 'primary';
    const res = await this.fetchImpl(`${this.baseUrl}/freeBusy`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        timeMin: opts.timeMin,
        timeMax: opts.timeMax,
        timeZone: opts.timezone ?? 'UTC',
        items: [{ id: calendarKey }],
      }),
    });
    if (!res.ok) {
      throw new Error(`Google Calendar freeBusy failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as {
      calendars?: Record<
        string,
        {
          errors?: Array<{ domain?: string; reason?: string; message?: string }>;
          busy?: Array<{ start?: string; end?: string }>;
        }
      >;
    };
    const calendars =
      body && typeof body === 'object' && body.calendars && typeof body.calendars === 'object' && !Array.isArray(body.calendars)
        ? body.calendars
        : null;
    let cal = calendars?.[calendarKey];
    if (!cal && calendars) {
      const lowerKey = calendarKey.toLowerCase();
      const matchedKey = Object.keys(calendars).find((k) => k.toLowerCase() === lowerKey);
      if (matchedKey) cal = calendars[matchedKey];
    }
    if (!cal || typeof cal !== 'object') {
      throw new CalendarProviderError(
        'google_calendar',
        'CALENDAR_MISSING_IN_RESPONSE',
        calendarKey,
        `Google Calendar freeBusy response omitted requested calendar '${calendarKey}'`,
      );
    }
    if (Array.isArray(cal.errors) && cal.errors.length > 0) {
      const firstCode = cal.errors[0]?.reason?.trim() || 'CALENDAR_FREEBUSY_ERROR';
      const detail = cal.errors
        .map((e) => [e?.domain, e?.reason, e?.message].filter(Boolean).join(':'))
        .filter(Boolean)
        .join(', ');
      throw new CalendarProviderError(
        'google_calendar',
        firstCode,
        calendarKey,
        `Google Calendar freeBusy reported error(s) for '${calendarKey}': ${detail || firstCode}`,
      );
    }
    if (cal.busy !== undefined && !Array.isArray(cal.busy)) {
      throw new CalendarProviderError(
        'google_calendar',
        'INVALID_FREEBUSY_PAYLOAD',
        calendarKey,
        `Google Calendar freeBusy returned malformed busy payload for '${calendarKey}'`,
      );
    }
    const intervals: CalendarBusyInterval[] = [];
    for (const rawItem of cal.busy ?? []) {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new CalendarProviderError(
          'google_calendar',
          'INVALID_BUSY_INTERVAL',
          calendarKey,
          `Google Calendar freeBusy returned non-object busy interval for '${calendarKey}'`,
        );
      }
      intervals.push(
        validateBusyInterval('google_calendar', calendarKey, rawItem.start, rawItem.end, {
          allowUtcZoneless: false,
        }),
      );
    }
    return intervals;
  }

  async createEvent(
    input: CalendarEventInput,
    opts: { accessToken?: string } = {},
  ): Promise<CalendarEventResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Google Calendar event creation requires an OAuth access token');
    }
    const calId = encodeURIComponent(input.calendarEmail.trim() || 'primary');
    const bookingId = input.bookingId?.trim() || null;
    const deterministicEventId = bookingId
      ? computeDeterministicGoogleCalendarEventId(
          input.orgId?.trim() || input.calendarEmail.trim().toLowerCase() || 'default',
          bookingId,
        )
      : null;

    if (bookingId) {
      const lookupUrl = `${this.baseUrl}/calendars/${calId}/events?privateExtendedProperty=${encodeURIComponent(`archwayBookingId=${bookingId}`)}&maxResults=5&singleEvents=true`;
      const lookupRes = await this.fetchImpl(lookupUrl, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          accept: 'application/json',
        },
      });
      if (!lookupRes.ok) {
        throw new Error(
          `Google Calendar event reconciliation lookup failed (${lookupRes.status}): ${await lookupRes.text()}`,
        );
      }
      const lookupBody = (await lookupRes.json()) as {
        items?: GoogleEventResponseShape[];
      };
      if (Array.isArray(lookupBody.items)) {
        const existing = lookupBody.items.find(
          (item): item is GoogleEventResponseShape & { id: string } =>
            typeof item?.id === 'string' && item.id.trim().length > 0 && item.status !== 'cancelled',
        );
        if (existing?.id) {
          return buildGoogleCalendarEventResult(existing, Boolean(input.createConferenceLink));
        }
      }
    }

    const url = `${this.baseUrl}/calendars/${calId}/events?sendUpdates=all${input.createConferenceLink ? '&conferenceDataVersion=1' : ''}`;
    const payload: Record<string, unknown> = {
      ...(deterministicEventId ? { id: deterministicEventId } : {}),
      summary: input.summary,
      description: input.description ?? '',
      start: { dateTime: input.startAt, timeZone: input.timezone ?? 'UTC' },
      end: { dateTime: input.endAt, timeZone: input.timezone ?? 'UTC' },
      attendees: [{ email: input.attendeeEmail, displayName: input.attendeeName }],
    };
    if (bookingId) {
      payload.extendedProperties = {
        private: {
          archwayBookingId: bookingId,
        },
      };
    }
    if (input.createConferenceLink) {
      payload.conferenceData = {
        createRequest: {
          requestId: deriveGoogleConferenceRequestId(input),
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      };
    }
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 409 && deterministicEventId) {
      const reconcileUrl = `${this.baseUrl}/calendars/${calId}/events/${encodeURIComponent(deterministicEventId)}`;
      const reconcileRes = await this.fetchImpl(reconcileUrl, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${opts.accessToken}`,
          accept: 'application/json',
        },
      });
      if (!reconcileRes.ok) {
        throw new Error(
          `Google Calendar event create conflicted (409) and reconciliation GET failed (${reconcileRes.status}): ${await reconcileRes.text()}`,
        );
      }
      const existing = (await reconcileRes.json()) as GoogleEventResponseShape;
      if (typeof existing?.id === 'string' && existing.id.trim().length > 0 && existing.status !== 'cancelled') {
        return buildGoogleCalendarEventResult(
          existing as GoogleEventResponseShape & { id: string },
          Boolean(input.createConferenceLink),
        );
      }
      throw new Error(
        `Google Calendar event '${deterministicEventId}' conflicted (409) and could not be reconciled (status=${existing?.status ?? 'missing'})`,
      );
    }
    if (!res.ok) {
      throw new Error(`Google Calendar event create failed (${res.status}): ${await res.text()}`);
    }
    const out = (await res.json()) as GoogleEventResponseShape & { id: string };
    return buildGoogleCalendarEventResult(out, Boolean(input.createConferenceLink));
  }
}

export class Microsoft365CalendarAdapter implements ExternalCalendarAdapter {
  readonly provider = 'm365_calendar' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async fetchFreeBusy(opts: {
    calendarEmail: string;
    timeMin: string;
    timeMax: string;
    timezone?: string;
    accessToken?: string;
  }): Promise<CalendarBusyInterval[]> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Calendar getSchedule requires an OAuth access token');
    }
    const scheduleEmail = opts.calendarEmail.trim();
    const res = await this.fetchImpl(`${this.baseUrl}/me/calendar/getSchedule`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
        prefer: 'outlook.timezone="UTC"',
      },
      body: JSON.stringify({
        schedules: [scheduleEmail],
        startTime: { dateTime: opts.timeMin, timeZone: 'UTC' },
        endTime: { dateTime: opts.timeMax, timeZone: 'UTC' },
        availabilityViewInterval: 30,
      }),
    });
    if (!res.ok) {
      throw new Error(`M365 Calendar getSchedule failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as {
      value?: Array<{
        scheduleId?: string;
        error?: { message?: string; responseCode?: string } | string | null;
        scheduleItems?: Array<{
          status?: string;
          start?: { dateTime?: string; timeZone?: string };
          end?: { dateTime?: string; timeZone?: string };
        }>;
      }>;
    };
    const entries = Array.isArray(body?.value) ? body.value : [];
    const targetLower = scheduleEmail.toLowerCase();
    const matched =
      entries.find(
        (item) => typeof item?.scheduleId === 'string' && item.scheduleId.trim().toLowerCase() === targetLower,
      ) ?? (entries.length === 1 && !entries[0]?.scheduleId ? entries[0] : undefined);

    if (!matched || typeof matched !== 'object') {
      throw new CalendarProviderError(
        'm365_calendar',
        'SCHEDULE_MISSING_IN_RESPONSE',
        scheduleEmail,
        `M365 Calendar getSchedule response omitted requested schedule '${scheduleEmail}'`,
      );
    }
    if (matched.error) {
      const code =
        typeof matched.error === 'object' && matched.error.responseCode
          ? String(matched.error.responseCode)
          : 'SCHEDULE_ERROR';
      const msg =
        typeof matched.error === 'object'
          ? [matched.error.responseCode, matched.error.message].filter(Boolean).join(': ')
          : String(matched.error);
      throw new CalendarProviderError(
        'm365_calendar',
        code,
        scheduleEmail,
        `M365 Calendar getSchedule reported error for '${scheduleEmail}': ${msg || code}`,
      );
    }
    if (matched.scheduleItems !== undefined && !Array.isArray(matched.scheduleItems)) {
      throw new CalendarProviderError(
        'm365_calendar',
        'INVALID_SCHEDULE_PAYLOAD',
        scheduleEmail,
        `M365 Calendar getSchedule returned malformed scheduleItems for '${scheduleEmail}'`,
      );
    }
    const items = matched.scheduleItems ?? [];
    const intervals: CalendarBusyInterval[] = [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new CalendarProviderError(
          'm365_calendar',
          'INVALID_BUSY_INTERVAL',
          scheduleEmail,
          `M365 Calendar getSchedule returned non-object schedule item for '${scheduleEmail}'`,
        );
      }
      const interval = validateBusyInterval(
        'm365_calendar',
        scheduleEmail,
        rawItem.start?.dateTime,
        rawItem.end?.dateTime,
        {
          allowUtcZoneless: true,
          startTimeZone: rawItem.start?.timeZone,
          endTimeZone: rawItem.end?.timeZone,
        },
      );
      if (rawItem.status !== 'free') {
        intervals.push(interval);
      }
    }
    return intervals;
  }

  async createEvent(
    input: CalendarEventInput,
    opts: { accessToken?: string } = {},
  ): Promise<CalendarEventResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'M365 Calendar event creation requires an OAuth access token');
    }
    const res = await this.fetchImpl(`${this.baseUrl}/me/events`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        transactionId: deriveM365TransactionId(input),
        subject: input.summary,
        body: { contentType: 'Text', content: input.description ?? '' },
        start: { dateTime: input.startAt, timeZone: 'UTC' },
        end: { dateTime: input.endAt, timeZone: 'UTC' },
        attendees: [
          {
            emailAddress: { address: input.attendeeEmail, name: input.attendeeName },
            type: 'required',
          },
        ],
        isOnlineMeeting: Boolean(input.createConferenceLink),
      }),
    });
    if (!res.ok) {
      throw new Error(`M365 Calendar event create failed (${res.status}): ${await res.text()}`);
    }
    const out = (await res.json()) as M365EventResponseShape;
    return buildM365CalendarEventResult(out, Boolean(input.createConferenceLink));
  }
}
