import type { Pool, PoolClient } from 'pg';
import { CrmDomainError, runDetachedFromOrgScope } from '@archwayai/crm-db';
import { ConnectionsOutbox, deliveryStatus, type Delivery } from './connections-outbox.js';
import { createHmac, randomUUID } from 'node:crypto';
import { dispatchCrmShadowWebhook, type CrmShadowConfig } from '@archwayai/crm-mail';

export interface CrmDomainEvent {
  schema: 'archway.event.v1';
  event_id: string;
  org_id: string;
  event_name: string;
  occurred_at: string;
  source: 'archway-crm';
  properties: Record<string, unknown>;
}

export type CrmEventListener = (event: CrmDomainEvent) => void;

type DeliveryPhase = 'enqueue' | 'send' | 'settle';

// Receipt metadata is local to the caller. It never changes the signed envelope.
type EventReceipt = CrmDomainEvent & {
  deliveryFailure?: DeliveryPhase;
  connectionsStatus?: 'accepted' | 'queued';
};
export type PublishEvent = () => Promise<EventReceipt>;

type PreparedEvent = { event: CrmDomainEvent; raw: string; signature: string | null };

export interface EventEmitterPort {
  emit(orgId: string, eventName: string, properties: Record<string, unknown>): Promise<EventReceipt>;
  // Await the insert inside the tenant transaction. Call the returned publisher only after commit.
  stage?(
    client: PoolClient,
    orgId: string,
    eventName: string,
    properties: Record<string, unknown>,
  ): Promise<PublishEvent>;
  subscribe?(orgId: string, listener: CrmEventListener): () => void;
}

