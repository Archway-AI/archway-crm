import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractBusinessDomain,
  inferDeterministicFirmographics,
} from '../dist/enrichment.js';

test('extractBusinessDomain normalizes corporate domains and ignores consumer webmail', () => {
  assert.equal(extractBusinessDomain('https://www.NorthstarRoasters.com/about', null), 'northstarroasters.com');
  assert.equal(extractBusinessDomain(null, 'maya@northstarroasters.com'), 'northstarroasters.com');
  assert.equal(extractBusinessDomain(null, 'founder@gmail.com'), null);
  assert.equal(extractBusinessDomain('yahoo.com', 'a@icloud.com'), null);
});

test('inferDeterministicFirmographics classifies industry and generates grounded buying-committee hints', () => {
  const f1 = inferDeterministicFirmographics({
    name: 'Northstar Roasters',
    domain: 'northstarroasters.com',
  });
  assert.equal(f1.industry, 'Food & Beverage');
  assert.ok(f1.buying_committee_hints.some((h) => h.includes('Net-30')));

  const f2 = inferDeterministicFirmographics({
    name: 'Meridian Cloud Labs',
    domain: 'meridianlabs.io',
  });
  assert.equal(f2.industry, 'B2B Software & Cloud');
  assert.ok(f2.buying_committee_hints.some((h) => h.includes('SOC 2')));
});
