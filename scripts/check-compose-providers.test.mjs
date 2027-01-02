import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  resolveCrmMailTransportFromEnv,
  resolveOAuthProvidersFromEnv,
} from '../packages/mail/dist/index.js';
import { resolveSlackSecretRef } from '../packages/workers/dist/index.js';
import {
  isLoopbackUrl,
  resolvePublicServiceUrls,
  validateHostedPublicUrls,
} from '../apps/api/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(ROOT, 'deploy', 'docker-compose.prod.yml');

function renderComposeConfig(overrides = {}) {
  const stdout = execFileSync(
    'docker',
    ['compose', '--env-file', '/dev/null', '-f', COMPOSE_FILE, 'config', '--format', 'json'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        POSTGRES_ADMIN_PASSWORD: 'fixture_admin_password_32_bytes_min',
        CRM_APP_PASSWORD: 'fixture_app_password_32_bytes_min_ok',
        ARCHWAY_CRM_TOKEN: 'fixture_crm_token_32_bytes_min_value',
        CRM_REPLY_SIGNING_SECRET: 'fixture_reply_secret_32_bytes_minimum',
        CRM_PORTAL_SIGNING_SECRET: 'fixture_portal_secret_32_bytes_min_ok',
        ...overrides,
      },
    },
  );
  return JSON.parse(stdout);
}

test('deploy/docker-compose.prod.yml renders valid Compose config and forwards AWS SES & Resend mail provider vars', async () => {
  const sesOverrides = {
    CRM_MAIL_PROVIDER: 'ses',
    CRM_MAIL_FROM: 'sales@acme.example',
    CRM_MAIL_REPLY_TO_DOMAIN: 'reply.acme.example',
    AWS_SES_REGION: 'eu-west-1',
    AWS_SES_ACCESS_KEY_ID: 'AKIAEXAMPLECOMPOSE01',
    AWS_SES_SECRET_ACCESS_KEY: 'compose_ses_secret_key_example_value',
    AWS_SES_SESSION_TOKEN: 'compose_ses_session_token_example',
  };

  const renderedSes = renderComposeConfig(sesOverrides);
  const apiSesEnv = renderedSes.services['crm-api'].environment;
  const workerSesEnv = renderedSes.services['crm-worker'].environment;

  // Both crm-api and crm-worker must receive all four AWS SES environment variables.
  for (const serviceName of ['crm-api', 'crm-worker']) {
    const svcEnv = renderedSes.services[serviceName].environment;
    assert.equal(svcEnv.AWS_SES_REGION, sesOverrides.AWS_SES_REGION, serviceName);
    assert.equal(svcEnv.AWS_SES_ACCESS_KEY_ID, sesOverrides.AWS_SES_ACCESS_KEY_ID, serviceName);
    assert.equal(svcEnv.AWS_SES_SECRET_ACCESS_KEY, sesOverrides.AWS_SES_SECRET_ACCESS_KEY, serviceName);
    assert.equal(svcEnv.AWS_SES_SESSION_TOKEN, sesOverrides.AWS_SES_SESSION_TOKEN, serviceName);
  }
  assert.ok(workerSesEnv.DATABASE_URL);

  // Feed rendered crm-api environment into the real mail resolver under NODE_ENV=production
  // and prove AWS SES SigV4 requests use the forwarded region, key, and session token.
  let capturedUrl = null;
  let capturedHeaders = null;
  const { mail: sesMail } = resolveCrmMailTransportFromEnv(
    { ...apiSesEnv, NODE_ENV: 'production' },
    {
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ MessageId: 'ses_msg_compose_1' }), { status: 200 });
      },
    },
  );
  assert.equal(sesMail.provider, 'ses');
  const sesReceipt = await sesMail.send({
    category: 'quote_send',
    from: apiSesEnv.CRM_MAIL_FROM,
    to: ['buyer@northstar.example'],
    subject: 'Quote v1',
    text: 'Review your quote.',
    idempotencyKey: 'compose-ses-test-1',
  });
  assert.equal(sesReceipt.provider, 'ses');
  assert.equal(capturedUrl, 'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails');
  assert.match(capturedHeaders.get('authorization') ?? '', /Credential=AKIAEXAMPLECOMPOSE01\/[^/]+\/eu-west-1\/ses\/aws4_request/);
  assert.equal(capturedHeaders.get('x-amz-security-token'), sesOverrides.AWS_SES_SESSION_TOKEN);

  // Verify Resend mail transport resolves cleanly from rendered crm-api environment.
  const resendOverrides = {
    CRM_MAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_compose_contract_key',
  };
  const renderedResend = renderComposeConfig(resendOverrides);
  const apiResendEnv = renderedResend.services['crm-api'].environment;
  let resendAuth = null;
  const { mail: resendMail } = resolveCrmMailTransportFromEnv(
    { ...apiResendEnv, NODE_ENV: 'production' },
    {
      fetch: async (_url, init) => {
        resendAuth = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ id: 're_msg_1' }), { status: 200 });
      },
    },
  );
  assert.equal(resendMail.provider, 'resend');
  await resendMail.send({
    category: 'quote_send',
    from: apiResendEnv.CRM_MAIL_FROM,
    to: ['buyer@northstar.example'],
    subject: 'Quote v1',
    text: 'Review your quote.',
    idempotencyKey: 'compose-resend-test-1',
  });
  assert.equal(resendAuth, 'Bearer re_compose_contract_key');

  // Verify shadow mode overrides live SES credentials when CRM_SHADOW_MODE=1.
  const renderedShadow = renderComposeConfig({
    ...sesOverrides,
    CRM_SHADOW_MODE: '1',
    CRM_SHADOW_SINK_URL: 'https://shadow.example.test',
  });
  const { mail: shadowMail, shadow } = resolveCrmMailTransportFromEnv({
    ...renderedShadow.services['crm-api'].environment,
    NODE_ENV: 'production',
  });
  assert.equal(shadow.enabled, true);
  assert.equal(shadow.sinkUrl, 'https://shadow.example.test');
  assert.equal(shadowMail.provider, 'shadow_sink');
});