export function signConnectionsEvent(rawBody: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${nowSec}.${rawBody}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

class ConnectionsDeliveryError extends Error {
  constructor(readonly phase: DeliveryPhase, message: string, readonly retryQueued = false) {
    super(message);
  }
}

export class ConnectionsEventEmitter implements EventEmitterPort {
  private static readonly MAX_EMITTED_HISTORY = 500;
  private readonly fetchImpl: typeof fetch;
  private readonly outbox?: ConnectionsOutbox;
  private shadow: CrmShadowConfig | undefined;
  private shadowFetch: typeof fetch | undefined;
  private readonly subscribers = new Map<string, Set<CrmEventListener>>();
  private onEmitHooks: Array<(event: CrmDomainEvent) => Promise<void> | void> = [];
  readonly emitted: Array<{ event: CrmDomainEvent; signature: string | null }> = [];

  constructor(
    private readonly opts: {
      url?: string;
      pool?: Pool;
      webhookSecret?: string;
      fetch?: typeof fetch;
      shadow?: CrmShadowConfig;
      shadowFetch?: typeof fetch;
      onEmit?: (event: CrmDomainEvent) => Promise<void> | void;
    } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    if (opts.pool && opts.url) this.outbox = new ConnectionsOutbox(opts.pool, opts.url);
    this.shadow = opts.shadow;
    this.shadowFetch = opts.shadowFetch;
    if (opts.onEmit) {
      this.onEmitHooks.push(opts.onEmit);
    }
  }

  applyShadowConfig(shadow: CrmShadowConfig, shadowFetch?: typeof fetch): void {
    this.shadow = shadow;
    if (shadowFetch) this.shadowFetch = shadowFetch;
  }

  addOnEmitHook(hook: (event: CrmDomainEvent) => Promise<void> | void): void {
    this.onEmitHooks.push(hook);
  }

  /**
   * Subscribe to real-time domain events strictly scoped to a single verified orgId.
   * Zero cross-tenant events are ever dispatched to another org's listeners.
   */
  subscribe(orgId: string, listener: CrmEventListener): () => void {
    let orgSet = this.subscribers.get(orgId);
    if (!orgSet) {
      orgSet = new Set<CrmEventListener>();
      this.subscribers.set(orgId, orgSet);
    }
    orgSet.add(listener);
    return () => {
      const current = this.subscribers.get(orgId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.subscribers.delete(orgId);
      }
    };
  }

  subscriberCount(orgId?: string): number {
    if (orgId) return this.subscribers.get(orgId)?.size ?? 0;
    let total = 0;
    for (const set of this.subscribers.values()) total += set.size;
    return total;
  }

  private async deliver(
    eventId: string,
    payload: string,
    signature: string | null,
    delivery?: Delivery,
  ): Promise<void> {
    let status: number | null = null;
    try {
      const response = await this.fetchImpl(this.opts.url!, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': eventId,
          ...(signature ? { 'x-archway-signature': signature } : {}),
        },
        body: payload,
      });
      status = response.status;
      await response.body?.cancel().catch(() => {});
    } catch {
      // Keep transport errors (which may contain the configured URL) out of logs and storage.
    }
    if (delivery) {
      try {
        await this.outbox!.settle(delivery, status);
      } catch {
        console.error('CRM Connections delivery', {
          event_id: eventId, phase: 'settle', attempt: delivery.attempts, http_status: status, outcome: 'unconfirmed',
        });
        throw new ConnectionsDeliveryError('settle', `Connections event ${eventId}: settlement unconfirmed`);
      }
    }
    const outcome = deliveryStatus(delivery?.attempts ?? 1, status);
    if (outcome !== 'delivered') {
      console.error('CRM Connections delivery', {
        event_id: eventId, phase: 'send', attempt: delivery?.attempts ?? 1, http_status: status,
        outcome: delivery ? outcome : 'no_outbox',
      });
      const reason = status === null ? 'transport failure' : `HTTP ${status}`;
      throw new ConnectionsDeliveryError('send', `Connections event ${eventId}: ${reason} (${delivery ? outcome : 'no outbox'})`,
        !!delivery && outcome === 'retrying');
    }
  }

  // Replaying the outbound POST must not replay local listeners, playbooks or subscriptions.
  async retryDue(): Promise<void> {
    if (!this.outbox || this.shadow?.enabled) return;
    const deliveries = await this.outbox.claimDue();
    const results = await Promise.allSettled(deliveries.map(delivery => {
      const signature = this.opts.webhookSecret
        ? signConnectionsEvent(delivery.payload, this.opts.webhookSecret)
        : null;
      return this.deliver(delivery.event_id, delivery.payload, signature, delivery);
    }));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected' && !(result.reason instanceof ConnectionsDeliveryError)) {
        console.error('CRM Connections delivery could not settle', { event_id: deliveries[index]!.event_id });
      }
    }
  }

  // Delivery failures after commit must not ask the client to replay a saved mutation.
  afterCommit(): EventEmitterPort {
    return {
      emit: (orgId, name, properties) => this.dispatch(orgId, name, properties, 'committed'),
      // Leave standalone and shadow writes on their original query path.
      stage: this.outbox && !this.shadow?.enabled ? async (client, orgId, name, properties) => {
        const prepared = this.prepare(orgId, name, properties);
        const delivery = await this.enqueue(prepared, client);
        return () => this.publish(prepared, 'committed', delivery);
      } : undefined,
      subscribe: this.subscribe.bind(this),
    };
  }

  emit(orgId: string, eventName: string, properties: Record<string, unknown>): Promise<CrmDomainEvent> {
    return this.dispatch(orgId, eventName, properties, 'strict');
  }

  private prepare(
    orgId: string,
    eventName: string,
    properties: Record<string, unknown>,
  ): PreparedEvent {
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

    return { event, raw, signature };
  }

  private enqueue({ event, raw }: PreparedEvent, client?: PoolClient): Promise<Delivery> | undefined {
    if (!this.outbox || this.shadow?.enabled) return;
    return this.outbox.enqueue(event.org_id, event.event_id, raw, client).catch(() => {
      console.error('CRM Connections delivery', {
        event_id: event.event_id, phase: 'enqueue', outcome: client ? 'rollback' : 'unconfirmed',
      });
      if (client) {
        throw new CrmDomainError(503, 'CONNECTIONS_ENQUEUE_FAILED',
          'The record was not saved because its event could not be queued. Try again.');
      }
      throw new ConnectionsDeliveryError('enqueue', `Connections event ${event.event_id}: enqueue unconfirmed`);
    });
  }

  private async dispatch(
    orgId: string,
    eventName: string,
    properties: Record<string, unknown>,
    mode: 'strict' | 'committed',
  ): Promise<EventReceipt> {
    const prepared = this.prepare(orgId, eventName, properties);
    let delivery: Delivery | undefined;
    try {
      const pending = this.enqueue(prepared);
      if (pending) delivery = await pending;
    } catch (error) {
      if (mode === 'strict' || !(error instanceof ConnectionsDeliveryError)) throw error;
      this.publishLocal(prepared.event, prepared.signature);
      return { ...prepared.event, deliveryFailure: 'enqueue' };
    }
    return this.publish(prepared, mode, delivery);
  }

  private async publish(
    { event, raw, signature }: PreparedEvent,
    mode: 'strict' | 'committed',
    delivery?: Delivery,
  ): Promise<EventReceipt> {
    this.publishLocal(event, signature);
    if (this.opts.url) {
      if (this.shadow?.enabled) {
        await dispatchCrmShadowWebhook(
          this.shadow,
          event.event_name,
          event as unknown as Record<string, unknown>,
          {
            originalTarget: this.opts.url,
            fetch: this.shadowFetch ?? fetch,
          },
        );
      } else {
        try {
          await this.deliver(event.event_id, raw, signature, delivery);
          if (mode === 'committed') return { ...event, connectionsStatus: 'accepted' };
        } catch (error) {
          if (mode === 'strict' || !(error instanceof ConnectionsDeliveryError)) throw error;
          return { ...event, deliveryFailure: error.phase, connectionsStatus: error.retryQueued ? 'queued' : undefined };
        }
      }
    }
    return event;
  }

  private publishLocal(event: CrmDomainEvent, signature: string | null): void {
    this.emitted.push({ event, signature });
    if (this.emitted.length > ConnectionsEventEmitter.MAX_EMITTED_HISTORY) {
      this.emitted.shift();
    }

    // Fan out synchronously to strictly org-isolated live SSE listeners
    const orgListeners = this.subscribers.get(event.org_id);
    if (orgListeners && orgListeners.size > 0) {
      for (const listener of orgListeners) {
        try {
          listener(event);
        } catch {
          // Isolate broken listener so remaining subscribers & webhook still run
        }
      }
    }

    // Hooks must never reuse the transaction that emitted the event.
    runDetachedFromOrgScope(() => {
      for (const hook of this.onEmitHooks) {
        Promise.resolve()
          .then(() => hook(event))
          .catch(() => console.error('CRM event hook failed', { event_id: event.event_id }));
      }
    });
  }
}
