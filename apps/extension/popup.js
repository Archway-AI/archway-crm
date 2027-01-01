/**
 * Quick Clipper popup controller for Archway CRM Manifest V3 extension.
 */

import {
  buildClipperPayload,
  defaultOriginBucketForSourceKind,
  domainToCompanyName,
  normalizeDomain,
  normalizeEmail,
  pageHost,
  splitPersonName,
} from './src/extractors.js';
import { extractTabPageContext } from './src/dom-snapshot.js';
import { ArchwayApiError, ArchwayCrmExtensionClient, DEFAULT_BASE_URL, describeClipResult } from './src/api-client.js';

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
  pageHost: undefined,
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

function offerHost(host) {
  state.pageHost = host;
  $('company-host-offer').classList.toggle('hidden', !host);
  $('use-host-btn').textContent = host ? `Use ${host}` : '';
}

function setSelectedOriginBucket(bucket) {
  state.originBucket = bucket || defaultOriginBucketForSourceKind(state.sourceKind);
  $('origin-bucket-group').value = state.originBucket;
  for (const [id, prefix] of Object.entries({web:'website_', linkedin:'linkedin_', gmail:'gmail_'})) {
    $('source-' + id).setAttribute('aria-pressed', String(state.originBucket.startsWith(prefix)));
  }
}

function populateForm(context) {
  state.sourceUrl = context?.source_url || '';
  state.sourceKind = context?.source_kind || 'webpage';
  setSelectedOriginBucket(context?.origin_bucket || defaultOriginBucketForSourceKind(state.sourceKind));

  $('source-kind-pill').textContent = SOURCE_KIND_LABELS[state.sourceKind] || 'Webpage';
  $('source-address').value = state.sourceUrl;

  const names = splitPersonName(context?.person?.full_name || '');
  $('person-first-name').value = context?.person?.first_name || names.first_name || '';
  $('person-last-name').value = context?.person?.last_name || names.last_name || '';
  $('person-email').value = context?.person?.email || '';
  $('person-title').value = context?.person?.title || '';
  $('person-linkedin').value = context?.person?.linkedin_url || '';

  // A plain web page proves nothing about a company, so its fields wait for the person.
  const company = state.sourceKind === 'webpage' ? undefined : context?.company;
  $('company-name').value = company?.name || '';
  $('company-domain').value = company?.domain || '';
  $('company-industry').value = company?.industry || '';
  $('company-linkedin').value = company?.linkedin_url || '';

  $('clip-note').value = context?.note || '';
  updateSaveLabel();
}

function personName() {
  return [$('person-first-name').value.trim(), $('person-last-name').value.trim()].filter(Boolean).join(' ');
}

function nameOnForm() {
  return personName() || $('company-name').value.trim();
}

function collectPayloadFromForm() {
  const fullName = personName();

  return buildClipperPayload({
    source_url: $('source-address').value.trim(),
    source_kind: state.sourceKind,
    origin_bucket: state.originBucket,
    person: {
      first_name: $('person-first-name').value.trim(),
      last_name: $('person-last-name').value.trim(),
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
  });
}

function recordLabel({ person, company }) {
  if (person && company) return 'contact and company';
  if (company) return 'company';
  return person ? 'contact' : 'record';
}

function updateSaveLabel() {
  const button = $('save-clip-btn');
  if (!button.disabled) button.textContent = 'Save ' + recordLabel(collectPayloadFromForm());
}

async function detectActiveTab() {
  let detected = null;

  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.activeWindowId = tab?.windowId;
    if (tab?.url && /^https?:\/\//i.test(tab.url)) {
      detected = await extractTabPageContext(tab, chrome.scripting);
    }
  }
  offerHost(pageHost(detected));

  if (!detected) {
    detected = buildClipperPayload({
      source_url: '',
      source_kind: 'webpage',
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
      'Open Settings to add your API URL and agent key.',
    );
    return;
  }

  const email = $('person-email').value.trim();
  const domain = $('company-domain').value.trim();
  const query = nameOnForm();
  // The page host is only searched for. It is not stored unless the person takes it.
  const host = email || domain || query ? undefined : state.pageHost;

  if (!email && !domain && !query && !host) {
    setBanner(banner, '', 'Duplicate check', 'Enter a person name, email, or company domain to check for matches.');
    return;
  }

  const seq = ++state.lookupSeq;
  setBanner(banner, '', 'Checking duplicates…', `Looking up ${email || domain || host || query}`);

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const result = await client.lookupDuplicate({ email, domain: domain || host, query });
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
        host
          ? `Possible match for ${host}. It may be another company.`
          : 'Possible existing record. A matching email or domain is updated.',
        labels.join(' • '),
      );
    } else {
      setBanner(
        banner,
        'is-success',
        'No duplicate found',
        'Ready to save to Archway CRM.',
      );
    }
  } catch (err) {
    if (seq !== state.lookupSeq) return;
    const detail = err instanceof ArchwayApiError
      ? err.message
      : (err?.message || 'Unable to reach Archway CRM API');
    setBanner(banner, 'is-error', 'Duplicate lookup failed', detail);
  }
}

