import assert from 'node:assert/strict';
import { confirmDiscard, directoryControls, directoryReviews, refusedListRead, reviewImportOptions } from './directory-controls.browser.mjs';

export async function checkDailyWorkspaces(browser, origin) {
  await checkDailyChanges(browser, origin);
  for (const name of ['stages', 'create', 'directory', 'today', 'notices', 'theme', 'pairs', 'sharing', 'money', 'retry', 'bulk', 'templates', 'editor', 'enrollment', 'forecast', 'shortcuts', 'template', 'calendar']) {
    await checkReview(browser, origin, name);
  }
  const companyPath = '/records/company/01944444-1000-7000-8000-000000000001';
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const heading = (name) => page.getByRole('heading', { name, exact: true });
  const open = async (path) => {
    await page.goto(origin + path);
    await page.waitForLoadState('networkidle');
  };

  try {
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());

    await open('/records/deal/01944444-3000-7000-8000-000000000099');
    assert.equal(new URL(page.url()).pathname, '/today');
    await heading('To do').waitFor();
    await page.getByRole('link', {name:'Back to Today'}).click();
    await page.waitForURL(origin + '/today');
    await open('/today');
    const todo = page.getByRole('region', { name: 'To do', exact: true });
    const dealTitle = 'Pacific Craft 2027 Annual Private Label Renewal';
    const overdueDeal = todo.getByRole('link', { name: dealTitle, exact: true });
    await overdueDeal.waitFor();
    assert.equal(await overdueDeal.getAttribute('href'), '/records/deal/01944444-3000-7000-8000-000000000002');
    const dealRow = todo.locator('.crm-work-row').filter({ has: page.getByRole('link', { name: dealTitle, exact: true }) });
    assert.equal(await dealRow.count(), 1);
    assert.equal(await dealRow.getByRole('button', { name: /^Complete task/ }).count(), 0);
    await todo.getByRole('button', { name: 'Complete task Confirm revised pallet schedule with Devon Patel before Friday close' }).waitFor();
    await button('View setup').click();
    await heading('After that').waitFor();
    assert.equal(await heading('Suggestions').count(), 0);
    await button('Dismiss setup').click();
    await heading('Suggestions').waitFor();
    await button('Open meeting').first().click();
    await heading('Meeting briefing').waitFor();
    assert.equal(await heading('To do').count(), 1);

    await open(companyPath);
    assert.equal(await heading('Details').count(), 0);
    await button('More record actions').click();
    await page.getByRole('menuitem', { name: 'Details', exact: true }).click();
    await heading('Details').waitFor();

    await open('/directory/company');
    const initialRows = await page.locator('tbody tr').count();
    assert.ok(initialRows >= 8, 'sample directory contains at least eight companies');
    await button('Filter').click();
    await button('Add a rule').click();
    await page.getByLabel('Filter value', { exact: true }).fill('Northstar Roasters');
    assert.equal(await page.locator('tbody tr').count(), initialRows);
    await button('Apply').click();
    await button('Filter 1').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('tbody tr:not([aria-hidden])').length === 1);

    await page.getByRole('checkbox', { name: /select all/i }).first().click();
    const selection = page.getByRole('region', { name: 'Bulk record actions' });
    assert.equal(await selection.getByRole('button', { name: 'Queue drafts', exact: true }).count(), 0);
    await selection.getByRole('button', { name: 'More', exact: true }).click();
    await button('Queue drafts').waitFor();

    const response = await page.request.get(origin + '/api/crm/inbox/bootstrap');
    assert.ok(response.ok());
    const { threads, people, deals } = await response.json();
    assert.ok(threads.length >= 8, 'sample Inbox contains at least eight threads');
    assert.ok(people.length >= 8, 'sample Inbox contains at least eight contacts');
    assert.ok(deals.length >= 8, 'sample Inbox contains at least eight deals');

    await open('/pipeline/stages');
    const rows = page.locator('.crm-stage-table .crm-stage-row:not(.crm-stage-head)');
    const stageName = (row) => row.getByRole('textbox', { name: 'Stage name' });
    const first = await stageName(rows.first()).inputValue();
    const second = await stageName(rows.nth(1)).inputValue();
    await rows.first().getByLabel('Drag ' + first + ' to reorder').dragTo(rows.nth(1));
    assert.equal(await stageName(rows.first()).inputValue(), second);
    await button('Move ' + first + ' up').click();
    assert.equal(await stageName(rows.first()).inputValue(), first);

    for (const width of [1440, 1280, 390]) {
      await page.setViewportSize({ width, height: 920 });
      await open('/pipeline');
      await page.getByRole('tab', { name: 'List', exact: true }).click();
      if (width === 390) {
        const list = page.getByRole('table', { name: 'Pipeline deals' });
        const stage = list.getByRole('row').filter({ has: page.locator('.crm-stage-total', { hasText: 'Qualification' }) });
        await stage.waitFor();
        assert.doesNotMatch(await stage.innerText(), /Next step|Due|In this stage|Owner/);
        assert.match(await list.getByRole('row').filter({ hasText: 'First order' }).first().innerText(), /Next step/);
      }
      await button(/^Preview Pacific Craft/).click();
      await page.getByRole('link', { name: 'Open deal', exact: true }).last().waitFor();
      const outcome = button('Won or lost');
      await outcome.waitFor();
      assert.ok(await outcome.isDisabled(), 'an open deal cannot record a closed outcome');
      assert.match(await outcome.getAttribute('title'), /Closed Won or Closed Lost/);
      const row = page.locator('table[aria-label="Pipeline deals"] tbody tr').first();
      assert.equal(await row.evaluate(element => getComputedStyle(element).display), width === 390 ? 'grid' : 'table-row');
      const deals = page.locator('table[aria-label="Pipeline deals"]');
      assert.equal(await deals.locator('thead th').filter({ hasText: /^Stage$/ }).count(), 0);
      assert.match(await row.innerText(), /Qualification/);
      await open('/pipeline');
      await page.getByRole('tab', { name: 'List', exact: true }).click();
      await button('More pipeline actions').click();
      await page.getByRole('menuitem', { name: 'New pipeline', exact: true }).click();
      const starter = page.getByRole('combobox', { name: 'Start from', exact: true });
      await starter.click();
      await page.getByRole('option', { name: 'Blank pipeline', exact: true }).click();
      assert.equal(await starter.innerText(), 'Blank pipeline');
      assert.equal(await row.evaluate(element => getComputedStyle(element).display), width === 390 ? 'grid' : 'table-row');

      await open(companyPath);
      await button('Assistant').click();
      const ask = page.getByRole('textbox', { name: 'Ask the Assistant', exact: true });
      await ask.fill('What do I need to know before I approve?');
      await ask.press('Enter');
      const hint = page.getByText(/Ask again to review a change/);
      await hint.waitFor();
      await hint.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
      const top = (await ask.boundingBox()).y;
      for (const text of [page.getByText('Proposed task', { exact: true }), page.getByText('The target changed.'), hint]) {
        const box = await text.boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= top, 'Proposal and warning clear the Ask field');
      }
      const history = page.locator('table[aria-label="History"] tbody tr').first();
      assert.equal(await history.evaluate(element => getComputedStyle(element).display), width === 390 ? 'grid' : 'table-row');

      await open('/directory/company');
      await button('New company').first().click();
      await page.getByRole('textbox', { name: 'Company name', exact: true }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), initialRows);
    }
  } finally {
    await page.close();
  }
}

