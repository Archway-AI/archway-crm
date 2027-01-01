import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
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
    assert.match(spec.info.summary, /94 tables/);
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

    function makeApiInstance(orgId, repoOverride) {
      const repo = repoOverride ?? new CrmRepository(appPool);
      return createCrmApp({
        repo,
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
      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const adminUrl = new URL(ADMIN_URL);
      adminUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(adminUrl.toString(), { max: 4, pipeline: false });
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(adminUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 6, pipeline: false });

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
    });

    after(async () => {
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
  },
);
