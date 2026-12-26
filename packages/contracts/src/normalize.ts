export interface SlugifyOptions {
  /** Single-token prefix prepended as `${prefix}_` when the cleaned slug does not start with `[a-z]`. */
  prefix?: string;
  /** Maximum length of the returned slug (defaults to 62). */
  maxLength?: number;
  /** Returned when no ASCII alphanumeric/underscore characters remain (defaults to `''`). */
  fallback?: string;
  /** When true, collapses consecutive underscores (`[^a-z0-9]+` -> `_`). Defaults to false (`[^a-z0-9_]+` -> `_`). */
  collapseUnderscores?: boolean;
  /** When true, strips trailing underscores introduced by `maxLength` slicing. Defaults to false. */
  trimTrailingAfterSlice?: boolean;
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  const at = s.indexOf('@');
  return at > 0 && s.slice(at + 1).includes('.') ? s : null;
}

export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#:]/)[0] ?? '';
  const s = host.replace(/^www\./, '').replace(/^\.+|\.+$/g, '');
  return s.length >= 3 && s.includes('.') ? s : null;
}

export function slugify(input: string, opts: SlugifyOptions = {}): string {
  const {
    prefix,
    maxLength = 62,
    fallback = '',
    collapseUnderscores = false,
    trimTrailingAfterSlice = false,
  } = opts;
  const pattern = collapseUnderscores ? /[^a-z0-9]+/g : /[^a-z0-9_]+/g;
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(pattern, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return fallback;
  const prefixed = !/^[a-z]/.test(cleaned) && prefix ? `${prefix}_${cleaned}` : cleaned;
  const sliced = maxLength > 0 ? prefixed.slice(0, maxLength) : prefixed;
  return trimTrailingAfterSlice ? sliced.replace(/_+$/, '') : sliced;
}
