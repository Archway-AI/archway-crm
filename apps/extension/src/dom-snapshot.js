/**
 * MV3 active-tab DOM snapshot capture and queryable document adapter.
 * Runs `capturePageSnapshot` inside the target tab via `chrome.scripting.executeScript`
 * and reconstructs a queryable document for `detectPageContext`.
 */

import { detectPageContext } from './extractors.js';

/**
 * Self-contained function executed inside the active tab's isolated world.
 * Must not reference any module-scope bindings.
 */
export function capturePageSnapshot() {
  const ATTRS = ['href', 'content', 'aria-label', 'email', 'name', 'data-hovercard-id', 'rel', 'property'];
  const SINGLE_SELECTORS = [
    'link[rel="canonical"]',
    'meta[property="og:url"]',
    'meta[property="og:title"]',
    'meta[property="og:description"]',
    'meta[property="og:site_name"]',
    'meta[name="twitter:title"]',
    'meta[name="twitter:description"]',
    'meta[name="description"]',
    'meta[name="industry"]',
    'meta[property="article:section"]',
    'meta[name="author"]',
    'meta[property="article:author"]',
    'h1.text-heading-xlarge',
    'h1[data-anonymize="person-name"]',
    '.pv-top-card h1',
    'h1.org-top-card-summary__title',
    'h1[data-anonymize="company-name"]',
    '.org-top-card h1',
    'main h1',
    'h1',
    '.text-body-medium.break-words',
    '.text-body-small.inline.t-black--light.break-words',
    '[data-anonymize="headline"]',
    '.pv-top-card--list .text-body-medium',
    '[data-field="headline"]',
    'button[aria-label^="Current company:"]',
    'a[href*="/company/"]',
    '[data-anonymize="company-name"]',
    '.pv-text-details__right-panel-item-text',
    '[data-field="experience_company_logo"]',
    '[data-section="summary"]',
    '.pv-about-section',
    '#about ~ div .inline-show-more-text',
    '#about ~ div',
    '[data-test-id="contact-email"]',
    '.ci-email a',
    '.ci-email',
    '.pv-contact-info__ci-container.ci-email',
    '[data-test-id="about-us__industry"]',
    '[data-anonymize="industry"]',
    '.org-top-card-summary-info-list__info-item',
    '.org-page-details__definition-text',
    '[data-test-id="org-website"]',
    '.org-top-card-summary__tagline',
    '[data-test-id="about-us__description"]',
    'p.org-about-us-organization-description__text',
    'h2.hP',
    '[data-thread-perm-id] h2',
    'h2[data-legacy-thread-id]',
    '.ha h2',
    '.a3s.aiL',
    '.a3s',
    '[data-message-id] .ii',
    '.y2',
    '[data-archway-company]',
    'a[href*="linkedin.com/company/"]',
    'a[href*="linkedin.com/in/"]',
  ];
  const MULTI_SELECTORS = [
    'script[type="application/ld+json"]',
    'a[href^="mailto:"]',
    'a[data-test-id="about-us__website"]',
    'a.org-about-company-module__company-page-url',
    '.org-top-card-primary-actions a[href^="http"]',
    'dd a[href^="http"]',
    'a[rel*="noopener"][href^="http"]',
    'span.gD[email]',
    '[email][name]',
    '.gD',
    '[data-hovercard-id*="@"]',
    'a[href*="linkedin.com/company/"]',
    'a[href*="linkedin.com/in/"]',
    'h1',
    'h2',
  ];

  function serializeElement(el, maxTextLen) {
    if (!el) return null;
    const rawText =
      typeof el.innerText === 'string' && el.innerText.trim()
        ? el.innerText
        : typeof el.textContent === 'string'
          ? el.textContent
          : '';
    const text = rawText.length > maxTextLen ? rawText.slice(0, maxTextLen) : rawText;
    const attrs = {};
    if (typeof el.getAttribute === 'function') {
      for (let i = 0; i < ATTRS.length; i += 1) {
        const key = ATTRS[i];
        const val = el.getAttribute(key);
        if (typeof val === 'string' && val.length > 0) {
          attrs[key] = val.length > 1000 ? val.slice(0, 1000) : val;
        }
      }
    }
    return { text, attrs };
  }

  const selectors = {};
  for (let i = 0; i < SINGLE_SELECTORS.length; i += 1) {
    const sel = SINGLE_SELECTORS[i];
    try {
      const el = document.querySelector(sel);
      if (el) {
        selectors[sel] = serializeElement(el, 4000);
      }
    } catch {
      // Ignore selector syntax issues across browser versions.
    }
  }

  const multiSelectors = {};
  for (let i = 0; i < MULTI_SELECTORS.length; i += 1) {
    const sel = MULTI_SELECTORS[i];
    const maxLen = sel === 'script[type="application/ld+json"]' ? 16000 : 1000;
    try {
      const list = document.querySelectorAll(sel);
      if (list && list.length > 0) {
        const items = [];
        const limit = Math.min(list.length, 24);
        for (let j = 0; j < limit; j += 1) {
          const item = serializeElement(list[j], maxLen);
          if (item) items.push(item);
        }
        if (items.length > 0) multiSelectors[sel] = items;
      }
    } catch {
      // Ignore selector syntax issues across browser versions.
    }
  }

  return {
    title: typeof document.title === 'string' ? document.title : '',
    url: typeof location !== 'undefined' && typeof location.href === 'string' ? location.href : (document.URL || ''),
    selectors,
    multiSelectors,
  };
}

