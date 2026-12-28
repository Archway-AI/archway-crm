import type { CrmRepository } from '@archwayai/crm-db';
import type { EventEmitterPort } from './events.js';

type RoutingResult = Awaited<ReturnType<CrmRepository['routeInboundLead']>>;
type LeadEventName = 'crm_lead_routed' | 'crm_lead_form_context_v1' | 'crm_lead_scored_v1' | 'crm_speed_to_lead_alert';

// The lead mutation is already committed. Only Connections can retry its delivery safely.
export async function notifyLead(
  events: EventEmitterPort,
  orgId: string,
  eventName: LeadEventName,
  properties: Record<string, unknown>,
): Promise<'dispatched' | 'failed'> {
  try {
    const receipt = await events.emit(orgId, eventName, properties);
    return receipt?.deliveryFailure ? 'failed' : 'dispatched';
  } catch {
    console.error('CRM lead notification failed', { event_name: eventName });
    return 'failed';
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= 128;
}

export async function notifyAssignment(
  events: EventEmitterPort,
  orgId: string,
  routed: RoutingResult,
  source: string,
  formContext?: Record<string, unknown>,
) {
  const personId = routed.person.id;
  const companyId = routed.company.id;
  const dealId = routed.deal?.id;
  if (!validId(personId) || !validId(companyId) || !validId(routed.assignedOwnerId) ||
      (routed.deal && !validId(dealId))) {
    console.error('CRM lead assignment missing a valid identifier');
    return 'failed';
  }

  // Keep the Flows provider's closed schema separate from optional form attribution.
  const assignment = {
    person_id: personId,
    company_id: companyId,
    ...(routed.deal ? { deal_id: dealId } : {}),
    assigned_owner_id: routed.assignedOwnerId,
    routing_reason: [...routed.routingReason].slice(0, 128).join(''),
    source: [...source].slice(0, 128).join(''),
    occurred_at: new Date().toISOString(),
  };
  const result = await notifyLead(events, orgId, 'crm_lead_routed', assignment);
  if (formContext && Object.values(formContext).some(value => value != null)) {
    await notifyLead(events, orgId, 'crm_lead_form_context_v1', { ...formContext, ...assignment, source });
  }
  return result;
}
