'use client';

import { useId, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import { Lock, Mail } from 'lucide-react';
import {
  IMAP_PROVIDER_PRESETS,
  buildImapConnectRequest,
  validateImapConnectorDraft,
  type ImapConnectorDraft,
  type ImapDraftValidation,
  type ImapProviderPreset,
  type MailboxPrivacyTier,
} from '@/lib/connector-presets';

const PRIVACY_TIERS: Array<[MailboxPrivacyTier, string]> = [
  ['metadata_only', 'Metadata only'],
  ['subject_and_metadata', 'Subject and metadata'],
  ['full_content', 'Full content'],
];

const serverFields = ({ imapHost, imapPort, smtpHost, smtpPort, caldavUrl }: ImapProviderPreset) => ({
  imapHost,
  imapPort,
  smtpHost,
  smtpPort,
  caldavUrl,
});

function Field({
  label,
  error,
  ...input
}: { label: string; error?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const errorId = useId();
  return (
    <label style={{ display: 'grid', alignContent: 'start', gap: '0.25rem', minWidth: 0 }}>
      <span className="crm-kpi-label">{label}</span>
      <input
        className="crm-input"
        style={{ width: '100%', minWidth: 0 }}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        {...input}
      />
      {error && (
        <span id={errorId} style={{ color: 'var(--ds-danger)', fontSize: '0.75rem' }}>
          {error}
        </span>
      )}
    </label>
  );
}

const FIELD_GRID = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))',
  gap: '0.625rem',
} as const;
const HOST_PORT_GRID = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 5.5rem', gap: '0.375rem' } as const;

export function ImapCaldavConnectorCard({ onConnected }: { onConnected?: () => void }) {
  const [preset, setPreset] = useState<ImapProviderPreset>(IMAP_PROVIDER_PRESETS[0]!);
  const [draft, setDraft] = useState<ImapConnectorDraft>({
    emailAddress: '',
    username: '',
    password: '',
    ...serverFields(preset),
    privacyTier: 'metadata_only',
    dailySendCap: 100,
  });
  const [errors, setErrors] = useState<ImapDraftValidation['errors']>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [connected, setConnected] = useState<{ email: string; bccAddress: string | null } | null>(null);

  const update = (patch: Partial<ImapConnectorDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(patch) as Array<keyof ImapConnectorDraft>) delete next[key];
      return next;
    });
  };

  const bind = (key: Exclude<keyof ImapConnectorDraft, 'privacyTier'>) => ({
    value: draft[key],
    error: errors[key],
    disabled: busy,
    onChange: (e: { target: { value: string } }) => update({ [key]: e.target.value }),
  });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFailure(null);
    setConnected(null);
    const check = validateImapConnectorDraft(draft);
    setErrors(check.errors);
    if (!check.valid) return;

    setBusy(true);
    try {
      const request = buildImapConnectRequest(draft);
      const res = await fetch('/api/crm/mailboxes/imap', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        bcc_address?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setFailure(json?.error?.message ?? 'Could not connect the mailbox.');
        return;
      }
      update({ password: '' });
      setConnected({ email: request.email_address, bccAddress: json.bcc_address ?? null });
      onConnected?.();
    } catch {
      setFailure('Could not reach the CRM. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="crm-card" aria-label="IMAP, SMTP and CalDAV connector">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
          <Mail size={16} /> IMAP, SMTP &amp; CalDAV Mailbox
        </h2>
        <span className="crm-pill crm-pill-ok">
          <Lock size={11} /> SSRF Guarded · AES-256-GCM Sealed
        </span>
      </div>

      <div className="crm-tabs" role="group" aria-label="Mail provider" style={{ justifySelf: 'start' }}>
        {IMAP_PROVIDER_PRESETS.map((option) => (
          <button
            key={option.id}
            type="button"
            className="crm-tab"
            data-active={option.id === preset.id}
            aria-pressed={option.id === preset.id}
            disabled={busy}
            onClick={() => {
              setPreset(option);
              update(serverFields(option));
            }}
          >
            {option.label}
          </button>
        ))}
      </div>

      {connected && (
        <div className="crm-subtle-banner" role="status" style={{ borderColor: 'var(--ds-success)' }}>
          <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{connected.email} is connected.</strong>
            {connected.bccAddress && (
              <span>
                BCC capture address:{' '}
                <code className="crm-mono" style={{ wordBreak: 'break-all' }}>{connected.bccAddress}</code>
              </span>
            )}
          </div>
        </div>
      )}
      {failure && (
        <div className="crm-subtle-banner" role="alert" style={{ borderColor: 'var(--ds-danger)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{failure}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate style={{ display: 'grid', gap: '0.75rem' }}>
        <div style={FIELD_GRID}>
          <Field label="Email address" type="email" autoComplete="email" placeholder="rep@company.com" {...bind('emailAddress')} />
          <Field
            label="Username"
            type="text"
            autoComplete="username"
            {...bind('username')}
            placeholder={draft.emailAddress || 'Same as email address'}
          />
          <Field label="App password" type="password" autoComplete="new-password" {...bind('password')} />
        </div>
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>{preset.passwordHint}</p>

        <div style={FIELD_GRID}>
          <div style={HOST_PORT_GRID}>
            <Field label="IMAP host" type="text" placeholder="imap.example.com" {...bind('imapHost')} />
            <Field label="Port" aria-label="IMAP port" type="text" inputMode="numeric" {...bind('imapPort')} />
          </div>
          <div style={HOST_PORT_GRID}>
            <Field label="SMTP host" type="text" placeholder="smtp.example.com" {...bind('smtpHost')} />
            <Field label="Port" aria-label="SMTP port" type="text" inputMode="numeric" {...bind('smtpPort')} />
          </div>
        </div>

        <div style={FIELD_GRID}>
          <Field label="CalDAV URL (optional)" type="url" placeholder="https://caldav.example.com" {...bind('caldavUrl')} />
          <label style={{ display: 'grid', alignContent: 'start', gap: '0.25rem', minWidth: 0 }}>
            <span className="crm-kpi-label">Privacy tier</span>
            <select
              className="crm-select"
              style={{ width: '100%', minWidth: 0 }}
              value={draft.privacyTier}
              disabled={busy}
              onChange={(e) => update({ privacyTier: e.target.value as MailboxPrivacyTier })}
            >
              {PRIVACY_TIERS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Field label="Daily send cap" type="number" min={1} max={500} {...bind('dailySendCap')} />
        </div>

        <button type="submit" className="crm-btn crm-btn-primary" style={{ justifySelf: 'start' }} disabled={busy}>
          {busy ? 'Connecting...' : 'Connect Mailbox'}
        </button>
      </form>
    </section>
  );
}
