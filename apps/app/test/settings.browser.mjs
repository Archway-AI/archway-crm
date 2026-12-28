import assert from 'node:assert/strict';

export async function checkBuyerLinks(page, base, room = false, concurrent = false) {
  const link = {
    target_record_id: '01944444-5000-7000-8000-000000000001',
    created_at: '2026-12-18T14:00:35Z', last_accessed_at: '2026-12-19T14:00:35Z',
    kind: 'quote_room', company_name: 'Juniper Table', quote_title: 'Spring order', version_num: 2,
    expires_at: '2099-01-18T15:00:00Z', access_count: 4,
  };
  let revoked = false;
  await page.route('**/api/crm/portals/tokens**', route => {
    if (route.request().method() === 'DELETE') {
      assert.equal(new URL(route.request().url()).pathname, '/api/crm/portals/tokens/current');
      revoked = true;
      if (concurrent) return route.fulfill({status: 404, json: {
        ok: false, error: {message: "Active portal token 'current' not found"},
      }});
      return route.fulfill({json: {ok: true, revoked}});
    }
    return route.fulfill({json: {ok: true, portals: [
      {...link, id: 'current', revoked_at: revoked ? '2026-01-01' : null},
      ...(room ? [{...link, id: 'other', target_record_id: 'other', company_name: 'Other quote'}] : []),
      {...link, id: 'old', company_name: 'Lark', revoked_at: '2025-01-01'},
    ]}});
  });
  await page.goto(base + (room ? '/records/deal/01944444-3000-7000-8000-000000000001' : '/catalog?tab=forms'));
  if (!room) await page.getByText('More', {exact:true}).first().click();
  await page.getByText(room ? 'Buyer room' : 'Setup', {exact: true}).first().click();
  const links = page.getByRole('region', {name: 'Buyer links'});
  if (room) await links.getByText('More', {exact:true}).click();
  await links.getByText('Live', {exact: true}).waitFor();
  assert.match(await links.innerText(), /Juniper Table.*Spring order/s);
  assert.match(await links.innerText(), /2099/);
  assert.doesNotMatch(await links.innerText(), /Other quote/);
  const revoke = links.getByRole('button', {name: 'Revoke', exact: true});
  assert.equal(await revoke.count(), 1);
  await revoke.click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /Juniper Table/);
  await dialog.getByText('Cancel').click();
  assert.equal(revoked, false);
  await revoke.click();
  await dialog.getByText('Revoke link').click();
  if (concurrent) {
    await links.getByText('This link was already revoked or has expired.').waitFor();
    assert.doesNotMatch(await links.innerText(), /Active portal token/);
  }
  await links.getByText('Revoked', {exact: true}).nth(1).waitFor();
  assert.equal(revoked, true);
  assert.equal(await revoke.count(), 0);
  assert.doesNotMatch(await links.innerText(), /\d{2}:\d{2}:\d{2}/);
  assert.match(await links.innerText(), /Last opened 19 Dec(?: 2026)?, \d{2}:\d{2}/);
}

export async function checkQuoteShareRefusal(page, base) {
  const tokens = '**/api/crm/portals/tokens';
  const reason = 'Your role cannot share this quote.';
  await page.goto(base + '/records/deal/01944444-3000-7000-8000-000000000001');
  await page.getByRole('tab', {name: /Quotes/}).first().click();
  await page.route(tokens, route => route.fulfill({status: 403, json: {ok: false, error: {message: reason}}}));
  try {
    await page.getByRole('button', {name: 'Share', exact: true}).first().click();
    const create = page.getByRole('button', {name: 'Create buyer link'});
    await create.click();
    await page.getByText(reason, {exact: true}).first().waitFor();
    assert.ok(await create.isVisible());
    assert.ok(await create.evaluate((button, message) =>
      button.closest('.aui-side-panel')?.innerText.includes(message), reason));
  } finally {
    await page.unroute(tokens);
  }
}

export async function checkSlack(page, base) {
  await page.route('**/api/crm/integrations/slack', route => route.fulfill({json: {
    ok: true, connection: {workspace_name: 'Studio', default_channel_id: 'C123456'},
    deliveries: [{id: 'one', channel_id: 'C123456', event_kind: 'test', status: 'sent'}],
  }}));
  await page.goto(base + '/governance?section=mailboxes');
  await page.getByText('Slack', {exact: true}).first().click();
  const summary = page.locator('[aria-label="Recent Slack deliveries"] summary').filter({hasText: 'For developers'}).first();
  await summary.waitFor();
  const lines = await summary.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  });
  assert.ok(lines <= 2, 'Developer label split inside a word');
  const input = page.locator('#slack-alerts-channel');
  await input.pressSequentially('C12345678');
  assert.equal(await input.evaluate(el => document.activeElement === el && el.value.endsWith('C12345678')), true);
  assert.equal(await page.locator('#slack-default-channel').count(), 0);
}

