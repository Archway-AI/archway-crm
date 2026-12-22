import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFilterFromChips,
  parseCsvRecords,
  parseNaturalLanguageFilter,
} from '../dist/index.js';

test('parseNaturalLanguageFilter compiles enterprise deal query into FilterNode AST + chips', () => {
  const res = parseNaturalLanguageFilter('deal', 'open deals > $25k in proposal closing this quarter largest first', {
    now: new Date('2026-11-15T12:00:00Z'),
  });

  assert.equal(res.sort?.field, 'amount_cents');
  assert.equal(res.sort?.dir, 'desc');
  assert.ok(res.chips.length >= 4, `expected >= 4 chips, got ${res.chips.length}`);

  const fields = new Set(res.chips.map((c) => c.field));
  assert.ok(fields.has('amount_cents'));
  assert.ok(fields.has('close_date'));
  assert.ok(fields.has('status'));
  assert.ok(fields.has('stage_slug'));

  assert.equal(res.filter?.op, 'and');

  // Removing a chip rebuilds the AST cleanly
  const withoutStage = res.chips.filter((c) => c.field !== 'stage_slug');
  const rebuilt = buildFilterFromChips(withoutStage);
  assert.equal(rebuilt?.op, 'and');
  assert.equal(rebuilt.children.length, withoutStage.length);
});

test('parseNaturalLanguageFilter supports shorthand tokens and custom money fields', () => {
  const res = parseNaturalLanguageFilter('wholesale_contract', 'tier:enterprise annual_commitment>=50k sort:annual_commitment:desc', {
    customFields: [
      { slug: 'tier', label: 'Tier', field_type: 'select' },
      { slug: 'annual_commitment', label: 'Annual Commitment', field_type: 'money' },
    ],
  });

  assert.equal(res.chips.length, 2);
  assert.deepEqual(res.chips[0]?.node, { op: 'gte', field: 'annual_commitment', value: 5000000 });
  assert.deepEqual(res.chips[1]?.node, { op: 'eq', field: 'tier', value: 'enterprise' });
  assert.deepEqual(res.sort, { field: 'annual_commitment', dir: 'desc' });
});

test('parseNaturalLanguageFilter parses warm intros for people', () => {
  const res = parseNaturalLanguageFilter('person', 'warm intros warmest');
  assert.equal(res.chips.length, 1);
  assert.deepEqual(res.chips[0]?.node, { op: 'gte', field: 'relationship_score', value: 50 });
  assert.deepEqual(res.sort, { field: 'relationship_score', dir: 'desc' });
});

test('parseCsvRecords handles quoted commas, dollar parsing, and header aliases', () => {
  const csv = [
    'Company Name,Website,Industry,Annual Revenue',
    '"Acme, Inc.",https://www.acme.com,Beverage,"$1,250,000"',
    'Northwind Coffee,northwind.co,Roasting,450000',
  ].join('\n');

  const parsed = parseCsvRecords(csv, 'company');
  assert.equal(parsed.rawRowCount, 2);
  assert.deepEqual(parsed.rows[0], {
    name: 'Acme, Inc.',
    domain_norm: 'https://www.acme.com',
    industry: 'Beverage',
    arr_cents: 125_000_000,
  });
  assert.deepEqual(parsed.rows[1], {
    name: 'Northwind Coffee',
    domain_norm: 'northwind.co',
    industry: 'Roasting',
    arr_cents: 45_000_000,
  });
});
