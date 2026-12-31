'use client';

import { channelDestination, channelLabel } from './slack-channel';

import { Button, Checkbox, Disclosure } from '@archwayai/ui/ui';

import { SidePanel } from '@archwayai/ui/ui';
import { useSettingsReview } from './SettingsReview';
import { useId, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CalendarClock } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { AgentAnswer, asObject, asText, crmRequest, sanitizeCitationHref, type JsonObject } from '@/components/RevenueAgentDrawer';
import {
  CARD,
  LIST,
  PanelHeading,
  PanelStatus,
  ROW,
  SPREAD_ROW,
  WRAP_PILL,
  WRAP_ROW,
  asId,
  asRows,
  useCrmAction,
  useCrmLoad,
} from '@/components/KnowledgeSkillsPanel';
import { formatBookingSlot, formatHumanLabel, formatRelativeTime } from '@/lib/format';

export function formatAttendeeWarmthBadge(band?: string | null): string {
  return !band || band === 'unknown' ? 'Warmth unknown' : `${formatHumanLabel(band)} warmth`;
}

export function formatPrepCorrectionCount(corrections?: unknown[]): string {
  const count = corrections?.length ?? 0;
  return count === 0 ? 'No corrections yet' : `${count} correction${count === 1 ? '' : 's'}`;
}

interface MeetingPrep {
  id: string;
  bookingId: string;
  title: string;
  brief: string;
  attendees: Array<{ name: string; band: string }>;
  risks: string[];
  talkingPoints: string[];
  sources: Array<{ label: string; href: string }>;
  corrections: unknown[];
  generatedAt: string;
}

const list = (...values: unknown[]): unknown[] => values.find((v): v is unknown[] => Array.isArray(v)) ?? [];

/** Reads lists whose entries are either plain strings or objects with a text field. */
function textList(values: unknown[]): string[] {
  return values.map((v) => {
    const row = asObject(v);
    return asText(v, row.label, row.text, row.title, row.message);
  }).filter(Boolean);
}

export function parseMeetingPrep(value: unknown): MeetingPrep {
  const row = asObject(value);
  return {
    id: asId(row.id, row.prep_id),
    bookingId: asId(row.booking_id),
    title: asText(row.title, row.meeting_title) || 'Meeting prep',
    brief: asText(row.brief_markdown, row.prep_markdown, row.brief),
    attendees: asRows(row.attendees, row.attendees_json).map((a) => ({
      name: asText(a.name, a.display_name, a.email) || 'Unnamed attendee',
      band: asText(a.warmth_band, a.band, a.warmth).toLowerCase(),
    })),
    risks: textList(list(row.risk_flags, row.risk_flags_json)),
    talkingPoints: textList(list(row.talking_points, row.talking_points_json)),
    sources: list(row.sources, row.sources_json, row.kb_sources, row.kb_sources_json, row.citations, row.citations_json).flatMap((s) => {
      const source = asObject(s);
      const href = asText(source.href, source.url);
      const label = asText(s, source.label, source.title, source.path) || href;
      return label ? [{ label, href }] : [];
    }),
    corrections: list(row.user_corrections_json, row.corrections, row.corrections_json),
    generatedAt: asText(row.generated_at, row.updated_at, row.created_at),
  };
}

function parsePreps(json: JsonObject): MeetingPrep[] {
  return list(json.preps, json.items, json.prep ? [json.prep] : undefined).map(parseMeetingPrep).filter((p) => p.id);
}

export function bookingRecord(booking: JsonObject) {
  const deal = asId(booking.deal_id).trim();
  if (deal) return { object_slug: 'deal', record_id: deal };
  const person = asId(booking.person_id).trim();
  return person ? { object_slug: 'person', record_id: person } : null;
}

const COMPACT_BOOKINGS = 3;

export interface MeetingPrepPanelProps {
  companyName?: string;
  bookings?: Array<Record<string, unknown>>;
  bookingId?: string;
  objectSlug?: string;
  recordId?: string;
  compact?: boolean;
  initialPreps?: Array<Record<string, unknown>>;
}

