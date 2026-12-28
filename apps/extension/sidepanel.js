/**
 * Gmail & LinkedIn Record 360 Sidebar controller for Archway CRM Manifest V3 extension.
 */

import { defaultOriginBucketForSourceKind, detectPageContext, domainToCompanyName, pageHost } from './src/extractors.js';
import { ArchwayApiError, ArchwayCrmExtensionClient, DEFAULT_BASE_URL, describeClipResult } from './src/api-client.js';

const STORAGE_KEY = 'archwayCrmConfig';

const SOURCE_LABELS = Object.freeze({
  linkedin_person: 'LinkedIn Profile',
  linkedin_company: 'LinkedIn Company',
  gmail_thread: 'Gmail Thread',
  webpage: 'Webpage',
});

const TIER_LABELS = Object.freeze({
  very_strong: 'Very Strong',
  strong: 'Strong',
  warm: 'Warm',
  weak: 'Weak',
  cold: 'Cold',
});

const state = {
  config: {
    baseUrl: DEFAULT_BASE_URL,
    bearerToken: '',
    orgId: '',
  },
  detectedContext: null,
  selectedBucket: 'linkedin_profile_viewer',
  pageHost: undefined,
  lookupSeq: 0,
  activeRecord: null, // { object_slug, record_id, title }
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
  $('sp-cfg-base-url').value = state.config.baseUrl;
  $('sp-cfg-bearer-token').value = state.config.bearerToken;
  $('sp-cfg-org-id').value = state.config.orgId;
}

async function saveSettings() {
  const baseUrl = $('sp-cfg-base-url').value.trim() || DEFAULT_BASE_URL;
  const bearerToken = $('sp-cfg-bearer-token').value.trim();
  const orgId = $('sp-cfg-org-id').value.trim();
  const statusEl = $('sp-settings-status');

  try {
    new ArchwayCrmExtensionClient({ baseUrl, bearerToken, orgId });
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : 'Invalid API URL';
    return;
  }

  if (typeof chrome !== 'undefined' && chrome.permissions?.request) {
    try {
      const origin = new URL(baseUrl).origin;
      if (origin !== 'https://api.crm.archwayai.com') {
        await chrome.permissions.request({ origins: [`${origin}/*`] });
      }
    } catch {
      // Ignore optional permission decline.
    }
  }

  state.config = { baseUrl, bearerToken, orgId };
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state.config });
  }
  statusEl.textContent = 'Saved.';
  await syncActiveTab();
}

function renderRelationshipBadge(rel) {
  const badge = $('sp-relationship-badge');
  const metricEl = $('sp-metric-score');
  const detailEl = $('sp-relationship-detail');

  badge.classList.remove('pill-very_strong', 'pill-strong', 'pill-warm', 'pill-weak', 'pill-cold');

  if (!rel || typeof rel.score !== 'number') {
    badge.classList.add('hidden');
    metricEl.textContent = '—';
    detailEl.textContent = 'No relationship score recorded yet.';
    return;
  }

  const tier = typeof rel.tier === 'string' && TIER_LABELS[rel.tier] ? rel.tier : 'warm';
  const roundedScore = Math.round(rel.score);
  badge.textContent = `${TIER_LABELS[tier]} • ${roundedScore}`;
  badge.classList.add(`pill-${tier}`);
  badge.classList.remove('hidden');
  metricEl.textContent = String(roundedScore);

  const bits = [];
  if (rel.trend) bits.push(`Trend: ${rel.trend}`);
  if (rel.strongest_actor_id) bits.push(`Warmest intro: ${rel.strongest_actor_id}`);
  if (rel.last_interaction_at) {
    bits.push(`Last touch: ${String(rel.last_interaction_at).slice(0, 10)}`);
  }
  detailEl.textContent = bits.join(' • ') || 'Active relationship tracked by Archway CRM.';
}