export async function checkRenewalWindow(browser, origin) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    let days = [75];
    await page.route('**/api/crm/reports/bootstrap?*', async route => {
      const response = await route.fetch();
      const data = await response.json();
      const [company] = data.renewals.upcoming_renewals;
      data.renewals.upcoming_renewals = days.map((n, index) => ({
        ...company, company_id: String(index), company_name: 'Customer ' + index,
        days_until_renewal: n, window: n < 0 ? 'overdue' : n > 60 ? '90d' : '60d',
        risk_level: 'high', risk_reasons: ['No open renewal deal.'],
      }));
      await route.fulfill({json:data});
    });
    const openReview = async () => {
      await page.goto(origin + '/reports?tab=renewals');
      await page.getByRole('combobox', {name:'Fiscal quarter'}).click();
      await page.getByRole('option').nth(1).click();
      await page.getByText('Customer 0', {exact:false}).first().waitFor();
      await page.getByRole('button', {name:'More', exact:true}).click();
      await page.getByRole('button', {name:'Draft renewal reminders in Today'}).click();
      return page.getByRole('dialog', {name:'Draft renewal follow-ups'});
    };
    const outside = await openReview();
    assert.match(await outside.innerText(), /Customer 0 · Outside the 60-day window/);
    assert.ok(await outside.getByRole("combobox", {name:"Next step"}).isEnabled());
    assert.ok(await outside.getByRole('button', {name:'Queue drafts'}).isDisabled());
    days = [-2, 31, 32, 33, 60, 60];
    const review = await openReview();
    const rows = review.locator('tbody tr');
    assert.equal(await rows.count(), 5);
    assert.match(await rows.first().innerText(), /Customer 0.*2 days overdue/s);
    assert.match(await rows.last().innerText(), /Customer 4/);
    assert.match(await review.innerText(), /Customer 5 · Outside the first five/);
    assert.ok(await review.getByRole('button', {name:'Queue drafts'}).isEnabled());
  } finally {
    await page.close();
  }
}

