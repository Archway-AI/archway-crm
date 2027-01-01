import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  applyCrmMigrations,
  buildRestIdempotencyActorScope,
  computeRestIdempotencyDigest,
  createCrmPool,
  CrmRepository,
  CrmRestIdempotencyRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function normalizeHonoPathToOpenApi(honoPath) {
  return honoPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function resolveJsonPointer(root, ref) {
  assert.ok(typeof ref === 'string' && ref.startsWith('#/'), `invalid $ref pointer: ${String(ref)}`);
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    assert.ok(cur && typeof cur === 'object' && Object.hasOwn(cur, part), `dangling $ref pointer: ${ref}`);
    cur = cur[part];
  }
  return cur;
}

function collectAllRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectAllRefs(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') out.push(v);
    else collectAllRefs(v, out);
  }
  return out;
}

function extractResponseSchemaRef(spec, op, statusCode) {
  const rawResp = op?.responses?.[statusCode];
  assert.ok(rawResp, `missing status ${statusCode} response`);
  const resp = rawResp.$ref ? resolveJsonPointer(spec, rawResp.$ref) : rawResp;
  const schema = resp?.content?.['application/json']?.schema;
  assert.ok(schema?.$ref, `expected typed $ref schema for status ${statusCode}, got ${JSON.stringify(schema)}`);
  resolveJsonPointer(spec, schema.$ref);
  return schema.$ref;
}

describe('OpenAPI 3.1 route coverage, typed $ref schemas, and gzipped byte budget', () => {
  it('documents critical routes matching live Hono routes with valid $ref schemas under 14,500 gzipped bytes', () => {
    const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
    const json = JSON.stringify(spec);
    const gzipBytes = gzipSync(Buffer.from(json, 'utf8')).length;

    assert.equal(spec.openapi, '3.1.0');
    assert.match(spec.info.summary, /95 tables/);
    assert.ok(
      gzipBytes < 14_500,
      `expected gzipped OpenAPI < 14,500 bytes (headroom under 15KB budget), got ${gzipBytes} bytes`,
    );

    const requiredSchemas = [
      'OkEnvelope',
      'ErrorEnvelope',
      'RecordEnvelope',
      'ListEnvelope',
      'MigrationResult',
      'WarrantEnvelope',
      'ApolloSearchResult',
      'ApolloEnrichResult',
      'QuoteEnvelope',
      'BookingEnvelope',
    ];
    for (const schemaName of requiredSchemas) {
      assert.ok(
        spec.components?.schemas?.[schemaName],
        `missing reusable component schema #/components/schemas/${schemaName}`,
      );
    }

    // Every $ref anywhere in the spec must resolve cleanly within components.
    const allRefs = collectAllRefs(spec);
    assert.ok(allRefs.length >= 250, `expected >= 250 $ref links across spec, got ${allRefs.length}`);
    for (const ref of allRefs) {
      resolveJsonPointer(spec, ref);
    }

    // No repetitive inline `{ type: 'object', properties: { ok: { type: 'boolean' } } }` responses remain.
    for (const [routePath, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        for (const [status, resp] of Object.entries(op.responses ?? {})) {
          const inlineSchema = resp?.content?.['application/json']?.schema;
          if (inlineSchema && !inlineSchema.$ref) {
            const keys = Object.keys(inlineSchema.properties ?? {});
            assert.notDeepEqual(
              keys,
              ['ok'],
              `${method.toUpperCase()} ${routePath} (${status}) still uses inline ok-only schema instead of $ref`,
            );
          }
        }
      }
    }

    // Cross-check critical documented routes against live Hono route table.
    const mockRepo = {
      pool: {
        connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      },
    };
    const { app } = createCrmApp({
      repo: mockRepo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'openapi_coverage_guard_secret_at_least_32_bytes_long',
      auth: { standaloneToken: 'tok_openapi_guard', defaultOrgId: 'org_openapi' },
    });

    const registeredRoutes = new Set(
      app.routes.map((r) => `${r.method.toUpperCase()} ${normalizeHonoPathToOpenApi(r.path)}`),
    );

    const criticalRouteContracts = [
      ['POST', '/v1/import/migrate', '200', '#/components/schemas/MigrationResult'],
      ['POST', '/v1/import/migrate', '201', '#/components/schemas/MigrationResult'],
      ['POST', '/v1/enrichment/apollo/search', '200', '#/components/schemas/ApolloSearchResult'],
      ['POST', '/v1/enrichment/apollo/enrich', '200', '#/components/schemas/ApolloEnrichResult'],
      ['GET', '/v1/warrants/pending', '200', '#/components/schemas/WarrantEnvelope'],
      ['GET', '/v1/warrants/{actionId}', '200', '#/components/schemas/WarrantEnvelope'],
      ['POST', '/v1/warrants/{actionId}/approve', '200', '#/components/schemas/WarrantEnvelope'],
      ['POST', '/v1/warrants/{actionId}/reject', '200', '#/components/schemas/WarrantEnvelope'],
      ['POST', '/v1/quotes/{quoteId}/issue', '200', '#/components/schemas/QuoteEnvelope'],
      ['GET', '/v1/public/quotes/{token}', '200', '#/components/schemas/QuoteEnvelope'],
      ['POST', '/v1/public/quotes/{token}/accept', '200', '#/components/schemas/QuoteEnvelope'],
      ['GET', '/v1/public/bookings/{token}', '200', '#/components/schemas/BookingEnvelope'],
      ['POST', '/v1/public/bookings/{token}', '201', '#/components/schemas/BookingEnvelope'],
      ['POST', '/v1/objects/{slug}/records', '201', '#/components/schemas/RecordEnvelope'],
      ['POST', '/v1/objects/{slug}/query', '200', '#/components/schemas/ListEnvelope'],
    ];

    for (const [method, routePath, statusCode, expectedRef] of criticalRouteContracts) {
      assert.ok(
        registeredRoutes.has(`${method} ${routePath}`),
        `OpenAPI route ${method} ${routePath} does not match any live registered Hono route`,
      );
      const op = spec.paths?.[routePath]?.[method.toLowerCase()];
      assert.ok(op, `missing OpenAPI operation ${method} ${routePath}`);
      const actualRef = extractResponseSchemaRef(spec, op, statusCode);
      assert.equal(actualRef, expectedRef, `${method} ${routePath} (${statusCode}) schema $ref`);
    }
  });
});

