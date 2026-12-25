import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBookingIframeSnippet,
  buildHeadlessHtmlSnippet,
  buildIframeEmbedSnippet,
  buildReactEmbedSnippet,
  buildTrackerIdentifySnippet,
  buildTrackerSaasEventsSnippet,
  buildTrackerScriptSnippet,
  FALLBACK_STARTER_PACKS,
  findWebFormPreset,
  normalizeFormSlug,
  parseAllowedOrigins,
  parseCsvList,
  WEB_FORM_PRESETS,
} from '../src/lib/web-forms.ts';
import {
  AGENCY_LAUNCH_MAP_TEMPLATE,
  buildAgencyLaunchMap,
  buildCollisonInstallMap,
  buildSaasPilotMap,
  COLLISON_INSTALL_MAP_TEMPLATE,
  MAP_TEMPLATE_CATALOG,
  SAAS_PILOT_MAP_TEMPLATE,
} from '../src/lib/deal-room-helpers.ts';

describe('Wave G website forms and embed helpers', () => {
  it('provides four GTM presets covering SaaS, Agency, Website Contact, and Wholesale', () => {
    assert.equal(WEB_FORM_PRESETS.length, 4);
    assert.equal(findWebFormPreset('saas_demo').showJobTitle, true);
    assert.equal(findWebFormPreset('website_contact').showBudget, false);
    assert.equal(findWebFormPreset('agency_inquiry').dealTitlePrefix, 'Project Brief');
    assert.equal(findWebFormPreset('unknown').id, 'saas_demo');
  });

  it('normalizes form slugs and parses CSV owner pools and allowed origins safely', () => {
    assert.equal(normalizeFormSlug('Q1 SaaS Demo!'), 'q1_saas_demo');
    assert.equal(normalizeFormSlug('123 Contact'), 'form_123_contact');
    assert.equal(normalizeFormSlug(''), 'website_lead_form');
    assert.deepEqual(parseCsvList('alice, bob\n carol , '), ['alice', 'bob', 'carol']);
    assert.deepEqual(parseAllowedOrigins('acme.com, https://www.acme.com/pricing, javascript:alert(1), http://localhost:3000'), [
      'https://acme.com',
      'https://www.acme.com',
      'http://localhost:3000',
    ]);
  });

  it('generates iframe, headless HTML/JS, and React embed snippets with UTM capture and honeypot', () => {
    const iframe = buildIframeEmbedSnippet('https://portals.crm.archwayai.com/apply/tok?embed=1', 'Book "Demo"');
    assert.ok(iframe.includes('src="https://portals.crm.archwayai.com/apply/tok?embed=1"'));
    assert.ok(iframe.includes('title="Book &quot;Demo&quot;"'));

    const html = buildHeadlessHtmlSnippet('https://api.crm.archwayai.com/v1/public/forms/tok/submit', 'Request Demo');
    assert.ok(html.includes('utm_source'));
    assert.ok(html.includes('website_hp'));
    assert.ok(html.includes('https://api.crm.archwayai.com/v1/public/forms/tok/submit'));

    const react = buildReactEmbedSnippet('https://api.crm.archwayai.com/v1/public/forms/tok/submit', "Let's Talk");
    assert.ok(react.includes('ArchwayLeadForm'));
    assert.ok(react.includes("Let\\'s Talk"));
    assert.ok(react.includes('utm_campaign'));
    assert.ok(react.includes('booking_handoff_url'));

    const bookingIframe = buildBookingIframeSnippet('https://portals.crm.archwayai.com/book/tok?embed=1', 'Book Demo');
    assert.ok(bookingIframe.includes('src="https://portals.crm.archwayai.com/book/tok?embed=1"'));
    assert.equal(FALLBACK_STARTER_PACKS.length, 3);

    const trackerScript = buildTrackerScriptSnippet('https://api.crm.archwayai.com/v1/public/tracker/tok/archway.js');
    assert.ok(trackerScript.includes('<script src="https://api.crm.archwayai.com/v1/public/tracker/tok/archway.js" defer></script>'));
    assert.ok(buildTrackerIdentifySnippet().includes('window.archway?.identify'));
    assert.ok(buildTrackerSaasEventsSnippet().includes('trial_activated'));
  });

  it('provides SaaS Pilot, Agency Launch, and 15-Minute Collison Install MAP templates alongside Enterprise', () => {
    assert.equal(MAP_TEMPLATE_CATALOG.length, 4);
    assert.equal(SAAS_PILOT_MAP_TEMPLATE.length, 5);
    assert.equal(AGENCY_LAUNCH_MAP_TEMPLATE.length, 5);
    assert.equal(COLLISON_INSTALL_MAP_TEMPLATE.length, 5);
    const saas = buildSaasPilotMap('2026-12-24');
    assert.equal(saas[0]?.due_date, '2026-12-27');
    const agency = buildAgencyLaunchMap('2026-12-24');
    assert.equal(agency[0]?.due_date, '2026-12-27');
    const collison = buildCollisonInstallMap('2026-12-24');
    assert.equal(collison[0]?.due_date, '2026-12-24');
    assert.equal(collison[4]?.due_date, '2026-12-31');
  });
});
