import { createHmac, randomUUID } from 'node:crypto';
import { runDetachedFromOrgScope } from '@archwayai/crm-db';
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

export interface EventEmitterPort {
  emit(orgId: string, eventName: string, properties: Record<string, unknown>): Promise<CrmDomainEvent>;
  subscribe?(orgId: string, listener: CrmEventListener): () => void;
}

export function signConnectionsEvent(rawBody: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${nowSec}.${rawBody}`).digest('hex');
  return `t=${nowSec},v1=${sig}`;
}

export class ConnectionsEventEmitter implements EventEmitterPort {
  private static readonly MAX_EMITTED_HISTORY = 500;
  private readonly fetchImpl: typeof fetch;
  private shadow: CrmShadowConfig | undefined;
  private shadowFetch: typeof fetch | undefined;
  private readonly subscribers = new Map<string, Set<CrmEventListener>>();
  private onEmitHooks: Array<(event: CrmDomainEvent) => Promise<void> | void> = [];
  readonly emitted: Array<{ event: CrmDomainEvent; signature: string | null }> = [];

  constructor(
    private readonly opts: {
      url?: string;
      webhookSecret?: string;
      fetch?: typeof fetch;
      shadow?: CrmShadowConfig;
      shadowFetch?: typeof fetch;
      onEmit?: (event: CrmDomainEvent) => Promise<void> | void;
    } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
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
    if (this.emitted.length > ConnectionsEventEmitter.MAX_EMITTED_HISTORY) {
      this.emitted.shift();
    }

    // Fan out synchronously to strictly org-isolated live SSE listeners
    const orgListeners = this.subscribers.get(orgId);
    if (orgListeners && orgListeners.size > 0) {
      for (const listener of orgListeners) {
        try {
          listener(event);
        } catch {
          // Isolate broken listener so remaining subscribers & webhook still run
        }
      }
    }

    if (this.opts.url) {
      if (this.shadow?.enabled) {
        await dispatchCrmShadowWebhook(
          this.shadow,
          eventName,
          event as unknown as Record<string, unknown>,
          {
            originalTarget: this.opts.url,
            fetch: this.shadowFetch ?? fetch,
          },
        );
      } else {
        await this.fetchImpl(this.opts.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(signature ? { 'x-archway-signature': signature } : {}),
          },
          body: raw,
        });
      }
    }

    // Fan out asynchronously to attached webhook/playbook hooks outside any active SQL tx scope
    // so detached background tasks never contend on an emitter's committing PoolClient.
    runDetachedFromOrgScope(() => {
      for (const hook of this.onEmitHooks) {
        Promise.resolve()
          .then(() => hook(event))
          .catch(() => {});
      }
    });
    return event;
  }
}
