export interface PublicServiceUrls {
  publicBaseUrl: string;
  appBaseUrl: string;
  portalsBaseUrl: string;
  hostedMode: boolean;
  allowLoopback: boolean;
  warnings: string[];
}

export interface HostedPreflightUrls {
  quoteBuyerRoom: string;
  quotePdf: string;
  bookingPortal: string;
  approvalUrl: string;
  slackCallback: string;
  unsubscribeUrl: string;
  oauthRedirectGoogle: string;
  oauthRedirectMicrosoft: string;
}

export interface PublicUrlLogger {
  warn: (message: string) => void;
}

const DEFAULT_PUBLIC_API_URL = 'https://api.crm.archwayai.com';
const DEFAULT_APP_URL = 'https://crm.archwayai.com';
const DEFAULT_PORTALS_URL = 'https://portals.crm.archwayai.com';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function isLoopbackUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }
  return false;
}

function normalizeServiceOrigin(rawValue: string | undefined, envName: string): string | undefined {
  const trimmed = nonEmpty(rawValue);
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${envName} URL '${trimmed}': expected an http(s) origin.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${envName} URL '${trimmed}': protocol must be http: or https:.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${envName} URL '${trimmed}': embedded credentials are not allowed.`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid ${envName} URL '${trimmed}': query strings and fragments are not allowed.`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

interface ResolvedOriginField {
  value: string;
  explicit: boolean;
  warnings: string[];
}

function resolveCanonicalWithLegacy(opts: {
  canonicalKey: string;
  legacyKey: string;
  canonicalRaw?: string;
  legacyRaw?: string;
  fallbackKey?: string;
  fallbackRaw?: string;
  defaultOrigin: string;
}): ResolvedOriginField {
  const warnings: string[] = [];
  const canonical = normalizeServiceOrigin(opts.canonicalRaw, opts.canonicalKey);
  const legacy = normalizeServiceOrigin(opts.legacyRaw, opts.legacyKey);

  if (canonical && legacy) {
    if (canonical === legacy) {
      return { value: canonical, explicit: true, warnings };
    }
    const canonicalLoopback = isLoopbackUrl(canonical);
    const legacyLoopback = isLoopbackUrl(legacy);
    if (!canonicalLoopback && !legacyLoopback) {
      throw new Error(
        `Conflicting ${opts.canonicalKey} (${canonical}) and ${opts.legacyKey} (${legacy}). Set a single canonical origin via ${opts.canonicalKey} or align both variables.`,
      );
    }
    if (!canonicalLoopback && legacyLoopback) {
      warnings.push(
        `[public-urls] Ignoring loopback legacy ${opts.legacyKey} (${legacy}) in favor of canonical ${opts.canonicalKey} (${canonical}). Remove ${opts.legacyKey} from your environment.`,
      );
      return { value: canonical, explicit: true, warnings };
    }
    if (canonicalLoopback && !legacyLoopback) {
      warnings.push(
        `[public-urls] Using non-loopback legacy ${opts.legacyKey} (${legacy}) over loopback ${opts.canonicalKey} (${canonical}). Prefer setting ${opts.canonicalKey}=${legacy} directly.`,
      );
      return { value: legacy, explicit: true, warnings };
    }
    warnings.push(
      `[public-urls] Ignoring differing loopback legacy ${opts.legacyKey} (${legacy}) in favor of canonical ${opts.canonicalKey} (${canonical}).`,
    );
    return { value: canonical, explicit: true, warnings };
  }

  if (canonical) {
    return { value: canonical, explicit: true, warnings };
  }

  if (legacy) {
    warnings.push(
      `[public-urls] ${opts.legacyKey} is deprecated; set canonical ${opts.canonicalKey}=${legacy} instead.`,
    );
    return { value: legacy, explicit: true, warnings };
  }

  if (opts.fallbackKey && opts.fallbackRaw) {
    const fallback = normalizeServiceOrigin(opts.fallbackRaw, opts.fallbackKey);
    if (fallback) {
      return { value: fallback, explicit: true, warnings };
    }
  }

  return { value: opts.defaultOrigin, explicit: false, warnings };
}

export function resolvePublicServiceUrls(
  env: Record<string, string | undefined>,
  opts: { logger?: PublicUrlLogger } = {},
): PublicServiceUrls {
  const api = resolveCanonicalWithLegacy({
    canonicalKey: 'CRM_PUBLIC_BASE_URL',
    legacyKey: 'CRM_PUBLIC_API_URL',
    canonicalRaw: env.CRM_PUBLIC_BASE_URL,
    legacyRaw: env.CRM_PUBLIC_API_URL,
    fallbackKey: 'ARCHWAY_CONSOLE_RESOURCE_URI',
    fallbackRaw: env.ARCHWAY_CONSOLE_RESOURCE_URI,
    defaultOrigin: DEFAULT_PUBLIC_API_URL,
  });
  const app = resolveCanonicalWithLegacy({
    canonicalKey: 'CRM_APP_URL',
    legacyKey: 'CRM_APP_PUBLIC_URL',
    canonicalRaw: env.CRM_APP_URL,
    legacyRaw: env.CRM_APP_PUBLIC_URL,
    defaultOrigin: DEFAULT_APP_URL,
  });
  const portals = resolveCanonicalWithLegacy({
    canonicalKey: 'CRM_PORTALS_URL',
    legacyKey: 'PORTALS_URL',
    canonicalRaw: env.CRM_PORTALS_URL,
    legacyRaw: env.PORTALS_URL,
    defaultOrigin: DEFAULT_PORTALS_URL,
  });

  const warnings = [...api.warnings, ...app.warnings, ...portals.warnings];
  if (opts.logger) {
    for (const warning of warnings) {
      opts.logger.warn(warning);
    }
  }

  const anyExplicitNonLoopback =
    (api.explicit && !isLoopbackUrl(api.value)) ||
    (app.explicit && !isLoopbackUrl(app.value)) ||
    (portals.explicit && !isLoopbackUrl(portals.value));

  const hostedMode =
    isTruthyFlag(env.CRM_HOSTED_MODE) ||
    anyExplicitNonLoopback ||
    (env.NODE_ENV === 'production' && !isLoopbackUrl(api.value));

  const allowLoopback = isTruthyFlag(env.CRM_ALLOW_LOOPBACK_PUBLIC_URLS);

  return {
    publicBaseUrl: api.value,
    appBaseUrl: app.value,
    portalsBaseUrl: portals.value,
    hostedMode,
    allowLoopback,
    warnings,
  };
}

export function synthesizePublicUrls(
  urls: Pick<PublicServiceUrls, 'publicBaseUrl' | 'appBaseUrl' | 'portalsBaseUrl'>,
  env: Record<string, string | undefined> = {},
): HostedPreflightUrls {
  const apiOrigin = urls.publicBaseUrl.replace(/\/+$/, '');
  const appOrigin = urls.appBaseUrl.replace(/\/+$/, '');
  const portalsOrigin = urls.portalsBaseUrl.replace(/\/+$/, '');

  const googleRedirect =
    nonEmpty(env.GOOGLE_OAUTH_REDIRECT_URI) ?? `${apiOrigin}/v1/oauth/google/callback`;
  const microsoftRedirect =
    nonEmpty(env.MICROSOFT_OAUTH_REDIRECT_URI) ?? `${apiOrigin}/v1/oauth/microsoft/callback`;

  return {
    quoteBuyerRoom: `${portalsOrigin}/q/preflight_quote_token`,
    quotePdf: `${apiOrigin}/v1/public/quotes/preflight_quote_token/pdf`,
    bookingPortal: `${portalsOrigin}/book/preflight_booking_token`,
    approvalUrl: `${appOrigin}/governance?warrant=act_preflight`,
    slackCallback: `${apiOrigin}/v1/public/slack/interactions/org_preflight`,
    unsubscribeUrl: `${apiOrigin}/v1/public/unsubscribe/preflight_unsub_token`,
    oauthRedirectGoogle: googleRedirect,
    oauthRedirectMicrosoft: microsoftRedirect,
  };
}

export function validateHostedPublicUrls(
  urls: PublicServiceUrls,
  env: Record<string, string | undefined> = {},
): HostedPreflightUrls {
  const synthesized = synthesizePublicUrls(urls, env);
  if (!urls.hostedMode || urls.allowLoopback) {
    return synthesized;
  }

  const checks: Array<{ name: string; url: string; envHint: string }> = [
    { name: 'quote_buyer_room', url: synthesized.quoteBuyerRoom, envHint: 'CRM_PORTALS_URL' },
    { name: 'quote_pdf', url: synthesized.quotePdf, envHint: 'CRM_PUBLIC_BASE_URL' },
    { name: 'booking_portal', url: synthesized.bookingPortal, envHint: 'CRM_PORTALS_URL' },
    { name: 'approval_url', url: synthesized.approvalUrl, envHint: 'CRM_APP_URL' },
    { name: 'slack_callback', url: synthesized.slackCallback, envHint: 'CRM_PUBLIC_BASE_URL' },
    { name: 'unsubscribe_url', url: synthesized.unsubscribeUrl, envHint: 'CRM_PUBLIC_BASE_URL' },
    {
      name: 'oauth_redirect_google',
      url: synthesized.oauthRedirectGoogle,
      envHint: nonEmpty(env.GOOGLE_OAUTH_REDIRECT_URI) ? 'GOOGLE_OAUTH_REDIRECT_URI' : 'CRM_PUBLIC_BASE_URL',
    },
    {
      name: 'oauth_redirect_microsoft',
      url: synthesized.oauthRedirectMicrosoft,
      envHint: nonEmpty(env.MICROSOFT_OAUTH_REDIRECT_URI) ? 'MICROSOFT_OAUTH_REDIRECT_URI' : 'CRM_PUBLIC_BASE_URL',
    },
  ];

  const violations: string[] = [];
  for (const check of checks) {
    let parsed: URL;
    try {
      parsed = new URL(check.url);
    } catch {
      violations.push(`${check.name} (${check.url}) is not a valid URL (check ${check.envHint})`);
      continue;
    }
    if (isLoopbackUrl(check.url)) {
      violations.push(
        `${check.name} (${check.url}) uses loopback host '${parsed.hostname}' (set ${check.envHint} to a public origin)`,
      );
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Hosted public URL preflight failed; customer- or provider-facing links would point to loopback: ${violations.join('; ')}. Configure canonical CRM_PUBLIC_BASE_URL, CRM_APP_URL, and CRM_PORTALS_URL (or set CRM_ALLOW_LOOPBACK_PUBLIC_URLS=1 for local dev).`,
    );
  }

  return synthesized;
}
