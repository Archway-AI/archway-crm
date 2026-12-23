export function renderOpenApiDocsHtml(specPath = '/v1/openapi.json'): string {
  const safeSpecPath = JSON.stringify(specPath).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Archway CRM API Explorer</title>
  <style>
    :root {
      --bg: #f8f7f4;
      --surface: #ffffff;
      --surface-subtle: #f2efe9;
      --border: #e5e2db;
      --border-strong: #d4cfc5;
      --ink: #18181b;
      --ink-secondary: #52525b;
      --ink-muted: #71717a;
      --accent: #0d9488;
      --accent-hover: #0f766e;
      --accent-soft: #f0fdfa;
      --accent-border: #99f6e4;
      --get-fg: #0f766e;
      --get-bg: #f0fdfa;
      --get-bd: #99f6e4;
      --post-fg: #1d4ed8;
      --post-bg: #eff6ff;
      --post-bd: #bfdbfe;
      --put-fg: #b45309;
      --put-bg: #fffbeb;
      --put-bd: #fde68a;
      --del-fg: #b91c1c;
      --del-bg: #fef2f2;
      --del-bd: #fecaca;
      --ok-fg: #166534;
      --ok-bg: #f0fdf4;
      --ok-bd: #bbf7d0;
      --err-fg: #991b1b;
      --err-bg: #fef2f2;
      --err-bd: #fecaca;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--sans);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    a { color: var(--accent-hover); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(248, 247, 244, 0.94);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      max-width: 1320px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand-mark {
      width: 28px;
      height: 28px;
      border-radius: 7px;
      background: var(--ink);
      color: #ffffff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 13px;
      flex-shrink: 0;
    }
    .brand-title {
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-secondary);
      white-space: nowrap;
    }
    .pill-teal {
      background: var(--accent-soft);
      border-color: var(--accent-border);
      color: var(--accent-hover);
    }
    .topbar-links {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      font-size: 13px;
    }
    .topbar-link {
      padding: 5px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font-weight: 500;
    }
    .topbar-link:hover {
      border-color: var(--border-strong);
      text-decoration: none;
    }
    .shell {
      max-width: 1320px;
      margin: 0 auto;
      padding: 20px;
      display: grid;
      grid-template-columns: 260px minmax(0, 1fr);
      gap: 24px;
      align-items: start;
    }
    @media (max-width: 960px) {
      .shell {
        grid-template-columns: minmax(0, 1fr);
        padding: 16px;
        gap: 16px;
      }
      .sidebar {
        position: static !important;
        max-height: none !important;
      }
    }
    .sidebar {
      position: sticky;
      top: 72px;
      max-height: calc(100vh - 92px);
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
    }
    .panel-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--ink-muted);
      margin: 0 0 10px 0;
    }
    .input {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: #ffffff;
      color: var(--ink);
      font-family: var(--sans);
      font-size: 13px;
      outline: none;
    }
    .input-mono {
      font-family: var(--mono);
      font-size: 12px;
    }
    .input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(13, 148, 136, 0.14);
    }
    .tag-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .tag-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--ink-secondary);
      border-radius: 8px;
      padding: 5px 9px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .tag-btn:hover {
      border-color: var(--border-strong);
      color: var(--ink);
    }
    .tag-btn.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    .tag-count {
      font-size: 11px;
      opacity: 0.78;
      font-family: var(--mono);
    }
    .main {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .hero {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .hero h1 {
      margin: 0 0 6px 0;
      font-size: 20px;
      letter-spacing: -0.02em;
    }
    .hero p {
      margin: 0;
      color: var(--ink-secondary);
      font-size: 14px;
    }
    .auth-grid {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      display: grid;
      grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr) auto;
      gap: 10px;
      align-items: end;
    }
    @media (max-width: 720px) {
      .auth-grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }
    .field-label {
      display: block;
      font-size: 11px;
      font-weight: 600;
      color: var(--ink-muted);
      margin-bottom: 4px;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      border-radius: 8px;
      padding: 8px 13px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { background: var(--surface-subtle); }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    .btn-primary:hover {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    .btn-sm {
      padding: 5px 10px;
      font-size: 12px;
    }
    .endpoints {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ep-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
    }
    .ep-summary {
      list-style: none;
      cursor: pointer;
      padding: 12px 16px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      user-select: none;
    }
    .ep-summary::-webkit-details-marker { display: none; }
    .ep-summary:hover { background: #fcfbf9; }
    .method {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.03em;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid transparent;
      min-width: 58px;
      text-align: center;
      flex-shrink: 0;
    }
    .m-GET { color: var(--get-fg); background: var(--get-bg); border-color: var(--get-bd); }
    .m-POST { color: var(--post-fg); background: var(--post-bg); border-color: var(--post-bd); }
    .m-PUT, .m-PATCH { color: var(--put-fg); background: var(--put-bg); border-color: var(--put-bd); }
    .m-DELETE { color: var(--del-fg); background: var(--del-bg); border-color: var(--del-bd); }
    .ep-path {
      font-family: var(--mono);
      font-size: 13px;
      font-weight: 600;
      color: var(--ink);
      word-break: break-word;
    }
    .ep-desc {
      font-size: 13px;
      color: var(--ink-secondary);
      flex: 1 1 240px;
      min-width: 0;
    }
    .ep-body {
      border-top: 1px solid var(--border);
      padding: 14px 16px 16px;
      background: #fcfbf9;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .param-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
      gap: 10px;
    }
    textarea.input-mono {
      min-height: 112px;
      resize: vertical;
      line-height: 1.45;
    }
    .action-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .response-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface);
      overflow: hidden;
    }
    .response-head {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-subtle);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      font-family: var(--mono);
    }
    .status-ok { color: var(--ok-fg); background: var(--ok-bg); border-color: var(--ok-bd); }
    .status-err { color: var(--err-fg); background: var(--err-bg); border-color: var(--err-bd); }
    pre.code-out {
      margin: 0;
      padding: 12px;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.45;
      overflow-x: auto;
      max-height: 360px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .empty-state {
      padding: 28px;
      text-align: center;
      color: var(--ink-muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      font-size: 14px;
    }
    .meta-note {
      font-size: 12px;
      color: var(--ink-muted);
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <span class="brand-mark">A</span>
        <span class="brand-title">Archway CRM API</span>
        <span class="pill pill-teal" id="spec-version">OpenAPI 3.1</span>
        <span class="pill" id="endpoint-count">Loading</span>
      </div>
      <div class="topbar-links">
        <a class="topbar-link" id="raw-spec-link" href="/v1/openapi.json" target="_blank" rel="noopener">openapi.json</a>
        <a class="topbar-link" href="https://crm.archwayai.com" target="_blank" rel="noopener">Workspace</a>
      </div>
    </div>
  </header>

  <div class="shell">
    <aside class="sidebar">
      <section class="panel">
        <h2 class="panel-title">Filter endpoints</h2>
        <input class="input" id="search-input" type="search" placeholder="Search path, tag, or summary" autocomplete="off" />
      </section>
      <section class="panel">
        <h2 class="panel-title">Categories</h2>
        <div class="tag-list" id="tag-list"></div>
      </section>
      <section class="panel">
        <h2 class="panel-title">Authentication</h2>
        <p class="meta-note" style="margin:0;">
          Tokens stay in page memory only. Supports Console OIDC JWTs, standalone operator tokens, and org-scoped agent keys (<code>acrm_ag.&lt;org&gt;.&lt;hex&gt;</code>).
        </p>
      </section>
    </aside>

    <main class="main">
      <section class="hero">
        <h1 id="spec-title">Archway CRM API Explorer</h1>
        <p id="spec-summary">Loading OpenAPI 3.1 schema from the live control plane.</p>
        <div class="auth-grid">
          <div>
            <label class="field-label" for="auth-token">Bearer token (memory only)</label>
            <input class="input input-mono" id="auth-token" type="password" placeholder="acrm_ag.org_demo.<hex> or Bearer token" autocomplete="off" />
          </div>
          <div>
            <label class="field-label" for="auth-org">Org ID header (optional)</label>
            <input class="input input-mono" id="auth-org" type="text" placeholder="org_demo" autocomplete="off" />
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <button class="btn" id="toggle-token" type="button">Show</button>
            <button class="btn" id="clear-auth" type="button">Clear</button>
          </div>
        </div>
        <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <span class="pill" id="auth-status">Unauthenticated (public endpoints ready)</span>
          <span class="meta-note" id="server-origin"></span>
        </div>
      </section>

      <section class="endpoints" id="endpoints"></section>
    </main>
  </div>

  <script>
    (function () {
      const SPEC_PATH = ${safeSpecPath};
      const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

      const state = {
        spec: null,
        operations: [],
        activeTag: 'All',
        query: '',
        token: '',
        orgId: '',
      };

      function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (v == null) continue;
            if (k === 'className') node.className = v;
            else if (k === 'text') node.textContent = String(v);
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
            else node.setAttribute(k, String(v));
          }
        }
        if (children) {
          for (const child of children) {
            if (child == null) continue;
            node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
          }
        }
        return node;
      }

      function defaultBodyFor(path, op) {
        if (path === '/v1/mcp') {
          return JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null, 2);
        }
        if (path === '/v1/search/hybrid') {
          return JSON.stringify({ query: 'Northstar', limit: 5 }, null, 2);
        }
        if (path === '/v1/agents/eval') {
          return JSON.stringify({ mode: 'deterministic' }, null, 2);
        }
        if (path === '/v1/agents/simulate') {
          return JSON.stringify({ kind: 'stage_move', deal_id: '00000000-0000-0000-0000-000000000001', target_stage: 'negotiation' }, null, 2);
        }
        if (path === '/v1/quotes/price-preview') {
          return JSON.stringify({ currency: 'USD', lines: [{ sku: 'SKU-ROAST-48', quantity: 10 }] }, null, 2);
        }
        const schema = op && op.requestBody && op.requestBody.content && op.requestBody.content['application/json'] && op.requestBody.content['application/json'].schema;
        if (schema && Array.isArray(schema.required) && schema.required.length > 0) {
          const obj = {};
          for (const key of schema.required) obj[key] = '';
          return JSON.stringify(obj, null, 2);
        }
        return '{}';
      }

      function updateAuthStatus() {
        const badge = document.getElementById('auth-status');
        if (!state.token) {
          badge.className = 'pill';
          badge.textContent = 'Unauthenticated (public endpoints ready)';
        } else if (state.token.startsWith('acrm_ag.')) {
          badge.className = 'pill pill-teal';
          badge.textContent = 'Scoped agent key active';
        } else {
          badge.className = 'pill pill-teal';
          badge.textContent = 'Bearer token active';
        }
      }

      function buildResolvedUrl(op, paramValues) {
        let resolvedPath = op.path;
        const queryParams = new URLSearchParams();
        for (const p of op.parameters) {
          const raw = (paramValues[p.name] || '').trim();
          if (p.in === 'path') {
            resolvedPath = resolvedPath.replace('{' + p.name + '}', encodeURIComponent(raw || ':' + p.name));
          } else if (p.in === 'query' && raw) {
            queryParams.set(p.name, raw);
          }
        }
        const qs = queryParams.toString();
        return window.location.origin + resolvedPath + (qs ? '?' + qs : '');
      }

      function buildCurl(op, url, bodyText) {
        const lines = ['curl -X ' + op.method + ' ' + JSON.stringify(url)];
        if (op.requiresAuth || state.token) {
          lines.push('  -H ' + JSON.stringify('Authorization: Bearer ' + (state.token ? '<TOKEN>' : '$ARCHWAY_CRM_TOKEN')));
        }
        if (state.orgId) {
          lines.push('  -H ' + JSON.stringify('x-archway-org-id: ' + state.orgId));
        }
        if (op.hasBody) {
          lines.push('  -H "Content-Type: application/json"');
          lines.push("  -d '" + bodyText.replace(/'/g, "'\\\\''") + "'");
        }
        return lines.join(' \\\\\\n');
      }

      function renderTags() {
        const container = document.getElementById('tag-list');
        container.textContent = '';
        const counts = new Map();
        for (const op of state.operations) {
          counts.set(op.tag, (counts.get(op.tag) || 0) + 1);
        }
        const entries = [['All', state.operations.length], ...Array.from(counts.entries())];
        for (const [tag, count] of entries) {
          const btn = el('button', {
            type: 'button',
            className: 'tag-btn' + (state.activeTag === tag ? ' active' : ''),
            onClick: () => {
              state.activeTag = tag;
              renderTags();
              renderEndpoints();
            },
          }, [
            el('span', { text: tag }),
            el('span', { className: 'tag-count', text: count }),
          ]);
          container.appendChild(btn);
        }
      }

      function renderEndpoints() {
        const root = document.getElementById('endpoints');
        root.textContent = '';
        const q = state.query.trim().toLowerCase();
        const filtered = state.operations.filter((op) => {
          if (state.activeTag !== 'All' && op.tag !== state.activeTag) return false;
          if (!q) return true;
          return (
            op.path.toLowerCase().includes(q) ||
            op.method.toLowerCase().includes(q) ||
            op.summary.toLowerCase().includes(q) ||
            op.tag.toLowerCase().includes(q)
          );
        });

        if (filtered.length === 0) {
          root.appendChild(el('div', { className: 'empty-state', text: 'No endpoints match this filter.' }));
          return;
        }

        filtered.forEach((op, idx) => {
          const details = el('details', { className: 'ep-card' });
          if (idx === 0 && !q && state.activeTag === 'All') {
            details.setAttribute('open', '');
          }

          const summary = el('summary', { className: 'ep-summary' }, [
            el('span', { className: 'method m-' + op.method, text: op.method }),
            el('span', { className: 'ep-path', text: op.path }),
            el('span', { className: 'ep-desc', text: op.summary }),
            el('span', { className: op.requiresAuth ? 'pill' : 'pill pill-teal', text: op.requiresAuth ? 'Bearer' : 'Public' }),
            el('span', { className: 'pill', text: op.tag }),
          ]);
          details.appendChild(summary);

          const body = el('div', { className: 'ep-body' });
          const paramValues = {};

          if (op.parameters.length > 0) {
            const pGrid = el('div', { className: 'param-grid' });
            for (const p of op.parameters) {
              const initial = p.schema && p.schema.example != null
                ? String(p.schema.example)
                : p.schema && p.schema.default != null
                  ? String(p.schema.default)
                  : '';
              paramValues[p.name] = initial;
              const inp = el('input', {
                className: 'input input-mono',
                type: 'text',
                value: initial,
                placeholder: (p.in === 'path' ? 'path param' : 'query param') + (p.required ? ' (required)' : ''),
                onInput: (e) => { paramValues[p.name] = e.target.value; },
              });
              pGrid.appendChild(el('div', null, [
                el('label', { className: 'field-label', text: p.name + ' (' + p.in + (p.required ? ', required' : '') + ')' }),
                inp,
              ]));
            }
            body.appendChild(pGrid);
          }

          let bodyTextarea = null;
          if (op.hasBody) {
            bodyTextarea = el('textarea', { className: 'input input-mono', spellcheck: 'false' });
            bodyTextarea.value = defaultBodyFor(op.path, op.raw);
            body.appendChild(el('div', null, [
              el('label', { className: 'field-label', text: 'JSON request body' }),
              bodyTextarea,
            ]));
          }

          const responseSlot = el('div');

          const tryBtn = el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Try it',
            onClick: async () => {
              const url = buildResolvedUrl(op, paramValues);
              const headers = {};
              if (state.token) headers['authorization'] = 'Bearer ' + state.token;
              if (state.orgId) headers['x-archway-org-id'] = state.orgId;
              const init = { method: op.method, headers };
              if (op.hasBody && bodyTextarea) {
                headers['content-type'] = 'application/json';
                init.body = bodyTextarea.value;
              }
              tryBtn.disabled = true;
              tryBtn.textContent = 'Running...';
              const started = performance.now();
              try {
                const res = await fetch(url, init);
                const elapsed = Math.round(performance.now() - started);
                const ct = res.headers.get('content-type') || '';
                const text = await res.text();
                let formatted = text;
                if (ct.includes('json')) {
                  try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch {}
                }
                responseSlot.textContent = '';
                responseSlot.appendChild(el('div', { className: 'response-box' }, [
                  el('div', { className: 'response-head' }, [
                    el('span', { className: 'pill ' + (res.ok ? 'status-ok' : 'status-err'), text: res.status + ' ' + (res.statusText || '') }),
                    el('span', { text: elapsed + ' ms' }),
                  ]),
                  el('pre', { className: 'code-out', text: formatted || '(empty response)' }),
                ]));
              } catch (err) {
                responseSlot.textContent = '';
                responseSlot.appendChild(el('div', { className: 'response-box' }, [
                  el('div', { className: 'response-head' }, [
                    el('span', { className: 'pill status-err', text: 'Network error' }),
                  ]),
                  el('pre', { className: 'code-out', text: err && err.message ? err.message : String(err) }),
                ]));
              } finally {
                tryBtn.disabled = false;
                tryBtn.textContent = 'Try it';
              }
            },
          });

          const curlBtn = el('button', {
            type: 'button',
            className: 'btn btn-sm',
            text: 'Copy curl',
            onClick: async () => {
              const url = buildResolvedUrl(op, paramValues);
              const cmd = buildCurl(op, url, bodyTextarea ? bodyTextarea.value : '{}');
              try {
                await navigator.clipboard.writeText(cmd);
                curlBtn.textContent = 'Copied';
                setTimeout(() => { curlBtn.textContent = 'Copy curl'; }, 1400);
              } catch {
                responseSlot.textContent = '';
                responseSlot.appendChild(el('div', { className: 'response-box' }, [
                  el('div', { className: 'response-head' }, [el('span', { text: 'curl command' })]),
                  el('pre', { className: 'code-out', text: cmd }),
                ]));
              }
            },
          });

          body.appendChild(el('div', { className: 'action-row' }, [tryBtn, curlBtn]));
          body.appendChild(responseSlot);
          details.appendChild(body);
          root.appendChild(details);
        });
      }

      async function boot() {
        document.getElementById('raw-spec-link').setAttribute('href', SPEC_PATH);
        document.getElementById('server-origin').textContent = 'Target origin: ' + window.location.origin;

        document.getElementById('search-input').addEventListener('input', (e) => {
          state.query = e.target.value;
          renderEndpoints();
        });
        document.getElementById('auth-token').addEventListener('input', (e) => {
          state.token = e.target.value.trim();
          updateAuthStatus();
        });
        document.getElementById('auth-org').addEventListener('input', (e) => {
          state.orgId = e.target.value.trim();
        });
        document.getElementById('toggle-token').addEventListener('click', (e) => {
          const inp = document.getElementById('auth-token');
          const showing = inp.type === 'text';
          inp.type = showing ? 'password' : 'text';
          e.target.textContent = showing ? 'Show' : 'Hide';
        });
        document.getElementById('clear-auth').addEventListener('click', () => {
          state.token = '';
          state.orgId = '';
          document.getElementById('auth-token').value = '';
          document.getElementById('auth-org').value = '';
          updateAuthStatus();
        });

        try {
          const res = await fetch(SPEC_PATH);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const spec = await res.json();
          state.spec = spec;

          const info = spec.info || {};
          document.getElementById('spec-title').textContent = info.title || 'Archway CRM API';
          document.getElementById('spec-summary').textContent = info.summary || '';
          document.getElementById('spec-version').textContent = 'v' + (info.version || '0.0.0') + ' OpenAPI ' + (spec.openapi || '3.1');

          const ops = [];
          const paths = spec.paths || {};
          for (const [path, methods] of Object.entries(paths)) {
            if (!methods || typeof methods !== 'object') continue;
            for (const m of METHOD_ORDER) {
              const op = methods[m.toLowerCase()];
              if (!op) continue;
              ops.push({
                method: m,
                path,
                tag: Array.isArray(op.tags) && op.tags[0] ? String(op.tags[0]) : 'General',
                summary: String(op.summary || ''),
                requiresAuth: Array.isArray(op.security) && op.security.length > 0,
                parameters: Array.isArray(op.parameters) ? op.parameters : [],
                hasBody: m === 'POST' || m === 'PUT' || m === 'PATCH',
                raw: op,
              });
            }
          }
          state.operations = ops;
          document.getElementById('endpoint-count').textContent = ops.length + ' operations';
          renderTags();
          renderEndpoints();
        } catch (err) {
          const root = document.getElementById('endpoints');
          root.textContent = '';
          root.appendChild(el('div', {
            className: 'empty-state',
            text: 'Failed to load ' + SPEC_PATH + ': ' + (err && err.message ? err.message : String(err)),
          }));
        }
      }

      boot();
    })();
  </script>
</body>
</html>`;
}
