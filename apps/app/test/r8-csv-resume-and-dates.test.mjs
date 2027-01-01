import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  computeCsvOperationFingerprint,
  computeCsvTextSha256,
  findMatchingIncompleteImport,
  parseMigrationDryRunPlan,
  parsePreviewCsv,
  readPersistedCsvImportOperations,
  removePersistedCsvImportOperation,
  shouldBlockNewCreateOnlyImport,
  upsertPersistedCsvImportOperation,
} from '../src/lib/csv-import.ts';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('Round 8 P1-1/P1-2/P1-3: Browser CSV date parsing, HubSpot internal headers, and create-only reload recovery', () => {
  it('computeCsvTextSha256 matches Node crypto SHA-256 byte-for-byte including multi-byte UTF-8', () => {
    const samples = [
      'title,amount\nAnnual,50000',
      'title,amount,currency\n東京エンタープライズ,25000,JPY\n"Quoted, Deal",12500,KWD',
    ];
    for (const s of samples) {
      const expected = createHash('sha256').update(s, 'utf8').digest('hex');
      assert.equal(computeCsvTextSha256(s), expected);
    }
  });

  it('auto-maps HubSpot internal API headers and validates unambiguous vs ambiguous close dates', () => {
    const hsDealCsv = [
      'hs_object_id,dealname,dealstage,amount,deal_currency_code,closedate',
      '9001,Enterprise Renewal,closed_won,25000,JPY,12/31/2024',
    ].join('\n');
    const parsed = parsePreviewCsv(hsDealCsv);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal', undefined, 'hubspot');
    assert.equal(mapping.hs_object_id, 'external_id');
    assert.equal(mapping.dealname, 'title');
    assert.equal(mapping.dealstage, 'stage_slug');
    assert.equal(mapping.deal_currency_code, 'currency');
    assert.equal(mapping.closedate, 'close_date');

    const norm = buildNormalizedCsv(parsed, mapping, 'external_id', { dateFormat: 'auto' });
    assert.equal(norm.validRowCount, 1);
    assert.equal(norm.previewRows[0]?.close_date, '2024-12-31');

    const ambigCsv = 'Deal Name,Close Date\nSpring Deal,04/05/2024';
    const ambigParsed = parsePreviewCsv(ambigCsv);
    const ambigMap = autoMapCsvHeaders(ambigParsed.headers, 'deal');
    const autoNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'auto', requiredField: 'title' });
    assert.equal(autoNorm.validRowCount, 0);
    assert.equal(autoNorm.rejectedRows.length, 1);
    assert.match(autoNorm.rejectedRows[0]?.reason ?? '', /mdy.*dmy/i);

    const mdyNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'mdy', requiredField: 'title' });
    assert.equal(mdyNorm.validRowCount, 1);
    assert.equal(mdyNorm.previewRows[0]?.close_date, '2024-04-05');

    const dmyNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'dmy', requiredField: 'title' });
    assert.equal(dmyNorm.validRowCount, 1);
    assert.equal(dmyNorm.previewRows[0]?.close_date, '2024-05-04');
  });

  it('persists active create-only CSV operations across reloads and matches authoritative server manifests', () => {
    const storage = createMemoryStorage();
    const csvText = 'title,amount\nDeal 1,1000\nDeal 2,2000';
    const fileSha256 = computeCsvTextSha256(csvText);
    const fp = computeCsvOperationFingerprint({
      objectSlug: 'deal',
      uniqueField: 'none',
      csvText,
      mapping: { title: 'title', amount: 'amount_cents' },
    });

    upsertPersistedCsvImportOperation(
      {
        operationFingerprint: fp,
        fileSha256,
        manifestId: null,
        objectSlug: 'deal',
        uniqueField: 'none',
        totalRows: 251,
        chunkSize: 250,
        fileName: 'deals-251.csv',
        startedAt: '2027-01-01T12:00:00Z',
        status: 'running',
        committedChunks: [],
        totalChunks: 2,
      },
      storage,
    );

    const reloaded = readPersistedCsvImportOperations(storage);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]?.fileSha256, fileSha256);

    const serverManifest = {
      id: '01950000-0000-7000-8000-000000000251',
      object_slug: 'deal',
      unique_field: 'none',
      file_sha256: fileSha256,
      chunk_size: 250,
      total_source_rows: 251,
      total_chunks: 2,
      committed_chunks_json: [0],
      status: 'partial',
      created_at: '2027-01-01T12:00:01Z',
      updated_at: '2027-01-01T12:00:05Z',
    };

    const matched = findMatchingIncompleteImport({
      objectSlug: 'deal',
      uniqueField: 'none',
      fileSha256,
      operationFingerprint: fp,
      localOps: reloaded,
      serverManifests: [serverManifest],
    });
    assert.ok(matched);
    assert.equal(matched.source, 'server');
    assert.equal(matched.manifestId, serverManifest.id);
    assert.deepEqual(matched.committedChunks, [0]);
    assert.equal(matched.exactFileMatch, true);
    assert.equal(shouldBlockNewCreateOnlyImport(matched, 'none', false), true);
    assert.equal(shouldBlockNewCreateOnlyImport(matched, 'none', true), false);

    // Clear only after confirmed completion
    const afterClear = removePersistedCsvImportOperation(
      { manifestId: serverManifest.id, fileSha256, objectSlug: 'deal', uniqueField: 'none' },
      storage,
    );
    assert.equal(afterClear.length, 0);
  });

  it('SSR-renders interrupted create-only recovery banner with Resume existing import and blocks Start another import until confirmed', () => {
    const csvRaw = 'Deal Name,Amount\nEnterprise 1,50000\nEnterprise 2,25000';
    const parsed = parsePreviewCsv(csvRaw);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'none', { requiredField: 'title' });
    const fileSha256 = computeCsvTextSha256(norm.csvText);
    const manifestId = '01950000-0000-7000-8000-000000000999';

    const html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        initialCsvRaw: csvRaw,
        initialStep: 3,
        initialDealImportMode: 'none',
        initialIncompleteManifests: [
          {
            id: manifestId,
            object_slug: 'deal',
            unique_field: 'none',
            file_sha256: fileSha256,
            chunk_size: 250,
            total_source_rows: 251,
            total_chunks: 2,
            committed_chunks_json: [0],
            status: 'partial',
            created_at: '2027-01-01T12:00:00Z',
            updated_at: '2027-01-01T12:01:00Z',
          },
        ],
        initialPersistedOperations: [],
        onClose: () => {},
        onImported: () => {},
      }),
    );

    assert.match(html, /Interrupted deals import detected/);
    assert.match(html, new RegExp(manifestId));
    assert.match(html, /1 of 2 chunks committed across 251 rows/);
    assert.match(html, /Confirm duplicate creation risk for create-only import/);
    const hasDisabledAttr = (tag) => /\sdisabled(?:=""|="disabled"|\s|>)/.test(tag);
    // Resume existing import button is present and enabled (no HTML disabled attribute)
    const resumeBtnMatch = html.match(/<button[^>]*>Resume existing import<\/button>/);
    assert.ok(resumeBtnMatch && !hasDisabledAttr(resumeBtnMatch[0]), `Resume button should be enabled: ${resumeBtnMatch?.[0]}`);
    // Start another import button MUST have HTML disabled attribute until confirmation checkbox is ticked
    const startAnotherBtnMatch = html.match(/<button[^>]*>Start another import<\/button>/);
    assert.ok(
      startAnotherBtnMatch && hasDisabledAttr(startAnotherBtnMatch[0]),
      `Start another import button must be disabled before confirmation: ${startAnotherBtnMatch?.[0]}`,
    );
    // Primary Step 3 Import button MUST ALSO be disabled while create-only recovery is un-dismissed
    const importBtnMatch = html.match(/<button[^>]*>Import 2 rows<\/button>/);
    assert.ok(
      importBtnMatch && hasDisabledAttr(importBtnMatch[0]),
      `Primary Import button must be disabled during un-dismissed create-only recovery: ${importBtnMatch?.[0]}`,
    );
  });

  it('parseMigrationDryRunPlan parses won_revenue_by_quarter and unattributed_won_cents', () => {
    const plan = parseMigrationDryRunPlan(
      {
        ok: true,
        import_batch_id: 'mig_123',
        would_create: { companies: 0, people: 0, deals: 2 },
        would_update: { companies: 0, people: 0, deals: 0 },
        conflicts: [],
        suppressed_contacts: 0,
        total_deal_amount_by_currency: { USD: 9_000_000 },
        won_revenue_by_quarter: {
          '2024-Q4': { USD: 5_000_000 },
          unattributed: { USD: 4_000_000 },
        },
        unattributed_won_cents: 4_000_000,
        warnings: [],
      },
      'hubspot',
    );
    assert.ok(plan);
    assert.deepEqual(plan.wonRevenueByQuarter, {
      '2024-Q4': { USD: 5_000_000 },
      unattributed: { USD: 4_000_000 },
    });
    assert.equal(plan.unattributedWonCents, 4_000_000);
  });
});