/** The payload builder drops what it cannot use, so a typed value is checked first. */
function rejectedInput() {
  const address = $('source-address').value.trim();
  if (!/^https?:[/][/]/i.test(address) || !URL.canParse(address)) return 'Enter a web address for the source page.';
  const email = $('person-email').value.trim();
  if (email && !normalizeEmail(email)) return `Email "${email}" is not valid. Correct it or leave it empty.`;
  const domain = $('company-domain').value.trim();
  if (domain && !normalizeDomain(domain)) {
    return `Domain "${domain}" is not accepted. Enter the company's own website, like acme.com, or leave it empty.`;
  }
  const unnamed = !$('company-name').value.trim() && !domain;
  if (unnamed && ($('company-industry').value.trim() || $('company-linkedin').value.trim())) {
    return 'Enter the company name or domain, or clear its industry and LinkedIn URL.';
  }
  return null;
}

async function handleClipSubmit(event) {
  event.preventDefault();
  const submitBanner = $('submit-status');
  const submitBtn = $('save-clip-btn');
  if (submitBtn.disabled) return;
  const link = $('saved-record');
  link.classList.add('hidden');

  if (!state.config.bearerToken) {
    setBanner(submitBanner, 'is-warn', 'Connection required', 'Add your agent key in Settings before saving.');
    $('settings-panel').classList.remove('hidden');
    $('settings-toggle-btn').textContent = 'Settings';
    $('settings-toggle-btn').setAttribute('aria-expanded', 'true');
    return;
  }

  const rejected = rejectedInput();
  if (rejected) {
    $('clipper-form').querySelector?.('details')?.setAttribute('open', '');
    setBanner(submitBanner, 'is-error', 'Nothing was saved', rejected);
    return;
  }

  const payload = collectPayloadFromForm();
  if (!payload.person && !payload.company) {
    setBanner(submitBanner, 'is-warn', 'Nothing to clip yet', 'Provide at least a person name/email or a company name.');
    return;
  }

  const submittedFromButton = document.activeElement === submitBtn;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Saving…';
  submitBanner.textContent = '';

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const saved = await client.upsertClip(payload);
    const outcome = describeClipResult(saved);
    const record = saved.person || saved.company;
    if (record?.id && state.config.baseUrl.replace(/\/+$/, '') === DEFAULT_BASE_URL) {
      link.href = `https://app.crm.archwayai.com/records/${saved.person ? 'person' : 'company'}/${encodeURIComponent(record.id)}`;
      link.textContent = saved.person ? 'Open contact' : 'Open company';
      link.classList.remove('hidden');
    }
    const title = 'Saved ' + recordLabel(saved) + (outcome.complete ? '' : '. Some details were not stored.');
    setBanner(submitBanner, outcome.complete ? 'is-success' : 'is-warn', title, outcome.detail);
    scheduleDuplicateLookup(150);
  } catch (err) {
    const detail = err instanceof ArchwayApiError
      ? err.message
      : (err?.message || 'Clip save failed');
    if (err?.saveUnconfirmed) {
      setBanner(submitBanner, 'is-warn', 'Save is unconfirmed.', detail);
    } else {
      setBanner(submitBanner, 'is-error', 'Save failed', detail);
    }
  } finally {
    submitBtn.disabled = false;
    updateSaveLabel();
    // Disabling Save may leave keyboard focus on the page body. Respect any move to another field.
    if (submittedFromButton && (document.activeElement === document.body || document.activeElement === submitBtn)) {
      submitBanner.focus();
    }
  }
}

function bindEvents() {
  $('settings-toggle-btn').addEventListener('click', () => {
    const panel = $('settings-panel');
    const isHidden = panel.classList.toggle('hidden');
    $('settings-toggle-btn').setAttribute('aria-expanded', String(!isHidden));
    $('settings-toggle-btn').textContent = 'Settings';
  });

  $('save-settings-btn').addEventListener('click', () => {
    saveSettings();
  });

  $('use-host-btn').addEventListener('click', () => {
    $('company-domain').value = state.pageHost;
    if (!$('company-name').value.trim()) $('company-name').value = domainToCompanyName(state.pageHost);
    updateSaveLabel();
    scheduleDuplicateLookup(0);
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

  for (const fieldId of ['person-email', 'company-domain', 'person-first-name', 'person-last-name', 'company-name']) {
    $(fieldId).addEventListener('input', () => scheduleDuplicateLookup(350));
  }

  $('source-web').addEventListener('click', () => setSelectedOriginBucket('website_intent'));
  $('source-gmail').addEventListener('click', () => setSelectedOriginBucket('gmail_thread'));
  $('source-linkedin').addEventListener('click', () => {
    if (!state.originBucket.startsWith('linkedin_')) setSelectedOriginBucket('linkedin_profile_viewer');
  });
  const bucketGroup = $('origin-bucket-group');
  bucketGroup.addEventListener('change', () => setSelectedOriginBucket(bucketGroup.value));

  for (const id of ['person-first-name', 'person-last-name', 'person-email', 'person-title', 'person-linkedin', 'company-name', 'company-domain']) {
    $(id).addEventListener('input', updateSaveLabel);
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
