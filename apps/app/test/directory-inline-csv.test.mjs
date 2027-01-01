import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INLINE_EDITABLE_FIELDS,
  buildFilteredDirectoryCsv,
  cadenceSkipReason,
  isInlineEditableField,
  neutralizeCsvFormula,
  parseInlineFieldValue,
  parseMoneyToCents,
} from '../src/lib/directory-inline-csv.ts';

describe('neutralizeCsvFormula', () => {
  for (const value of ["=CMD|'/C calc'!A0", '=1+1', '+1', '-1', '@SUM(A1:A9)', '\t=1+1', '\r=1+1']) {
    it(`prefixes ${JSON.stringify(value)}`, () => {
      assert.equal(neutralizeCsvFormula(value), `'${value}`);
    });
  }

  it('leaves ordinary text alone, including triggers after the first character', () => {
    for (const value of ['', 'Northstar', 'a=b', '1-2', 'maya@northstar.com', "'=quoted"]) {
      assert.equal(neutralizeCsvFormula(value), value);
    }
  });
});

describe('buildFilteredDirectoryCsv', () => {
  const title = { key: 'title', label: 'Deal' };

  it('quotes commas, quotes and newlines, and separates records with CRLF', () => {
    const csv = buildFilteredDirectoryCsv(
      'deal',
      [{ title: 'Acme, Inc' }, { title: 'The "Big" one' }, { title: 'two\nlines' }, { title: 'cr\rhere' }],
      [title],
    );
    assert.equal(csv, 'Deal\r\n"Acme, Inc"\r\n"The ""Big"" one"\r\n"two\nlines"\r\n"cr\rhere"');
  });

  it('keeps row and column order', () => {
    const csv = buildFilteredDirectoryCsv(
      'deal',
      [{ title: 'B', owner_id: 'bo' }, { title: 'A', owner_id: 'al' }],
      [{ key: 'owner_id', label: 'Owner' }, title],
    );
    assert.equal(csv, 'Owner,Deal\r\nbo,B\r\nal,A');
  });

  it('writes money columns as dollars for display headers and exact integer cents for *_cents headers', () => {
    const csv = buildFilteredDirectoryCsv(
      'deal',
      [
        { amount_cents: 4800050 },
        { amount_cents: '1200' },
        { amount_cents: 0 },
        { amount_cents: -500 },
        { amount_cents: null },
        { amount_cents: 'n/a' },
      ],
      [{ key: 'amount_cents', label: 'Amount' }],
    );
    assert.deepEqual(csv.split('\r\n'), ['Amount', '48000.50', '12.00', '0.00', '-5.00', '', 'n/a']);

    const centsCsv = buildFilteredDirectoryCsv(
      'deal',
      [{ amount_cents: 1234567 }, { amount_cents: 10000 }, { amount_cents: 0 }],
      [{ key: 'amount_cents', label: 'amount_cents', money: true }],
    );
    assert.deepEqual(centsCsv.split('\r\n'), ['amount_cents', '1234567', '10000', '0']);
  });

  it('R4 S5.5: preserves arbitrary-precision integer money strings beyond Number.MAX_SAFE_INTEGER without IEEE-754 precision loss', () => {
    const bigCentsCsv = buildFilteredDirectoryCsv(
      'deal',
      [
        { amount_cents: '9007199254740993' },
        { amount_cents: '-9007199254740993' },
        { amount_cents: 9007199254740993n },
      ],
      [
        { key: 'amount_cents', label: 'amount_cents', money: true },
        { key: 'amount_cents', label: 'Amount', money: true },
      ],
    );
    assert.deepEqual(bigCentsCsv.split('\r\n'), [
      'amount_cents,Amount',
      '9007199254740993,90071992547409.93',
      '-9007199254740993,-90071992547409.93',
      '9007199254740993,90071992547409.93',
    ]);
  });

  it('extracts custom values_json fields, including custom money', () => {
    const csv = buildFilteredDirectoryCsv(
      'wholesale_contract',
      [{ display_name: 'WC-1', values_json: { tier: 'enterprise', commitment: 250000, tags: ['a', 'b'] } }, { display_name: 'WC-2' }],
      [
        { key: 'name', label: 'Record' },
        { key: 'custom:tier', label: 'Tier' },
        { key: 'custom:commitment', label: 'Commitment', money: true },
        { key: 'custom:tags', label: 'Tags' },
      ],
    );
    assert.equal(csv, 'Record,Tier,Commitment,Tags\r\nWC-1,enterprise,2500.00,"[""a"",""b""]"\r\nWC-2,,,');
  });

  it('neutralizes formulas in cells and headers before quoting', () => {
    const csv = buildFilteredDirectoryCsv(
      'company',
      [{ name: '=HYPERLINK("http://x","y")', values_json: { note: '@SUM(1)' } }],
      [{ key: 'name', label: 'Company' }, { key: 'custom:note', label: '=Note' }],
    );
    assert.equal(csv, 'Company,\'=Note\r\n"\'=HYPERLINK(""http://x"",""y"")",\'@SUM(1)');
  });

  it('builds person names and falls back to email', () => {
    const csv = buildFilteredDirectoryCsv(
      'person',
      [{ first_name: 'Maya', last_name: 'Chen' }, { primary_email_norm: 'devon@x.co' }],
      [{ key: 'name', label: 'Person' }],
    );
    assert.equal(csv, 'Person\r\nMaya Chen\r\ndevon@x.co');
  });

  it('humanizes missing labels and trims timestamps from close dates', () => {
    const csv = buildFilteredDirectoryCsv(
      'deal',
      [{ close_date: '2027-01-15T00:00:00.000Z', stage_slug: 'proposal' }],
      [{ key: 'close_date' }, { key: 'stage_slug' }, { key: 'amount_cents' }],
    );
    assert.equal(csv, 'Close date,Stage,Amount\r\n2027-01-15,proposal,');
  });

  it('adds a byte order mark only when asked', () => {
    assert.equal(buildFilteredDirectoryCsv('deal', [], [title], { bom: true }), '\uFEFFDeal');
    assert.equal(buildFilteredDirectoryCsv('deal', [], [title]), 'Deal');
  });
});

