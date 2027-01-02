import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Render Compose only. Do not load an operator's .env or start containers.
const api = 'https://api.crm.example.test';
const audience = 'https://console.example.test/resources/crm';
const composeFiles = [
  'deploy/docker-compose.prod.yml',
  'docker-compose.prebuilt.yml',
];

for (const composeFile of composeFiles) {
  for (const [overrides, expected] of [
    [{}, 'http://127.0.0.1:4201'],
    [{ CRM_PUBLIC_BASE_URL: api }, api],
    [{ CRM_PUBLIC_BASE_URL: api, ARCHWAY_CONSOLE_RESOURCE_URI: audience }, audience],
  ]) {
    const rendered = JSON.parse(execFileSync('docker', [
      'compose', '--env-file', '/dev/null', '-f', composeFile, 'config', '--format', 'json',
    ], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        POSTGRES_ADMIN_PASSWORD: 'fixture',
        CRM_APP_PASSWORD: 'fixture',
        ARCHWAY_CRM_TOKEN: 'fixture',
        CRM_REPLY_SIGNING_SECRET: 'fixture',
        CRM_PORTAL_SIGNING_SECRET: 'fixture',
        ...overrides,
      },
    }));
    const { services } = rendered;
    for (const service of ['crm-api', 'crm-app']) {
      assert.equal(services[service].environment.ARCHWAY_CONSOLE_RESOURCE_URI, expected, `${composeFile}:${service}`);
    }
    assert.equal(services['crm-app'].environment.CRM_API_URL, 'http://crm-api:4201', composeFile);
    if (composeFile === 'docker-compose.prebuilt.yml') {
      assert.equal(rendered.name, 'archway-crm-prebuilt', `${composeFile}:name`);
      for (const [name, cfg] of Object.entries(services)) {
        assert.equal(cfg.build, undefined, `${composeFile}:${name} must not define build`);
      }
      assert.equal(services['db-init']?.image, 'ghcr.io/archway-ai/crm-api:2.6.1', `${composeFile}:db-init image`);
      assert.equal(services['db-init']?.restart, 'no', `${composeFile}:db-init restart`);
      assert.equal(
        services['crm-api']?.depends_on?.['db-init']?.condition,
        'service_completed_successfully',
        `${composeFile}:crm-api depends_on db-init`,
      );
      for (const svc of ['crm-api', 'crm-worker', 'crm-app', 'crm-portals']) {
        assert.equal(services[svc]?.image, `ghcr.io/archway-ai/${svc}:2.6.1`, `${composeFile}:${svc} image`);
      }
      for (const svc of ['crm-api', 'crm-worker']) {
        assert.equal(
          services[svc]?.environment?.CRM_DISABLE_AUTOMATED_OUTBOUND,
          '1',
          `${composeFile}:${svc} should default CRM_DISABLE_AUTOMATED_OUTBOUND to 1`,
        );
      }
    }
  }
}

// Verify prebuilt worker org fallback and CRM_PUBLIC_API_URL Console resource fallback.
const prebuiltEdgeRendered = JSON.parse(execFileSync('docker', [
  'compose', '--env-file', '/dev/null', '-f', 'docker-compose.prebuilt.yml', 'config', '--format', 'json',
], {
  encoding: 'utf8',
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    POSTGRES_ADMIN_PASSWORD: 'fixture',
    CRM_APP_PASSWORD: 'fixture',
    ARCHWAY_CRM_TOKEN: 'fixture',
    CRM_REPLY_SIGNING_SECRET: 'fixture',
    CRM_PORTAL_SIGNING_SECRET: 'fixture',
    ARCHWAY_CRM_ORG_ID: 'org_custom',
    CRM_PUBLIC_API_URL: api,
  },
}));
assert.equal(
  prebuiltEdgeRendered.services['crm-worker'].environment.ARCHWAY_CRM_WORKER_ORGS,
  'org_custom',
  'docker-compose.prebuilt.yml:crm-worker should default ARCHWAY_CRM_WORKER_ORGS to ARCHWAY_CRM_ORG_ID',
);
for (const service of ['crm-api', 'crm-app']) {
  assert.equal(
    prebuiltEdgeRendered.services[service].environment.ARCHWAY_CONSOLE_RESOURCE_URI,
    api,
    `docker-compose.prebuilt.yml:${service} should fall back to CRM_PUBLIC_API_URL`,
  );
}

// Verify explicit release-candidate image tag overrides (ARCHWAY_IMAGE_TAG and CRM_IMAGE_TAG).
for (const [envOverride, expectedTag] of [
  [{ ARCHWAY_IMAGE_TAG: '2.7.0' }, '2.7.0'],
  [{ ARCHWAY_IMAGE_TAG: '2.7.0', CRM_IMAGE_TAG: '2.7.1-rc1' }, '2.7.1-rc1'],
]) {
  const overrideRendered = JSON.parse(execFileSync('docker', [
    'compose', '--env-file', '/dev/null', '-f', 'docker-compose.prebuilt.yml', 'config', '--format', 'json',
  ], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      POSTGRES_ADMIN_PASSWORD: 'fixture',
      CRM_APP_PASSWORD: 'fixture',
      ARCHWAY_CRM_TOKEN: 'fixture',
      CRM_REPLY_SIGNING_SECRET: 'fixture',
      CRM_PORTAL_SIGNING_SECRET: 'fixture',
      ...envOverride,
    },
  }));
  assert.equal(overrideRendered.services['db-init']?.image, `ghcr.io/archway-ai/crm-api:${expectedTag}`);
  for (const svc of ['crm-api', 'crm-worker', 'crm-app', 'crm-portals']) {
    assert.equal(overrideRendered.services[svc]?.image, `ghcr.io/archway-ai/${svc}:${expectedTag}`);
  }
}

console.log('CRM app and API agree on the default, public and explicit Console resources across prod and prebuilt Compose stacks.');
