export interface DraftIdempotencyState {
  readonly key: string;
  readonly fingerprint: string | null;
}

export function generateDraftIdempotencyKey(prefix = 'compose'): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'compose';
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `${safePrefix}_${cryptoApi.randomUUID()}`;
  }
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${safePrefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `${safePrefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

export function fingerprintComposePayload(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of keys) {
    const val = payload[key];
    if (val !== undefined) normalized[key] = val;
  }
  return JSON.stringify(normalized);
}

export function createDraftIdempotencyState(prefix = 'compose'): DraftIdempotencyState {
  return {
    key: generateDraftIdempotencyKey(prefix),
    fingerprint: null,
  };
}

/**
 * Resolves a stable `Idempotency-Key` for a composed message draft:
 * - First submission binds the current draft key to the payload fingerprint.
 * - Retries of the exact same payload reuse the exact same key.
 * - If the user edits the message after a non-retained validation error (payload changed),
 *   rotates to a fresh key so the API never rejects with `409 IDEMPOTENCY_KEY_REUSED`.
 */
export function resolveDraftIdempotencyKey(
  state: DraftIdempotencyState | null | undefined,
  payload: Record<string, unknown>,
  prefix = 'compose',
): { key: string; nextState: DraftIdempotencyState } {
  const fp = fingerprintComposePayload(payload);
  if (state && state.key.trim().length > 0 && (state.fingerprint === null || state.fingerprint === fp)) {
    return {
      key: state.key,
      nextState: { key: state.key, fingerprint: fp },
    };
  }
  const freshKey = generateDraftIdempotencyKey(prefix);
  return {
    key: freshKey,
    nextState: { key: freshKey, fingerprint: fp },
  };
}

export function rotateDraftIdempotencyState(prefix = 'compose'): DraftIdempotencyState {
  return createDraftIdempotencyState(prefix);
}

export function buildComposeEmailHeaders(idempotencyKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'Idempotency-Key': idempotencyKey,
  };
}