export async function checkRoles(page, base) {
  await page.route('**/api/crm/rbac/policies', route => route.fulfill({json: {
    ok: true, policies: [{
      slug: 'sales', name: 'Sales', base_role: 'rep', assigned_actor_ids_json: ['one', 'two'],
      rules_json: {deal: {row_scope: 'owned', hidden_fields: ['margin']}},
    }],
  }}));
  await page.route('**/api/crm/scim/v2/Users', route => route.fulfill({json: {
    Resources: [{id: 'one', displayName: 'Iris Holm'}, {id: 'two', displayName: 'Morgan Lee'}],
  }}));
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 900});
    await page.goto(base + '/catalog?tab=rbac');
    await page.getByText('Sign-in', {exact:true}).first().click();
    const setup = page.getByRole('button', {name: 'Set up', exact: true});
    await setup.waitFor();
    assert.equal(await page.locator('#ea-sso-name, #ea-scim-label').count(), 0);
    await setup.click();
    await page.locator('#ea-sso-name').waitFor();
    await page.getByRole('button', {name: 'Make a key'}).click();
    await page.locator('#ea-scim-label').waitFor();
    for (const field of ['slug', 'issuer', 'url', 'fingerprint']) {
      assert.ok(await page.locator('#ea-sso-' + field).isVisible(), field);
    }
    if (width === 390) {
      await page.route('**/api/crm/governance/policies', route => route.fulfill({json:{ok:true,policies:[]}}));
      await page.getByText('Who can change what', {exact:true}).first().click();
      let bottom = 0;
      for (const channel of ['in_app', 'agents', 'api']) {
        const field = page.locator('#gov-policy-data_model-' + channel);
        await field.waitFor();
        const box = await field.boundingBox();
        assert.ok(box && box.y >= bottom, 'Channel choices must not overlap');
        bottom = box.y + box.height;
      }
    }
    await page.getByText('Roles', {exact:true}).last().click();
    const roles = page.getByRole('table', {name: 'Roles'});
    await roles.getByText('Deals', {exact: true}).waitFor();
    assert.deepEqual(await roles.locator('th').allTextContents(), ['Role', 'Starts from', 'Records', 'Sees', 'Cannot see', 'Actions']);
    const people = roles.getByText('Iris Holm, Morgan Lee', {exact: true});
    await people.waitFor();
    assert.ok(await people.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
    assert.equal(await roles.getByRole('button', {name:'Actions for Sales'}).count(), 0);
    await people.click();
    await page.getByText('More', {exact:true}).last().click();
    await page.getByRole('button', {name: 'Delete role', exact: true}).click();
    const dialog = page.getByRole('dialog');
    assert.match(await dialog.innerText(), /Currently hidden.*Margin/is);
    await dialog.getByText('Cancel').click();
    await roles.getByRole('button', {name: 'Edit', exact: true}).click();
    await page.getByText('Edit Sales', {exact: true}).first().waitFor();
  }
  const endpoint = '**/api/crm/rbac/policies';
  const methods = [];
  await page.route(endpoint, route => {
    methods.push(route.request().method());
    return route.fulfill({json:{ok:true,policies:[{
      slug:'sales', name:'Sales', base_role:'rep', assigned_actor_ids_json:['one'],
      rules_json:{deal:{row_scope:'owned',hidden_fields:['margin','cost']}},
    }]}});
  });
  const button = name => page.getByRole('button', {name, exact:true});
  await page.locator('#rbac-policy-name').fill('West');
  await button('Review changes').click();
  await button('Save role').click();
  await button('Reload role').waitFor();
  assert.ok(await button('Review changes').isDisabled());
  assert.equal(await page.locator('#rbac-policy-name').inputValue(), 'West');
  page.once('dialog', dialog => dialog.accept());
  await button('Cancel').click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await button('Reload role').click();
  await page.getByText('Edit Sales', {exact:true}).first().waitFor();
  assert.equal(await page.locator('#rbac-policy-name').inputValue(), 'Sales');
  await button('Person').click();
  assert.equal(await page.getByLabel('Account numbers, comma separated').inputValue(), 'one');
  await page.keyboard.press('Escape');
  await button('Cannot see').click();
  assert.equal(await page.getByLabel('Hidden field keys').inputValue(), 'margin, cost');
  await page.keyboard.press('Escape');
  assert.ok(await button('Review changes').isEnabled());
  assert.ok(methods.length >= 2 && methods.every(method => method === 'GET'));

}