export async function checkDailyChanges(browser, origin) {
  await checkRenewalWindow(browser, origin);
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(30_000);
  const missing = [];
  try {
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const check = async (path, run) => {
      await page.goto(origin + path);
      await page.waitForLoadState('networkidle');
      page.setDefaultTimeout(1800);
      try { await run(); } catch (error) { missing.push(path + ' ' + error.message); }
    };
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' }).first();
    await check('/directory/lists', async () => {
      await page.locator('tbody [data-slot=table-open]').first().click();
      const remove = page.getByRole('button', {name:/^Remove .* from list$/});
      await remove.first().waitFor();
      const count = await remove.count();
      const first = await remove.first().getAttribute('aria-label');
      await remove.first().click();
      await button('Cancel').click();
      assert.equal(await remove.count(), count);
      await remove.first().click();
      await page.getByText(/The record stays in CRM/).waitFor();
      await button('Remove from list').click();
      await page.getByRole('button', {name:first, exact:true}).waitFor({state:'hidden'});
      assert.equal(await remove.count(), count - 1);
    });
    await check('/records/deal/01944444-3000-7000-8000-000000000001', async () => {
      const endpoint = '**/api/crm/objects/deal/records/*';
      await button('More record actions').click();
      await button('Edit').click();
      await page.route(endpoint, route => route.request().method() === 'PATCH'
        ? route.fulfill({status:409,json:{ok:false,error:{message:'The deal changed.'}}})
        : route.fulfill({json:{ok:true, record:{id:new URL(route.request().url()).pathname.split('/').pop(), title:'Newer title'}}}));
      const title = page.getByLabel('Deal name', {exact:true});
      await title.fill('Keep my changes');
      await button('Save').click();
      await page.getByText('Latest change', {exact:true}).waitFor();
      await button('Cancel').waitFor();
      await button('Reload deal').click();
      await page.getByText('Newer title', {exact:true}).waitFor();
      assert.equal(await title.inputValue(), 'Keep my changes');
      assert.equal(await button('Save').isDisabled(), true);
      await page.unroute(endpoint);
    });
    await check('/records/company/01944444-1000-7000-8000-000000000001', async () => {
      await button('New deal').click();
      const company = page.getByRole('combobox', {name: 'Company', exact: true});
      await company.waitFor();
      assert.match(await company.innerText(), /Northstar Roasters/);
    });
    await check('/records/deal/01944444-3000-7000-8000-000000000001', async () => {
      let writes = 0;
      const room = '**/api/crm/abm/rooms';
      const tokens = '**/api/crm/portals/tokens';
      await page.route(room, route => route.fulfill({json: {ok:true, portal_url:'https://example.test/room'}}));
      await page.route(tokens, route => {
        writes++;
        return route.fulfill({json: {ok:true, portal_url:'https://example.test/booking'}});
      });
      await button('More record actions').click();
      await button('Share buyer room').click();
      await button('Create booking link').waitFor();
      await page.getByRole('combobox', {name:'Link to'}).click();
      await page.getByRole('option', {name:'Booking'}).click();
      assert.equal(writes, 0);
      await button('Create booking link').click();
      await page.locator('input[value="https://example.test/booking"]').waitFor();
      assert.equal(writes, 1);
      await page.unroute(room);
      await page.unroute(tokens);
    });
    await check('/directory/deal', async () => {
      const route = '**/api/crm/abm/rooms';
      const ids = [];
      await page.route(route, request => {
        const {deal_id} = request.request().postDataJSON();
        ids.push(deal_id);
        return ids.length === 2
          ? request.fulfill({status:403, json:{ok:false}})
          : request.fulfill({json:{ok:true,portal_url:`https://example.test/room/${deal_id}`}});
      });
      await page.getByRole('checkbox',{name:/select all/i}).first().click();
      await page.getByRole("region",{name:"Bulk record actions"}).getByRole("button",{name:"Create buyer rooms"}).waitFor();
      await button('Create buyer rooms').click();
      await button('Create links').click();
      const results = page.getByRole('table',{name:'Room results'});
      await results.getByRole('columnheader',{name:'Result'}).waitFor();
      assert.equal(ids.length, 5);
      assert.equal(await results.getByRole('link',{name:'Open'}).count(), 4);
      assert.match(await results.locator('tbody tr').nth(1).innerText(), /Could not create/);
      assert.equal(await page.getByRole('link',{name:'Open first room'}).getAttribute('href'), `https://example.test/room/${ids[0]}`);
      await button('Done').click();
      await results.waitFor({state:'hidden'});
      await page.unroute(route);
    });
    await check('/pipeline', async () => {
      await button(/^Preview /).click();
      await page.getByRole('heading', {name:'Before it can be won'}).waitFor();
      const stage = page.getByRole('combobox', {name:/Change stage for/});
      assert.equal(await stage.isVisible(), false);
      await page.locator('summary').filter({hasText:/^More$/}).click();
      await stage.waitFor();
    });
    await check('/pipeline', async () => {
      const moves = [];
      const url = '**/api/crm/objects/deal/records/*';
      await page.route(url, route => {
        moves.push(route.request().postDataJSON());
        return route.fulfill({status:422, json:{ok:false,error:{
          code:'STAGE_GATE_FAILED', message:'Stage requirements are not met.',
          details:{violations:[{code:'REQUIRED_FIELD', field:'close_date', message:'Close date is required.'}]},
        }}});
      });
      const chooseStage = async () => {
        await button(/Preview Pacific Craft/).click();
        await page.locator('summary').filter({hasText:/^More$/}).click();
        await page.getByRole('combobox',{name:/Change stage/}).click();
        return page.getByRole('option',{name:/Proposal/}).first();
      };
      const actions = button(/Actions for Pacific Craft/);
      assert.equal(await actions.count(), 1);
      await actions.click();
      await page.getByRole('link', {name:'Open Pacific Craft Grocers'}).waitFor();
      await button(/^Draft a follow-up · Pacific Craft/).waitFor();
      assert.equal(moves.length, 0);
      await button('Move to Proposal').click();
      await page.getByLabel('Expected close date').focus();
      await page.getByLabel('Expected close date').fill('2030-05-06');
      await button('Save and move to Proposal').click();
      await page.getByText(/Close date is required/).waitFor();
      assert.equal(moves.length, 2);
      assert.equal(moves[1].stage_slug, 'proposal');
      assert.equal(moves[1].close_date, '2030-05-06');
      await button('Cancel').click();
      await (await chooseStage()).waitFor();
      await page.unroute(url);
    });
    await check('/records/deal/01944444-3000-7000-8000-000000000001?tab=quotes', async () => {
      const url = '**/api/crm/quotes/price-preview';
      const products = '**/api/crm/products';
      await page.route(products, route => route.fulfill({json:{products:[{
        id:'catalog', sku:'test-1', name:'Test service', billing_interval:'one_time',
        default_unit_price_cents:100, currency:'USD',
      }]}}));
      await page.route(url, route => route.fulfill({json:{ok:true,pricing:{
        total_cents:100, line_items:[{line_total_cents:null, line_subtotal_cents:100}],
      }}}));
      await button('New quote').click();
      assert.equal(await page.getByRole('tablist',{name:'Record sections'}).count(), 0);
      await page.getByRole('combobox',{name:'Price list'}).waitFor();
      const product = page.getByRole('combobox',{name:'Line 1 catalog SKU'});
      await product.waitFor();
      assert.equal(await page.getByLabel('Line 1 unit price').inputValue(), '');
      assert.ok(await button('Save draft').isDisabled());
      await product.click();
      await page.getByRole('option',{name:/Test service/}).click();
      await page.getByText(/Unable to compute CPQ preview/).waitFor();
      await page.getByText('Total unavailable',{exact:true}).waitFor();
      assert.ok(await button('Save draft').isDisabled());
      await page.unroute(url);
      await page.unroute(products);
    });
    await check('/records/person/01944444-2000-7000-8000-000000000001', async () => {
      await page.route('**/api/crm/objects/person/records/*/relationship', route =>
        route.fulfill({json:{ok:true,relationship:{record_id:'other',score:91}}}));
      await button('See relationship details').click();
      await button('Recheck health').click();
      await page.getByText('Relationship health could not be verified for this record.').waitFor();
      await button('Open record').click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
    });
    await check('/reports', async () => {
      await page.route('**/api/crm/reports/bootstrap?*', route =>
        route.fulfill({json:{ok:true,measures:{open_pipeline_cents:200000,quotes_accepted:null}}}));
      await page.getByRole('combobox',{name:'Fiscal quarter'}).click();
      await page.getByRole('option').nth(1).click();
      await page.getByText('Quote totals unavailable').waitFor();
      assert.doesNotMatch(await page.locator('main').innerText(), /NaN|undefined|null of/);
      await page.unroute('**/api/crm/reports/bootstrap?*');
    });
    await check('/ask', async () => {
      await button('Fill a field').click();
      await page.getByRole('link', {name:'Assistant', exact:true}).last().click();
      await button('Fill a field').waitFor();
      const result = {
        answer_markdown:'Open deals by stage',
        schema_proposals:[{id:'tier',object_slug:'company',field_slug:'tier',field_type:'text',label:'Tier',rationale:'Group customers'}],
        pipeline_proposals:[{action:'create_pipeline',pipeline_slug:'wholesale',pipeline_name:'Wholesale'}],
        artifacts:[
          {kind:'chart', chart_type:'bar', id:'open', title:'Open amounts', series:[
            {label:'Missing',value:null}, {label:'Proposal',value:3,href:'/deals?stage=proposal'},
          ]},
          {kind:'chart', chart_type:'bar', id:'unknown', title:'Other amounts', series:[]},
        ],
      };
      await page.route('**/api/crm/agent/ask/stream', route => route.fulfill({
        contentType:'text/event-stream',
        body:`event: done\ndata: ${JSON.stringify({type:'done',result})}\n\n`,
      }));
      const failAnswer = route => route.fulfill({status:503,json:{ok:false,error:{message:'Answer unavailable.'}}});
      await page.route('**/api/crm/agent/ask**', failAnswer);
      await page.getByRole('textbox',{name:'Ask the Assistant'}).fill('Show the pipeline');
      await button('Ask').click();
      await page.getByText(/Answer unavailable/).waitFor();
      await page.unroute('**/api/crm/agent/ask**', failAnswer);
      await button('Try again').click();
      await page.getByText('Some values are unavailable.').waitFor();
      await page.getByText('No chart data available.').waitFor();
      await page.route('**/api/crm/agent/ask/apply-pipeline', route =>
        route.fulfill({json:{ok:true,applied:true,pipeline:{slug:'other'}}}));
      await button('Review pipeline').click();
      await button('Create pipeline').click();
      await page.getByText('Pipeline change unconfirmed.').waitFor();
      await page.keyboard.press('Escape');
      await page.route('**/api/crm/agent/ask/apply-schema', route =>
        route.fulfill({json:{ok:true,object_slug:'company',field_slug:'other',applied:{revision:2}}}));
      await button('Review field').click();
      await button('Add field').click();
      await page.getByText('Field change unconfirmed.').waitFor();
      await page.keyboard.press('Escape');
      const link = page.getByRole('link',{name:/Open pipeline.*Proposal/});
      await link.click();
      await page.waitForURL('**/directory/deal?**');
      assert.equal(new URL(page.url()).searchParams.get('q'), 'status:open stage:proposal');
      await page.getByRole('heading',{name:'Deals',exact:true}).waitFor();
    });
    await check('/directory/company', async () => {
      await button('New company').click();
      const name = page.getByLabel('Company name',{exact:true});
      await name.fill('Draft company');
      const tab = page.getByRole('tab',{name:'Company',exact:true});
      await tab.focus();
      const switchPrompt = page.waitForEvent('dialog').then(async dialog => {
        await dialog.dismiss();
        assert.equal(dialog.type(), 'confirm');
        assert.equal(dialog.message(), 'Switch record type with unsaved changes?');
      });
      await page.keyboard.press('ArrowLeft');
      await Promise.all([switchPrompt, page.keyboard.press('Enter')]);
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
      assert.equal(await name.inputValue(), 'Draft company');
      await confirmDiscard(page, () => button('Cancel').click());
      await name.waitFor({ state: 'hidden' });
    });
    await check('/directory/company', async () => {
      await button(/^Quick preview/).click();
      await page.getByRole('heading', { name: 'Latest' }).waitFor();
      await button('More company actions').click();
      await button('Relationship health').click();
      await button('Recheck health').waitFor();
    });
    await check('/directory/company', async () => {
      await button(/^Quick preview/).click();
      await button('Edit').click();
      await page.getByLabel('Company name',{exact:true}).waitFor();
      await page.getByRole('combobox',{name:'Owner',exact:true}).waitFor();
    });
    await check('/directory/company', async () => {
      await button('New company').click();
      await page.getByRole('tab', { name: 'Person', exact: true }).click();
      await page.getByLabel('First name').waitFor();
    });
    await check('/inbox', async () => {
      await button('More').click();
      await page.getByRole('combobox', { name: 'Owner', exact:true }).waitFor();
      await page.getByRole('group', { name: 'Thread triage' }).waitFor();
    });
    await check('/directory/company?task=import', async () => {
      await page.getByText('Drop a CSV file here').waitFor();
    });
    await check('/directory/person', async () => {
      await page.getByRole('checkbox', { name: /Select all/ }).first().click();
      await page.getByRole('region', {name:'Bulk record actions'}).getByRole('button',{name:'More'}).click();
      await button('Queue drafts').click();
      await page.getByRole('heading', { name: 'Queue reply drafts' }).waitFor();
      await button('Queue 8 drafts').waitFor();
      await page.getByText(/Example draft/).waitFor();
      await button('Preview draft for Devon Patel').click();
      await page.getByText('Example draft · Devon Patel').waitFor();
      await button('Cancel').click();
    });
    await check('/reports?tab=charts', async () => {
      assert.equal(await button('Overview').getAttribute('aria-pressed'), 'true');
    });
    await check('/reports?tab=revivals', async () => {
      await page.getByRole('tab', {name:/Lost deals/}).click();
      assert.equal(await page.getByRole('checkbox', {name:/Select /}).count(), 0);
      await button('More').click();
      await page.getByRole('checkbox', {name:/Select /}).first().check();
      await button('Draft follow-ups in Today').click();
      await page.getByRole('heading', {name:'Lost deals'}).waitFor();
    });
    await check('/records/deal/01944444-3000-7000-8000-000000000001', async () => {
      await page.getByRole('tab', {name:/Files/}).click();
      await page.route('**/documents/*/download', route => route.fulfill({status:403}));
      await button('Download').click();
      await page.getByText('Could not download this file.').waitFor();
      await page.getByPlaceholder('Name of the file').fill('Order terms');
      await button('Add a link').click();
      assert.equal(await page.getByRole('dialog').getByLabel('Title', {exact:true}).inputValue(), 'Order terms');
      await page.getByLabel('Or paste an address').waitFor();
      assert.equal(await page.getByRole('checkbox', {name:'Show in the buyer room'}).isChecked(), false);
    });
    await check('/records/company/01944444-1000-7000-8000-000000000001', async () => {
      await button('More record actions').click();
      await page.getByRole('menuitem', {name:'Signals'}).click();
      await page.getByRole('dialog', {name:/Signals for/}).waitFor();
    });
    await check('/directory/company', async () => {
      await page.locator('tbody tr').first().getByRole('checkbox').check();
      await button('Archive').click();
      await page.getByRole('dialog', {name:/Archive Northstar/}).waitFor();
    });
    await check('/records/deal/01944444-3000-7000-8000-000000000001?tab=quotes', async () => {
      const pending = page.getByRole('row').filter({hasText:'Waiting for approval'}).first();
      assert.equal(await pending.getByRole('button',{name:'Share'}).count(), 0);
      await pending.getByRole('button',{name:'Open'}).click();
      await page.getByRole('dialog').getByText(/Waiting for approval/).waitFor();
      await button('Draft a counteroffer').click();
      await page.getByRole('dialog', {name:'Draft a price reply'}).waitFor();
    });
    await check('/reports', async () => {
      await page.getByText('Export', {exact:true}).click();
      await button('Sales summary').click();
      const summary = page.getByRole('dialog', {name:'Sales summary'});
      await summary.getByRole('button', {name:'Close', exact:true}).last().click();
      await button('More').click();
      await page.getByText('Top source', {exact:true}).waitFor();
    });
    await check('/reports?tab=renewals', async () => {
      const endpoint = '**/api/crm/renewals/queue-proposals';
      await page.route(endpoint, route => route.fulfill({status:403,json:{ok:false,error:{message:'Renewal access refused.'}}}));
      await button('More').click();
      await button('Draft renewal reminders in Today').click();
      const step = page.getByRole('combobox', {name:'Next step'});
      assert.ok(await step.isEnabled());
      await step.click();
      await page.getByRole('option', {name:'Draft an email for Today'}).click();
      await button('Queue drafts').click();
      const panel = page.getByRole('dialog', {name:'Draft renewal follow-ups'});
      await panel.getByRole('alert').filter({hasText:'Renewal access refused.'}).waitFor();
      assert.ok(await button('Queue drafts').isDisabled());
      assert.ok(await step.isDisabled());
      await panel.getByText('Northstar Roasters').waitFor();
      await page.unroute(endpoint);
    });
    await check('/records/company/01944444-1000-7000-8000-000000000001', async () => {
      const endpoint = '**/api/crm/estate/signals?*';
      await page.route(endpoint, route => route.fulfill({status:503,json:{ok:false}}));
      await button('More record actions').click();
      await page.getByRole('menuitem',{name:'Signals'}).click();
      await button('Refresh signals').click();
      await page.getByText(/Could not load account signals/).waitFor();
      await page.unroute(endpoint);
    });
    await check('/reports?tab=groups', async () => {
      await button('Suggest contact').click();
      await page.getByRole('heading', {name:'Buying groups'}).waitFor();
    });
    await check('/inbox?tab=sequences', async () => {
      await page.locator('.crm-sequence-options').waitFor();
      assert.equal(await page.getByText('More', {exact:true}).filter({visible:true}).count(), 1);
      await page.locator('.crm-sequence-options').getByText('More', {exact:true}).click();
      await page.getByRole('link',{name:'Connect a mailbox'}).waitFor();
      await button('Refresh').waitFor();
      await button(/^Delete /).click();
      const review = page.getByRole('dialog', {name:/Delete /});
      await review.waitFor();
      assert.match(await review.innerText(), /Steps\s+3 over 10 days\s+Active enrollments\s+5\s+People already enrolled/);
      await button('Cancel').click();
    });
    await check('/reports?tab=charts', async () => {
      const saved = {slug:'overview', name:'Overview', description:'Deals', digest_schedule:'off',
        digest_channel:'slack', digest_target:null, display_order:3};
      const writes = [];
      await page.route('**/reports/dashboards', route => {
        if (route.request().method() === 'GET') return route.fulfill({json:{ok:true,dashboards:[saved]}});
        writes.push(route.request().postDataJSON());
        return route.fulfill({json:{ok:true,dashboard:writes[0]}});
      });
      await button('Edit dashboard').click();
      await page.getByRole('combobox',{name:'Summary schedule'}).click();
      await page.getByRole('option',{name:/weekly/i}).click();
      await button('Save dashboard').click();
      await page.getByText('Schedule saved.',{exact:true}).first().waitFor();
      assert.deepEqual(writes,[{...saved,digest_schedule:'weekly'}]);
    });
    await check('/today', async () => {
      await button('More Today actions').waitFor();
      const next = page.getByRole('region', {name:'Next'});
      assert.equal(await next.count(), 0);
      await button('More Today actions').click();
      await button('Show bookings and automations').click();
      await next.getByText('Upcoming booking', {exact:false}).first().waitFor();
      await button('More Today actions').click();
      await page.getByRole('link', {name:'Knowledge',exact:true}).last().waitFor();
    });
    await check('/today', async () => {
      await button('Review quote').click();
      await page.getByRole('heading', {name:'For review'}).waitFor();
      const decisions = page.locator('article.crm-work-item');
      assert.equal(await decisions.count(), 1);
      await decisions.getByText('Sample data. No email will be sent.', {exact:false}).waitFor();
    });
    await check('/directory/company', async () => {
      await button('Views').click();
      const grouping = page.getByRole('combobox', { name: 'Group by', exact: true });
      assert.equal(await grouping.count(), 1);
      await grouping.click();
      await page.getByRole('option', { name: 'No grouping', exact: true }).click();
      await button('Save view').click();
      await page.getByLabel('New saved view name').fill('Local test');
      const request = page.waitForRequest(r => r.url().endsWith('/views') && r.method() === 'POST');
      await button('Save view').click();
      const body = (await request).postDataJSON();
      assert.equal(body.visibility,'private');
      assert.ok(body.columns_config);
      await button('Delete view Local test').click();
      await page.getByRole('dialog',{name:'Remove Local test?'}).waitFor();
      await button('Cancel').click();
    });
    await check('/reports?tab=charts', async () => {
      await button('Add a chart').click();
      const panel = page.getByRole('dialog', {name:'Add a chart'});
      await panel.getByRole('combobox',{name:'Period'}).click();
      await page.getByRole('option',{name:'Custom dates'}).click();
      await panel.getByLabel('From', {exact:true}).fill('2026-12-31');
      await panel.getByLabel('Through', {exact:true}).fill('2026-12-01');
      assert.equal(await button('Add chart').isDisabled(), true);
    });
    await directoryControls(page, origin);
    await directoryReviews(page, origin);
    await refusedListRead(page, origin);
    await reviewImportOptions(page, origin);
    await check('/directory/workspace_deployment', async () => {
      await button(/^Quick preview/).click();
      await button('Edit').click();
      await page.getByLabel('Open after saving').check();
      let writes = 0;
      let id;
      await page.route('**/api/crm/objects/workspace_deployment/records/*', route => {
        const request = route.request();
        if (request.method() !== 'PATCH') return route.continue();
        writes++;
        id = new URL(request.url()).pathname.split('/').pop();
        return route.fulfill({json:{ok:true,record:{...request.postDataJSON(),id}}});
      });
      await button('Save').click();
      await page.waitForURL('**/records/workspace_deployment/*');
      assert.equal(new URL(page.url()).pathname, '/records/workspace_deployment/' + id);
      assert.equal(writes, 1);
    });
    await page.setViewportSize({width:390,height:844});
    await check('/directory/company', async () => {
      await page.locator('tbody tr').first().getByRole('button', { name: 'Alice Park' }).click();
      await page.locator('tbody tr').first().getByRole('combobox', {name:'Edit owner_id'}).waitFor();
    });
    assert.deepEqual(missing, []);
  } finally {
    await page.close();
  }
}

