import type { Pool } from 'pg';
import {
  CrmDomainError,
  CrmOAuthVaultRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmWorkspaceRepository,
  workingHoursOnly,
  type ActorContext,
  type OAuthBindingMetadata,
} from '@archwayai/crm-db';
import {
  buildOAuthAuthorizeUrl,
  buildVaultBindingRef,
  dispatchCrmShadowWebhook,
  exchangeOAuthCode,
  fetchOAuthAccountEmail,
  generatePkcePair,
  GoogleCalendarAdapter,
  Microsoft365CalendarAdapter,
  mintSignedOAuthState,
  refreshOAuthToken,
  resolveProviderScopes,
  revokeProviderOAuthToken,
  sealJsonEnvelope,
  unsealJsonEnvelope,
  validateGrantedMailboxScopes,
  verifySignedOAuthState,
  type CalendarAvailabilityStatus,
  type CalendarBusyInterval,
  type CalendarEventInput,
  type CalendarEventResult,
  type CrmShadowConfig,
  type ExternalCalendarAdapter,
  type ExternalCalendarProvider,
  type GrantedMailboxScopeValidation,
  type MailboxOAuthOperation,
  type MailboxPrivacyTier,
  type OAuthProviderConfig,
  type OAuthProviderSlug,
  type OAuthScopePreset,
  type SealedOAuthTokenBundle,
} from '@archwayai/crm-mail';
import { querySealedCalDavFreeBusy } from './imap-runtime.js';

export interface OAuthTokenBrokerConfig {
  pool: Pool;
  vaultMasterKey?: string;
  stateSigningSecret: string;
  providers?: Partial<Record<OAuthProviderSlug, OAuthProviderConfig>>;
  connectBrokerUrl?: string;
  connectBrokerToken?: string;
  calendarAdapters?: Partial<Record<ExternalCalendarProvider, ExternalCalendarAdapter>>;
  fetchImpl?: typeof fetch;
  shadow?: CrmShadowConfig;
  shadowFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

const REFRESH_SKEW_MS = 5 * 60_000;
const SAFE_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,80}$/;

/**
 * Default privacy tier for OAuth-connected mailboxes: preserves email subjects and
 * RFC threading headers for Gmail/M365 shared inbox replies without storing body text.
 */
export const DEFAULT_OAUTH_MAILBOX_PRIVACY_TIER: MailboxPrivacyTier = 'subject_and_metadata';

export type OAuthPrivacyModeInput = MailboxPrivacyTier | 'headers_and_snippet';

export function resolveOAuthPrivacyTier(raw?: string | null): MailboxPrivacyTier {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_OAUTH_MAILBOX_PRIVACY_TIER;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'subject_and_metadata' || normalized === 'headers_and_snippet') {
    return 'subject_and_metadata';
  }
  if (normalized === 'full_content') {
    return 'full_content';
  }
  if (normalized === 'metadata_only') {
    return 'metadata_only';
  }
  throw new CrmDomainError(
    422,
    'INVALID_PRIVACY_TIER',
    `Unsupported mailbox privacy tier '${raw.trim()}'. Expected 'subject_and_metadata' (or 'headers_and_snippet'), 'full_content', or 'metadata_only'.`,
  );
}

function bindingAad(orgId: string, bindingRef: string, provider: string, accountEmail: string): string {
  return `${orgId}:${bindingRef}:${provider}:${accountEmail.toLowerCase()}`;
}

function stateAad(orgId: string, stateSha256: string, provider: string): string {
  return `oauth-state:${orgId}:${stateSha256}:${provider}`;
}

function sanitizeReturnTo(raw?: string): string {
  const value = (raw ?? '/governance').trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/governance';
  }
  return value.slice(0, 256);
}

export class OAuthTokenBroker {
  readonly vault: CrmOAuthVaultRepository;
  private readonly repo: CrmRepository;
  private readonly phase2: CrmPhase2Repository;
  private readonly workspace: CrmWorkspaceRepository;
  private readonly vaultMasterKey: string;
  private readonly stateSigningSecret: string;
  private readonly providers: Partial<Record<OAuthProviderSlug, OAuthProviderConfig>>;
  private readonly connectBrokerUrl: string | null;
  private readonly connectBrokerToken: string | null;
  private readonly calendarAdapters: Record<ExternalCalendarProvider, ExternalCalendarAdapter>;
  private readonly fetchImpl: typeof fetch;
  private readonly shadow: CrmShadowConfig | undefined;
  private readonly shadowFetch: typeof fetch | undefined;
  private readonly envMap: Record<string, string | undefined>;

