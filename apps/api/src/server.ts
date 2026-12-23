import { serve } from '@hono/node-server';
import {
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { initKernel } from '@archwayai/crm-kernel-wasm';
import {
  AmazonSesMailTransport,
  CloudflareBccAdapter,
  GmailWorkspaceAdapter,
  Microsoft365GraphAdapter,
  ResendMailTransport,
  resolveOAuthProvidersFromEnv,
  SandboxMailTransport,
  type TransactionalMailTransport,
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

  const mailProvider = process.env.CRM_MAIL_PROVIDER ?? 'sandbox';
  let mail: TransactionalMailTransport;
  if (mailProvider === 'resend' && process.env.RESEND_API_KEY) {
    mail = new ResendMailTransport(process.env.RESEND_API_KEY);
  } else if (mailProvider === 'ses' && process.env.AWS_SES_ACCESS_KEY_ID && process.env.AWS_SES_SECRET_ACCESS_KEY) {
    mail = new AmazonSesMailTransport({
      region: process.env.AWS_SES_REGION ?? 'us-east-1',
      accessKeyId: process.env.AWS_SES_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SES_SECRET_ACCESS_KEY,
    });
  } else {
    mail = new SandboxMailTransport();
  }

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

  const { app } = createCrmApp({
    repo: new CrmRepository(pool),
    mail,
    mailFrom: process.env.CRM_MAIL_FROM ?? 'quotes@crm.archway.local',
    replyToDomain: process.env.CRM_MAIL_REPLY_TO_DOMAIN ?? 'inbound.crm.archwayai.com',
    replySigningSecret: secrets.replySigningSecret,
    portalSigningSecret: secrets.portalSigningSecret,
    webhookMasterSecret: secrets.webhookMasterSecret,
    commerceWebhookSecret: secrets.commerceWebhookSecret,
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
    ledger,
    ai,
    events: new ConnectionsEventEmitter({
      url: process.env.ARCHWAY_CONNECTIONS_URL,
      webhookSecret: process.env.ARCHWAY_CONNECTIONS_WEBHOOK_SECRET,
    }),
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
  serve({ fetch: app.fetch, hostname: host, port }, () => {
    console.log(
      `archway-crm-api listening on http://${host}:${port} (pg_role=${role}, mail=${mail.provider}, ai=${ai ? `${ai.provider}:${ai.model}` : 'deterministic'})`,
    );
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
