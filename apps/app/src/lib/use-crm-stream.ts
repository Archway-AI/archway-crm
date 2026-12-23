'use client';

import { useEffect, useRef, useState } from 'react';

export interface CrmStreamEvent {
  schema?: string;
  event_id: string;
  org_id: string;
  event_name: string;
  occurred_at: string;
  source?: string;
  properties: Record<string, unknown>;
}

export function formatCrmEventToast(evt: CrmStreamEvent): string {
  const props = evt.properties ?? {};
  switch (evt.event_name) {
    case 'crm_deal_won':
      return 'Buyer accepted & e-signed a quote — deal marked Won';
    case 'crm_quote_issued':
      return `Quote v${String(props.version_num ?? '')} issued via Lane 2 mail`;
    case 'crm_quote_declined':
      return `Quote v${String(props.version_num ?? '')} declined and archived`;
    case 'crm_quote_created':
      return `New quote v${String(props.version_num ?? '')} drafted`;
    case 'crm_approval_requested':
      return 'Action Ledger approval warrant requested';
    case 'crm_deal_stage_changed':
      return `Deal moved to ${String(props.to_stage ?? 'new stage').replace(/_/g, ' ')}`;
    case 'crm_lead_routed':
      return `Inbound lead routed to ${String(props.assigned_owner_id ?? 'rep')}`;
    case 'crm_booking_created':
      return `Meeting booked with ${String(props.guest_name ?? 'buyer')}`;
    case 'crm_record_merged':
      return `Merged duplicate ${String(props.object_slug ?? 'record')} records`;
    case 'crm_reply_intent_classified':
      return `Reply Agent classified buyer intent: ${String(props.intent ?? 'reply').replace(/_/g, ' ')}`;
    case 'crm_consent_optout_enforced':
      return `Compliance auto-enforced: opt-out recorded for ${String(props.from_email ?? 'contact')}`;
    case 'crm_agent_proposal_executed':
      return 'Approved Reply Agent response executed';
    case 'crm_task_created':
      return `Follow-up task added: ${String(props.title ?? '')}`.trim();
    default:
      return `Live CRM update: ${evt.event_name.replace(/^crm_/, '').replace(/_/g, ' ')}`;
  }
}

export function useCrmStream(opts: {
  enabled: boolean;
  onEvent?: (evt: CrmStreamEvent) => void;
}) {
  const { enabled, onEvent } = opts;
  const [connected, setConnected] = useState(false);
  const [lastToast, setLastToast] = useState<string | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      setConnected(false);
      return;
    }

    let toastTimer: ReturnType<typeof setTimeout> | null = null;
    const es = new EventSource('/api/crm/events/stream');

    const handleReady = () => {
      setConnected(true);
    };

    const handleCrmEvent = (raw: MessageEvent) => {
      try {
        const evt = JSON.parse(String(raw.data)) as CrmStreamEvent;
        setConnected(true);
        setLastToast(formatCrmEventToast(evt));
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => setLastToast(null), 6000);
        onEventRef.current?.(evt);
      } catch {
        // Ignore malformed frame
      }
    };

    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('ready', handleReady);
    es.addEventListener('crm', handleCrmEvent as EventListener);

    return () => {
      if (toastTimer) clearTimeout(toastTimer);
      es.removeEventListener('ready', handleReady);
      es.removeEventListener('crm', handleCrmEvent as EventListener);
      es.close();
      setConnected(false);
    };
  }, [enabled]);

  return {
    connected,
    lastToast,
    clearToast: () => setLastToast(null),
  };
}
