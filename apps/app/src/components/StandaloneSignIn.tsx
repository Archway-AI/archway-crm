'use client';

import { Button, Input, LonePage } from '@archwayai/ui/ui';
import { useEffect, useState, type FormEvent } from 'react';
import { standalonePostSignInPath } from '@/lib/sign-in';

interface StatusResponse {
  ok?: boolean;
  enabled?: boolean;
  setup_required?: boolean;
  org_id?: string;
  error?: { code?: string; message?: string };
}

export function StandaloneSignIn() {
  const [statusLoading, setStatusLoading] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/auth/standalone/status', { cache: 'no-store' });
        const json = (await res.json().catch(() => null)) as StatusResponse | null;
        if (cancelled) return;
        if (!res.ok || !json?.ok) {
          setError(json?.error?.message ?? 'CRM API is unavailable. Check your server and try again.');
          setStatusLoading(false);
          return;
        }
        setEnabled(Boolean(json.enabled));
        setSetupRequired(Boolean(json.setup_required));
        setStatusLoading(false);
      } catch {
        if (!cancelled) {
          setError('Could not reach the CRM API. Check that the API server is running.');
          setStatusLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setError('Enter your email address and password.');
      return;
    }
    if (setupRequired) {
      if (!displayName.trim()) {
        setError('Enter your name to create the workspace admin account.');
        return;
      }
      if (password.length < 10) {
        setError('Password must be at least 10 characters.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = setupRequired ? '/api/auth/standalone/setup' : '/api/auth/standalone/login';
      const payload = setupRequired
        ? { display_name: displayName.trim(), email: cleanEmail, password }
        : { email: cleanEmail, password };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: { code?: string; message?: string };
      } | null;
      if (!res.ok || !json?.ok) {
        setError(json?.error?.message ?? (setupRequired ? 'Could not create admin account.' : 'Invalid email or password.'));
        setSubmitting(false);
        return;
      }
      window.location.assign(
        standalonePostSignInPath(window.location.pathname, window.location.search),
      );
    } catch {
      setError('Could not reach the CRM server. Try again in a moment.');
      setSubmitting(false);
    }
  }

  return (
    <LonePage>
      <section
        className="crm-sign-in"
        style={{
          textAlign: 'left',
          border: '1px solid var(--ds-line)',
          borderRadius: 'var(--ds-radius-md)',
          backgroundColor: 'var(--ds-card)',
          padding: '1.5rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <h1>{setupRequired ? 'Create admin account' : 'Sign in to CRM'}</h1>
          <p className="crm-muted">
            {statusLoading
              ? 'Checking workspace status...'
              : !enabled
                ? 'Standalone sign-in is not required in preview mode.'
                : setupRequired
                  ? 'Set up the first administrator for this self-hosted Archway CRM workspace.'
                  : 'Use your workspace email and password to continue.'}
          </p>
        </div>

        {error && (
          <p
            role="alert"
            style={{
              color: 'var(--ds-danger)',
              border: '1px solid var(--ds-line)',
              borderRadius: 'var(--ds-radius-sm)',
              padding: '0.625rem 0.75rem',
            }}
          >
            {error}
          </p>
        )}

        {!statusLoading && !enabled ? (
          <a className="crm-btn" href="/today" style={{ textAlign: 'center' }}>
            Open Today workspace
          </a>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '0.875rem' }}>
            {setupRequired && (
              <label style={{ display: 'grid', gap: '0.375rem', fontSize: '0.8125rem' }}>
                <span>Full name</span>
                <Input
                  type="text"
                  name="display_name"
                  autoComplete="name"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex Rivera"
                  disabled={statusLoading || submitting}
                />
              </label>
            )}

            <label style={{ display: 'grid', gap: '0.375rem', fontSize: '0.8125rem' }}>
              <span>Work email</span>
              <Input
                type="email"
                name="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@company.com"
                disabled={statusLoading || submitting}
              />
            </label>

            <label style={{ display: 'grid', gap: '0.375rem', fontSize: '0.8125rem' }}>
              <span>Password</span>
              <Input
                type="password"
                name="password"
                autoComplete={setupRequired ? 'new-password' : 'current-password'}
                required
                minLength={setupRequired ? 10 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={setupRequired ? 'At least 10 characters' : 'Enter your password'}
                disabled={statusLoading || submitting}
              />
            </label>

            <Button type="submit" variant="ink" disabled={statusLoading || submitting}>
              {submitting
                ? setupRequired
                  ? 'Creating admin account...'
                  : 'Signing in...'
                : setupRequired
                  ? 'Create admin account'
                  : 'Sign in'}
            </Button>
          </form>
        )}
      </section>
    </LonePage>
  );
}
