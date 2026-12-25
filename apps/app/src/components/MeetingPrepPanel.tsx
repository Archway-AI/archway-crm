'use client';

import { useId, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CalendarClock, FileText, Send, Sparkles } from 'lucide-react';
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

const WARMTH_TONES: Record<string, string> = { strong: 'crm-pill-ok', warm: 'crm-pill-ok', fading: 'crm-pill-warn', cold: 'crm-pill-danger' };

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
    corrections: list(row.corrections, row.corrections_json),
    generatedAt: asText(row.generated_at, row.updated_at, row.created_at),
  };
}

function parsePreps(json: JsonObject): MeetingPrep[] {
  return list(json.preps, json.items, json.prep ? [json.prep] : undefined).map(parseMeetingPrep).filter((p) => p.id);
}

const COMPACT_BOOKINGS = 3;

export interface MeetingPrepPanelProps {
  bookings?: Array<Record<string, unknown>>;
  objectSlug?: string;
  recordId?: string;
  compact?: boolean;
  initialPreps?: Array<Record<string, unknown>>;
}

export function MeetingPrepPanel({ bookings = [], objectSlug, recordId, compact = false, initialPreps }: MeetingPrepPanelProps) {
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
  const [openId, setOpenId] = useState<string | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptText, setTranscriptText] = useState('');
  const [transcriptTitle, setTranscriptTitle] = useState('');
  const briefSelectId = useId();
  const transcriptAreaId = useId();

  const upcoming = bookings.map((b) => ({ row: b, id: asId(b.id) })).filter((b) => b.id);
  const current = preps?.find((p) => p.id === openId) ?? preps?.[0];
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
      await crmRequest(`integrations/slack/meeting-prep/${encodeURIComponent(prep.id)}/send`, 'POST', {});
      return 'Sent Meeting Prep brief (with Viewed/Skipped site cues) to Slack.';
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
      setTranscriptOpen(false);
    }
  };

  return (
    <section className="crm-card" style={CARD} aria-label="Meeting prep" aria-busy={busy !== null}>
      {compact ? (
        <div style={SPREAD_ROW}>
          <h2
            style={{
              margin: 0,
              fontSize: '0.875rem',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.375rem',
            }}
          >
            <CalendarClock size={14} aria-hidden="true" /> Meeting Prep
          </h2>
          {record && (
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={busy !== null}
                onClick={() => setTranscriptOpen((prev) => !prev)}
              >
                <FileText size={12} aria-hidden="true" /> {transcriptOpen ? 'Hide transcript' : 'Paste transcript'}
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={busy !== null || !preps}
                onClick={() => void generate('record', record)}
              >
                <Sparkles size={12} aria-hidden="true" /> {busy === 'record' ? 'Preparing...' : 'Prepare brief'}
              </button>
            </div>
          )}
        </div>
      ) : (
        <PanelHeading icon={<CalendarClock size={16} aria-hidden="true" />} title="Meeting Prep">
          {record && (
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null} onClick={() => setTranscriptOpen((prev) => !prev)}>
                <FileText size={13} aria-hidden="true" /> {transcriptOpen ? 'Hide transcript' : 'Paste transcript'}
              </button>
              <button type="button" className="crm-btn crm-btn-sm" disabled={busy !== null || !preps} onClick={() => void generate('record', record)}>
                <Sparkles size={13} aria-hidden="true" /> {busy === 'record' ? 'Preparing...' : 'Prepare brief'}
              </button>
            </div>
          )}
        </PanelHeading>
      )}
      <PanelStatus loading={!preps} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />

      {transcriptOpen && record && (
        <form onSubmit={(e) => void submitTranscript(e)} className="crm-form-panel">
          <div className="crm-form-field">
            <label htmlFor={`${transcriptAreaId}-title`} className="crm-form-label">Call title (Zoom, Google Meet, or Teams)</label>
            <input
              id={`${transcriptAreaId}-title`}
              className="crm-input"
              placeholder="Q1 Technical Discovery & Pricing Walkthrough"
              value={transcriptTitle}
              onChange={(e) => setTranscriptTitle(e.target.value)}
            />
          </div>
          <div className="crm-form-field">
            <label htmlFor={transcriptAreaId} className="crm-form-label">Call transcript or raw notes</label>
            <textarea
              id={transcriptAreaId}
              className="crm-textarea"
              style={{ minHeight: '5rem' }}
              placeholder="Paste speaker-diarized Zoom, Meet, or Teams transcript to extract MEDDPICC cues and queue follow-up drafts..."
              value={transcriptText}
              onChange={(e) => setTranscriptText(e.target.value)}
            />
          </div>
          <div className="crm-form-footer">
            <span className="crm-dim">Extracts pain, budget, champion, and next steps into record memory.</span>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !transcriptText.trim()}>
              <Sparkles size={12} aria-hidden="true" /> {busy === 'transcript' ? 'Analyzing...' : 'Extract MEDDPICC & Log'}
            </button>
          </div>
        </form>
      )}

      {upcoming.length > 0 && preps && (
        <ul style={LIST} aria-label="Upcoming meetings">
          {(compact ? upcoming.slice(0, COMPACT_BOOKINGS) : upcoming).map(({ row, id }) => {
            const slot = formatBookingSlot(asText(row.slot_start_at) || null);
            const guest = asText(row.guest_name, row.guest_email_norm) || 'Guest';
            const existing = preps.find((p) => p.bookingId === id);
            return (
              <li key={id} style={{ ...ROW, ...SPREAD_ROW }}>
                <div style={{ flex: '1 1 10rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '0.875rem' }}>{[guest, asText(row.company_name)].filter(Boolean).join(' · ')}</strong>
                  {slot.day && <div className="crm-dim">{slot.day} · {slot.time} UTC</div>}
                </div>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  aria-label={`${existing ? 'Open' : 'Prepare'} brief for ${guest}`}
                  disabled={busy !== null}
                  onClick={() => (existing ? setOpenId(existing.id) : void generate(id, { booking_id: id }))}
                >
                  {busy === id ? 'Preparing...' : existing ? 'Open brief' : 'Prepare brief'}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {preps && preps.length > 1 && !compact && (
        <div className="crm-form-field">
          <label htmlFor={briefSelectId} className="crm-form-label">Brief</label>
          <CrmSelect
            id={briefSelectId}
            ariaLabel="Meeting brief"
            value={current?.id ?? ''}
            options={prepOptions}
            style={{ width: '100%' }}
            onChange={setOpenId}
          />
        </div>
      )}

      {preps?.length === 0 && (
        <p className="crm-muted" style={{ margin: 0, fontSize: compact ? '0.8125rem' : undefined }}>
          {upcoming.length > 0 || record
            ? 'Synthesize stakeholders, open quotes, and account risks before your next call.'
            : 'No meeting briefs yet.'}
        </p>
      )}
      {current && (
        <MeetingPrepBrief
          key={current.id}
          prep={current}
          busy={busy}
          onCorrect={(text) => correct(current, text)}
          onSendSlack={() => sendToSlack(current)}
        />
      )}
    </section>
  );
}

export function MeetingPrepBrief({
  prep,
  busy,
  onCorrect,
  onSendSlack,
}: {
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
    <article style={{ ...ROW, gap: '0.75rem' }} aria-label={prep.title}>
      <div style={SPREAD_ROW}>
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
              <Send size={12} aria-hidden="true" /> {busy === `slack:${prep.id}` ? 'Sending...' : 'Send to Slack'}
            </button>
          )}
        </div>
      </div>

      {prep.attendees.length > 0 && (
        <div style={WRAP_ROW} role="group" aria-label="Attendees">
          {prep.attendees.map((a, i) => (
            <span key={i} className={`crm-pill ${WARMTH_TONES[a.band] ?? ''}`} style={WRAP_PILL}>
              {a.name} · {formatAttendeeWarmthBadge(a.band)}
            </span>
          ))}
        </div>
      )}
      {prep.risks.length > 0 && (
        <div style={WRAP_ROW} role="group" aria-label="Risk flags">
          {prep.risks.map((risk, i) => <span key={i} className="crm-pill crm-pill-warn" style={WRAP_PILL}>{risk}</span>)}
        </div>
      )}

      {prep.brief && <AgentAnswer markdown={prep.brief} />}

      {prep.talkingPoints.length > 0 && (
        <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}>
          <legend className="crm-kpi-label" style={{ padding: 0, marginBottom: '0.375rem' }}>Talking points</legend>
          <div style={LIST}>
            {prep.talkingPoints.map((point, i) => (
              <label key={i} style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', fontSize: '0.875rem', cursor: 'pointer' }}>
                <input type="checkbox" style={{ flexShrink: 0 }} />
                <span style={{ minWidth: 0 }}>{point}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {prep.sources.length > 0 && (
        <div style={WRAP_ROW} role="group" aria-label="Sources">
          {prep.sources.map((s, i) =>
            // Only same-origin pages become links. Other sources keep their label.
            s.href && sanitizeCitationHref(s.href) === s.href ? (
              <Link key={i} href={s.href} className="crm-chip" style={{ ...WRAP_PILL, textDecoration: 'none' }}>{s.label}</Link>
            ) : (
              <span key={i} className="crm-pill" style={WRAP_PILL}>{s.label}</span>
            ),
          )}
        </div>
      )}

      <form onSubmit={(e) => void submit(e)} className="crm-form-panel">
        <div className="crm-form-field">
          <label htmlFor={correctionId} className="crm-form-label">Correct &amp; Teach Future Preps</label>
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
      </form>
    </article>
  );
}
