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

export interface CrmStreamSubscriber {
  onStatus?: (connected: boolean) => void;
  onRawFrame?: (rawData: string) => void;
  onEvent?: (evt: CrmStreamEvent) => void;
}

interface SharedStreamHub {
  source: EventSource | null;
  connected: boolean;
  subscribers: Set<CrmStreamSubscriber>;
}

const sharedHub: SharedStreamHub = {
  source: null,
  connected: false,
  subscribers: new Set(),
};

function broadcastStatus(connected: boolean) {
  sharedHub.connected = connected;
  for (const sub of sharedHub.subscribers) {
    sub.onStatus?.(connected);
  }
}

function ensureSharedStream() {
  if (sharedHub.source || typeof EventSource === 'undefined') return;
  const es = new EventSource('/api/crm/events/stream');
  const handleReady = () => broadcastStatus(true);
  const handleCrmEvent = (raw: MessageEvent) => {
    const rawData = String(raw.data);
    broadcastStatus(true);
    let parsed: CrmStreamEvent | null = null;
    try {
      parsed = JSON.parse(rawData) as CrmStreamEvent;
    } catch {
      parsed = null;
    }
    for (const sub of sharedHub.subscribers) {
      sub.onRawFrame?.(rawData);
      if (parsed) sub.onEvent?.(parsed);
    }
  };
  es.onopen = () => broadcastStatus(true);
  es.onerror = () => broadcastStatus(false);
  es.addEventListener('ready', handleReady);
  es.addEventListener('crm', handleCrmEvent as EventListener);
  sharedHub.source = es;
}

function teardownSharedStreamIfIdle() {
  if (sharedHub.subscribers.size > 0 || !sharedHub.source) return;
  sharedHub.source.close();
  sharedHub.source = null;
  sharedHub.connected = false;
}

export function subscribeCrmStream(subscriber: CrmStreamSubscriber): () => void {
  if (typeof EventSource === 'undefined') {
    subscriber.onStatus?.(false);
    return () => {};
  }
  sharedHub.subscribers.add(subscriber);
  ensureSharedStream();
  if (sharedHub.connected) {
    subscriber.onStatus?.(true);
  }
  return () => {
    sharedHub.subscribers.delete(subscriber);
    teardownSharedStreamIfIdle();
  };
}

export function getSharedCrmStreamStats() {
  return {
    subscriberCount: sharedHub.subscribers.size,
    hasActiveSource: sharedHub.source !== null,
    connected: sharedHub.connected,
  };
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
      return 'Action Ledger approval requested';
    case 'crm_deal_stage_changed':
      return `Deal moved to ${String(props.to_stage ?? 'new stage').replace(/_/g, ' ')}`;
    case 'crm_lead_routed':
      return `Inbound lead routed to ${String(props.assigned_owner_id ?? 'rep')}`;
    case 'crm_lead_scored_v1':
      return `${props.simulated ? 'Simulated lead' : 'Lead'} scored ${String(props.score)}/100 in ${String(props.motion_lane)} lane`;
    case 'crm_lead_form_context_v1':
      return props.qualification_grade ? `Web lead qualified at grade ${String(props.qualification_grade)}` : 'Web lead attribution recorded';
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
    const unsubscribe = subscribeCrmStream({
      onStatus: setConnected,
      onEvent: (evt) => {
        setLastToast(formatCrmEventToast(evt));
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => setLastToast(null), 6000);
        onEventRef.current?.(evt);
      },
    });

    return () => {
      if (toastTimer) clearTimeout(toastTimer);
      unsubscribe();
      setConnected(false);
    };
  }, [enabled]);

  return {
    connected,
    lastToast,
    clearToast: () => setLastToast(null),
  };
}
