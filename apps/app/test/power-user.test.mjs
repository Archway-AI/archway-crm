import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyColumnOrder,
  applyWidgetOrder,
  buildViewColumnsPayload,
  clampColumnWidth,
  extractSavedViewColumnLayout,
  GO_SHORTCUTS,
  hasServerWidgetOrder,
  isTypingTarget,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  reorderKeys,
  resolveGoShortcut,
} from '../src/lib/power-user.ts';

describe('Wave E power-user helpers', () => {
  it('reorders keys immutably and handles missing or identical keys safely', () => {
    const orig = ['a', 'b', 'c', 'd'];
    assert.deepEqual(reorderKeys(orig, 'd', 'b'), ['a', 'd', 'b', 'c']);
    assert.deepEqual(reorderKeys(orig, 'a', 'c'), ['b', 'c', 'a', 'd']);
    assert.deepEqual(reorderKeys(orig, 'b', 'b'), orig);
    assert.deepEqual(reorderKeys(orig, 'missing', 'b'), orig);
    assert.deepEqual(orig, ['a', 'b', 'c', 'd']);
  });

  it('orders directory columns while pinning locked primary columns first and preserving new fields', () => {
    const cols = [
      { key: 'name', locked: true },
      { key: 'ai_score' },
      { key: 'domain_norm' },
      { key: 'industry' },
      { key: 'arr_cents' },
      { key: 'new_custom_field' },
    ];
    const ordered = applyColumnOrder(cols, ['arr_cents', 'industry', 'name', 'domain_norm']);
    assert.deepEqual(
      ordered.map((c) => c.key),
      ['name', 'arr_cents', 'industry', 'domain_norm', 'ai_score', 'new_custom_field'],
    );
  });

  it('orders dashboard widgets stably and keeps newly created widgets at the end', () => {
    const widgets = [{ slug: 'w1' }, { slug: 'w2' }, { slug: 'w3' }, { slug: 'w4' }];
    assert.deepEqual(
      applyWidgetOrder(widgets, ['w3', 'w1']).map((w) => w.slug),
      ['w3', 'w1', 'w2', 'w4'],
    );
    assert.deepEqual(
      applyWidgetOrder(widgets, []).map((w) => w.slug),
      ['w1', 'w2', 'w3', 'w4'],
    );
  });

  it('clamps column widths into safe bounds', () => {
    assert.equal(clampColumnWidth(40), MIN_COL_WIDTH);
    assert.equal(clampColumnWidth(999), MAX_COL_WIDTH);
    assert.equal(clampColumnWidth(240.6), 241);
    assert.equal(clampColumnWidth(Number.NaN), MIN_COL_WIDTH);
  });

  it('resolves two-key G navigation chords case-insensitively with unique keys', () => {
    const keys = GO_SHORTCUTS.map((s) => s.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(resolveGoShortcut('T')?.href, '/today');
    assert.equal(resolveGoShortcut('p')?.href, '/pipeline');
    assert.equal(resolveGoShortcut('c')?.href, '/directory/company');
    assert.equal(resolveGoShortcut('k')?.href, '/catalog?tab=knowledge');
    assert.equal(resolveGoShortcut('z'), null);
  });

  it('guards single-key shortcuts when typing inside inputs, textareas, selects, or open comboboxes', () => {
    assert.equal(isTypingTarget(null), false);
    assert.equal(isTypingTarget({ tagName: 'INPUT' }), true);
    assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(isTypingTarget({ tagName: 'SELECT' }), true);
    assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(isTypingTarget({ tagName: 'BUTTON', isContentEditable: false }), false);
    assert.equal(
      isTypingTarget({
        tagName: 'BUTTON',
        closest: (sel) => sel.includes('combobox'),
      }),
      true,
    );
  });

  it('serializes and restores saved view column layouts while clamping widths and respecting locked columns', () => {
    const rawCols = [
      { key: 'name', label: 'Company', locked: true },
      { key: 'industry', label: 'Industry' },
      { key: 'arr_cents', label: 'ARR' },
      { key: 'owner_id', label: 'Owner' },
    ];
    const payload = buildViewColumnsPayload(
      rawCols,
      { order: ['owner_id', 'arr_cents', 'industry'], widths: { name: 280, arr_cents: 999 }, hidden: ['industry'] },
      ['name'],
    );
    assert.deepEqual(
      payload.columns.map((c) => c.key),
      ['name', 'owner_id', 'arr_cents', 'industry'],
    );
    assert.equal(payload.columns.find((c) => c.key === 'arr_cents')?.width, MAX_COL_WIDTH);
    assert.equal(payload.columns.find((c) => c.key === 'industry')?.visible, false);
    assert.equal(payload.columns.find((c) => c.key === 'name')?.visible, true);

    const restored = extractSavedViewColumnLayout(
      {
        columns: [
          { key: 'name', visible: false, width: 280 },
          { key: 'owner_id', visible: true, width: 140 },
          { key: 'deleted_col', visible: true, width: 200 },
          { key: 'industry', visible: false },
          { key: 'arr_cents', visible: true, width: 40 },
        ],
      },
      rawCols,
    );
    assert.deepEqual(restored, {
      order: ['owner_id', 'industry', 'arr_cents'],
      widths: { name: 280, owner_id: 140, arr_cents: MIN_COL_WIDTH },
      hidden: ['industry'],
    });
    assert.equal(extractSavedViewColumnLayout(null, rawCols), null);
  });

  it('detects whether report widgets carry explicit server display_order', () => {
    assert.equal(hasServerWidgetOrder([{ display_order: 0 }, { display_order: 0 }]), false);
    assert.equal(hasServerWidgetOrder([{ display_order: 0 }, { display_order: 2 }]), true);
    assert.equal(hasServerWidgetOrder([]), false);
  });
});
