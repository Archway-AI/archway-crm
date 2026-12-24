import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyTransformPath, formatCliOutput } from '../dist/v23-formatters.js';

const data = {
  totals: { rawCents: 940000 },
  deals: [
    { id: 'd1', title: 'Acme', contacts: [{ email: 'a@x.test' }, { email: 'b@x.test' }] },
    { id: 'd2', title: 'Globex', contacts: [] },
    { id: 'd3', title: null },
    { id: 'd4' },
  ],
  suggestions: [{ email_norm: 'x@y.test' }, { email_norm: 'z@y.test' }],
  'dotted.key': { 'a|b': 1, '#': 2 },
};

describe('applyTransformPath', () => {
  it('follows keys, indices, projections and pipes', () => {
    for (const [expr, expected] of [
      ['totals.rawCents', 940000],
      ['deals.0.title', 'Acme'],
      ['deals.#.id', ['d1', 'd2', 'd3', 'd4']],
      ['suggestions.*.email_norm', ['x@y.test', 'z@y.test']],
      // An explicit null is a value. A missing key is not.
      ['deals.#.title', ['Acme', 'Globex', null]],
      ['deals.#.contacts.#.email', [['a@x.test', 'b@x.test'], []]],
      ['deals.#', 4],
      ['deals.#.contacts.#', [2, 0]],
      ['totals.*', [940000]],
      ['suggestions.*', data.suggestions],
      ['deals.#.title|1', 'Globex'],
      ['deals | 0 | contacts.#.email | 1', 'b@x.test'],
      ['deals.#.id|#', 4],
      ['dotted\\.key.a\\|b', 1],
      ['dotted\\.key.\\#', 2],
    ]) {
      assert.deepEqual(applyTransformPath(data, expr), expected, expr);
    }
    assert.deepEqual(applyTransformPath(data, ''), data);
  });

  it('returns null when nothing matches', () => {
    for (const expr of ['nope', 'deals.9.title', 'deals.length', 'totals.rawCents.x', 'totals.#', 'constructor', 'nope|0', 'deals.-1']) {
      assert.equal(applyTransformPath(data, expr), null, expr);
    }
  });

  it('rejects malformed paths', () => {
    for (const expr of ['a..b', '.a', 'a.', 'a||b', '|a']) {
      assert.throws(() => applyTransformPath(data, expr), /empty segment/, expr);
    }
  });
});

describe('formatCliOutput', () => {
  it('renders JSON in key order and normalizes values JSON cannot hold', () => {
    assert.equal(formatCliOutput({ b: 1, a: [2] }, 'json'), '{\n  "b": 1,\n  "a": [\n    2\n  ]\n}');
    const odd = { at: new Date('2026-06-15T00:00:00Z'), cents: 9007199254740993n, gone: undefined };
    assert.deepEqual(JSON.parse(formatCliOutput(odd, 'json')), { at: '2026-06-15T00:00:00.000Z', cents: '9007199254740993' });
    assert.equal(formatCliOutput(undefined, 'json'), 'null');
  });

  it('renders one JSON line per item', () => {
    assert.equal(formatCliOutput([{ a: 'x\ny' }, 2], 'jsonl'), '{"a":"x\\ny"}\n2');
    assert.equal(formatCliOutput({ a: 1 }, 'jsonl'), '{"a":1}');
    assert.equal(formatCliOutput([], 'jsonl'), '');
  });

  it('applies the transform before formatting', () => {
    assert.equal(formatCliOutput(data, 'jsonl', 'suggestions.*.email_norm'), '"x@y.test"\n"z@y.test"');
    assert.equal(formatCliOutput(data, 'json', 'missing'), 'null');
  });

  it('renders nested YAML', () => {
    const value = { ok: true, none: null, deals: [{ title: 'Acme Co', tags: ['a', 'b'], meta: { count: 1.5 } }, {}], grid: [[1, 2], []], empty: {} };
    assert.equal(
      formatCliOutput(value, 'yaml'),
      [
        'ok: true',
        'none: null',
        'deals:',
        '  - title: Acme Co',
        '    tags:',
        '      - a',
        '      - b',
        '    meta:',
        '      count: 1.5',
        '  - {}',
        'grid:',
        '  - - 1',
        '    - 2',
        '  - []',
        'empty: {}',
      ].join('\n'),
    );
    assert.equal(formatCliOutput([], 'yaml'), '[]');
    assert.equal(formatCliOutput('hi', 'yaml'), 'hi');
    assert.equal(formatCliOutput(1e21, 'yaml'), '1.0e+21');
  });

  it('quotes YAML strings that would otherwise change meaning', () => {
    const risky = [
      '', ' ', 'true', 'No', 'null', '~', '12', '-1.5', '1e3', '0x1f', '.inf', '2026-06-15', 'a: b', 'a:', 'a #b', '# x', '- x',
      '[x]', '{x}', '*x', '&x', '!x', '|', '>', '%x', '@x', '`x`', "'x'", '"x"', 'x ', ' x', 'a\nb', 'tab\t', '\u0085', '\u2028', '---', '? x', '<<',
    ];
    for (const text of risky) {
      const out = formatCliOutput(text, 'yaml');
      assert.ok(out.startsWith('"') && !out.includes('\n'), JSON.stringify(text));
      assert.equal(JSON.parse(out), text);
      assert.equal(formatCliOutput({ [text]: 1 }, 'yaml'), `${out}: 1`);
    }
    for (const text of ['Acme Co', 'jordan@acme.test', 'http://x.test/a', "it's", 'Zoë']) {
      assert.equal(formatCliOutput(text, 'yaml'), text);
    }
  });

  it('renders readable text with aligned tables', () => {
    const value = { ok: true, next: null, deals: [{ id: 'd1', title: 'Acme' }, { id: 'd22', cents: 5 }], tags: ['a'], none: [], owner: { name: 'Jo' } };
    assert.equal(
      formatCliOutput(value, 'pretty'),
      [
        'ok: true',
        'next: -',
        'deals (2):',
        '  id   title  cents',
        '  d1   Acme   -',
        '  d22  -      5',
        'tags (1):',
        '  - a',
        'none: (none)',
        'owner:',
        '  name: Jo',
      ].join('\n'),
    );
  });

  it('shortens long cells and drops terminal control characters', () => {
    const out = formatCliOutput([{ t: 'x'.repeat(80) }, { t: '\u001b[31mred\u0007\nline' }], 'pretty');
    assert.match(out, /x{45}\.\.\.$/m);
    assert.doesNotMatch(out, /[\u0007\u001b]/);
    assert.equal(out.split('\n').length, 3);
  });

  it('rejects an unknown format', () => {
    assert.throws(() => formatCliOutput({}, 'xml'), /Unknown output format/);
  });
});
