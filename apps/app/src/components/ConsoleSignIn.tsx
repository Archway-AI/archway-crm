'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { consoleSignInPrompt } from '@/lib/sign-in';

export function ConsoleSignIn() {
  const pathname = usePathname();
  const search = useSearchParams();
  const { href, message } = consoleSignInPrompt(pathname, search.toString());
  return (
    <main
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        padding: '2rem 1.25rem',
        backgroundColor: 'var(--ds-ground)',
        color: 'var(--ds-foreground)',
      }}
    >
      <section
        className="crm-card"
        style={{
          width: '100%',
          maxWidth: '26.5rem',
          padding: '2rem',
          display: 'grid',
          gap: '1.125rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem' }}>
          <span
            aria-hidden="true"
            style={{
              width: '2rem',
              height: '2rem',
              borderRadius: '8px',
              backgroundColor: 'var(--ds-brand)',
              color: 'var(--ds-on-brand)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 700,
              fontSize: '0.9375rem',
              letterSpacing: '-0.02em',
            }}
          >
            A
          </span>
          <div style={{ display: 'grid', lineHeight: 1.2 }}>
            <span style={{ fontWeight: 600, fontSize: '0.9375rem' }}>Archway CRM</span>
          </div>
        </div>

        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <h1 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
            Sign in to CRM
          </h1>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.875rem', lineHeight: 1.55 }}>
            Open your pipeline, manage accounts and review actions proposed by your agents.
          </p>
        </div>

        {message && <p role="alert" style={{ margin: 0, fontSize: '0.875rem' }}>{message}</p>}
        <a
          href={href}
          className="crm-btn crm-btn-primary"
          style={{ width: '100%', textDecoration: 'none', minHeight: '2.5rem' }}
        >
          Sign in with Archway Console
        </a>

      </section>
    </main>
  );
}
