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
  industry: document.getElementById('industry'),
  form: document.getElementById('clipForm'),
  submitBtn: document.getElementById('submitBtn'),
  status: document.getElementById('status'),
  cfg: document.getElementById('cfg'),
};

function setStatus(msg, isError = false) {
  els.status.textContent = msg;
  els.status.style.color = isError ? '#b91c1c' : '#0f766e';
}

els.kind.addEventListener('change', () => {
  const isCompany = els.kind.value === 'company';
  els.personFields.style.display = isCompany ? 'none' : 'block';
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
  try {
    const url = new URL(tab.url);
    const host = url.hostname.replace(/^www\./, '');
    const cleanTitle = (tab.title || '').replace(/\s*[|\-–—]\s*(LinkedIn|X|Twitter).*$/i, '').trim();
    if (/linkedin\.com\/in\//i.test(tab.url)) {
      const [namePart, rolePart] = cleanTitle.split(/\s+[-–]\s+/);
      const tokens = (namePart || '').trim().split(/\s+/);
      if (tokens[0]) els.firstName.value = tokens[0];
      if (tokens.length > 1) els.lastName.value = tokens.slice(1).join(' ');
      if (rolePart) els.title.value = rolePart.trim();
    } else {
      els.companyName.value = cleanTitle || host;
      els.domain.value = host;
    }
  } catch {}
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const apiUrl = els.apiUrl.value.trim().replace(/\/+$/, '');
  const apiToken = els.apiToken.value.trim();
  const orgId = els.orgId.value.trim();
  if (!apiUrl || !apiToken) {
    els.cfg.open = true;
    setStatus('Enter your CRM API URL and your own token first. Agent keys cannot save records.', true);
    return;
  }
  chrome.storage.local.set({ apiUrl, apiToken, orgId });
  const slug = els.kind.value;
  const payload =
    slug === 'company'
      ? {
          name: els.companyName.value.trim(),
          domain_norm: els.domain.value.trim().toLowerCase() || undefined,
          industry: els.industry.value.trim() || undefined,
          lifecycle_stage: 'prospect',
        }
      : {
          first_name: els.firstName.value.trim() || undefined,
          last_name: els.lastName.value.trim() || undefined,
          primary_email_norm: els.email.value.trim().toLowerCase(),
          title: els.title.value.trim() || undefined,
        };

  els.submitBtn.disabled = true;
  setStatus('Saving to Archway CRM...');
  try {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${apiToken}`,
    };
    if (orgId) headers['x-archway-org-id'] = orgId;
    const res = await fetch(`${apiUrl}/v1/objects/${slug}/records`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      const isRefusedAgentKey = ['AGENT_SCOPED_TO_MCP', 'SHADOW_MODE_ONLY'].includes(json?.error?.code);
      if (isRefusedAgentKey) els.cfg.open = true;
      setStatus(
        isRefusedAgentKey
          ? 'This is an agent key, and agent keys cannot save records. Paste your own token in Connection Settings.'
          : json?.error?.message || `Error ${res.status}`,
        true,
      );
      return;
    }
    setStatus(`Saved ${slug} (${String(json.record?.id || '').slice(0, 8)}).`);
  } catch (err) {
    setStatus(err.message || 'Network error', true);
  } finally {
    els.submitBtn.disabled = false;
  }
});
