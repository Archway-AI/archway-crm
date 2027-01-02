import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2ChunkUploadSchema,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { parseBooleanFlag, resolveApiUrl, runCliImportCommand } from '../dist/index.js';

describe('Wave 12A CLI import v2 parity (chunked upload, status, rollback, maps, reconciliation)', () => {
  it('auto-chunks large CSVs (>500 rows), sends activities + maps + preserve-custom-schema, writes reconciliation, and supports status + rollback --force', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-cli-w12a-'));
    try {
      // Build 620-row companies CSV (> 500 default chunk size -> 2 chunks)
      const companyLines = ['Record ID,Name,Domain,Company Owner,Segment'];
      for (let i = 1; i <= 620; i += 1) {
        companyLines.push(`co_${i},Company ${i},co${i}.example,hs_owner_1,Enterprise`);
      }
      const companiesPath = join(dir, 'companies.csv');
      const activitiesPath = join(dir, 'activities.csv');
      const ownerMapPath = join(dir, 'owners.json');
      const pipelineMapPath = join(dir, 'pipelines.json');
      const stageMapPath = join(dir, 'stages.json');
      const recOutPath = join(dir, 'reconciliation.json');

      writeFileSync(companiesPath, `${companyLines.join('\n')}\n`, 'utf8');
      writeFileSync(
        activitiesPath,
        [
          'hs_object_id,hs_engagement_type,hs_timestamp,hs_note_body,company_domain,hubspot_owner_id',
          'act_1,NOTE,2026-03-01T10:00:00Z,Kickoff call notes,co1.example,hs_owner_1',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(ownerMapPath, JSON.stringify({ hs_owner_1: 'alice_ae' }), 'utf8');
      writeFileSync(pipelineMapPath, JSON.stringify({ 'Legacy Pipe': 'enterprise' }), 'utf8');
      writeFileSync(stageMapPath, JSON.stringify({ 'Qualified Lead': 'qualification' }), 'utf8');

      const jobId = '01950000-0000-7000-8000-00000000012a';
      const planSha = 'f'.repeat(64);
      const calls = [];

      const mockFetch = async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method ?? 'GET');
        const body = init.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method, url: u, body, headers: init.headers });

        if (method === 'POST' && u.endsWith('/v1/migrations/jobs')) {
          return new Response(
            JSON.stringify({ ok: true, job: { id: jobId, source: body.source, status: 'staging' } }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'POST' && u.endsWith(`/v1/migrations/jobs/${jobId}/chunks`)) {
          // Verify SHA-256 matches exact payload_csv
          assert.equal(body.file_sha256, sha256Hex(body.payload_csv));
          return new Response(
            JSON.stringify({
              ok: true,
              chunk: {
                entity_type: body.entity_type,
                chunk_index: body.chunk_index,
                file_sha256: body.file_sha256,
                row_start: body.row_start,
                row_count: body.row_count,
                status: 'staged',
              },
              job: { id: jobId, status: 'staging' },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'POST' && u.endsWith(`/v1/migrations/jobs/${jobId}/plan`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              plan: {
                job_id: jobId,
                status: 'planning',
                plan_sha256: planSha,
                staged_chunks: 3,
                would_create: { company: 620, activity: 1 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'POST' && u.endsWith(`/v1/migrations/jobs/${jobId}/commit`)) {
          assert.equal(body.expected_plan_sha256, planSha);
          return new Response(
            JSON.stringify({
              ok: true,
              job: { id: jobId, status: 'completed' },
              reconciliation: {
                job_id: jobId,
                balanced: true,
                deltas: { companies: 620, activities: 1 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'GET' && u.endsWith(`/v1/migrations/jobs/${jobId}`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              job: { id: jobId, status: 'completed' },
              chunks: [{ entity_type: 'company', chunk_index: 0, status: 'committed' }],
              items_summary: { company: { created: 620, updated: 0, skipped: 0, rejected: 0, orphaned: 0 } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'GET' && u.endsWith(`/v1/migrations/jobs/${jobId}/reconciliation`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              reconciliation: { job_id: jobId, balanced: true, deltas: { companies: 620, activities: 1 } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'POST' && u.endsWith(`/v1/migrations/jobs/${jobId}/rollback`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              rollback: {
                job_id: jobId,
                status: 'rolled_back',
                dry_run: false,
                reverted_created: 621,
                reverted_updated: 0,
                skipped_modified: 0,
                preserved_suppressions_count: 2,
                conflicts: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      };

      // 1. Full chunked import over HTTP API
      const importCode = await runCliImportCommand(
        [],
        {
          source: 'hubspot',
          'api-url': 'http://127.0.0.1:4201',
          token: 'test_token_1234',
          org: 'org_cli_w12a',
          companies: companiesPath,
          activities: activitiesPath,
          'owner-map': ownerMapPath,
          'pipeline-map': pipelineMapPath,
          'stage-map': stageMapPath,
          'date-format': 'iso',
          'preserve-custom-schema': true,
          'reconciliation-out': recOutPath,
        },
        { fetchImpl: mockFetch, resolveApiUrl, parseBooleanFlag },
      );
      assert.equal(importCode, 0);

      // Verify create job options
      const createCall = calls.find((c) => c.url.endsWith('/v1/migrations/jobs'));
      assert.ok(createCall);
      assert.equal(createCall.body.source, 'hubspot');
      assert.equal(createCall.body.options.date_format, 'iso');
      assert.equal(createCall.body.options.preserve_custom_schema, true);
      assert.deepEqual(createCall.body.options.owner_map, { hs_owner_1: 'alice_ae' });
      assert.deepEqual(createCall.body.options.pipeline_map, { 'Legacy Pipe': 'enterprise' });
      assert.deepEqual(createCall.body.options.stage_map, { 'Qualified Lead': 'qualification' });

      // Verify auto-chunking: 620 companies -> 2 chunks (500 + 120), 1 activity -> 1 chunk
      const chunkCalls = calls.filter((c) => c.url.endsWith('/chunks'));
      assert.equal(chunkCalls.length, 3);
      assert.equal(chunkCalls[0].body.entity_type, 'company');
      assert.equal(chunkCalls[0].body.chunk_index, 0);
      assert.equal(chunkCalls[0].body.row_start, 0);
      assert.equal(chunkCalls[0].body.row_count, 500);
      assert.equal(chunkCalls[1].body.entity_type, 'company');
      assert.equal(chunkCalls[1].body.chunk_index, 1);
      assert.equal(chunkCalls[1].body.row_start, 500);
      assert.equal(chunkCalls[1].body.row_count, 120);
      assert.equal(chunkCalls[2].body.entity_type, 'activity');
      assert.equal(chunkCalls[2].body.row_count, 1);

      // Verify reconciliation file written
      const writtenRec = JSON.parse(readFileSync(recOutPath, 'utf8'));
      assert.equal(writtenRec.job_id, jobId);
      assert.equal(writtenRec.balanced, true);

      // 2. archway-crm import status <jobId>
      const statusCode = await runCliImportCommand(
        ['status', jobId],
        { 'api-url': 'http://127.0.0.1:4201', token: 'test_token_1234', org: 'org_cli_w12a' },
        { fetchImpl: mockFetch, resolveApiUrl, parseBooleanFlag },
      );
      assert.equal(statusCode, 0);

      // 3. archway-crm import rollback <jobId> --force
      const rollbackCode = await runCliImportCommand(
        ['rollback', jobId],
        {
          'api-url': 'http://127.0.0.1:4201',
          token: 'test_token_1234',
          org: 'org_cli_w12a',
          force: true,
          reason: 'Operator re-export',
        },
        { fetchImpl: mockFetch, resolveApiUrl, parseBooleanFlag },
      );
      assert.equal(rollbackCode, 0);
      const rollbackCall = calls.find((c) => c.url.endsWith('/rollback'));
      assert.ok(rollbackCall);
      assert.equal(rollbackCall.body.force, true);
      assert.equal(rollbackCall.body.reason, 'Operator re-export');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-5: splits 500 x 9,000-char notes CSV (~4.5 MB) into multiple valid <4 MiB chunks and fails cleanly on a single oversized row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-cli-w15a-bytes-'));
    try {
      const noteBody = 'B'.repeat(9_000);
      const lines = ['hs_object_id,hs_engagement_type,hs_timestamp,hs_note_body,contact_email'];
      for (let i = 1; i <= 500; i += 1) {
        lines.push(`n_${i},NOTE,2026-06-16T15:45:00Z,"${noteBody}",ada@acme.example`);
      }
      const notesPath = join(dir, 'notes.csv');
      writeFileSync(notesPath, `${lines.join('\n')}\n`, 'utf8');

      const jobId = '01950000-0000-7000-8000-0000000015a5';
      const uploadedChunks = [];
      const mockFetch = async (url, init = {}) => {
        const u = String(url);
        const body = init.body ? JSON.parse(String(init.body)) : null;
        if (u.endsWith('/v1/migrations/jobs')) {
          return new Response(JSON.stringify({ ok: true, job: { id: jobId, status: 'staging' } }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.endsWith(`/v1/migrations/jobs/${jobId}/chunks`)) {
          // Validate EVERY chunk against migrationV2ChunkUploadSchema & < 4 MiB limit!
          const parsed = migrationV2ChunkUploadSchema.parse(body);
          assert.ok(Buffer.byteLength(parsed.payload_csv, 'utf8') < MAX_MIGRATION_V2_CHUNK_CSV_BYTES);
          uploadedChunks.push(parsed);
          return new Response(
            JSON.stringify({ ok: true, chunk: { chunk_index: parsed.chunk_index, status: 'staged' }, job: { id: jobId, status: 'staging' } }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith(`/v1/migrations/jobs/${jobId}/plan`)) {
          return new Response(
            JSON.stringify({ ok: true, plan: { job_id: jobId, status: 'planning', plan_sha256: 'c'.repeat(64) } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected request: ${u}`);
      };

      const exitCode = await runCliImportCommand(
        [],
        {
          source: 'hubspot',
          'api-url': 'http://127.0.0.1:4201',
          token: 'test_token_1234',
          org: 'org_cli_w15a',
          activities: notesPath,
          'dry-run': true,
        },
        { fetchImpl: mockFetch, resolveApiUrl, parseBooleanFlag },
      );
      assert.equal(exitCode, 0);
      assert.ok(uploadedChunks.length >= 2, `Expected >= 2 chunks for ~4.5 MB notes CSV, got ${uploadedChunks.length}`);
      assert.equal(
        uploadedChunks.reduce((sum, c) => sum + (c.row_count ?? 0), 0),
        500,
      );

      // Single oversized row fails cleanly with exit code 1 (never sends >4 MiB chunk)
      const hugePath = join(dir, 'huge-row.csv');
      writeFileSync(hugePath, `hs_object_id,hs_note_body\nhuge_1,"${'Z'.repeat(2_600_000)}"\n`, 'utf8');
      let chunkSent = false;
      const oversizedCode = await runCliImportCommand(
        [],
        {
          source: 'hubspot',
          'api-url': 'http://127.0.0.1:4201',
          token: 'test_token_1234',
          org: 'org_cli_w15a',
          activities: hugePath,
          'dry-run': true,
        },
        {
          fetchImpl: async (url) => {
            if (String(url).endsWith('/v1/migrations/jobs')) {
              return new Response(JSON.stringify({ ok: true, job: { id: jobId, status: 'staging' } }), {
                status: 201,
                headers: { 'content-type': 'application/json' },
              });
            }
            chunkSent = true;
            throw new Error('Should never upload oversized row');
          },
          resolveApiUrl,
          parseBooleanFlag,
        },
      );
      assert.equal(oversizedCode, 1);
      assert.equal(chunkSent, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
