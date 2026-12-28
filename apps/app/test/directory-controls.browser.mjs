import assert from 'node:assert/strict';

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
  await page.locator('tbody tr').first().getByRole('button',{name:'Alice'}).click();
  await page.getByRole('combobox',{name:'Edit owner_id'}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByText(/Editing the owner of/).count(),0);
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
  await page.getByRole('option', {name:'Marcus', exact:true}).first().click();
  let change;
  const originalSize = page.viewportSize();
  await page.route('**/api/crm/objects/company/records/*', route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    change = route.request().postDataJSON();
    return route.fulfill({status:403, json:{ok:false, error:{message:'Owner change refused'}}});
  });
  await panel.getByRole('button',{name:'Save', exact:true}).click();
  await panel.getByText('Owner change refused').waitFor();
  assert.deepEqual(Object.keys(change), ['owner_id']);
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
  assert.ok(await button('Enroll').isDisabled());
  await page.keyboard.press('Escape');
}

export async function refusedListRead(page, origin) {
  await page.goto(origin + '/directory/company');
  const create = page.getByRole('button', {name: /^New (company|…)/});
  await create.first().waitFor();
  await page.route('**/api/crm/nl-filter', route => route.fulfill({json:{ok:true,filter:null}}));
  await page.route('**/api/crm/objects/company/query', route => route.fulfill({status:403,json:{ok:false,error:{code:'FORBIDDEN'}}}));
  await page.getByRole('searchbox').last().fill('Roasters');
  await page.getByRole('button', {name:'Search records'}).click();
  await page.getByText(/Ask your administrator for access/).first().waitFor();
  assert.equal(await create.count(), 0);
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
