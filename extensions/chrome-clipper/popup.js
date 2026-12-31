const els = {
  apiUrl: document.getElementById('apiUrl'),
  apiToken: document.getElementById('apiToken'),
  orgId: document.getElementById('orgId'),
  kind: document.getElementById('kind'),
  personFields: document.getElementById('personFields'),
  companyFields: document.getElementById('companyFields'),
  firstName: document.getElementById('firstName'),
  lastName: document.getElementById('lastName'),
  email: document.getElementById('email'),
  title: document.getElementById('title'),
  companyName: document.getElementById('companyName'),
  domain: document.getElementById('domain'),
  hostOffer: document.getElementById('hostOffer'),
  useHost: document.getElementById('useHost'),
  industry: document.getElementById('industry'),
  note: document.getElementById('note'),
  form: document.getElementById('clipForm'),
  submitBtn: document.getElementById('submitBtn'),
  status: document.getElementById('status'),
  uncertain: document.getElementById('uncertain'),
  clipSummary: document.getElementById('clipSummary'),
  checkCrm: document.getElementById('checkCrm'),
  reviewClip: document.getElementById('reviewClip'),
  recordLink: document.getElementById('recordLink'),
  cfg: document.getElementById('cfg'),
};

function unknownOutcome(args) {
  return `This may have been saved. Find the ${args.company ? 'company' : 'contact'} in CRM before saving again.`;
}

let pageUrl = '';

