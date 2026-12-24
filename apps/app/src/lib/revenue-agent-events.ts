export interface RevenueAgentAskDetail {
  question: string;
  routeContext?: string;
  recordObjectSlug?: string;
  recordId?: string;
  recordTitle?: string;
}

export const REVENUE_AGENT_ASK_EVENT = 'archway-crm:ask-agent';

export function dispatchRevenueAgentAsk(detail: RevenueAgentAskDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(REVENUE_AGENT_ASK_EVENT, { detail }));
}