export async function checkFormRevoke(page, base) {
  let revoked = false;
  await page.route('**/api/crm/portals/tokens**', route => {
    if (route.request().method() === 'DELETE') {
      revoked = true;
      return route.fulfill({status: 404, json: {error: {message: "Active portal token 'form' not found"}}});
    }
    return route.fulfill({json: {ok: true, portals: [{
      id: 'form', kind: 'lead_form', slug: 'signup', config_json: {title: 'Signup', allowed_origins: ['https://example.test'], create_deal: false},
      revoked_at: revoked ? '2026-01-01' : null, created_at: '2026-01-01', access_count: 0,
    }]}});
  });
  await page.goto(base + '/catalog?tab=forms');
  await page.getByText('On example.test', {exact:true}).waitFor();
  await page.getByText('No deal', {exact:true}).waitFor();
  assert.equal(await page.getByRole('tab', {name:'Setup'}).count(), 0);
  await page.getByRole('button', {name: 'Revoke', exact: true}).click();
  await page.getByRole('button', {name: 'Revoke link'}).click();
  await page.getByText('This link was already revoked or has expired.').waitFor();
  await page.getByText('Revoked', {exact: true}).first().waitFor();
  assert.equal(await page.getByRole('button', {name: 'Revoke', exact: true}).count(), 0);
}

export async function checkSequenceDrafts(page, base) {
  const writes = [];
  await page.route('**/api/crm/sequence-templates', route => {
    if (route.request().method() === 'GET') return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill({json:{ok:true}});
  });
  let enrollments = 0;
  await page.route('**/api/crm/cadences/enroll', route => {
    enrollments++;
    return route.abort();
  });
  await page.setViewportSize({width:1440, height:900});
  await page.goto(base + '/inbox?tab=sequences');
  const click = name => page.getByRole('button', {name, exact:true}).first().click();
  await click('Edit');
  const form = page.getByRole('form', {name:'Edit sequence template'});
  await form.getByText('For developers', {exact:true}).waitFor();
  assert.equal(await form.getByText('More', {exact:true}).count(), 0);
  await form.locator('input').first().fill('Updated delivery');
  page.once('dialog', dialog => dialog.accept());
  await click('Save sequence');
  await page.getByText('Saved "Updated delivery".').waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].slug, 'post_demo_followup');
  assert.equal(writes[0].steps.length, 3);
  await click('+ Add step');
  await form.locator('tbody tr').nth(3).waitFor();
  await click('Actions for step 1');
  await click('Remove step 1');
  assert.equal(await form.locator('tbody tr').count(), 3);
  assert.equal(writes.length, 1);
  page.once('dialog', dialog => dialog.accept());
  await click('Cancel');
  await click('Add a contact');
  for (const field of ['contact', 'template', 'mailbox']) {
    await page.locator('#inbox-seq-' + field).click();
    await page.getByRole('option').first().click();
  }
  await click('Preview sequence');
  const email = page.getByRole('textbox', {name:'First email'});
  await email.fill('Hello {{first_name}}');
  await click('Back');
  await click('Preview sequence');
  assert.equal(await email.inputValue(), 'Hello {{first_name}}');
  await page.getByText('Hello Maya', {exact:true}).waitFor();
  assert.equal(enrollments, 0);
}

export async function checkRules(page) {
  const rule = {
    slug: 'follow_up', name: 'Follow up', object_slug: 'deal', enabled: true,
    trigger_event: 'crm_deal_stage_changed', filter_json: { to_stage: 'proposal' },
    actions_json: [{ type: 'create_task', title: 'Call tomorrow' }],
  };
  let saved;
  await page.route('**/api/crm/playbook-rules', route => {
    if (route.request().method() === 'POST') saved = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true, rules: [saved ?? rule] } });
  });
  await page.getByText('When this happens', {exact:true}).click();
  const toggle = page.getByRole('switch', {name: rule.name});
  await toggle.click();
  await page.getByRole('button', {name:'Cancel'}).click();
  assert.equal(saved, undefined);
  await toggle.click();
  await page.getByRole('button', {name:'Turn off'}).click();
  await page.getByRole('switch', {name: rule.name, checked:false}).waitFor();
  assert.deepEqual(saved, {...rule, enabled:false});
  await page.getByRole('button', {name:'Open ' + rule.name, exact:true}).click();
  await page.getByRole('button', {name:'Delete', exact:true}).click();
  await page.getByRole('button', {name:'Cancel'}).click();
  assert.deepEqual(saved, {...rule, enabled:false});
}

