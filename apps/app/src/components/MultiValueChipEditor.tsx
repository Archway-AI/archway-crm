'use client';

import { useId, useState } from 'react';
import { normalizeEmail } from '@archwayai/crm-contracts';
import { ShieldAlert, Star, X } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface PhoneChipItem {
  label: string;
  value: string;
}

const PHONE_LABELS = ['Work', 'Mobile', 'Direct', 'Office', 'Other'] as const;
const PHONE_LABEL_OPTIONS: readonly CrmSelectOption[] = PHONE_LABELS.map((lbl) => ({
  value: lbl,
  label: lbl,
}));
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseEmailsFromRecord(
  primaryEmail: unknown,
  emailsJson: unknown,
): { primary: string | null; emails: string[] } {
  const normPrimary = typeof primaryEmail === 'string' ? normalizeEmail(primaryEmail) : null;
  const list: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const norm = normalizeEmail(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    list.push(norm);
  };
  if (normPrimary) push(normPrimary);
  if (Array.isArray(emailsJson)) {
    for (const item of emailsJson) push(item);
  }
  return { primary: normPrimary ?? list[0] ?? null, emails: list };
}

export function parsePhonesFromRecord(phonesJson: unknown, fallbackPhone?: unknown): PhoneChipItem[] {
  const out: PhoneChipItem[] = [];
  const seen = new Set<string>();
  const pushItem = (label: string, rawValue: unknown) => {
    if (typeof rawValue !== 'string') return;
    const val = rawValue.trim();
    if (!val) return;
    const key = val.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label: label || 'Work', value: val });
  };
  if (Array.isArray(phonesJson)) {
    for (const entry of phonesJson) {
      if (typeof entry === 'string') {
        pushItem('Work', entry);
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        pushItem(typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : 'Work', rec.value);
      }
    }
  }
  if (out.length === 0 && typeof fallbackPhone === 'string' && fallbackPhone.trim()) {
    pushItem('Work', fallbackPhone);
  }
  return out;
}