function renderTimeline(activities) {
  const list = $('sp-timeline-list');
  list.textContent = '';

  const rows = Array.isArray(activities) ? activities.slice(0, 4) : [];
  if (rows.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'list-item';
    const copy = document.createElement('span');
    copy.className = 'list-item-sub';
    copy.textContent = Array.isArray(activities) ? 'No recent activities logged yet.' : 'Recent activity is unavailable.';
    empty.appendChild(copy);
    list.appendChild(empty);
    return;
  }

  for (const act of rows) {
    const li = document.createElement('li');
    li.className = 'list-item';

    const header = document.createElement('div');
    header.className = 'list-item-header';

    const title = document.createElement('span');
    title.className = 'list-item-title';
    title.textContent = String(act.summary || act.kind || 'Activity');

    const date = document.createElement('time');
    const when = Date.parse(act.occurred_at);
    date.textContent = Number.isFinite(when)
      ? new Date(when).toLocaleDateString('en-GB',{day:'numeric',month:'short'}) : '—';
    header.appendChild(title);
    header.appendChild(date);
    li.appendChild(header);

    list.appendChild(li);
  }
}

function clearActiveRecord(messageTitle, messageDetail, variant = '') {
  state.activeRecord = null;
  $('sp-ask-target').textContent = 'No record selected';
  $('sp-ask-company').textContent = '';
  $('sp-match-name').textContent = '';
  $('sp-ask-answer').classList.add('hidden');
  $('sp-ask-actions').classList.add('hidden');
  $('sp-record-body').classList.add('hidden');
  $('sp-relationship-badge').classList.add('hidden');
  $('sp-note-target').textContent = 'No record selected';
  setBanner($('sp-record-status'), variant, messageTitle, messageDetail);
  $('sp-unmatched-actions').classList.toggle('hidden', !state.detectedContext);
}

function renderRecord360(objectSlug, recordId, context360, relationshipScore) {
  const rec = context360?.record ?? {};
  const title =
    rec.full_name ||
    [rec.first_name, rec.last_name].filter(Boolean).join(' ') ||
    rec.name ||
    rec.title ||
    rec.primary_email_norm ||
    rec.domain_norm ||
    recordId;

  const metaBits = [
    rec.title && objectSlug === 'person' ? rec.title : null,
    rec.primary_email_norm || rec.email || null,
    rec.domain_norm || rec.domain || null,
    rec.industry || null,
  ].filter(Boolean);

  state.activeRecord = {
    object_slug: objectSlug,
    record_id: recordId,
    title: String(title),
  };

  $('sp-record-status').classList.add('hidden');
  $('sp-unmatched-actions').classList.add('hidden');
  $('sp-record-body').classList.remove('hidden');

  $('sp-record-name').textContent = String(title);
  $('sp-record-meta').textContent = metaBits.join(' · ') || `${objectSlug} record`;
  $('sp-record-slug-pill').textContent = objectSlug;
  $('sp-note-target').textContent = String(title);
  $('sp-ask-target').textContent = 'Looking at ' + title;
  const company = objectSlug === 'company' ? title : rec.company_name || context360?.company?.name || '';
  $('sp-ask-company').textContent = company;
  $('sp-match-name').textContent = company;
  $('sp-ask-answer').classList.add('hidden');
  $('sp-ask-actions').classList.add('hidden');

  const deals = Array.isArray(context360?.related?.deals) ? context360.related.deals : [];
  const openTasks = Array.isArray(context360?.tasks)
    ? context360.tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled')
    : [];

  $('sp-record-counts').textContent = [
    rec.lifecycle_stage,
    Array.isArray(context360?.related?.deals)
      ? `${deals.length} related deal${deals.length === 1 ? '' : 's'}`
      : 'Related deals · Not known',
    Array.isArray(context360?.tasks)
      ? `${openTasks.length} open task${openTasks.length === 1 ? '' : 's'}`
      : 'Open tasks · Not known',
  ].filter(Boolean).join(' · ');

  renderRelationshipBadge(relationshipScore ?? context360?.relationship_score ?? null);
  renderTimeline(context360?.activities);
}

/** Draws one record, unless a later lookup has started. */
async function showRecord(client, seq, objectSlug, recordId, fallback, score) {
  const [ctx360, relScore] = await Promise.all([
    client.getRecord360(objectSlug, recordId, { compact: true }).catch(() => ({ record: fallback })),
    score ? Promise.resolve(score) : client.getRelationshipScore(objectSlug, recordId).catch(() => null),
  ]);

  if (seq !== state.lookupSeq) return false;
  renderRecord360(objectSlug, recordId, ctx360, relScore);
  return true;
}

