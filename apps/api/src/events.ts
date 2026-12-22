import { createHmac, randomUUID } from 'node:crypto';

export interface CrmDomainEvent {
  schema: 'archway.event.v1';
  event_id: string;
  org_id: string;
  event_name: string;
  occurred_at: string;
  source: 'archway-crm';
  properties: Record<string, unknown>;
}

export interface EventEmitterPort {
  emit(orgId: string, eventName: string, properties: Record<string, unknown>): Promise<CrmDomainEvent>;
}

export function signConnectionsEvent(rawBody: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${nowSec}.${rawBody}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

export class ConnectionsEventEmitter implements EventEmitterPort {
  private readonly fetchImpl: typeof fetch;
  readonly emitted: Array<{ event: CrmDomainEvent; signature: string | null }> = [];

  constructor(
    private readonly opts: {
      url?: string;
      webhookSecret?: string;
      fetch?: typeof fetch;
    } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async emit(
    orgId: string,
    eventName: string,
    properties: Record<string, unknown>,
  ): Promise<CrmDomainEvent> {
    const event: CrmDomainEvent = {
      schema: 'archway.event.v1',
      event_id: `evt_${randomUUID().replace(/-/g, '')}`,
      org_id: orgId,
      event_name: eventName,
      occurred_at: new Date().toISOString(),
      source: 'archway-crm',
      properties,
    };
    const raw = JSON.stringify(event);
    const signature = this.opts.webhookSecret
      ? signConnectionsEvent(raw, this.opts.webhookSecret)
      : null;

    this.emitted.push({ event, signature });

    if (this.opts.url) {
      await this.fetchImpl(this.opts.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(signature ? { 'x-archway-signature': signature } : {}),
        },
        body: raw,
      });
    }
    return event;
  }
}