export function MeetingPrepPanel({ companyName, bookings = [], bookingId, objectSlug, recordId, compact = false, initialPreps }: MeetingPrepPanelProps) {
  const record = objectSlug && recordId ? { object_slug: objectSlug, record_id: recordId } : null;
  const initialJson = useMemo(
    () => (Array.isArray(initialPreps) ? ({ preps: initialPreps } as JsonObject) : null),
    [initialPreps],
  );
  const { data: preps, setData: setPreps, loadError, reload } = useCrmLoad(
    `meetings/prep${record ? `?${new URLSearchParams(record)}` : ''}`,
    parsePreps,
    { initialJson },
  );
  const { busy, error, notice, run } = useCrmAction();
  const [panelOpen, setPanelOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(compact);
  const [transcriptText, setTranscriptText] = useState('');
  const [transcriptTitle, setTranscriptTitle] = useState('');
  const { review, dialog } = useSettingsReview();
  const briefSelectId = useId();
  const transcriptAreaId = useId();

  const upcoming = bookings.map((b) => ({ row: b, id: asId(b.id) })).filter((b) => b.id);
  const current = bookingId ? preps?.find(prep => prep.bookingId === bookingId)
    : preps?.find(prep => prep.id === openId) ?? preps?.[0];
  const prepOptions = useMemo<CrmSelectOption[]>(
    () =>
      (preps ?? []).map((p) => ({
        value: p.id,
        label: p.title,
        hint: p.generatedAt ? formatRelativeTime(p.generatedAt) : undefined,
      })),
    [preps],
  );

  const generate = (key: string, body: JsonObject) =>
    run(key, async () => {
      const json = await crmRequest('meetings/prep', 'POST', body);
      const prep = parseMeetingPrep(json.prep ?? json);
      if (!prep.id) throw new Error('The server did not return a meeting brief. Try again.');
      setPreps((prev) => [prep, ...(prev ?? []).filter((p) => p.id !== prep.id)]);
      setOpenId(prep.id);
      return 'Meeting brief ready.';
    });

  const correct = (prep: MeetingPrep, correction: string) =>
    run(`correct:${prep.id}`, async () => {
      const json = await crmRequest(`meetings/prep/${encodeURIComponent(prep.id)}/correction`, 'PATCH', { correction });
      const returned = parseMeetingPrep(json.prep);
      const next = returned.id ? returned : { ...prep, corrections: [...prep.corrections, { correction }] };
      setPreps((prev) => prev?.map((p) => (p.id === prep.id ? next : p)) ?? prev);
      return 'Correction saved for future preps.';
    });

  const sendToSlack = (prep: MeetingPrep) =>
    run(`slack:${prep.id}`, async () => {
      const connection = asObject((await crmRequest('integrations/slack')).connection);
      const channel = asText(connection.meeting_prep_channel_id, connection.default_channel_id);
      if (!channel) throw new Error('Check the Slack channel in Mail and services before sending.');
      if (!await review('Send to Slack')([
        'Send the brief to Slack?', 'Send the meeting brief to '+channelDestination(channel)+'. It includes the following details.', 'Meeting · '+prep.title,
        ...(companyName ? ['Company · '+companyName] : []),
        'Attendees · '+(prep.attendees.map(a=>a.name).join(', ') || 'Not listed'),
        'Brief · '+prep.brief, ...prep.talkingPoints.map(point=>'Talking point · '+point),
        ...prep.risks.map(risk=>'Risk · '+risk),
      ].join('\n'))) return 'Send cancelled.';
      const result = await crmRequest(`integrations/slack/meeting-prep/${encodeURIComponent(prep.id)}/send`, 'POST', {});
      const delivery = asObject(result.delivery);
      if (delivery.status === 'simulated') return 'Preview only. No message was sent.';
      if (delivery.status !== 'sent') throw new Error('Could not confirm delivery. Check the channel before sending again.');
      return 'Brief sent to ' + channelLabel(asText(delivery.channel_id) || channel) + '.';
    });

  const submitTranscript = async (e: FormEvent) => {
    e.preventDefault();
    if (!record || !transcriptText.trim()) return;
    const ok = await run('transcript', async () => {
      await crmRequest('agents/transcript', 'POST', {
        object_slug: record.object_slug,
        record_id: record.record_id,
        call_title: transcriptTitle.trim() || 'Discovery Call Transcript',
        transcript_text: transcriptText.trim(),
      });
      return 'Call transcript analyzed for MEDDPICC signals and follow-up actions.';
    });
    if (ok) {
      setTranscriptText('');
      setTranscriptTitle('');
      setTranscriptOpen(compact);
    }
  };

  const content = (
    <section className="crm-card" style={compact ? {...CARD, padding: 0, border: 0} : CARD} aria-label="Meeting prep" aria-busy={busy !== null}>
      {dialog}
      {!compact && (
        <PanelHeading icon={<CalendarClock size={16} aria-hidden="true" />} title="Meeting preparation">
          {record && (
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null} onClick={() => setTranscriptOpen((prev) => !prev)}>
                 {transcriptOpen ? 'Hide transcript' : 'Paste transcript'}
              </button>
              <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null || !preps} onClick={() => void generate('record', record)}>
                 {busy === 'record' ? 'Preparing...' : 'Prepare brief'}
              </button>
            </div>
          )}
        </PanelHeading>
      )}
      <PanelStatus loading={!preps} loadError={loadError} onReload={() => void reload()} error={error} notice={compact && current && notice === 'Meeting brief ready.' ? '' : notice} />

      {preps && preps.length > (compact ? 0 : 1) && !bookingId && (
        <div className="crm-form-field">
          <label htmlFor={briefSelectId} className="crm-form-label">Meeting</label>
          <CrmSelect
            id={briefSelectId}
            ariaLabel="Meeting brief"
            value={current?.id ?? ''}
            options={prepOptions}
            style={{ width: '100%' }}
            onChange={setOpenId}
          />
          {compact && current && <small className="crm-dim">{current.attendees.map(a=>a.name).join(' and ')}</small>}
        </div>
      )}

      {transcriptOpen && record && (
        <form id={transcriptAreaId+"-form"} onSubmit={(e) => void submitTranscript(e)} className={compact?"crm-setting-stack":"crm-form-panel"}>
          <div className="crm-form-field">
            <label htmlFor={transcriptAreaId} className="crm-form-label">Transcript or notes</label>
            <textarea
              id={transcriptAreaId}
              className="crm-textarea"
              style={{ minHeight: '5rem' }}
              placeholder="Paste the transcript or your notes"
              value={transcriptText}
              onChange={(e) => setTranscriptText(e.target.value)}
            />
          </div>
          {!compact && <>
          <div className="crm-form-field">
            <label htmlFor={`${transcriptAreaId}-title`} className="crm-form-label">Call title (optional)</label>
            <input
              id={`${transcriptAreaId}-title`}
              className="crm-input"
              placeholder="Discovery Call Transcript"
              value={transcriptTitle}
              onChange={(e) => setTranscriptTitle(e.target.value)}
            />
          </div>
          <div className="crm-setting-stack">
            <span className="crm-dim">Extracts pain, budget, champion, and next steps into record memory.</span>
            <button type="submit" form={transcriptAreaId+"-form"} className="crm-btn" disabled={busy !== null || !transcriptText.trim()}>
               {busy === 'transcript' ? 'Analyzing...' : 'Extract call notes'}
            </button>
          </div>
          </>}
        </form>
      )}

      {upcoming.length > 0 && preps && (
        <ul style={LIST} aria-label="Upcoming meetings">
          {(compact ? upcoming.slice(0, COMPACT_BOOKINGS) : upcoming).map(({ row, id }) => {
            const slot = formatBookingSlot(asText(row.slot_start_at) || null);
            const guest = asText(row.guest_name, row.guest_email_norm) || 'Guest';
            const existing = preps.find((p) => p.bookingId === id);
            const linked = bookingRecord(row);
            const onOpen = existing
              ? () => setOpenId(existing.id)
              : linked && (() => void generate(id, { booking_id: id, ...linked }));
            return (
              <li key={id} style={{ ...ROW, ...SPREAD_ROW }}>
                <div style={{ flex: '1 1 10rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '0.875rem' }}>{[guest, asText(row.company_name)].filter(Boolean).join(' · ')}</strong>
                  {slot.day && <div className="crm-dim">{slot.day} · {slot.time} UTC</div>}
                </div>
                {!onOpen ? (
                  <span className="crm-dim">Link a deal or person to prepare a brief.</span>
                ) : (!bookingId || !existing) && <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  aria-label={`${existing ? 'Open' : 'Prepare'} brief for ${guest}`}
                  disabled={busy !== null}
                  onClick={onOpen}
                >
                  {busy === id ? 'Preparing...' : existing ? 'Open brief' : 'Prepare brief'}
                </button>}
              </li>
            );
          })}
        </ul>
      )}

      {preps?.length === 0 && (
        <p className="crm-muted" style={{ margin: 0, fontSize: compact ? '0.8125rem' : undefined }}>
          {upcoming.length > 0 || record
            ? 'Review contacts, open quotes and risks before your next call.'
            : 'No meeting briefs yet.'}
        </p>
      )}
      {current && (
        <MeetingPrepBrief
          key={current.id}
          compact={compact && !!record}
          prep={current}
          busy={busy}
          onCorrect={(text) => correct(current, text)}
          onSendSlack={() => sendToSlack(current)}
        />
      )}
      {compact && record && <>
          <div className="crm-setting-stack">
            <small className="crm-dim">Saves extracted notes to record memory.</small>
            <button type="submit" form={transcriptAreaId+"-form"} className="crm-btn" disabled={busy !== null || !transcriptText.trim()}>
               {busy === 'transcript' ? 'Analyzing...' : 'Extract call notes'}
            </button>
          </div>
          {current && <>
            <button className="crm-btn" disabled={busy!==null} onClick={()=>void sendToSlack(current)}>Send to Slack</button>
          </>}
        <Disclosure summary="More" openOnError>
          {current && <>
            {current.attendees.map((a,i)=><p key={i}>{a.name}, {formatAttendeeWarmthBadge(a.band)}</p>)}
          </>}
          <div className="crm-form-field">
            <label htmlFor={`${transcriptAreaId}-title`} className="crm-form-label">Call title (optional)</label>
            <input
              id={`${transcriptAreaId}-title`}
              className="crm-input"
              placeholder="Discovery Call Transcript"
              value={transcriptTitle}
              onChange={(e) => setTranscriptTitle(e.target.value)}
            />
          </div>
        </Disclosure>
      </>}
    </section>
  );
  if (!record || !compact) return content;
  return <>
    <button type="button" className="crm-btn crm-btn-sm" onClick={() => setPanelOpen(true)}>Meeting preparation</button>
    {panelOpen && <SidePanel title="Meeting preparation" onClose={() => { if (!busy) setPanelOpen(false); }}
      footer={<div className="crm-panel-buttons">
        <Button variant="ink" disabled={busy !== null || !preps} onClick={() => void generate('record', record)}>
          {busy === 'record' ? 'Preparing...' : 'Prepare brief'}
        </Button>
        <Button variant="secondary" disabled={busy !== null} onClick={() => setPanelOpen(false)}>Close</Button>
      </div>}>{content}</SidePanel>}
  </>;
}

export function MeetingPrepBrief({
  compact = false,
  prep,
  busy,
  onCorrect,
  onSendSlack,
}: {
  compact?: boolean;
  prep: MeetingPrep;
  busy: string | null;
  onCorrect: (correction: string) => Promise<boolean>;
  onSendSlack?: () => Promise<boolean>;
}) {
  const [correction, setCorrection] = useState('');
  const correctionId = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await onCorrect(correction.trim())) setCorrection('');
  };

  return (
    <article style={{ ...(compact ? {display:'grid'} : ROW), gap: '0.75rem' }} aria-label={prep.title}>
      {compact && prep.generatedAt && <span className="crm-dim">Prepared {formatRelativeTime(prep.generatedAt)}</span>}
      {!compact && <><div style={SPREAD_ROW}>
        <h3 style={{ margin: 0, minWidth: 0, fontSize: '0.9375rem', fontWeight: 600 }}>{prep.title}</h3>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
          {prep.generatedAt && <span className="crm-dim">Prepared {formatRelativeTime(prep.generatedAt)}</span>}
          {onSendSlack && (
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={busy !== null}
              onClick={() => void onSendSlack()}
            >
               {busy === `slack:${prep.id}` ? 'Sending...' : 'Send to Slack'}
            </button>
          )}
        </div>
      </div>

      {prep.attendees.length > 0 && (
        <div style={WRAP_ROW} role="group" aria-label="Attendees">
          <strong>Attendees</strong>
          {prep.attendees.map((a, i) => (
            <span key={i} className="crm-pill" style={WRAP_PILL}>
              {a.name}, {formatAttendeeWarmthBadge(a.band)}
            </span>
          ))}
        </div>
      )}
      </>}
      {prep.risks.length > 0 && (
        <div style={{display:"grid", gap:4}} role="group" aria-label="Risk flags">
          <strong className="crm-brief-label">Risk</strong>
          <span className="crm-muted">{prep.risks.join(" · ")}</span>
        </div>
      )}

      {prep.talkingPoints.length > 0 && (
        <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}>
          <legend className="crm-brief-label" style={{ padding: 0, marginBottom: '0.375rem' }}>Ask</legend>
          <div style={LIST}>
            {prep.talkingPoints.map((point, i) => (
              compact ? <span className="crm-muted" key={i}>{point}</span> : <label key={i} style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', fontSize: '0.875rem', cursor: 'pointer' }}>
                <Checkbox style={{ flexShrink: 0 }} />
                <span style={{ minWidth: 0 }}>{point}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {prep.brief && !prep.risks.includes(prep.brief) && <AgentAnswer markdown={prep.brief} />}

      {prep.sources.length > 0 && (
        <div style={WRAP_ROW} role="group" aria-label="Sources">
          {!compact && <strong>Sources</strong>}
          {prep.sources.map((s, i) =>
            // Only same-origin pages become links. Other sources keep their label.
            s.href && sanitizeCitationHref(s.href) === s.href ? (
              <Link key={i} href={s.href} className="crm-btn" style={{ width:"100%", textDecoration: 'none' }}>{s.label}</Link>
            ) : (
              <span key={i} className="crm-dim">{s.label}</span>
            ),
          )}
        </div>
      )}

      <details open={!compact}><summary className="crm-btn" style={{width:"100%"}}>Correct the brief</summary>
      <form onSubmit={(e) => void submit(e)} className="crm-form-panel">
        <div className="crm-form-field">
          <label htmlFor={correctionId} className="crm-form-label">Correction</label>
          <textarea
            id={correctionId}
            className="crm-textarea"
            style={{ minHeight: '3.75rem' }}
            placeholder="Priya is the economic buyer, not the champion"
            value={correction}
            onChange={(e) => setCorrection(e.target.value)}
          />
        </div>
        <div className="crm-form-footer">
          <span className="crm-dim">{formatPrepCorrectionCount(prep.corrections)}</span>
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !correction.trim()}>
            {busy === `correct:${prep.id}` ? 'Saving...' : 'Save correction'}
          </button>
        </div>
      </form></details>
    </article>
  );
}
