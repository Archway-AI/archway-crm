type QuoteSummary = Record<string, unknown>;

export function quoteMessage(quote: QuoteSummary, signer?: string) {
  const amount = Number(quote.total_cents);
  const price = quote.currency && quote.total_cents != null && quote.total_cents !== '' && Number.isFinite(amount)
    ? ` (${quote.currency} ${(amount / 100).toFixed(2)})` : '';
  const label = `Quote v${quote.version_num}${price}`;
  return signer === undefined ? {
    subject: `Quote v${quote.version_num}: ${quote.title}`,
    text: `Please review ${label}. Reply directly to this email to discuss terms.`,
  } : {
    subject: `Confirmation: Accepted ${quote.title}`,
    text: `Thank you ${signer}. Your acceptance of ${label} has been recorded.`,
  };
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

export function bookingMessage(guest: string, minutes: number, start: string, timezone: string, link?: string | null) {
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
  return {
    subject: `Meeting Confirmed (${minutes} min)`,
    ...linkedMessage(`Hi ${guest}, your meeting is confirmed for ${date}.`, 'Join link', link),
  };
}
