import assert from 'node:assert/strict';

export async function confirmDiscard(page, action) {
  const question = page.waitForEvent('dialog').then(async dialog => {
    if (dialog.type() !== 'confirm' || dialog.message() !== 'Discard your unsaved changes?') {
      await dialog.dismiss();
      assert.fail('Expected a confirmation before discarding the draft');
    }
    await dialog.accept();
  });
  await Promise.all([question, action()]);
}

export async function directoryControls(page, origin) {
  await page.goto(origin + '/directory/company');
  const button = name => page.getByRole('button',{name,exact:true}).first();
  await button('New company').click();
  await page.getByRole('combobox',{name:'Owner',exact:true}).waitFor();
  await button('Cancel').click();
  await button('Columns').click();
  const movable = page.locator('.crm-column-option[draggable=true]');
  const name = await movable.first().innerText();
  await movable.first().dragTo(movable.nth(1));
  assert.equal(await movable.nth(1).innerText(),name);
  await page.keyboard.press('Escape');
  await page.locator('tbody tr').first().getByRole('button',{name:'Alice Park'}).click();
  await page.getByRole('combobox',{name:'Edit owner_id'}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByText(/Editing the owner of/).count(),0);
  await directoryRefresh(page, origin);
}

export async function directoryRefresh(page, origin) {
  const health = await (await page.request.get(origin + '/api/health')).json();
  assert.equal(health.apiConfigured, false);
  const button = name => page.getByRole('button', {name, exact:true}).first();
  const rows = page.locator('tr[data-record-id]:visible');
  const refresh = async action => {
    const response = page.waitForResponse(r => r.request().headers().rsc === '1' &&
      new URL(r.url()).pathname === new URL(page.url()).pathname && !r.request().headers()['next-router-prefetch']);
    await action();
    await (await response).finished();
    await page.waitForLoadState('networkidle');
  };

  await page.goto(origin + '/directory/company');
  await rows.first().waitFor();
  const total = await rows.count();
  await button('Filter').click();
  await button('Add a rule').click();
  await page.getByLabel('Filter value', {exact:true}).fill('Roast');
  await button('Apply').click();
  await rows.nth(1).waitFor({state:'hidden'});
  await button('New company').click();
  await page.getByLabel('Company name', {exact:true}).fill('Sample Roasters');
  await refresh(() => button('Create company').click());
  assert.equal(await page.locator('.crm-subtle-banner').filter({hasText:'Sample Roasters'}).count(), 1);
  assert.equal(await rows.count(), 2);
  await button('Filter 1').click();
  await page.getByText('2 of ' + (total + 1) + ' loaded records match').waitFor();
  await page.locator('.crm-filter-builder').getByRole('button', {name:'Clear'}).click();
  await button('Apply').click();
  await rows.nth(total).waitFor();
  assert.equal(await rows.filter({hasText:'Sample Roasters'}).count(), 1);

  await page.goto(origin + '/directory/person');
  await rows.first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.keyboard.press('e');
  const firstName = page.locator('[aria-label="Quick edit record properties"] input').first();
  await firstName.fill('Unsaved first name');
  await refresh(() => page.evaluate(() => window.next.router.refresh()));
  assert.equal(await firstName.inputValue(), 'Unsaved first name');
}

export async function directoryReviews(page, origin) {
  const button = name => page.getByRole('button', {name, exact: typeof name === 'string'}).first();
  await page.goto(origin + '/directory/company');
  await page.route('**/api/crm/objects/company/records/*/context', route =>
    route.fulfill({status:503, json:{ok:false}}), {times:1});
  await button(/^Quick preview/).click();
  await page.getByText(/Edit needs the full company details/).waitFor();
  assert(await button('Edit').isDisabled());
  await button('Try again').click();
  await button('Edit').click();
  await page.getByRole('dialog').last().getByLabel('Website', {exact:true}).waitFor();
  await button('Cancel').click();
  await button(/^Quick preview/).click();
  await button('More company actions').click();
  await button('Edit owner').click();
  const panel = page.getByRole('dialog').last();
  const owner = panel.getByRole('combobox', {name:'Owner', exact:true});
  await owner.waitFor();
  assert.equal(await panel.getByLabel('Domain', {exact:true}).count(), 0);
  await owner.click();
  await page.getByRole('option', {name:'Marcus Lee', exact:true}).first().click();
  let change;
  const originalSize = page.viewportSize();
  await page.route('**/api/crm/objects/company/records/*', route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    change = route.request().postDataJSON();
    return route.fulfill({status:403, json:{ok:false, error:{message:'Owner change refused'}}});
  });
  await panel.getByRole('button',{name:'Save', exact:true}).click();
  await panel.getByText('Owner change refused').waitFor();
  assert.deepEqual(change, {owner_id: 'marcus'});
  page.once('dialog', dialog => dialog.accept());
  await button('Discard').click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  await button('More').click();
  await button('Filter and view').click();
  await button('Columns').waitFor();
  await page.getByRole('checkbox',{name:/Select all/}).first().waitFor();
  await page.setViewportSize(originalSize);
  await page.unroute('**/api/crm/objects/company/records/*');
  await page.goto(origin + '/directory/person');
  await page.locator('tbody tr').first().getByRole('checkbox').click();
  await button('Add to sequence').click();
  await page.getByRole('combobox', {name:'Choose sequence'}).waitFor();
  const automatic = page.getByRole('checkbox', {name:/Send this sequence automatically/});
  assert.equal(await automatic.isChecked(), false);
  assert.ok(await automatic.isDisabled());
  assert.ok(await button('Enroll').isDisabled());
  await page.keyboard.press('Escape');
}