export async function checkSettingsDrafts(page, base) {
  const button = name => page.getByRole('button', {name, exact:true}).first();
  const tab = name => page.getByText(name, {exact:true}).first().click();
  await page.goto(base + '/catalog?tab=forms');
  await tab('Estimates');
  await button('New estimate page').click();
  const discount = page.locator('#est-disc');
  await discount.fill('');
  assert.match(await page.locator('#form-settings').innerText(), /Effective yearly discount\s*15%/);
  assert.ok(await button('Publish').isEnabled());
  assert.equal(await page.getByText(/differs from the value/).count(), 0);
  await discount.fill('14.6');
  await page.getByText('The effective discount differs from the value you entered.').waitFor();
  assert.ok(await button('Publish').isDisabled());
  await discount.fill('');
  await button('Check values').click();
  assert.equal(await discount.inputValue(), '15');
  await discount.fill('0');
  assert.ok(await button('Publish').isEnabled());
  assert.match(await page.locator('#form-settings').innerText(), /Effective yearly discount\s*0%/);

  await page.goto(base + '/catalog?tab=studio');
  await button('Add').click();
  const expression = page.locator('#formula-expression');
  await expression.fill('amount / shops');
  assert.match(await page.locator('form[aria-label="Add formula field"]').innerText(), /Preview for sample.*2,180/);
  await expression.blur();
  assert.equal(await expression.inputValue(), 'Amount ÷ Number of shops');
  await expression.focus();
  assert.equal(await expression.inputValue(), 'amount / shops');
  await expression.fill('amount / 0');
  assert.doesNotMatch(await page.locator('form[aria-label="Add formula field"]').innerText(), /2,180/);

  await page.goto(base + '/catalog?tab=capture_rules');
  await tab('Who gets new leads');
  await button('Add a rule').click();
  await page.locator('#ea-rule-industries').fill('Hotels');
  await button('Test routing').click();
  await page.getByText(/Matches this draft/).waitFor();
  await page.locator('#ea-sample-industry').fill('Construction');
  await page.getByText(/Does not match this draft/).waitFor();

  await page.goto(base + '/catalog?tab=rbac');
  await tab('Teams and areas');
  await button('New team').click();
  await page.locator('#ea-team-name').fill('Wholesale');
  assert.ok(await button('Add member').isVisible());
  assert.ok(await page.getByRole('combobox',{name:'Member role'}).isVisible());
  const more = page.locator('details:has(#ea-team-slug) summary');
  await more.click();
  await page.locator('#ea-team-slug').fill('invalid !');
  await more.click();
  await button('Save team').click();
  await page.locator('#ea-team-slug').waitFor({state:'visible'});

  await page.goto(base + '/catalog?tab=rbac');
  await tab('Sign-in');
  const tokens = '**/api/crm/admin/scim/tokens';
  let scopes;
  await page.route(tokens, route => {
    if (route.request().method() !== 'POST') return route.fallback();
    scopes = route.request().postDataJSON().scopes;
    return route.fulfill({json:{ok:true,raw_token:'sample-only'}});
  });
  await button('Make a key').click();
  await page.locator('#ea-scim-label').fill('Directory');
  await page.getByRole('checkbox', {name:'Groups', exact:true}).click();
  await button('Create key').click();
  await page.getByText(/One-time access key/).waitFor();
  assert.deepEqual(scopes, ['users:write']);
  await page.unroute(tokens);

  const requests = [];
  const refresh = '**/api/crm/search/embeddings/reindex';
  await page.route(refresh, route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({json:{ok:true,indexed_chunks:6,used_api:false}});
  });
  await page.goto(base + '/governance?section=mailboxes');
  await tab('Company details');
  for (const value of ['0', '501', '1.2', '27']) {
    await page.getByLabel('Records to refresh', {exact:true}).fill(value);
    await button('Refresh search index').click();
  }
  await page.getByText(/Search index refreshed/).waitFor();
  assert.deepEqual(requests, [{limit:27}]);
  await page.unroute(refresh);
}

