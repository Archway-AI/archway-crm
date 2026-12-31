import test from 'node:test';
import assert from 'node:assert/strict';
import { consoleSignInPrompt, consolePageGate, crmAccountName, crmReturnPath } from '../src/lib/sign-in.ts';

test('a shared record opens on the requested tab after Console sign-in', () => {
  const prompt = consoleSignInPrompt('/records/deal/42', 'tab=activity&org_id=org_demo&auth=expired&state=old&_rsc=transient');
  const url = new URL(prompt.href, 'https://crm.example');
  assert.equal(url.searchParams.get('org_id'), 'org_demo');
  assert.equal(crmReturnPath(url.searchParams.get('returnTo')), '/records/deal/42?tab=activity');
  assert.match(prompt.message, /expired/);
});

test('the sign-in page shows only known Console errors', () => {
  const reasons = { expired: /expired/, invalid: /incomplete/, refused: /access/, token_failed: /could not finish/ };
  for (const [reason, explanation] of Object.entries(reasons)) {
    assert.match(consoleSignInPrompt('/today', 'auth=' + reason).message, explanation);
  }
  assert.equal(consoleSignInPrompt('/today', 'auth=other').message, null);
});

test('missing destinations and API paths fall back to Today', () => {
  assert.equal(crmReturnPath(null), '/today');
  assert.equal(crmReturnPath('/api/auth/sign-in'), '/today');
  for (const target of ['https://example.com', '//example.com/record', '/%2f/other', '/a/..//outside', '/api']) {
    assert.equal(crmReturnPath(target), '/today');
    const prompt = new URL(consoleSignInPrompt(target, 'tab=activity').href, 'https://crm.example');
    assert.equal(prompt.searchParams.get('returnTo'), '/today');
  }
  assert.equal(crmReturnPath('/accounts?auth=expired&view=team'), '/accounts?view=team');
});

test('account uses a display name and never substitutes an identifier', () => {
  const subject = 'usr_1234';
  assert.equal(crmAccountName({ subject, name: '  Zoë Álvarez  ' }), 'Zoë Álvarez');
  assert.equal(crmAccountName({ subject, name: '李娜' }), '李娜');
  for (const name of [undefined, ' ', subject, ' USR_1234 ', 'console:usr_1234', 'actor_9000',
    '00000000-0000-4000-8000-000000000001', '92184578', 'a1b2c3d4e5f6g7h8i9j0k1l2']) {
    assert.equal(crmAccountName({ subject, name }), 'Your account');
  }
});

test('a Console organization link retries the current page once before stopping', () => {
  const page = new URL('https://crm.example/records/deal/42?org_id=org_a&tab=activity&_rsc=private');
  assert.equal(consolePageGate(new URL('https://crm.example/today'), 'org_b'), undefined);
  assert.equal(consolePageGate(page, 'org_a'), undefined);
  for (const session of ['org_b', undefined]) {
    const retry = consolePageGate(page, session);
    assert.equal(retry.status, 302);
    const signIn = new URL(retry.headers.get('location'), page);
    assert.equal(signIn.pathname, '/api/auth/sign-in');
    assert.equal(signIn.searchParams.get('org_id'), 'org_a');
    const back = new URL(crmReturnPath(signIn.searchParams.get('returnTo')), page);
    assert.equal(back.pathname, page.pathname);
    assert.equal(back.searchParams.get('tab'), 'activity');
    assert.equal(back.searchParams.get('org_id'), 'org_a');
    assert.equal(back.searchParams.has('_rsc'), false);
    assert.equal(consolePageGate(back, 'org_a'), undefined);
    for (const stillWrong of ['org_b', undefined]) {
      const stop = consolePageGate(back, stillWrong);
      assert.equal(stop.status, 403);
      assert.equal(stop.headers.has('location'), false);
    }
  }
  assert.equal(consolePageGate(new URL('/today?org_id=a&org_id=b', page), 'a').status, 400);
});
