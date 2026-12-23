import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEV_WORKER_WEBHOOK_SECRET_FALLBACK,
  OAuthTokenBroker,
  resolveWorkerWebhookMasterSecret,
} from '../dist/index.js';

describe('P0 fresh-deploy hardening (Workers)', () => {
  it('refuses missing, short, or dev-fallback webhook master secret in production and preserves dev fallback outside production', () => {
    assert.equal(
      resolveWorkerWebhookMasterSecret({ NODE_ENV: 'development' }),
      DEV_WORKER_WEBHOOK_SECRET_FALLBACK,
    );

    assert.throws(
      () => resolveWorkerWebhookMasterSecret({ NODE_ENV: 'production' }),
      /CRM_WEBHOOK_MASTER_SECRET/,
    );
    assert.throws(
      () =>
        resolveWorkerWebhookMasterSecret({
          NODE_ENV: 'production',
          CRM_WEBHOOK_MASTER_SECRET: 'too_short_secret',
        }),
      /at least 32 bytes/,
    );
    assert.throws(
      () =>
        resolveWorkerWebhookMasterSecret({
          NODE_ENV: 'production',
          CRM_WEBHOOK_MASTER_SECRET: DEV_WORKER_WEBHOOK_SECRET_FALLBACK,
        }),
      /at least 32 bytes/,
    );

    const strong = 'prod_worker_webhook_master_secret_32_plus_bytes_1234';
    assert.equal(
      resolveWorkerWebhookMasterSecret({ NODE_ENV: 'production', CRM_WEBHOOK_MASTER_SECRET: strong }),
      strong,
    );
    assert.equal(
      resolveWorkerWebhookMasterSecret({ NODE_ENV: 'production', ARCHWAY_CRM_REPLY_SECRET: strong }),
      strong,
    );
    assert.equal(
      resolveWorkerWebhookMasterSecret({ NODE_ENV: 'production', CRM_REPLY_SIGNING_SECRET: strong }),
      strong,
    );
  });

  it('throws a clear actionable error when Connect token-broker returns HTTP 404', async () => {
    const broker = new OAuthTokenBroker({
      pool: {
        connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      },
      stateSigningSecret: 'state_secret_for_unit_test_at_least_32_bytes',
      connectBrokerUrl: 'https://connect.archwayai.com',
      connectBrokerToken: 'tok_connect',
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    });

    await assert.rejects(
      () => broker.resolveAccessToken('org_test', 'connect:primary/gmail'),
      (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.code, 'CONNECT_BROKER_ROUTE_NOT_FOUND');
        assert.match(err.message, /\/v1\/bindings\/:ref\/token/);
        assert.match(err.message, /local sealed OAuth vault/i);
        return true;
      },
    );
  });
});