/** A record found by the page host alone may belong to another company. */
function markPossibleMatch(host) {
  setBanner(
    $('sp-record-status'),
    'is-warn',
    'Possible company match',
    `Possible match for ${host}. Site only. It may be another company.`,
  );
  $('sp-unmatched-actions').classList.remove('hidden');
  $('sp-note-target').textContent += ' (possible match)';
  $('sp-ask-target').textContent += ' (possible match)';
}

async function lookupAndLoadRecord({ email = '', domain = '', query = '' }) {
  const seq = ++state.lookupSeq;
  if (!state.config.bearerToken) {
    clearActiveRecord(
      'Connect Archway CRM',
      'Open Settings to add your API URL and agent key.',
      'is-warn',
    );
    return;
  }

  const term = email || domain || query;
  if (!term) {
    clearActiveRecord('No automatic lookup here', 'Look up a name, email, or domain above.');
    return;
  }

  clearActiveRecord('Searching Archway CRM…', term);
  $('sp-record-body').classList.add('hidden');
  $('sp-unmatched-actions').classList.add('hidden');
  const host = term.toLowerCase() === state.pageHost ? state.pageHost : undefined;

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const lookup = await client.lookupDuplicate({ email, domain, query });
    if (seq !== state.lookupSeq) return;
    const choices = $('matches');
    choices.replaceChildren?.(...lookup.matches.map(hit => {
      const option = document.createElement('option');
      option.value = hit.name || hit.full_name || hit.title || hit.record_id;
      return option;
    }));
    const primary = lookup.person || lookup.company || lookup.matches[0] || null;
    if (!primary || !primary.record_id) {
      clearActiveRecord(
        'Not in Archway CRM yet',
        'Clip this page in one click to save the record.',
        '',
      );
      return;
    }

    const objectSlug = primary.object_slug || (lookup.person ? 'person' : 'company');
    const recordId = primary.record_id || primary.id;

    const shown = await showRecord(client, seq, objectSlug, recordId, primary, lookup.relationship_score);
    if (shown && host) markPossibleMatch(host);
  } catch (err) {
    if (seq !== state.lookupSeq) return;
    const detail = err instanceof ArchwayApiError
      ? err.message
      : (err?.message || 'Unable to load Record 360');
    clearActiveRecord('Lookup failed', detail, 'is-error');
  }
}

function offerHost(host) {
  state.pageHost = host;
  $('sp-host-offer').classList.toggle('hidden', !host);
  $('sp-use-host-label').textContent = host ? `Use ${host}` : '';
  $('sp-use-host').checked = false;
}

async function syncActiveTab() {
  let detected = null;
  $('sp-clip-status').classList.add('hidden');

  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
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

  state.detectedContext = detected;
  offerHost(pageHost(detected));
  state.selectedBucket = detected ? defaultOriginBucketForSourceKind(detected.source_kind) : 'linkedin_profile_viewer';
  const spBucketGroup = $('sp-bucket-group');
  if (spBucketGroup) {
    for (const btn of spBucketGroup.querySelectorAll?.('button[data-bucket]') ?? []) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-bucket') === state.selectedBucket ? 'true' : 'false');
    }
  }
  $('sp-context-pill').textContent = detected ? (SOURCE_LABELS[detected.source_kind] || 'Webpage') : 'No active page';
  $('sp-tab-url').textContent = detected?.source_url || '';

  // The page host is only searched for. It is not stored unless the person takes it.
  // The title of a plain web page is not searched for, because any word in it can match.
  const domain = detected?.company?.domain || state.pageHost || '';
  const companyName = detected?.source_kind === 'webpage' ? '' : detected?.company?.name;
  const seedQuery =
    detected?.person?.email ||
    domain ||
    detected?.person?.full_name ||
    companyName ||
    '';

  $('sp-lookup-input').value = seedQuery;

  await lookupAndLoadRecord({
    email: detected?.person?.email || '',
    domain,
    query: seedQuery,
  });
}