export async function refusedListRead(page, origin) {
  await page.goto(origin + '/directory/company');
  const create = page.getByRole('button', {name: /^New (company|…)/});
  await create.first().waitFor();
  await page.route('**/api/crm/nl-filter', route => route.fulfill({json:{ok:true,filter:null}}));
  const rows = page.locator('tr[data-record-id]');
  await rows.first().waitFor();
  const count = await rows.count();
  await page.getByRole('checkbox', {name:'Select all company'}).click();
  let status = 403;
  const recovered = [];
  await page.route('**/api/crm/objects/company/query', route => {
    const {filter} = route.request().postDataJSON();
    const matches = filter ? recovered.filter(row => row.name.includes(filter.children[0].value)) : recovered;
    return route.fulfill({status, json: status === 200 ? {ok:true, rows:matches} : {ok:false}});
  });
  await page.getByRole('searchbox').last().fill('Roasters');
  await page.getByRole('button', {name:'Search records'}).click();
  await page.getByText(/Ask your administrator for access/).first().waitFor();
  assert.equal(await create.count(), 0);
  await rows.first().waitFor({state:'detached'});
  assert.equal(await rows.count(), 0);
  assert.equal(await page.getByText('Northstar Roasters', {exact:true}).count(), 0);
  assert.equal(await page.getByText(count + ' selected', {exact:true}).count(), 0);
  assert.equal(await page.getByRole('button', {name:'Export'}).count(), 0);
  status = 503;
  await page.getByRole('button', {name:'Try again'}).click();
  await page.getByText('Could not load these records.', {exact:false}).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await create.count(), 0);
  status = 200;
  await page.getByRole('button', {name:'Try again'}).click();
  await create.first().waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await page.getByText(count + ' selected', {exact:true}).count(), 0);
  recovered.push({id:'01944444-1000-7000-8000-000000000099', name:'Sample Roasters'});
  await page.getByRole('searchbox').last().fill('Sample');
  await page.getByRole('button', {name:'Search records'}).click();
  await rows.filter({hasText:'Sample Roasters'}).waitFor();
  assert.equal(await rows.count(), 1);
  await page.getByRole('button', {name:'Filter', exact:true}).click();
  await page.getByText('1 of 1 loaded records match', {exact:true}).waitFor();

  // A replacement rule can match records outside the applied result.
  const companies = Array.from({length:24}, (_, i) => ({
    id: String(i + 1), name: (i < 8 ? 'Amber' : i < 10 ? 'Blue' : 'Cedar') + ' ' + (i < 10 ? i : i % 6),
  }));
  recovered.splice(0, recovered.length, ...companies);
  const panel = page.locator('.crm-filter-builder');
  const apply = () => panel.getByRole('button', {name:'Apply'}).click();
  const open = () => page.getByRole('button', {name:/^Filter( 1)?$/}).click();
  const value = panel.getByLabel('Filter value', {exact:true});
  const waitForRows = n => page.waitForFunction(expected =>
    document.querySelectorAll('tr[data-record-id]').length === expected, n);
  await apply();
  await waitForRows(24);
  await open();
  await panel.getByText('Add a rule').click();
  await value.fill('Amber');
  await panel.getByText('8 of 24 loaded records match').waitFor();
  await apply();
  await waitForRows(8);
  await open();
  await value.fill('Blue');
  await panel.getByText('2 of 24 loaded records match').waitFor();
  assert.deepEqual(await panel.locator('datalist option').evaluateAll(nodes => nodes.map(n => n.value)),
    [...new Set(companies.map(c => c.name))]);
  await apply();
  await waitForRows(2);
  await open();
  await panel.getByText('Clear', {exact:true}).click();
  await panel.getByText('24 of 24 loaded records match').waitFor();
  await apply();
  await waitForRows(24);

  // A successful filtered retry cannot restore the previous sample.
  status = 401;
  await open();
  await panel.getByText('Add a rule').click();
  await value.fill('Blue');
  await apply();
  await page.getByText(/Ask your administrator for access/).first().waitFor();
  status = 200;
  await page.getByRole('button', {name:'Try again'}).click();
  await waitForRows(2);
  await open();
  await panel.getByText('Match count unavailable').waitFor();
  assert.equal(await panel.locator('datalist option').count(), 0);
  await panel.getByText('Clear', {exact:true}).click();
  await apply();
  await waitForRows(24);
  await open();
  await panel.getByText('24 of 24 loaded records match').waitFor();

  await page.goto(origin + '/directory/person');
  await page.getByRole('button', {name:'New person', exact:true}).waitFor();
  await page.unroute('**/api/crm/nl-filter');
  await page.unroute('**/api/crm/objects/company/query');
}