  constructor(cfg: OAuthTokenBrokerConfig) {
    this.vault = new CrmOAuthVaultRepository(cfg.pool);
    this.repo = new CrmRepository(cfg.pool);
    this.phase2 = new CrmPhase2Repository(cfg.pool, this.repo);
    this.workspace = new CrmWorkspaceRepository(cfg.pool);
    this.vaultMasterKey = (cfg.vaultMasterKey ?? '').trim();
    this.stateSigningSecret = cfg.stateSigningSecret;
    this.providers = cfg.providers ?? {};
    this.connectBrokerUrl = cfg.connectBrokerUrl?.trim().replace(/\/+$/, '') || null;
    this.connectBrokerToken = cfg.connectBrokerToken?.trim() || null;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.shadow = cfg.shadow;
    this.shadowFetch = cfg.shadowFetch;
    this.envMap = cfg.env ?? process.env;
    this.calendarAdapters = {
      google_calendar: cfg.calendarAdapters?.google_calendar ?? new GoogleCalendarAdapter({ fetch: this.fetchImpl }),
      m365_calendar: cfg.calendarAdapters?.m365_calendar ?? new Microsoft365CalendarAdapter({ fetch: this.fetchImpl }),
    };
  }

  getStatus() {
    return {
      vault_configured: this.vaultMasterKey.length >= 16,
      archway_connect_configured: Boolean(this.connectBrokerUrl),
      providers: {
        google: {
          configured: Boolean(this.providers.google?.clientId && this.providers.google?.clientSecret),
          redirect_uri: this.providers.google?.redirectUri ?? null,
        },
        microsoft: {
          configured: Boolean(this.providers.microsoft?.clientId && this.providers.microsoft?.clientSecret),
          redirect_uri: this.providers.microsoft?.redirectUri ?? null,
          tenant_id: this.providers.microsoft?.tenantId ?? 'common',
        },
      },
    };
  }

  async listBindings(ctx: ActorContext): Promise<OAuthBindingMetadata[]> {
    return this.vault.listSealedBindings(ctx);
  }

  async startAuthorization(
    ctx: ActorContext,
    input: {
      provider: OAuthProviderSlug;
      scopePreset?: OAuthScopePreset;
      privacyTier?: OAuthPrivacyModeInput | string | null;
      privacyMode?: OAuthPrivacyModeInput | string | null;
      returnTo?: string;
      loginHint?: string;
    },
  ): Promise<{
    authorize_url: string;
    state: string;
    expires_at: string;
    scopes: string[];
    privacy_tier: MailboxPrivacyTier;
  }> {
    const providerCfg = this.providers[input.provider];
    if (!providerCfg) {
      throw new CrmDomainError(
        422,
        'OAUTH_PROVIDER_NOT_CONFIGURED',
        `${input.provider === 'google' ? 'Google Workspace' : 'Microsoft 365'} OAuth credentials are not configured on this server. Set ${
          input.provider === 'google'
            ? 'GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET'
            : 'MICROSOFT_OAUTH_CLIENT_ID and MICROSOFT_OAUTH_CLIENT_SECRET'
        } or connect via Archway Connect binding refs.`,
      );
    }
    if (this.vaultMasterKey.length < 16) {
      throw new CrmDomainError(
        503,
        'VAULT_MASTER_KEY_MISSING',
        'CRM_VAULT_MASTER_KEY must be configured (at least 16 chars) before storing sealed OAuth bindings.',
      );
    }

    const preset = input.scopePreset ?? 'mail_and_calendar';
    const privacyTier = resolveOAuthPrivacyTier(input.privacyTier ?? input.privacyMode);
    const scopes = resolveProviderScopes(input.provider, preset);
    const pkce = generatePkcePair();
    const { rawState, stateSha256 } = mintSignedOAuthState(ctx.orgId, this.stateSigningSecret);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const sealedPkce = sealJsonEnvelope(
      { verifier: pkce.verifier, privacyTier },
      stateAad(ctx.orgId, stateSha256, input.provider),
      this.vaultMasterKey,
    );

    await this.vault.saveOAuthState(ctx, {
      stateSha256,
      provider: input.provider,
      scopePreset: preset,
      returnTo: sanitizeReturnTo(input.returnTo),
      keyVersion: sealedPkce.keyVersion,
      pkceIv: sealedPkce.iv,
      pkceTag: sealedPkce.tag,
      pkceCiphertext: sealedPkce.ciphertext,
      expiresAt,
    });

    const authorizeUrl = buildOAuthAuthorizeUrl(providerCfg, {
      state: rawState,
      codeChallenge: pkce.challenge,
      scopes,
      loginHint: input.loginHint,
    });

    return {
      authorize_url: authorizeUrl,
      state: rawState,
      expires_at: expiresAt,
      scopes,
      privacy_tier: privacyTier,
    };
  }