async function handleQuickClip() {
  const context = state.detectedContext;
  if (!context || !state.config.bearerToken) return;
  const host = $('sp-use-host').checked ? state.pageHost : undefined;
  const btn = $('sp-quick-clip-btn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  $('sp-clip-status').classList.add('hidden');

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const company = { ...context.company, domain: host, name: domainToCompanyName(host) };
    const clip = host
      ? { ...context, company, origin_bucket: state.selectedBucket }
      : { ...context, origin_bucket: state.selectedBucket };
    const result = await client.upsertClip(clip);
    const outcome = describeClipResult(result);
    // Searching again could bring up another company that shares the page host.
    if (state.detectedContext === context) {
      const saved = result.person ?? result.company;
      await showRecord(client, ++state.lookupSeq, result.person ? 'person' : 'company', saved.id, saved);
    }
    setBanner($('sp-clip-status'), outcome.complete ? 'is-success' : 'is-warn', outcome.title, outcome.detail);
  } catch (err) {
    const detail = err instanceof ArchwayApiError ? err.message : (err?.message || 'Clip failed');
    setBanner($('sp-clip-status'), 'is-error', 'Quick clip failed', detail);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Clip contact';
  }
}

async function handleLogNote(event) {
  event.preventDefault();
  const statusEl = $('sp-note-status');
  const submitBtn = $('sp-note-submit-btn');

  if (!state.config.bearerToken) {
    setBanner(statusEl, 'is-warn', 'Connection required', 'Add your agent key in Settings first.');
    return;
  }
  if (!state.activeRecord) {
    setBanner(statusEl, 'is-warn', 'No CRM record selected', 'Find or clip a contact or company before logging a note.');
    return;
  }

  const summary = $('sp-note-summary').value.trim();
  const bodyText = $('sp-note-body').value.trim();
  if (!summary) {
    setBanner(statusEl, 'is-warn', 'Summary required', 'Enter a short summary for the note.');
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Logging…';

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    await client.logNote(state.activeRecord.object_slug, state.activeRecord.record_id, summary, bodyText);
    $('sp-note-summary').value = '';
    $('sp-note-body').value = '';
    setBanner(statusEl, 'is-success', 'Note logged', `Saved to ${state.activeRecord.title}.`);

    const refreshed = await client
      .getRecord360(state.activeRecord.object_slug, state.activeRecord.record_id, { compact: true })
      .catch(() => null);
    if (refreshed) {
      renderTimeline(refreshed.activities);
    }
  } catch (err) {
    const detail = err instanceof ArchwayApiError ? err.message : (err?.message || 'Note failed');
    setBanner(statusEl, 'is-error', 'Failed to log note', detail);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Log Note';
  }
}