describe(
  'Durable PostgreSQL 18 REST Idempotency-Key store (multi-instance survival, 409 conflict, in-progress lock, 5xx release, FORCE RLS)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_idem_live_${suffix}`;
    const appRole = `crm_idem_app_${suffix}`;
    const appPassword = `crm_idem_pw_${suffix}_2026!`;
    const ORG_A = `org_idem_a_${suffix}`;
    const ORG_B = `org_idem_b_${suffix}`;
    const TOKEN = 'idem_live_test_token_at_least_32_bytes_0123456789';

    let serverPool;
    let adminPool;
    let appPool;
    let events;

    function makeApiInstance(orgId, repoOverride) {
      const repo = repoOverride ?? new CrmRepository(appPool);
      return createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: orgId },
      }).app;
    }

    function authHeaders(orgId, extra = {}) {
      return {
        authorization: `Bearer ${TOKEN}`,
        'x-archway-org-id': orgId,
        'content-type': 'application/json',
        ...extra,
      };
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      events = new FixtureEvents();
      serverPool = createCrmPool(ADMIN_URL, { max: 2 });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const adminUrl = new URL(ADMIN_URL);
      adminUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(adminUrl.toString(), { max: 4 });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(adminUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 6 });
      appPool.on('error', () => {});

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      const bootApp = makeApiInstance(ORG_A);
      for (const orgId of [ORG_A, ORG_B]) {
        const res = await bootApp.fetch(
          new Request('http://local/v1/config', {
            method: 'PUT',
            headers: authHeaders(orgId),
            body: JSON.stringify({ pack, dryRun: false }),
          }),
        );
        assert.equal(res.status, 200, `failed to seed pack for ${orgId}`);
      }
      await events.settleHooks().catch(() => {});
    });

    afterEach(async () => {
      await events?.settleHooks().catch(() => {});
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('enforces ENABLE + FORCE RLS and least-privilege grants on public.crm_rest_idempotency_keys', async () => {
      const rlsRes = await adminPool.query(
        `SELECT c.relrowsecurity, c.relforcerowsecurity,
                pg_catalog.obj_description(c.oid, 'pg_class') AS comment,
                has_table_privilege($1, c.oid, 'SELECT') AS can_select,
                has_table_privilege($1, c.oid, 'INSERT') AS can_insert,
                has_table_privilege($1, c.oid, 'UPDATE') AS can_update,
                has_table_privilege($1, c.oid, 'DELETE') AS can_delete,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS can_truncate
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'crm_rest_idempotency_keys'`,
        [appRole],
      );
      assert.equal(rlsRes.rows.length, 1);
      assert.equal(rlsRes.rows[0].relrowsecurity, true);
      assert.equal(rlsRes.rows[0].relforcerowsecurity, true);
      assert.ok(rlsRes.rows[0].comment && rlsRes.rows[0].comment.length > 10);
      assert.equal(rlsRes.rows[0].can_select, true);
      assert.equal(rlsRes.rows[0].can_insert, true);
      assert.equal(rlsRes.rows[0].can_update, true);
      assert.equal(rlsRes.rows[0].can_delete, true);
      assert.equal(rlsRes.rows[0].can_truncate, false);

      // Unscoped runtime queries fail closed under FORCE RLS.
      const unscoped = await appPool.query(`SELECT count(*)::int AS c FROM public.crm_rest_idempotency_keys`);
      assert.equal(unscoped.rows[0].c, 0);
    });

    it('survives restarts across two separate API instances, blocks payload mismatch with 409, and isolates tenants', async () => {
      const appInstance1 = makeApiInstance(ORG_A);
      const appInstance2 = makeApiInstance(ORG_A);

      const payload = JSON.stringify({
        name: 'Harbor Durable Systems',
        domain: 'harbordurable.example',
      });

      // 1. Instance 1 creates company with Idempotency-Key: k1
      const res1 = await appInstance1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: payload,
        }),
      );
      assert.equal(res1.status, 201);
      assert.equal(res1.headers.get('x-idempotency-key'), 'k1');
      assert.equal(res1.headers.get('x-idempotent-replayed'), null);
      const body1 = await res1.json();
      assert.equal(body1.ok, true);
      assert.ok(body1.record?.id);

      // 2. Instance 2 (fresh memory!) replays Idempotency-Key: k1 and gets identical record ID without inserting a second row
      const res2 = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: payload,
        }),
      );
      assert.equal(res2.status, 201);
      assert.equal(res2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(res2.headers.get('x-idempotency-replayed'), 'true');
      assert.equal(res2.headers.get('x-idempotency-key'), 'k1');
      const body2 = await res2.json();
      assert.equal(body2.record.id, body1.record.id);

      const countA1 = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'harbordurable.example'`,
      );
      assert.equal(countA1.rows[0].c, 1);

      // 3. Instance 2 reusing Idempotency-Key: k1 with a DIFFERENT payload returns HTTP 409
      const conflictRes = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({
            name: 'Different Payload Corp',
            domain: 'differentpayload.example',
          }),
        }),
      );
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      assert.equal(conflictBody.ok, false);
      assert.equal(conflictBody.error.code, 'IDEMPOTENCY_KEY_REUSED');
      assert.equal(conflictBody.error.remediation?.action, 'generate_fresh_idempotency_key');

      const countTampered = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'differentpayload.example'`,
      );
      assert.equal(countTampered.rows[0].c, 0);

      // 4. Tenant isolation: ORG_B cannot read ORG_A's receipt and can reuse Idempotency-Key: k1 independently
      const orgBReceipts = await withOrgReadQuery(
        appPool,
        ORG_B,
        `SELECT idempotency_key FROM public.crm_rest_idempotency_keys`,
      );
      assert.deepEqual(orgBReceipts.rows, []);

      const appOrgB = makeApiInstance(ORG_B);
      const resOrgB = await appOrgB.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_B, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({ name: 'Beta Isolated Corp', domain: 'betaisolated.example' }),
        }),
      );
      assert.equal(resOrgB.status, 201);
      assert.equal(resOrgB.headers.get('x-idempotent-replayed'), null);
      const bodyOrgB = await resOrgB.json();
      assert.notEqual(bodyOrgB.record.id, body1.record.id);

      // 5. Expiry reclamation: once k1 expires in Postgres, reusing k1 with a new payload succeeds cleanly
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET expires_at = now() - interval '5 seconds'
         WHERE idempotency_key = 'k1'`,
      );
      const afterExpiryRes = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({ name: 'Post Expiry Corp', domain: 'postexpiry.example' }),
        }),
      );
      assert.equal(afterExpiryRes.status, 201);
      assert.equal(afterExpiryRes.headers.get('x-idempotent-replayed'), null);
    });

    it('returns 409 IDEMPOTENCY_REQUEST_IN_PROGRESS with Retry-After on concurrent in-flight keys and releases keys on 5xx failures', async () => {
      const idemRepo = new CrmRestIdempotencyRepository(appPool);
      const path = '/v1/objects/company/records';
      const bodyStr = JSON.stringify({ name: 'InFlight Corp', domain: 'inflight.example' });
      const actorScope = buildRestIdempotencyActorScope('standalone_operator', 'POST', path);
      const digest = computeRestIdempotencyDigest('POST', path, bodyStr);

      // Hold an active in_progress claim as if another instance is mid-request.
      const firstClaim = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_inflight_1',
        requestDigestSha256: digest,
      });
      assert.equal(firstClaim.kind, 'claimed');

      const appInstance = makeApiInstance(ORG_A);
      const inFlightRes = await appInstance.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_inflight_1' }),
          body: bodyStr,
        }),
      );
      assert.equal(inFlightRes.status, 409);
      assert.equal(inFlightRes.headers.get('retry-after'), '1');
      const inFlightJson = await inFlightRes.json();
      assert.equal(inFlightJson.ok, false);
      assert.equal(inFlightJson.error.code, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');

      // Backdate updated_at to simulate a crashed worker (> 60s stale); retry reclaims and completes.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET updated_at = now() - interval '90 seconds'
         WHERE idempotency_key = 'k_inflight_1'`,
      );
      const reclaimedRes = await appInstance.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_inflight_1' }),
          body: bodyStr,
        }),
      );
      assert.equal(reclaimedRes.status, 201);
      const reclaimedBody = await reclaimedRes.json();
      assert.ok(reclaimedBody.record?.id);

      // Transient 5xx deletes the in_progress row so caller can safely retry with the same Idempotency-Key.
      const baseRepo = new CrmRepository(appPool);
      const origCreate = baseRepo.createRecord.bind(baseRepo);
      let attempts = 0;
      baseRepo.createRecord = async (...args) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('simulated transient 500 failure');
        }
        return origCreate(...args);
      };
      const flakyApp = makeApiInstance(ORG_A, baseRepo);
      const retryPayload = JSON.stringify({ name: 'Transient Retry Corp', domain: 'transientretry.example' });

      const failed500 = await flakyApp.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(failed500.status, 500);

      // Verify the in_progress row was released from PostgreSQL immediately on 500.
      const lingering = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_retry_500'`,
      );
      assert.deepEqual(lingering.rows, []);

      // Retry with the exact same Idempotency-Key now succeeds and persists the completed receipt.
      const recovered = await flakyApp.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(recovered.status, 201);
      const recoveredJson = await recovered.json();
      assert.ok(recoveredJson.record?.id);

      const replayedRecovered = await makeApiInstance(ORG_A).fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(replayedRecovered.status, 201);
      assert.equal(replayedRecovered.headers.get('x-idempotent-replayed'), 'true');
      assert.equal((await replayedRecovered.json()).record.id, recoveredJson.record.id);
      assert.equal(attempts, 2);
    });

    it('replays 204 No Content cleanly across instances without TypeError 500 or bogus content-type', async () => {
      const app1 = makeApiInstance(ORG_A);
      const app2 = makeApiInstance(ORG_A);

      // Provision a real SCIM user so DELETE /v1/scim/v2/Users/:id returns a real 204 No Content.
      const createRes = await app1.fetch(
        new Request('http://local/v1/scim/v2/Users', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            userName: `scim-204-${suffix}@harbor.example`,
            displayName: 'SCIM Delete Replay User',
            emails: [{ value: `scim-204-${suffix}@harbor.example`, primary: true }],
            active: true,
          }),
        }),
      );
      assert.equal(createRes.status, 201);
      const scimUser = await createRes.json();
      assert.ok(scimUser.id);

      const del1 = await app1.fetch(
        new Request(`http://local/v1/scim/v2/Users/${scimUser.id}`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_scim_del_204' }),
        }),
      );
      assert.equal(del1.status, 204);
      assert.equal(del1.headers.get('x-idempotency-key'), 'k_scim_del_204');
      assert.equal(del1.headers.get('x-idempotent-replayed'), null);
      assert.equal(del1.headers.get('content-type'), null);
      assert.equal(await del1.text(), '');

      // Replaying on a second fresh instance must return 204 with replay headers, never 500 TypeError.
      const del2 = await app2.fetch(
        new Request(`http://local/v1/scim/v2/Users/${scimUser.id}`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_scim_del_204' }),
        }),
      );
      assert.equal(del2.status, 204);
      assert.equal(del2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(del2.headers.get('x-idempotency-replayed'), 'true');
      assert.equal(del2.headers.get('x-idempotency-key'), 'k_scim_del_204');
      assert.equal(del2.headers.get('content-type'), null);
      assert.equal(await del2.text(), '');

      // Also verify the in-memory fallback replay branch on 204 No Content.
      const fallbackRepo = {
        pool: {
          connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
        },
        getOrgQuotas: async () => ({ api_rpm_limit: 1000 }),
      };
      const fallbackApp = createCrmApp({
        repo: fallbackRepo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      }).app;
      let fallbackCalls = 0;
      fallbackApp.delete('/v1/_test/null-body-204', () => {
        fallbackCalls += 1;
        return new Response(null, { status: 204 });
      });

      const fb1 = await fallbackApp.fetch(
        new Request('http://local/v1/_test/null-body-204', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_fb_204' }),
        }),
      );
      assert.equal(fb1.status, 204);
      assert.equal(fb1.headers.get('x-idempotency-key'), 'k_fb_204');
      assert.equal(fb1.headers.get('content-type'), null);

      const fb2 = await fallbackApp.fetch(
        new Request('http://local/v1/_test/null-body-204', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_fb_204' }),
        }),
      );
      assert.equal(fb2.status, 204);
      assert.equal(fb2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(fb2.headers.get('content-type'), null);
      assert.equal(fallbackCalls, 1);
    });

    it('never caches 403 WARRANT_REQUIRED and binds X-Archway-Warrant into the idempotency digest', async () => {
      let mailSentCount = 0;
      const validWarrant = 'war_v1.idem_quote_approved_001';
      const otherWarrant = 'war_v1.idem_quote_other_002';
      const strictLedger = {
        async propose() {
          return { status: 'pending_approval', actionId: 'act_pending_1', approvalUrl: 'https://ledger.example/a/1' };
        },
        async verifyWarrant(token) {
          if (token !== validWarrant) {
            return { valid: false, actionId: '', warrantToken: token, reason: 'invalid warrant' };
          }
          return { valid: true, actionId: 'act_idem_quote_1', warrantToken: token };
        },
        async complete(actionId, _token, outcome) {
          return { receiptId: `rcpt_${actionId}`, status: outcome };
        },
      };

      const makeGovernedApp = () =>
        createCrmApp({
          repo: new CrmRepository(appPool),
          events,
          mail: {
            provider: 'resend',
            send: async (msg) => {
              mailSentCount += 1;
              return { provider: 'resend', messageId: `re_idem_${mailSentCount}`, replyTo: msg.replyTo ?? null };
            },
          },
          mailFrom: 'quotes@archway.example',
          replyToDomain: 'inbound.archway.example',
          replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
          ledger: strictLedger,
          auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
        }).app;

      const app1 = makeGovernedApp();
      const companyRes = await app1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Warrant Retry Co', domain: `warrant-${suffix}.example` }),
        }),
      );
      assert.equal(companyRes.status, 201);
      const company = (await companyRes.json()).record;

      const dealRes = await app1.fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Warrant Retry Deal',
            company_id: company.id,
            amount_cents: 250_000,
          }),
        }),
      );
      assert.equal(dealRes.status, 201);
      const deal = (await dealRes.json()).record;

      const quoteRes = await app1.fetch(
        new Request(`http://local/v1/deals/${deal.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Warrant Retry Quote v1',
            recipient_email: 'buyer@warrant.example',
            currency: 'USD',
            line_items: [{ sku: 'PRO-1', name: 'Pro Seat', quantity: 5, unit_price_cents: 50_000 }],
          }),
        }),
      );
      assert.equal(quoteRes.status, 201);
      const quote = (await quoteRes.json()).quote;

      const issueBody = JSON.stringify({ recipient_email: 'buyer@warrant.example' });
      const issueUrl = `http://local/v1/quotes/${quote.id}/issue`;

      // 1. Warrantless call fails with 403 WARRANT_REQUIRED and MUST NOT cache or emit X-Idempotency-Key.
      const deniedRes = await app1.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_warrant_retry' }),
          body: issueBody,
        }),
      );
      assert.equal(deniedRes.status, 403);
      assert.equal((await deniedRes.json()).error.code, 'WARRANT_REQUIRED');
      assert.equal(deniedRes.headers.get('x-idempotency-key'), null);

      const after403 = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_warrant_retry'`,
      );
      assert.deepEqual(after403.rows, []);

      // 2. Retrying with the SAME Idempotency-Key plus a valid X-Archway-Warrant succeeds cleanly.
      const issuedRes = await app1.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': validWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(issuedRes.status, 200);
      assert.equal(issuedRes.headers.get('x-idempotency-key'), 'k_warrant_retry');
      assert.equal(issuedRes.headers.get('x-idempotent-replayed'), null);
      assert.equal((await issuedRes.json()).status, 'sent');
      assert.equal(mailSentCount, 1);

      // 3. Replaying with the exact same warrant replays cleanly without re-sending mail.
      const app2 = makeGovernedApp();
      const replayedRes = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': validWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(replayedRes.status, 200);
      assert.equal(replayedRes.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(mailSentCount, 1);

      // 4. Reusing the same Idempotency-Key without the warrant or with a different warrant returns 409 conflict.
      const noWarrantConflict = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_warrant_retry' }),
          body: issueBody,
        }),
      );
      assert.equal(noWarrantConflict.status, 409);
      assert.equal((await noWarrantConflict.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');

      const differentWarrantConflict = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': otherWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(differentWarrantConflict.status, 409);
      assert.equal((await differentWarrantConflict.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('includes canonical sorted query parameters in requestDigest and rejects differing query params with 409', async () => {
      const app1 = makeApiInstance(ORG_A);
      const app2 = makeApiInstance(ORG_A);

      // Create a non-default pipeline so DELETE ?dry_run=true returns 200 preview.
      const createPipRes = await app1.fetch(
        new Request('http://local/v1/pipelines', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            slug: 'partners_idem',
            name: 'Partners Idempotency Pipeline',
            stages: [
              { slug: 'discovery', name: 'Discovery', stage_category: 'open', probability_bps: 2000 },
              { slug: 'won', name: 'Won', stage_category: 'won', probability_bps: 10000 },
            ],
          }),
        }),
      );
      assert.equal(createPipRes.status, 201);

      // 1. DELETE /v1/pipelines/partners_idem?dry_run=true vs ?dry_run=false with the same Idempotency-Key -> 409
      const dryRunPreview = await app1.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(dryRunPreview.status, 200);
      assert.equal(dryRunPreview.headers.get('x-idempotency-key'), 'k_query_dryrun');

      const dryRunReplay = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(dryRunReplay.status, 200);
      assert.equal(dryRunReplay.headers.get('x-idempotent-replayed'), 'true');

      const liveDeleteMismatch = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=false', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(liveDeleteMismatch.status, 409);
      assert.equal((await liveDeleteMismatch.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');

      // 2. Equivalent query parameter order (?mode=archive&dry_run=true vs ?dry_run=true&mode=archive) replays cleanly.
      const orderA = await app1.fetch(
        new Request('http://local/v1/pipelines/partners_idem?mode=archive&dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_order' }),
        }),
      );
      assert.equal(orderA.status, 200);

      const orderB = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true&mode=archive', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_order' }),
        }),
      );
      assert.equal(orderB.status, 200);
      assert.equal(orderB.headers.get('x-idempotent-replayed'), 'true');

      // 3. DELETE /v1/agents/leases/:objectSlug/:recordId?lease_token=token_A vs ?lease_token=token_B -> 409
      const compRes = await app1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Lease Query Co', domain: `lease-query-${suffix}.example` }),
        }),
      );
      assert.equal(compRes.status, 201);
      const company = (await compRes.json()).record;

      const leaseA = await app1.fetch(
        new Request(`http://local/v1/agents/leases/company/${company.id}?lease_token=token_A`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_lease_token_diff' }),
        }),
      );
      assert.equal(leaseA.status, 200);

      const leaseB = await app2.fetch(
        new Request(`http://local/v1/agents/leases/company/${company.id}?lease_token=token_B`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_lease_token_diff' }),
        }),
      );
      assert.equal(leaseB.status, 409);
      assert.equal((await leaseB.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('enforces per-claim ownership predicate in complete() and release() after stale lock reclaim', async () => {
      const idemRepo = new CrmRestIdempotencyRepository(appPool);
      const path = '/v1/objects/company/records';
      const bodyStr = JSON.stringify({ name: 'Ownership Guard Corp' });
      const actorScope = buildRestIdempotencyActorScope('standalone_operator', 'POST', path);
      const digest = computeRestIdempotencyDigest('POST', path, bodyStr);

      // 1. Worker A acquires initial claim.
      const claimA = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(claimA.kind, 'claimed');
      assert.ok(typeof claimA.claimToken === 'string' && claimA.claimToken.length > 0);

      // 2. Worker A stalls past stale timeout; Worker B reclaims the lock.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET updated_at = clock_timestamp() - interval '90 seconds'
         WHERE idempotency_key = 'k_owner_predicate'`,
      );
      const claimB = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(claimB.kind, 'claimed');
      assert.notEqual(claimB.claimToken, claimA.claimToken);

      // 3. Late Worker A CANNOT release Worker B's active in_progress lock.
      const staleRelease = await idemRepo.release(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimA.claimToken,
      });
      assert.equal(staleRelease, false);

      // 4. Late Worker A CANNOT overwrite Worker B's active in_progress lock with complete().
      const staleComplete = await idemRepo.complete(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimA.claimToken,
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({ ok: true, owner: 'stale_A' }),
      });
      assert.equal(staleComplete, false);

      const midRow = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state, response_body FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_owner_predicate'`,
      );
      assert.equal(midRow.rows.length, 1);
      assert.equal(midRow.rows[0].state, 'in_progress');
      assert.equal(midRow.rows[0].response_body, null);

      // 5. Worker B completes cleanly with its own claimToken and subsequent replays return Worker B's response.
      const winnerComplete = await idemRepo.complete(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimB.claimToken,
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({ ok: true, owner: 'winner_B' }),
      });
      assert.equal(winnerComplete, true);

      const replay = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(replay.kind, 'replay');
      assert.equal(replay.statusCode, 201);
      assert.deepEqual(JSON.parse(replay.responseBody), { ok: true, owner: 'winner_B' });
    });

    it('skips streaming/binary/oversized/NUL-byte responses, handles complete() errors without 500, and omits X-Idempotency-Key when uncached', async () => {
      const app = makeApiInstance(ORG_A);

      // Mount test routes under /v1/* to exercise binary, NUL-byte, and Content-Length > 512KiB guards on live PG.
      app.post('/v1/_test/binary-pdf', () =>
        new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        }),
      );
      app.post('/v1/_test/raw-nul-body', () =>
        new Response('prefix\u0000suffix', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
      app.post('/v1/_test/oversized-body', () =>
        new Response('x'.repeat(600_000), {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': '600000' },
        }),
      );
      app.post('/v1/_test/oversized-no-cl', () =>
        new Response('y'.repeat(600_000), {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
      app.post('/v1/_test/export.csv', () =>
        new Response('id,name\n1,Harbor\n', {
          status: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
        }),
      );
      let auth401Calls = 0;
      app.post('/v1/_test/downstream-401', (c) => {
        auth401Calls += 1;
        if (auth401Calls === 1) {
          return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Upstream 401' } }, 401);
        }
        return c.json({ ok: true, attempt: auth401Calls }, 200);
      });

      // 1. /v1/agent/ask/stream and */export.csv are excluded from idempotency caching and emit no X-Idempotency-Key.
      const streamRes = await app.fetch(
        new Request('http://local/v1/agent/ask/stream', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_ask_stream_skip' }),
          body: JSON.stringify({ question: 'Which deals need attention?' }),
        }),
      );
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get('content-type') ?? '', /^text\/event-stream/i);
      assert.equal(streamRes.headers.get('x-idempotency-key'), null);
      await streamRes.text();

      const exportCsvRes = await app.fetch(
        new Request('http://local/v1/_test/export.csv', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_export_csv_skip' }),
          body: '{}',
        }),
      );
      assert.equal(exportCsvRes.status, 200);
      assert.equal(exportCsvRes.headers.get('x-idempotency-key'), null);

      // 2. Binary PDF response skips buffering, releases claim cleanly, and omits X-Idempotency-Key.
      const binaryRes = await app.fetch(
        new Request('http://local/v1/_test/binary-pdf', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_binary_skip' }),
          body: '{}',
        }),
      );
      assert.equal(binaryRes.status, 200);
      assert.equal(binaryRes.headers.get('x-idempotency-key'), null);

      // 3. Body containing raw NUL byte (\u0000) does not crash PG UTF-8 insert, releases claim, omits X-Idempotency-Key.
      const nulRes = await app.fetch(
        new Request('http://local/v1/_test/raw-nul-body', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_nul_skip' }),
          body: '{}',
        }),
      );
      assert.equal(nulRes.status, 200);
      assert.equal(nulRes.headers.get('x-idempotency-key'), null);
      assert.equal(await nulRes.text(), 'prefix\u0000suffix');

      // 4. Oversized (> 512 KiB) responses (both with and without Content-Length) skip caching and omit X-Idempotency-Key.
      const oversizedRes = await app.fetch(
        new Request('http://local/v1/_test/oversized-body', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_oversized_skip' }),
          body: '{}',
        }),
      );
      assert.equal(oversizedRes.status, 200);
      assert.equal(oversizedRes.headers.get('x-idempotency-key'), null);
      assert.equal((await oversizedRes.text()).length, 600_000);

      const oversizedNoClRes = await app.fetch(
        new Request('http://local/v1/_test/oversized-no-cl', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_oversized_nocl_skip' }),
          body: '{}',
        }),
      );
      assert.equal(oversizedNoClRes.status, 200);
      assert.equal(oversizedNoClRes.headers.get('x-idempotency-key'), null);
      assert.equal((await oversizedNoClRes.text()).length, 600_000);

      // 5. Downstream 401 is not cached and allows retry with the same Idempotency-Key.
      const first401 = await app.fetch(
        new Request('http://local/v1/_test/downstream-401', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_downstream_401' }),
          body: '{}',
        }),
      );
      assert.equal(first401.status, 401);
      assert.equal(first401.headers.get('x-idempotency-key'), null);

      const retryAfter401 = await app.fetch(
        new Request('http://local/v1/_test/downstream-401', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_downstream_401' }),
          body: '{}',
        }),
      );
      assert.equal(retryAfter401.status, 200);
      assert.equal(retryAfter401.headers.get('x-idempotency-key'), 'k_downstream_401');
      assert.equal((await retryAfter401.json()).attempt, 2);

      // Verify zero lingering rows for all skipped/uncached keys.
      const skippedRows = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT idempotency_key
         FROM public.crm_rest_idempotency_keys
         WHERE idempotency_key IN (
           'k_ask_stream_skip',
           'k_export_csv_skip',
           'k_binary_skip',
           'k_nul_skip',
           'k_oversized_skip',
           'k_oversized_nocl_skip'
         )`,
      );
      assert.deepEqual(skippedRows.rows, []);

      // 5. If restIdempotency.complete() throws after a committed write, response stays 201 (not 500),
      //    omits X-Idempotency-Key, and releases the in_progress claim cleanly.
      const origComplete = CrmRestIdempotencyRepository.prototype.complete;
      CrmRestIdempotencyRepository.prototype.complete = async () => {
        throw new Error('simulated transient pg failure during idempotency complete');
      };
      try {
        const resAfterCompleteErr = await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_error' }),
            body: JSON.stringify({
              name: 'Committed Despite Complete Error Co',
              domain: `complete-err-${suffix}.example`,
            }),
          }),
        );
        assert.equal(resAfterCompleteErr.status, 201);
        assert.equal(resAfterCompleteErr.headers.get('x-idempotency-key'), null);
        const created = await resAfterCompleteErr.json();
        assert.equal(created.ok, true);
        assert.ok(created.record?.id);
      } finally {
        CrmRestIdempotencyRepository.prototype.complete = origComplete;
      }

      const persistedCompany = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = $1`,
        [`complete-err-${suffix}.example`],
      );
      assert.equal(persistedCompany.rows[0].c, 1);

      const lingeringCompleteErr = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT idempotency_key FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_complete_error'`,
      );
      assert.deepEqual(lingeringCompleteErr.rows, []);
    });
  },
);
