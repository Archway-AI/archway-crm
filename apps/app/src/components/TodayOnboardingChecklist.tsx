'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, ChevronDown, ChevronUp, CircleCheck, Circle, X } from 'lucide-react';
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
  const [expanded, setExpanded] = useState(false);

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

  const nextStep = steps.find((s) => !s.done) ?? steps[0];

  return (
    <section className="crm-onboarding-strip" aria-label="Get started checklist">
      <div className="crm-onboarding-strip-row">
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
          <strong style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Get started</strong>
          <span className="crm-pill crm-num">
            {completedCount} of {totalCount} done
          </span>
          {nextStep && !expanded && (
            <Link
              href={nextStep.href}
              className="crm-muted"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem', fontSize: '0.8125rem', textDecoration: 'none' }}
            >
              <span>Next: {nextStep.title}</span>
              <ArrowRight size={12} aria-hidden />
            </Link>
          )}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {expanded ? 'Hide steps' : 'Steps'}
          </button>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" aria-label="Dismiss checklist" onClick={dismiss}>
            <X size={13} />
          </button>
        </div>
      </div>

      {expanded && (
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
                  <CircleCheck size={15} style={{ flexShrink: 0, color: 'var(--ds-success)' }} aria-label="Done" />
                ) : (
                  <Circle size={15} style={{ flexShrink: 0 }} aria-label="To do" />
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
      )}
    </section>
  );
}