async function handleAskSubmit(event) {
  event.preventDefault();
  const statusEl = $('sp-ask-status');
  const answerEl = $('sp-ask-answer');
  const actionsEl = $('sp-ask-actions');
  const submitBtn = $('sp-ask-submit-btn');

  if (!state.config.bearerToken) {
    setBanner(statusEl, 'is-warn', 'Connection required', 'Add your agent key in Settings first.');
    return;
  }

  const question = $('sp-ask-input').value.trim();
  if (!question) {
    setBanner(statusEl, 'is-warn', 'Enter a prompt', 'Ask a question about this contact, company, or deal.');
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Thinking…';
  statusEl.classList.add('hidden');
  answerEl.classList.add('hidden');
  actionsEl.classList.add('hidden');

  try {
    const client = new ArchwayCrmExtensionClient(state.config);
    const context = {
      route_context: state.detectedContext?.source_kind
        ? `extension_${state.detectedContext.source_kind}`
        : 'browser_extension_sidepanel',
      ...(state.activeRecord
        ? {
            record_object_slug: state.activeRecord.object_slug,
            record_id: state.activeRecord.record_id,
          }
        : {}),
    };
    const target = state.activeRecord;
    const res = await client.askQuick(question, context);
    if (target !== state.activeRecord) {
      setBanner(statusEl, 'is-warn', 'The record changed', 'Check the selected record before asking again.');
      return;
    }
    const text = res?.answer_markdown || res?.answer || 'No response text returned.';
    const heading = document.createElement('strong');
    heading.textContent = 'Answer';
    answerEl.textContent = '';
    answerEl.appendChild(heading);
    const answer = document.createElement('p');
    answer.textContent = String(text);
    answerEl.appendChild(answer);
    answerEl.classList.remove('hidden');

    const proposed = Array.isArray(res?.proposed_actions) ? res.proposed_actions : [];
    actionsEl.textContent = '';
    if (proposed.length > 0) {
      for (const act of proposed.slice(0, 4)) {
        const li = document.createElement('li');
        li.className = 'list-item';

        const label = document.createElement('strong');
        label.textContent = 'Suggested action';
        li.appendChild(label);
        const title = document.createElement('span');
        title.className = 'list-item-title';
        title.textContent = String(act.title || act.kind?.replaceAll('_', ' ') || 'Suggested action');
        li.appendChild(title);

        if (act.rationale || act.summary) {
          const sub = document.createElement('span');
          sub.className = 'list-item-sub';
          sub.textContent = String(act.rationale || act.summary);
          li.appendChild(sub);
        }
        actionsEl.appendChild(li);
      }
      actionsEl.classList.remove('hidden');
    }
  } catch (err) {
    const detail = err instanceof ArchwayApiError ? err.message : (err?.message || 'Ask failed');
    setBanner(statusEl, 'is-error', 'Ask & Act failed', detail);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Ask Assistant';
  }
}

function showAssistant(open) {
  for (const id of ['sp-contact-panel', 'sp-search-card', 'sp-record-card', 'sp-note-card', 'sp-open-assistant']) {
    $(id).classList.toggle('hidden', open);
  }
  $('sp-ask-card').classList.toggle('hidden', !open);
  $('sp-heading').textContent = open ? 'Assistant in your mailbox' : 'CRM in your mailbox';
  $(open ? 'sp-ask-input' : 'sp-open-assistant').focus?.();
}

function bindEvents() {
  $('sp-open-assistant').addEventListener('click', () => showAssistant(true));
  $('sp-back-contact').addEventListener('click', () => showAssistant(false));
  $('sp-settings-toggle-btn').addEventListener('click', () => {
    const panel = $('sp-settings-panel');
    const isHidden = panel.classList.toggle('hidden');
    $('sp-settings-toggle-btn').setAttribute('aria-expanded', String(!isHidden));
  });

  $('sp-save-settings-btn').addEventListener('click', () => {
    saveSettings();
  });

  $('sp-refresh-btn').addEventListener('click', () => {
    syncActiveTab();
  });

  $('sp-lookup-input').addEventListener('input', () => {
    $('sp-match-name').textContent = '';
  });
  $('sp-lookup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = $('sp-lookup-input').value.trim();
    if (!raw) return;
    if (raw.includes('@')) {
      lookupAndLoadRecord({ email: raw });
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw)) {
      lookupAndLoadRecord({ domain: raw });
    } else {
      lookupAndLoadRecord({ query: raw });
    }
  });

  $('sp-quick-clip-btn').addEventListener('click', () => {
    handleQuickClip();
  });

  const spBucketGroup = $('sp-bucket-group');
  if (spBucketGroup) {
    spBucketGroup.addEventListener('click', (event) => {
      const target = event.target?.closest?.('button[data-bucket]');
      if (!target) return;
      const next = target.getAttribute('data-bucket');
      if (!next) return;
      state.selectedBucket = next;
      for (const btn of spBucketGroup.querySelectorAll?.('button[data-bucket]') ?? []) {
        btn.setAttribute('aria-pressed', btn.getAttribute('data-bucket') === next ? 'true' : 'false');
      }
    });
  }

  $('sp-note-form').addEventListener('submit', handleLogNote);
  $('sp-ask-form').addEventListener('submit', handleAskSubmit);

  for (const chip of document.querySelectorAll('.chip-btn[data-prompt]')) {
    chip.addEventListener('click', () => {
      $('sp-ask-input').value = chip.getAttribute('data-prompt') || '';
      $('sp-ask-input').focus();
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'ARCHWAY_TAB_CHANGED') {
        syncActiveTab();
      }
    });
  }
}

async function init() {
  bindEvents();
  await loadConfig();
  await syncActiveTab();
}

if (typeof document !== 'undefined') {
  init();
}