test('deploy/docker-compose.prod.yml forwards all advertised OAuth, enrichment, AI, and webhook provider env vars', () => {
  const overrides = {
    CRM_PUBLIC_BASE_URL: 'https://api.crm.example.test',
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id-sentinel',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret-sentinel',
    MICROSOFT_OAUTH_CLIENT_ID: 'ms-client-id-sentinel',
    MICROSOFT_OAUTH_CLIENT_SECRET: 'ms-client-secret-sentinel',
    CRM_ENRICH_APOLLO_KEY: 'apollo-key-sentinel',
    CRM_ENRICH_PDL_KEY: 'pdl-key-sentinel',
    CRM_ENRICH_CLEARBIT_KEY: 'clearbit-key-sentinel',
    CRM_SLACK_BOT_TOKEN: 'xoxb-compose-slack-bot-sentinel',
    CRM_SLACK_SIGNING_SECRET: 'compose_slack_signing_secret_sentinel',
    CRM_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/COMPOSE',
    STRIPE_WEBHOOK_SECRET: 'whsec_stripe_sentinel',
    RESEND_WEBHOOK_SECRET: 'whsec_resend_sentinel',
    CRM_COMMERCE_WEBHOOK_SECRET: 'commerce_webhook_sentinel_32_bytes_min',
    ARCHWAY_CONNECTIONS_WEBHOOK_SECRET: 'connections_webhook_sentinel',
    CLOUDFLARE_TURNSTILE_SITE_KEY: 'turnstile-site-sentinel',
    CLOUDFLARE_TURNSTILE_SECRET_KEY: 'turnstile-secret-sentinel',
    GEMINI_API_KEY: 'gemini-key-sentinel',
    NEON_AI_GATEWAY_BASE_URL: 'https://gateway.neon.example.test',
    NEON_AI_GATEWAY_TOKEN: 'neon-gateway-token-sentinel',
    ARCHWAY_CONNECT_URL: 'https://connect.example.test',
    ARCHWAY_CONNECT_TOKEN: 'connect-token-sentinel',
  };

  const { services } = renderComposeConfig(overrides);
  const apiEnv = services['crm-api'].environment;
  const workerEnv = services['crm-worker'].environment;

  // OAuth providers resolve cleanly from both crm-api and crm-worker Compose environments.
  for (const [serviceName, svcEnv] of [
    ['crm-api', apiEnv],
    ['crm-worker', workerEnv],
  ]) {
    const oauth = resolveOAuthProvidersFromEnv(svcEnv, svcEnv.CRM_PUBLIC_BASE_URL);
    assert.equal(oauth.google?.clientId, overrides.GOOGLE_OAUTH_CLIENT_ID, serviceName);
    assert.equal(oauth.google?.clientSecret, overrides.GOOGLE_OAUTH_CLIENT_SECRET, serviceName);
    assert.equal(oauth.microsoft?.clientId, overrides.MICROSOFT_OAUTH_CLIENT_ID, serviceName);
    assert.equal(oauth.microsoft?.clientSecret, overrides.MICROSOFT_OAUTH_CLIENT_SECRET, serviceName);

    // Enrichment providers
    assert.equal(svcEnv.CRM_ENRICH_APOLLO_KEY, overrides.CRM_ENRICH_APOLLO_KEY, serviceName);
    assert.equal(svcEnv.CRM_ENRICH_PDL_KEY, overrides.CRM_ENRICH_PDL_KEY, serviceName);
    assert.equal(svcEnv.CRM_ENRICH_CLEARBIT_KEY, overrides.CRM_ENRICH_CLEARBIT_KEY, serviceName);

    // Slack standalone credentials resolve cleanly via CRM_SLACK_* refs
    assert.equal(svcEnv.CRM_SLACK_BOT_TOKEN, overrides.CRM_SLACK_BOT_TOKEN, serviceName);
    assert.equal(svcEnv.CRM_SLACK_SIGNING_SECRET, overrides.CRM_SLACK_SIGNING_SECRET, serviceName);
    assert.equal(svcEnv.CRM_SLACK_WEBHOOK_URL, overrides.CRM_SLACK_WEBHOOK_URL, serviceName);
    assert.equal(
      resolveSlackSecretRef('env:CRM_SLACK_BOT_TOKEN', svcEnv),
      overrides.CRM_SLACK_BOT_TOKEN,
      serviceName,
    );
    assert.equal(
      resolveSlackSecretRef('env:CRM_SLACK_SIGNING_SECRET', svcEnv),
      overrides.CRM_SLACK_SIGNING_SECRET,
      serviceName,
    );
    assert.equal(
      resolveSlackSecretRef('env:CRM_SLACK_WEBHOOK_URL', svcEnv),
      overrides.CRM_SLACK_WEBHOOK_URL,
      serviceName,
    );

    // Shared webhook, Turnstile site key, AI, and Connect broker vars
    assert.equal(svcEnv.STRIPE_WEBHOOK_SECRET, overrides.STRIPE_WEBHOOK_SECRET, serviceName);
    assert.equal(svcEnv.RESEND_WEBHOOK_SECRET, overrides.RESEND_WEBHOOK_SECRET, serviceName);
    assert.equal(svcEnv.CLOUDFLARE_TURNSTILE_SITE_KEY, overrides.CLOUDFLARE_TURNSTILE_SITE_KEY, serviceName);
    assert.equal(svcEnv.GEMINI_API_KEY, overrides.GEMINI_API_KEY, serviceName);
    assert.equal(svcEnv.NEON_AI_GATEWAY_BASE_URL, overrides.NEON_AI_GATEWAY_BASE_URL, serviceName);
    assert.equal(svcEnv.NEON_AI_GATEWAY_TOKEN, overrides.NEON_AI_GATEWAY_TOKEN, serviceName);
    assert.equal(svcEnv.ARCHWAY_CONNECT_URL, overrides.ARCHWAY_CONNECT_URL, serviceName);
    assert.equal(svcEnv.ARCHWAY_CONNECT_TOKEN, overrides.ARCHWAY_CONNECT_TOKEN, serviceName);
  }

  // API-specific webhook & Turnstile secret forwarding
  assert.equal(apiEnv.CRM_COMMERCE_WEBHOOK_SECRET, overrides.CRM_COMMERCE_WEBHOOK_SECRET);
  assert.equal(apiEnv.ARCHWAY_CONNECTIONS_WEBHOOK_SECRET, overrides.ARCHWAY_CONNECTIONS_WEBHOOK_SECRET);
  assert.equal(apiEnv.CLOUDFLARE_TURNSTILE_SECRET_KEY, overrides.CLOUDFLARE_TURNSTILE_SECRET_KEY);
});