  async completeCallback(input: {
    provider: OAuthProviderSlug;
    code: string;
    state: string;
    timezone?: string;
  }): Promise<{
    orgId: string;
    ownerId: string;
    provider: OAuthProviderSlug;
    accountEmail: string;
    bindingRef: string;
    scopes: string[];
    privacyTier: MailboxPrivacyTier;
    reconsentRequired: boolean;
    missingSendScopes: string[];
    mailboxId: string | null;
    calendarId: string | null;
    returnTo: string;
  }> {
    const providerCfg = this.providers[input.provider];
    if (!providerCfg) {
      throw new CrmDomainError(422, 'OAUTH_PROVIDER_NOT_CONFIGURED', `OAuth provider '${input.provider}' is not configured`);
    }
    if (this.vaultMasterKey.length < 16) {
      throw new CrmDomainError(503, 'VAULT_MASTER_KEY_MISSING', 'CRM_VAULT_MASTER_KEY is not configured');
    }

    const verified = verifySignedOAuthState(input.state, this.stateSigningSecret);
    if (!verified.ok) {
      throw new CrmDomainError(400, 'INVALID_OAUTH_STATE', 'Invalid or tampered OAuth state signature');
    }

    const stateRow = await this.vault.consumeOAuthState(verified.orgId, verified.stateSha256);
    if (!stateRow || stateRow.provider !== input.provider) {
      throw new CrmDomainError(400, 'OAUTH_STATE_EXPIRED', 'OAuth state is expired, unknown, or already consumed');
    }

    const { verifier, privacyTier: sealedPrivacyTier } = unsealJsonEnvelope<{
      verifier: string;
      privacyTier?: MailboxPrivacyTier;
    }>(
      {
        keyVersion: stateRow.key_version,
        iv: stateRow.pkce_iv,
        tag: stateRow.pkce_tag,
        ciphertext: stateRow.pkce_ciphertext,
      },
      stateAad(verified.orgId, verified.stateSha256, input.provider),
      this.vaultMasterKey,
    );
    const privacyTier = resolveOAuthPrivacyTier(sealedPrivacyTier);

    const exchanged = await exchangeOAuthCode(providerCfg, { code: input.code, codeVerifier: verifier }, this.fetchImpl);
    const accountEmail = await fetchOAuthAccountEmail(providerCfg, exchanged.accessToken, this.fetchImpl);
    const bindingRef = buildVaultBindingRef(input.provider, accountEmail);
    const scopes = exchanged.scope
      ? exchanged.scope.split(/\s+/).filter(Boolean)
      : resolveProviderScopes(input.provider, stateRow.scope_preset);

    const includesMail = stateRow.scope_preset === 'mail_and_calendar' || stateRow.scope_preset === 'mail_only';
    const sendScopeCheck = includesMail
      ? validateGrantedMailboxScopes(input.provider, scopes, 'send')
      : null;

    const bundle: SealedOAuthTokenBundle = {
      accessToken: exchanged.accessToken,
      refreshToken: exchanged.refreshToken,
      expiresAt: exchanged.expiresAt,
      scope: scopes.join(' '),
      tokenType: exchanged.tokenType,
    };
    const sealed = sealJsonEnvelope(
      bundle,
      bindingAad(verified.orgId, bindingRef, input.provider, accountEmail),
      this.vaultMasterKey,
    );

    const ownerCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: stateRow.owner_id,
      actorKind: 'person',
      sourceKind: 'api',
      role: 'rep',
    };

