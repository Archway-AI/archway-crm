import assert from 'node:assert/strict';

// Run with an isolated Playwright page on a sample record, with external requests blocked.
export async function checkRecordPanel(page, delay = 150) {
  const button = name => page.getByRole('button', {name, exact:true}).first();
  await button('Write email').click();
  const panel = page.locator('.crm-record-form');
  await panel.locator('input[type=email]').fill('review@example.test');
  await panel.locator('input[id$="-subject"]').fill('Subject');
  const body = panel.locator('textarea');
  await body.fill('Keep this draft');
  const dismiss = page.waitForEvent('dialog').then(async dialog => {
    assert.match(dialog.message(), /unsaved/);
    await dialog.dismiss();
  });
  await page.keyboard.press('Escape');
  await dismiss;
  assert.equal(await body.inputValue(), 'Keep this draft');
  await checkDelivery(page, button('Test email'), 'review@example.test', '**/compose-email', delay);
  assert.equal(await body.inputValue(), 'Keep this draft');
}

export async function checkToday(page, delay, kind = 'quote') {
  await page.getByRole('button', { name: 'Review ' + kind, exact: true }).first().click();
  await page.getByRole('region', { name: 'To do' }).waitFor();
  const row = page.locator('.crm-work-item').filter({
    has: page.getByRole('button', {name:'Decline ' + kind, exact:true}),
  }).first();
  const recipient = await row.locator(kind === 'quote' ? '.crm-work-detail:first-child span:last-child' : '.crm-work-row > div > div').first().innerText();
  await checkDelivery(page, row.getByRole('button', {name:/^(Test approval|Approve and send to )/}), recipient, '**/decide', delay);
}

export async function checkInbox(page, delay) {
  const questions = [];
  const dismiss = async dialog => {
    questions.push(dialog.message());
    await dialog.dismiss();
  };
  page.on('dialog', dismiss);
  try {
    const tab = name => page.getByRole('tab', {name}).first().click();
    await tab(/Sequences/);
    await tab(/Templates/);
    assert.deepEqual(questions, []);
    await tab(/Sequences/);
    await page.getByRole('button', {name:'New sequence', exact:true}).click();
    const name = page.getByRole('form', {name:'New sequence template'}).locator('input').first();
    await name.fill('Follow up');
    await tab(/Templates/);
    assert.deepEqual(questions, ['Discard your unsaved changes?']);
    assert.equal(await name.inputValue(), 'Follow up');
    await name.fill('');
    await tab(/Threads/);
    assert.equal(questions.length, 1);
  } finally {
    page.off('dialog', dismiss);
  }
  await page.getByLabel('Reply recipient email').fill('Reply.Box@example.test');
  await page.getByLabel('Reply subject').fill('Subject');
  await page.getByLabel('Reply body').fill('Keep this reply');
  await checkDelivery(page, page.getByRole('button', {name:'Test reply', exact:true}),
    'Reply.Box@example.test', '**/compose-email', delay);
  assert.equal(await page.getByLabel('Reply body').inputValue(), 'Keep this reply');
}

async function checkDelivery(page, send, recipient, path, delay) {
  let attempts = 0;
  const submissions = [];
  const fail = async route => {
    attempts++;
    submissions.push(route.request().postDataJSON());
    await page.waitForTimeout(50);
    await route.fulfill({status:502, body:'Bad gateway'});
  };
  await page.route(path, fail);
  try {
    await send.scrollIntoViewIfNeeded();
    const box = await send.boundingBox();
    const press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await press();
    await press();
    await page.waitForTimeout(delay);
    await press();
    await page.getByText('We did not get a confirmation. The email may have been sent. Look in History before you send it again.', {exact:true}).first().waitFor();
    assert.equal(attempts, 1);
    assert.ok(await send.isDisabled());

    const retry = page.locator('.crm-email-retry').getByRole('button', {name:'Send again', exact:true}).first();
    for (const confirm of [false, true]) {
      await retry.click();
      const confirmation = page.getByRole('dialog', {name:'Send the email again?'});
      assert.equal(await confirmation.locator('dd').first().innerText(), recipient);
      const response = confirm ? page.waitForResponse(result =>
        result.url().endsWith(path.slice(2)) && result.request().method() === 'POST',
      ) : null;
      await confirmation.getByRole('button', {name:confirm ? 'Send again' : 'Cancel', exact:true}).click();
      await confirmation.waitFor({state:'hidden'});
      if (response) {
        await response;
        await page.getByText('We did not get a confirmation. The email may have been sent. Look in History before you send it again.', {exact:true}).first().waitFor();
        assert.deepEqual(submissions[0], submissions[1]);
      }
      assert.equal(attempts, confirm ? 2 : 1);
      assert.ok(await send.isDisabled());
    }
  } finally {
    await page.unroute(path, fail);
  }
}

export async function checkDeliveryScreens(openSample) {
  for (const delay of [150, 500]) {
    for (const check of [checkToday, checkRecordPanel, checkInbox]) {
      const page = await openSample(check.name);
      try {
        await check(page, delay);
      } finally {
        await page.close();
      }
    }
  }
}