function sourceKind(url) {
  if (/linkedin\.com\/in\//i.test(url)) return 'linkedin_person';
  if (/linkedin\.com\/company\//i.test(url)) return 'linkedin_company';
  if (/^https:\/\/mail\.google\.com\//i.test(url)) return 'gmail_thread';
  return 'webpage';
}

// A value set by script ignores maxlength, so a long page title is cut here.
function prefill(input, text) {
  input.value = text.slice(0, input.maxLength).replace(/[\uD800-\uDBFF]$/, '');
}

// The server checks the whole clip before it writes, and reports what it does
// not accept as a JSON list.
function refusedFields(message) {
  try {
    return JSON.parse(message)
      .map((issue) => `${issue.path.join(' ').replaceAll('_', ' ')} (${issue.message})`)
      .join(', ');
  } catch {
    return '';
  }
}

function filled(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

// A save is sent once. /v1/mcp has no idempotency key, so it is never retried.
async function callTool(apiUrl, headers, name, args) {
  let res;
  let reply;
  try {
    res = await fetch(`${apiUrl}/v1/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(15000),
    });
    reply = await res.json();
  } catch (err) {
    if (res && !res.ok && res.status < 500) throw new Error(`Error ${res.status}`);
    throw new Error(`${unknownOutcome(args)} ${err.message}`);
  }
  if (!res.ok) {
    const message = reply?.error?.message || `Error ${res.status}`;
    throw new Error(res.status >= 500 ? `${unknownOutcome(args)} ${message}` : message);
  }
  if (reply.error) throw new Error(reply.error.message || 'MCP request failed');
  if (reply.result?.isError) {
    let failure = {};
    try {
      failure = JSON.parse(reply.result.content[0].text);
    } catch {
      failure = { message: reply.result.content?.[0]?.text };
    }
    if (failure.code === 'TOOL_NOT_ALLOWED') throw new Error(`This key does not name ${name}. Nothing was saved.`);
    if (failure.code === 'SHADOW_MODE_ONLY') throw new Error('This key is in shadow mode, which cannot save. Nothing was saved.');
    const refused = refusedFields(failure.message);
    if (refused) throw new Error(`Nothing was saved. The CRM did not accept ${refused}.`);
    const message = failure.message || `${name} failed`;
    // The record and its note are separate writes, so the record can be in.
    throw new Error(args.note ? `Part of this may have been saved. Check before saving again. ${message}` : message);
  }
  if (!reply.result?.structuredContent) throw new Error(unknownOutcome(args));
  return reply.result.structuredContent;
}

function setStatus(msg, isError = false) {
  els.status.textContent = msg;
  els.status.style.color = isError ? '#b91c1c' : '#0f766e';
}

// The page may be about a company without being that company's website, so the
// domain is only filled when the person chooses the host.
function offerHost(url) {
  if (!/^https?:$/.test(url.protocol)) return;
  const host = url.hostname.replace(/^www\./, '');
  if (!host.includes('.') || host.length > els.domain.maxLength) return;
  document.getElementById('currentSite').textContent = host;
  document.getElementById('hostLabel').textContent = `Use ${host}`;
  els.hostOffer.hidden = false;
  const labelHost = () => {
    document.getElementById('hostLabel').textContent = els.companyName.value.trim()
      ? `${host} belongs to ${els.companyName.value.trim()}` : `Use ${host}`;
  };
  els.companyName.addEventListener('input', labelHost);
  if (els.companyName.value.trim()) labelHost();
  els.useHost.addEventListener('change', () => {
    if (els.useHost.checked) els.domain.value = host;
    else if (els.domain.value === host) els.domain.value = '';
  });
  els.domain.addEventListener('input', () => {
    if (els.domain.value !== host) els.useHost.checked = false;
  });
}

const fullName = document.getElementById('fullName');
fullName.addEventListener('input', () => {
  const [first, ...rest] = fullName.value.trim().split(/\s+/);
  els.firstName.value = first;
  els.lastName.value = rest.join(' ');
});
els.kind.addEventListener('change', () => {
  const isCompany = els.kind.value === 'company';
  els.submitBtn.textContent = isCompany ? 'Save company' : 'Save contact';
  document.getElementById('blockedSave').textContent = els.submitBtn.textContent;
  els.personFields.style.display = isCompany ? 'none' : 'block';
  document.getElementById('companyDetails').hidden = !isCompany;
  document.getElementById('personTitle').hidden = isCompany;
  els.email.disabled = isCompany;
  els.companyFields.style.display = isCompany ? 'block' : 'none';
});

chrome.storage.local.get(['apiUrl', 'apiToken', 'orgId'], (saved) => {
  if (saved.apiUrl) els.apiUrl.value = saved.apiUrl;
  if (saved.apiToken) els.apiToken.value = saved.apiToken;
  else els.cfg.open = true;
  if (saved.orgId) els.orgId.value = saved.orgId;
});

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tab = tabs[0];
  if (!tab || !tab.url) return;
  pageUrl = tab.url;
  try {
    const url = new URL(tab.url);
    offerHost(url);
    const cleanTitle = (tab.title || '').replace(/\s*[|\-–—]\s*(LinkedIn|X|Twitter).*$/i, '').trim();
    if (/linkedin\.com\/in\//i.test(tab.url)) {
      const [namePart, rolePart] = cleanTitle.split(/\s+[-–]\s+/);
      const tokens = (namePart || '').trim().split(/\s+/);
      if (tokens[0]) prefill(els.firstName, tokens[0]);
      if (tokens.length > 1) prefill(els.lastName, tokens.slice(1).join(' '));
      fullName.value = [els.firstName.value, els.lastName.value].filter(Boolean).join(' ');
      if (rolePart) prefill(els.title, rolePart.trim());
    } else {
      prefill(els.companyName, cleanTitle || url.hostname.replace(/^www\./, ''));
    }
  } catch {}
});

els.reviewClip.addEventListener('click', () => {
  els.uncertain.hidden = true;
  els.form.hidden = false;
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (els.submitBtn.disabled || els.form.hidden) return;
  els.recordLink.hidden = true;
  const apiUrl = els.apiUrl.value.trim().replace(/\/+$/, '');
  const apiToken = els.apiToken.value.trim();
  const orgId = els.orgId.value.trim();
  if (!apiUrl || !apiToken) {
    els.cfg.open = true;
    setStatus('Enter your CRM API URL and agent key first.', true);
    return;
  }
  chrome.storage.local.set({ apiUrl, apiToken, orgId });
  const isCompany = els.kind.value === 'company';
  const company = filled({
    name: els.companyName.value.trim(),
    domain: els.domain.value.trim().toLowerCase(),
    industry: els.industry.value.trim(),
  });
  const person = filled({
    first_name: els.firstName.value.trim(),
    last_name: els.lastName.value.trim(),
    email: els.email.value.trim().toLowerCase(),
    title: els.title.value.trim(),
  });
  if (!isCompany && (els.firstName.value.length > 120 || els.lastName.value.length > 120)) {
    setStatus('Use at most 120 characters each for the first and last name.', true);
    return;
  }
  if (isCompany && !company.name) {
    setStatus('Enter a company name.', true);
    return;
  }
  if (!isCompany && !person.first_name && !person.email) {
    setStatus('Enter a first name or an email.', true);
    return;
  }
  const webPage = /^https?:\/\//i.test(pageUrl) && pageUrl.length <= 1000;
  const note = els.note.value.trim();
  const args = {
    source_url: webPage ? pageUrl : 'https://app.crm.archwayai.com/',
    source_kind: sourceKind(pageUrl),
    ...(isCompany ? { company } : { person }),
    ...(note ? { note } : {}),
    auto_enrich: false,
  };

  els.submitBtn.disabled = true;
  setStatus('Saving to Archway CRM...');
  try {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${apiToken}`,
    };
    if (orgId) headers['x-archway-org-id'] = orgId;
    const saved = await callTool(apiUrl, headers, 'crm_clip_upsert', args);
    const record = isCompany ? saved.company : saved.person;
    if (!record?.id) throw new Error(unknownOutcome(args));
    const missing = [];
    if (isCompany && company.domain && !record.domain_norm) missing.push('domain');
    if (isCompany && company.industry && record.industry !== company.industry) missing.push('industry');
    if (record.custom_fields?.source_url !== args.source_url) missing.push('page address');
    if (record.custom_fields?.source_kind !== args.source_kind) missing.push('source type');
    if (note && !saved.note?.id) missing.push('note');
    const renamed = isCompany
      ? record.name !== company.name
      : ['first_name', 'last_name'].some(
          (part) => person[part] && record[part]?.toLowerCase() !== person[part].toLowerCase(),
        );
    const stored = isCompany ? record.name : [record.first_name, record.last_name].filter(Boolean).join(' ');
    const parts = [`Saved ${isCompany ? 'company' : 'contact'} (${String(record.id).slice(0, 8)}).`];
    if (isCompany && !company.domain) parts.push('No domain was stored.');
    if (renamed) parts.push(`The CRM kept the name it had: ${stored}.`);
    if (missing.length > 0) parts.push(`Not stored: ${missing.join(', ')}.`);
    setStatus(parts.join(' '));
    if (apiUrl === 'https://api.crm.archwayai.com') {
      els.recordLink.href = `https://app.crm.archwayai.com/records/${isCompany ? 'company' : 'person'}/${encodeURIComponent(record.id)}`;
      els.recordLink.hidden = false;
    }
  } catch (err) {
    if (err.message?.includes('may have been saved')) {
      els.clipSummary.textContent = (isCompany
        ? [company.name, company.domain, company.industry]
        : [[person.first_name, person.last_name].filter(Boolean).join(' '), person.email, person.title]
      ).filter(Boolean).join('\n');
      els.cfg.open = false;
      document.getElementById('clipCompany').textContent = isCompany ? company.name : 'Not known';
      els.checkCrm.hidden = apiUrl !== 'https://api.crm.archwayai.com';
      els.uncertain.hidden = false;
      els.form.hidden = true;
    }
    setStatus(err.message || 'Network error', true);
  } finally {
    els.submitBtn.disabled = false;
  }
});