function hydrateNode(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text = typeof entry.text === 'string' ? entry.text : '';
  const attrs = entry.attrs && typeof entry.attrs === 'object' ? entry.attrs : {};
  return {
    textContent: text,
    innerText: text,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
}

export function createSnapshotDocument(snapshot) {
  const title = typeof snapshot?.title === 'string' ? snapshot.title : '';
  const url = typeof snapshot?.url === 'string' ? snapshot.url : '';
  const rawSelectors = snapshot?.selectors && typeof snapshot.selectors === 'object' ? snapshot.selectors : {};
  const rawMulti = snapshot?.multiSelectors && typeof snapshot.multiSelectors === 'object' ? snapshot.multiSelectors : {};

  const singleCache = new Map();
  const multiCache = new Map();

  for (const [sel, entry] of Object.entries(rawSelectors)) {
    const node = hydrateNode(entry);
    if (node) singleCache.set(sel, node);
  }
  for (const [sel, entries] of Object.entries(rawMulti)) {
    if (!Array.isArray(entries)) continue;
    const nodes = entries.map(hydrateNode).filter(Boolean);
    if (nodes.length > 0) multiCache.set(sel, nodes);
  }

  return {
    title,
    URL: url,
    location: { href: url },
    querySelector(sel) {
      if (singleCache.has(sel)) return singleCache.get(sel);
      const list = multiCache.get(sel);
      return list && list.length > 0 ? list[0] : null;
    },
    querySelectorAll(sel) {
      if (multiCache.has(sel)) return multiCache.get(sel);
      const single = singleCache.get(sel);
      return single ? [single] : [];
    },
  };
}

export async function extractTabPageContext(
  tab,
  scriptingApi = typeof chrome !== 'undefined' ? chrome.scripting : undefined,
) {
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    return null;
  }

  let snapshot = null;
  if (tab.id != null && typeof scriptingApi?.executeScript === 'function') {
    try {
      const results = await scriptingApi.executeScript({
        target: { tabId: tab.id },
        func: capturePageSnapshot,
      });
      const candidate = Array.isArray(results) ? results[0]?.result : null;
      if (candidate && typeof candidate === 'object') {
        snapshot = candidate;
      }
    } catch {
      // Restricted pages (chrome://, Chrome Web Store, PDF viewer) fall back to tab metadata.
    }
  }

  const effectiveUrl = snapshot?.url || tab.url;
  const doc = createSnapshotDocument(
    snapshot ?? {
      title: tab.title ?? '',
      url: effectiveUrl,
      selectors: {},
      multiSelectors: {},
    },
  );
  return detectPageContext(doc, effectiveUrl);
}
