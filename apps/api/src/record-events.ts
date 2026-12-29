import type { BeforeRecordCommit } from '@archwayai/crm-db';
import type { EventEmitterPort, PublishEvent } from './events.js';

export interface RecordEventEmitter {
  stage?: EventEmitterPort['stage'];
  emit(orgId: string, eventName: string, properties: Record<string, unknown>): Promise<unknown>;
}

// Stage only the durable row inside the mutation. Local hooks and HTTP must observe
// a committed record, and must not run if the outer transaction fails.
export async function mutateWithRecordEvent<T extends Record<string, unknown>>(
  events: RecordEventEmitter,
  orgId: string,
  eventName: string,
  mutate: (beforeCommit?: BeforeRecordCommit<NoInfer<T>>) => Promise<T>,
  properties: (record: T, previous?: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<T> {
  const stage = events.stage?.bind(events);
  // undefined means the write did not use staging (including verified warrants).
  // null means the locked row showed no change. Do not recheck the stale request snapshot.
  let publish: PublishEvent | null | undefined;
  const result = await mutate(stage ? async (client, record, previous) => {
    const payload = properties(record, previous);
    publish = payload ? await stage(client, orgId, eventName, payload) : null;
  } : undefined);

  if (publish) await publish();
  else if (publish === undefined) {
    const payload = properties(result);
    if (payload) await events.emit(orgId, eventName, payload);
  }
  return result;
}
