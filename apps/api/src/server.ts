import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadRootEnvIfPresent } from '@archwayai/crm-config';
import {
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { initKernel } from '@archwayai/crm-kernel-wasm';
import {
  CloudflareBccAdapter,
  GmailWorkspaceAdapter,
  Microsoft365GraphAdapter,
  resolveCrmMailTransportFromEnv,
  resolveOAuthProvidersFromEnv,
} from '@archwayai/crm-mail';
import { HttpActionLedgerClient } from '@archwayai/crm-mcp';
import { resolveCrmAiClientFromEnv } from '@archwayai/crm-workers';
import { createCrmApp } from './app.js';
import { drainDueBuyerEffectsAcrossOrgs } from './buyer-effects.js';
import { ConnectionsEventEmitter } from './events.js';
import { isTruthyFlag, resolvePublicServiceUrls, validateHostedPublicUrls } from './public-urls.js';
import { resolveApiSecretsFromEnv } from './runtime-config.js';

export { drainDueBuyerEffectsAcrossOrgs };

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

async function main() {
  loadRootEnvIfPresent();
  const databaseUrl = nonEmpty(process.env.DATABASE_URL);
  if (!databaseUrl) throw new Error('DATABASE_URL is required (must connect as least-privilege crm_app)');
  const secrets = resolveApiSecretsFromEnv(process.env);
  const publicUrls = resolvePublicServiceUrls(process.env, { logger: console });
  validateHostedPublicUrls(publicUrls, process.env);

  const pool = createCrmPool(databaseUrl);
  const [{ role }] = await Promise.all([assertNonPrivilegedRuntimeRole(pool), initKernel()]);

  const { mail, shadow } = resolveCrmMailTransportFromEnv(process.env);

  const ledgerUrl = nonEmpty(process.env.ARCHWAY_ACTION_LEDGER_URL);
  const ledgerKey = nonEmpty(process.env.ARCHWAY_ACTION_LEDGER_API_KEY);
  const ledger =
    ledgerUrl && ledgerKey
      ? new HttpActionLedgerClient({
          url: ledgerUrl,
          apiKey: ledgerKey,
        })
      : undefined;

  const ai = resolveCrmAiClientFromEnv(process.env);
  const publicBaseUrl = publicUrls.publicBaseUrl;

  const events = new ConnectionsEventEmitter({
    pool,
    url: nonEmpty(process.env.ARCHWAY_CONNECTIONS_URL),
    webhookSecret: nonEmpty(process.env.ARCHWAY_CONNECTIONS_WEBHOOK_SECRET),
    shadow,
  });

  const consoleUrl = nonEmpty(process.env.ARCHWAY_CONSOLE_URL)?.replace(/\/+$/, '');
  const consoleClientId = nonEmpty(process.env.ARCHWAY_CONSOLE_CLIENT_ID);
  const defaultOrgId = nonEmpty(process.env.ARCHWAY_CRM_ORG_ID) ?? 'org_demo';

  const { app, drainBuyerEffectOutbox } = createCrmApp({
    repo: new CrmRepository(pool),
    mail,
    shadow,
    mailFrom: nonEmpty(process.env.CRM_MAIL_FROM) ?? 'quotes@crm.archway.local',
    replyToDomain: nonEmpty(process.env.CRM_MAIL_REPLY_TO_DOMAIN) ?? nonEmpty(process.env.CRM_REPLY_TO_DOMAIN) ?? null,
    allowArchwayHostedReplyDomain: isTruthyFlag(process.env.CRM_HOSTED_MODE),
    replySigningSecret: secrets.replySigningSecret,
    portalSigningSecret: secrets.portalSigningSecret,
    standaloneAuthSecret: secrets.standaloneAuthSecret,
    webhookMasterSecret: secrets.webhookMasterSecret,
    commerceWebhookSecret: secrets.commerceWebhookSecret,
    stripeWebhookSecret: nonEmpty(process.env.STRIPE_WEBHOOK_SECRET) ?? nonEmpty(process.env.CRM_STRIPE_WEBHOOK_SECRET),
    bccForwardSecret: secrets.bccForwardSecret,
    publicBaseUrl,
    portalsBaseUrl: publicUrls.portalsBaseUrl,
    appBaseUrl: publicUrls.appBaseUrl,
    vaultMasterKey: nonEmpty(process.env.CRM_VAULT_MASTER_KEY),
    oauthProviders: resolveOAuthProvidersFromEnv(process.env, publicBaseUrl),
    connectBrokerUrl: nonEmpty(process.env.ARCHWAY_CONNECT_URL),
    connectBrokerToken: nonEmpty(process.env.ARCHWAY_CONNECT_TOKEN),
    mailboxAdapters: {
      gmail: new GmailWorkspaceAdapter(),
      m365: new Microsoft365GraphAdapter(),
      bcc: new CloudflareBccAdapter(),
    },
    turnstileSecretKey: nonEmpty(process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY),
    turnstileSiteKey: nonEmpty(process.env.CLOUDFLARE_TURNSTILE_SITE_KEY),
    ledger,
    ai,
    events,
    auth: {
      standaloneToken: secrets.standaloneToken,
      allowStandaloneFallback: process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1',
      defaultOrgId,
      ...(consoleUrl
        ? {
            consoleAuth: {
              issuerUrl: consoleUrl,
              resourceUri: nonEmpty(process.env.ARCHWAY_CONSOLE_RESOURCE_URI) ?? 'https://api.crm.archwayai.com',
              jwksUri: nonEmpty(process.env.ARCHWAY_CONSOLE_JWKS_URL) ?? `${consoleUrl}/api/auth/jwks`,
              allowedClientIds: consoleClientId ? [consoleClientId] : undefined,
              allowLoopbackHttp: process.env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP === '1',
            },
          }
        : {}),
    },
  });

  const host = nonEmpty(process.env.CRM_API_HOST) ?? (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  const port = Number(nonEmpty(process.env.CRM_API_PORT) ?? nonEmpty(process.env.PORT) ?? '4201');
  const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
    console.log(
      `archway-crm-api listening on http://${host}:${port} (pg_role=${role}, mail=${mail.provider}, shadow=${shadow.enabled ? 'on' : 'off'}, ai=${ai ? `${ai.provider}:${ai.model}` : 'deterministic'})`,
    );
  });
  let outboxTimer: ReturnType<typeof setInterval> | null = null;
  if (nonEmpty(process.env.ARCHWAY_CONNECTIONS_URL) && !shadow.enabled) {
    let running = false;
    outboxTimer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await events.retryDue();
      } catch {
        console.error('CRM Connections outbox scan failed');
      } finally {
        running = false;
      }
    }, 5_000);
    outboxTimer.unref();
    server.once('close', () => {
      if (outboxTimer) {
        clearInterval(outboxTimer);
        outboxTimer = null;
      }
    });
  }

  let buyerEffectTimer: ReturnType<typeof setInterval> | null = null;
  {
    let buyerEffectRunning = false;
    buyerEffectTimer = setInterval(async () => {
      if (buyerEffectRunning) return;
      buyerEffectRunning = true;
      try {
        await drainDueBuyerEffectsAcrossOrgs({
          pool,
          drainBuyerEffectOutbox,
          fallbackOrgIds: [defaultOrgId],
          onError: (orgId, err) => {
            console.error('CRM buyer-effect outbox scan failed', {
              orgId,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        });
      } catch (err) {
        console.error('CRM buyer-effect outbox loop error', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        buyerEffectRunning = false;
      }
    }, 5_000);
    buyerEffectTimer.unref();
    server.once('close', () => {
      if (buyerEffectTimer) {
        clearInterval(buyerEffectTimer);
        buyerEffectTimer = null;
      }
    });
  }
  // Keep upstream HTTP keep-alive sockets warm past Node's 5s default so Cloudflare
  // and Vercel reverse proxies reuse connections instead of re-handshaking TLS.
  if ('keepAliveTimeout' in server) {
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`archway-crm-api received ${signal}; draining connections`);
    if (outboxTimer) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    if (buyerEffectTimer) {
      clearInterval(buyerEffectTimer);
      buyerEffectTimer = null;
    }
    const forceTimer = setTimeout(() => {
      console.error('archway-crm-api shutdown timed out after 10s; forcing exit');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close((closeErr) => {
      if (closeErr) console.error('Error closing HTTP server:', closeErr);
      pool
        .end()
        .catch((poolErr) => console.error('Error closing PostgreSQL pool:', poolErr))
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(closeErr ? 1 : 0);
        });
    });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

const isEntrypoint = Boolean(
  process.argv[1] &&
    (resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
      process.argv[1].endsWith('/server.js') ||
      process.argv[1].endsWith('/server.ts')),
);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