export async function checkRoutingCollision(page, base) {
  const path = '**/api/crm/admin/territories';
  const rules = [{slug:'emea_enterprise',name:'Existing assignment'}];
  const respond = route => route.fulfill({json:{ok:true,rules}});
  await page.route(path, respond);
  try {
    await page.goto(base + '/catalog?tab=capture_rules&view=routing');
    await page.getByText('Existing assignment', {exact:true}).first().waitFor();
    await page.getByRole('button',{name:'Add a rule'}).click();
    await page.locator('#ea-rule-name').fill('EMEA Enterprise');
    await page.getByRole('button',{name:'Review rule'}).click();
    await page.locator('#ea-rule-slug').waitFor({timeout:2000});
    assert.match(await page.locator('body').innerText(), /Existing assignment already uses the short name “emea_enterprise”/);
  } finally {
    await page.unroute(path, respond);
  }
}

export async function checkSellerComments(page, base) {
  const comments = ['buyer','seller'].map((author_side,id) => ({
    id:String(id), author_side, author_name:'Alex', body_text:'Hello', created_at:'2026-01-01',
  }));
  await page.route('**/api/crm/deals/*/comments', route => route.fulfill({json:{ok:true,comments}}));
  await page.goto(base + '/records/deal/01944444-3000-7000-8000-000000000001');
  await page.getByText('Buyer room', {exact:true}).first().click();
  const replies = page.locator('article').filter({hasText:'Hello'});
  await replies.nth(1).waitFor();
  assert.match(await replies.first().innerText(), /Alex\s+Buyer/);
  assert.match(await replies.nth(1).innerText(), /Alex\s+Deal team/);
}

export async function checkTeamMembers(page, base, populated = false) {
  const path = '**/api/crm/scim/v2/Users';
  const directory = route => route.fulfill({json: {
    Resources: populated ? [{id: 'nora', displayName: 'Nora Diaz'}] : [],
  }});
  await page.route(path, directory);
  try {
    await page.goto(base + '/catalog?tab=rbac');
    await page.getByText('Teams and areas', {exact: true}).first().click();
    await page.getByRole('button', {name: 'New team'}).click();
    const account = page.getByLabel('Member account number');
    const add = page.getByRole('button', {name: 'Add member'});
    const message = page.getByText(populated ? 'Choose a member.' : 'Enter a member account number.');
    assert.equal(await account.isVisible(), !populated);
    if (!populated) await account.fill('   ');
    await add.click();
    assert.ok(await message.isVisible());
    if (populated) {
      await page.getByRole('combobox', {name: 'Members', exact: true}).click();
      await page.getByRole('option', {name: /Nora Diaz/}).click();
    } else {
      await account.fill(' nora ');
    }
    await add.click();
    assert.ok(await page.getByRole('button', {name: 'Remove member nora'}).isVisible());
    assert.ok(await message.isHidden());
  } finally {
    await page.unroute(path, directory);
  }
}

export async function checkRefusedRules(page, base) {
  const paths = /\/api\/crm\/(capture\/(policy|exclusions)|validation-rules|playbook-rules|admin\/territories)$/;
  const refused = route => route.fulfill({status: 403, json: {
    ok: false, error: {message: 'You do not have access to this.'},
  }});
  await page.route(paths, refused);
  try {
    await page.goto(base + '/catalog?tab=capture_rules');
    for (const tab of ['Mail and meetings', 'Checks', 'When this happens', 'Who gets new leads']) {
      await page.getByText(tab, {exact: true}).first().click();
      const alerts = page.getByRole('alert').filter({hasText:
        tab === 'When this happens' ? 'Could not read rules.' : 'You do not have access to this.'});
      await alerts.nth(tab === 'Mail and meetings' ? 1 : 0).waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), /Loading|No territory rules configured/i);
    }
  } finally {
    await page.unroute(paths, refused);
  }
}

export async function checkFormRedirect(page, base) {
  await page.goto(base + '/catalog?tab=forms');
  await page.getByRole('button', {name: 'New form'}).click();
  const more = page.locator('details:has(#wf-redirect) summary');
  const redirect = page.locator('#wf-redirect');
  await more.click();
  await redirect.fill('http://shop.example.test/thanks');
  await more.click();
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await page.getByText('Post-submit redirect URL must start with https://').waitFor();
  assert.ok(await redirect.isVisible());
}
