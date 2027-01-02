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
    const { services } = JSON.parse(execFileSync('docker', [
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
    for (const service of ['crm-api', 'crm-app']) {
      assert.equal(services[service].environment.ARCHWAY_CONSOLE_RESOURCE_URI, expected, `${composeFile}:${service}`);
    }
    assert.equal(services['crm-app'].environment.CRM_API_URL, 'http://crm-api:4201', composeFile);
    if (composeFile === 'docker-compose.prebuilt.yml') {
      for (const [name, cfg] of Object.entries(services)) {
        assert.equal(cfg.build, undefined, `${composeFile}:${name} must not define build`);
      }
      assert.equal(services['db-init']?.restart, 'no', `${composeFile}:db-init restart`);
      assert.equal(
        services['crm-api']?.depends_on?.['db-init']?.condition,
        'service_completed_successfully',
        `${composeFile}:crm-api depends_on db-init`,
      );
    }
  }
}
console.log('CRM app and API agree on the default, public and explicit Console resources across prod and prebuilt Compose stacks.');
