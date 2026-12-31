'use client';

import { useId, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import {SettingsPanel} from './Settings';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  IMAP_PROVIDER_PRESETS,
  buildImapConnectRequest,
  validateImapConnectorDraft,
  type ImapConnectorDraft,
  type ImapDraftValidation,
  type ImapProviderPreset,
  type MailboxPrivacyTier,
} from '@/lib/connector-presets';

const PRIVACY_TIER_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'metadata_only', label: 'Headers and timestamps only', hint: 'Headers and timestamps only' },
  { value: 'subject_and_metadata', label: 'Subject and names only', hint: 'Includes email subjects' },
  { value: 'full_content', label: 'Whole message', hint: 'Full message body sync' },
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
  const inputId = useId();
  const errorId = useId();
  return (
    <div className="crm-form-field" style={{ alignContent: 'start' }}>
      <label htmlFor={inputId} className="crm-form-label">{label}</label>
      <input
        id={inputId}
        className="crm-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        {...input}
      />
      {error && (
        <span id={errorId} style={{ color: 'var(--ds-danger)', fontSize: '0.75rem' }}>
          {error}
        </span>
      )}
    </div>
  );
}

const HOST_PORT_GRID = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 5.5rem', gap: '0.5rem', alignItems: 'start' } as const;

export function ImapCaldavConnectorCard({ onClose, onConnected }: { onClose:()=>void; onConnected?: () => void }) {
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

  const [dirty,setDirty]=useState(false);
  const update = (patch: Partial<ImapConnectorDraft>) => {
    setDirty(true);
    setConnected(null);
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
      setDirty(false);
      setConnected({ email: request.email_address, bccAddress: json.bcc_address ?? null });
      onConnected?.();
    } catch {
      setFailure('Could not reach the CRM. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPanel title="Another mail service" action="Connect" submit={handleSubmit} close={onClose} dirty={dirty} error={failure} busy={busy}>
      <p className="crm-dim">Your password is stored encrypted.</p>
      {connected && (
        <div className="crm-subtle-banner" role="status">
          <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{connected.email} saved. Sync to check access.</strong>
            {connected.bccAddress && (
              <span>
                BCC capture address:{' '}
                <code className="crm-mono" style={{ wordBreak: 'break-all' }}>{connected.bccAddress}</code>
              </span>
            )}
          </div>
        </div>
      )}
        <div className="crm-setting-stack" style={{ alignItems: 'start' }}>
          <Field label="Email address" type="email" autoComplete="email" placeholder="rep@example.com" {...bind('emailAddress')} />
          <Field
            label="Username"
            type="text"
            autoComplete="username"
            {...bind('username')}
            placeholder={draft.emailAddress || 'Same as email address'}
          />
        </div>
        <div><Field label="App password" type="password" autoComplete="new-password" {...bind('password')} />
        </div>
        <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>{preset.passwordHint}</p>

        <div className="crm-setting-stack">
          <div style={HOST_PORT_GRID}>
            <Field label="Incoming server" type="text" placeholder="imap.example.com" {...bind('imapHost')} />
            <Field label="Port" aria-label="IMAP port" type="text" inputMode="numeric" {...bind('imapPort')} />
          </div>
          <div style={HOST_PORT_GRID}>
            <Field label="Outgoing server" type="text" placeholder="smtp.example.com" {...bind('smtpHost')} />
            <Field label="Port" aria-label="SMTP port" type="text" inputMode="numeric" {...bind('smtpPort')} />
          </div>
        </div>

        <Field label="Calendar address" type="url" placeholder="https://caldav.example.com" {...bind('caldavUrl')} />
        <small className="crm-dim">Optional</small>
        <div className="crm-setting-stack">
          <div className="crm-form-field">
            <label htmlFor="imap-privacy-tier" className="crm-form-label">Save from each message</label>
            <CrmSelect
              id="imap-privacy-tier"
              ariaLabel="Privacy tier"
              value={draft.privacyTier}
              options={PRIVACY_TIER_OPTIONS}
              disabled={busy}
              onChange={(value) => update({ privacyTier: value as MailboxPrivacyTier })}
            />
          </div>
          <Field label="Most emails a day (1–500)" type="number" min={1} max={500} {...bind('dailySendCap')} />
        </div>
      <details><summary>More</summary>
      <label>Mail provider
        <CrmSelect ariaLabel="Mail provider" value={preset.id} disabled={busy}
          options={IMAP_PROVIDER_PRESETS.map(p=>({value:p.id,label:p.label}))}
          onChange={id=>{
            const option=IMAP_PROVIDER_PRESETS.find(p=>p.id===id);
            if(option){setPreset(option);update(serverFields(option));}
          }}/>
      </label>
      </details>
    </SettingsPanel>
  );
}
