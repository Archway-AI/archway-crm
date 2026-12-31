import assert from 'node:assert/strict';

export async function checkCommentSides(page, origin) {
  await page.route('**/api/quote-state/demo', async route => {
    const state = await (await route.fetch()).json();
    state.comments.push({...state.comments[1], id:'new', author_name:'Maya Chen', author_side:'seller'});
    await route.fulfill({json:state});
  });
  await page.goto(origin + '/q/demo#documents');
  const bylines = page.locator('.qa-byline');
  await bylines.nth(2).waitFor();
  assert.match(await bylines.nth(0).innerText(), /Maya Chen\s+Buyer/);
  assert.match(await bylines.nth(1).innerText(), /Archway Deal Team\s+Deal team/);
  assert.match(await bylines.nth(2).innerText(), /Maya Chen\s+Deal team/);
}

export async function checkQuoteSync(page, origin) {
  await page.clock.install({time:new Date("2026-12-22T00:00:00Z")});
  await page.clock.pauseAt(new Date("2026-12-22T00:01:00Z"));
  let reads = 0;
  await page.route('**/api/quote-state/demo', route => {
    reads++;
    if (reads > 1) return route.continue();
  });
  const failed = page.waitForEvent('requestfailed', request => request.url().endsWith('/quote-state/demo'));
  await page.goto(origin + '/q/demo', {waitUntil:'domcontentloaded'});
  const sync = page.locator('#live-sync');
  await page.clock.fastForward(9900);
  assert.equal(await sync.isVisible(), false);
  await page.clock.fastForward(100);
  await failed;
  await sync.getByRole('button', {name:'Try again'}).click();
  await sync.waitFor({state:'hidden'});
  assert.equal(reads, 2);
  const poll = page.waitForResponse(response => response.url().endsWith('/quote-state/demo'));
  await page.clock.fastForward(5000);
  await poll;
  assert.equal(reads, 3);
}
