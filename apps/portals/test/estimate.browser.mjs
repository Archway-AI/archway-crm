import assert from 'node:assert/strict';

export async function checkEstimatePeriod(page, origin) {
  await page.goto(origin + '/estimate/demo');
  const total = page.locator('#est-total');
  assert.match(await total.innerText(), /(?:\/ yr|first year)$/);
  await page.locator('input[name="billing_cycle"][value="monthly"]').check({force:true});
  assert.match(await total.innerText(), /(?:\/ mo|first month)$/);
}