export async function checkReview(browser, origin, name) {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const button = name => page.getByRole('button', {name, exact:true});
  try {
    await page.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
    if (name === 'stages') {
      const {getDemoPipelineBoard} = await import('../src/lib/demo-data.ts');
      const board = getDemoPipelineBoard();
      const pipeline = {...board.pipeline, is_default:true, currency:'USD',
        stages:board.columns.map(({stage, deals}) => ({...stage, deal_count:deals.length, open_deal_count:deals.length}))};
      await page.route('**/pipelines?include_archived=true', r => r.fulfill({json:{ok:true,pipelines:[
        pipeline, {...pipeline, slug:'previous', name:'Previous', is_default:false, archived_at:'2026-01-01T00:00:00Z'},
      ]}}));
      await page.setViewportSize({width:390,height:844});
      await page.goto(origin + '/catalog?tab=pipelines');
      await page.getByRole('heading',{name:'Archived pipelines'}).waitFor();
      await page.getByText('Archived pipelines: 1. An archived pipeline keeps its history and can be brought back.').waitFor();
      await button('Restore Previous').waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize({width:1440,height:900});
      await page.goto(origin + '/pipeline/stages');
      await button('Remove stage').nth(1).click();
      await page.getByRole('combobox',{name:'Move them to'}).click();
      await page.getByRole('option',{name:/Proposal.*chance to win/}).click();
      await button('Move deals and remove').click();
      await button('Undo removal').waitFor();
      const names = page.getByRole('textbox',{name:'Stage name'});
      assert.equal(await names.count(), board.columns.length);
      assert.ok(await names.nth(1).isDisabled());
      await button('Undo removal').click();
      assert.equal(await names.nth(1).inputValue(), board.columns[1].stage.name);
      assert.ok(await names.nth(1).isEnabled());
      for (const index of [0, 1]) {
        await button('Remove stage').nth(index).click();
        await page.getByRole('combobox',{name:'Move them to'}).click();
        await page.getByRole('option',{name:/Proposal.*chance to win/}).click();
        await button('Move deals and remove').click();
      }
      await button('Undo removal').first().click();
      assert.equal(await names.first().inputValue(), board.columns[0].stage.name);
      await button('Undo removal').click();
      assert.deepEqual(await names.evaluateAll(inputs => inputs.map(input => input.value)),
        board.columns.map(column => column.stage.name));
      await button('New pipeline').click();
      await page.getByPlaceholder('Enterprise New Business').fill('販売チーム');
      assert.ok(await page.getByLabel('Short name', {exact:true}).isVisible());
      await page.getByLabel('Short name', {exact:true}).fill('sales_team');
      await page.getByText('US dollar (USD)',{exact:true}).first().waitFor();
      await page.locator('a[href="/today"]:visible').first().click();
      const leave = page.getByRole('dialog',{name:'Leave without saving?'});
      await leave.waitFor();
      await page.setViewportSize({width:390,height:844});
      await leave.getByText('Your unsaved changes will be lost if you leave this page.').waitFor();
      await leave.getByRole('button',{name:'Leave',exact:true}).waitFor();
      await leave.getByRole('button',{name:'Stay',exact:true}).click();
      assert.equal(await page.getByLabel('Short name', {exact:true}).inputValue(), 'sales_team');
    }
    if (name === 'create') {
      await page.goto(origin + '/pipeline');
      await button('New deal').click();
      await button('More record types').click();
      await button('Workspace Deployment').waitFor();
      await page.keyboard.press('Escape');
      await page.getByLabel('Open after saving').check();
      const currency = page.getByRole('combobox', {name:'Currency', exact:true});
      await currency.waitFor();
      assert.equal(await currency.innerText(), 'USD');
      assert.ok((await currency.boundingBox()).y < (await page.getByLabel('Expected close', {exact:true}).last().boundingBox()).y);
      await currency.click();
      await page.getByRole('option', {name:'EUR', exact:true}).click();
      assert.equal(await currency.innerText(), 'EUR');
    }
    if (name === 'directory') {
      await page.goto(origin + '/directory/company');
      await page.setViewportSize({width:390,height:844});
      const company = page.getByRole('link',{name:'Northstar Roasters',exact:true}).first();
      await company.waitFor();
      assert.ok((await company.boundingBox()).x < 100, 'phone list reserves room for the company name');
      await page.setViewportSize({width:1280,height:920});
      await page.getByRole('searchbox').fill('Unknown sample company');
      await button('Search records').click();
      await button('Clear search').waitFor();
      assert.equal(await page.getByText('Suggested filters').count(), 0);
      await button('Clear search').click();
      await page.locator('tbody tr').first().getByRole('button',{name:'Alice Park'}).click();
      const editor = page.getByRole('combobox', {name:'Edit owner_id'});
      assert.equal(await editor.inputValue(), 'Alice Park');
      await editor.press('Escape');
      await page.getByRole('button',{name:/^Quick preview/}).first().click();
      await page.getByText('1 of 8',{exact:true}).waitFor();
      await button('Next record').click();
      await page.getByText('2 of 8',{exact:true}).waitFor();
      await button('More company actions').click();
      await button('Relationship health').waitFor();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await button('Columns').click();
      await page.getByRole('combobox',{name:'Group columns by'}).click();
      await page.getByRole('option',{name:'Type',exact:true}).click();
      await page.keyboard.press('Escape');
      assert.match(await page.locator('tbody').first().innerText(), /^Customers · 3 shown/);
    }
    if (name === 'today') {
      await page.goto(origin + '/today');
      await button('View setup').click();
      await page.route('**/workspace/sync-readiness', r => r.fulfill({status:503,json:{ok:false}}));
      await button('More setup tools').click();
      await page.getByText('Could not check connected tools.', {exact:true}).waitFor();
      assert.equal(await page.getByRole('region', {name:'Connect your tools'}).count(), 0);
      assert.equal(await page.getByRole('heading', {name:'Setup checklist'}).count(), 0);
      await page.keyboard.press('Escape');
      await button('Dismiss setup').click();
      const todo = page.getByRole('region', {name:'To do'});
      await todo.getByRole('button', {name:'Open meeting'}).first().click();
      await page.getByRole('heading', {name:'Meeting briefing'}).waitFor();
      await page.keyboard.press('Escape');
      await button('Review contact').nth(1).click();
      await page.getByRole('heading', {name:/Marcus Lin/}).waitFor();
      await page.keyboard.press('Escape');
      await button('Review quote').click();
      const articles = page.locator('article.crm-work-item');
      const quote = articles.filter({visible:true});
      await quote.getByText('Sample data. No email will be sent.', {exact:false}).waitFor();
      assert.equal(await quote.count(), 1);
      await quote.getByText('Quote 2, $48,000', {exact:true}).waitFor();
      assert.equal(await articles.filter({hasText:'Sample data. No email will be sent.'}).count(), 1);
      // Next can retain the previous Today summary while the review panel is open.
      const retained = articles.filter({visible:false});
      assert.ok(await retained.count() <= 1);
      for (const row of await retained.all()) {
        assert.equal(await row.locator('.crm-work-row').count(), 1);
        assert.match(await row.textContent(), /Quote 2, \$48,000.*Northstar Roasters.*Review quote/s);
      }
      await page.keyboard.press('Escape');
      await button('More Today actions').click();
      const actions = page.getByRole('heading', {name:'Today actions'});
      await actions.waitFor();
      assert.ok((await button('Review all').boundingBox()).y < (await button('Meeting briefs').boundingBox()).y);
      await button('Review all').click();
      await page.getByRole('heading', {name:'For review'}).waitFor();
    }
    if (name === 'notices') {
      await page.route('**/notifications?limit=20', r => r.fulfill({status:503,json:{ok:false}}));
      await page.goto(origin + '/today');
      await page.getByRole('button',{name:/notifications/i}).first().click();
      await page.getByRole('alert').filter({hasText:'Notices could not load'}).first().waitFor();
      await page.keyboard.press('Escape');
      await button('Try again').first().waitFor();
      assert.equal(await page.locator('#notices').count(), 0);
    }
    if (name === 'theme') {
      await page.emulateMedia({colorScheme:'light'});
      await page.goto(origin + '/today');
      await page.getByRole('button',{name:/^Account,/}).click();
      const choose = name => page.getByRole('menuitemradio',{name,exact:true}).click();
      const expectMode = mode => page.locator('html[data-ds-mode="' + mode + '"]').waitFor({state:'attached'});
      await choose('Dark');
      await expectMode('dark');
      await choose('Auto');
      await expectMode('light');
      await page.reload();
      await page.emulateMedia({colorScheme:'dark'});
      await expectMode('dark');
      await page.emulateMedia({colorScheme:'light'});
      await expectMode('light');
    }
    if (name === 'retry') {
      await page.route('**/pipelines?include_archived=true', r => r.fulfill({status:500,json:{ok:false}}), {times:1});
      await page.goto(origin + '/pipeline/stages');
      await button('Try again').click();
      await button('Remove stage').first().waitFor();
    }
    if (name === 'templates') {
      await page.goto(origin + '/inbox?tab=templates');
      await button('New template').waitFor();
      assert.equal(await button('More').count(), 0);
      await page.getByRole('columnheader', {name:'Used'}).waitFor();
      await page.getByRole('tab', {name:/Threads/}).click();
      await button('Mailbox tools').click();
      await button('Refresh').waitFor();
      await page.getByRole('link', {name:'Connect a mailbox'}).waitFor();
    }
    if (name === 'editor') {
      await page.goto(origin + '/inbox?tab=templates');
      await button('New template').click();
      const dialog = page.getByRole('dialog', {name:'New template'});
      await dialog.getByLabel('Name', {exact:true}).fill('Glaze choice');
      assert.ok(await dialog.getByLabel('Short name').isVisible());
      assert.equal(await dialog.getByLabel('Short name').inputValue(), 'glaze_choice');
      await button('Last name').click();
      assert.equal(await dialog.getByLabel('Template body').inputValue(), '{{last_name}}');
      assert.equal(await dialog.getByRole('button',{name:/^(Owner|Quote link)$/}).count(), 0);
      await dialog.getByLabel('Template body').fill('{{last_name}} {{owner.name}}');
      await dialog.getByText('Chen {{owner.name}}', {exact:true}).waitFor();
      await dialog.getByLabel('Template subject').fill('For {{company.name}}');
      await dialog.getByText('For Northstar Roasters').waitFor();
    }
    if (name === 'enrollment') {
      const bootstrap = await page.request.get(origin + '/api/crm/inbox/bootstrap');
      const [template] = (await bootstrap.json()).sequence_templates;
      const requests = [];
      await page.route('**/api/crm/cadences/enroll', route => {
        requests.push(route.request().postDataJSON());
        const code = requests.length === 1 ? 'CADENCE_TEMPLATE_CHANGED' : 'ALREADY_ENROLLED';
        return route.fulfill({status:409, json:{ok:false, error:{code, message:'Enrollment declined ' + requests.length}}});
      });
      const start = async () => {
        const attempt = requests.length + 1;
        await button('Start sequence').click();
        await page.getByText('Enrollment declined ' + attempt, {exact:true}).waitFor();
        assert.equal(requests.length, attempt);
        return requests.at(-1);
      };
      await page.goto(origin + '/inbox?tab=sequences');
      await button('Add a contact').click();
      await page.getByRole('combobox', {name:'Contact', exact:true}).click();
      await page.getByRole('option', {name:/Maya Chen, Northstar Roasters/}).click();
      await page.getByText('Maya allows email', {exact:true}).waitFor();
      assert.ok(await page.getByRole('dialog').last().getByText(/A stopped run cannot be resumed/).isVisible());
      for (const name of ['Sequence', 'Send from']) {
        const field = page.getByRole('combobox', {name, exact:true});
        await field.click();
        await page.getByRole('option').first().click();
      }
      await button('Preview sequence').click();
      await button('Start sequence').waitFor();
      await button('Cancel').waitFor();
      const saved = await start();
      assert.equal(saved.sequence_slug, template.slug);
      assert.equal(saved.template_id, template.id);
      assert.equal(saved.template_revision, template.template_revision);
      assert.equal('steps' in saved, false);
      assert.deepEqual(await start(), saved);

      await page.getByLabel('First email template').fill('Personal note');
      await page.getByRole('dialog', {name:/Preview custom sequence/}).waitFor();
      const custom = await start();
      assert.notEqual(custom.cadence_slug, template.slug);
      assert.equal(custom.steps[0].body_text, 'Personal note');
      for (const field of ['sequence_slug', 'template_id', 'template_revision']) assert.equal(field in custom, false);

      await button('Back').click();
      await page.getByRole('combobox', {name:'Sequence', exact:true}).click();
      await page.getByRole('option').first().click();
      await page.getByRole('dialog').last().getByText('Edit steps', {exact:true}).click();
      await page.getByLabel('Step 1 subject').fill('Custom subject');
      await button('Preview sequence').click();
      await page.getByRole('dialog', {name:/Preview custom sequence/}).waitFor();
      const edited = await start();
      assert.equal(edited.steps[0].subject, 'Custom subject');
      assert.equal('sequence_slug' in edited, false);
      await button('Back').click();
      await page.getByLabel('Sequence identifier').fill('');
      await page.getByRole('dialog').last().getByText('Edit steps', {exact:true}).click();
      assert.equal(await page.getByLabel('Sequence identifier').isVisible(), false);
      await button('Preview sequence').click();
      await page.getByText('Enter a sequence identifier.', {exact:true}).waitFor();
      await page.getByLabel('Sequence identifier').waitFor();
      assert.equal(await button('Start sequence').count(), 0);
      await button('Preview sequence').waitFor();
    }
    if (name === 'forecast') {
      await page.goto(origin + '/pipeline');
      await page.getByRole('tab', {name:'Forecast'}).click();
      const reps = page.getByRole('table', {name:'Forecast by owner'});
      await reps.getByRole('columnheader', {name:'Deals closing'}).waitFor();
      await page.getByRole('combobox', {name:'Owner', exact:true}).click();
      await page.getByRole('option', {name:'Alice Park', exact:true}).click();
      await reps.getByText('Alice Park', {exact:true}).waitFor();
      assert.equal(await reps.getByText('Marcus Lee', {exact:true}).count(), 0);
      assert.equal(await reps.locator('tfoot').count(), 0);
      await page.getByRole('combobox', {name:'Select pipeline'}).waitFor();
    }
    if (name === 'shortcuts') {
      await page.goto(origin + '/today');
      await button('New task').waitFor();
      await page.keyboard.press('Shift+Slash');
      const dialog = page.getByRole('dialog', {name:'Keyboard shortcuts'});
      await dialog.getByText('then T, I or P').waitFor();
      await dialog.getByText('This list').waitFor();
      await dialog.getByRole('button', {name:'More'}).click();
      await dialog.getByText('CRM settings', {exact:true}).waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
    }
    if (name === 'template') {
      await page.goto(origin + '/records/company/01944444-1000-7000-8000-000000000001');
      await button('Write email').click();
      await page.getByText('Sample data. No email will be sent.', {exact:true}).waitFor();
      await page.getByText('Maya allows email', {exact:true}).waitFor();
      await page.getByText('Would send to Maya Chen and record this email in History.', {exact:true}).waitFor();
      await page.getByRole('combobox',{name:'Email template'}).click();
      await page.keyboard.press('Escape');
      let prompted = false;
      page.on('dialog', async dialog => { prompted = true; await dialog.dismiss(); });
      await button('Discard').click();
      assert.equal(prompted, false);
    }
    if (name === 'bulk') {
      const writes = [];
      await page.route('**/objects/company/records/*', r => {
        writes.push(r.request().postDataJSON());
        return r.fulfill({status:403,json:{ok:false}});
      });
      await page.goto(origin + '/directory/company');
      for (let i=0;i<3;i++) await page.locator('tbody tr').nth(i).getByRole('checkbox').check();
      await page.getByRole('region',{name:'Bulk record actions'}).getByRole('button',{name:'Owner',exact:true}).click();
      await button('No owner').click();
      assert.deepEqual(writes, []);
      const apply = button('Apply to 3 companies');
      await apply.click();
      await page.getByRole('columnheader',{name:'Result'}).waitFor();
      assert.ok(await apply.isDisabled());
      assert.deepEqual(writes, Array(3).fill({owner_id:null}));
      assert.ok(await button('Cancel').isVisible());
    }
    if (name === 'sharing') {
      await page.goto(origin + '/records/deal/01944444-3000-7000-8000-000000000001');
      await page.getByRole('tab', {name:'Buyer room'}).click();
      await page.getByText('Quote 2 · Pending approval · $48,000', {exact:true}).waitFor();
      await page.getByText('Already sent · Quote 1 · $44,000', {exact:true}).waitFor();
      await page.getByText('Wait for approval before sharing. Anyone with the link may see this version now.', {exact:true}).waitFor();
    }
    if (name === 'money' || name === 'calendar') {
      await page.route('**/objects/deal/query', async r => {
        const json = {ok:true,rows:[{status:'open'}]};
        const date = new Date().toISOString().slice(0,10);
        json.rows = Array.from({length:7}, (_, i) => ({...json.rows[0], id:'01944444-3000-7000-8000-00000000000'+i,
          title:'Long name '.repeat(8)+i, days_in_stage:19, rotting_days:10, is_rotting:true,
          amount_cents:i===0?null:123456796, currency:i===1?null:'USD', close_date:date}));
        await r.fulfill({json});
      });
      await page.goto(origin + '/directory/deal');
      await page.locator('tbody tr').first().waitFor();
      await page.getByRole('searchbox').fill('Long name');
      await button('Search records').click();
      await page.getByText(/^Long name/).first().waitFor();
      if (name === 'money') {
        assert.match(await page.locator('tbody').first().innerText(), /19 days, limit 10/);
        assert.match(await page.locator('tbody').first().innerText(), /No amount/);
        assert.match(await page.locator('tbody').first().innerText(), /currency not set/);
        await page.getByText(/2 excluded/).first().waitFor();
        await page.setViewportSize({width:1440,height:900});
        const title = 'Long name '.repeat(8)+'0';
        const link = page.getByRole('link',{name:title,exact:true});
        assert.equal(await link.getAttribute('title'),title);
        assert.ok(await link.locator('span').last().evaluate(el =>
          el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
        assert.ok(await page.locator('.crm-table-bleed').first().evaluate(el=>el.scrollWidth <= el.clientWidth));
      } else {
        await button('Show as Table').click();
        await page.keyboard.press('Escape');
        const newDealFill = () => button('New deal').evaluate(el => getComputedStyle(el).backgroundColor);
        const initialFill = await newDealFill();
        await page.getByRole('button',{name:/^\d+ more$/}).first().click();
        const day = page.locator('.crm-calendar-day-popover');
        await day.waitFor();
        await page.waitForFunction(initial => {
          const button = [...document.querySelectorAll('button')].find(el => el.textContent === 'New deal');
          return button && getComputedStyle(button).backgroundColor !== initial;
        }, initialFill, { timeout: 1000 });
        assert.equal(await day.getByRole('link',{name:/^Open /}).count(), 7);
        assert.equal(await day.locator('table').getByRole('link',{name:/^Open /}).count(), 0);
        for (const width of [1440,390]) {
          await page.setViewportSize({width,height:850});
          assert.equal(await day.locator('td:last-child').first().evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
        }
      }
    }
    if (name === 'pairs') {
      await page.route('**/objects/company/duplicates', async route => {
        const json = await (await route.fetch()).json();
        const pair = json.candidates[0];
        json.candidates.push({...pair, winner:{...pair.winner, name:'Next company'}});
        await route.fulfill({json});
      });
      await page.goto(origin + '/directory/company?task=duplicates');
      await page.setViewportSize({width:390,height:844});
      await page.getByText(/91% match/).waitFor();
      assert.equal(await page.getByRole('radio').count(), 12);
      await button('Look again').waitFor();
      for (const text of [/91% match/, /Matched normalized domain/]) {
        const box = await page.getByText(text).boundingBox();
        assert.ok(box && box.y >= 0 && box.y + box.height <= 844, 'Match evidence visible before scrolling');
      }
      await button('Merge').click();
      const confirmation = page.getByRole('dialog');
      assert.match(await confirmation.innerText(), /91% match.*Matched normalized domain/s);
      await button('Cancel').click();
      await button('Not now').click();
      await page.getByText('Next company', {exact:true}).first().waitFor();
      await button('Not now').click();
      await page.getByRole('heading', {name:'Companies',exact:true}).waitFor();
    }
  } finally {
    await page.close();
  }
}

export async function checkPipelineQuestions(page, base) {
  const pipelines = [
    {slug:'sales', name:'Sales', is_default:true},
    {slug:'renewals', name:'Renewals', is_default:false},
  ];
  await page.route('**/api/crm/pipelines?include_archived=true', route => route.fulfill({json:{ok:true,pipelines}}));
  await page.route('**/api/crm/pipelines/renewals?*', route => {
    assert.equal(route.request().postDataJSON().dry_run, true);
    return route.fulfill({json:{ok:true,impact:{affected_deals:0,open_deals:0,active_pipelines_remaining:1}}});
  });
  await page.goto(base + '/pipeline/stages?pipeline=renewals');
  const click = text => page.getByText(text,{exact:true}).first().click();
  await click('More');
  await click('Archive or delete pipeline');
  const layouts = [];
  for (const permanent of [false,true]) {
    if (permanent) await page.getByLabel('Permanently delete').check();
    await click('Check impact');
    await click(permanent ? 'Review permanent deletion' : 'Review archive');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator('dt').allTextContents(),
      permanent ? ['Open deals','All deals','Default'] : ['Open deals','Default']);
    if (permanent) assert.match(await dialog.innerText(), /permanently deletes/);
    const facts = await dialog.getByText('Open deals', {exact:true}).boundingBox();
    const explanation = await dialog.getByText(permanent ? /permanently deletes/ : /Find it under Archived pipelines/).boundingBox();
    const confirm = await dialog.getByRole('button', {name:permanent ? 'Delete pipeline' : 'Archive pipeline'}).boundingBox();
    const bounds = await dialog.boundingBox();
    layouts.push({
      warningFirst: explanation.y < facts.y,
      actionsOnRight: confirm.x > bounds.x + bounds.width / 2,
    });
    await dialog.getByText('Cancel').click();
  }
  assert.deepEqual(layouts, [
    {warningFirst:false, actionsOnRight:false},
    {warningFirst:true, actionsOnRight:true},
  ]);
}

export async function checkDecisionContext(page, base) {
  const button = name => page.getByRole('button', {name});
  await page.route('**/api/crm/objects/deal/records/*', route => route.request().method() === 'PATCH'
    ? route.fulfill({status:403,json:{ok:false,error:{code:'APPROVAL_REQUIRED',message:'Approval needed.'}}})
    : route.fallback());
  await page.route('**/request-stage-approval', route => route.fulfill({
    status:202,json:{ok:true,status:'pending_approval',actionId:'move'},
  }));
  await page.goto(base + '/pipeline');
  await button(/Actions for Pacific Craft/).click();
  await button('Move to Proposal').click();
  await button('Request approval').click();
  await page.getByText('Approval requested in Action Ledger. Check the deal after the decision.').waitFor();
  await page.goto(base + '/reports?tab=charts');
  await page.getByText(/Sum of deal amount.*All time/).first().waitFor();
}