export async function reviewImportOptions(page, origin) {
  await page.goto(origin + '/directory/person?task=import');
  const button = name => page.getByRole('button',{name,exact:true});
  await page.getByRole('tab',{name:'Route leads'}).click();
  await button('Use a sample file').click();
  await button('Next').click();
  await button('Next').click();
  await page.getByText('Import as',{exact:true}).waitFor();
  const mode = page.getByRole('combobox',{name:'Import as'});
  assert.equal(await mode.count(), 1);
  await mode.click();
  await page.getByRole('option',{name:'People',exact:true}).click();
  await button('Next').waitFor();
  assert.equal(await page.getByRole('button',{name:/^Route \d+ leads/}).count(), 0);
  await button('Back').click();
  await button('Cancel').click();
  await button('Discard import').click();
}

// Run only from an isolated driver with a synthetic, in-memory directory adapter.
export async function directoryRefreshCases(page, origin, state, reset, check) {
  const rows = page.locator('tr[data-record-id]:visible');
  const editor = page.locator('[aria-label="Quick edit record properties"]');
  const first = editor.locator('input').first();
  const save = editor.locator('form button[type=submit]');
  const dialog = page.getByRole('dialog').filter({hasText: 'Archive'});
  const refresh = async () => {
    const response = page.waitForResponse(r => r.request().headers().rsc === '1' &&
      new URL(r.url()).pathname === new URL(page.url()).pathname && !r.request().headers()['next-router-prefetch']);
    await page.evaluate(() => window.next.router.refresh());
    await (await response).finished();
    await page.waitForLoadState('networkidle');
  };
  const open = async (slug = 'person', prepare) => {
    reset();
    prepare?.();
    await page.goto(origin + '/directory/' + slug);
    await rows.first().waitFor();
    await page.waitForLoadState('networkidle');
  };
  const draft = async () => {
    await open();
    await page.keyboard.press('e');
    await first.fill('Unsaved');
  };
  const archive = async () => {
    await page.getByRole('button', {name:'Archive', exact:true}).first().click();
    await dialog.waitFor();
  };
  const select = async () => {
    await open('company');
    for (const i of [0, 1]) await rows.nth(i).getByRole('checkbox').first().click();
  };
  const deletes = () => state.log.filter(line => line.startsWith('DELETE '));
  const rowIds = () => rows.evaluateAll(nodes => nodes.map(row => row.dataset.recordId).sort());
  await check('archive visible IDs', async () => {
    await select();
    state.company.shift();
    await refresh();
    await rows.filter({hasText:'Amber Mill'}).waitFor({state:'detached'});
    await rows.filter({hasText:'Amber Cafe'}).waitFor();
    assert.deepEqual(await rowIds(), state.company.map(row => row.id).sort());
    await archive();
    assert.match(await dialog.innerText(), /Archive Amber Cafe\?/);
    await dialog.getByRole('button', {name:'Archive', exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    assert.deepEqual(deletes(), ['DELETE /v1/objects/company/records/' + state.company[0].id]);
  });
  for (const change of ['removed', 'renamed']) await check('archive ' + change, async () => {
    await select();
    await archive();
    assert.match(await dialog.innerText(), /Archive 2 companies\?[\s\S]*Amber Mill, Amber Cafe/);
    if (change === 'removed') state.company.shift();
    else state.company[0].name = 'New name';
    await refresh();
    await dialog.waitFor({state:'detached'});
    await rows.filter({hasText: change === 'removed' ? 'Amber Cafe' : 'New name'}).waitFor();
    assert.deepEqual(await rowIds(), state.company.map(row => row.id).sort());
    assert.equal(await rows.filter({hasText:'Amber Mill'}).count(), 0);
    assert.equal(await dialog.count(), 0);
    assert.deepEqual(deletes(), []);
  });
  await check('rights unavailable and recovered', async () => {
    await draft();
    state.rbac = 503;
    await refresh();
    await page.getByRole('dialog').last().getByText(/Could not check permissions/).waitFor({state:'attached'});
    assert.equal(await first.count(), 1);
    assert.equal(await first.inputValue(), 'Unsaved');
    assert.ok(await save.isDisabled());
    assert.equal(await page.getByRole('button', {name:'New person'}).count(), 0);
    await first.evaluate(input => input.form.requestSubmit());
    state.rbac = 200;
    await refresh();
    assert.equal(await first.inputValue(), 'Unsaved');
    await editor.locator('button[type=submit]:enabled').waitFor();
    assert.ok(await save.isEnabled());
    assert.deepEqual(state.patches, []);
  });
  for (const change of ['scope', 'rights denied', 'list denied']) await check(change, async () => {
    await draft();
    state.rbac = 503;
    await refresh();
    state.rbac = change === 'rights denied' ? 403 : 200;
    if (change === 'list denied') state.query = 401;
    if (change === 'scope') {
      state.policy.rules.person = {row_scope:'owned', object_access:{read:true,create:true,update:true,delete:false}};
      state.person.shift();
    }
    await refresh();
    await first.waitFor({state:'detached'});
    if (change === 'scope') await rows.filter({hasText:'Ada'}).waitFor();
    else await page.getByText('You do not have access to this page').first().waitFor();
    assert.equal(await first.count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Maya|Unsaved/);
    assert.equal(await rows.count(), change === 'scope' ? 2 : 0);
  });
  await check('search during refresh', async () => {
    await open('company');
    let release;
    const hold = new Promise(resolve => {release = resolve});
    const route = '**/api/crm/nl-filter';
    await page.route(route, async request => {
      await hold;
      await request.fulfill({json:{ok:true, filter:{op:'and', children:[
        {field:'name',op:'contains',value:'Blue'},
      ]}}});
    });
    const search = page.getByRole('searchbox').last();
    await search.fill('Blue');
    const started = page.waitForRequest(route);
    await search.press('Enter');
    await started;
    const refreshed = page.waitForResponse(r => r.request().headers().rsc === '1' &&
      new URL(r.url()).pathname === '/directory/company');
    await page.evaluate(() => window.next.router.refresh());
    await (await refreshed).finished();
    await page.waitForTimeout(250);
    const filtered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/crm/objects/company/query' &&
      r.request().postDataJSON()?.filter?.children?.[0]?.value === 'Blue');
    release();
    const response = await filtered;
    await response.finished();
    assert.equal(response.status(), 200);
    const blueIds = state.company.filter(row => row.name.startsWith('Blue ')).map(row => row.id).sort();
    assert.deepEqual((await response.json()).rows.map(row => row.id).sort(), blueIds);
    await rows.filter({hasText:'Blue Finch'}).waitFor();
    await rows.filter({hasText:'Blue Door'}).waitFor();
    assert.deepEqual(await rowIds(), blueIds);
    await page.unroute(route);
    assert.equal(await search.inputValue(), 'Blue');
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.filter({hasText:'Blue'}).count(), 2);
  });
  await check('name only', async () => {
    await draft();
    state.person[0].consent_state = 'withdrawn';
    state.person[0].title = 'Changed elsewhere';
    await refresh();
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches, [{first_name:'Unsaved'}]);
    assert.equal(state.person[0].consent_state, 'withdrawn');
    assert.equal(state.person[0].title, 'Changed elsewhere');
  });
  await check('explicit consent edit', async () => {
    await open();
    await page.keyboard.press('e');
    await editor.getByRole('combobox', {name:'Consent'}).click();
    await page.getByRole('option', {name:'Opted out'}).click();
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches, [{consent_state:'withdrawn'}]);
  });
  const panel = page.getByRole('dialog').last();
  const retry = panel.getByRole('button', {name:'Check permissions'});
  const pauseWrites = async () => {
    state.rbac = 503;
    await refresh();
    await retry.waitFor();
    await retry.click({trial:true});
  };
  await check('quick edit recovery and discard', async () => {
    await draft();
    await pauseWrites();
    state.rbac = 200;
    await retry.click();
    await retry.waitFor({state:'detached'});
    await editor.locator('button[type=submit]:enabled').waitFor();
    assert.equal(await first.inputValue(), 'Unsaved');
    await pauseWrites();
    await confirmDiscard(page, () => editor.getByRole('button',{name:'Discard'}).click());
    await editor.waitFor({state:'hidden'});
    assert.deepEqual(state.patches, []);
  });
  await check('quick edit Escape', async () => {
    await draft();
    await pauseWrites();
    await confirmDiscard(page, () => first.press('Escape'));
    await editor.waitFor({state:'hidden'});
    assert.deepEqual(state.patches, []);
  });
  await check('new company recovery and cancel', async () => {
    await open('company');
    await page.getByRole('button',{name:/^New company/}).first().click();
    const name = page.getByLabel('Company name',{exact:true});
    await name.fill('Synthetic draft');
    await pauseWrites();
    assert.ok(await panel.getByRole('button',{name:'Create company'}).isDisabled());
    await name.evaluate(input => input.form.requestSubmit());
    state.rbac = 200;
    await retry.click();
    await retry.waitFor({state:'detached'});
    assert.equal(await name.inputValue(),'Synthetic draft');
    await pauseWrites();
    await confirmDiscard(page, () => panel.getByRole('button',{name:'Cancel',exact:true}).click());
    await name.waitFor({state:'hidden'});
    assert.equal(state.log.filter(line => line === 'POST /v1/objects/company/records').length,0);
  });
  await check('Tab reaches recovery and search stays usable', async () => {
    await open('person');
    state.rbac = 429;
    await refresh();
    const button = page.getByRole('button',{name:'Check permissions'});
    await button.waitFor();
    for (let i=0; i<70 && !(await button.evaluate(b => b === document.activeElement)); i++) {
      await page.keyboard.press('Tab');
    }
    assert.ok(await button.evaluate(b => b === document.activeElement));
    const search = page.getByRole('searchbox').last();
    await search.fill('Maya');
    assert.equal(await search.inputValue(),'Maya');
    await rows.first().locator('a.crm-table-name').first().click({trial:true});
    await page.locator('#import-records').click();
    await page.locator('section.crm-runs').waitFor();
    await button.waitFor();
  });
  await check('deferred archive stops during outage', async () => {
    await select();
    await archive();
    const route = '**/api/crm/objects/company/records/*';
    let release;
    const held = new Promise(resolve => {release = resolve});
    const requests = [];
    await page.route(route, async r => {
      if (r.request().method() !== 'DELETE') return r.fallback();
      requests.push(r.request().url());
      await held;
      await r.fulfill({json:{ok:true}});
    });
    try {
      const started = page.waitForRequest(r => r.method() === 'DELETE');
      await dialog.getByRole('button',{name:'Archive 2 companies',exact:true}).click();
      await started;
      state.rbac = 503;
      await refresh();
      await page.getByRole('button',{name:'Check permissions'}).waitFor();
      release();
      await page.getByText('Archived 1 record (1 failed).',{exact:true}).waitFor();
      assert.equal(requests.length,1);
    } finally {
      release();
      await page.unroute(route);
    }
  });
  const consent = editor.getByRole('combobox',{name:'Consent'});
  const choose = async name => {
    await consent.click();
    await page.getByRole('option',{name,exact:true}).click();
  };
  const changeConsent = async value => {
    state.person[0].consent_state = value;
    state.person[0].title = 'External ' + value;
    await refresh();
    await page.waitForFunction(title => document.querySelector('input[id$="-p-title"]')?.value === title, state.person[0].title);
  };
  for (const [before,after] of [['unknown','granted'],['granted','unknown']]) {
    await check('pending opt-out ' + before + ' to ' + after, async () => {
      await open('person', () => {state.person[0].consent_state = before});
      await page.keyboard.press('e');
      await choose('Opted out');
      await changeConsent(after);
      assert.match(await consent.innerText(),/Opted out/);
      await save.click();
      await save.waitFor({state:'hidden'});
      assert.deepEqual(state.patches,[{consent_state:'withdrawn'}]);
    });
  }
  await check('withdrawal blocks pending grant until new choice', async () => {
    await open('person', () => {state.person[0].consent_state = 'unknown'});
    await page.keyboard.press('e');
    await first.fill('Edited');
    await choose('Granted');
    await changeConsent('withdrawn');
    await editor.getByText(/Consent changed elsewhere to Opted out/).waitFor();
    assert.ok(await save.isDisabled());
    await first.evaluate(input => input.form.requestSubmit());
    await choose('Opted out');
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches,[{first_name:'Edited'}]);
    assert.equal(state.person[0].consent_state,'withdrawn');
  });
  const outsideFilter = page.getByText('This record no longer matches the current filters.', {exact:true});
  const stayWithDraft = async () => {
    await outsideFilter.waitFor();
    assert.equal(await rows.count(), 0);
    // The full-screen phone editor hides the directory navigation.
    if (await page.getByRole('link',{name:'Companies',exact:true}).first().isVisible()) {
      await page.getByRole('link',{name:'Companies',exact:true}).first().click();
      await page.getByText('Leave without saving?',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Stay',exact:true}).click();
    } else {
      const blocked = await page.evaluate(() =>
        !window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
      assert.ok(blocked, 'Unsaved changes must block unloading the page');
    }
    await save.waitFor();
    assert.deepEqual(state.patches, []);
  };
  const editNotAsked = async () => {
    await open('person?category=unknown', () => {state.person[0].consent_state = 'unknown'});
    await page.keyboard.press('e');
    await choose('Opted out');
    await changeConsent('granted');
    await outsideFilter.waitFor();
    assert.match(await consent.innerText(), /Opted out/);
  };
  const removed = page.getByText('This record is no longer available. Your unsaved changes were removed.', {exact:false});
  const button = name => page.getByRole('button',{name,exact:true}).first();
  const search = page.locator('.crm-list-search input');
  const prompt = page.getByRole('dialog').filter({hasText:'Discard your unsaved changes?'});
  const parseRoute = '**/api/crm/nl-filter';
  const matchName = value => ({ok:true, filter:{op:'and',children:[
    {field:'first_name',op:'contains',value},
  ]}});
  const optOut = async () => {
    await page.keyboard.press('e');
    await choose('Opted out');
  };
  if (page.viewportSize().width >= 1200) {
    for (const action of ['search','filter','saved view','all records','clear filters','clear search','apply suggestions']) {
      await check('query confirmation ' + action, async () => {
        const filtered = action.startsWith('clear');
        await open(filtered ? 'person?category=unknown' : 'person', () => {
          state.person[0].consent_state = 'unknown';
        });
        const queries = [];
        const record = request => {
          if (/\/(nl-filter|person\/query)$/.test(request.url())) queries.push(request.url());
        };
        await page.route(parseRoute, route => route.fulfill({json:matchName(route.request().postDataJSON().query)}));
        try {
          if (['clear search','apply suggestions','all records'].includes(action)) {
            await search.fill('Maya');
            await search.press('Enter');
            await button('Apply filters').waitFor();
            assert.equal(await rows.count(),1);
            await search.blur();
          }
          await optOut();
          if (filtered) await changeConsent('granted');
          if (action === 'search') {
            await changeConsent('withdrawn');
            await search.fill('Ada');
          }
          const trigger = async () => {
            if (action === 'filter') {
              const apply = page.locator('.crm-filter-builder').getByRole('button',{name:'Apply',exact:true});
              if (!await apply.isVisible()) {
                await button('Filter').click();
                await button('Add a rule').click();
                await page.getByLabel('Filter value',{exact:true}).fill('Ada');
              }
              return apply.click();
            }
            if (action === 'saved view' || action === 'all records') {
              const choice = button(action === 'saved view' ? 'Warm Champions' : 'All people');
              if (!await choice.isVisible()) await button('Views').click();
              return choice.click();
            }
            if (action === 'search') return search.press('Enter');
            return button(action === 'clear search' ? 'Clear search' : filtered ? 'Clear filters' : 'Apply filters').click();
          };
          const before = await rows.count();
          const text = await search.inputValue();
          page.on('request',record);
          await trigger();
          await prompt.getByRole('button',{name:'Stay'}).click();
          await prompt.waitFor({state:'hidden'});
          assert.deepEqual(queries,[]);
          assert.equal(await rows.count(),before);
          assert.equal(await search.inputValue(),text);
          assert.match(await consent.innerText(),/Opted out/);
          assert.deepEqual(state.patches,[]);
          if (action === 'search') {
            page.off('request',record);
            await changeConsent('granted');
            assert.match(await consent.innerText(),/Opted out/);
            page.on('request',record);
          }
          await trigger();
          await prompt.waitFor();
          assert.deepEqual(queries,[]);
          const result = page.waitForResponse('**/api/crm/objects/person/query');
          await prompt.getByRole('button',{name:'Discard',exact:true}).click();
          await (await result).finished();
          await page.waitForLoadState('networkidle');
          assert.equal(queries.length, action === 'search' ? 2 : 1);
          assert.equal(await editor.count(),0);
          assert.deepEqual(state.patches,[]);
          if (action === 'search' || action === 'filter') {
            assert.equal(await rows.count(),1);
            assert.match(await rows.first().innerText(),/Ada/);
          }
          if (action === 'saved view') assert.equal(await search.inputValue(),'warm intros');
          if (action === 'clear filters' || action === 'all records') assert.equal(await rows.count(),3);
          if (action === 'clear search') assert.equal(await search.inputValue(),'');
          assert.equal(await removed.count(),0);
        } finally {
          page.off('request',record);
          await page.unroute(parseRoute);
        }
      });
    }
    await check('query delay protects later draft', async () => {
      await open();
      let release;
      const hold = new Promise(resolve => {release = resolve});
      await page.route(parseRoute, async route => {
        await hold;
        await route.fulfill({json:matchName('Ada')});
      });
      try {
        await search.fill('Ada');
        const start = page.waitForRequest(parseRoute);
        await search.press('Enter');
        await start;
        await search.blur();
        await page.keyboard.press('e');
        assert.equal(await editor.count(),0);
        await button('Views').click();
        const reply = page.waitForResponse('**/api/crm/objects/person/query');
        await button('All people').click();
        await (await reply).finished();
        await button('Search records').waitFor();
        await page.waitForFunction(() => !document.querySelector('.crm-list-search button').disabled);
        await optOut();
        const late = page.waitForResponse(parseRoute);
        release();
        await (await late).finished();
        await page.waitForLoadState('networkidle');
        assert.equal(await rows.count(),3);
        assert.match(await consent.innerText(),/Opted out/);
        assert.deepEqual(state.patches,[]);
      } finally {
        release();
        await page.unroute(parseRoute);
      }
    });
  } else {
    await check('mobile Back stays with filtered opt-out', async () => {
      await open('company');
      await editNotAsked();
      const cancel = async action => {
        const question = page.waitForEvent('dialog');
        const started = action();
        const dialog = await question;
        const message = dialog.message();
        await dialog.dismiss();
        await started;
        assert.match(await consent.innerText(),/Opted out/);
        return message;
      };
      await cancel(() => page.evaluate(() => history.back()));
      assert.equal(await cancel(() => page.getByRole('dialog').last().getByRole('button',{name:/^(Back|Close)$/}).first().click()),
        'Discard your unsaved changes?');
      await save.click();
      await save.waitFor({state:'hidden'});
      assert.deepEqual(state.patches,[{consent_state:'withdrawn'}]);
    });
  }
  await check('restore filtered draft on refresh', async () => {
    await editNotAsked();
    await changeConsent('unknown');
    await rows.first().waitFor();
    assert.equal(await outsideFilter.count(),0);
    assert.match(await consent.innerText(),/Opted out/);
    assert.deepEqual(state.patches,[]);
  });
  const personRoute = '**/api/crm/objects/person/records/*';
  for (const status of [401,403,404,410,422]) {
    await check('failed opt-out keeps draft and reason ' + status, async () => {
      await open();
      await optOut();
      const message = 'Consent change refused (' + status + ')';
      await page.route(personRoute, route => route.request().method() === 'PATCH'
        ? route.fulfill({status,json:{ok:false,error:{message}}}) : route.fallback());
      try {
        await save.click();
        await editor.getByText(message,{exact:true}).waitFor();
        assert.match(await consent.innerText(),/Opted out/);
        assert.ok(await save.isEnabled());
        assert.equal(await removed.count(),0);
        assert.equal(await rows.filter({hasText:'Maya Example'}).count(),1);
      } finally {
        await page.unroute(personRoute);
      }
    });
  }
  await check('saving opt-out blocks discard and navigation until success', async () => {
    const viewport = page.viewportSize();
    await page.setViewportSize({width:1440,height:900});
    await open('company');
    await page.getByRole('link',{name:'People',exact:true}).first().click();
    await rows.filter({hasText:'Maya Example'}).first().waitFor();
    await page.waitForLoadState('networkidle');
    await page.setViewportSize(viewport);
    const url = page.url();
    await optOut();
    let release;
    const hold = new Promise(resolve => {release = resolve});
    const questions = [];
    const record = async dialog => {
      questions.push(dialog.message());
      await dialog.dismiss();
    };
    await page.route(personRoute, async route => {
      if (route.request().method() === 'PATCH') await hold;
      await route.fallback();
    });
    try {
      const started = page.waitForRequest(request => request.method() === 'PATCH');
      await save.click();
      const sent = await started;
      assert.ok(sent.url().endsWith('/' + state.person[0].id));
      page.on('dialog',record);
      await page.keyboard.press('Escape');
      await page.keyboard.press('j');
      assert.ok(await editor.getByRole('button',{name:'Discard'}).isDisabled());
      const stillSaving = async () => {
        // The frame can paint the leave dialog after the click has returned.
        await page.waitForTimeout(750);
        assert.equal(page.url(),url);
        assert.equal(await page.getByText('Leave without saving?',{exact:true}).count(),0);
        assert.deepEqual(questions,[]);
        assert.match(await consent.innerText(),/Opted out/);
      };
      if (viewport.width >= 1200) {
        for (const name of ['Companies','Deals']) {
          await page.getByRole('link',{name,exact:true}).first().click();
          await stillSaving();
        }
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press('g');
        await page.keyboard.press('c');
        await stillSaving();
      } else {
        await page.getByRole('dialog').last().getByRole('button',{name:/^(Back|Close)$/}).first().click();
        await stillSaving();
      }
      await page.evaluate(() => history.back());
      await stillSaving();
      release();
      await editor.waitFor({state:'detached'});
      await page.getByText('Updated Maya Example.',{exact:true}).waitFor({state:'attached'});
      assert.equal(await page.locator('[aria-label="Key record properties"] dt:has-text("Consent") + dd').innerText(),'Withdrawn');
      assert.deepEqual(state.patches,[{consent_state:'withdrawn'}]);
    } finally {
      page.off('dialog',record);
      release();
      await page.unroute(personRoute);
    }
  });
  await check('missing during delayed save protects next draft', async () => {
    await open();
    await optOut();
    const route = '**/api/crm/objects/person/records/*';
    let release;
    const hold = new Promise(resolve => {release = resolve});
    const original = state.person[0];
    await page.route(route, async request => {
      if (request.request().method() !== 'PATCH') return request.fallback();
      await hold;
      await request.fulfill({json:{ok:true,record:{...original,consent_state:'withdrawn'}}});
    });
    try {
      const started = page.waitForRequest(request => request.method() === 'PATCH');
      await save.click();
      const sent = await started;
      assert.ok(sent.url().endsWith('/' + original.id));
      assert.deepEqual(sent.postDataJSON(),{consent_state:'withdrawn'});
      state.person = state.person.slice(1);
      await refresh();
      await page.getByText('We couldn’t confirm whether your last save succeeded.',{exact:false}).first().waitFor();
      assert.equal(await removed.count(),0);
      await page.keyboard.press('e');
      await first.fill('New draft');
      const late = page.waitForResponse(response => response.request() === sent);
      release();
      await (await late).finished();
      await page.waitForLoadState('networkidle');
      assert.equal(await first.inputValue(),'New draft');
      assert.doesNotMatch(await page.locator('body').innerText(),/Maya/);
    } finally {
      release();
      await page.unroute(route);
    }
  });
  await check('Not asked keeps opt-out and leave warning', async () => {
    await editNotAsked();
    await stayWithDraft();
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches,[{consent_state:'withdrawn'}]);
    assert.equal(state.person[0].consent_state,'withdrawn');
  });
  await check('Not asked consent conflict keeps Owner height', async () => {
    await open('person?category=unknown', () => {state.person[0].consent_state = 'unknown'});
    await page.keyboard.press('e');
    const owner = editor.getByLabel('Owner', { exact: true });
    assert.ok(await owner.isEditable());
    const height = await owner.evaluate(el => el.offsetHeight);
    await choose('Granted');
    await changeConsent('withdrawn');
    await editor.getByText(/Consent changed elsewhere to Opted out/).waitFor();
    assert.equal(await owner.evaluate(el => el.offsetHeight), height);
    assert.ok(await save.isDisabled());
    assert.deepEqual(state.patches,[]);
  });
  for (const change of ['missing row','scope change','list denial']) {
    await check('Not asked clears draft after ' + change, async () => {
      await editNotAsked();
      const original = state.person;
      if (change === 'list denial') state.query = 403;
      if (change === 'scope change') state.policy.rules.person = {row_scope:'owned', object_access:{read:true,create:true,update:true,delete:false}};
      state.person = original.slice(1);
      await refresh();
      await editor.waitFor({state:'detached'});
      assert.doesNotMatch(await page.locator('body').innerText(), /Maya/);
      await removed.first().waitFor();
      state.query = 200;
      original[0].consent_state = 'unknown';
      state.person = original;
      await refresh();
      await rows.first().waitFor();
      assert.equal(await editor.count(),0);
      assert.deepEqual(state.patches,[]);
    });
  }
  await check('Open keeps title and leave warning', async () => {
    await open('deal', () => {
      state.deal = [{...state.company[0],title:'Example order',status:'open',stage_slug:'discovery',amount_cents:10000}];
    });
    await page.keyboard.press('e');
    await first.fill('Edited order');
    Object.assign(state.deal[0],{status:'lost',amount_cents:25000,stage_slug:'proposal'});
    await refresh();
    await stayWithDraft();
    assert.equal(await first.inputValue(),'Edited order');
    assert.equal(Number(await editor.locator('input[id$="-d-amount"]').inputValue()),250);
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches,[{title:'Edited order'}]);
    assert.equal(state.deal[0].status,'lost');
    assert.equal(state.deal[0].amount_cents,25000);
  });
  await check('deal title only after external changes', async () => {
    // An empty category keeps the deal visible when it moves out of Open.
    await open('deal?category=', () => {
      state.deal = [{...state.company[0],title:'Example order',status:'open',stage_slug:'discovery',amount_cents:10000}];
    });
    await page.keyboard.press('e');
    await first.fill('Edited order');
    Object.assign(state.deal[0],{status:'lost',amount_cents:25000,stage_slug:'proposal'});
    await refresh();
    await page.waitForFunction(() => Number(document.querySelector('input[id$="-d-amount"]')?.value) === 250);
    await save.click();
    await save.waitFor({state:'hidden'});
    assert.deepEqual(state.patches,[{title:'Edited order'}]);
    assert.equal(state.deal[0].status,'lost');
    assert.equal(state.deal[0].amount_cents,25000);
  });
}
