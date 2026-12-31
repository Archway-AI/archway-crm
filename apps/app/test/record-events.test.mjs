import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const {createElement} = require('react');
const {renderToStaticMarkup} = require('react-dom/server');
const {Changes} = require('../src/components/RecordEvents.tsx');
const {emailFailure, unconfirmedEmail} = require('../src/lib/delivery.ts');

test('changes show who and both values and preserve the source with the receipt', () => {
  for (const [actor_kind,actor_id,actor_name,expected] of [
    ['agent','assistant',null,'Assistant'],
    ['person','internal_user_487','Casey','Casey'],
    ['person','internal_user_487',null,'Name unavailable'],
    ['user','internal_user_487','internal_user_487','Name unavailable'],
    ['agent','internal_user_487','Reply Agent','Agent · Reply Agent'],
    ['agent','internal_user_487',null,'Assistant'],
    ['flow','internal_user_487',null,'Automation'],
  ]) {
    const history = [{id:'change',actor_kind,actor_id,actor_name,source_kind:'api',ledger_receipt_id:'receipt-id',
      occurred_at:'2024-12-01',field_changes_json:{stage_slug:{before:'proposal',after:'negotiation'}}}];
    const html = renderToStaticMarkup(createElement(Changes,{history,currency:'USD'}));
    const [visible, receipt] = html.split('For developers');
    assert.match(visible, new RegExp(expected));
    assert.doesNotMatch(visible, /via API|Person ·|internal_user_487|Assigned owner|Unassigned/);
    assert.match(receipt, /source_kind.*api/s);
    assert.match(visible, /Before.*After.*Proposal.*Negotiation/s);
    assert.doesNotMatch(visible, /receipt-id|field_changes_json/);
    assert.match(receipt, /receipt-id/);
    assert.match(receipt, /field_changes_json/);
  }
});

test('a response without delivery evidence leaves the draft at risk of duplicate delivery', () => {
  assert.equal(emailFailure(new Response(), {ok:true}), unconfirmedEmail);
  assert.equal(emailFailure(new Response(), {ok:true, providerMessageId:'message'}), null);
});