test('R3 P0-6: deploy/docker-compose.prod.yml resolves canonical hosted URLs with zero localhost buyer/approval/OAuth links', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'crm-compose-urls-'));
  try {
    // 1. Reproduce legacy up.sh .env defaults (including PORTALS_URL=127.0.0.1:4321) + hosted canonical overrides
    const legacyEnvPath = path.join(tmpDir, 'legacy.env');
    writeFileSync(
      legacyEnvPath,
      [
        'POSTGRES_ADMIN_PASSWORD=fixture_admin_password_32_bytes_min',
        'CRM_APP_PASSWORD=fixture_app_password_32_bytes_min_ok',
        'ARCHWAY_CRM_TOKEN=fixture_crm_token_32_bytes_min_value',
        'CRM_REPLY_SIGNING_SECRET=fixture_reply_secret_32_bytes_minimum',
        'CRM_PORTAL_SIGNING_SECRET=fixture_portal_secret_32_bytes_min_ok',
        'CRM_PUBLIC_BASE_URL=http://127.0.0.1:4201',
        'CRM_PUBLIC_API_URL=http://127.0.0.1:4201',
        'PORTALS_URL=http://127.0.0.1:4321',
        'CRM_APP_URL=http://127.0.0.1:3020',
        'CRM_APP_PUBLIC_URL=http://127.0.0.1:3020',
      ].join('\n'),
    );

    const hostedOverrides = {
      CRM_PUBLIC_BASE_URL: 'https://api.example.org',
      CRM_PORTALS_URL: 'https://portals.example.org',
      CRM_APP_URL: 'https://crm.example.org',
    };
    const stdout = execFileSync(
      'docker',
      ['compose', '--env-file', legacyEnvPath, '-f', COMPOSE_FILE, 'config', '--format', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...hostedOverrides,
        },
      },
    );
    const rendered = JSON.parse(stdout);

    for (const serviceName of ['crm-api', 'crm-worker', 'crm-app', 'crm-portals']) {
      const env = rendered.services[serviceName].environment;
      assert.equal(env.CRM_PUBLIC_BASE_URL, 'https://api.example.org', `${serviceName}.CRM_PUBLIC_BASE_URL`);
      assert.equal(env.CRM_PORTALS_URL, 'https://portals.example.org', `${serviceName}.CRM_PORTALS_URL`);
      assert.equal(env.PORTALS_URL, 'https://portals.example.org', `${serviceName}.PORTALS_URL`);
      assert.equal(env.CRM_APP_URL, 'https://crm.example.org', `${serviceName}.CRM_APP_URL`);
      if (env.CRM_PUBLIC_API_URL !== undefined) {
        assert.equal(env.CRM_PUBLIC_API_URL, 'https://api.example.org', `${serviceName}.CRM_PUBLIC_API_URL`);
      }
      if (env.CRM_APP_PUBLIC_URL !== undefined) {
        assert.equal(env.CRM_APP_PUBLIC_URL, 'https://crm.example.org', `${serviceName}.CRM_APP_PUBLIC_URL`);
      }
    }

    // Feed rendered crm-api environment into the real startup URL resolver & preflight
    const apiEnv = rendered.services['crm-api'].environment;
    const resolved = resolvePublicServiceUrls(apiEnv);
    assert.equal(resolved.publicBaseUrl, 'https://api.example.org');
    assert.equal(resolved.portalsBaseUrl, 'https://portals.example.org');
    assert.equal(resolved.appBaseUrl, 'https://crm.example.org');
    assert.equal(resolved.hostedMode, true);

    const preflight = validateHostedPublicUrls(resolved, apiEnv);
    for (const [name, url] of Object.entries(preflight)) {
      assert.equal(isLoopbackUrl(url), false, `${name} must not point to loopback: ${url}`);
      assert.ok(url.startsWith('https://'), `${name} should use public HTTPS origin: ${url}`);
    }
    assert.equal(preflight.quoteBuyerRoom, 'https://portals.example.org/q/preflight_quote_token');
    assert.equal(preflight.approvalUrl, 'https://crm.example.org/governance?warrant=act_preflight');
    assert.equal(preflight.oauthRedirectGoogle, 'https://api.example.org/v1/oauth/google/callback');

    // 2. Partial hosted override (forgot CRM_APP_URL -> stays 127.0.0.1:3020) must fail fast at startup preflight
    const partialStdout = execFileSync(
      'docker',
      ['compose', '--env-file', legacyEnvPath, '-f', COMPOSE_FILE, 'config', '--format', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          CRM_PUBLIC_BASE_URL: 'https://api.example.org',
          CRM_PORTALS_URL: 'https://portals.example.org',
        },
      },
    );
    const partialApiEnv = JSON.parse(partialStdout).services['crm-api'].environment;
    const partialResolved = resolvePublicServiceUrls(partialApiEnv);
    assert.throws(
      () => validateHostedPublicUrls(partialResolved, partialApiEnv),
      /approval_url .*127\.0\.0\.1.*CRM_APP_URL/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('root docker-compose.yml starts postgres alone by default and gates temporal behind profiles: ["temporal"]', () => {
  const rootComposeFile = path.join(ROOT, 'docker-compose.yml');

  const defaultRendered = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', rootComposeFile, 'config', '--format', 'json'],
      { cwd: ROOT, encoding: 'utf8' },
    ),
  );
  assert.deepEqual(
    Object.keys(defaultRendered.services ?? {}).sort(),
    ['postgres'],
    'Default `docker compose up` must start PostgreSQL 18 alone without Temporal',
  );
  assert.equal(defaultRendered.services.postgres.image, 'postgres:18-alpine');

  const temporalRendered = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', rootComposeFile, '--profile', 'temporal', 'config', '--format', 'json'],
      { cwd: ROOT, encoding: 'utf8' },
    ),
  );
  assert.deepEqual(
    Object.keys(temporalRendered.services ?? {}).sort(),
    ['postgres', 'temporal'],
    'Opting into `--profile temporal` must include temporal alongside postgres',
  );
  assert.deepEqual(temporalRendered.services.temporal.profiles, ['temporal']);
});
