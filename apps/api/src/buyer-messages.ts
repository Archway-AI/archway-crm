import {
  buildQuoteAcceptedEmail,
  buildQuoteProposalEmail,
  type QuoteEmailLineItem,
} from '@archwayai/crm-mail';

type QuoteSummary = Record<string, unknown>;

export interface QuoteMessageOptions {
  lineItems?: ReadonlyArray<QuoteEmailLineItem>;
  buyerRoomUrl?: string | null;
  pdfUrl?: string | null;
}

export function quoteMessage(quote: QuoteSummary, signer?: string, opts?: QuoteMessageOptions) {
  const summary = {
    title: String(quote.title ?? ''),
    version_num: (quote.version_num as number | string) ?? 1,
    total_cents: quote.total_cents as number | string | null | undefined,
    currency: typeof quote.currency === 'string' ? quote.currency : null,
    expires_at: quote.expires_at as string | Date | null | undefined,
  };
  if (signer !== undefined) {
    return buildQuoteAcceptedEmail(summary, signer);
  }
  return buildQuoteProposalEmail({
    quote: summary,
    lineItems: opts?.lineItems,
    buyerRoomUrl: opts?.buyerRoomUrl,
    pdfUrl: opts?.pdfUrl,
  });
}

function linkedMessage(text: string, label: string, address?: string | null) {
  if (!address || !URL.canParse(address)) return {text};
  if (new URL(address).protocol === 'http:') return {text: text + '\n\n' + label + ': ' + address};
  if (new URL(address).protocol !== 'https:') return {text};
  const escape = (value:string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;')
    .replaceAll('>','&gt;').replaceAll('"','&quot;');
  return {
    text: text + '\n\n' + label + ': ' + address,
    html: '<p>'+escape(text)+'</p><p style="text-align:center"><a style="color:light-dark(#57534e,#d6d3d1);font-size:13px;font-weight:500;text-decoration:none" href="'+escape(address)+'">'+label+'</a></p>',
  };
}

export function applicationMessage(config: Record<string, unknown>, company: string, name: string, booking?: string | null) {
  const { auto_reply_subject: subject, auto_reply_body: body } = config;
  return {
    subject: (typeof subject === 'string' && subject.trim()) ||
      (config.preset === 'wholesale_intake' ? 'Your wholesale application' : `We received your inquiry for ${company}`),
    ...(typeof body === 'string' && body.trim() ? {text: body.trim()} :
      linkedMessage(`Hi ${name}, thank you for contacting us. We received your application.`, 'Book a time', booking)),
  };
}

export interface BookingCalendarLinkDetails {
  meetingJoinUrl?: string | null;
  calendarEventUrl?: string | null;
  conferenceStatus?: 'ready' | 'pending' | 'unavailable';
  meetingLink?: string | null;
  htmlLink?: string | null;
}

export function bookingMessage(
  guest: string,
  minutes: number,
  start: string,
  timezone: string,
  linkOrCalendar?: string | null | BookingCalendarLinkDetails,
) {
  const when = (timeZone: string) => new Intl.DateTimeFormat('en-US', {
    timeZone, weekday:'long', day:'numeric', month:'short', year:'numeric', hour:'numeric', minute:'2-digit', timeZoneName:'short',
  }).format(new Date(start));
  let date;
  try {
    if (timezone === 'Europe/London') {
      const instant = new Date(start);
      const day = instant.toLocaleDateString('en-GB', {timeZone:timezone, weekday:'long', month:'short', day:'numeric'});
      const time = instant.toLocaleTimeString('en-GB', {timeZone:timezone, hour:'numeric', minute:'2-digit'});
      date = `${day} at ${time} UK time (${instant.toLocaleDateString('en-GB', {timeZone:timezone, year:'numeric'})})`;
    } else date = when(timezone);
  } catch { date = when('UTC'); }

  const subject = `Meeting Confirmed (${minutes} min)`;
  const baseIntro = `Hi ${guest}, your meeting is confirmed for ${date}.`;

  if (typeof linkOrCalendar === 'string' || linkOrCalendar === null || linkOrCalendar === undefined) {
    return {
      subject,
      ...linkedMessage(baseIntro, 'Join link', linkOrCalendar),
    };
  }

  const meetingJoinUrl =
    (typeof linkOrCalendar.meetingJoinUrl === 'string' && linkOrCalendar.meetingJoinUrl.trim()) ||
    (typeof linkOrCalendar.meetingLink === 'string' && linkOrCalendar.meetingLink.trim()) ||
    null;
  const calendarEventUrl =
    (typeof linkOrCalendar.calendarEventUrl === 'string' && linkOrCalendar.calendarEventUrl.trim()) ||
    (typeof linkOrCalendar.htmlLink === 'string' && linkOrCalendar.htmlLink.trim()) ||
    null;
  const conferenceStatus =
    linkOrCalendar.conferenceStatus ?? (meetingJoinUrl ? 'ready' : 'unavailable');

  if (meetingJoinUrl) {
    return {
      subject,
      ...linkedMessage(baseIntro, 'Join link', meetingJoinUrl),
    };
  }

  if (conferenceStatus === 'pending') {
    const pendingIntro = `${baseIntro} Your video join link is still being provisioned and will appear on the calendar invitation once ready.`;
    return {
      subject,
      ...linkedMessage(pendingIntro, 'Calendar event', calendarEventUrl),
    };
  }

  return {
    subject,
    ...linkedMessage(baseIntro, 'Calendar event', calendarEventUrl),
  };
}
