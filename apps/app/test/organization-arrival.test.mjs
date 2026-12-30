import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterConsoleCallback, organizationArrival } from '../src/lib/organization-arrival.ts';

const consoleUrl = 'https://console.example.test';
const selected = new URLSearchParams('org_id=fieldwork');
function location(query, org) {
  const result = organizationArrival(query, consoleUrl, org);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.status, 302);
  return result.headers.get('location');
}

test('a matching session opens Today directly', () => {
  assert.equal(location(selected, 'fieldwork'), '/today');
});

for (const org of [undefined, 'another']) {
  test('an absent or different session gets one Console round trip from ' + (org ?? 'signed out'), () => {
    const query = new URLSearchParams('org_id=fieldwork&store_id=shop&tab=unused');
    const login = new URL(location(query, org), 'https://crm.example.test');
    assert.equal(login.pathname, '/api/auth/sign-in');
    assert.equal(login.searchParams.get('returnTo'), '/?org_id=fieldwork&resumed=1');
    const returned = new URL(login.searchParams.get('returnTo'), login).searchParams;
    assert.equal(location(returned, 'fieldwork'), '/today');
    assert.equal(location(returned, org), consoleUrl + '/apps?launch=unavailable');
  });
}

test('an ambiguous organization returns to the app list', () => {
  for (const query of ['org_id=', 'org_id=fieldwork&org_id=another']) {
    assert.equal(location(new URLSearchParams(query), 'fieldwork'), consoleUrl + '/apps?launch=unavailable');
  }
});

test('an explicit selection cannot open a standalone workspace when Console is unavailable', () => {
  const response = organizationArrival(selected, undefined, undefined);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('location'), null);
});

test('failed account changes do not show the previous workspace', () => {
  for (const error of ['invalid', 'expired', 'token_failed', 'refused']) {
    const failed = new Response(null, { status: 302, headers: { Location: '/today?auth=' + error } });
    assert.equal(afterConsoleCallback(failed, consoleUrl, false), failed);
    assert.equal(afterConsoleCallback(failed, consoleUrl, true).headers.get('location'), consoleUrl + '/apps?launch=unavailable');
  }
});

test('a completed sign-in retains the original response and selected destination', () => {
  const success = new Response(null, { status: 302, headers: { Location: '/?org_id=fieldwork&resumed=1' } });
  assert.equal(afterConsoleCallback(success, consoleUrl, true), success);
});

test('a successful callback is never discarded based on its return URL', () => {
  const success = new Response(null, { status: 302, headers: { Location: '/today?auth=invalid', 'Set-Cookie': 'sample=ok' } });
  assert.equal(afterConsoleCallback(success, consoleUrl, true), success);
});
