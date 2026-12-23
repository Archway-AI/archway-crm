'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, CircleCheck, Circle, X } from 'lucide-react';
import { computeOnboardingSteps } from '@/lib/connector-presets';

const DISMISSED_KEY = 'archway_crm_onboarding_dismissed_v1';

export function TodayOnboardingChecklist({
  mailboxCount,
  recordCount,
  agentCount,
  evalRunCount,
}: {
  mailboxCount: number;
  recordCount: number;
  agentCount: number;
  evalRunCount: number;
}) {
  // Hidden until storage is read, so a dismissed card never flashes and SSR markup matches.
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      setVisible(window.localStorage.getItem(DISMISSED_KEY) === null);
    } catch {
      setVisible(true);
    }
  }, []);

  const { steps, completedCount, totalCount, allDone } = computeOnboardingSteps({
    mailboxCount,
    recordCount,
    agentCount,
    evalRunCount,
  });
  if (!visible || allDone) return null;

  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // Storage is blocked, so the card returns on the next visit.
    }
  };

  return (
    <section className="crm-card" aria-label="Get started checklist">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>Get started</h2>
          <span className="crm-pill crm-num">
            {completedCount} of {totalCount} done
          </span>
        </div>
        <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={dismiss}>
          <X size={13} /> Dismiss
        </button>
      </div>
      <ol
        style={{
          margin: 0,
          padding: 0,
          listStyle: 'none',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))',
          gap: '0.5rem',
        }}
      >
        {steps.map((step) => (
          <li key={step.id} style={{ minWidth: 0 }}>
            <Link
              href={step.href}
              className="crm-subtle-banner"
              style={{ height: '100%', flexWrap: 'nowrap', gap: '0.5rem', textDecoration: 'none' }}
            >
              {step.done ? (
                <CircleCheck size={16} style={{ flexShrink: 0, color: 'var(--ds-success)' }} aria-label="Done" />
              ) : (
                <Circle size={16} style={{ flexShrink: 0 }} aria-label="To do" />
              )}
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflowWrap: 'anywhere',
                  color: step.done ? undefined : 'var(--ds-foreground)',
                }}
              >
                {step.title}
              </span>
              {!step.done && <ArrowRight size={13} style={{ flexShrink: 0 }} aria-hidden />}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}
