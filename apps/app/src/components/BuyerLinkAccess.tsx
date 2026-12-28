import { formatShortDate } from '@/lib/format';

export function BuyerLinkAccess({days, expires}: {days?: number; expires?: string}) {
  const until = days ? 'until the link expires' :
    expires && Number.isFinite(Date.parse(expires)) ? 'until ' + formatShortDate(expires) : 'until the link expires (date unavailable)';
  return <p>Anyone with the link can read the quote, conversation and shared files, comment, add files,
    update plan steps, accept and sign the quote, and pay {until}.
    {days && ` New links last ${days} days. Other links keep their own expiry. No email is sent.`}</p>;
}