    await this.vault.upsertSealedBinding(ownerCtx, {
      bindingRef,
      provider: input.provider,
      accountEmail,
      scopes,
      keyVersion: sealed.keyVersion,
      sealedIv: sealed.iv,
      sealedTag: sealed.tag,
      sealedCiphertext: sealed.ciphertext,
      tokenExpiresAt: exchanged.expiresAt,
    });

    let mailboxId: string | null = null;
    if (includesMail) {
      const mb = await this.phase2.createMailbox(ownerCtx, {
        email_address: accountEmail,
        provider: input.provider === 'google' ? 'gmail' : 'm365',
        connect_binding_ref: bindingRef,
        privacy_tier: privacyTier,
        daily_send_cap: 100,
      });
      mailboxId = String(mb.id);
    }

    let calendarId: string | null = null;
    if (stateRow.scope_preset === 'mail_and_calendar' || stateRow.scope_preset === 'calendar_only') {
      const cal = await this.workspace.upsertCalendarConnection(ownerCtx, {
        provider: input.provider === 'google' ? 'google_calendar' : 'm365_calendar',
        calendar_email: accountEmail,
        connect_binding_ref: bindingRef,
        timezone: input.timezone ?? 'America/New_York',
      });
      calendarId = String(cal.id);
    }

    return {
      orgId: verified.orgId,
      ownerId: stateRow.owner_id,
      provider: input.provider,
      accountEmail,
      bindingRef,
      scopes,
      privacyTier,
      reconsentRequired: Boolean(sendScopeCheck && !sendScopeCheck.ok),
      missingSendScopes: sendScopeCheck?.missingScopes ?? [],
      mailboxId,
      calendarId,
      returnTo: stateRow.return_to,
    };
  }

  async validateBindingScopes(
    orgId: string,
    bindingRef: string,
    operation: MailboxOAuthOperation = 'send',
  ): Promise<GrantedMailboxScopeValidation | null> {
    if (!bindingRef || !bindingRef.startsWith('vault:')) return null;
    const row = await this.vault.getSealedBindingByRef(orgId, bindingRef);
    if (!row || row.status !== 'active' || row.provider === 'imap_smtp') return null;

    let scopes: string | readonly string[] = Array.isArray(row.scopes_json) ? row.scopes_json : [];
    if (scopes.length === 0 && row.sealed_ciphertext && this.vaultMasterKey.length >= 16) {
      try {
        const aad = bindingAad(orgId, row.binding_ref, row.provider, row.account_email);
        const bundle = unsealJsonEnvelope<SealedOAuthTokenBundle>(
          {
            keyVersion: row.key_version,
            iv: row.sealed_iv,
            tag: row.sealed_tag,
            ciphertext: row.sealed_ciphertext,
          },
          aad,
          this.vaultMasterKey,
        );
        if (bundle.scope) scopes = bundle.scope;
      } catch {
        // Fall through with empty scope list so missing scope is surfaced cleanly.
      }
    }
    return validateGrantedMailboxScopes(row.provider, scopes, operation);
  }

  async resolveAccessToken(
    orgId: string,
    bindingRef: string,
    opts?: { requiredOperation?: MailboxOAuthOperation },
  ): Promise<string | undefined> {
    if (!bindingRef) return undefined;

    if (bindingRef.startsWith('connect:')) {
      if (!this.connectBrokerUrl) return undefined;
      const res = await this.fetchImpl(
        `${this.connectBrokerUrl}/v1/bindings/${encodeURIComponent(bindingRef)}/token`,
        {
          method: 'POST',
          headers: {
            ...(this.connectBrokerToken ? { authorization: `Bearer ${this.connectBrokerToken}` } : {}),
            'x-archway-org-id': orgId,
            accept: 'application/json',
          },
        },
      ).catch(() => null);
      if (!res) return undefined;
      if (res.status === 404) {
        throw new CrmDomainError(
          502,
          'CONNECT_BROKER_ROUTE_NOT_FOUND',
          `Connect token-broker returned HTTP 404 for '${bindingRef}'. /v1/bindings/:ref/token requires a Connect token-broker route on ARCHWAY_CONNECT_URL, or use the local sealed OAuth vault (vault:*) with CRM_VAULT_MASTER_KEY instead.`,
          { binding_ref: bindingRef, status: 404 },
        );
      }
      if (!res.ok) return undefined;
      const json = (await res.json().catch(() => ({}))) as { access_token?: string; token?: string };
      return json.access_token ?? json.token ?? undefined;
    }

    if (bindingRef.startsWith('env:')) {
      const varName = bindingRef.slice(4).trim();
      if (!SAFE_ENV_NAME_RE.test(varName)) return undefined;
      return this.envMap[varName]?.trim() || undefined;
    }

    if (!bindingRef.startsWith('vault:')) return undefined;
    if (this.vaultMasterKey.length < 16) return undefined;

    const row = await this.vault.getSealedBindingByRef(orgId, bindingRef);
    if (!row || row.status !== 'active' || !row.sealed_ciphertext || row.provider === 'imap_smtp') return undefined;
    const oauthProvider: OAuthProviderSlug = row.provider;

    const aad = bindingAad(orgId, row.binding_ref, oauthProvider, row.account_email);
    const bundle = unsealJsonEnvelope<SealedOAuthTokenBundle>(
      {
        keyVersion: row.key_version,
        iv: row.sealed_iv,
        tag: row.sealed_tag,
        ciphertext: row.sealed_ciphertext,
      },
      aad,
      this.vaultMasterKey,
    );

    const expMs = new Date(bundle.expiresAt).getTime();
    const needsRefresh = !Number.isFinite(expMs) || expMs - Date.now() <= REFRESH_SKEW_MS;
    const assertScopesIfRequired = (effectiveScope: string | readonly string[]) => {
      if (!opts?.requiredOperation) return;
      const check = validateGrantedMailboxScopes(oauthProvider, effectiveScope, opts.requiredOperation);
      if (!check.ok) {
        throw new CrmDomainError(
          403,
          'MAILBOX_INSUFFICIENT_SCOPE',
          check.message ?? 'Mailbox OAuth connection lacks required scopes; reconnect and re-consent.',
          {
            binding_ref: bindingRef,
            provider: check.provider,
            operation: check.operation,
            missing_scopes: check.missingScopes,
            granted_scopes: check.grantedScopes,
            reconnect_required: true,
            reconsent_required: true,
          },
        );
      }
    };

    const storedScopes =
      bundle.scope && bundle.scope.trim().length > 0
        ? bundle.scope
        : Array.isArray(row.scopes_json)
          ? row.scopes_json
          : '';

    if (!needsRefresh) {
      assertScopesIfRequired(storedScopes);
      return bundle.accessToken;
    }

    const providerCfg = this.providers[row.provider];
    if (!bundle.refreshToken || !providerCfg) {
      if (Number.isFinite(expMs) && expMs > Date.now()) {
        assertScopesIfRequired(storedScopes);
        return bundle.accessToken;
      }
      return undefined;
    }

    try {
      const refreshed = await refreshOAuthToken(providerCfg, bundle.refreshToken, this.fetchImpl);
      const effectiveRefreshedScope = refreshed.scope || bundle.scope;
      const nextBundle: SealedOAuthTokenBundle = {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? bundle.refreshToken,
        expiresAt: refreshed.expiresAt,
        scope: effectiveRefreshedScope,
        tokenType: refreshed.tokenType || bundle.tokenType,
      };
      const resealed = sealJsonEnvelope(nextBundle, aad, this.vaultMasterKey);
      await this.vault.updateSealedCiphertext(orgId, bindingRef, {
        keyVersion: resealed.keyVersion,
        sealedIv: resealed.iv,
        sealedTag: resealed.tag,
        sealedCiphertext: resealed.ciphertext,
        tokenExpiresAt: refreshed.expiresAt,
      });
      assertScopesIfRequired(
        effectiveRefreshedScope && effectiveRefreshedScope.trim().length > 0
          ? effectiveRefreshedScope
          : Array.isArray(row.scopes_json)
            ? row.scopes_json
            : '',
      );
      return refreshed.accessToken;
    } catch (err) {
      if (err instanceof CrmDomainError && err.code === 'MAILBOX_INSUFFICIENT_SCOPE') {
        throw err;
      }
      await this.vault
        .markBindingError(orgId, bindingRef, err instanceof Error ? err.message : 'OAuth token refresh failed')
        .catch(() => {});
      return undefined;
    }
  }

  async revokeBinding(ctx: ActorContext, bindingRef: string) {
    const row = await this.vault.getSealedBindingByRef(ctx.orgId, bindingRef);
    if (
      row &&
      row.status === 'active' &&
      row.sealed_ciphertext &&
      row.provider !== 'imap_smtp' &&
      this.vaultMasterKey.length >= 16
    ) {
      const providerCfg = this.providers[row.provider];
      if (providerCfg) {
        try {
          const aad = bindingAad(ctx.orgId, row.binding_ref, row.provider, row.account_email);
          const bundle = unsealJsonEnvelope<SealedOAuthTokenBundle>(
            {
              keyVersion: row.key_version,
              iv: row.sealed_iv,
              tag: row.sealed_tag,
              ciphertext: row.sealed_ciphertext,
            },
            aad,
            this.vaultMasterKey,
          );
          await revokeProviderOAuthToken(providerCfg, bundle.refreshToken ?? bundle.accessToken, this.fetchImpl);
        } catch {
          // Best-effort provider revoke; local vault wipe proceeds fail-closed
        }
      }
    }
    return this.vault.revokeSealedBinding(ctx, bindingRef);
  }

  async fetchExternalCalendarBusy(
    orgId: string,
    hostOwnerId: string | null,
    opts: { daysAhead?: number; fromDate?: Date } = {},
  ): Promise<{
    availability_status: CalendarAvailabilityStatus;
    synced: boolean;
    provider: string | null;
    busy: CalendarBusyInterval[];
    error: string | null;
  }> {
    const cal = await this.workspace.getActiveCalendarConnection(orgId, hostOwnerId);
    if (!cal || !cal.connect_binding_ref || cal.provider === 'local') {
      const normalizedHost = hostOwnerId?.trim() || null;
      const history = normalizedHost
        ? await this.workspace.listHostCalendarHistory(orgId, normalizedHost)
        : undefined;
      const isWorkingHoursOnly = workingHoursOnly(
        normalizedHost,
        history,
        cal ? { owner_id: cal.owner_id, provider: cal.provider } : null,
        cal?.provider ?? null,
      );
      if (!isWorkingHoursOnly) {
        const externalRow = history?.find((row) => row.status !== 'active' || !row.unbound);
        return {
          availability_status: 'unavailable',
          synced: false,
          provider: externalRow?.provider ?? cal?.provider ?? null,
          busy: [],
          error: 'External calendar connection is revoked or unavailable; reconnect required',
        };
      }
      return {
        availability_status: 'local_only',
        synced: false,
        provider: cal?.provider ?? null,
        busy: [],
        error: null,
      };
    }
    if (cal.provider === 'caldav') {
      try {
        const start = opts.fromDate ?? new Date();
        const days = Math.min(Math.max(opts.daysAhead ?? 7, 1), 30);
        const end = new Date(start.getTime() + days * 86_400_000);
        const busy = await querySealedCalDavFreeBusy(
          {
            vault: this.vault,
            vaultMasterKey: this.vaultMasterKey,
            fetchImpl: this.fetchImpl,
          },
          {
            orgId,
            bindingRef: cal.connect_binding_ref,
            timeMin: start.toISOString(),
            timeMax: end.toISOString(),
            timezone: cal.timezone,
          },
        );
        return {
          availability_status: 'verified',
          synced: true,
          provider: 'caldav',
          busy,
          error: null,
        };
      } catch (err) {
        return {
          availability_status: 'unavailable',
          synced: false,
          provider: 'caldav',
          busy: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (cal.provider !== 'google_calendar' && cal.provider !== 'm365_calendar') {
      return {
        availability_status: 'unavailable',
        synced: false,
        provider: cal.provider,
        busy: [],
        error: `Unsupported external calendar provider '${cal.provider}'`,
      };
    }
    try {
      const accessToken = await this.resolveAccessToken(orgId, cal.connect_binding_ref);
      if (!accessToken) {
        return {
          availability_status: 'unavailable',
          synced: false,
          provider: cal.provider,
          busy: [],
          error: `External calendar access token unavailable for ${cal.provider}`,
        };
      }
      const start = opts.fromDate ?? new Date();
      const days = Math.min(Math.max(opts.daysAhead ?? 7, 1), 30);
      const end = new Date(start.getTime() + days * 86_400_000);
      const adapter = this.calendarAdapters[cal.provider];
      const busy = await adapter.fetchFreeBusy({
        calendarEmail: cal.calendar_email,
        timeMin: start.toISOString(),
        timeMax: end.toISOString(),
        timezone: cal.timezone,
        accessToken,
      });
      return {
        availability_status: 'verified',
        synced: true,
        provider: cal.provider,
        busy,
        error: null,
      };
    } catch (err) {
      return {
        availability_status: 'unavailable',
        synced: false,
        provider: cal.provider,
        busy: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async createExternalCalendarEvent(
    orgId: string,
    hostOwnerId: string | null,
    input: Omit<CalendarEventInput, 'calendarEmail'>,
    opts: { throwOnError?: boolean } = {},
  ): Promise<CalendarEventResult | null> {
    const cal = await this.workspace.getActiveCalendarConnection(orgId, hostOwnerId);
    if (!cal || !cal.connect_binding_ref || cal.provider === 'local') {
      if (opts.throwOnError && typeof this.workspace.listHostCalendarHistory === 'function') {
        const normalizedHost = hostOwnerId?.trim() || null;
        if (normalizedHost) {
          const history = await this.workspace.listHostCalendarHistory(orgId, normalizedHost);
          const isWorkingHoursOnly = workingHoursOnly(
            normalizedHost,
            history,
            cal ? { owner_id: cal.owner_id, provider: cal.provider } : null,
            cal?.provider ?? null,
          );
          if (!isWorkingHoursOnly) {
            throw new Error('External calendar connection is revoked or unavailable; reconnect required');
          }
        }
      }
      return null;
    }
    if (cal.provider !== 'google_calendar' && cal.provider !== 'm365_calendar') return null;
    if (this.shadow?.enabled) {
      const sunk = await dispatchCrmShadowWebhook(
        this.shadow,
        'calendar_event',
        {
          orgId,
          hostOwnerId,
          provider: cal.provider,
          calendarEmail: cal.calendar_email,
          bookingId: input.bookingId ?? null,
          summary: input.summary,
          description: input.description ?? null,
          startAt: input.startAt,
          endAt: input.endAt,
          attendeeEmail: input.attendeeEmail,
          attendeeName: input.attendeeName ?? null,
          timezone: input.timezone ?? cal.timezone,
          createConferenceLink: input.createConferenceLink ?? true,
        },
        { fetch: this.shadowFetch },
      );
      if (!sunk.ok) {
        if (opts.throwOnError) {
          throw new Error(sunk.error ?? 'Shadow calendar webhook failed');
        }
        return null;
      }
      return {
        provider: cal.provider,
        externalEventId: sunk.receiptId,
        calendarEventUrl: null,
        meetingJoinUrl: null,
        conferenceStatus: 'unavailable',
        htmlLink: null,
        meetingLink: null,
      };
    }
    try {
      const accessToken = await this.resolveAccessToken(orgId, cal.connect_binding_ref);
      if (!accessToken) {
        if (opts.throwOnError) {
          throw new Error(`External calendar access token unavailable for ${cal.provider}`);
        }
        return null;
      }
      const adapter = this.calendarAdapters[cal.provider];
      return await adapter.createEvent(
        {
          ...input,
          calendarEmail: cal.calendar_email,
          timezone: input.timezone ?? cal.timezone,
          createConferenceLink: input.createConferenceLink ?? true,
        },
        { accessToken },
      );
    } catch (err) {
      if (opts.throwOnError) throw err;
      return null;
    }
  }
}
