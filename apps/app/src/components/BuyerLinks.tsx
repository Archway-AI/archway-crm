'use client';

import { Button, Disclosure } from '@archwayai/ui/ui';
import { useEffect, useState } from 'react';
import { CrmRequestError, crmRequest, errorMessage } from './RevenueAgentDrawer';
import { useSettingsReview } from './SettingsReview';

export const inactiveLinkMessage = 'This link was already revoked or has expired.';

type BuyerLink = {
  id: string;
  kind: string;
  target_record_id: string | null;
  company_name: string | null;
  quote_title: string | null;
  version_num: number | null;
  access_count: number;
  last_accessed_at: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked?: boolean;
};

function date(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not known';
  const timestamp = new Date(value);
  return timestamp.toLocaleString('en-GB', {
    day: 'numeric', month: 'short',
    year: timestamp.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

export function BuyerLinks({ onCount, quoteId, onRevoked, currentId, children }: { onCount?: (count:number | undefined) => void; currentId?: string; children?: React.ReactNode; quoteId?: string; onRevoked?: (id: string) => void }) {
  const [links, setLinks] = useState<BuyerLink[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const { review, dialog } = useSettingsReview();

  useEffect(() => {
    let current = true;
    crmRequest('portals/tokens?kind=quote_room').then(result => {
      if (!Array.isArray(result.portals)) throw new Error('Could not read buyer links.');
      if (current) setLinks(result.portals.filter(link =>
        link.kind === 'quote_room' && (!quoteId || link.target_record_id === quoteId)));
    }).catch(err => {
      if (current) setError(errorMessage(err));
    });
    return () => { current = false; };
  }, [quoteId, attempt]);

  async function revoke(link: BuyerLink, description: string) {
    if (!await review('Revoke link', true)(
      'Revoke buyer link?\n' + description + '\nAnyone using this link or its embed will lose access immediately. Other links are unchanged.'
    )) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result = await crmRequest('portals/tokens/' + encodeURIComponent(link.id), 'DELETE');
      if (result.revoked !== true) throw new Error('Revocation unconfirmed. Refresh to check the link.');
      setLinks(rows => rows?.map(row => row.id === link.id ? {...row, revoked: true} : row) ?? null);
      onRevoked?.(link.id);
    } catch (err) {
      if (err instanceof CrmRequestError && err.status === 404) {
        setNotice(inactiveLinkMessage);
        setLinks(null);
        setAttempt(n => n + 1);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { onCount?.(links?.length); }, [links, onCount]);
  const issued = links?.find(link => link.id === currentId);
  const status = issued?.revoked || issued?.revoked_at ? 'Revoked'
    : issued?.expires_at && Date.parse(issued.expires_at) <= Date.now() ? 'Expired' : 'Open';
  const history = <div className="crm-settings-rows" style={{overflowWrap: 'anywhere'}}>
    <strong>Buyer links</strong>
    {!quoteId && links && <small>{links.length} loaded · The latest 100 and any other live links.</small>}
    {!quoteId && !!links?.length && <div className="crm-buyer-head" aria-hidden="true">
      <span>Company and quote</span><span>Created and expiry</span><span>Opens</span><span>State</span><span>Action</span>
    </div>}
    {!links && !error && <p>Loading buyer links…</p>}
    {links?.length === 0 && <p>No current buyer links.</p>}
    {links?.map(link => {
      const company = link.company_name || 'Not known';
      const quote = (link.quote_title || 'Quote') + (link.version_num ? ' · v' + link.version_num : '');
      const issued = 'Created ' + date(link.created_at);
      const state = link.revoked_at || link.revoked ? 'Revoked' : link.expires_at && Date.parse(link.expires_at) <= Date.now() ? 'Expired' : 'Live';
      return <div key={link.id} className={quoteId ? undefined : "crm-buyer-row"}>
        <span>
          <span>{company} · {quote}</span>
          <span>
            <small>{issued}</small>
            <small>{link.expires_at === null ? 'No expiry' : (state === 'Live' ? 'Open until ' : 'Original expiry ') + date(link.expires_at)}</small>
          </span>
          <small>{link.access_count === 0 ? 'No opens' : typeof link.access_count === 'number'
            ? `${link.access_count} ${link.access_count === 1 ? 'open' : 'opens'} · Last opened ${date(link.last_accessed_at)} · Identity · Not known`
            : 'Opening history unavailable'}</small>
        </span>
        <span className="crm-state">{state}</span>
        {state === 'Live' && <Button variant="secondary" disabled={busy}
          onClick={() => void revoke(link, company + ' · ' + quote + '\n' + issued)}>Revoke</Button>}
      </div>;
    })}
  </div>;
  return <section aria-label="Buyer links">
    {dialog}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error} <Button variant="secondary" onClick={() => {
      setError('');
      setLinks(null);
      setAttempt(n => n + 1);
    }}>Refresh</Button></p>}
    {quoteId && !issued && links && <small className="crm-dim">
      {links.length ? 'Links for this version · ' + links.length + '. Check expiry and revocation under More.' : 'No current buyer links for this version.'}
    </small>}
    {issued && <small className="crm-dim">
      <span className="crm-link-state" data-active={status === 'Open'}>{status}</span>
      Opened {typeof issued.access_count === 'number' ? issued.access_count + (issued.access_count === 1 ? ' time' : ' times') : 'Not known'}
      {issued.last_accessed_at && ', last ' + date(issued.last_accessed_at)}
    </small>}
    {quoteId ? <Disclosure summary="More">{children}{history}</Disclosure> : history}
  </section>;
}
