import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2ChunkUploadSchema,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');

const proxyRoute = require('../src/app/api/crm/[...path]/route.ts');
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');
const {
  MigrationDryRunSummary,
  MigrationReconciliationPanel,
  MigrationStudioDialog,
  classifyRollbackConflicts,
  computeReconciliationClean,
  formatCurrencyCentsMap,
} = require('../src/components/MigrationStudioDialog.tsx');

function flattenText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (typeof node === 'object' && node.props) return flattenText(node.props.children);
  return '';
}

function findElements(tree, predicate, out = []) {
  if (tree == null || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) {
    for (const child of tree) findElements(child, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (tree.props) {
    if (tree.props.children !== undefined) findElements(tree.props.children, predicate, out);
    if (tree.props.actions !== undefined) findElements(tree.props.actions, predicate, out);
    if (tree.props.menu !== undefined) findElements(tree.props.menu, predicate, out);
  }
  return out;
}

function mountWizard(Component, initialProps) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks = [];
  let cursor = 0;
  let tree = null;
  let currentProps = initialProps;

  const render = () => {
    cursor = 0;
    const prev = internals.H;
    internals.H = {
      readContext: (ctx) => ctx._currentValue,
      useContext: (ctx) => ctx._currentValue,
      useState: (initial) => {
        const idx = cursor++;
        if (idx >= hooks.length) {
          hooks.push({ value: typeof initial === 'function' ? initial() : initial });
        }
        const slot = hooks[idx];
        const setState = (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next;
          render();
        };
        return [slot.value, setState];
      },
      useRef: (initial) => {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push({ current: initial });
        return hooks[idx];
      },
      useEffect: () => {
        cursor++;
      },
      useLayoutEffect: () => {
        cursor++;
      },
      useMemo: (fn) => {
        const idx = cursor++;
        const value = fn();
        hooks[idx] = { value };
        return value;
      },
      useCallback: (fn) => {
        const idx = cursor++;
        hooks[idx] = { fn };
        return fn;
      },
      useId: () => `id-${cursor++}`,
    };
    try {
      tree = Component(currentProps);
    } finally {
      internals.H = prev;
    }
    return tree;
  };

  render();
  return {
    getTree: () => tree,
    rerender: (nextProps) => {
      currentProps = nextProps;
      return render();
    },
  };
}

async function invokePreview(method, segments, body, query = '') {
  const prevApiUrl = process.env.CRM_API_URL;
  const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
  process.env.CRM_API_URL = '';
  process.env.ARCHWAY_PREVIEW_MODE = '1';
  try {
    const req = new NextRequest(`http://127.0.0.1:3020/api/crm/${segments.join('/')}${query}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return await proxyRoute[method](req, { params: Promise.resolve({ path: segments }) });
  } finally {
    if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
    else process.env.CRM_API_URL = prevApiUrl;
    if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
    else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
  }
}

describe('Wave 14A Migration Studio UX, CsvImportWizardDialog completion persistence, and preview simulator', () => {
  it('renders full dry-run summary including suppressions, dedupe conflicts, Folk lists, currency totals, and warnings', () => {
    const html = renderToStaticMarkup(
      createElement(MigrationDryRunSummary, {
        plan: {
          job_id: '01950000-0000-7000-8000-0000000014a1',
          status: 'planned',
          plan_sha256: 'a'.repeat(64),
          staged_chunks: 3,
          dedupe_strategy: 'fail',
          has_blocking_conflicts: true,
          would_create: { company: 2, person: 1, deal: 1, list: 2, list_entry: 3 },
          would_update: { company: 0, person: 0, deal: 0 },
          would_unchanged: { company: 1 },
          would_skip: { person: 2 },
          would_reject: { company: 1 },
          totals_by_entity: {
            company: { source_rows: 4, created: 2, updated: 0, unchanged: 1, skipped: 0, rejected: 1, orphaned: 0, balanced: true },
            person: { source_rows: 3, created: 1, updated: 0, unchanged: 0, skipped: 2, rejected: 0, orphaned: 0, balanced: true },
          },
          lists_to_create: 2,
          list_entries_to_create: 3,
          total_deal_amount_by_currency: { USD: 4_500_000, EUR: 1_250_000 },
          unmapped_owners: ['hs_legacy_owner'],
          unmapped_stages: ['Mystery Stage'],
          stage_distribution: [],
          custom_fields_to_register: [],
          orphaned_associations: [],
          conflicts: [],
          dedupe_conflicts: [
            {
              entity_type: 'company',
              source_row_number: 2,
              match_key: 'acme.example',
              reason: 'duplicate_conflict',
              message: 'Existing company matched "acme.example" under dedupe_strategy=fail',
            },
          ],
          suppressed_contacts: 2,
          suppressed_emails: ['optout1@acme.example', 'optout2@acme.example'],
          warnings: ['Ambiguous numeric separator detected on row 4'],
        },
      }),
    );

    assert.match(html, /Commit blocked by duplicate conflicts/);
    assert.match(html, /Suppressions detected:.*2/);
    assert.match(html, /optout1@acme\.example/);
    assert.match(html, /Planned lists:.*2 list\(s\), 3 list membership\(s\)/);
    assert.match(html, /EUR 12,500\.00/);
    assert.match(html, /USD 45,000\.00/);
    assert.match(html, /Existing company matched/);
    assert.match(html, /Ambiguous numeric separator detected on row 4/);
    assert.match(html, /Unchanged/);
    assert.match(html, /Skipped/);
    assert.match(html, /Rejected/);
    assert.deepEqual(formatCurrencyCentsMap({ USD: 12345, EUR: 50000 }), ['EUR 500.00', 'USD 123.45']);
    // Wave 17A P0-5A: ISO-4217 minor-unit exponents for 0-decimal (JPY), 2-decimal (USD), and 3-decimal (KWD) currencies
    assert.deepEqual(
      formatCurrencyCentsMap({ JPY: 120_000, USD: 12_345, KWD: 123_456 }),
      ['JPY 120,000', 'KWD 123.456', 'USD 123.45'],
    );
    const multiCcyHtml = renderToStaticMarkup(
      createElement(MigrationDryRunSummary, {
        plan: {
          job_id: '01950000-0000-7000-8000-0000000017a1',
          status: 'planning',
          plan_sha256: 'd'.repeat(64),
          staged_chunks: 1,
          would_create: { deal: 3 },
          would_update: {},
          total_deal_amount_by_currency: { JPY: 120_000, USD: 12_345, KWD: 123_456 },
          unmapped_owners: [],
          unmapped_stages: [],
          stage_distribution: [],
          custom_fields_to_register: [],
          orphaned_associations: [],
          conflicts: [],
          suppressed_contacts: 0,
          warnings: [],
        },
      }),
    );
    assert.match(multiCcyHtml, /JPY 120,000/);
    assert.doesNotMatch(multiCcyHtml, /JPY 1,200\.00/);
    assert.match(multiCcyHtml, /KWD 123\.456/);
    assert.doesNotMatch(multiCcyHtml, /KWD 1,234\.56/);
    assert.match(multiCcyHtml, /USD 123\.45/);
  });

  it('renders balanced vs clean badges, staged purge button, dependent-work conflict guard (no destructive force override), and partially_rolled_back details', () => {
    const conflicts = [
      {
        entity_type: 'deal',
        record_id: '01950000-0000-7000-8000-00000000d001',
        reason: 'external_dependent_work',
        dependent_table: 'crm_quotes',
        dependent_count: 1,
      },
    ];
    assert.deepEqual(classifyRollbackConflicts(conflicts), {
      hasDependentWork: true,
      hasTimestampEdits: false,
      dependentTables: ['crm_quotes'],
    });

    const reconciliation = {
      job_id: '01950000-0000-7000-8000-0000000014a2',
      source: 'hubspot',
      status: 'completed',
      balanced: true,
      clean: false,
      file_hashes: {
        person: {
          chunk_count: 1,
          total_rows: 3,
          combined_sha256: 'b'.repeat(64),
        },
        last_plan_sha256: 'c'.repeat(64),
        staged_payloads_purged_at: '2027-01-01T12:00:00.000Z',
      },
      before_totals: {},
      after_totals: {},
      deltas: { people: 1 },
      totals_by_entity: {
        person: {
          source_rows: 3,
          created: 1,
          updated: 0,
          unchanged: 0,
          skipped: 2,
          rejected: 0,
          orphaned: 0,
          unaccounted: 0,
          balanced: true,
        },
      },
      orphaned_associations: [],
      warnings: [],
    };
    assert.equal(computeReconciliationClean(reconciliation), false);

    const conflictHtml = renderToStaticMarkup(
      createElement(MigrationReconciliationPanel, {
        reconciliation,
        rollbackResult: null,
        rollbackConflict: {
          message: 'Post-migration draft quote exists on imported deal.',
          modifiedRecordIds: ['01950000-0000-7000-8000-00000000d001'],
          conflicts,
        },
        purgeNotice: 'Staged CSV payloads purged for job 01950000 (1 chunk(s) cleared; reconciliation audit retained).',
        busy: false,
        onOpenRollbackConfirm: () => {},
        onResolveRollbackConflict: () => {},
        onPurgeStaged: () => {},
      }),
    );

    assert.match(conflictHtml, /Accounting:.*Balanced/);
    assert.match(conflictHtml, /Outcome:.*Needs Review/);
    assert.match(conflictHtml, /Purge Staged CSVs/);
    assert.match(conflictHtml, /Download Row-Level Reconciliation CSV/);
    assert.match(conflictHtml, /Verified SHA-256 File Digests/);
    assert.match(conflictHtml, /bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);
    assert.doesNotMatch(
      conflictHtml,
      /<code>last_plan_sha256<\/code>|<code>staged_payloads_purged_at<\/code>|0 chunk\(s\), 0 rows/,
      'Metadata string entries in file_hashes must not render as fake 0-chunk digest rows',
    );
    assert.match(conflictHtml, /dependent work in crm_quotes: 1/);
    assert.match(conflictHtml, /Roll back unmodified records only \(preserve dependent work\)/);
    assert.doesNotMatch(
      conflictHtml,
      /Force rollback/,
      'Destructive force rollback button MUST NOT be shown when external dependent work exists',
    );

    const partialHtml = renderToStaticMarkup(
      createElement(MigrationReconciliationPanel, {
        reconciliation,
        rollbackResult: {
          job_id: reconciliation.job_id,
          status: 'partially_rolled_back',
          dry_run: false,
          reverted_created: 4,
          reverted_updated: 1,
          skipped_modified: 2,
          preserved_suppressions_count: 1,
          conflicts: [],
          skipped_conflicts: conflicts,
        },
        rollbackConflict: null,
        purgeNotice: null,
        busy: false,
        onOpenRollbackConfirm: () => {},
        onResolveRollbackConflict: () => {},
        onPurgeStaged: () => {},
      }),
    );
    assert.match(partialHtml, /partially_rolled_back/);
    assert.match(partialHtml, /Partial rollback complete/);
    assert.match(partialHtml, /Preserved.*deal:01950000-0000-7000-8000-00000000d001/);
  });

  it('keeps MigrationStudioDialog open in CsvImportWizardDialog when onCompleted triggers parent refresh', () => {
    const importedSummaries = [];
    const mounted = mountWizard(CsvImportWizardDialog, {
      objectSlug: 'company',
      objectLabel: 'Companies',
      open: true,
      onClose: () => {},
      onImported: (summary) => importedSummaries.push(summary),
    });

    const openBtn = findElements(
      mounted.getTree(),
      (el) => typeof el?.props?.onClick === 'function' && /Migration Studio/i.test(flattenText(el)),
    )[0];
    assert.ok(openBtn, 'Expected Open Migration Studio button in CsvImportWizardDialog');
    openBtn.props.onClick();

    const studioBefore = findElements(mounted.getTree(), (el) => el?.type === MigrationStudioDialog)[0];
    assert.ok(studioBefore, 'Expected MigrationStudioDialog child');
    assert.equal(studioBefore.props.open, true, 'MigrationStudioDialog should open when clicked');

    studioBefore.props.onCompleted('Migration abc12345 committed (+2 companies).');

    assert.deepEqual(importedSummaries, ['Migration abc12345 committed (+2 companies).']);
    const studioAfter = findElements(mounted.getTree(), (el) => el?.type === MigrationStudioDialog)[0];
    assert.equal(
      studioAfter.props.open,
      true,
      'MigrationStudioDialog MUST stay open on reconciliation step after onCompleted refreshes parent data',
    );
  });

  it('runs complete Migration v2 lifecycle in preview simulator with Cache-Control: no-store', async () => {
    // 1. Create Folk job
    const createRes = await invokePreview('POST', ['migrations', 'jobs'], {
      source: 'folk',
      options: { dedupe_strategy: 'update' },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.headers.get('cache-control'), 'no-store');
    const createJson = await createRes.json();
    assert.equal(createJson.ok, true);
    assert.equal(createJson.previewMode, true);
    const jobId = createJson.job.id;
    assert.ok(jobId);

    // 2. List jobs includes created job
    const listRes = await invokePreview('GET', ['migrations', 'jobs'], undefined, '?limit=10');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get('cache-control'), 'no-store');
    const listJson = await listRes.json();
    assert.ok(listJson.jobs.some((j) => j.id === jobId));

    // 3. Bad SHA-256 rejected 422
    const peopleCsv = [
      'Full Name,Email,Groups',
      'Missing Email One,,',
      'Missing Email Two,,',
      'Clara Preview,clara@preview-folk.example,Prospects',
    ].join('\n');
    const badChunk = await invokePreview('POST', ['migrations', 'jobs', jobId, 'chunks'], {
      entity_type: 'person',
      chunk_index: 0,
      file_sha256: '0'.repeat(64),
      row_start: 0,
      row_count: 3,
      payload_csv: peopleCsv,
    });
    assert.equal(badChunk.status, 422);
    assert.equal(badChunk.headers.get('cache-control'), 'no-store');

    // 4. Valid chunk upload
    const okChunk = await invokePreview('POST', ['migrations', 'jobs', jobId, 'chunks'], {
      entity_type: 'person',
      chunk_index: 0,
      file_sha256: sha256Hex(peopleCsv),
      row_start: 0,
      row_count: 3,
      payload_csv: peopleCsv,
    });
    assert.equal(okChunk.status, 201);
    assert.equal(okChunk.headers.get('cache-control'), 'no-store');

    // 5. Dry-run plan reports Folk lists + explicit skipped=2, unchanged=0
    const planRes = await invokePreview('POST', ['migrations', 'jobs', jobId, 'plan'], {});
    assert.equal(planRes.status, 200);
    assert.equal(planRes.headers.get('cache-control'), 'no-store');
    const planJson = await planRes.json();
    assert.equal(planJson.plan.lists_to_create, 1);
    assert.equal(planJson.plan.list_entries_to_create, 1);
    assert.equal(planJson.plan.totals_by_entity.person.skipped, 2);
    assert.equal(planJson.plan.totals_by_entity.person.unchanged, 0);
    assert.equal(planJson.plan.totals_by_entity.person.created, 1);

    // 6. Commit returns balanced=true, clean=false
    const commitRes = await invokePreview('POST', ['migrations', 'jobs', jobId, 'commit'], {
      expected_plan_sha256: planJson.plan.plan_sha256,
    });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.headers.get('cache-control'), 'no-store');
    const commitJson = await commitRes.json();
    assert.equal(commitJson.job.status, 'completed');
    assert.equal(commitJson.reconciliation.balanced, true);
    assert.equal(commitJson.reconciliation.clean, false);

    // 7. CSV reconciliation download includes both skipped missing_identity_key rows
    const csvRes = await invokePreview('GET', ['migrations', 'jobs', jobId, 'reconciliation'], undefined, '?format=csv');
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.headers.get('cache-control'), 'no-store');
    const csvText = await csvRes.text();
    assert.match(csvText, /person,0,1,skipped,missing_identity_key/);
    assert.match(csvText, /person,0,2,skipped,missing_identity_key/);

    // 8. Rollback + Staged payload purge
    const rbRes = await invokePreview('POST', ['migrations', 'jobs', jobId, 'rollback'], {});
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.headers.get('cache-control'), 'no-store');
    assert.equal((await rbRes.json()).rollback.status, 'rolled_back');

    const purgeRes = await invokePreview('DELETE', ['migrations', 'jobs', jobId, 'staged-payloads']);
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.headers.get('cache-control'), 'no-store');
    const purgeJson = await purgeRes.json();
    assert.equal(purgeJson.purge.job_id, jobId);
    assert.equal(purgeJson.purge.purged_chunks, 1);
    assert.equal(purgeJson.purge.reconciliation_retained, true);

    const purgeAgain = await invokePreview('DELETE', ['migrations', 'jobs', jobId, 'staged-payloads']);
    assert.equal(purgeAgain.status, 200);
    assert.equal((await purgeAgain.json()).purge.purged_chunks, 0);
  });

  it('persists /plan dedupe_strategy and appends deduplicated items across multi-step chunk_limit commits in preview simulator', async () => {
    // 1. /plan override dedupe_strategy='fail' persists into job options and blocks /commit on demo duplicate
    const failJobRes = await invokePreview('POST', ['migrations', 'jobs'], {
      source: 'hubspot',
      options: { dedupe_strategy: 'update' },
    });
    assert.equal(failJobRes.status, 201);
    const failJobId = (await failJobRes.json()).job.id;

    // DEMO_COMPANIES includes pacificcraft.co — staging it and planning with dedupe_strategy='fail' must persist and block /commit with 409 DEDUPE_CONFLICT
    const dupCsv = 'Record ID,Name,Domain\nhs_1,Pacific Craft Grocers,pacificcraft.co\n';
    const stageDup = await invokePreview('POST', ['migrations', 'jobs', failJobId, 'chunks'], {
      entity_type: 'company',
      chunk_index: 0,
      file_sha256: sha256Hex(dupCsv),
      row_start: 0,
      row_count: 1,
      payload_csv: dupCsv,
    });
    assert.equal(stageDup.status, 201);

    const failPlan = await invokePreview('POST', ['migrations', 'jobs', failJobId, 'plan'], {
      dedupe_strategy: 'fail',
    });
    assert.equal(failPlan.status, 200);
    const failPlanJson = await failPlan.json();
    assert.equal(failPlanJson.plan.dedupe_strategy, 'fail');
    assert.equal(failPlanJson.plan.has_blocking_conflicts, true);

    const detailAfterPlan = await invokePreview('GET', ['migrations', 'jobs', failJobId]);
    assert.equal(detailAfterPlan.status, 200);
    assert.equal((await detailAfterPlan.json()).job.options_json.dedupe_strategy, 'fail');

    const blockedCommit = await invokePreview('POST', ['migrations', 'jobs', failJobId, 'commit'], {
      expected_plan_sha256: failPlanJson.plan.plan_sha256,
    });
    assert.equal(blockedCommit.status, 409);
    assert.equal((await blockedCommit.json()).error.code, 'DEDUPE_CONFLICT');

    // 2. Multi-step chunk_limit=1 commits preserve items from BOTH chunks (no overwrite)
    const multiJobRes = await invokePreview('POST', ['migrations', 'jobs'], {
      source: 'hubspot',
      options: { dedupe_strategy: 'update' },
    });
    assert.equal(multiJobRes.status, 201);
    const multiJobId = (await multiJobRes.json()).job.id;

    const chunk0Csv = 'Record ID,Name,Domain\nprev_c0,Preview Chunk Zero Co,prev-c0.example\n';
    const chunk1Csv = 'Record ID,Name,Domain\nprev_c1,Preview Chunk One Co,prev-c1.example\n';
    assert.equal(
      (
        await invokePreview('POST', ['migrations', 'jobs', multiJobId, 'chunks'], {
          entity_type: 'company',
          chunk_index: 0,
          file_sha256: sha256Hex(chunk0Csv),
          row_start: 0,
          row_count: 1,
          payload_csv: chunk0Csv,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await invokePreview('POST', ['migrations', 'jobs', multiJobId, 'chunks'], {
          entity_type: 'company',
          chunk_index: 1,
          file_sha256: sha256Hex(chunk1Csv),
          row_start: 1,
          row_count: 1,
          payload_csv: chunk1Csv,
        })
      ).status,
      201,
    );

    const step1 = await invokePreview('POST', ['migrations', 'jobs', multiJobId, 'commit'], { chunk_limit: 1 });
    assert.equal(step1.status, 200);
    const step1Json = await step1.json();
    assert.equal(step1Json.job.status, 'partial');
    assert.equal(step1Json.committed_chunks, 1);
    assert.equal(step1Json.remaining_chunks, 1);

    const step2 = await invokePreview('POST', ['migrations', 'jobs', multiJobId, 'commit'], { chunk_limit: 1 });
    assert.equal(step2.status, 200);
    const step2Json = await step2.json();
    assert.equal(step2Json.job.status, 'completed');
    assert.equal(step2Json.committed_chunks, 1);
    assert.equal(step2Json.remaining_chunks, 0);

    // Repeat commit is idempotent and does not duplicate items
    const step3 = await invokePreview('POST', ['migrations', 'jobs', multiJobId, 'commit'], {});
    assert.equal(step3.status, 200);
    assert.equal((await step3.json()).committed_chunks, 0);

    const csvRes = await invokePreview('GET', ['migrations', 'jobs', multiJobId, 'reconciliation'], undefined, '?format=csv');
    assert.equal(csvRes.status, 200);
    const csvLines = (await csvRes.text()).trimEnd().split('\n');
    assert.equal(csvLines.length, 3, `Expected header + 2 chunk rows without overwrite or duplicates:\n${csvLines.join('\n')}`);
    assert.match(csvLines[1], /company,0,1,created,,prev_c0,/);
    assert.match(csvLines[2], /company,1,2,created,,prev_c1,/);
  });

  it('Wave 15A P1-5: MigrationStudioDialog splits 500 x 9,000-char notes CSV into byte-bounded chunks strictly below 4 MiB and surfaces deterministic error on single oversized rows', async () => {
    const encoder = new TextEncoder();
    const noteBody = 'N'.repeat(9_000);
    const lines = ['hs_object_id,hs_engagement_type,hs_timestamp,hs_note_body,contact_email'];
    for (let i = 1; i <= 500; i += 1) {
      lines.push(`note_${i},NOTE,2026-06-16T15:45:00Z,"${noteBody}",ada@acme.example`);
    }
    const bigCsv = `${lines.join('\n')}\n`;
    assert.ok(encoder.encode(bigCsv).byteLength > MAX_MIGRATION_V2_CHUNK_CSV_BYTES);

    const jobId = '01950000-0000-7000-8000-000000015a01';
    const uploadedPayloads = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === '/api/crm/migrations/jobs' && init.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, job: { id: jobId, status: 'staging' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.endsWith(`/migrations/jobs/${jobId}/chunks`) && init.method === 'POST') {
        const parsedBody = JSON.parse(String(init.body));
        uploadedPayloads.push(parsedBody);
        return new Response(JSON.stringify({ ok: true, chunk: { id: `chunk_${uploadedPayloads.length}`, status: 'staged' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.endsWith(`/migrations/jobs/${jobId}/plan`) && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            plan: {
              job_id: jobId,
              status: 'planned',
              plan_sha256: 'a'.repeat(64),
              staged_chunks: uploadedPayloads.length,
              dedupe_strategy: 'update',
              has_blocking_conflicts: false,
              would_create: { activity: 500 },
              would_update: {},
              would_unchanged: {},
              would_skip: {},
              would_reject: {},
              totals_by_entity: {},
              lists_to_create: 0,
              list_entries_to_create: 0,
              total_deal_amount_by_currency: {},
              unmapped_owners: [],
              unmapped_stages: [],
              stage_distribution: [],
              custom_fields_to_register: [],
              orphaned_associations: [],
              conflicts: [],
              dedupe_conflicts: [],
              suppressed_contacts: 0,
              suppressed_emails: [],
              warnings: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('/api/crm/migrations/jobs')) {
        return new Response(JSON.stringify({ ok: true, jobs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch in test: ${init.method ?? 'GET'} ${urlStr}`);
    };

    try {
      const mounted = mountWizard(MigrationStudioDialog, {
        open: true,
        onClose: () => {},
      });

      const activitiesArea = findElements(
        mounted.getTree(),
        (el) => el?.type === 'textarea' && el?.props?.id === 'studio-activities',
      )[0];
      assert.ok(activitiesArea, 'Expected Activities textarea in MigrationStudioDialog');
      activitiesArea.props.onChange({ target: { value: bigCsv } });

      const uploadBtn = findElements(
        mounted.getTree(),
        (el) => typeof el?.props?.onClick === 'function' && /Upload Chunks & Run Dry-Run Plan/.test(flattenText(el)),
      )[0];
      assert.ok(uploadBtn, 'Expected Upload Chunks & Run Dry-Run Plan button');

      uploadBtn.props.onClick();
      // Wait for async handleStageAndPlan to settle
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        const step2Text = flattenText(mounted.getTree());
        if (step2Text.includes('Commit Migration') || step2Text.includes('Failed')) break;
      }

      assert.ok(uploadedPayloads.length >= 2, `Expected >= 2 chunks uploaded, got ${uploadedPayloads.length}`);
      let totalRows = 0;
      for (let i = 0; i < uploadedPayloads.length; i += 1) {
        const body = uploadedPayloads[i];
        const validated = migrationV2ChunkUploadSchema.parse(body);
        assert.equal(validated.entity_type, 'activity');
        assert.equal(validated.chunk_index, i);
        assert.equal(validated.total_chunks, uploadedPayloads.length);
        assert.equal(validated.expected_rows, 500);
        const utf8Bytes = encoder.encode(validated.payload_csv).byteLength;
        assert.ok(utf8Bytes <= DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES, `Chunk ${i} exceeded ${DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES} bytes (${utf8Bytes})`);
        assert.ok(utf8Bytes < MAX_MIGRATION_V2_CHUNK_CSV_BYTES, `Chunk ${i} exceeded 4 MiB limit (${utf8Bytes})`);
        totalRows += validated.row_count;
      }
      assert.equal(totalRows, 500);

      // Single oversized row must show a deterministic alert error without issuing any network call
      const mountedOversized = mountWizard(MigrationStudioDialog, {
        open: true,
        onClose: () => {},
      });
      const countBefore = uploadedPayloads.length;
      const hugeCsv = `hs_object_id,hs_note_body\nnote_big,"${'Z'.repeat(2_600_000)}"\n`;
      const area2 = findElements(
        mountedOversized.getTree(),
        (el) => el?.type === 'textarea' && el?.props?.id === 'studio-activities',
      )[0];
      area2.props.onChange({ target: { value: hugeCsv } });
      const uploadBtn2 = findElements(
        mountedOversized.getTree(),
        (el) => typeof el?.props?.onClick === 'function' && /Upload Chunks & Run Dry-Run Plan/.test(flattenText(el)),
      )[0];
      uploadBtn2.props.onClick();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(uploadedPayloads.length, countBefore, 'Oversized row must fail client-side before uploading any chunk');
      const alertNode = findElements(mountedOversized.getTree(), (el) => el?.props?.role === 'alert')[0];
      assert.ok(alertNode, 'Expected role=alert error banner for oversized CSV row');
      assert.match(flattenText(alertNode), /exceeding the \d+-byte chunk limit/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Wave 17A P1-3: exposes target_list_name and timezone inputs in MigrationStudioDialog and wires them into create & plan payloads', async () => {
    const captured = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (urlStr === '/api/crm/migrations/jobs' && method === 'POST') {
        captured.push({ step: 'create', body });
        return new Response(
          JSON.stringify({ ok: true, job: { id: '01950000-0000-7000-8000-0000000017a9' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.endsWith('/chunks') && method === 'POST') {
        captured.push({ step: 'chunk', body });
        return new Response(JSON.stringify({ ok: true, chunk: { chunk_index: 0 } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.endsWith('/plan') && method === 'POST') {
        captured.push({ step: 'plan', body });
        return new Response(
          JSON.stringify({
            ok: true,
            plan: {
              job_id: '01950000-0000-7000-8000-0000000017a9',
              status: 'planning',
              plan_sha256: 'e'.repeat(64),
              staged_chunks: 1,
              would_create: { list: 1, list_entry: 1 },
              would_update: {},
              unmapped_owners: [],
              unmapped_stages: [],
              stage_distribution: [],
              custom_fields_to_register: [],
              orphaned_associations: [],
              conflicts: [],
              suppressed_contacts: 0,
              warnings: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    try {
      const mounted = mountWizard(MigrationStudioDialog, { open: true, onClose: () => {} });
      const tzInput = findElements(
        mounted.getTree(),
        (el) => el?.type === 'input' && el?.props?.id === 'studio-timezone',
      )[0];
      const listNameInput = findElements(
        mounted.getTree(),
        (el) => el?.type === 'input' && el?.props?.id === 'studio-target-list-name',
      )[0];
      const listsArea = findElements(
        mounted.getTree(),
        (el) => el?.type === 'textarea' && el?.props?.id === 'studio-lists',
      )[0];
      assert.ok(tzInput, 'Expected studio-timezone input');
      assert.ok(listNameInput, 'Expected studio-target-list-name input');
      assert.ok(listsArea, 'Expected studio-lists textarea');

      tzInput.props.onChange({ target: { value: 'America/New_York' } });
      listNameInput.props.onChange({ target: { value: 'Q2 Strategic Accounts' } });
      listsArea.props.onChange({
        target: { value: 'Entry ID,Record ID,Email addresses\nent_1,rec_1,ada@acme.example\n' },
      });

      const uploadBtn = findElements(
        mounted.getTree(),
        (el) => typeof el?.props?.onClick === 'function' && /Upload Chunks & Run Dry-Run Plan/.test(flattenText(el)),
      )[0];
      uploadBtn.props.onClick();

      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        if (captured.some((c) => c.step === 'plan')) break;
      }

      const createReq = captured.find((c) => c.step === 'create');
      const planReq = captured.find((c) => c.step === 'plan');
      assert.ok(createReq, 'Expected create migration request');
      assert.ok(planReq, 'Expected plan migration request');
      assert.equal(createReq.body.options.timezone, 'America/New_York');
      assert.equal(createReq.body.options.target_list_name, 'Q2 Strategic Accounts');
      assert.equal(planReq.body.timezone, 'America/New_York');
      assert.equal(planReq.body.target_list_name, 'Q2 Strategic Accounts');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