export function parseTagsFromRecord(customFields: unknown): string[] {
  if (!customFields || typeof customFields !== 'object' || Array.isArray(customFields)) return [];
  const raw = (customFields as Record<string, unknown>).tags;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export type MultiValueChipEditorProps =
  | {
      mode: 'emails';
      label?: string;
      emails: readonly string[];
      primaryEmail?: string | null;
      suppressedEmails?: readonly string[];
      consentWithdrawn?: boolean;
      disabled?: boolean;
      error?: string | null;
      onChange: (next: { primaryEmail: string | null; emails: string[] }) => void;
    }
  | {
      mode: 'phones';
      label?: string;
      phones: readonly PhoneChipItem[];
      disabled?: boolean;
      error?: string | null;
      onChange: (next: PhoneChipItem[]) => void;
    }
  | {
      mode: 'tags';
      label?: string;
      tags: readonly string[];
      disabled?: boolean;
      error?: string | null;
      placeholder?: string;
      onChange: (next: string[]) => void;
    };

export function MultiValueChipEditor(props: MultiValueChipEditorProps) {
  const inputId = useId();
  const [draft, setDraft] = useState('');
  const [phoneLabel, setPhoneLabel] = useState<string>('Work');
  const [localError, setLocalError] = useState<string | null>(null);

  const visibleError = props.error ?? localError;

  if (props.mode === 'emails') {
    const suppressedSet = new Set(
      (props.suppressedEmails ?? [])
        .map((e) => normalizeEmail(e))
        .filter((e): e is string => Boolean(e)),
    );
    const activePrimary = props.primaryEmail
      ? normalizeEmail(props.primaryEmail)
      : (props.emails[0] ?? null);

    const addEmail = (raw: string) => {
      const norm = normalizeEmail(raw);
      if (!norm || !SIMPLE_EMAIL_RE.test(norm)) {
        setLocalError(`"${raw.trim()}" is not a valid email address.`);
        return;
      }
      if (props.emails.includes(norm)) {
        setLocalError(null);
        setDraft('');
        return;
      }
      setLocalError(null);
      const nextEmails = [...props.emails, norm];
      props.onChange({
        primaryEmail: activePrimary ?? norm,
        emails: nextEmails,
      });
      setDraft('');
    };

    const removeEmail = (target: string) => {
      const nextEmails = props.emails.filter((e) => e !== target);
      const nextPrimary = activePrimary === target ? (nextEmails[0] ?? null) : activePrimary;
      props.onChange({ primaryEmail: nextPrimary, emails: nextEmails });
    };

    const promotePrimary = (target: string) => {
      const ordered = [target, ...props.emails.filter((e) => e !== target)];
      props.onChange({ primaryEmail: target, emails: ordered });
    };

    return (
      <div className="crm-form-field" data-chip-editor="emails">
        {props.label && (
          <label htmlFor={inputId} className="crm-form-label">
            {props.label}
          </label>
        )}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.375rem',
            padding: '0.375rem',
            border: '1px solid var(--ds-line, #e2e8f0)',
            borderRadius: '0.5rem',
            alignItems: 'center',
          }}
        >
          {props.emails.map((email) => {
            const isPrimary = email === activePrimary;
            const isSuppressed = props.consentWithdrawn || suppressedSet.has(email);
            return (
              <span
                key={email}
                className="crm-chip"
                data-primary={isPrimary ? 'true' : undefined}
                data-suppressed={isSuppressed ? 'true' : undefined}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.3rem',
                  padding: '0.2rem 0.5rem',
                  borderRadius: '9999px',
                  fontSize: '0.8125rem',
                  background: isSuppressed ? 'var(--ds-danger-soft, #fee2e2)' : 'var(--ds-surface-2, #f1f5f9)',
                }}
              >
                <button
                  type="button"
                  disabled={props.disabled || isPrimary}
                  title={isPrimary ? 'Primary email' : 'Set as primary email'}
                  aria-label={isPrimary ? `${email} is primary email` : `Set ${email} as primary email`}
                  onClick={() => promotePrimary(email)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    display: 'inline-flex',
                    cursor: isPrimary ? 'default' : 'pointer',
                  }}
                >
                  <Star size={12} fill={isPrimary ? 'currentColor' : 'none'} />
                </button>
                <span className="crm-mono">{email}</span>
                {isPrimary && <span className="crm-state">Primary</span>}
                {isSuppressed && (
                  <span className="crm-state" data-tone="warn" title="Email address is suppressed / opted out">
                    <ShieldAlert size={11} /> Suppressed
                  </span>
                )}
                {!props.disabled && (
                  <button
                    type="button"
                    aria-label={`Remove ${email}`}
                    onClick={() => removeEmail(email)}
                    style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', display: 'inline-flex' }}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
            );
          })}
          <input
            id={inputId}
            type="text"
            className="crm-input crm-mono"
            disabled={props.disabled}
            placeholder="Add email and press Enter…"
            value={draft}
            style={{ border: 'none', flex: '1 1 10rem', minWidth: '8rem', padding: '0.15rem 0.25rem' }}
            onChange={(e) => {
              setDraft(e.target.value);
              if (localError) setLocalError(null);
            }}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ',') && draft.trim()) {
                e.preventDefault();
                addEmail(draft);
              } else if (e.key === 'Backspace' && !draft && props.emails.length > 0 && !props.disabled) {
                e.preventDefault();
                removeEmail(props.emails[props.emails.length - 1]!);
              }
            }}
            onBlur={() => {
              if (draft.trim()) addEmail(draft);
            }}
          />
        </div>
        {visibleError && (
          <p role="alert" className="crm-help" style={{ color: 'var(--ds-danger, #b91c1c)' }}>
            {visibleError}
          </p>
        )}
      </div>
    );
  }

  if (props.mode === 'phones') {
    const addPhone = (raw: string) => {
      const val = raw.trim();
      if (!val) return;
      if (val.length < 4) {
        setLocalError('Phone number looks too short.');
        return;
      }
      const key = val.replace(/\s+/g, ' ').toLowerCase();
      if (props.phones.some((p) => p.value.replace(/\s+/g, ' ').toLowerCase() === key)) {
        setLocalError(null);
        setDraft('');
        return;
      }
      setLocalError(null);
      props.onChange([...props.phones, { label: phoneLabel, value: val }]);
      setDraft('');
    };

    const removePhone = (idx: number) => {
      props.onChange(props.phones.filter((_, i) => i !== idx));
    };

    return (
      <div className="crm-form-field" data-chip-editor="phones">
        {props.label && (
          <label htmlFor={inputId} className="crm-form-label">
            {props.label}
          </label>
        )}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.375rem',
            padding: '0.375rem',
            border: '1px solid var(--ds-line, #e2e8f0)',
            borderRadius: '0.5rem',
            alignItems: 'center',
          }}
        >
          {props.phones.map((phone, idx) => (
            <span
              key={`${phone.label}-${phone.value}-${idx}`}
              className="crm-chip"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.3rem',
                padding: '0.2rem 0.5rem',
                borderRadius: '9999px',
                fontSize: '0.8125rem',
                background: 'var(--ds-surface-2, #f1f5f9)',
              }}
            >
              <span className="crm-dim">{phone.label}:</span>
              <span className="crm-mono">{phone.value}</span>
              {!props.disabled && (
                <button
                  type="button"
                  aria-label={`Remove phone ${phone.value}`}
                  onClick={() => removePhone(idx)}
                  style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', display: 'inline-flex' }}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
          <CrmSelect
            ariaLabel="Phone label"
            size="sm"
            disabled={props.disabled}
            value={phoneLabel}
            options={PHONE_LABEL_OPTIONS}
            onChange={setPhoneLabel}
          />
          <input
            id={inputId}
            type="tel"
            className="crm-input crm-mono"
            disabled={props.disabled}
            placeholder="+1 415 555 0100 (Enter)"
            value={draft}
            style={{ border: 'none', flex: '1 1 9rem', minWidth: '7rem', padding: '0.15rem 0.25rem' }}
            onChange={(e) => {
              setDraft(e.target.value);
              if (localError) setLocalError(null);
            }}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ',') && draft.trim()) {
                e.preventDefault();
                addPhone(draft);
              } else if (e.key === 'Backspace' && !draft && props.phones.length > 0 && !props.disabled) {
                e.preventDefault();
                removePhone(props.phones.length - 1);
              }
            }}
            onBlur={() => {
              if (draft.trim()) addPhone(draft);
            }}
          />
        </div>
        {visibleError && (
          <p role="alert" className="crm-help" style={{ color: 'var(--ds-danger, #b91c1c)' }}>
            {visibleError}
          </p>
        )}
      </div>
    );
  }

  // Tags mode
  const addTag = (raw: string) => {
    const cleaned = raw.replace(/,/g, '').trim();
    if (!cleaned) return;
    if (cleaned.length > 64) {
      setLocalError('Tags must be 64 characters or shorter.');
      return;
    }
    if (props.tags.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      setLocalError(null);
      setDraft('');
      return;
    }
    setLocalError(null);
    props.onChange([...props.tags, cleaned]);
    setDraft('');
  };

  const removeTag = (target: string) => {
    props.onChange(props.tags.filter((t) => t !== target));
  };

  return (
    <div className="crm-form-field" data-chip-editor="tags">
      {props.label && (
        <label htmlFor={inputId} className="crm-form-label">
          {props.label}
        </label>
      )}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.375rem',
          padding: '0.375rem',
          border: '1px solid var(--ds-line, #e2e8f0)',
          borderRadius: '0.5rem',
          alignItems: 'center',
        }}
      >
        {props.tags.map((tag) => (
          <span
            key={tag}
            className="crm-chip"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.25rem',
              padding: '0.2rem 0.5rem',
              borderRadius: '9999px',
              fontSize: '0.8125rem',
              background: 'var(--ds-surface-2, #f1f5f9)',
            }}
          >
            <span>{tag}</span>
            {!props.disabled && (
              <button
                type="button"
                aria-label={`Remove tag ${tag}`}
                onClick={() => removeTag(tag)}
                style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', display: 'inline-flex' }}
              >
                <X size={12} />
              </button>
            )}
          </span>
        ))}
        <input
          id={inputId}
          type="text"
          className="crm-input"
          disabled={props.disabled}
          placeholder={props.placeholder ?? 'Add tag (Enter or ,)…'}
          value={draft}
          style={{ border: 'none', flex: '1 1 8rem', minWidth: '6rem', padding: '0.15rem 0.25rem' }}
          onChange={(e) => {
            setDraft(e.target.value);
            if (localError) setLocalError(null);
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ',') && draft.trim()) {
              e.preventDefault();
              addTag(draft);
            } else if (e.key === 'Backspace' && !draft && props.tags.length > 0 && !props.disabled) {
              e.preventDefault();
              removeTag(props.tags[props.tags.length - 1]!);
            }
          }}
          onBlur={() => {
            if (draft.trim()) addTag(draft);
          }}
        />
      </div>
      {visibleError && (
        <p role="alert" className="crm-help" style={{ color: 'var(--ds-danger, #b91c1c)' }}>
          {visibleError}
        </p>
      )}
    </div>
  );
}
