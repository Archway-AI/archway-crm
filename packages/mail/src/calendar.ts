import { MailPolicyError } from './index.js';

export type ExternalCalendarProvider = 'google_calendar' | 'm365_calendar';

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
}

export interface CalendarEventResult {
  provider: ExternalCalendarProvider;
  externalEventId: string;
  htmlLink: string | null;
  meetingLink: string | null;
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
      calendars?: Record<string, { busy?: Array<{ start?: string; end?: string }> }>;
    };
    const cal = body.calendars?.[calendarKey] ?? Object.values(body.calendars ?? {})[0];
    return (cal?.busy ?? [])
      .filter((b): b is { start: string; end: string } => Boolean(b.start && b.end))
      .map((b) => ({ start: b.start, end: b.end }));
  }

  async createEvent(
    input: CalendarEventInput,
    opts: { accessToken?: string } = {},
  ): Promise<CalendarEventResult> {
    if (!opts.accessToken) {
      throw new MailPolicyError('MISSING_CONNECT_TOKEN', 'Google Calendar event creation requires an OAuth access token');
    }
    const calId = encodeURIComponent(input.calendarEmail.trim() || 'primary');
    const url = `${this.baseUrl}/calendars/${calId}/events?sendUpdates=all${input.createConferenceLink ? '&conferenceDataVersion=1' : ''}`;
    const payload: Record<string, unknown> = {
      summary: input.summary,
      description: input.description ?? '',
      start: { dateTime: input.startAt, timeZone: input.timezone ?? 'UTC' },
      end: { dateTime: input.endAt, timeZone: input.timezone ?? 'UTC' },
      attendees: [{ email: input.attendeeEmail, displayName: input.attendeeName }],
    };
    if (input.createConferenceLink) {
      payload.conferenceData = {
        createRequest: {
          requestId: `acrm_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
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
    if (!res.ok) {
      throw new Error(`Google Calendar event create failed (${res.status}): ${await res.text()}`);
    }
    const out = (await res.json()) as {
      id: string;
      htmlLink?: string;
      hangoutLink?: string;
    };
    return {
      provider: 'google_calendar',
      externalEventId: out.id,
      htmlLink: out.htmlLink ?? null,
      meetingLink: out.hangoutLink ?? out.htmlLink ?? null,
    };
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
    const res = await this.fetchImpl(`${this.baseUrl}/me/calendar/getSchedule`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        schedules: [opts.calendarEmail],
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
        scheduleItems?: Array<{
          status?: string;
          start?: { dateTime?: string };
          end?: { dateTime?: string };
        }>;
      }>;
    };
    const items = body.value?.[0]?.scheduleItems ?? [];
    return items
      .filter((i) => i.status !== 'free' && i.start?.dateTime && i.end?.dateTime)
      .map((i) => ({
        start: i.start!.dateTime!.endsWith('Z') ? i.start!.dateTime! : `${i.start!.dateTime!}Z`,
        end: i.end!.dateTime!.endsWith('Z') ? i.end!.dateTime! : `${i.end!.dateTime!}Z`,
      }));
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
    const out = (await res.json()) as {
      id: string;
      webLink?: string;
      onlineMeeting?: { joinUrl?: string };
    };
    return {
      provider: 'm365_calendar',
      externalEventId: out.id,
      htmlLink: out.webLink ?? null,
      meetingLink: out.onlineMeeting?.joinUrl ?? out.webLink ?? null,
    };
  }
}
