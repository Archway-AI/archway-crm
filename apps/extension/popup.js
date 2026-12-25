/**
 * Quick Clipper popup controller for Archway CRM Manifest V3 extension.
 */

import { buildClipperPayload, defaultOriginBucketForSourceKind, detectPageContext, splitPersonName } from './src/extractors.js';
import { ArchwayApiError, ArchwayCrmExtensionClient, DEFAULT_BASE_URL } from './src/api-client.js';

const STORAGE_KEY = 'archwayCrmConfig';

const SOURCE_KIND_LABELS = Object.freeze({
  linkedin_person: 'LinkedIn Profile',
  linkedin_company: 'LinkedIn Company',
  gmail_thread: 'Gmail Thread',
  webpage: 'Webpage',
});

const state = {
  config: {
    baseUrl: DEFAULT_BASE_URL,
    bearerToken: '',
    orgId: '',
  },
  sourceUrl: '',
  sourceKind: 'webpage',
  originBucket: 'website_intent',
  activeWindowId: undefined,
  lookupTimer: null,
  lookupSeq: 0,
};

function $(id) {
  return document.getElementById(id);
}

function setBanner(el, variant, title, detail) {
  if (!el) return;
  el.classList.remove('hidden', 'is-success', 'is-warn', 'is-error');
  if (variant) el.classList.add(variant);
  el.textContent = '';

  const titleEl = document.createElement('span');
  titleEl.className = 'status-title';
  titleEl.textContent = title;
  el.appendChild(titleEl);

  if (detail) {
    const detailEl = document.createElement('span');
    detailEl.className = 'status-detail';
    detailEl.textContent = detail;
    el.appendChild(detailEl);
  }
}

async function loadConfig() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    const saved = res?.[STORAGE_KEY];
    if (saved && typeof saved === 'object') {
      state.config = {
        baseUrl: typeof saved.baseUrl === 'string' && saved.baseUrl.trim() ? saved.baseUrl.trim() : DEFAULT_BASE_URL,
        bearerToken: typeof saved.bearerToken === 'string' ? saved.bearerToken.trim() : '',
        orgId: typeof saved.orgId === 'string' ? saved.orgId.trim() : '',
      };
    }
  }
  $('cfg-base-url').value = state.config.baseUrl;
  $('cfg-bearer-token').value = state.config.bearerToken;
  $('cfg-org-id').value = state.config.orgId;
}

async function requestOptionalOriginPermission(baseUrl) {
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) return;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.origin === 'https://api.crm.archwayai.com') return;
    await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
  } catch {
    // Permission request may be declined or unsupported in test environments.
  }
}

async function saveSettings() {
  const baseUrl = $('cfg-base-url').value.trim() || DEFAULT_BASE_URL;
  const bearerToken = $('cfg-bearer-token').value.trim();
  const orgId = $('cfg-org-id').value.trim();
  const statusEl = $('settings-status');

  try {
    new ArchwayCrmExtensionClient({ baseUrl, bearerToken, orgId });
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : 'Invalid API URL';
    return;
  }

  await requestOptionalOriginPermission(baseUrl);
  state.config = { baseUrl, bearerToken, orgId };
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state.config });
  }
  statusEl.textContent = 'Saved.';
  scheduleDuplicateLookup(0);
}

