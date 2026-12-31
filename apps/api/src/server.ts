import { serve } from '@hono/node-server';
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
import { ConnectionsEventEmitter } from './events.js';
import { resolveApiSecretsFromEnv } from './runtime-config.js';

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required (must connect as least-privilege crm_app)');
  const secrets = resolveApiSecretsFromEnv(process.env);

  const pool = createCrmPool(databaseUrl);
  const [{ role }] = await Promise.all([assertNonPrivilegedRuntimeRole(pool), initKernel()]);

  const { mail, shadow } = resolveCrmMailTransportFromEnv(process.env);

  const ledger =
    process.env.ARCHWAY_ACTION_LEDGER_URL && process.env.ARCHWAY_ACTION_LEDGER_API_KEY
      ? new HttpActionLedgerClient({
          url: process.env.ARCHWAY_ACTION_LEDGER_URL,
          apiKey: process.env.ARCHWAY_ACTION_LEDGER_API_KEY,
        })
      : undefined;

  const ai = resolveCrmAiClientFromEnv(process.env);
  const publicBaseUrl =
    process.env.CRM_PUBLIC_BASE_URL ??
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI ??
    'https://api.crm.archwayai.com';

  const events = new ConnectionsEventEmitter({
    pool,
    url: process.env.ARCHWAY_CONNECTIONS_URL,
    webhookSecret: process.env.ARCHWAY_CONNECTIONS_WEBHOOK_SECRET,
    shadow,
  });

  const { app } = createCrmApp({
    repo: new CrmRepository(pool),
    mail,
    shadow,
    mailFrom: process.env.CRM_MAIL_FROM ?? 'quotes@crm.archway.local',
    replyToDomain: process.env.CRM_MAIL_REPLY_TO_DOMAIN ?? 'inbound.crm.archwayai.com',
    replySigningSecret: secrets.replySigningSecret,
    portalSigningSecret: secrets.portalSigningSecret,
    webhookMasterSecret: secrets.webhookMasterSecret,
    commerceWebhookSecret: secrets.commerceWebhookSecret,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? process.env.CRM_STRIPE_WEBHOOK_SECRET,
    publicBaseUrl,
    portalsBaseUrl: process.env.PORTALS_URL ?? process.env.CRM_PORTALS_URL ?? 'https://portals.crm.archwayai.com',
    appBaseUrl: process.env.CRM_APP_URL ?? 'https://crm.archwayai.com',
    vaultMasterKey: process.env.CRM_VAULT_MASTER_KEY,
    oauthProviders: resolveOAuthProvidersFromEnv(process.env, publicBaseUrl),
    connectBrokerUrl: process.env.ARCHWAY_CONNECT_URL,
    connectBrokerToken: process.env.ARCHWAY_CONNECT_TOKEN,
    mailboxAdapters: {
      gmail: new GmailWorkspaceAdapter(),
      m365: new Microsoft365GraphAdapter(),
      bcc: new CloudflareBccAdapter(),
    },
    turnstileSecretKey: process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY,
    turnstileSiteKey: process.env.CLOUDFLARE_TURNSTILE_SITE_KEY,
    ledger,
    ai,
    events,
    auth: {
      standaloneToken: process.env.ARCHWAY_CRM_TOKEN,
      defaultOrgId: process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo',
      ...(process.env.ARCHWAY_CONSOLE_URL
        ? {
            consoleAuth: {
              issuerUrl: process.env.ARCHWAY_CONSOLE_URL.replace(/\/+$/, ''),
              resourceUri: process.env.ARCHWAY_CONSOLE_RESOURCE_URI ?? 'https://api.crm.archwayai.com',
              jwksUri:
                process.env.ARCHWAY_CONSOLE_JWKS_URL ??
                `${process.env.ARCHWAY_CONSOLE_URL.replace(/\/+$/, '')}/api/auth/jwks`,
              allowedClientIds: process.env.ARCHWAY_CONSOLE_CLIENT_ID
                ? [process.env.ARCHWAY_CONSOLE_CLIENT_ID]
                : undefined,
              allowLoopbackHttp: process.env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP === '1',
            },
          }
        : {}),
    },
  });

  const host = process.env.CRM_API_HOST ?? (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  const port = Number(process.env.CRM_API_PORT ?? process.env.PORT ?? '4201');
  const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
    console.log(
      `archway-crm-api listening on http://${host}:${port} (pg_role=${role}, mail=${mail.provider}, shadow=${shadow.enabled ? 'on' : 'off'}, ai=${ai ? `${ai.provider}:${ai.model}` : 'deterministic'})`,
    );
  });
  if (process.env.ARCHWAY_CONNECTIONS_URL && !shadow.enabled) {
    let running = false;
    const timer = setInterval(async () => {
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
    timer.unref();
    server.once('close', () => clearInterval(timer));
  }
  // Keep upstream HTTP keep-alive sockets warm past Node's 5s default so Cloudflare
  // and Vercel reverse proxies reuse connections instead of re-handshaking TLS.
  if ('keepAliveTimeout' in server) {
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
