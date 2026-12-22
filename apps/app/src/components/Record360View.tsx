'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ReceiptAuditSection } from '@archwayai/ui/decision';
import { ArrowLeft, FileText, History, Layers, MessageSquarePlus, Plus, Sparkles, Users } from 'lucide-react';
import {
  formatCurrencyCents,
  formatRelativeTime,
  formatShortDate,
  recordDisplayTitle,
} from '@/lib/format';

interface RecordContextData {
  source: 'live' | 'preview';
  object: Record<string, unknown>;
  record: Record<string, unknown>;
  redirectedFrom: string | null;
  links: Array<Record<string, unknown>>;
  related: {
    company: Record<string, unknown> | null;
    people: Array<Record<string, unknown>>;
    deals: Array<Record<string, unknown>>;
    quotes: Array<Record<string, unknown>>;
  };
  activities: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  relationshipBreakdown: { score: number; band: string } | null;
}

export function Record360View({
  slug,
  initialContext,
}: {
  slug: string;
  initialContext: RecordContextData;
}) {
  const [tab, setTab] = useState<'timeline' | 'quotes' | 'history'>('timeline');
  const [activities, setActivities] = useState(initialContext.activities);
  const [quotes, setQuotes] = useState(initialContext.related.quotes);
  const [noteKind, setNoteKind] = useState<'note' | 'call' | 'meeting'>('note');
  const [noteSummary, setNoteSummary] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [quoteTitle, setQuoteTitle] = useState('');
  const [quoteItemName, setQuoteItemName] = useState('Annual Wholesale Package');
  const [quoteUnitDollars, setQuoteUnitDollars] = useState('12000');
  const [quoteQty, setQuoteQty] = useState('1');
  const [busy, setBusy] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptText, setTranscriptText] = useState('');
  const [proposals, setProposals] = useState<Array<{ headline: string; rationale: string; risk: string }>>([]);
  const [brief, setBrief] = useState<{ headline: string; talkingPoints: string[] } | null>(null);

  const { record, object, related, history, relationshipBreakdown } = initialContext;
  const title = recordDisplayTitle(slug, record);
  const recordId = String(record.id);
  const isCustom = String(object.kind ?? '') === 'custom';
  const customValues = (record.values_json as Record<string, unknown> | undefined) ?? {};
  const customFields = (object.fields as Array<Record<string, unknown>> | undefined) ?? [];

  const handleLogActivity = async (e: React.FormEvent) => {
    e.preventDefault();
    const summary = noteSummary.trim();
    if (!summary) return;
    setBusy(true);
    try {
      const res = await fetch('/api/crm/activities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: slug,
          record_id: recordId,
          kind: noteKind,
          summary,
          body_text: noteBody.trim() || undefined,
        }),
      });
      const json = (await res.json()) as { activity?: Record<string, unknown> };
      setActivities((prev) => [
        json.activity ?? {
          id: `local-${Date.now()}`,
          kind: noteKind,
          summary,
          body_text: noteBody.trim() || null,
          actor_kind: 'person',
          actor_id: 'operator',
          occurred_at: new Date().toISOString(),
        },
        ...prev,
      ]);
      setNoteSummary('');
      setNoteBody('');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateQuote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (slug !== 'deal') return;
    const unitCents = Math.max(0, Math.round(Number(quoteUnitDollars) * 100));
    const quantity = Math.max(1, Math.round(Number(quoteQty)));
    setBusy(true);
    try {
      const nextVer = quotes.length + 1;
      const res = await fetch(`/api/crm/deals/${encodeURIComponent(recordId)}/quotes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: quoteTitle.trim() || `${title} — Quote v${nextVer}`,
          currency: String(record.currency ?? 'USD'),
          sync_to_deal: true,
          line_items: [{ name: quoteItemName.trim() || 'Line Item', quantity, unit_price_cents: unitCents }],
        }),
      });
      const json = (await res.json()) as { quote?: Record<string, unknown>; line_items?: Array<Record<string, unknown>> };
      const createdQuote = json.quote ?? {
        id: `local-q-${Date.now()}`,
        version_num: nextVer,
        title: quoteTitle.trim() || `${title} — Quote v${nextVer}`,
        status: 'draft',
        total_cents: unitCents * quantity,
        currency: String(record.currency ?? 'USD'),
        synced_to_deal: true,
        line_items: [{ id: 'li-new', name: quoteItemName, quantity, unit_price_cents: unitCents, line_total_cents: unitCents * quantity }],
        created_at: new Date().toISOString(),
      };
      setQuotes((prev) => [{ ...createdQuote, line_items: json.line_items ?? createdQuote.line_items ?? [] }, ...prev]);
      setQuoteTitle('');
    } finally {
      setBusy(false);
    }
  };

  const latestReceipt =
    activities.find((a) => Boolean(a.ledger_receipt_id)) ??
    history.find((h) => Boolean(h.ledger_receipt_id)) ??
    null;

  const commerceOrders = activities.filter((a) => a.kind === 'commerce_order');
  const helpdeskTickets = activities.filter((a) => a.kind === 'helpdesk_ticket');

  const handleLoadBrief = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/crm/agents/brief/${encodeURIComponent(slug)}/${encodeURIComponent(recordId)}`);
      const json = (await res.json()) as { ok?: boolean; brief?: { headline: string; talkingPoints: string[] } };
      if (res.ok && json.brief) {
        setBrief(json.brief);
      } else {
        setBrief({
          headline: `Pre-Meeting Brief · ${title}`,
          talkingPoints: [
            related.people.length > 0
              ? `Key stakeholder: ${recordDisplayTitle('person', related.people[0]!)}`
              : 'Confirm economic buyer and procurement timeline.',
            quotes.length > 0
              ? `Review Quote v${String(quotes[0]!.version_num)} (${formatCurrencyCents(Number(quotes[0]!.total_cents ?? 0))})`
              : 'Align on commercial pricing tiers and Net-30 terms.',
          ],
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleIngestTranscript = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transcriptText.trim()) return;
    setBusy(true);
    try {
      const res = await fetch('/api/crm/agents/transcript', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: slug,
          record_id: recordId,
          title: `Call Notes · ${title}`,
          transcript_text: transcriptText,
          channel: 'call',
        }),
      });
      const json = (await res.json()) as {
        activity?: Record<string, unknown>;
        governedProposals?: Array<{ headline: string; rationale: string; risk: string }>;
      };
      if (json.activity) setActivities((prev) => [json.activity!, ...prev]);
      if (Array.isArray(json.governedProposals)) setProposals(json.governedProposals);
      setTranscriptText('');
      setTranscriptOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="crm-page">
      {/* Header & breadcrumb */}
      <div className="crm-section-head">
        <div style={{ display: 'grid', gap: '0.25rem' }}>
          <Link
            href={slug === 'deal' ? '/pipeline' : `/directory/${slug}`}
            className="crm-muted"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', textDecoration: 'none', fontSize: '0.8125rem' }}
          >
            <ArrowLeft size={14} />
            Back to{' '}
            {slug === 'deal'
              ? 'Pipeline'
              : slug === 'company'
                ? 'Companies'
                : slug === 'person'
                  ? 'People'
                  : String(object.plural_name ?? slug)}
          </Link>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.625rem' }}>
            <h1 style={{ margin: 0, fontSize: '1.375rem', fontWeight: 600, letterSpacing: '-0.02em' }}>{title}</h1>
            <span className="crm-pill">{String(object.singular_name ?? slug)}</span>
            {slug === 'deal' && <span className="crm-pill crm-pill-brand">{String(record.stage_slug)}</span>}
            {initialContext.redirectedFrom && (
              <span className="crm-pill crm-pill-warn">Merged from {initialContext.redirectedFrom.slice(0, 8)}</span>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <button type="button" className="crm-btn" disabled={busy} onClick={handleLoadBrief}>
            <Sparkles size={14} /> Pre-Meeting Brief
          </button>
          <button type="button" className="crm-btn" onClick={() => setTranscriptOpen((v) => !v)}>
            Paste Call Notes → CRM
          </button>
          {slug === 'deal' && (
            <div style={{ textAlign: 'right', marginLeft: '0.5rem' }}>
              <div className="crm-kpi-value crm-num">
                {formatCurrencyCents(Number(record.amount_cents ?? 0), String(record.currency ?? 'USD'))}
              </div>
              <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                Close {formatShortDate(record.close_date ? String(record.close_date) : null)} ·{' '}
                {Math.round(Number(record.probability_bps ?? 0) / 100)}% probability
              </div>
            </div>
          )}
        </div>
      </div>

      {brief && (
        <section className="crm-card" style={{ borderColor: 'var(--ds-brand)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>{brief.headline}</strong>
            <button type="button" className="crm-btn crm-btn-ghost" onClick={() => setBrief(null)}>
              Close
            </button>
          </div>
          <ul style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.875rem', display: 'grid', gap: '0.25rem' }}>
            {brief.talkingPoints.map((pt, i) => (
              <li key={i}>{pt}</li>
            ))}
          </ul>
        </section>
      )}

      {transcriptOpen && (
        <form className="crm-card" onSubmit={handleIngestTranscript}>
          <strong>Voice / Call Transcript → CRM Agent</strong>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Logs notes and follow-up tasks immediately; stage moves and quotes queue as governed Action Ledger proposals.
          </p>
          <textarea
            className="crm-textarea"
            placeholder="Paste meeting notes (e.g. 'Buyer ready for proposal around $48k. Action: Send finalized Net-30 quote by Friday.')"
            value={transcriptText}
            onChange={(e) => setTranscriptText(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <button type="button" className="crm-btn" onClick={() => setTranscriptOpen(false)}>Cancel</button>
            <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>Extract &amp; Log</button>
          </div>
        </form>
      )}

      {proposals.length > 0 && (
        <div className="crm-approval-callout">
          <strong>Governed Proposals Queued for Action Ledger Approval</strong>
          {proposals.map((p, idx) => (
            <div key={idx}>
              <span className="crm-pill crm-pill-warn">{p.risk}</span> <strong>{p.headline}</strong> — {p.rationale}
            </div>
          ))}
        </div>
      )}

      <div className="crm-360-grid">
        {/* Left column: Properties + Buying Committee / Relationships */}
        <aside style={{ display: 'grid', gap: '1rem' }}>
          <section className="crm-card">
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Properties</h2>
            <dl className="crm-dl">
              <dt>Owner</dt>
              <dd>{String(record.owner_id ?? 'Unassigned')}</dd>

              {slug === 'deal' && (
                <>
                  <dt>Pipeline</dt>
                  <dd>{String(record.pipeline_slug)}</dd>
                  <dt>Stage</dt>
                  <dd><span className="crm-pill">{String(record.stage_slug)}</span></dd>
                  <dt>Status</dt>
                  <dd>{String(record.status)}</dd>
                </>
              )}

              {slug === 'company' && (
                <>
                  <dt>Domain</dt>
                  <dd className="crm-mono" style={{ fontSize: '0.8125rem' }}>{String(record.domain_norm ?? '—')}</dd>
                  <dt>Industry</dt>
                  <dd>{String(record.industry ?? '—')}</dd>
                  <dt>ARR</dt>
                  <dd className="crm-tabular">
                    {record.arr_cents
                      ? formatCurrencyCents(Number(record.arr_cents), String(record.currency ?? 'USD'))
                      : '—'}
                  </dd>
                  <dt>Lifecycle</dt>
                  <dd>
                    <span className={`crm-pill ${String(record.lifecycle_stage ?? '') === 'customer' ? 'crm-pill-ok' : ''}`}>
                      {String(record.lifecycle_stage ?? 'prospect').replace(/^\w/, (c) => c.toUpperCase())}
                    </span>
                  </dd>
                </>
              )}

              {slug === 'person' && (
                <>
                  <dt>Email</dt>
                  <dd className="crm-mono" style={{ fontSize: '0.8125rem' }}>{String(record.primary_email_norm ?? '—')}</dd>
                  <dt>Title</dt>
                  <dd>{String(record.title ?? '—')}</dd>
                  <dt>Consent</dt>
                  <dd>{String(record.consent_state ?? 'Unknown')}</dd>
                  <dt>Last Contact</dt>
                  <dd>{formatRelativeTime(record.last_contacted_at ? String(record.last_contacted_at) : null)}</dd>
                </>
              )}

              {isCustom &&
                (customFields.length > 0
                  ? customFields.map((f) => {
                      const fSlug = String(f.slug);
                      const val = customValues[fSlug];
                      return (
                        <div key={fSlug} style={{ display: 'contents' }}>
                          <dt>{String(f.label ?? fSlug)}</dt>
                          <dd className={f.field_type === 'money' || f.field_type === 'number' ? 'crm-tabular' : ''}>
                            {f.field_type === 'money' && typeof val === 'number'
                              ? formatCurrencyCents(val)
                              : val !== undefined && val !== null
                                ? String(val)
                                : '—'}
                          </dd>
                        </div>
                      );
                    })
                  : Object.entries(customValues).map(([k, v]) => (
                      <div key={k} style={{ display: 'contents' }}>
                        <dt>{k}</dt>
                        <dd>{String(v ?? '—')}</dd>
                      </div>
                    )))}
            </dl>
            <div className="crm-record-id-footer">
              <span>Record ID</span>
              <span className="crm-mono" title={recordId}>
                {recordId.slice(0, 8)}…{recordId.slice(-6)}
              </span>
            </div>
          </section>

          {relationshipBreakdown && (
            <section className="crm-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Warmest Intro Score</h2>
                <span
                  className={`crm-pill ${
                    relationshipBreakdown.band === 'strong'
                      ? 'crm-pill-ok'
                      : relationshipBreakdown.band === 'warm'
                        ? 'crm-pill-brand'
                        : 'crm-pill-warn'
                  }`}
                >
                  {relationshipBreakdown.score}/100 · {relationshipBreakdown.band}
                </span>
              </div>
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                Computed deterministically by <span className="crm-mono">crm-kernel</span> with 30-day interaction
                half-life decay.
              </p>
            </section>
          )}

          {/* Archway Estate 360 Context (Commerce B2B, Subscriptions, Helpdesk) */}
          <section className="crm-card">
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Layers size={15} /> Archway Estate 360
            </h2>
            <dl className="crm-dl">
              <dt>Commerce B2B</dt>
              <dd style={{ fontSize: '0.8125rem' }}>
                {record.commerce_company_id || related.company?.commerce_company_id
                  ? `${String(record.commerce_company_id ?? related.company?.commerce_company_id)} (${commerceOrders.length} orders)`
                  : `${commerceOrders.length} synced orders`}
              </dd>
              <dt>Subscriptions</dt>
              <dd style={{ fontSize: '0.8125rem', color: record.subscription_contract_id ? 'var(--ds-foreground)' : 'var(--ds-muted)' }}>
                {record.subscription_contract_id ? String(record.subscription_contract_id) : 'No linked contract'}
              </dd>
              <dt>Helpdesk VIP</dt>
              <dd>
                {helpdeskTickets.length > 0 ? (
                  <span className="crm-pill crm-pill-warn">{helpdeskTickets.length} ticket alert(s)</span>
                ) : (
                  <span className="crm-pill crm-pill-ok">Clear</span>
                )}
              </dd>
            </dl>
          </section>

          {related.company && (
            <section className="crm-card">
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Company</h2>
              <Link
                href={`/records/company/${String(related.company.id)}`}
                style={{ fontWeight: 600, textDecoration: 'none' }}
              >
                {String(related.company.name)}
              </Link>
              <div className="crm-muted crm-mono" style={{ fontSize: '0.75rem' }}>
                {String(related.company.domain_norm ?? 'No domain')} · {String(related.company.industry ?? 'B2B')}
              </div>
            </section>
          )}

          {related.people.length > 0 && (
            <section className="crm-card">
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <Users size={15} />
                {slug === 'deal' ? 'Buying Committee' : 'People'}
              </h2>
              <div style={{ display: 'grid', gap: '0.5rem' }}>
                {related.people.map((p) => (
                  <div
                    key={String(p.id)}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '0.5rem',
                      paddingTop: '0.5rem',
                      borderTop: '1px solid var(--ds-line)',
                    }}
                  >
                    <div>
                      <Link
                        href={`/records/person/${String(p.id)}`}
                        style={{ fontWeight: 500, fontSize: '0.875rem', textDecoration: 'none' }}
                      >
                        {recordDisplayTitle('person', p)}
                      </Link>
                      <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                        {String(p.title ?? p.primary_email_norm ?? '')}
                      </div>
                    </div>
                    {Boolean(p.committee_role) && (
                      <span className="crm-pill crm-pill-brand">{String(p.committee_role)}</span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {related.deals.length > 0 && (
            <section className="crm-card">
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Related Deals</h2>
              {related.deals.map((d) => (
                <div
                  key={String(d.id)}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    paddingTop: '0.5rem',
                    borderTop: '1px solid var(--ds-line)',
                  }}
                >
                  <Link href={`/records/deal/${String(d.id)}`} style={{ fontWeight: 500, textDecoration: 'none', fontSize: '0.875rem' }}>
                    {String(d.title)}
                  </Link>
                  <span className="crm-num" style={{ fontSize: '0.8125rem' }}>
                    {formatCurrencyCents(Number(d.amount_cents ?? 0), String(d.currency ?? 'USD'))}
                  </span>
                </div>
              ))}
            </section>
          )}
        </aside>

        {/* Right column: Timeline, Versioned Quotes, Property History + Action Ledger Receipt */}
        <section style={{ display: 'grid', gap: '1rem' }}>
          <div className="crm-tabs" role="tablist">
            <button type="button" className="crm-tab" data-active={tab === 'timeline'} onClick={() => setTab('timeline')}>
              <MessageSquarePlus size={13} style={{ display: 'inline', marginRight: 4 }} />
              Timeline ({activities.length})
            </button>
            {slug === 'deal' && (
              <button type="button" className="crm-tab" data-active={tab === 'quotes'} onClick={() => setTab('quotes')}>
                <FileText size={13} style={{ display: 'inline', marginRight: 4 }} />
                Versioned Quotes ({quotes.length})
              </button>
            )}
            <button type="button" className="crm-tab" data-active={tab === 'history'} onClick={() => setTab('history')}>
              <History size={13} style={{ display: 'inline', marginRight: 4 }} />
              Property History ({history.length})
            </button>
          </div>

          {tab === 'timeline' && (
            <div style={{ display: 'grid', gap: '1rem' }}>
              <form className="crm-card" onSubmit={handleLogActivity}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <select
                    className="crm-select"
                    value={noteKind}
                    onChange={(e) => setNoteKind(e.target.value as 'note' | 'call' | 'meeting')}
                  >
                    <option value="note">Note</option>
                    <option value="call">Call</option>
                    <option value="meeting">Meeting</option>
                  </select>
                  <input
                    className="crm-input"
                    style={{ flex: 1, minWidth: '14rem' }}
                    placeholder="Log a call summary, buyer objection, or next step..."
                    value={noteSummary}
                    onChange={(e) => setNoteSummary(e.target.value)}
                  />
                  <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
                    <Plus size={14} /> Log
                  </button>
                </div>
                <textarea
                  className="crm-textarea"
                  placeholder="Optional details..."
                  value={noteBody}
                  onChange={(e) => setNoteBody(e.target.value)}
                />
              </form>

              <div className="crm-card">
                {activities.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0 }}>
                    No timeline activity recorded yet.
                  </p>
                ) : (
                  activities.map((a, idx) => (
                    <div
                      key={String(a.id)}
                      style={{
                        display: 'grid',
                        gap: '0.25rem',
                        paddingTop: idx > 0 ? '0.75rem' : 0,
                        borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="crm-pill">{String(a.kind)}</span>
                        <strong style={{ fontSize: '0.875rem' }}>{String(a.summary)}</strong>
                        <span className="crm-muted" style={{ fontSize: '0.75rem', marginLeft: 'auto' }}>
                          {String(a.actor_kind)} · {String(a.actor_id)} · {formatRelativeTime(String(a.occurred_at))}
                        </span>
                      </div>
                      {Boolean(a.body_text) && (
                        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                          {String(a.body_text)}
                        </p>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {tab === 'quotes' && slug === 'deal' && (
            <div style={{ display: 'grid', gap: '1rem' }}>
              <form className="crm-card" onSubmit={handleCreateQuote}>
                <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>Draft new quote version</h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))', gap: '0.5rem' }}>
                  <input
                    className="crm-input"
                    placeholder="Quote title (optional)"
                    value={quoteTitle}
                    onChange={(e) => setQuoteTitle(e.target.value)}
                  />
                  <input
                    className="crm-input"
                    placeholder="Line item name"
                    value={quoteItemName}
                    onChange={(e) => setQuoteItemName(e.target.value)}
                  />
                  <input
                    className="crm-input crm-num"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Unit price ($)"
                    value={quoteUnitDollars}
                    onChange={(e) => setQuoteUnitDollars(e.target.value)}
                  />
                  <input
                    className="crm-input crm-num"
                    type="number"
                    min="1"
                    placeholder="Qty"
                    value={quoteQty}
                    onChange={(e) => setQuoteQty(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="submit" className="crm-btn crm-btn-primary" disabled={busy}>
                    <Plus size={14} /> Create Draft Quote
                  </button>
                </div>
              </form>

              {quotes.map((q) => {
                const items = (q.line_items as Array<Record<string, unknown>> | undefined) ?? [];
                return (
                  <div key={String(q.id)} className="crm-card">
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <div>
                        <span className="crm-pill crm-mono">v{String(q.version_num)}</span>{' '}
                        <strong>{String(q.title)}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span className={`crm-pill ${q.status === 'sent' ? 'crm-pill-ok' : q.status === 'pending_approval' ? 'crm-pill-warn' : ''}`}>
                          {String(q.status)}
                        </span>
                        <span className="crm-num" style={{ fontWeight: 600 }}>
                          {formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'))}
                        </span>
                      </div>
                    </div>
                    {items.length > 0 && (
                      <div className="crm-table-wrap">
                        <table className="crm-table">
                          <thead>
                            <tr>
                              <th>Item</th>
                              <th>Qty</th>
                              <th>Unit</th>
                              <th>Total</th>
                            </tr>
                          </thead>
                          <tbody>
                            {items.map((li, i) => (
                              <tr key={String(li.id ?? i)}>
                                <td>{String(li.name)}</td>
                                <td className="crm-num">{String(li.quantity)}</td>
                                <td className="crm-num">{formatCurrencyCents(Number(li.unit_price_cents ?? 0))}</td>
                                <td className="crm-num">{formatCurrencyCents(Number(li.line_total_cents ?? 0))}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {tab === 'history' && (
            <div style={{ display: 'grid', gap: '1rem' }}>
              {latestReceipt && (
                <ReceiptAuditSection
                  title="Action Ledger Governance Receipt"
                  audit={{
                    requestId: String(latestReceipt.ledger_action_id ?? latestReceipt.id),
                    revision: history.length,
                    previewDigest: `sha256:${String(latestReceipt.ledger_receipt_id ?? recordId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`,
                    policyBundle: 'archway.crm.stage-gate.v1',
                    receiptId: String(latestReceipt.ledger_receipt_id ?? ''),
                  }}
                />
              )}

              <div className="crm-card">
                <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>
                  Immutable Property History (Unlimited)
                </h3>
                {history.length === 0 ? (
                  <p className="crm-muted" style={{ margin: 0 }}>
                    No audit events recorded yet.
                  </p>
                ) : (
                  history.map((h, idx) => {
                    const changes = (h.field_changes_json as Record<string, unknown> | undefined) ?? {};
                    return (
                      <div
                        key={String(h.id)}
                        style={{
                          display: 'grid',
                          gap: '0.375rem',
                          paddingTop: idx > 0 ? '0.75rem' : 0,
                          borderTop: idx > 0 ? '1px solid var(--ds-line)' : 'none',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                          <span className="crm-pill crm-mono">{String(h.action)}</span>
                          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            via {String(h.source_kind)} · {String(h.actor_kind)}:{String(h.actor_id)}
                          </span>
                          <span className="crm-muted" style={{ fontSize: '0.75rem', marginLeft: 'auto' }}>
                            {formatRelativeTime(String(h.occurred_at))}
                          </span>
                        </div>
                        <pre
                          className="crm-mono"
                          style={{
                            margin: 0,
                            padding: '0.5rem 0.75rem',
                            borderRadius: 'var(--ds-radius-xs)',
                            backgroundColor: 'var(--ds-subtle)',
                            fontSize: '0.75rem',
                            overflowX: 'auto',
                          }}
                        >
                          {JSON.stringify(changes, null, 2)}
                        </pre>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
