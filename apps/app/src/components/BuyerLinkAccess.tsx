import { useId } from 'react';
import { Button } from '@archwayai/ui/ui';
import { formatShortDate } from '@/lib/format';
import { Notice } from './Notice';

export function buyerRoomChanges(slug: string) {
  const deal = slug === 'company' ? 'create a deal and ' : '';
  return `When you create a room, CRM may ${deal}add milestones. If CRM creates a quote, it replaces the deal amount with the quote total and sets the deal currency to USD.`;
}

export function BuyerRoomAction({ slug, placement, disabled, onClick }: {
  slug: string;
  placement: 'menu' | 'panel';
  disabled: boolean;
  onClick: () => void;
}) {
  const changesId = useId();
  return <>
    <p className="crm-help" id={changesId}>{buyerRoomChanges(slug)}</p>
    {placement === 'menu' ? (
      <button type="button" className="crm-menu-item" aria-describedby={changesId} disabled={disabled} onClick={onClick}>
        Share buyer room
      </button>
    ) : (
      <Button variant="secondary" aria-describedby={changesId} disabled={disabled} onClick={onClick}>
        Create buyer room
      </Button>
    )}
  </>;
}

export function buyerLinkExpiry(expires?: string) {
  return expires && Number.isFinite(Date.parse(expires)) ? formatShortDate(expires) : null;
}

export function BuyerLinkAccess({ days, expires, bulk }: {
  days?: number;
  expires?: string;
  bulk?: boolean;
}) {
  const date = buyerLinkExpiry(expires);
  const until = days || bulk ? 'until the link expires' :
    date ? 'until ' + date : 'until the link expires (date unavailable)';
  return <p>Anyone with the link can read the quote {until}. They may also be able to read the conversation
    and shared files, comment, add files, update plan steps, accept and sign the quote, and pay.
    {days ? ` New links last ${days} days. Other links keep their own expiry. No email is sent.` :
      ' Closing this panel does not revoke the link. To end access early, open the deal, select the quote in Buyer room, open More and choose Revoke under Buyer links. Revoke each link separately.'}</p>;
}

// A room created from a company or deal also opens a quote, even without a selected version.
export function IssuedLinkDetails({ portal }: {
  portal: { label: string; quote: boolean; quoteId?: string; expires?: string };
}) {
  const expiry = buyerLinkExpiry(portal.expires) ?? 'Not known';
  return <>
    {portal.quoteId ? <dl className="crm-plain-facts">
      <dt>Expires</dt><dd>{expiry}</dd>
      <dt>Access</dt><dd>Anyone with the link</dd>
    </dl> : <label className="crm-form-field"><span className="crm-form-label">Good until</span>
      <input className="crm-input" readOnly value={expiry} />
    </label>}
    {portal.quote ? <>
      <Notice title={portal.quoteId ? portal.label.replace('Buyer link for', 'This link opens') + '.' : 'Share this link only with the intended buyer.'} />
      <h3 className="font-medium">Share access</h3>
      <div className="crm-help"><BuyerLinkAccess expires={portal.expires}/></div>
      {portal.quoteId && <p className="crm-help">Check the version and recipient before sharing.</p>}
    </> : <>
      <Notice title="Anyone with the link can open it." />
      <p className="crm-help">Closing this panel leaves the link active.</p>
    </>}
  </>;
}
