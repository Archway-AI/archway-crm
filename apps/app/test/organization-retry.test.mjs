import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { SignInAction } = require('../src/components/CrmSignIn.tsx');

function render(status) {
  return renderToStaticMarkup(createElement(SignInAction, { status, consoleUrl: 'https://console.example.test' }));
}

test('a failed first sign-in asks for a fresh organization choice', () => {
  for (const status of ['expired', 'invalid', 'token_failed', 'refused']) {
    const html = render(status);
    assert.match(html, /href="https:\/\/console.example.test\/apps"/);
    assert.match(html, /Choose your organization/);
    assert.doesNotMatch(html, /today/i);
  }
  assert.match(render('expired'), /expired/);
});

test('a normal sign-in still offers the standard CRM flow', () => {
  assert.match(render(null), /Continue with Archway/);
  assert.match(render(null), /returnTo=\/today/);
});