describe('parseInlineFieldValue', () => {
  it('parses currency strings into integer cents', () => {
    const cases = { '$48,000': 4800000, 48000: 4800000, '48000.50': 4800050, ' $1,234,567.8 ': 123456780, '19.99': 1999, 0: 0 };
    for (const field of ['amount_cents', 'arr_cents']) {
      for (const [raw, cents] of Object.entries(cases)) {
        assert.deepEqual(parseInlineFieldValue(field, raw), { ok: true, patch: { [field]: cents } }, raw);
      }
    }
  });

  it('rejects negative, malformed and oversized amounts', () => {
    for (const raw of ['-1', '-$5', '$-5', '(500)', '', 'abc', 'NaN', 'Infinity', '1e5', '4,80', '1.234', '$', '99999999999999999']) {
      const parsed = parseInlineFieldValue('amount_cents', raw);
      assert.equal(parsed.ok, false, raw);
      assert.ok(parsed.error);
    }
    assert.match(parseInlineFieldValue('amount_cents', '-1').error, /negative/);
    assert.equal(parseMoneyToCents('-1').ok, false);
  });

  it('accepts only real YYYY-MM-DD dates', () => {
    assert.deepEqual(parseInlineFieldValue('close_date', ' 2028-02-29 '), { ok: true, patch: { close_date: '2028-02-29' } });
    for (const raw of ['', '2027-02-29', '2027-02-30', '2027-13-01', '01/15/2027', '2027-1-5', '2027-01-15T00:00:00Z']) {
      assert.equal(parseInlineFieldValue('close_date', raw).ok, false, raw);
    }
  });

  it('trims text fields and rejects empty ones', () => {
    for (const field of ['stage_slug', 'lifecycle_stage', 'owner_id', 'title', 'name']) {
      assert.deepEqual(parseInlineFieldValue(field, '  value '), { ok: true, patch: { [field]: 'value' } });
      assert.match(parseInlineFieldValue(field, '   ').error, /cannot be empty/);
    }
  });

  it('refuses fields outside the allowlist', () => {
    for (const field of ['org_id', 'consent_state', 'constructor', '__proto__']) {
      assert.equal(parseInlineFieldValue(field, 'x').ok, false, field);
    }
  });

  it('can parse every field declared editable', () => {
    const sample = { amount_cents: '1', arr_cents: '1', close_date: '2027-01-01' };
    for (const [slug, fields] of Object.entries(INLINE_EDITABLE_FIELDS)) {
      for (const field of fields) {
        assert.equal(isInlineEditableField(slug, field), true);
        assert.equal(parseInlineFieldValue(field, sample[field] ?? 'x').ok, true, `${slug}.${field}`);
      }
    }
    assert.equal(isInlineEditableField('person', 'amount_cents'), false);
    assert.equal(isInlineEditableField('constructor', 'name'), false);
  });
});

describe('cadenceSkipReason', () => {
  const person = { primary_email_norm: 'maya@x.co', consent_state: 'granted' };

  it('allows granted and unknown consent', () => {
    assert.equal(cadenceSkipReason(person), null);
    assert.equal(cadenceSkipReason({ ...person, consent_state: 'unknown' }), null);
  });

  it('skips opted-out people, people without email, and unreadable consent', () => {
    assert.equal(cadenceSkipReason({ ...person, consent_state: 'withdrawn' }), 'consent_withdrawn');
    assert.equal(cadenceSkipReason({ ...person, consent_state: 'Do Not Contact' }), 'consent_withdrawn');
    assert.equal(cadenceSkipReason({ consent_state: 'withdrawn' }), 'consent_withdrawn');
    assert.equal(cadenceSkipReason({ ...person, primary_email_norm: null }), 'missing_email');
    assert.equal(cadenceSkipReason({ primary_email_norm: 'maya@x.co' }), 'consent_unverified');
  });
});
