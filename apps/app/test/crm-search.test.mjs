import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const { crmSearch } = createRequire(import.meta.url)('../src/components/crm-search.ts');

test('record lookup failure keeps the matching page and creation action and retries the same text', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null,{status:503}));
  const retry = t.mock.fn();
  const search = crmSearch([],[],[],()=>{},()=>{},()=>{},retry);
  const rows = await search('deal', new AbortController().signal);
  assert.ok(rows.some(row => row.label === 'Deals'));
  assert.ok(rows.some(row => row.label === 'New deal'));
  const failed = rows.find(row => row.hint === 'Try again');
  assert.equal(failed.label, "Record search is unavailable.");
  failed.onSelect();
  assert.deepEqual(retry.mock.calls[0].arguments,['deal']);
});

test('empty search shows recent records and actions, pages need a query', async () => {
  const search = crmSearch([{slug:'wholesale_contract', pluralName:'Wholesale Contracts'}],[],[],
    ()=>{},()=>{},()=>{},()=>{},[{id:'1',objectSlug:'deal',title:'Renewal'}]);
  const rows = await search('',new AbortController().signal);
  assert.equal(rows[0].label,'Renewal');
  assert.ok(rows[0].icon);
  assert.ok(rows.some(row => row.label === 'Write an email'));
  assert.ok(!rows.some(row => row.label === 'Keyboard shortcuts'));
  assert.ok(rows.some(row => row.label === 'New wholesale contract'));
  assert.ok(!rows.some(row => row.group === 'Pages'));
  assert.ok((await search('p',new AbortController().signal)).some(row => row.label === 'Pipeline'));
  assert.ok(rows.filter(row => row.group === 'Pages').every(row => !row.detail));
});

test('deal filter preview lists only rows returned for the parsed filter', async t => {
  const queries = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/deal/query')) {
      queries.push(JSON.parse(init.body));
      return Response.json({ok:true,rows:[{id:'sample', title:'New order', amount_cents:120000,currency:'USD',close_date:'2027-01-28'}]});
    }
    return Response.json({ok:true,hits:[]});
  });
  const search = crmSearch([],[],[],()=>{});
  const rows = await search('deals closing this month', new AbortController().signal);
  assert.ok(queries[0]?.filter);
  assert.equal(rows.find(row => row.label === 'New order').group, '1 deal');
  assert.match(rows.find(row => row.label === 'New order').hint, /1,200/);
  await search('deals', new AbortController().signal);
  assert.equal(queries.length, 1);
});

test('unavailable record search leads with retry and leaves creation available', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null,{status:503}));
  const create = t.mock.fn();
  const search = crmSearch([],[],[],()=>{},create,()=>{},()=>{});
  const rows = await search('permissions',new AbortController().signal);
  assert.equal(rows[0].hint, 'Try again');
  assert.ok(rows.every(row => row.group !== 'Shortcuts'));
  rows.find(row => row.label === 'New record').onSelect();
  assert.equal(create.mock.callCount(), 1);
});

test('search separates record kinds and starts with only Recent and Do', async t => {
  const record = {id:'r',objectSlug:'deal',title:'North'};
  const search = crmSearch([], [record], [], ()=>{}, ()=>{}, ()=>{}, ()=>{}, [record]);
  const signal = new AbortController().signal;
  assert.deepEqual([...new Set((await search('',signal)).map(item=>item.group))], ['Recent','Do']);
  t.mock.method(globalThis,'fetch',async()=>Response.json({hits:['deal','company','person','quote'].map(object_slug=>({
    object_slug, title:'North', href:'/records/'+object_slug+'/r',
  }))}));
  assert.deepEqual((await search('North',signal)).filter(item=>item.label==='North').map(item=>item.group), ['Companies and people','Companies and people','Deals and quotes','Deals and quotes']);
});

test('filtered deals show company first, preserve the deal title and open the same record', async t => {
  t.mock.method(globalThis, 'fetch', async url => Response.json(url.endsWith('/deal/query')
    ? {ok:true,rows:[{id:'a',company_name:'Ferry',title:'First order',amount_cents:2999900,currency:'USD'}]}
    : {ok:true,hits:[]}));
  const open = t.mock.fn();
  const search = crmSearch([],[],[],open);
  const rows = await search('deals over $10,000 closing this month',new AbortController().signal);
  assert.match(rows[0].label, /Deals .*Amount over \$10,000/);
  const deal = rows.find(row => row.label === 'Ferry');
  assert.equal(deal.detail,'First order');
  deal.onSelect();
  assert.equal(open.mock.calls[0].arguments[0],'/records/deal/a');
});

test('search distinguishes emails, other activity, quotes and memories on record links', async t => {
  const hits = ['email','activity','quote','memory'].map(object_slug => ({
    title: object_slug, object_slug, href: '/records/company/a?tab=' + object_slug,
  }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({hits}));
  const rows = await crmSearch([],[],[],()=>{})('customer', new AbortController().signal);
  const result = name => rows.find(row => row.label === name);
  assert.equal(result('email').group, 'History and memory');
  assert.equal(result('activity').hint, 'Activity');
  assert.equal(result('email').hint, 'Email');
  const icon = name => result(name).icon.props.children.type;
  assert.equal(new Set(['email','quote','memory'].map(icon)).size, 3);
});

test('a deal and its quotes keep distinct search rows even when they all open the deal', async t => {
  const href = '/records/deal/d1';
  const deal = { object_slug: 'deal', record_id: 'd1', href, title: 'North', subtitle: 'Proposal · GBP 12.34' };
  const quote = { object_slug: 'quote', record_id: 'q1', href, title: 'North 1', subtitle: 'Approved · EUR 12.01' };
  const restricted = {
    ...quote, record_id: 'q2', title: 'North 2', subtitle: 'Quote',
    metadata: { total_cents: 987654, currency: 'USD' },
  };
  const hits = [quote, deal, restricted, quote, { ...quote, record_id: 'q3', href: '//outside.invalid' }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, hits }));
  const open = t.mock.fn();
  const recent = [{ id: 'd1', objectSlug: 'deal', title: 'North' }];
  const search = crmSearch([], recent, [], open, () => {}, () => {}, () => {}, recent);
  const rows = (await search('North', new AbortController().signal)).filter(row => row.group === 'Deals and quotes');
  assert.deepEqual(rows.map(row => row.label), ['North', 'North 1', 'North 2']);
  assert.deepEqual(rows.map(row => row.detail), [deal.subtitle, quote.subtitle, 'Quote']);
  assert.equal(new Set(rows.map(row => row.id)).size, 3);
  for (const row of rows) row.onSelect();
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[href], [href], [href]]);
});