function setSelectedOriginBucket(bucket) {
  state.originBucket = bucket || defaultOriginBucketForSourceKind(state.sourceKind);
  const group = $('origin-bucket-group');
  if (!group) return;
  for (const btn of group.querySelectorAll('button[data-bucket]')) {
    const active = btn.getAttribute('data-bucket') === state.originBucket;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function populateForm(context) {
  state.sourceUrl = context?.source_url || '';
  state.sourceKind = context?.source_kind || 'webpage';
  setSelectedOriginBucket(context?.origin_bucket || defaultOriginBucketForSourceKind(state.sourceKind));

  $('source-kind-pill').textContent = SOURCE_KIND_LABELS[state.sourceKind] || 'Webpage';
  $('source-url-preview').textContent = state.sourceUrl || 'No active URL';

  $('person-full-name').value = context?.person?.full_name || '';
  $('person-email').value = context?.person?.email || '';
  $('person-title').value = context?.person?.title || '';
  $('person-linkedin').value = context?.person?.linkedin_url || '';

  $('company-name').value = context?.company?.name || '';
  $('company-domain').value = context?.company?.domain || '';
  $('company-industry').value = context?.company?.industry || '';
  $('company-linkedin').value = context?.company?.linkedin_url || '';

  $('clip-note').value = context?.note || '';
  $('auto-enrich').checked = context?.auto_enrich !== false;
}

function collectPayloadFromForm() {
  const fullName = $('person-full-name').value.trim();
  const split = splitPersonName(fullName);
  return buildClipperPayload({
    source_url: state.sourceUrl || 'https://app.crm.archwayai.com/',
    source_kind: state.sourceKind,
    origin_bucket: state.originBucket,
    person: {
      first_name: split.first_name,
      last_name: split.last_name,
      full_name: fullName,
      email: $('person-email').value.trim(),
      title: $('person-title').value.trim(),
      linkedin_url: $('person-linkedin').value.trim(),
    },
    company: {
      name: $('company-name').value.trim(),
      domain: $('company-domain').value.trim(),
      industry: $('company-industry').value.trim(),
      linkedin_url: $('company-linkedin').value.trim(),
    },
    note: $('clip-note').value.trim(),
    auto_enrich: $('auto-enrich').checked,
  });
}

async function detectActiveTab() {
  let detected = null;

  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.activeWindowId = tab?.windowId;
    if (tab?.url && /^https?:\/\//i.test(tab.url)) {
      const virtualDoc = {
        title: tab.title ?? '',
        URL: tab.url,
        location: { href: tab.url },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      detected = detectPageContext(virtualDoc, tab.url);
    }
  }

  if (!detected) {
    detected = buildClipperPayload({
      source_url: 'https://app.crm.archwayai.com/',
      source_kind: 'webpage',
      auto_enrich: true,
    });
  }

  populateForm(detected);
  scheduleDuplicateLookup(0);
}

function scheduleDuplicateLookup(delayMs = 300) {
  if (state.lookupTimer) {
    clearTimeout(state.lookupTimer);
  }
  state.lookupTimer = setTimeout(() => {
    runDuplicateLookup();
  }, delayMs);
}

async function runDuplicateLookup() {
  const banner = $('duplicate-banner');
  if (!state.config.bearerToken) {
    setBanner(
      banner,
      'is-warn',
      'Not connected to Archway CRM',
      'Open Settings to configure your API URL and bearer token.',
    );
    return;
  }

  const email = $('person-email').value.trim();
  const domain = $('company-domain').value.trim();
  const query = $('person-full-name').value.trim() || $('company-name').value.trim();

  if (!email && !domain && !query) {
    setBanner(banner, '', 'Duplicate check', 'Enter a person name, email, or company domain to check for matches.');
    return;
  }

  const seq = ++state.lookupSeq;
  setBanner(banner, '', 'Checking duplicates…', `Looking up ${email || domain || query}`);

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const result = await client.lookupDuplicate({ email, domain, query });
    if (seq !== state.lookupSeq) return;

    if (result.found) {
      const labels = [];
      if (result.person) {
        labels.push(`Person: ${result.person.full_name || result.person.title || result.person.email || result.person.record_id}`);
      }
      if (result.company) {
        labels.push(`Company: ${result.company.name || result.company.title || result.company.domain || result.company.record_id}`);
      }
      if (labels.length === 0 && result.matches.length > 0) {
        labels.push(`${result.matches.length} existing CRM match(es)`);
      }
      setBanner(
        banner,
        'is-warn',
        'Existing CRM record found — will update & enrich',
        labels.join(' • '),
      );
    } else {
      setBanner(
        banner,
        'is-success',
        'No duplicate found',
        'Ready to create and enrich in Archway CRM.',
      );
    }
  } catch (err) {
    if (seq !== state.lookupSeq) return;
    const detail = err instanceof ArchwayApiError
      ? `${err.code}: ${err.message}`
      : (err?.message || 'Unable to reach Archway CRM API');
    setBanner(banner, 'is-error', 'Duplicate lookup failed', detail);
  }
}

async function handleClipSubmit(event) {
  event.preventDefault();
  const submitBanner = $('submit-status');
  const submitBtn = $('save-clip-btn');

  if (!state.config.bearerToken) {
    setBanner(submitBanner, 'is-warn', 'Connection required', 'Add your bearer token in Settings before saving.');
    $('settings-panel').classList.remove('hidden');
    $('settings-toggle-btn').setAttribute('aria-expanded', 'true');
    return;
  }

  const payload = collectPayloadFromForm();
  if (!payload.person && !payload.company) {
    setBanner(submitBanner, 'is-warn', 'Nothing to clip yet', 'Provide at least a person name/email or a company name.');
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Saving & Enriching…';
  submitBanner.classList.add('hidden');

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const res = await client.upsertClip(payload);
    const createdParts = [];
    if (res?.person?.id || res?.person_id) createdParts.push(`Person ${res.person?.id ?? res.person_id}`);
    if (res?.company?.id || res?.company_id) createdParts.push(`Company ${res.company?.id ?? res.company_id}`);
    const lanePart = res?.router?.motion_lane
      ? `Lane ${res.router.motion_lane} (${res.router.total_score ?? 0}/100${res.router.promoted ? ', PROMOTED' : ''})`
      : '';
    const originPart = res?.origin_bucket
      ? `Origin: ${res.origin_bucket}${res.origin_locked ? ' (locked)' : ''}`
      : '';
    const summaryBits = [...createdParts, lanePart, originPart].filter(Boolean);
    const detail = summaryBits.length > 0
      ? `${summaryBits.join(' • ')}${payload.auto_enrich ? ' (enrichment queued)' : ''}`
      : 'Saved to Archway CRM.';
    setBanner(submitBanner, 'is-success', 'Routed to Archway CRM', detail);
    scheduleDuplicateLookup(150);
  } catch (err) {
    const detail = err instanceof ArchwayApiError
      ? `${err.code}: ${err.message}`
      : (err?.message || 'Clip save failed');
    setBanner(submitBanner, 'is-error', 'Save failed', detail);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Save & Enrich to Archway CRM';
  }
}

function bindEvents() {
  $('settings-toggle-btn').addEventListener('click', () => {
    const panel = $('settings-panel');
    const isHidden = panel.classList.toggle('hidden');
    $('settings-toggle-btn').setAttribute('aria-expanded', String(!isHidden));
  });

  $('save-settings-btn').addEventListener('click', () => {
    saveSettings();
  });

  $('refresh-detect-btn').addEventListener('click', () => {
    detectActiveTab();
  });

  $('open-sidepanel-btn').addEventListener('click', async () => {
    if (typeof chrome !== 'undefined' && chrome.sidePanel?.open && state.activeWindowId) {
      await chrome.sidePanel.open({ windowId: state.activeWindowId }).catch(() => {});
      return;
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      await chrome.runtime.sendMessage({
        type: 'ARCHWAY_OPEN_SIDEPANEL',
        windowId: state.activeWindowId,
      }).catch(() => {});
    }
  });

  for (const fieldId of ['person-email', 'company-domain', 'person-full-name', 'company-name']) {
    $(fieldId).addEventListener('input', () => scheduleDuplicateLookup(350));
  }

  const bucketGroup = $('origin-bucket-group');
  if (bucketGroup) {
    bucketGroup.addEventListener('click', (event) => {
      const target = event.target?.closest?.('button[data-bucket]');
      if (!target) return;
      const nextBucket = target.getAttribute('data-bucket');
      if (nextBucket) setSelectedOriginBucket(nextBucket);
    });
  }

  $('clipper-form').addEventListener('submit', handleClipSubmit);
}

async function init() {
  bindEvents();
  await loadConfig();
  await detectActiveTab();
}

if (typeof document !== 'undefined') {
  init();
}
