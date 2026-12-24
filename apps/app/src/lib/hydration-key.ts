export function stableInitialJsonKey(scope: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    return `${scope}\u0000${JSON.stringify(value)}`;
  } catch {
    return `${scope}\u0000unserializable`;
  }
}
