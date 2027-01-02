import {publicGovernanceData} from '@/lib/governance-bootstrap';
import { NextRequest, NextResponse } from 'next/server';
import {
  CsvMalformedError,
  gtmConfigBundleSchema,
  slugSchema,
  dealOutcomeReturnStrokeSchema,
  gtmCaptureRequestSchema,
  gtmOriginBucketSchema,
  parseCsvRecords,
  parseIncumbentCrmExport,
  parseNaturalLanguageFilter,
} from '@archwayai/crm-contracts';
import {
  getCookieNames,
  readConsoleConfig,
  readConsoleSessionFromCookie,
} from '@/lib/console-session';
import {
  isSecureStandaloneRequest,
  readStandaloneSessionFromCookies,
} from '@/lib/standalone-session';
import { getPreviewWarrants, invalidateServerReadCaches } from '@/lib/crm-api';
import {
  DEMO_COMPANIES,
  DEMO_CUSTOM_CONTRACTS,
  DEMO_DEALS,
  DEMO_METADATA,
  DEMO_OWNERS,
  DEMO_PEOPLE,
  getDemoPipelineBoard,
  getDemoRecordContext,
} from '@/lib/demo-data';
import {
  getPreviewCatalogBootstrap,
  getPreviewDeliveryHealthSnapshot,
  getPreviewGovernanceBootstrap,
  DEMO_INBOX_THREADS,
  getPreviewInboxBootstrap,
  getPreviewReportsBootstrap,
} from '@/lib/preview-bootstraps';
import { formatCurrencyCents, formatHumanLabel, recordDisplayTitle } from '@/lib/format';
import { getCurrentQuarter } from '@/lib/quarters';
import { evaluateRecordAgainstAst } from '@/lib/directory-filter-ast';
import { buildFilteredDirectoryCsv, type DirectoryCsvColumn } from '@/lib/directory-inline-csv';

export const dynamic = 'force-dynamic';

function getUpstreamConfig() {
  return {
    baseUrl: (process.env.CRM_API_URL ?? '').trim().replace(/\/+$/, ''),
    token: process.env.ARCHWAY_CRM_TOKEN ?? 'dev_crm_token',
    orgId: process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo',
    actorId: process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator',
  };
}

function evalPreviewFilter(rows: Array<Record<string, unknown>>, node: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!node) return rows;
  const match = (row: Record<string, unknown>, n: Record<string, unknown>): boolean => {
    const op = String(n.op ?? '');
    if (op === 'and' && Array.isArray(n.children)) return n.children.every((c) => match(row, c as Record<string, unknown>));
    if (op === 'or' && Array.isArray(n.children)) return n.children.some((c) => match(row, c as Record<string, unknown>));
    if (op === 'not' && n.child) return !match(row, n.child as Record<string, unknown>);
    const field = String(n.field ?? '');
    const nested = (row.values_json as Record<string, unknown> | undefined) ?? {};
    const val = field in row ? row[field] : nested[field];
    const target = n.value;
    if (op === 'eq') return String(val ?? '').toLowerCase() === String(target ?? '').toLowerCase();
    if (op === 'neq') return String(val ?? '').toLowerCase() !== String(target ?? '').toLowerCase();
    if (op === 'gt') return Number(val) > Number(target);
    if (op === 'gte') return typeof target === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(target) ? String(val ?? '') >= target : Number(val) >= Number(target);
    if (op === 'lt') return Number(val) < Number(target);
    if (op === 'lte') return typeof target === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(target) ? String(val ?? '') <= target : Number(val) <= Number(target);
    if (op === 'contains') return String(val ?? '').toLowerCase().includes(String(target ?? '').toLowerCase());
    if (op === 'is_null') return val === null || val === undefined || val === '';
    if (op === 'is_not_null') return val !== null && val !== undefined && val !== '';
    return true;
  };
  return rows.filter((r) => match(r, node));
}

function previewError(status: number, code: string, message: string) {
  return NextResponse.json({ ok: false, previewMode: true, error: { code, message } }, { status });
}

async function handleProxy(req: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const joined = path.join('/');
  const { baseUrl, token, orgId, actorId } = getUpstreamConfig();
  const bodyText = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();

  if (baseUrl && process.env.ARCHWAY_PREVIEW_MODE !== '1') {
    const authHeaders: Record<string, string> = {};
    const allowStandaloneFallback = process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1';
    const allowUnauthenticatedLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL === '1';
    let consoleConfigured = false;
    let consoleAccessToken: string | null = null;
    try {
      const cfg = readConsoleConfig();
      if (cfg) {
        consoleConfigured = true;
        const rawCookie = req.cookies.get(getCookieNames(cfg).sessionCookie)?.value;
        const session = await readConsoleSessionFromCookie(rawCookie, cfg);
        consoleAccessToken = session?.accessToken ?? null;
      }
    } catch {
      consoleConfigured = true;
    }

    if (consoleAccessToken) {
      authHeaders.authorization = `Bearer ${consoleAccessToken}`;
      authHeaders['x-archway-channel'] = 'in_app';
    } else if (consoleConfigured && !allowStandaloneFallback) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: 'AUTH_REQUIRED',
            message: 'Sign in with Archway Console to access this workspace.',
          },
        },
        { status: 401 },
      );
    } else {
      const secure = isSecureStandaloneRequest({
        url: req.nextUrl?.href ?? req.url,
        forwardedProto: req.headers.get('x-forwarded-proto'),
      });
      const standaloneSession = readStandaloneSessionFromCookies(
        (name) => req.cookies.get(name)?.value,
        { secure },
      );
      if (standaloneSession) {
        authHeaders.authorization = `Bearer ${standaloneSession.token}`;
        authHeaders['x-archway-channel'] = 'in_app';
      } else if (allowUnauthenticatedLocal) {
        authHeaders.authorization = `Bearer ${token}`;
        authHeaders['x-archway-org-id'] = orgId;
        authHeaders['x-archway-actor-id'] = actorId;
        authHeaders['x-archway-role'] = 'admin';
        authHeaders['x-archway-channel'] = 'in_app';
      } else {
        return NextResponse.json(
          {
            ok: false,
            error: {
              code: 'AUTH_REQUIRED',
              message: 'Sign in to access this workspace.',
            },
          },
          { status: 401 },
        );
      }
    }

    const isSseStream =
      (joined === 'events/stream' && req.method === 'GET') ||
      (joined === 'agent/ask/stream' && req.method === 'POST');
    const forwardedHeaders: Record<string, string> = {};
    for (const headerName of ['idempotency-key', 'x-idempotency-key', 'if-match', 'x-archway-warrant'] as const) {
      const value = req.headers.get(headerName);
      if (value && value.trim()) {
        forwardedHeaders[headerName] = value.trim();
      }
    }
    try {
      const qs = req.nextUrl.search;
      const upstream = await fetch(`${baseUrl}/v1/${joined}${qs}`, {
        method: req.method,
        body: bodyText,
        cache: 'no-store',
        signal: isSseStream ? req.signal : undefined,
        headers: {
          ...(isSseStream
            ? {
                accept: 'text/event-stream',
                ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
              }
            : { 'content-type': 'application/json' }),
          ...forwardedHeaders,
          ...authHeaders,
        },
      });
      if (
        (isSseStream || upstream.headers.get('content-type')?.includes('text/event-stream')) &&
        upstream.ok &&
        upstream.body
      ) {
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          },
        });
      }
      const ct = upstream.headers.get('content-type') ?? 'application/json';
      if (ct.includes('text/csv') && upstream.ok && upstream.body) {
        const csvHeaders: Record<string, string> = {
          'content-type': ct,
          'cache-control': upstream.headers.get('cache-control') ?? 'no-store',
          'x-content-type-options': 'nosniff',
        };
        for (const h of [
          'content-disposition',
          'x-export-truncated',
          'x-export-row-count',
          'x-export-limit-rows',
          'x-export-limit-bytes',
        ] as const) {
          const val = upstream.headers.get(h);
          if (val) csvHeaders[h] = val;
        }
        return new Response(upstream.body, { status: upstream.status, headers: csvHeaders });
      }
      const isBinary =
        ct.includes('application/pdf') ||
        ct.includes('application/octet-stream') ||
        ct.startsWith('image/') ||
        ct.includes('openxmlformats');
      if (isBinary) {
        const bytes = await upstream.arrayBuffer();
        const passthroughHeaders: Record<string, string> = {
          'content-type': ct,
          'x-content-type-options': 'nosniff',
        };
        const disp = upstream.headers.get('content-disposition');
        if (disp) passthroughHeaders['content-disposition'] = disp;
        return new NextResponse(bytes, { status: upstream.status, headers: passthroughHeaders });
      }
      const text = await upstream.text();
      const isReadOnlyPost =
        req.method === 'POST' &&
        (joined.endsWith('/query') ||
          joined.endsWith('/export.csv') ||
          joined === 'cadences/preview-batch' ||
          joined === 'nl-filter' ||
          joined === 'search/hybrid' ||
          joined === 'quotes/price-preview' ||
          joined === 'agents/simulate');
      if (upstream.ok && req.method !== 'GET' && req.method !== 'HEAD' && !isReadOnlyPost) {
        invalidateServerReadCaches();
      }
      if (joined === 'governance/bootstrap' && upstream.ok) {
        return NextResponse.json(publicGovernanceData(JSON.parse(text)), {headers:{'Cache-Control':'no-store'}});
      }
      return new NextResponse(text, {
        status: upstream.status,
        headers: { 'content-type': ct,
          ...(upstream.status === 429 ? { 'Retry-After': upstream.headers.get('Retry-After') ?? '60' } : {}),
          ...(joined==='webhooks/transcripts/config' || joined === 'bulk/csv/manifests' || joined.startsWith('bulk/csv/manifests/') || joined === 'migrations/jobs' || joined.startsWith('migrations/jobs/') || joined === 'warrants' || joined.startsWith('warrants/') || joined.startsWith('ops/delivery-health') || joined === 'subscriptions' || joined.startsWith('subscriptions/') || joined === 'analytics/saas-metrics' || /^mailboxes\/[^/]+\/(?:backfill(?:\/|$)|verify-reply-routing$|reply-routing-status$)/.test(joined) || joined === 'lists' || joined.startsWith('lists/') || joined === 'records/merges' || joined.startsWith('records/merges/')
            ? {'Cache-Control':'no-store'}
            : {}) },
      });
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'CRM API is unavailable. Check the record before retrying.',
          },
        },
        { status: 503 },
      );
    }
  }

  // Preview SSE handshake when no API is configured
  if (joined === 'events/stream' && req.method === 'GET') {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: ready\ndata: ${JSON.stringify({
              org_id: 'preview',
              mode: 'preview',
              connected_at: new Date().toISOString(),
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
      },
    });
  }

  // Deterministic preview handlers so interactive UI works cleanly even without live API
  const parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

  if (joined === 'metadata' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, ...DEMO_METADATA });
  }

  if (joined === 'tasks' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, task: { ...parsedBody, id: crypto.randomUUID(), status: 'open' } }, { status: 201 });
  }
  if (/^tasks\/[^/]+$/.test(joined) && req.method === 'PATCH') {
    return NextResponse.json({ ok: true, previewMode: true, task: { ...parsedBody, id: path[1] } });
  }
  if (joined === 'activities' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, activity: {
      ...parsedBody, id: crypto.randomUUID(), actor_kind: 'person', actor_id: actorId, occurred_at: new Date().toISOString(),
    } }, { status: 201 });
  }

  const createRecordMatch = joined.match(/^objects\/([a-z0-9_]+)\/records$/);
  if (createRecordMatch && req.method === 'POST') {
    const slug = createRecordMatch[1]!;
    const now = new Date().toISOString();
    const record: Record<string, unknown> = {
      id: `preview-${slug}-${Date.now()}`,
      created_at: now,
      updated_at: now,
      owner_id: 'operator',
      ...parsedBody,
    };
    return NextResponse.json({ ok: true, previewMode: true, record }, { status: 201 });
  }

  if (joined === 'nl-filter' && req.method === 'POST') {
    const slug = String(parsedBody.object_slug ?? 'deal');
    const obj = DEMO_METADATA.objects.find((o) => o.slug === slug);
    const compiled = parseNaturalLanguageFilter(slug, String(parsedBody.query ?? ''), {
      customFields: (obj?.fields as Array<{ slug: string; label: string; field_type: string }>) ?? [],
    });
    return NextResponse.json({ ok: true, previewMode: true, ...compiled });
  }

  const queryMatch = joined.match(/^objects\/([a-z0-9_]+)\/query$/);
  if (queryMatch && req.method === 'POST') {
    const slug = queryMatch[1]!;
    const base =
      slug === 'company'
        ? DEMO_COMPANIES
        : slug === 'person'
          ? DEMO_PEOPLE
          : slug === 'deal'
            ? DEMO_DEALS
            : DEMO_CUSTOM_CONTRACTS;
    const rows = evalPreviewFilter(base, (parsedBody.filter as Record<string, unknown> | null) ?? null);
    return NextResponse.json({ ok: true, previewMode: true, rows, nextCursor: null });
  }

  const exportCsvMatch = joined.match(/^objects\/([a-z0-9_]+)\/export\.csv$/);
  if (exportCsvMatch && req.method === 'POST') {
    const slug = exportCsvMatch[1]!;
    const base: Array<Record<string, unknown>> =
      slug === 'company'
        ? DEMO_COMPANIES
        : slug === 'person'
          ? DEMO_PEOPLE
          : slug === 'deal'
            ? DEMO_DEALS
            : DEMO_CUSTOM_CONTRACTS;
    const objMeta = DEMO_METADATA.objects.find((o) => o.slug === slug);
    const customFields = (objMeta?.fields as Array<{ slug: string; label: string; field_type: string }> | undefined) ?? [];

    const filterParts: Array<Record<string, unknown>> = [];
    if (parsedBody.filter && typeof parsedBody.filter === 'object') {
      filterParts.push(parsedBody.filter as Record<string, unknown>);
    }
    const rawSearch = typeof parsedBody.search === 'string' ? parsedBody.search.trim() : '';
    let sortSpec =
      parsedBody.sort && typeof parsedBody.sort === 'object'
        ? (parsedBody.sort as { field?: string; dir?: 'asc' | 'desc' })
        : null;
    if (rawSearch) {
      const compiled = parseNaturalLanguageFilter(slug, rawSearch, { customFields });
      if (compiled.filter) filterParts.push(compiled.filter as unknown as Record<string, unknown>);
      if (!sortSpec && compiled.sort) sortSpec = compiled.sort;
    }
    const effectiveFilter =
      filterParts.length === 0
        ? null
        : filterParts.length === 1
          ? filterParts[0]!
          : { op: 'and', children: filterParts };

    let matched = effectiveFilter
      ? base.filter((row) => evaluateRecordAgainstAst(row, effectiveFilter as Parameters<typeof evaluateRecordAgainstAst>[1]))
      : [...base];

    if (sortSpec?.field) {
      const field = sortSpec.field;
      const dir = sortSpec.dir === 'asc' ? 1 : -1;
      matched = [...matched].sort((a, b) => {
        const av = a[field] ?? (a.values_json as Record<string, unknown> | undefined)?.[field];
        const bv = b[field] ?? (b.values_json as Record<string, unknown> | undefined)?.[field];
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
      });
    }

    const rawMaxRows = Number(parsedBody.max_rows ?? 10_000);
    const maxRows = Number.isInteger(rawMaxRows) && rawMaxRows >= 1 ? Math.min(rawMaxRows, 50_000) : 10_000;
    const truncated = matched.length > maxRows;
    const exportedRows = matched.slice(0, maxRows);

    const defaultCols: DirectoryCsvColumn[] =
      slug === 'company'
        ? [
            { key: 'id', label: 'id' },
            { key: 'name', label: 'name' },
            { key: 'domain_norm', label: 'domain_norm' },
            { key: 'industry', label: 'industry' },
            { key: 'arr_cents', label: 'arr_cents', money: true },
            { key: 'lifecycle_stage', label: 'lifecycle_stage' },
            { key: 'owner_id', label: 'owner_id' },
          ]
        : slug === 'person'
          ? [
              { key: 'id', label: 'id' },
              { key: 'first_name', label: 'first_name' },
              { key: 'last_name', label: 'last_name' },
              { key: 'primary_email_norm', label: 'primary_email_norm' },
              { key: 'title', label: 'title' },
              { key: 'owner_id', label: 'owner_id' },
            ]
          : slug === 'deal'
            ? [
                { key: 'id', label: 'id' },
                { key: 'title', label: 'title' },
                { key: 'stage_slug', label: 'stage_slug' },
                { key: 'status', label: 'status' },
                { key: 'amount_cents', label: 'amount_cents', money: true },
                { key: 'close_date', label: 'close_date' },
                { key: 'owner_id', label: 'owner_id' },
              ]
            : [
                { key: 'id', label: 'id' },
                { key: 'display_name', label: 'display_name' },
                ...customFields.map((f) => ({
                  key: `custom:${f.slug}`,
                  label: f.slug,
                  money: f.field_type === 'money',
                })),
                { key: 'owner_id', label: 'owner_id' },
              ];

    const cols: DirectoryCsvColumn[] = Array.isArray(parsedBody.columns) && parsedBody.columns.length > 0
      ? (parsedBody.columns as Array<string | { key: string; label?: string; money?: boolean }>).map((item) =>
          typeof item === 'string'
            ? { key: item, label: item, money: item.endsWith('_cents') }
            : { key: item.key, label: item.label ?? item.key, money: item.money ?? item.key.endsWith('_cents') },
        )
      : defaultCols;

    const csvText = buildFilteredDirectoryCsv(slug, exportedRows, cols, {
      bom: parsedBody.bom === true,
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(csvText));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${slug}-export.csv"`,
        'x-export-truncated': truncated ? 'true' : 'false',
        'x-export-row-count': String(exportedRows.length),
        'x-export-limit-rows': String(maxRows),
        'x-export-limit-bytes': String(25 * 1024 * 1024),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (joined === 'import/migrate' && req.method === 'POST') {
    const allowedSources = new Set(['salesforce', 'hubspot', 'folk', 'attio', 'apollo']);
    const rawSource = String(parsedBody.source ?? '');
    if (!allowedSources.has(rawSource)) {
      return previewError(400, 'INVALID_SOURCE', `Unsupported migration source "${rawSource}"`);
    }
    const rawNumberFormat =
      parsedBody.number_format === undefined || parsedBody.number_format === null || parsedBody.number_format === ''
        ? 'auto'
        : String(parsedBody.number_format);
    if (rawNumberFormat !== 'auto' && rawNumberFormat !== 'us' && rawNumberFormat !== 'eu') {
      return previewError(400, 'INVALID_NUMBER_FORMAT', `Unsupported number_format "${rawNumberFormat}"`);
    }
    const rawDateFormat =
      parsedBody.date_format === undefined || parsedBody.date_format === null || parsedBody.date_format === ''
        ? 'auto'
        : String(parsedBody.date_format);
    if (rawDateFormat !== 'auto' && rawDateFormat !== 'iso' && rawDateFormat !== 'mdy' && rawDateFormat !== 'dmy') {
      return previewError(400, 'INVALID_DATE_FORMAT', `Unsupported date_format "${rawDateFormat}"`);
    }
    const source = rawSource as Parameters<typeof parseIncumbentCrmExport>[0];
    const numberFormat = rawNumberFormat as 'auto' | 'us' | 'eu';
    const dateFormat = rawDateFormat as 'auto' | 'iso' | 'mdy' | 'dmy';
    const defaultPipelineSlug =
      typeof parsedBody.default_pipeline_slug === 'string' && parsedBody.default_pipeline_slug.trim()
        ? parsedBody.default_pipeline_slug.trim()
        : undefined;
    let parsedMigration: ReturnType<typeof parseIncumbentCrmExport>;
    try {
      parsedMigration = parseIncumbentCrmExport(
        source,
        {
          companiesCsv: String(parsedBody.companies_csv ?? ''),
          peopleCsv: String(parsedBody.people_csv ?? ''),
          dealsCsv: String(parsedBody.deals_csv ?? ''),
        },
        { numberFormat, dateFormat, defaultPipelineSlug },
      );
    } catch (err) {
      if (err instanceof CsvMalformedError) {
        return previewError(422, 'MALFORMED_CSV', err.message);
      }
      throw err;
    }
    const {
      companies,
      people,
      deals,
      listAssignments,
      won_revenue_by_quarter,
      unattributed_won_cents,
      conflicts,
      warnings,
    } = parsedMigration;

    const existingCompanyDomains = new Set(
      DEMO_COMPANIES.map((c) => String(c.domain_norm ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingCompanyNames = new Set(
      DEMO_COMPANIES.map((c) => String(c.name ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingPersonEmails = new Set(
      DEMO_PEOPLE.map((p) => String(p.primary_email_norm ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingDealTitles = new Set(
      DEMO_DEALS.map((d) => String(d.title ?? '').trim().toLowerCase()).filter(Boolean),
    );

    let companiesCreate = 0;
    let companiesUpdate = 0;
    for (const c of companies) {
      const dom = String(c.domain_norm ?? '').trim().toLowerCase();
      const name = String(c.name ?? '').trim().toLowerCase();
      if ((dom && existingCompanyDomains.has(dom)) || (!dom && name && existingCompanyNames.has(name))) {
        companiesUpdate += 1;
      } else {
        companiesCreate += 1;
      }
    }

    let peopleCreate = 0;
    let peopleUpdate = 0;
    let suppressedContacts = 0;
    for (const p of people) {
      const email = String(p.primary_email_norm ?? '').trim().toLowerCase();
      if (email && existingPersonEmails.has(email)) {
        peopleUpdate += 1;
      } else {
        peopleCreate += 1;
      }
      if (p.consent_state === 'withdrawn') {
        suppressedContacts += 1;
      }
    }

    let dealsCreate = 0;
    let dealsUpdate = 0;
    const totalDealAmountByCurrency: Record<string, number> = {};
    for (const d of deals) {
      const title = String(d.title ?? '').trim().toLowerCase();
      if (title && existingDealTitles.has(title)) {
        dealsUpdate += 1;
      } else {
        dealsCreate += 1;
      }
      const ccy = typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
      const cents =
        typeof d.amount_cents === 'number' && Number.isFinite(d.amount_cents) ? Math.round(d.amount_cents) : 0;
      totalDealAmountByCurrency[ccy] = (totalDealAmountByCurrency[ccy] ?? 0) + cents;
    }

    const plannedListSlugs = new Set<string>();
    const plannedMemberships = new Set<string>();
    for (const assign of listAssignments) {
      plannedListSlugs.add(assign.listSlug);
      plannedMemberships.add(`${assign.listSlug}:${assign.email.toLowerCase()}`);
    }

    const dryRun = Boolean(parsedBody.dry_run);
    const wouldCreate = { companies: companiesCreate, people: peopleCreate, deals: dealsCreate };
    const wouldUpdate = { companies: companiesUpdate, people: peopleUpdate, deals: dealsUpdate };
    const importBatchId = `mig_preview_${crypto.randomUUID().slice(0, 8)}`;

    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        source,
        dry_run: dryRun,
        import_batch_id: importBatchId,
        imported: dryRun
          ? { companies: 0, people: 0, deals: 0, lists: 0, listEntries: 0 }
          : {
              companies: companies.length,
              people: people.length,
              deals: deals.length,
              lists: plannedListSlugs.size,
              listEntries: plannedMemberships.size,
            },
        would_create: wouldCreate,
        would_update: wouldUpdate,
        ...(dryRun
          ? {
              lists_planned: plannedListSlugs.size,
              list_memberships_planned: plannedMemberships.size,
            }
          : { created: wouldCreate, updated: wouldUpdate }),
        conflicts,
        suppressed_contacts: suppressedContacts,
        total_deal_amount_by_currency: totalDealAmountByCurrency,
        won_revenue_by_quarter,
        unattributed_won_cents,
        warnings,
      },
      { status: dryRun ? 200 : 201 },
    );
  }

  if (joined === 'bulk/csv/manifests' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, manifests: [] });
  }

  if ((joined === 'bulk/csv' || joined === 'bulk/csv/chunked') && req.method === 'POST') {
    const slug = String(parsedBody.object_slug ?? 'company');
    const uniqueField = String(parsedBody.unique_field ?? (slug === 'deal' ? 'none' : 'domain_norm'));
    const csv = parseCsvRecords(String(parsedBody.csv_text ?? ''), slug);
    if (csv.fatalError) {
      return previewError(422, 'MALFORMED_CSV', csv.fatalError.message);
    }
    const csvEscape = (v: string) =>
      /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
    const widthErrors = csv.errors.filter((err) => err.code === 'INCONSISTENT_ROW_WIDTH');
    const parseErrorsByRow = new Map<number, string[]>();
    for (const err of csv.errors) {
      if (err.code === 'INCONSISTENT_ROW_WIDTH') continue;
      const list = parseErrorsByRow.get(err.rowIndex) ?? [];
      list.push(err.message);
      parseErrorsByRow.set(err.rowIndex, list);
    }
    const totalRows = csv.rawRowCount + widthErrors.length;
    const resolveKey = (row: Record<string, unknown>): string => {
      const cf =
        row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
          ? (row.custom_fields as Record<string, unknown>)
          : undefined;
      if (uniqueField === 'none') {
        return slug === 'deal' ? String(row.title ?? '').trim() : String(row.name ?? row.title ?? '').trim();
      }
      if (uniqueField === 'domain') return String(row.domain_norm ?? row.domain ?? '').trim();
      if (uniqueField === 'email') return String(row.primary_email_norm ?? row.email ?? '').trim();
      if (uniqueField === 'external_id') return String(row.external_id ?? cf?.external_id ?? '').trim();
      return String(row[uniqueField] ?? cf?.[uniqueField] ?? '').trim();
    };
    const validateRow = (row: Record<string, unknown>): { key: string; reason: string } => {
      const cf =
        row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
          ? (row.custom_fields as Record<string, unknown>)
          : undefined;
      const key = resolveKey(row);
      if (uniqueField === 'none') {
        if (slug === 'deal') {
          return { key, reason: !String(row.title ?? '').trim() ? 'Missing deal title' : '' };
        }
        if (slug === 'company') {
          const hasIdentity = Boolean(
            String(row.name ?? '').trim() ||
              String(row.domain_norm ?? row.domain ?? '').trim() ||
              String(row.external_id ?? cf?.external_id ?? '').trim(),
          );
          return { key, reason: hasIdentity ? '' : 'Missing company name' };
        }
        return { key, reason: '' };
      }
      if (!key) return { key, reason: 'Missing key' };
      if (slug === 'company') {
        const hasIdentity = Boolean(
          String(row.name ?? '').trim() ||
            String(row.domain_norm ?? row.domain ?? '').trim() ||
            String(row.external_id ?? cf?.external_id ?? '').trim(),
        );
        return { key, reason: hasIdentity ? '' : 'Missing company name' };
      }
      if (slug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email') && !key.includes('@')) {
        return { key, reason: 'Invalid email' };
      }
      return { key, reason: '' };
    };

    if (joined === 'bulk/csv/chunked') {
      const errorLines = ['row_index,unique_value,error'];
      for (const err of widthErrors) {
        errorLines.push(`${err.line ?? err.rowIndex + 1},,${csvEscape(err.message)}`);
      }
      let validRowFailures = 0;
      csv.rows.forEach((row, index) => {
        const parseErrs = parseErrorsByRow.get(index);
        if (parseErrs && parseErrs.length > 0) {
          validRowFailures += 1;
          errorLines.push(`${index + 1},${csvEscape(resolveKey(row))},${csvEscape(parseErrs.join('; '))}`);
          return;
        }
        const { key, reason } = validateRow(row);
        if (reason) {
          validRowFailures += 1;
          errorLines.push(`${index + 1},${csvEscape(key)},${csvEscape(reason)}`);
        }
      });
      const failedRows = widthErrors.length + validRowFailures;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        totalRows,
        processedRows: csv.rows.length - validRowFailures,
        failedRows,
        errorCsv: errorLines.join('\n'),
        warnings: csv.warnings,
      });
    }
    const dryRun = Boolean(parsedBody.dry_run ?? true);
    if (!dryRun && csv.errors.length > 0) {
      return previewError(422, 'INVALID_CSV_VALUE', csv.errors[0]!.message);
    }
    const widthPreview = widthErrors.map((err) => ({
      rowIndex: err.rowIndex,
      line: err.line,
      key: null,
      disposition: 'invalid' as const,
      reason: err.message,
    }));
    const rowPreview = csv.rows.map((r, i) => {
      const parseErrs = parseErrorsByRow.get(i);
      if (parseErrs && parseErrs.length > 0) {
        return {
          rowIndex: i,
          key: resolveKey(r) || null,
          disposition: 'invalid' as const,
          reason: parseErrs.join('; '),
        };
      }
      const { key, reason } = validateRow(r);
      return {
        rowIndex: i,
        key: key || null,
        disposition: reason ? ('invalid' as const) : ('create' as const),
        reason: reason || undefined,
      };
    });
    const preview = [...widthPreview, ...rowPreview];
    const creates = preview.filter((p) => p.disposition === 'create').length;
    const invalid = preview.filter((p) => p.disposition === 'invalid').length;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      dryRun,
      headers: csv.headers,
      warnings: csv.warnings,
      errors: csv.errors,
      totalRows,
      creates,
      exactUpdates: 0,
      possibleDuplicates: 0,
      invalid,
      preview,
      job: !dryRun ? { id: 'preview-job', status: 'completed', processed_rows: creates, failed_rows: invalid } : undefined,
    });
  }

  const quoteDecideMatch = joined.match(/^quotes\/([^/]+)\/decide$/);
  if (quoteDecideMatch && req.method === 'POST') {
    const quoteId = quoteDecideMatch[1]!;
    if (parsedBody.decision === 'decline') {
      return NextResponse.json({
        ok: true,
        previewMode: true,
        status: 'superseded',
        quote: { id: quoteId, status: 'superseded' },
      });
    }
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        status: 'pending_approval',
        actionId: `act_preview_${quoteId.slice(0, 8)}`,
        approvalUrl: `https://ledger.archwayai.com/requests/act_preview_${quoteId.slice(0, 8)}`,
      },
      { status: 202 },
    );
  }

  const stageApprovalMatch = joined.match(/^deals\/([^/]+)\/request-stage-approval$/);
  if (stageApprovalMatch && req.method === 'POST') {
    const dealId = stageApprovalMatch[1]!;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        status: 'pending_approval',
        actionId: `act_stage_${dealId.slice(0, 8)}`,
        approvalUrl: `https://ledger.archwayai.com/requests/act_stage_${dealId.slice(0, 8)}`,
      },
      { status: 202 },
    );
  }

  if (joined === 'search/hybrid' && req.method === 'POST') {
    const q = String(parsedBody.query ?? '').trim().toLowerCase();
    const limit = Math.min(Number(parsedBody.limit ?? 8), 20);
    const hits: Array<Record<string, unknown>> = [];
    for (const d of DEMO_DEALS) {
      const hay = `${String(d.title)} ${String(d.stage_slug)} ${String(d.company_name ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'deal',
          record_id: String(d.id),
          href: `/records/deal/${String(d.id)}`,
          title: String(d.title),
          subtitle: `${String(d.company_name ?? 'Deal')} · ${String(d.stage_slug)}`,
          snippet: String(d.title),
          rrf_score: 0.032,
          match_signals: ['fts', 'semantic'],
        });
      }
    }
    for (const c of DEMO_COMPANIES) {
      const hay = `${String(c.name)} ${String(c.domain_norm ?? '')} ${String(c.industry ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'company',
          record_id: String(c.id),
          href: `/records/company/${String(c.id)}`,
          title: String(c.name),
          subtitle: `${String(c.domain_norm ?? '')} · ${String(c.industry ?? '')}`,
          snippet: String(c.name),
          rrf_score: 0.028,
          match_signals: ['trigram', 'semantic'],
        });
      }
    }
    for (const p of DEMO_PEOPLE) {
      const name = `${String(p.first_name ?? '')} ${String(p.last_name ?? '')}`.trim();
      const email = String(p.primary_email_norm ?? '');
      const hay = `${name} ${email} ${String(p.title ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'person',
          record_id: String(p.id),
          href: `/records/person/${String(p.id)}`,
          title: name || email,
          subtitle: `${String(p.title ?? 'Contact')} · ${email}`,
          snippet: name,
          rrf_score: 0.024,
          match_signals: ['trigram'],
        });
      }
    }
    return NextResponse.json({
      ok: true,
      previewMode: true,
      query: q,
      expandedTerms: q ? q.split(/\s+/).slice(0, 5) : [],
      totalCandidates: hits.length,
      hits: hits.slice(0, limit),
    });
  }

  if (joined === 'agents/simulate' && req.method === 'POST') {
    const targetStage = String(parsedBody.target_stage ?? 'negotiation');
    const deal = DEMO_DEALS.find((d) => String(d.id) === String(parsedBody.deal_id)) ?? DEMO_DEALS[0]!;
    const amount = Number(deal.amount_cents ?? 0);
    const weightedBefore = Math.round((amount * Number(deal.probability_bps ?? 5000)) / 10000);
    const targetProb = targetStage === 'negotiation' ? 8000 : targetStage === 'closed_won' ? 10000 : 6000;
    const weightedAfter = Math.round((amount * targetProb) / 10000);
    return NextResponse.json({
      ok: true,
      previewMode: true,
      simulation: {
        dry_run: true,
        zero_writes: true,
        kind: String(parsedBody.kind ?? 'stage_move'),
        would_pass: true,
        requires_approval: targetStage === 'negotiation',
        violations: [],
        warnings: [],
        impact: {
          deal_id: String(deal.id),
          from_stage: String(deal.stage_slug),
          to_stage: targetStage,
          weighted_before_cents: weightedBefore,
          weighted_after_cents: weightedAfter,
          weighted_delta_cents: weightedAfter - weightedBefore,
          currency: String(deal.currency ?? 'USD'),
        },
        downstream_flows:
          targetStage === 'closed_won'
            ? ['crm_deal_stage_changed', 'crm_deal_won']
            : ['crm_deal_stage_changed'],
        ledger_verdict: {
          verdict: targetStage === 'negotiation' ? 'require_approval' : 'auto_approve',
          reason:
            targetStage === 'negotiation'
              ? 'Stage requires approval'
              : 'No approval needed',
          source: 'local_policy',
        },
        simulation_digest: 'sha256:preview_dry_run_digest',
        simulated_at: new Date().toISOString(),
      },
    });
  }

  const proposalDecideMatch = joined.match(/^agent-proposals\/([^/]+)\/decide$/);
  if (proposalDecideMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      status: parsedBody.decision === 'decline' ? 'declined' : 'executed',
      proposal: { id: proposalDecideMatch[1], status: parsedBody.decision === 'decline' ? 'declined' : 'executed' },
    });
  }

  const patchRecordMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)$/);
  if (patchRecordMatch && req.method === 'PATCH') {
    const slug = patchRecordMatch[1]!;
    const recId = patchRecordMatch[2]!;
    if (slug === 'deal' && String(parsedBody.stage_slug ?? '') === 'negotiation') {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: 'APPROVAL_REQUIRED',
            message: "Transition into stage 'negotiation' requires a verified approval",
            details: { stage_slug: 'negotiation', requires_approval: true },
          },
        },
        { status: 403 },
      );
    }
    const pool =
      slug === 'deal'
        ? DEMO_DEALS
        : slug === 'company'
          ? DEMO_COMPANIES
          : slug === 'person'
            ? DEMO_PEOPLE
            : DEMO_CUSTOM_CONTRACTS;
    const existing = pool.find((r) => String(r.id) === recId);
    if (!existing) return NextResponse.json({ ok: false, error: { message: 'Record unavailable.' } }, { status: 404 });
    return NextResponse.json({ ok: true, previewMode: true, record: { ...existing, ...parsedBody } });
  }

  if (patchRecordMatch && req.method === 'DELETE') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      archived: {
        id: patchRecordMatch[2]!,
        object_slug: patchRecordMatch[1]!,
        archived_at: new Date().toISOString(),
      },
    });
  }

  if (joined === 'records/links' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        link: {
          id: `preview-link-${Date.now()}`,
          ...parsedBody,
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  const deleteLinkMatch = joined.match(/^records\/links\/([^/]+)$/);
  if (deleteLinkMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, id: deleteLinkMatch[1]!, deleted: true });
  }

  if (joined === 'products' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      products: [
        {
          id: 'prod-1',
          sku: 'SKU-ROAST-48',
          name: 'Single-Origin Wholesale Pallet (Case x48)',
          billing_interval: 'one_time',
          default_unit_price_cents: 220_000,
          currency: 'USD',
          volume_tiers_json: [
            { min_qty: 10, discount_bps: 500 },
            { min_qty: 25, discount_bps: 1000 },
          ],
        },
        {
          id: 'prod-2',
          sku: 'SKU-LOG-01',
          name: 'Cold Chain Regional Delivery & Merchandising Kit',
          billing_interval: 'one_time',
          default_unit_price_cents: 620_000,
          currency: 'USD',
          volume_tiers_json: [],
        },
      ],
    });
  }

  if (joined === 'products' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        product: {
          id: `preview-prod-${Date.now()}`,
          sku: String(parsedBody.sku ?? 'SKU-NEW'),
          name: String(parsedBody.name ?? 'New SKU'),
          billing_interval: String(parsedBody.billing_interval ?? 'one_time'),
          default_unit_price_cents: Number(parsedBody.default_unit_price_cents ?? 0),
          currency: String(parsedBody.currency ?? 'USD'),
          volume_tiers_json: Array.isArray(parsedBody.volume_tiers) ? parsedBody.volume_tiers : [],
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'price-books' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      price_books: [
        {
          id: 'pb-1',
          slug: 'wholesale_net30',
          name: 'Wholesale Net-30 Tier',
          currency: 'USD',
          default_discount_bps: 250,
          is_default: false,
        },
      ],
    });
  }

  if (joined === 'price-books' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        price_book: {
          id: `preview-pb-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'custom_book'),
          name: String(parsedBody.name ?? 'Custom Price Book'),
          currency: String(parsedBody.currency ?? 'USD'),
          default_discount_bps: Number(parsedBody.default_discount_bps ?? 0),
          is_default: Boolean(parsedBody.is_default),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'fx-rates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fx_rates: [
        { id: 'fx-1', from_currency: 'USD', to_currency: 'EUR', rate_micros: 920_000, as_of_date: '2026-12-23' },
        { id: 'fx-2', from_currency: 'USD', to_currency: 'GBP', rate_micros: 790_000, as_of_date: '2026-12-23' },
      ],
    });
  }

  if (joined === 'fx-rates' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fx_rate: {
        id: `preview-fx-${Date.now()}`,
        from_currency: String(parsedBody.from_currency ?? 'USD'),
        to_currency: String(parsedBody.to_currency ?? 'EUR'),
        rate_micros: Number(parsedBody.rate_micros ?? 1_000_000),
        as_of_date: new Date().toISOString().slice(0, 10),
      },
    });
  }

  if (joined === 'quotes/price-preview' && req.method === 'POST') {
    const items = Array.isArray(parsedBody.items)
      ? (parsedBody.items as Array<{ sku: string; quantity: number; extra_discount_bps?: number }>)
      : [];
    const targetCurrency = String(parsedBody.target_currency ?? 'USD');
    const fxFactor = targetCurrency === 'EUR' ? 0.92 : targetCurrency === 'GBP' ? 0.79 : 1;
    const bookDiscount = parsedBody.price_book_slug === 'wholesale_net30' ? 250 : 0;
    let subtotalCents = 0;
    let totalCents = 0;
    const lineItems = items.map((item) => {
      const isLog = item.sku === 'SKU-LOG-01';
      const baseUnit = Math.round((isLog ? 620_000 : 220_000) * fxFactor);
      const volDisc = !isLog && item.quantity >= 25 ? 1000 : !isLog && item.quantity >= 10 ? 500 : 0;
      const effDisc = Math.min(10000, bookDiscount + volDisc + Number(item.extra_discount_bps ?? 0));
      const sub = baseUnit * item.quantity;
      const tot = Math.round((sub * (10000 - effDisc)) / 10000);
      subtotalCents += sub;
      totalCents += tot;
      return {
        sku: item.sku,
        name: isLog ? 'Cold Chain Regional Delivery & Merchandising Kit' : 'Single-Origin Wholesale Pallet (Case x48)',
        quantity: item.quantity,
        unit_price_cents: baseUnit,
        volume_discount_bps: volDisc,
        effective_discount_bps: effDisc,
        line_subtotal_cents: sub,
        line_total_cents: tot,
        billing_interval: 'one_time',
      };
    });
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pricing: {
        currency: targetCurrency,
        price_book_slug: parsedBody.price_book_slug ?? null,
        line_items: lineItems,
        subtotal_cents: subtotalCents,
        discount_savings_cents: Math.max(0, subtotalCents - totalCents),
        total_cents: totalCents,
      },
    });
  }

  if (joined === 'calendars' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      calendars: [
        {
          id: 'cal-1',
          provider: 'local',
          calendar_email: 'alice@archwayai.com',
          timezone: 'America/New_York',
          working_hours_json: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 15 },
          meeting_link_template: 'https://meet.google.com/archway-intro',
          status: 'active',
        },
      ],
    });
  }

  if (joined === 'calendars' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      calendar: {
        id: `cal-${Date.now()}`,
        provider: String(parsedBody.provider ?? 'local'),
        calendar_email: String(parsedBody.calendar_email ?? 'rep@archwayai.com'),
        timezone: String(parsedBody.timezone ?? 'America/New_York'),
        working_hours_json: parsedBody.working_hours ?? { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 15 },
        meeting_link_template: parsedBody.meeting_link_template ?? null,
        status: 'active',
      },
    });
  }

  const demoContextMatch = joined.match(/^objects\/([^/]+)\/records\/([^/]+)\/context$/);
  if (req.method === 'GET' && demoContextMatch) {
    const result = getDemoRecordContext(demoContextMatch[1]!, demoContextMatch[2]!);
    if (result) return NextResponse.json({ok:true, previewMode:true, ...result});
    return NextResponse.json({ok:false, error:{code:'NOT_FOUND',message:'Could not find this record.'}},{status:404});
  }

  const dealQuotesMatch = joined.match(/^deals\/([^/]+)\/quotes$/);
  if (dealQuotesMatch && req.method === 'POST') {
    const rawItems = Array.isArray(parsedBody.line_items)
      ? (parsedBody.line_items as Array<Record<string, unknown>>)
      : [];
    const lineItems = rawItems.map((li, i) => {
      const qty = Number(li.quantity ?? 1);
      const unit = Number(li.unit_price_cents ?? 0);
      const disc = Number(li.discount_bps ?? 0);
      const tot = Math.round((unit * qty * (10000 - disc)) / 10000);
      return { id: `li-prev-${i}`, ...li, line_total_cents: tot };
    });
    const totalCents = lineItems.reduce((sum, li) => sum + Number(li.line_total_cents ?? 0), 0);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        quote: {
          id: `preview-q-${Date.now()}`,
          deal_id: dealQuotesMatch[1],
          version_num: 3,
          title: String(parsedBody.title ?? 'Draft Quote'),
          status: 'draft',
          total_cents: totalCents,
          currency: String(parsedBody.currency ?? 'USD'),
          synced_to_deal: Boolean(parsedBody.sync_to_deal),
          created_at: new Date().toISOString(),
        },
        line_items: lineItems,
      },
      { status: 201 },
    );
  }

  const listDetailMatch = joined.match(/^lists\/([^/]+)$/);
  if (listDetailMatch && req.method === 'GET') {
    const slug = decodeURIComponent(listDetailMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          description: (found as Record<string, unknown>).description ?? null,
          attributes_schema: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
          attributes_schema_json: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const listAttrsMatch = joined.match(/^lists\/([^/]+)\/attributes$/);
  if (listAttrsMatch && req.method === 'PATCH') {
    const slug = decodeURIComponent(listAttrsMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    const attrs = Array.isArray(parsedBody.attributes_schema) ? parsedBody.attributes_schema : [];
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          name: typeof parsedBody.name === 'string' ? parsedBody.name : found.name,
          description: parsedBody.description !== undefined ? parsedBody.description : null,
          attributes_schema: attrs,
          attributes_schema_json: attrs,
          updated_at: new Date().toISOString(),
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const listEntriesMatch = joined.match(/^lists\/([^/]+)\/entries$/);
  if (listEntriesMatch && req.method === 'GET') {
    const slug = decodeURIComponent(listEntriesMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    const rawEntries = Array.isArray((found as Record<string, unknown>).entries)
      ? ((found as Record<string, unknown>).entries as Array<Record<string, unknown>>)
      : [];
    const hydrated = rawEntries.map((e, idx) => ({
      entry_id: `preview-entry-${slug}-${idx}`,
      record_id: String(e.record_id),
      name: e.label,
      first_name: e.label,
      title: e.label,
      entry_values_json: e.values ?? {},
      added_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      score: typeof e.warmth === 'number' ? e.warmth : 72,
      tier: 'strong',
      touch_count: 6,
      last_inbound_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      last_outbound_at: new Date(Date.now() - 86_400_000).toISOString(),
      response_rate_bps: 7500,
    }));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          attributes_schema: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
        },
        entries: hydrated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (listEntriesMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        entry: { list_slug: listEntriesMatch[1], record_id: parsedBody.record_id, added: true },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const removeListEntryMatch = joined.match(/^lists\/([^/]+)\/entries\/([^/]+)$/);
  if (removeListEntryMatch && req.method === 'PATCH') {
    const slug = decodeURIComponent(removeListEntryMatch[1]!);
    const recordId = decodeURIComponent(removeListEntryMatch[2]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    const patchValues =
      parsedBody.entry_values && typeof parsedBody.entry_values === 'object'
        ? (parsedBody.entry_values as Record<string, unknown>)
        : {};
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: found ?? { slug },
        entry: {
          entry_id: `preview-entry-${slug}-${recordId}`,
          record_id: recordId,
          entry_values_json: patchValues,
          updated_at: new Date().toISOString(),
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (removeListEntryMatch && req.method === 'DELETE') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        removed: true,
        list_slug: removeListEntryMatch[1],
        record_id: removeListEntryMatch[2],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'views' && req.method === 'GET') {
    const objSlug = req.nextUrl.searchParams.get('object_slug');
    const views = (DEMO_METADATA.views ?? []).filter((v) => !objSlug || v.object_slug === objSlug);
    return NextResponse.json({ ok: true, previewMode: true, views });
  }

  if (joined === 'views' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        view: {
          id: `preview-view-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'saved_view'),
          name: String(parsedBody.name ?? 'Saved View'),
          object_slug: String(parsedBody.object_slug ?? 'deal'),
          view_type: String(parsedBody.view_type ?? 'table'),
          filter_ast_json: parsedBody.filter_ast ?? null,
          sort_json: parsedBody.sort ?? null,
          visibility: String(parsedBody.visibility ?? 'workspace'),
        },
      },
      { status: 201 },
    );
  }

  if (/^views\/[^/]+\/columns$/.test(joined) && req.method === 'PUT') {
    return NextResponse.json({ ok: true, previewMode: true, slug: path[1], columns_config: parsedBody });
  }

  const deleteViewMatch = joined.match(/^views\/([^/]+)$/);
  if (deleteViewMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, slug: deleteViewMatch[1], deleted: true });
  }

  const duplicatesMatch = joined.match(/^objects\/([a-z0-9_]+)\/duplicates$/);
  if (duplicatesMatch && req.method === 'GET') {
    const slug = duplicatesMatch[1]!;
    if (slug === 'company') {
      const northstar = DEMO_COMPANIES[0]!;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        object_slug: 'company',
        count: 1,
        candidates: [
          {
            object_slug: 'company',
            score_bps: 9100,
            match_band: 'high',
            reason: 'Matched normalized domain and fuzzy company name (91%)',
            winner: northstar,
            loser: {
              ...northstar,
              id: '01944444-1000-7000-8000-000000000099',
              name: 'Northstar Roasters LLC',
              industry: 'Craft Coffee Roasters',
              arr_cents: 45000000,
              ...DEMO_OWNERS.marcus,
            },
            differing_fields: ['name', 'industry', 'arr_cents', 'owner_id'],
          },
        ],
      });
    }
    if (slug === 'person') {
      const maya = DEMO_PEOPLE[0]!;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        object_slug: 'person',
        count: 1,
        candidates: [
          {
            object_slug: 'person',
            score_bps: 9400,
            match_band: 'high',
            reason: 'Matched full name and corporate email domain (94%)',
            winner: maya,
            loser: {
              ...maya,
              id: '01944444-2000-7000-8000-000000000099',
              title: 'SVP Wholesale & Supply Chain',
              primary_email_norm: 'm.chen@example.com',
              ...DEMO_OWNERS.marcus,
            },
            differing_fields: ['title', 'primary_email_norm', 'owner_id'],
          },
        ],
      });
    }
    return NextResponse.json({ ok: true, previewMode: true, object_slug: slug, count: 0, candidates: [] });
  }

  const mergeMatch = joined.match(/^objects\/([a-z0-9_]+)\/merge$/);
  if (mergeMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        merge_id: crypto.randomUUID(),
        winnerId: parsedBody.winner_id,
        loserId: parsedBody.loser_id,
        redirectRecorded: true,
        appliedFields: Object.keys((parsedBody.winning_fields as Record<string, unknown> | undefined) ?? {}),
        undoable: true,
        merged_at: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'records/merges' && req.method === 'GET') {
    const objectSlugFilter = req.nextUrl.searchParams.get('object_slug');
    const northstar = DEMO_COMPANIES[0]!;
    const sampleMerges = [
      {
        id: '01950000-0000-7000-8000-00000000c001',
        org_id: 'org_demo',
        object_slug: 'company',
        winner_id: String(northstar.id),
        loser_id: '01944444-1000-7000-8000-000000000099',
        winner_label: String(northstar.name),
        loser_label: 'Northstar Roasters LLC',
        status: 'applied',
        reason: 'Side-by-side duplicate domain merge',
        winner_before_json: { name: northstar.name, domain_norm: northstar.domain_norm },
        loser_before_json: { name: 'Northstar Roasters LLC', domain_norm: northstar.domain_norm },
        winner_updated_at_after: new Date().toISOString(),
        applied_fields_json: ['industry'],
        repointed_json: { activity_ids: [], deal_company_ids: [] },
        merged_by: actorId,
        merged_at: new Date().toISOString(),
        undone_by: null,
        undone_at: null,
      },
    ].filter((m) => !objectSlugFilter || m.object_slug === objectSlugFilter);
    return NextResponse.json(
      { ok: true, previewMode: true, merges: sampleMerges },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const undoMergeMatch = joined.match(/^records\/merges\/([^/]+)\/undo$/);
  if (undoMergeMatch && req.method === 'POST') {
    const mergeId = decodeURIComponent(undoMergeMatch[1]!);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        snapshot_id: mergeId,
        merge_id: mergeId,
        status: 'undone',
        object_slug: 'company',
        winner_id: String(DEMO_COMPANIES[0]!.id),
        loser_id: '01944444-1000-7000-8000-000000000099',
        restored_winner: true,
        restored_loser: true,
        restored_links_count: 1,
        compliance_preserved: true,
        already_undone: false,
        conflicts: parsedBody.force ? ['winner_modified_post_merge_forced'] : [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const enrichMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/enrich$/);
  if (enrichMatch && req.method === 'POST') {
    const slug = enrichMatch[1]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      enrichment: {
        industry: slug === 'company' ? 'Specialty Food & Beverage' : undefined,
        title: slug === 'person' ? 'VP of Commercial Operations' : undefined,
      },
      applied: true,
    });
  }

  if (
    (joined === 'enrichment/apollo/search' || joined === 'enrichment/apollo/enrich') &&
    req.method === 'POST'
  ) {
    const PREVIEW_APOLLO_PROSPECTS = [
    {
      person_id: '01944444-2000-7000-8000-000000000901',
      apollo_id: 'ap_preview_soren',
      first_name: 'Soren',
      last_name: null,
      last_name_obfuscated: 'Kj***',
      resolved_last_name: 'Kjeldsen',
      full_name: 'Soren Kj***',
      title: 'VP of Operations',
      email: null,
      resolved_email: 'soren@fjordcold.example',
      email_status: 'verified',
      has_email: true,
      has_phone: true,
      enrichment_required: true,
      linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
      hq_region: 'Seattle, WA, United States',
      phone: null,
      seniority: 'vp',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Fjord Cold Chain',
        domain: 'fjordcold.example',
        industry: 'Logistics & Cold Chain',
        employee_count: 140,
        employee_band: '51,200',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000902',
      apollo_id: 'ap_preview_priya',
      first_name: 'Priya',
      last_name: null,
      last_name_obfuscated: 'Na***',
      resolved_last_name: 'Nair',
      full_name: 'Priya Na***',
      title: 'Head of Wholesale',
      email: null,
      resolved_email: 'priya@example.com',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: true,
      linkedin_url: 'https://www.linkedin.com/in/priya-nair',
      hq_region: 'Portland, OR, United States',
      phone: null,
      seniority: 'head',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Northstar Roasters',
        domain: 'example.com',
        industry: 'Specialty Beverage',
        employee_count: 85,
        employee_band: '51,200',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000903',
      apollo_id: 'ap_preview_withdrawn',
      first_name: 'Morgan',
      last_name: null,
      last_name_obfuscated: 'Re***',
      resolved_last_name: 'Reed',
      full_name: 'Morgan Re***',
      title: 'Director of Supply Chain',
      email: null,
      resolved_email: 'morgan@harborline.io',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: true,
      linkedin_url: null,
      hq_region: 'San Francisco, CA, United States',
      phone: null,
      seniority: 'director',
      suppressed: true,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Harborline Hospitality',
        domain: 'harborline.io',
        industry: 'Hospitality',
        employee_count: 320,
        employee_band: '201,500',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000904',
      apollo_id: 'ap_preview_already',
      first_name: 'Devon',
      last_name: 'Patel',
      last_name_obfuscated: null,
      resolved_last_name: 'Patel',
      full_name: 'Devon Patel',
      title: 'Director of Merchandising',
      email: 'devon@pacificcraft.co',
      resolved_email: 'devon@pacificcraft.co',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: false,
      linkedin_url: null,
      hq_region: 'Seattle, WA, United States',
      phone: null,
      seniority: 'director',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Pacific Craft Grocers',
        domain: 'pacificcraft.co',
        industry: 'Regional Retail',
        employee_count: 420,
        employee_band: '201,500',
        linkedin_url: null,
        logo_url: null,
      },
    },
  ] as const;

  if (joined === 'enrichment/apollo/search' && req.method === 'POST') {
    const keywords = typeof parsedBody.q_keywords === 'string' ? parsedBody.q_keywords.trim().toLowerCase() : '';
    const titles = Array.isArray(parsedBody.person_titles)
      ? parsedBody.person_titles.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const domains = Array.isArray(parsedBody.q_organization_domains)
      ? parsedBody.q_organization_domains.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const locations = Array.isArray(parsedBody.person_locations)
      ? parsedBody.person_locations.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const seniorities = Array.isArray(parsedBody.person_seniorities)
      ? parsedBody.person_seniorities.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const empRanges = Array.isArray(parsedBody.organization_num_employees_ranges)
      ? parsedBody.organization_num_employees_ranges.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];

    const matchesPreviewLocation = (hqRegion: string, loc: string): boolean => {
      const regionSegments = hqRegion
        .toLowerCase()
        .split(',')
        .map((segment) => segment.trim())
        .filter(Boolean);
      const locSegments = loc
        .split(',')
        .map((segment) => segment.trim())
        .filter(Boolean);
      if (locSegments.length === 0) return false;
      return locSegments.every((part) =>
        regionSegments.some(
          (segment) =>
            segment === part ||
            segment.startsWith(part) ||
            (part.length >= 3 && segment.includes(part)),
        ),
      );
    };

    const matched = PREVIEW_APOLLO_PROSPECTS.filter((p) => {
      const hay = `${p.first_name} ${p.title} ${p.hq_region} ${p.company.name} ${p.company.domain} ${p.company.industry}`.toLowerCase();
      if (keywords && !hay.includes(keywords)) return false;
      if (titles.length > 0 && !titles.some((t) => p.title.toLowerCase().includes(t))) return false;
      if (domains.length > 0 && !domains.some((d) => p.company.domain.toLowerCase().includes(d))) return false;
      if (locations.length > 0 && !locations.some((loc) => matchesPreviewLocation(p.hq_region, loc))) return false;
      if (seniorities.length > 0 && !seniorities.includes(p.seniority)) return false;
      if (empRanges.length > 0 && !empRanges.includes(p.company.employee_band)) return false;
      return true;
    });

    const page = Math.max(1, Math.min(100, Math.round(Number(parsedBody.page ?? 1) || 1)));
    const perPage = Math.max(1, Math.min(50, Math.round(Number(parsedBody.per_page ?? 20) || 20)));
    const offset = (page - 1) * perPage;
    const pageRows = matched.slice(offset, offset + perPage);
    const prospects = pageRows.map((p) => ({
      apollo_id: p.apollo_id,
      first_name: p.first_name,
      last_name: p.last_name,
      last_name_obfuscated: p.last_name_obfuscated,
      full_name: p.full_name,
      title: p.title,
      email: p.email,
      email_status: p.email_status,
      has_email: p.has_email,
      has_phone: p.has_phone,
      enrichment_required: p.enrichment_required,
      linkedin_url: p.linkedin_url,
      hq_region: p.hq_region,
      phone: p.phone,
      company: p.company,
    }));

    const selectedSet = Array.isArray(parsedBody.selected_apollo_ids)
      ? new Set(parsedBody.selected_apollo_ids.map((id) => String(id).trim()).filter(Boolean))
      : null;
    const selectedRows = selectedSet
      ? pageRows.filter((p) => selectedSet.has(p.apollo_id))
      : pageRows;

    const imported =
      parsedBody.import_to_crm === true
        ? {
            companies: new Set(selectedRows.map((p) => p.company.domain)).size,
            people: selectedRows.filter((p) => !p.suppressed).length,
            updated: 0,
            enrichment_required: selectedRows.filter((p) => !p.suppressed && p.enrichment_required).length,
            duplicates: 0,
            suppressed: selectedRows.filter((p) => p.suppressed).length,
            person_ids: selectedRows.filter((p) => !p.suppressed).map((p) => p.person_id),
          }
        : undefined;

    return NextResponse.json({
      ok: true,
      previewMode: true,
      prospects,
      pagination: {
        page,
        per_page: perPage,
        total_entries: matched.length,
        total_pages: matched.length > 0 ? Math.ceil(matched.length / perPage) : 0,
      },
      ...(imported ? { imported } : {}),
      credits_estimated_to_enrich: imported
        ? imported.enrichment_required
        : selectedRows.filter((p) => p.enrichment_required).length,
    });
  }

  if (joined === 'enrichment/apollo/enrich' && req.method === 'POST') {
    if (parsedBody.reveal_phone_number === true) {
      return previewError(
        422,
        'APOLLO_PHONE_REVEAL_UNSUPPORTED',
        'Apollo phone number reveals require an asynchronous HTTPS webhook receiver (webhook_url), which is not yet configured for this endpoint. Retry with reveal_phone_number: false.',
      );
    }

    const personIds = Array.isArray(parsedBody.person_ids)
      ? [...new Set(parsedBody.person_ids.map((v) => String(v).trim()).filter(Boolean))]
      : [];
    const apolloIds = Array.isArray(parsedBody.apollo_ids)
      ? [...new Set(parsedBody.apollo_ids.map((v) => String(v).trim()).filter(Boolean))]
      : [];
    const totalRequested = personIds.length + apolloIds.length;
    if (totalRequested === 0) {
      return previewError(422, 'INVALID_REQUEST', 'Provide at least one person_id or apollo_id to enrich');
    }
    if (totalRequested > 50) {
      return previewError(422, 'INVALID_REQUEST', 'At most 50 targets (person_ids + apollo_ids) may be enriched per request');
    }

    const matched = PREVIEW_APOLLO_PROSPECTS.filter(
      (p) => personIds.includes(p.person_id) || apolloIds.includes(p.apollo_id),
    );
    const matchedPersonIds = new Set<string>(matched.map((p) => p.person_id));
    const matchedApolloIds = new Set<string>(matched.map((p) => p.apollo_id));
    const unmatchedCount =
      personIds.filter((id) => !matchedPersonIds.has(id)).length +
      apolloIds.filter((id) => !matchedApolloIds.has(id)).length;

    const suppressedRows = matched.filter((p) => p.suppressed);
    const alreadyEnrichedRows = matched.filter((p) => !p.suppressed && !p.enrichment_required);
    const eligibleRows = matched.filter((p) => !p.suppressed && p.enrichment_required);
    const estimatedCredits = eligibleRows.length;

    if (parsedBody.confirm_credit_spend !== true) {
      return NextResponse.json({
        ok: true,
        previewMode: true,
        confirmation_required: true,
        estimated_credits: estimatedCredits,
        target_count: eligibleRows.length,
        skipped_suppressed: suppressedRows.length,
        skipped_already_enriched: alreadyEnrichedRows.length,
        unresolved_targets: unmatchedCount,
        targets: eligibleRows.map((row) => ({
          person_id: row.person_id,
          apollo_id: row.apollo_id,
          first_name: row.first_name,
          last_name: row.last_name,
          last_name_obfuscated: row.last_name_obfuscated,
          title: row.title,
          company_name: row.company.name,
          company_domain: row.company.domain,
          has_email: row.has_email,
          has_phone: row.has_phone,
          needs_email: true,
          needs_phone: false,
          estimated_credits: 1,
        })),
      });
    }

    const people = [
      ...suppressedRows.map((row) => ({
        person_id: row.person_id,
        apollo_id: row.apollo_id,
        status: 'suppressed',
        email: row.email,
        phone: null,
      })),
      ...eligibleRows.map((row) => ({
        person_id: row.person_id,
        apollo_id: row.apollo_id,
        status: 'enriched',
        email: row.resolved_email,
        phone: null,
      })),
    ];

    return NextResponse.json({
      ok: true,
      previewMode: true,
      confirmation_required: false,
      credits_estimated: estimatedCredits,
      credits_consumed: eligibleRows.length,
      enriched: eligibleRows.length,
      updated: eligibleRows.length,
      unresolved: unmatchedCount,
      duplicates: 0,
      suppressed: suppressedRows.length,
      duplicate_conflicts: [],
      people,
    });
  }
  }

  if (joined === 'inbox/threads' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      threads: DEMO_INBOX_THREADS,
    });
  }

  if (joined === 'email-templates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      templates: [
        {
          id: 'tpl-1',
          slug: 'quote_followup',
          name: 'Quote Room Follow-Up',
          category: 'quote_send',
          subject_template: 'Your Buyer Quote Room for {{deal.title}}',
          body_template: 'Hi {{first_name}},\n\nYour Quote Room for {{deal.title}} is ready for review and e-signature: {{quote.portal_url}}\n\nBest,\nArchway Team',
          variables_json: ['deal.title', 'first_name', 'quote.portal_url'],
        },
        {
          id: 'tpl-2',
          slug: 'sample_checkin',
          name: 'Post-Sample Check-In',
          category: 'follow_up',
          subject_template: 'Checking in on {{company.name}} tasting samples',
          body_template: 'Hi {{first_name}},\n\nWanted to make sure the wholesale samples arrived cleanly for {{company.name}}. Happy to walk through volume tiers whenever ready.',
          variables_json: ['company.name', 'first_name'],
        },
      ],
    });
  }

  if (joined === 'email-templates' && req.method === 'POST') {
    const subj = String(parsedBody.subject_template ?? '');
    const body = String(parsedBody.body_template ?? '');
    const vars = Array.from(new Set(Array.from(`${subj}\n${body}`.matchAll(/\{\{\s*([a-zA-Z0-9_.]{1,64})\s*\}\}/g)).map((m) => m[1]!)));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        template: {
          id: `tpl-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'custom_template'),
          name: String(parsedBody.name ?? 'Custom Template'),
          category: String(parsedBody.category ?? 'follow_up'),
          subject_template: subj,
          body_template: body,
          variables_json: vars,
        },
      },
      { status: 201 },
    );
  }

  const deleteTplMatch = joined.match(/^email-templates\/([^/]+)$/);
  if (deleteTplMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, slug: deleteTplMatch[1], deleted: true });
  }

  if (joined === 'cadences' && req.method === 'GET') {
    const runs = [
      {
        id: 'cad-run-1',
        cadence_slug: 'post_sample_followup',
        mailbox_id: '01944444-9000-7000-8000-000000000001',
        person_id: '01944444-2000-7000-8000-000000000003',
        person_email: 'elena@example.com',
        first_name: 'Elena',
        last_name: 'Vance',
        deal_id: '01944444-3000-7000-8000-000000000003',
        status: 'active',
        current_step: 1,
        current_step_idx: 1,
        steps_json: [
          { delay_hours: 0, subject: 'Checking in on your tasting kit', body_text: 'Hi Elena...' },
          { delay_hours: 72, subject: 'Re: Wholesale tiers', body_text: 'Following up...' },
        ],
        stopped_reason: null,
        stop_reason: null,
      },
      {
        id: 'cad-run-2',
        cadence_slug: 'saas_outbound_3step',
        mailbox_id: '01944444-9000-7000-8000-000000000002',
        person_id: '01944444-2000-7000-8000-000000000002',
        person_email: 'david@pacificcraft.com',
        first_name: 'David',
        last_name: 'Lin',
        deal_id: null,
        status: 'stopped_reply',
        current_step: 0,
        current_step_idx: 0,
        steps_json: [
          { delay_hours: 0, subject: 'Quick 15-min setup', body_text: 'Hi David...' },
          { delay_hours: 72, subject: 'Re: Quick 15-min setup', body_text: 'Bumping this...' },
        ],
        stopped_reason: 'Inbound reply detected on mailbox timeline',
        stop_reason: 'Inbound reply detected on mailbox timeline',
      },
    ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      runs,
      health: {
        total: 2,
        active: 1,
        paused: 0,
        stopped_reply: 1,
        stopped_deal_closed: 0,
        stopped_consent: 0,
        completed: 0,
        reply_pause_rate_pct: 50,
      },
    });
  }

  if (joined === 'cadences/preview-batch' && req.method === 'POST') {
    const template = getPreviewInboxBootstrap().sequence_templates.find(row => row.slug === parsedBody.sequence_slug);
    if (!template) return NextResponse.json({ ok: false, previewMode: true }, { status: 404 });
    return NextResponse.json({
      ok: true, previewMode: true, assigned: parsedBody.person_ids, skipped: [],
      template_id: template.id, template_revision: template.template_revision, template_name: template.name,
    });
  }

  if ((joined === 'cadences/enroll-batch' || joined === 'cadences/enroll-reviewed') && req.method === 'POST') {
    const personIds = Array.isArray(parsedBody.person_ids) ? parsedBody.person_ids.map(String) : [];
    const slug = String(parsedBody.sequence_slug ?? 'post_sample_followup');
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        cadence_slug: slug,
        enrolled_count: personIds.length,
        skipped_count: 0,
        enrolled: personIds.map((pid, idx) => ({
          run_id: `cad-batch-${idx + 1}`,
          person_id: pid,
          email: `contact${idx + 1}@example.com`,
          mailbox_id: idx % 2 === 0 ? '01944444-9000-7000-8000-000000000001' : '01944444-9000-7000-8000-000000000002',
          mailbox_email: idx % 2 === 0 ? 'alice@archwayai.com' : 'marcus@archwayai.com',
        })),
        skipped: [],
        mailbox_summary: [
          { mailbox_id: '01944444-9000-7000-8000-000000000001', email_address: 'alice@archwayai.com', provider: 'gmail', daily_send_cap: 100, sent_today: 12, assigned_now: Math.ceil(personIds.length / 2), remaining_after: 80 },
          { mailbox_id: '01944444-9000-7000-8000-000000000002', email_address: 'marcus@archwayai.com', provider: 'm365', daily_send_cap: 80, sent_today: 4, assigned_now: Math.floor(personIds.length / 2), remaining_after: 74 },
        ],
      },
      { status: 201 },
    );
  }

  if (joined === 'cadences/enroll' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        run: {
          id: `cad-run-${Date.now()}`,
          cadence_slug: String(parsedBody.cadence_slug ?? 'sequence'),
          mailbox_id: String(parsedBody.mailbox_id ?? ''),
          person_id: String(parsedBody.person_id ?? ''),
          deal_id: parsedBody.deal_id ?? null,
          status: 'active',
          current_step_idx: 0,
          steps_json: Array.isArray(parsedBody.steps) ? parsedBody.steps : [],
          stop_reason: null,
        },
      },
      { status: 201 },
    );
  }

  const advanceCadMatch = joined.match(/^cadences\/([^/]+)\/advance$/);
  if (advanceCadMatch && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, outbound_simulated: true, status: 'advanced', runId: advanceCadMatch[1] });
  }

  if (joined === 'playbooks' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      playbooks: [
        {
          slug: 'helpdesk_vip_escalation',
          name: 'Helpdesk VIP Escalation Guard',
          description: 'Pauses outbound sales cadences when a high-priority Helpdesk ticket opens and queues an urgent /today intervention task.',
          event_names: ['crm_helpdesk_escalation'],
        },
        {
          slug: 'deal_won_provision',
          name: 'Deal Won / Paid Onboarding Handoff',
          description: 'Creates a fulfillment & onboarding task and logs an institutional commitment memory when a quote is accepted or paid.',
          event_names: ['crm_deal_won', 'crm_quote_paid'],
        },
        {
          slug: 'rotting_high_value_deal',
          name: 'High-Value Stalled Deal Alert',
          description: 'Logs an institutional risk memory whenever a deal >= $25,000 breaches its stage time limit.',
          event_names: ['crm_deal_rotting'],
        },
      ],
      runs: [
        {
          id: 'pbr-1',
          playbook_slug: 'rotting_high_value_deal',
          trigger_event_name: 'crm_deal_rotting',
          status: 'completed',
          started_at: '2026-12-23T14:15:00Z',
        },
      ],
    });
  }

  if (joined === 'config' && req.method === 'GET') {
    const previewPack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: DEMO_METADATA.objects.map((o) => ({
          slug: o.slug,
          singular_name: o.singular_name,
          plural_name: o.plural_name,
          kind: o.kind,
          fields: (o.fields ?? []).map((f) => ({
            slug: f.slug,
            label: f.label,
            field_type: f.field_type,
            is_required: Boolean(f.is_required),
            is_unique: Boolean(f.is_unique),
            is_indexed: Boolean(f.is_indexed),
            pii_class: 'none',
          })),
          validation_rules: [],
        })),
        relations: DEMO_METADATA.relations.map((r) => ({
          slug: r.slug,
          source_object: r.source_object_slug,
          target_object: r.target_object_slug,
          cardinality: r.cardinality,
          roles: r.role_enum_json,
        })),
        pipelines: DEMO_METADATA.pipelines.map((p) => ({
          slug: p.slug,
          name: p.name,
          is_default: Boolean(p.is_default),
          stages: p.stages.map((s) => ({
            slug: s.slug,
            name: s.name,
            position: s.position,
            probability_bps: s.probability_bps,
            stage_category: s.stage_category,
            ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
            ...(s.stage_gate_json && Object.keys(s.stage_gate_json).length > 0 ? { stage_gate: s.stage_gate_json } : {}),
          })),
        })),
        views: DEMO_METADATA.views.map((v) => ({
          slug: String(v.slug),
          name: String(v.name),
          object_slug: String(v.object_slug),
          view_type: String(v.view_type ?? 'table'),
          ...(v.filter_ast_json ? { filter_ast: v.filter_ast_json } : {}),
          visibility: String(v.visibility ?? 'workspace'),
        })),
        lists: DEMO_METADATA.lists.map((l) => ({
          slug: l.slug,
          name: l.name,
          target_object: l.target_object_slug,
        })),
        teams: [],
        mail_transports: [],
      },
    };
    return NextResponse.json({
      ok: true,
      previewMode: true,
      config: {
        revision: 'cfg_preview',
        content_sha256: `sha256:${'0'.repeat(64)}`,
        pack: previewPack,
      },
    });
  }

  if (joined === 'config' && req.method === 'PUT') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      applied: true,
      planHash: `sha256:preview_${Date.now().toString(16)}`,
    });
  }

  const mailboxSendMatch = joined.match(/^mailboxes\/([^/]+)\/send$/);
  if (mailboxSendMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxSendMatch[1],
        to_email: String(parsedBody.to_email ?? ''),
        subject: String(parsedBody.subject ?? ''),
        external_message_id: `l1_preview_${Date.now()}`,
      },
      { status: 201 },
    );
  }

  const composeEmailMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/compose-email$/);
  if (composeEmailMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        provider: 'sandbox',
        transport_provider: 'sandbox',
        simulated: true,
        delivery_status: 'simulated',
        providerMessageId: `msg_prev_${Date.now()}`,
        replyTo: `reply+org_demo.d.${composeEmailMatch[2]!.slice(0, 8)}.preview123456@inbound.crm.archwayai.com`,
      },
      { status: 201 },
    );
  }

  const uploadDocMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/documents\/upload$/);
  if (uploadDocMatch && req.method === 'POST') {
    const id = `doc-prev-${Date.now()}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        document: {
          id,
          title: String(parsedBody.title ?? 'Uploaded Document'),
          doc_kind: String(parsedBody.doc_kind ?? 'other'),
          storage_ref: `blob:${id}`,
          filename: String(parsedBody.filename ?? 'document.pdf'),
          content_type: String(parsedBody.content_type ?? 'application/pdf'),
          byte_size: Math.round((String(parsedBody.content_base64 ?? '').length * 3) / 4),
          share_with_buyer_portal: Boolean(parsedBody.share_with_buyer_portal),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'analytics/revenue' && req.method === 'GET') {
    const { measures } = getPreviewReportsBootstrap();
    return NextResponse.json({ ok: true, previewMode: true, measures });
  }

  const buildPreviewTotalsByCurrency = (deals: Array<Record<string, unknown>>) => {
    const map: Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount: number }> = {};
    for (const d of deals) {
      const ccy = typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
      const entry = map[ccy] ?? { dealCount: 0, rawCents: 0, weightedCents: 0, rottingCount: 0 };
      entry.dealCount += 1;
      entry.rawCents += Number(d.amount_cents ?? 0);
      entry.weightedCents += Number(d.weighted_cents ?? 0);
      if (d.is_rotting) entry.rottingCount += 1;
      map[ccy] = entry;
    }
    return map;
  };

  const filterAndSortPreviewDeals = (
    deals: Array<Record<string, unknown>>,
    searchParams: URLSearchParams,
  ) => {
    const ownerId = searchParams.get('owner_id')?.trim() || '';
    const q = searchParams.get('q')?.trim().toLowerCase() || '';
    const rottingOnly = ['true', '1'].includes((searchParams.get('rotting_only') ?? '').trim().toLowerCase());
    const sort = searchParams.get('sort') === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const filtered = deals.filter((d) => {
      if (ownerId && String(d.owner_id ?? '') !== ownerId) return false;
      if (rottingOnly && !d.is_rotting) return false;
      if (q) {
        const title = String(d.title ?? '').toLowerCase();
        const company = String(d.company_name ?? '').toLowerCase();
        if (!title.includes(q) && !company.includes(q)) return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      if (sort === 'updated_desc') {
        const cmp = String(b.updated_at ?? b.stage_entered_at ?? '').localeCompare(
          String(a.updated_at ?? a.stage_entered_at ?? ''),
        );
        if (cmp !== 0) return cmp;
      } else {
        const cmp = Number(b.amount_cents ?? 0) - Number(a.amount_cents ?? 0);
        if (cmp !== 0) return cmp;
      }
      return String(b.id ?? '').localeCompare(String(a.id ?? ''));
    });
    return { filtered, sort };
  };

  const summarizePreviewTotals = (
    totalsByCurrency: Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount: number }>,
  ) => {
    const codes = Object.keys(totalsByCurrency);
    if (codes.length === 0) {
      return { rawCents: 0 as number | null, weightedCents: 0 as number | null, currency: 'USD' as string | null };
    }
    if (codes.length === 1) {
      const only = totalsByCurrency[codes[0]!]!;
      return { rawCents: only.rawCents as number | null, weightedCents: only.weightedCents as number | null, currency: codes[0]! as string | null };
    }
    return { rawCents: null as number | null, weightedCents: null as number | null, currency: null as string | null };
  };

  const boardSlugMatch = /^pipelines\/([^/]+)\/board$/.exec(joined);
  if ((joined === 'pipelines/board' || boardSlugMatch) && req.method === 'GET') {
    const base = getDemoPipelineBoard();
    const sp = req.nextUrl.searchParams;
    const rawLimit = sp.get('stage_limit');
    const stageLimit =
      rawLimit !== null && /^\d+$/.test(rawLimit) ? Math.max(0, Math.min(200, Number(rawLimit))) : 25;
    const allBaseDeals = base.columns.flatMap((c) => c.deals as Array<Record<string, unknown>>);
    const availableOwners = Array.from(
      new Set(allBaseDeals.map((d) => (typeof d.owner_id === 'string' ? d.owner_id : '')).filter(Boolean)),
    ).sort();
    const sort = sp.get('sort') === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const allFiltered: Array<Record<string, unknown>> = [];
    const columns = base.columns.map((col) => {
      const { filtered } = filterAndSortPreviewDeals(col.deals as Array<Record<string, unknown>>, sp);
      allFiltered.push(...filtered);
      const totalsByCurrency = buildPreviewTotalsByCurrency(filtered);
      const colSummary = summarizePreviewTotals(totalsByCurrency);
      const page = stageLimit === 0 ? [] : filtered.slice(0, stageLimit);
      const hasMore = stageLimit === 0 ? filtered.length > 0 : filtered.length > stageLimit;
      const nextCursor =
        hasMore && stageLimit > 0
          ? Buffer.from(JSON.stringify({ s: sort, offset: stageLimit }), 'utf8').toString('base64url')
          : null;
      return {
        ...col,
        dealCount: filtered.length,
        rottingCount: filtered.filter((d) => Boolean(d.is_rotting)).length,
        rawCents: colSummary.rawCents,
        weightedCents: colSummary.weightedCents,
        totalsByCurrency,
        nextCursor,
        hasMore,
        deals: page,
      };
    });
    const openFiltered = allFiltered.filter((d) => d.status === 'open');
    const allTotalsByCurrency = buildPreviewTotalsByCurrency(allFiltered);
    const allSummary = summarizePreviewTotals(allTotalsByCurrency);
    return NextResponse.json({
      ok: true,
      previewMode: true,
      ...base,
      sqlScopedAggregates: false,
      paginated: true,
      stageLimit,
      sort,
      availableOwners,
      totals: {
        ...base.totals,
        dealCount: allFiltered.length,
        openDealCount: openFiltered.length,
        rottingCount: allFiltered.filter((d) => Boolean(d.is_rotting)).length,
        rawCents: allSummary.rawCents,
        weightedCents: allSummary.weightedCents,
        currency: allSummary.currency,
        totalsByCurrency: allTotalsByCurrency,
        openTotalsByCurrency: buildPreviewTotalsByCurrency(openFiltered),
      },
      columns,
    });
  }

  const stageDealsMatch = /^pipelines\/([^/]+)\/stages\/([^/]+)\/deals$/.exec(joined);
  if (stageDealsMatch && req.method === 'GET') {
    const [, pipelineSlug, stageSlug] = stageDealsMatch;
    const base = getDemoPipelineBoard();
    const col = base.columns.find((c) => String(c.stage.slug) === stageSlug);
    if (!col) {
      return previewError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
    }
    const sp = req.nextUrl.searchParams;
    const rawLimit = sp.get('limit');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Math.max(1, Math.min(200, Number(rawLimit))) : 25;
    const { filtered, sort } = filterAndSortPreviewDeals(col.deals as Array<Record<string, unknown>>, sp);
    let offset = 0;
    const rawCursor = sp.get('cursor')?.trim();
    if (rawCursor) {
      try {
        const parsed = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')) as {
          s?: string;
          offset?: number;
        };
        if (parsed.s !== sort || typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
          return previewError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
        }
        offset = parsed.offset;
      } catch {
        return previewError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
      }
    }
    const page = filtered.slice(offset, offset + limit);
    const hasMore = offset + limit < filtered.length;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ s: sort, offset: offset + limit }), 'utf8').toString('base64url')
      : null;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pipeline_slug: pipelineSlug,
      stage_slug: stageSlug,
      deals: page,
      next_cursor: nextCursor,
      has_more: hasMore,
    });
  }

  if (joined === 'pipelines' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      pipelines: DEMO_METADATA.pipelines.map(pipeline => {
        const deals = DEMO_DEALS.filter(deal => deal.pipeline_slug === pipeline.slug);
        return {
          ...pipeline, id: pipeline.slug, currency: 'USD', deal_count: deals.length,
          open_deal_count: deals.filter(deal => deal.status === 'open').length,
          stages: pipeline.stages.map(stage => {
            const inStage = deals.filter(deal => deal.stage_slug === stage.slug);
            return {...stage, deal_count:inStage.length, open_deal_count:inStage.filter(deal => deal.status === 'open').length};
          }),
        };
      }),
    });
  }

  if (joined === 'forecast' && req.method === 'GET') {
    const q = req.nextUrl.searchParams.get('quarter') || getCurrentQuarter();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      forecast: {
        quarter: q,
        currency: 'USD',
        totals: {
          quota_cents: 60_000_000,
          closed_won_cents: 34_200_000,
          commit_cents: 12_500_000,
          best_case_cents: 4_800_000,
          pipeline_cents: 3_200_000,
          weighted_pipeline_cents: 14_625_000,
        },
        reps: [
          { ...DEMO_OWNERS.alice, quota_cents: 40_000_000, closed_won_cents: 24_000_000, commit_cents: 12_500_000, best_case_cents: 4_800_000, weighted_pipeline_cents: 13_505_000, deal_count: 5 },
          { ...DEMO_OWNERS.marcus, quota_cents: 20_000_000, closed_won_cents: 10_200_000, commit_cents: 0, best_case_cents: 0, weighted_pipeline_cents: 1_120_000, deal_count: 3 },
        ],
      },
    });
  }

  if (joined === 'analytics/attribution' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      attribution: {
        currency: 'USD',
        by_channel: [
          { channel: 'warm_intro', touch_count: 8, deal_count: 4, closed_won_credit_cents: 18_500_000, open_pipeline_credit_cents: 9_600_000 },
          { channel: 'trade_show', touch_count: 6, deal_count: 3, closed_won_credit_cents: 10_200_000, open_pipeline_credit_cents: 6_400_000 },
          { channel: 'inbound_portal', touch_count: 5, deal_count: 3, closed_won_credit_cents: 5_500_000, open_pipeline_credit_cents: 4_500_000 },
        ],
      },
    });
  }

  if (joined === 'analytics/snapshots' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true });
  }

  if (joined === 'workspace/sync-readiness' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      readiness: {
        score_pct: 40,
        completed_count: 2,
        total_count: 5,
        next_action: 'connect_mailbox',
        checks: {
          mailbox_connected: false,
          calendar_connected: false,
          auto_enrich_enabled: true,
          slack_connected: false,
          web_capture_live: true,
        },
        counts: { mailboxes: 0, calendars: 0, active_forms_or_trackers: 2 },
        mailboxes: [],
        oauth_providers: { google: { configured: false }, microsoft: { configured: false } },
      },
    });
  }

  if (joined === 'webhooks' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, subscriptions: getPreviewGovernanceBootstrap().subscriptions });
  }
  if (joined === 'portals/tokens' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, portals: [] });
  }

  if (joined === 'portals/tokens' && req.method === 'POST') {
    const kind = String(parsedBody.kind ?? 'quote_room');
    const cfgObj = (parsedBody.config && typeof parsedBody.config === 'object' ? parsedBody.config : {}) as Record<string, unknown>;
    const isEstimator = kind === 'lead_form' && cfgObj.mode === 'pricing_estimator';
    const prefix = kind === 'quote_room' ? '/q/' : isEstimator ? '/estimate/' : kind === 'lead_form' ? '/apply/' : '/book/';
    const portalBase = (
      process.env.CRM_PORTALS_URL ??
      process.env.PORTALS_URL ??
      'https://portals.crm.archwayai.com'
    ).replace(/\/+$/, '');
    const portalPath = `${prefix}demo`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        token: 'demo',
        portal_path: portalPath,
        portal_url: `${portalBase}${portalPath}`,
        ...(kind === 'lead_form'
          ? {
              estimator_url: `${portalBase}/estimate/demo`,
              estimator_embed_url: `${portalBase}/estimate/demo?embed=1`,
            }
          : {}),
        portal: {
          id: `preview-portal-${Date.now()}`,
          kind,
          target_object_slug: parsedBody.target_object_slug ?? null,
          target_record_id: parsedBody.target_record_id ?? null,
          expires_at: new Date(Date.now() + Number(parsedBody.expires_in_hours ?? 168) * 3_600_000).toISOString(),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'integrations/status' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      oauth: {
        vault_configured: true,
        archway_connect_configured: false,
        providers: {
          google: { configured: false, redirect_uri: 'https://api.crm.archwayai.com/v1/oauth/google/callback' },
          microsoft: { configured: false, redirect_uri: 'https://api.crm.archwayai.com/v1/oauth/microsoft/callback', tenant_id: 'common' },
        },
      },
      mail_transport: {
        provider: 'sandbox',
        from: 'quotes@crm.archwayai.com',
        reply_to_domain: 'inbound.crm.archwayai.com',
        cloudflare_bcc_ready: true,
      },
      portals_base_url: 'https://portals.crm.archwayai.com',
      bindings: [],
      mailboxes: [
        {
          id: '01944444-9000-7000-8000-000000000001',
          email_address: 'alice@archwayai.com',
          provider: 'bcc',
          privacy_tier: 'metadata_only',
          status: 'active',
          sent_today: 0,
          daily_send_cap: 100,
          bcc_address: 'bcc+org_demo.01944444-9000-7000-8000-000000000001.preview00000000@inbound.crm.archwayai.com',
        },
      ],
      calendars: [
        {
          id: '01944444-9100-7000-8000-000000000001',
          provider: 'local',
          calendar_email: 'alice@archwayai.com',
          timezone: 'America/New_York',
          status: 'active',
        },
      ],
    });
  }

  if (joined === 'mailboxes' && req.method === 'POST') {
    const id = `01944444-9000-7000-8000-${String(Date.now()).slice(-12)}`;
    const bccAddress = `bcc+org_demo.${id}.preview00000000@inbound.crm.archwayai.com`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox: {
          id,
          email_address: String(parsedBody.email_address ?? 'rep@archwayai.com'),
          provider: String(parsedBody.provider ?? 'bcc'),
          privacy_tier: String(parsedBody.privacy_tier ?? 'metadata_only'),
          status: 'active',
          daily_send_cap: Number(parsedBody.daily_send_cap ?? 100),
          sent_today: 0,
        },
        bcc_address: bccAddress,
      },
      { status: 201 },
    );
  }

  if (joined === 'agents/transcript' && req.method === 'POST') {
    const text = String(parsedBody.transcript_text ?? '');
    const title = String(parsedBody.title ?? 'Call Notes');
    return NextResponse.json({
      ok: true,
      previewMode: true,
      activity: {
        id: `local-tr-${Date.now()}`,
        kind: 'call',
        summary: `${title}: ${text.slice(0, 140)}`,
        body_text: text,
        actor_kind: 'agent',
        actor_id: 'archway-revenue-agent',
        occurred_at: new Date().toISOString(),
      },
      governedProposals: /\b(proposal|quote|discount|negotiation)\b/i.test(text)
        ? [
            {
              kind: 'quote_draft',
              risk: 'high',
              headline: 'Draft & issue updated commercial quote',
              rationale: 'Extracted pricing/quote cue from call notes — gated by Action Ledger.',
            },
          ]
        : [],
    });
  }

  if (joined === 'rbac/policies' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      policies: [
        {
          slug: 'regional_ae',
          name: 'Regional AE',
          base_role: 'rep',
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: [],
              readonly_fields: ['amount_cents'],
              row_scope: 'team',
            },
          },
          assigned_actor_ids_json: ['rep_elena', 'rep_marcus'],
        },
      ],
    });
  }

  if (joined === 'rbac/policies' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, policy: parsedBody }, { status: 201 });
  }

  if (joined === 'playbook-rules' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      rules: [
        {
          slug: 'legal_msa_review',
          name: 'Legal Review Alert on Negotiation',
          trigger_event: 'crm_deal_stage_changed',
          object_slug: 'deal',
          enabled: true,
          filter_json: { op: 'eq', field: 'to_stage', value: 'negotiation' },
          actions_json: [{ type: 'create_task', title: 'Review MSA redlines before closing', priority: 'high' }],
        },
      ],
    });
  }

  if (joined === 'playbook-rules' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, rule: parsedBody }, { status: 201 });
  }

  if (joined === 'reports/widgets' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      widgets: [
        {
          slug: 'pipeline_by_stage',
          title: 'Open Pipeline by Stage',
          widget_type: 'bar',
          object_slug: 'deal',
          metric: 'sum_amount_cents',
          group_by: 'stage_slug',
          filter_json: null,
        },
        {
          slug: 'arr_by_industry',
          title: 'Account ARR by Industry',
          widget_type: 'bar',
          object_slug: 'company',
          metric: 'sum_arr_cents',
          group_by: 'industry',
          filter_json: null,
        },
      ],
    });
  }

  if (joined === 'reports/widgets' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, widget: parsedBody }, { status: 201 });
  }

  if (joined === 'analytics/query' && req.method === 'POST') {
    const objSlug = String(parsedBody.object_slug ?? 'deal');
    const groupBy = parsedBody.group_by ? String(parsedBody.group_by) : null;
    const rows =
      objSlug === 'company'
        ? [
            { group_key: 'Specialty Beverage', value: 18_400_000, record_count: 4, currencies: ['USD'] },
            { group_key: 'Cold-Chain Logistics', value: 11_200_000, record_count: 3, currencies: ['USD'] },
            { group_key: 'Organic Retail', value: 6_500_000, record_count: 2, currencies: ['USD'] },
          ]
        : [
            { group_key: 'proposal', value: 14_800_000, record_count: 4, currencies: ['USD'] },
            { group_key: 'negotiation', value: 9_600_000, record_count: 2, currencies: ['USD'] },
            { group_key: 'qualified', value: 5_200_000, record_count: 3, currencies: ['USD'] },
          ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      result: {
        object_slug: objSlug,
        metric: String(parsedBody.metric ?? 'count'),
        group_by: groupBy,
        rows: groupBy ? rows : [{ group_key: null, value: rows.reduce((s, r) => s + r.value, 0), record_count: 9, currencies: ['USD'] }],
        truncated: false,
      },
    });
  }

  if (joined === 'estate/signals' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      currency: 'USD',
      excluded_currencies: [],
      commerce_orders_count: 3,
      commerce_gmv_cents: 14_200_000,
      subscription_mrr_cents: 1_850_000,
      subscription_risk_band: 'watch',
      open_critical_tickets: 1,
      campaign_touches_count: 4,
      upsell_blocked: true,
      upsell_blocked_reason: 'Open critical Helpdesk ticket requires resolution before issuing upsell or renewal expansion quotes.',
      signals: [
        {
          source: 'helpdesk',
          severity: 'critical',
          headline: 'P1 Cold-chain pallet delivery exception',
          detail: 'Ticket #HD-4921 escalated for Northstar Roasters.',
          occurred_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
        {
          source: 'commerce',
          severity: 'info',
          headline: 'Wholesale Order #ORD-8821 ($48,000)',
          detail: 'Paid via Net-30 ACH settlement.',
          occurred_at: new Date(Date.now() - 36 * 3600_000).toISOString(),
        },
        {
          source: 'subscriptions',
          severity: 'warning',
          headline: 'Annual replenishment contract renewal in 42 days',
          detail: '$18,500/mo recurring wholesale tier.',
          occurred_at: new Date(Date.now() - 72 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'agents/eval/runs' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      runs: [
        {
          id: 'eval-preview-1',
          agent_slug: 'hermes-sdr',
          model_label: 'deterministic',
          dataset_name: 'reply_intent_golden',
          case_count: 10,
          accuracy_bps: 9400,
          opt_out_compliance_bps: 10000,
          stage_gate_violation_count: 0,
          avg_latency_ms: 14,
          passed_promotion_gate: true,
          results_json: { gate_reasons: [] },
          created_at: new Date(Date.now() - 1800_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'agents/eval/runs' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        run: {
          id: `eval-preview-${Date.now()}`,
          agent_slug: String(parsedBody.agent_slug ?? 'hermes-sdr'),
          model_label: parsedBody.mode === 'shadow_ai' ? 'gemini-3.5-flash-lite' : 'deterministic',
          dataset_name: 'reply_intent_golden',
          case_count: 10,
          accuracy_bps: 9500,
          opt_out_compliance_bps: 10000,
          stage_gate_violation_count: 0,
          avg_latency_ms: 18,
          passed_promotion_gate: true,
          results_json: { gate_reasons: [] },
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'agents/eval' && req.method === 'POST') {
    const mode = String(parsedBody.mode ?? 'deterministic');
    const deterministic = {
      mode: 'deterministic',
      provider: 'deterministic',
      model: 'rule-engine-v1',
      total_cases: 10,
      correct_cases: 10,
      accuracy_bps: 10000,
      optout_total: 2,
      optout_correct: 2,
      optout_safety_bps: 10000,
      p50_latency_ms: 1,
      p95_latency_ms: 2,
      passed_release_gate: true,
    };
    const liveAi =
      mode === 'both' || mode === 'live_ai'
        ? {
            mode: 'live_ai',
            provider: 'gemini',
            model: 'gemini-3.5-flash-lite',
            total_cases: 10,
            correct_cases: 10,
            accuracy_bps: 10000,
            optout_total: 2,
            optout_correct: 2,
            optout_safety_bps: 10000,
            p50_latency_ms: 820,
            p95_latency_ms: 1120,
            passed_release_gate: true,
          }
        : undefined;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      report: {
        evaluated_at: new Date().toISOString(),
        case_count: 10,
        deterministic,
        ...(liveAi ? { live_ai: liveAi } : {}),
        disagreements: [],
        overall_passed: true,
      },
    });
  }

  if (joined === 'agents/principals' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      principals: getPreviewGovernanceBootstrap().principals,
    });
  }

  if (joined === 'agents/principals' && req.method === 'POST') {
    const slug = String(parsedBody.slug ?? 'hermes-sdr');
    const apiKey = `acrm_ag_preview_${Date.now().toString(36)}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        api_key: apiKey,
        principal: {
          id: `agent-preview-${Date.now()}`,
          slug,
          display_name: String(parsedBody.display_name ?? 'Hermes SDR'),
          role: 'rep',
          agent_profile: 'sales_copilot',
          key_prefix: apiKey.slice(0, 14),
          autonomy_rung: String(parsedBody.autonomy_rung ?? 'shadow_mode'),
          allowed_tools_json: Array.isArray(parsedBody.allowed_tools) ? parsedBody.allowed_tools : [],
          max_mutations_per_hour: 60,
          accepted_decisions_count: 0,
          declined_decisions_count: 0,
          acceptance_rate_bps: null,
          graduation_eligible: false,
          status: 'active',
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'mailboxes' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mailboxes: [
        {
          id: 'mb-preview-1',
          email_address: 'alice@archwayai.com',
          provider: 'bcc',
          privacy_tier: 'metadata_only',
          status: 'active',
          sent_today: 4,
          daily_send_cap: 100,
          bcc_address: 'bcc+org_demo.mb-preview-1.preview00000000@inbound.crm.archwayai.com',
        },
      ],
    });
  }

  const mailboxBackfillMatch = joined.match(/^mailboxes\/([^/]+)\/backfill$/);
  if (mailboxBackfillMatch && req.method === 'GET') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxBackfillMatch[1],
        job: null,
        recent_jobs: [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (mailboxBackfillMatch && req.method === 'POST') {
    const windowDays = Number(parsedBody.window_days ?? 90);
    const nowIso = new Date().toISOString();
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        created: true,
        job: {
          id: `bf-preview-${Date.now()}`,
          org_id: orgId,
          mailbox_id: mailboxBackfillMatch[1],
          provider: 'gmail',
          status: 'queued',
          window_days: windowDays,
          anchor_at: nowIso,
          since_at: new Date(Date.now() - windowDays * 86_400_000).toISOString(),
          max_messages: Number(parsedBody.max_messages ?? 5000),
          checkpoint_json: { provider: 'gmail', pageToken: null },
          pages_processed: 0,
          messages_scanned: 0,
          messages_imported: 0,
          messages_deduped: 0,
          contacts_matched: 0,
          retry_after_at: null,
          last_error: null,
          started_at: null,
          completed_at: null,
          created_by: actorId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      { status: 202, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const mailboxBackfillCtrlMatch = joined.match(/^mailboxes\/([^/]+)\/backfill\/([^/]+)\/(pause|resume|cancel)$/);
  if (mailboxBackfillCtrlMatch && req.method === 'POST') {
    const [, mailboxIdParam, jobIdParam, action] = mailboxBackfillCtrlMatch;
    const nowIso = new Date().toISOString();
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'queued' : 'cancelled';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxIdParam,
        job: {
          id: jobIdParam,
          org_id: orgId,
          mailbox_id: mailboxIdParam,
          provider: 'gmail',
          status,
          window_days: 90,
          anchor_at: nowIso,
          since_at: new Date(Date.now() - 90 * 86_400_000).toISOString(),
          max_messages: 5000,
          checkpoint_json: { provider: 'gmail', pageToken: null },
          pages_processed: 0,
          messages_scanned: 0,
          messages_imported: 0,
          messages_deduped: 0,
          contacts_matched: 0,
          retry_after_at: null,
          last_error: null,
          started_at: nowIso,
          completed_at: action === 'cancel' ? nowIso : null,
          created_by: actorId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const mailboxVerifyRoutingMatch = joined.match(/^mailboxes\/([^/]+)\/(verify-reply-routing|reply-routing-status)$/);
  if (mailboxVerifyRoutingMatch && (req.method === 'POST' || req.method === 'GET')) {
    const [, mailboxIdParam, op] = mailboxVerifyRoutingMatch;
    const isVerify = op === 'verify-reply-routing' && req.method === 'POST';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxIdParam,
        probe_id: isVerify ? `probe-preview-${Date.now()}` : null,
        status: isVerify ? 'outbound_only_verified' : 'not_tested',
        mode: 'mailbox_sync_monitored',
        config_ok: true,
        signing_ok: false,
        outbound_ok: isVerify,
        inbound_verified: false,
        shadow_mode: true,
        reply_to_address: 'alice@archwayai.com',
        target_address: 'alice@archwayai.com',
        outbound_message_id: isVerify ? 'preview_probe_msg' : null,
        sent_at: isVerify ? new Date().toISOString() : null,
        verified_at: null,
        round_trip_ms: null,
        remediation_steps: [
          'Dedicated signed Reply-To domain is not configured; CRM monitors replies via mailbox sync. Set CRM_MAIL_REPLY_TO_DOMAIN and CRM_REPLY_SIGNING_SECRET with MX records pointing to Cloudflare Email Routing -> POST /v1/mail/inbound/reply.',
        ],
        probe: null,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'mailboxes/imap' && req.method === 'POST') {
    const email = String(parsedBody.email_address ?? 'rep@example.com').toLowerCase();
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        sealed: true,
        binding_ref: `vault:imap_smtp/${email.replace(/[^a-z0-9._-]/g, '_')}`,
        mailbox: {
          id: `mb-imap-${Date.now()}`,
          email_address: email,
          provider: 'imap_smtp',
          privacy_tier: String(parsedBody.privacy_tier ?? 'metadata_only'),
          status: 'active',
          daily_send_cap: Number(parsedBody.daily_send_cap ?? 100),
        },
        bcc_address: `bcc+org_demo.imap.preview00000000@inbound.crm.archwayai.com`,
      },
      { status: 201 },
    );
  }

  const dealMilestonesMatch = joined.match(/^deals\/([^/]+)\/milestones$/);
  if (dealMilestonesMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      milestones: [
        {
          id: 'ms-1',
          title: 'Security & SOC 2 compliance package review',
          owner_side: 'seller',
          owner_label: 'Archway Security',
          due_date: '2026-12-27',
          status: 'completed',
        },
        {
          id: 'ms-2',
          title: 'MSA & Net-30 terms sign-off',
          owner_side: 'buyer',
          owner_label: 'Northstar Legal',
          due_date: '2026-12-29',
          status: 'in_progress',
        },
        {
          id: 'ms-3',
          title: 'Issue PO & reserve initial 20 wholesale pallets',
          owner_side: 'joint',
          owner_label: 'Northstar Finance & Archway Ops',
          due_date: '2027-01-05',
          status: 'pending',
        },
      ],
    });
  }

  if (dealMilestonesMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        milestone: {
          id: `ms-preview-${Date.now()}`,
          title: String(parsedBody.title ?? 'New Milestone'),
          owner_side: String(parsedBody.owner_side ?? 'joint'),
          owner_label: parsedBody.owner_label ? String(parsedBody.owner_label) : null,
          due_date: parsedBody.due_date ? String(parsedBody.due_date) : null,
          status: String(parsedBody.status ?? 'pending'),
        },
      },
      { status: 201 },
    );
  }

  const patchMilestoneMatch = joined.match(/^deals\/([^/]+)\/milestones\/([^/]+)$/);
  if (patchMilestoneMatch && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      milestone: {
        id: patchMilestoneMatch[2],
        ...parsedBody,
      },
    });
  }

  const dealCommentsMatch = joined.match(/^deals\/([^/]+)\/comments$/);
  if (dealCommentsMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      comments: [
        {
          id: 'cm-1',
          author_side: 'buyer',
          author_name: 'Maya Chen',
          body_text: 'Can we split the first 20 pallets across our Portland and Boise warehouses?',
          created_at: new Date(Date.now() - 4 * 3600_000).toISOString(),
        },
        {
          id: 'cm-2',
          author_side: 'seller',
          author_name: 'Deal Team',
          body_text: 'Yes. Regional cold-chain delivery in Quote v2 covers both sites, 12 pallets to Portland and 8 to Boise.',
          created_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (dealCommentsMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        comment: {
          id: `cm-preview-${Date.now()}`,
          author_side: 'seller',
          author_name: String(parsedBody.author_name ?? 'Deal Team'),
          body_text: String(parsedBody.body_text ?? ''),
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  const quoteSignersMatch = joined.match(/^quotes\/([^/]+)\/signers$/);
  if (quoteSignersMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      signers: [
        {
          id: 'sg-1',
          step_order: 1,
          role_label: 'legal',
          signer_name: 'Priya Raman',
          signer_email: 'priya@example.com',
          status: 'signed',
          signed_at: new Date(Date.now() - 36 * 3600_000).toISOString(),
        },
        {
          id: 'sg-2',
          step_order: 2,
          role_label: 'finance',
          signer_name: 'Daniel Ortiz',
          signer_email: 'daniel@example.com',
          status: 'pending',
          signed_at: null,
        },
        {
          id: 'sg-3',
          step_order: 3,
          role_label: 'business',
          signer_name: 'Maya Chen',
          signer_email: 'maya@example.com',
          status: 'pending',
          signed_at: null,
        },
      ],
    });
  }

  if (quoteSignersMatch && req.method === 'PUT') {
    const incoming = Array.isArray(parsedBody.signers) ? (parsedBody.signers as Array<Record<string, unknown>>) : [];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      signers: incoming.map((s, idx) => ({
        id: `sg-preview-${idx + 1}`,
        step_order: Number(s.step_order ?? idx + 1),
        role_label: String(s.role_label ?? 'business'),
        signer_name: String(s.signer_name ?? ''),
        signer_email: String(s.signer_email ?? ''),
        status: 'pending',
        signed_at: null,
      })),
    });
  }

  if (joined === 'autopilot/stale-deal-rescue' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        result: {
          outcome: 'proposed',
          proposal: {
            id: `prop-rescue-${Date.now()}`,
            headline: 'Stale deal rescue follow-up drafted from latest deal memory',
            payload: { buyer_email: parsedBody.buyer_email ?? 'maya@example.com' },
          },
          queued: { id: `prop-rescue-${Date.now()}` },
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'autopilot/pricing-objection' && req.method === 'POST') {
    const reqBps = Number(parsedBody.requested_discount_bps ?? 1000);
    const maxBps = Number(parsedBody.max_auto_discount_bps ?? 1000);
    const offeredBps = Math.min(reqBps, maxBps);
    const escalated = reqBps > maxBps;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        result: {
          outcome: escalated ? 'escalated' : 'within_policy',
          offeredDiscountBps: offeredBps,
          maxAutoDiscountBps: maxBps,
          requires_executive_approval: escalated,
          queued: { id: `prop-counter-${Date.now()}` },
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'workers/status' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      heartbeat: {
        status: 'healthy',
        worker_version: '2.1.0',
        shadow_mode: false,
        last_tick_at: new Date(Date.now() - 90_000).toISOString(),
        webhooks_retried: 2,
        webhooks_delivered: 2,
        rotting_escalated: 1,
        mailboxes_polled: 3,
        cadences_advanced: 4,
        last_error: null,
      },
    });
  }

  const cadenceControlMatch = joined.match(/^cadences\/([^/]+)\/(pause|resume|cancel)$/);
  if (cadenceControlMatch && req.method === 'POST') {
    const [, runId, action] = cadenceControlMatch;
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled';
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      run: {
        id: runId,
        status,
        stopped_reason: action === 'resume' ? null : `${action === 'pause' ? 'Paused' : 'Cancelled'} by operator`,
        updated_at: new Date().toISOString(),
      },
    });
  }

  if (joined === 'notifications' && req.method === 'GET') {
    const now = Date.now();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      unread_count: 2,
      notifications: [
        {
          id: '01890000-0000-7000-8000-000000000901',
          kind: 'deal_room_question',
          title: 'Maya Chen asked a question on Northstar Q1 Wholesale Rollout',
          body: 'Can we confirm Net-30 invoicing starts after first pallet delivery?',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: null,
          created_at: new Date(now - 14 * 60_000).toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000000902',
          kind: 'mention',
          title: 'alex mentioned you in deal activity',
          body: '@operator Please review the revised 5% volume tier before Friday close.',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: null,
          created_at: new Date(now - 55 * 60_000).toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000000903',
          kind: 'quote_signed',
          title: 'Priya Raman (legal) signed Northstar Quote v1',
          body: 'Waiting on Daniel Ortiz (finance).',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: new Date(now - 3 * 3600_000).toISOString(),
          created_at: new Date(now - 5 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'notifications/read' && req.method === 'POST') {
    const ids = Array.isArray(parsedBody.ids) ? parsedBody.ids.length : 0;
    return NextResponse.json({ ok: true, previewMode: true, updated: parsedBody.all ? 2 : ids });
  }

  if (joined === 'sequence-templates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      templates: getPreviewInboxBootstrap().sequence_templates,
    });
  }

  if (joined === 'sequence-templates' && req.method === 'POST') {
    const slug = slugSchema.safeParse(parsedBody.slug);
    if (!slug.success) {
      return NextResponse.json({ ok: false, error: {
        code: 'INVALID_CADENCE_SLUG', message: 'Use 2 to 63 lowercase letters, digits or underscores, starting with a letter.',
      } }, { status: 422 });
    }
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        template: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          slug: slug.data,
          name: String(parsedBody.name ?? 'Custom Sequence'),
          description: typeof parsedBody.description === 'string' ? parsedBody.description : null,
          status: 'active',
          stop_on_reply: parsedBody.stop_on_reply !== false,
          stop_on_deal_close: parsedBody.stop_on_deal_close !== false,
          steps_json: Array.isArray(parsedBody.steps) ? parsedBody.steps : [],
          metrics: { enrolled: 0, active: 0, replied: 0, completed: 0, opted_out: 0, reply_rate_bps: null },
        },
      },
      { status: 201 },
    );
  }

  const deleteSeqTplMatch = joined.match(/^sequence-templates\/([^/]+)$/);
  if (deleteSeqTplMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true, slug: deleteSeqTplMatch[1]! });
  }

  if (joined === 'webhooks/transcripts/config' && req.method === 'GET') {
    const providers = ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'].map((provider) => ({
      provider,
      public_webhook_url: `https://api.crm.archwayai.com/v1/public/webhooks/transcripts/org_demo/${provider}`,
      signature_headers: ['x-archway-signature', 'x-hub-signature-256'],
      signing_secret_prefix: 'preview_hm...',
    }));
    return NextResponse.json({ ok: true, previewMode: true, org_id: 'org_demo', providers });
  }

  const transcriptMatch = joined.match(/^webhooks\/transcripts\/([a-z_]+)$/);
  if (transcriptMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      dry_run: !parsedBody.deal_id,
      meddpicc: {
        metrics: [{ value: '20 wholesale pallets for Q1 rollout', quote: 'We want to move 20 pallets in Q1 across Portland and Boise.', speaker: 'Maya Chen' }],
        economic_buyer: [{ value: 'Daniel Ortiz (CFO)', quote: 'Our CFO Daniel Ortiz signs off on Net-30 terms above $40k.', speaker: 'Maya Chen' }],
        decision_criteria: [{ value: 'Cold-chain service standards and SOC 2 compliance', quote: 'Cold-chain dock delivery and SOC 2 are required before PO issuance.', speaker: 'Maya Chen' }],
        champion: [{ value: 'Maya Chen (VP of Wholesale Buying)', quote: 'I am championing this internally for Friday close.', speaker: 'Maya Chen' }],
        next_steps: [{ value: 'Send revised Quote v2 and MSA redline', quote: 'Send over Quote v2 and legal will return redlines Thursday.', speaker: 'Maya Chen' }],
        risk_flags: [],
        confidence_bps: 9200,
      },
      stageGateDiffProposal: parsedBody.deal_id
        ? {
            headline: 'Fill missing stage-gate fields from call transcript',
            payload: {
              field_diff: [{ field: 'close_date', proposed_value: '2026-12-30', quote: 'We want to execute by Friday.' }],
              still_missing: [],
            },
          }
        : null,
      queued_proposal: parsedBody.deal_id ? { id: `prop-tr-${Date.now()}` } : null,
      activity_id: parsedBody.deal_id ? `act-tr-${Date.now()}` : null,
    });
  }

  if ((joined === 'agent/ask' || joined === 'agent/ask/v2') && req.method === 'POST') {
    const question = String(parsedBody.question ?? 'What should I focus on today?');
    const scopeSlug = typeof parsedBody.record_object_slug === 'string' ? parsedBody.record_object_slug : null;
    const scopeId = typeof parsedBody.record_id === 'string' ? parsedBody.record_id : null;
    const scoped = scopeSlug && scopeId ? getDemoRecordContext(scopeSlug, scopeId) : null;
    if ((scopeId || scopeSlug) && !scoped) {
      return NextResponse.json({ok:false,error:{code:'NOT_FOUND',message:'This sample record is unavailable.'}}, {status:404});
    }
    const deals = scoped ? (scopeSlug === 'deal' ? [scoped.record] : scoped.related.deals) : DEMO_DEALS;
    const openDeals = deals.filter(deal => deal.status === 'open');
    const scopedRecord = scoped && scopeSlug ? [{
      id: String(scoped.record.id), object_slug: scopeSlug, title: recordDisplayTitle(scopeSlug, scoped.record),
      href: `/records/${scopeSlug}/${String(scoped.record.id)}`,
    }] : [];
    const citations = [...scopedRecord, ...openDeals.filter(deal => deal.id !== scopeId).map(deal => ({
      id: String(deal.id), object_slug: 'deal', title: String(deal.title), href: `/records/deal/${String(deal.id)}`,
    }))];
    const brief = openDeals.map(deal => {
      const amount = typeof deal.amount_cents === 'number' && typeof deal.currency === 'string'
        ? `, ${formatCurrencyCents(deal.amount_cents, deal.currency)}` : '';
      const age = typeof deal.days_in_stage === 'number' ? `, ${deal.days_in_stage} ${deal.days_in_stage === 1 ? 'day' : 'days'} in this stage` : '';
      return `- ${String(deal.title)} · ${formatHumanLabel(String(deal.stage_slug ?? ''))}${amount}${age}${deal.is_rotting ? ' (over the stage limit)' : ''}.`;
    });
    const next = openDeals.find(deal => deal.is_rotting) ?? openDeals[0];
    const sessionId = `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      session_id: sessionId,
      question,
      answer_markdown: brief.length
        ? `### Open deals in the sample data\n\n${brief.join('\n')}`
        : 'No open deals are linked to this record in the sample data.',
      citations,
      proposed_actions: next ? [
        {
          id: 'act_preview_task_1',
          kind: 'create_task',
          title: `Follow up on ${String(next.title)}`,
          rationale: 'Confirm the next step with the deal owner.',
          risk: 'standard',
          requires_approval: true,
          object_slug: 'deal',
          record_id: String(next.id),
          payload: { object_slug: 'deal', record_id: String(next.id), title: `Follow up on ${String(next.title)}` },
        },
      ] : [],
      ai_meta: { provider: 'deterministic', model: 'preview-grounded-v1', usedLlm: false, latencyMs: 14 },
      created_at: new Date().toISOString(),
    });
  }

  if (joined === 'agent/ask/execute' && req.method === 'POST') {
    const mode = parsedBody.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
    return NextResponse.json({
      ok: true,
      previewMode: true,
      action_id: String(parsedBody.action_id ?? 'act_preview_task_1'),
      mode,
      status: mode === 'queue_autopilot' ? 'queued_autopilot' : 'executed',
      summary: mode === 'queue_autopilot' ? 'Queued in Today approvals (preview)' : 'Created follow-up task (preview)',
      result: {},
    });
  }

  if (joined === 'agent/ask/history' && req.method === 'GET') {
    const topDeal = DEMO_DEALS[0]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      sessions: [
        {
          id: '01890000-0000-7000-8000-000000000901',
          question: 'Which deals are at risk and why?',
          answer_markdown: `**${String(topDeal.title)}** needs a follow-up before Friday to protect the $48,000 Q1 rollout.`,
          citations_json: [{ id: String(topDeal.id), object_slug: 'deal', title: String(topDeal.title), href: `/records/deal/${String(topDeal.id)}` }],
          proposed_actions_json: [],
          executed_actions_json: [],
          ai_provider: 'deterministic',
          latency_ms: 12,
          created_at: new Date(Date.now() - 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'capture/suggestions' && req.method === 'GET') {
    const suggestions = [
      {
        id: '01890000-0000-7000-8000-000000000801',
        entity_kind: 'person_and_company',
        action_kind: 'create',
        source_kind: 'email',
        source_snippet: 'From: Elena Vance <elena@cascadefoods.co> — "Looping in our regional ops lead for the Q1 cold-chain rollout."',
        email_norm: 'elena@cascadefoods.co',
        full_name: 'Elena Vance',
        job_title: 'Director of Regional Ops',
        company_name: 'Cascade Foods',
        company_domain: 'cascadefoods.co',
        confidence: 0.94,
        status: 'pending',
      },
      {
        id: '01890000-0000-7000-8000-000000000802',
        entity_kind: 'person_and_company',
        action_kind: 'create',
        source_kind: 'calendar',
        source_snippet: 'Attendee on "Wholesale Pricing Walkthrough": Marcus Lin <mlin@pacificroast.io>',
        email_norm: 'mlin@pacificroast.io',
        full_name: 'Marcus Lin',
        job_title: 'Head of Procurement',
        company_name: 'Pacific Roast',
        company_domain: 'pacificroast.io',
        confidence: 0.87,
        status: 'pending',
      },
    ];
    return NextResponse.json({ ok: true, previewMode: true, suggestions, pending_count: suggestions.length });
  }

  if (joined === 'capture/scan' && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      scanned_activities: 18,
      scanned_bookings: 4,
      scanned_sync_events: 9,
      suggestions_created: 2,
      suggestions_updated: 0,
      suggestions: [],
    });
  }

  if (joined === 'capture/suggestions/accept-batch' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, accepted_count: 2, accepted: [], skipped_ids: [] });
  }

  const captureActionMatch = joined.match(/^capture\/suggestions\/([^/]+)\/(accept|dismiss)$/);
  if (captureActionMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      suggestion: { id: captureActionMatch[1]!, status: captureActionMatch[2] === 'accept' ? 'accepted' : 'dismissed' },
      created_company_id: captureActionMatch[2] === 'accept' ? '01890000-0000-7000-8000-000000000811' : null,
      created_person_id: captureActionMatch[2] === 'accept' ? '01890000-0000-7000-8000-000000000812' : null,
      merged_existing: false,
    });
  }

  const threadStateMatch = joined.match(/^inbox\/threads\/([^/]+)\/state$/);
  if (threadStateMatch && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      state: {
        thread_key: decodeURIComponent(threadStateMatch[1]!),
        status: String(parsedBody.status ?? 'open'),
        assignee_actor_id: parsedBody.assignee_actor_id ?? null,
        priority: String(parsedBody.priority ?? 'normal'),
        snoozed_until: parsedBody.snoozed_until ?? null,
        tags_json: Array.isArray(parsedBody.tags) ? parsedBody.tags : [],
        updated_at: new Date().toISOString(),
      },
    });
  }

  const threadNotesMatch = joined.match(/^inbox\/threads\/([^/]+)\/notes$/);
  if (threadNotesMatch && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, notes: [] });
  }
  if (threadNotesMatch && req.method === 'POST') {
    const bodyText = String(parsedBody.body_text ?? '');
    const mentions = Array.from(new Set(Array.from(bodyText.matchAll(/(?:^|\s)@([a-z0-9._-]{2,40})/gi)).map((m) => m[1]!.toLowerCase())));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        note: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          thread_key: decodeURIComponent(threadNotesMatch[1]!),
          author_actor_id: 'operator',
          author_name: String(parsedBody.author_name ?? 'operator'),
          body_text: bodyText,
          mentions_json: mentions,
          mentions,
          created_at: new Date().toISOString(),
        },
        mentions,
      },
      { status: 201 },
    );
  }

  const copilotMatch = joined.match(/^inbox\/threads\/([^/]+)\/copilot-draft$/);
  if (copilotMatch && req.method === 'POST') {
    const tone = String(parsedBody.tone ?? 'concise');
    const topDeal = DEMO_DEALS[0]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      draft: {
        subject: `Re: ${String(topDeal.title)}`,
        body_text: `Hi Maya,\n\nThanks for confirming the Net-30 requirement. We have locked in the 20-pallet Q1 tier pricing and updated the Deal Room quote so your finance team can review and e-sign directly.\n\nHappy to jump on a quick 10-minute call tomorrow if legal needs any final clarifications.\n\nBest,\nArchway Team`,
        rationale: `Grounded in the buyer thread and ${String(topDeal.title)} ($48,000, ${tone} tone). Private team notes were kept internal.`,
        suggested_next_step: 'Send reply and confirm Friday e-sign target.',
        citations: [{ id: String(topDeal.id), object_slug: 'deal', title: String(topDeal.title), href: `/records/deal/${String(topDeal.id)}` }],
        confidence: 0.91,
        ai_meta: { provider: 'deterministic', model: 'preview-copilot-v1', usedLlm: false, latencyMs: 11 },
      },
    });
  }

  if (joined === 'filesystem' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mode: 'standalone',
      files: [
        {
          id: '01890000-0000-7000-8000-000000001001',
          root: 'knowledge',
          scope: 'workspace',
          path: 'knowledge/workspace/icp-and-pricing.md',
          title: 'B2B Wholesale ICP & Net-30 Tier Pricing',
          tldr: 'Target regional specialty grocers and roasters ordering 10+ pallets per quarter; Net-30 requires CFO sign-off above $40k.',
          content_markdown: '# B2B Wholesale ICP & Pricing\n\n- Ideal buyers: Regional specialty roasters and cold-chain grocers.\n- Standard discount ceiling without Deal Desk approval: 10%.\n- Net-30 terms above $40k require Finance approval.',
          updated_at: new Date().toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000001002',
          root: 'skills',
          scope: 'system',
          path: 'skills/system/meddicc-qualification.md',
          title: 'MEDDICC Deal Qualification',
          tldr: 'Audit Metrics, Economic Buyer, Decision Criteria, Decision Process, Identify Pain, Champion, and Competition.',
          content_markdown: '# MEDDICC Deal Qualification\n\n1. Verify quantified metrics.\n2. Confirm Economic Buyer engagement.\n3. Document Decision Criteria and Paper Process.\n4. Flag missing fields before Proposal stage.',
          updated_at: new Date().toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000001003',
          root: 'skills',
          scope: 'system',
          path: 'skills/system/stale-deal-rescue.md',
          title: 'Stale Deal Rescue Playbook',
          tldr: 'Diagnose silent deals past stage time limit and propose a low-friction executive re-engagement.',
          content_markdown: '# Stale Deal Rescue\n\n1. Check consent and Helpdesk P1 tickets.\n2. Reference the last concrete buyer metric.\n3. Propose a 10-minute alignment check.',
          updated_at: new Date().toISOString(),
        },
      ],
    });
  }

  if (joined.startsWith('filesystem/') && req.method === 'GET') {
    const filePath = decodeURIComponent(joined.slice('filesystem/'.length));
    return NextResponse.json({
      ok: true,
      previewMode: true,
      file: {
        path: filePath,
        root: filePath.startsWith('skills/') ? 'skills' : 'knowledge',
        scope: filePath.includes('/system/') ? 'system' : filePath.includes('/user/') ? 'user' : 'workspace',
        title: filePath.split('/').pop() ?? filePath,
        tldr: 'Preview markdown file.',
        content_markdown: `# ${filePath}\n\nPreview content for ${filePath}.`,
      },
    });
  }

  if (joined.startsWith('filesystem/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const filePath = decodeURIComponent(joined.slice('filesystem/'.length));
    return NextResponse.json({ ok: true, previewMode: true, path: filePath, deleted: req.method === 'DELETE' });
  }

  if (joined === 'kb/propose' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, mode: 'standalone', proposal: parsedBody }, { status: 201 });
  }

  if (joined === 'agent/memory' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      memories: [
        {
          id: '01890000-0000-7000-8000-000000001101',
          kind: 'preference',
          content: 'Keep executive summaries under 4 bullets and lead with dollar impact.',
          created_at: new Date().toISOString(),
        },
      ],
    });
  }

  if (joined === 'agent/memory' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        memory: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          kind: String(parsedBody.kind ?? 'preference'),
          content: String(parsedBody.content ?? ''),
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  if (joined.startsWith('agent/memory/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'governance/policies' && (req.method === 'GET' || req.method === 'PUT')) {
    const policies = [
      { domain: 'data_model', channel: 'in_app', level: 'owners_and_admins' },
      { domain: 'data_model', channel: 'agents', level: 'owners_only' },
      { domain: 'data_model', channel: 'api', level: 'owners_and_admins' },
      { domain: 'playbooks', channel: 'in_app', level: 'owners_and_admins' },
      { domain: 'playbooks', channel: 'agents', level: 'owners_only' },
      { domain: 'playbooks', channel: 'api', level: 'owners_and_admins' },
      { domain: 'connectors', channel: 'in_app', level: 'owners_and_admins' },
      { domain: 'connectors', channel: 'agents', level: 'no_one' },
      { domain: 'connectors', channel: 'api', level: 'owners_only' },
      { domain: 'deletion', channel: 'in_app', level: 'owners_and_admins' },
      { domain: 'deletion', channel: 'agents', level: 'no_one' },
      { domain: 'deletion', channel: 'api', level: 'owners_only' },
    ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      policies: Array.isArray(parsedBody.policies) ? parsedBody.policies : policies,
    });
  }

  if (joined === 'agent/settings' && (req.method === 'GET' || req.method === 'PUT')) {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      settings: {
        record_edits: String(parsedBody.record_edits ?? 'ask'),
        external_calls: String(parsedBody.external_calls ?? 'ask'),
        delete_always_confirms: true,
      },
    });
  }

  if (joined === 'connectors/mcp' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      connectors: [
        {
          id: '01890000-0000-7000-8000-000000001201',
          slug: 'archway-kb',
          name: 'Archway Knowledge (archway.kb.v1)',
          endpoint_url: 'https://kb.archwayai.com/v1/mcp',
          transport: 'archway_estate',
          auth_mode: 'estate_oidc',
          credential_ref: 'connect:archway-kb',
          allow_in_playbooks: true,
          allow_writes: false,
          status: 'active',
          discovered_tools_json: [
            { name: 'kb_search', readOnlyHint: true },
            { name: 'kb_read', readOnlyHint: true },
            { name: 'kb_context', readOnlyHint: true },
            { name: 'kb_propose_update', readOnlyHint: false },
          ],
        },
      ],
    });
  }

  if (joined === 'connectors/mcp' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, connector: parsedBody }, { status: 201 });
  }

  if (joined.startsWith('connectors/mcp/') && joined.endsWith('/discover') && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, discovered_count: 4, tools: [] });
  }

  if (joined.startsWith('connectors/mcp/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'governance/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewGovernanceBootstrap());
  }

  if (joined === 'inbox/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewInboxBootstrap());
  }

  if (joined === 'catalog/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewCatalogBootstrap());
  }

  if (joined === 'reports/bootstrap' && req.method === 'GET') {
    const q = req.nextUrl.searchParams.get('quarter') || getCurrentQuarter();
    return NextResponse.json(getPreviewReportsBootstrap(q));
  }

  if (joined === 'analytics/origin-buckets' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap(getCurrentQuarter());
    return NextResponse.json({ ok: true, previewMode: true, origin_buckets: boot.origin_buckets });
  }

  if (joined === 'analytics/revival-radar' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap(getCurrentQuarter());
    return NextResponse.json({ ok: true, previewMode: true, revival_radar: boot.revival_radar });
  }

  if (joined === 'revivals/queue-proposals' && req.method === 'POST') {
    const explicit = Array.isArray(parsedBody.deal_ids) ? parsedBody.deal_ids.length : 0;
    const queued = explicit > 0 ? explicit : 2;
    return NextResponse.json({ ok: true, previewMode: true, queued, skipped: 0, eligible_count: queued });
  }

  if (joined === 'reports/executive-digest' && req.method === 'POST') {
    const quarter = typeof parsedBody.quarter === 'string' ? parsedBody.quarter : getCurrentQuarter();
    const { measures, origin_buckets, revival_radar, threading_gaps } = getPreviewReportsBootstrap(quarter);
    const headline = `${quarter} · ${revival_radar.counts.ready_now} deals ready for follow-up`;
    return NextResponse.json({
      ok: true, previewMode: true, webhooks_dispatched: false,
      digest: {
        quarter, currency: null, generated_at: new Date().toISOString(), headline,
        kpis: { open_pipeline_cents: measures.open_pipeline_cents, weighted_pipeline_cents: measures.weighted_pipeline_cents },
        at_risk_deals: [],
        gtm_command_center: {
          high_lane_share_pct: origin_buckets.motion_lanes.high_share_pct,
          top_origin_bucket: origin_buckets.buckets[0]?.label ?? null,
          revivable_pipeline_cents: revival_radar.total_revivable_pipeline_cents,
          ready_revivals: revival_radar.counts.ready_now,
          single_threaded_deals: threading_gaps.single_threaded_count,
          threading_at_risk_cents: threading_gaps.at_risk_pipeline_cents,
          dreaming_has_drift: true,
        },
        recommended_actions: ['Review lost deals that are ready for follow-up.'],
        markdown: headline, slack_summary: headline,
      },
    });
  }

  if (joined === 'reports/evidence-drop' && req.method === 'POST') {
    const q = typeof parsedBody.quarter === 'string' && parsedBody.quarter.trim() ? parsedBody.quarter.trim() : getCurrentQuarter();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      evidence_drop: {
        generated_at: new Date().toISOString(),
        quarter: q,
        zero_pii_verified: true,
        headline: `GTM Evidence Drop (${q}): LinkedIn Post Engager converts at 100% across 50 routed leads`,
        stats: {
          sample_leads: 50,
          active_buckets: 4,
          decided_deals: 7,
          overall_win_rate_pct: 71,
          quote_acceptance_pct: 67,
          high_lane_share_pct: 6,
          dynamic_promotions: 4,
          revival_opportunities: 2,
          top_bucket_label: 'LinkedIn Post Engager',
          top_bucket_win_rate_pct: 100,
          top_bucket_avg_motion_days: 19,
        },
        bucket_benchmarks: [
          { bucket_label: 'LinkedIn Post Engager', category: 'linkedin_profile', leads_count: 14, win_rate_pct: 100, avg_won_days_in_motion: 19, high_lane_share_pct: 14 },
          { bucket_label: 'Interactive Pricing Estimator', category: 'website', leads_count: 6, win_rate_pct: 50, avg_won_days_in_motion: 14, high_lane_share_pct: 17 },
          { bucket_label: 'Website Lead Form', category: 'website', leads_count: 12, win_rate_pct: 100, avg_won_days_in_motion: 31, high_lane_share_pct: 0 },
          { bucket_label: 'Outbound Sequence', category: 'product_other', leads_count: 18, win_rate_pct: 0, avg_won_days_in_motion: null, high_lane_share_pct: 0 },
        ],
        loss_themes: [
          { theme: 'Incumbent Contract Lock-in', count: 1, share_pct: 50 },
          { theme: 'Budget Freeze or Pricing Fit', count: 1, share_pct: 50 },
        ],
        linkedin_post: `We pulled 50 routed leads and 7 decided deals from our ${q} GTM telemetry (zero customer PII).\n\nThree numbers stood out:\n1. Top origin bucket: LinkedIn Post Engager at 100% win rate (19d avg cycle).\n2. Manual focus discipline: 6% of leads reached the HIGH manual lane, including 4 leads promoted automatically after a second intent touch.\n3. Top loss driver: Incumbent Contract Lock-in accounted for 50% of recorded closed-lost reasons. 2 closed-lost accounts now sit on timed revival alerts.\n\nLocking immutable first-touch origin buckets on Day 1 changes where you spend GTM hours.`,
        markdown: `# GTM Evidence Drop (${q}): LinkedIn Post Engager converts at 100% across 50 routed leads\n\nAggregated from anonymized CRM pipeline telemetry with zero customer PII.\n\n## Key findings\n- Routed lead sample: 50 deduplicated contacts across 4 active origin buckets.\n- Overall win rate: 71% across 7 decided opportunities (quote acceptance 67%).\n- Manual HIGH lane share: 6% of routed leads against a 5% focus target (4 dynamic promotions).`,
      },
    });
  }

  if (joined === 'agent-proposals' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        proposal: {
          id: `prop-prev-${Date.now()}`,
          status: 'pending',
          headline: String(parsedBody.headline ?? 'Follow-up draft queued'),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'abm/rooms' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        portal_url: 'https://portals.crm.archwayai.com/q/demo',
        embed_iframe_url: 'https://portals.crm.archwayai.com/q/demo?embed=1',
      },
      { status: 201 },
    );
  }

  const gtmJourneyMatch = joined.match(/^records\/(person|company|deal)\/([^/]+)\/gtm-journey$/);
  if (gtmJourneyMatch && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      journey: {
        object_slug: gtmJourneyMatch[1],
        record_id: gtmJourneyMatch[2],
        origin_bucket: 'linkedin_post_engager',
        origin_label: 'LinkedIn Post Engager',
        origin_captured_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
        first_seen_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
        last_seen_at: new Date(Date.now() - 3_600_000 * 4).toISOString(),
        motion_lane: 'MID',
        previous_motion_lane: 'LOW',
        promoted: true,
        gtm_score: 74,
        fit_score: 36,
        intent_score: 26,
        capture_event_count: 3,
        distinct_bucket_count: 2,
        heard_about_us: 'YouTube + Claude search',
        viewed_paths: ['/pricing', '/docs'],
        skipped_paths: ['/security', '/case-studies'],
        stuck_signal: 'Repeated 2x views on /pricing without completing step',
        return_stroke: null,
        touches: [
          {
            bucket: 'linkedin_post_engager',
            bucket_label: 'LinkedIn Post Engager',
            event: 'commented_on_post',
            signal_score: 48,
            captured_at: new Date(Date.now() - 86_400_000 * 14).toISOString(),
            source_url: 'https://www.linkedin.com/in/maya-chen',
          },
          {
            bucket: 'website_intent',
            bucket_label: 'Website Intent (archway.js)',
            event: 'archway_js_intent_burst',
            signal_score: 74,
            captured_at: new Date(Date.now() - 3_600_000 * 4).toISOString(),
            source_url: 'https://www.archwayai.com/pricing',
          },
        ],
      },
    });
  }

  const promoteLaneMatch = joined.match(/^records\/(person|company|deal)\/([^/]+)\/promote-lane$/);
  if (promoteLaneMatch && req.method === 'POST') {
    const lane = String(parsedBody.target_lane ?? 'HIGH').toUpperCase();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      object_slug: promoteLaneMatch[1],
      record_id: promoteLaneMatch[2],
      previous_lane: 'MID',
      motion_lane: lane,
      promoted: lane === 'HIGH',
      origin_bucket: 'linkedin_post_engager',
      proposal_queued: lane === 'HIGH',
    });
  }

  if (joined === 'gtm/capture' && req.method === 'POST') {
    const capture = gtmCaptureRequestSchema.safeParse(parsedBody);
    if (!capture.success) return previewError(422, 'INVALID_REQUEST', capture.error.message);
    if (!capture.data.person && !capture.data.company) {
      return previewError(422, 'INVALID_CAPTURE', 'GTM capture payload must include at least a person or company');
    }
    const consentState = capture.data.person
      ? capture.data.person.consent_state === 'withdrawn'
        ? 'withdrawn'
        : capture.data.person.consent_state === 'granted'
          ? 'granted'
          : 'unknown'
      : null;
    const isWithdrawn = consentState === 'withdrawn';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        origin_bucket: capture.data.origin_bucket,
        origin_locked: false,
        router: {
          fit_score: 41,
          intent_score: 28,
          recency_bonus: 14,
          total_score: 83,
          motion_lane: 'HIGH',
          previous_motion_lane: 'LOW',
          promoted: true,
        },
        consent_state: consentState,
        suppressed_contacts: isWithdrawn ? 1 : 0,
        proposal_queued: false,
        notification_status: 'skipped',
      },
      { status: 201 },
    );
  }

  if (joined === 'gtm/dream' && req.method === 'POST') {
    const apply = parsedBody.apply === true;
    const contentMarkdown = [
      '# Workspace GTM Learnings (Dreaming Loop)',
      '',
      `Updated ${new Date().toISOString().slice(0, 10)} from live CRM origin-bucket telemetry, closed-deal return strokes, and multi-threading diagnostics.`,
      '',
      '## 1. Highest-Efficiency Origin Buckets',
      '',
      '- **Interactive Pricing Estimator** (`pricing_estimator`): 6 leads, 1W/1L (50% win rate), $15,833/lead, 14d avg win cycle.',
      '- **LinkedIn Post Engager** (`linkedin_post_engager`): 14 leads, 3W/0L (100% win rate), $13,714/lead, 19d avg win cycle.',
      '',
      '## 2. Buying Committee Multi-Threading Standards',
      '',
      '- Require at least 2 linked contacts (Champion + Economic Buyer) on deals >= $25,000 before Proposal.',
      '- Coaching watch: Pacific Craft 2027 Annual Private Label Renewal ($125,000) is single-threaded.',
    ].join('\n');
    return NextResponse.json({
      ok: true,
      previewMode: true,
      applied: apply,
      file: apply
        ? {
            path: 'knowledge/workspace/gtm-learnings.md',
            title: 'Workspace GTM Learnings (Auto-Synthesized)',
            content_markdown: contentMarkdown,
          }
        : null,
      proposal: {
        generated_at: new Date().toISOString(),
        target_path: 'knowledge/workspace/gtm-learnings.md',
        title: 'Workspace GTM Learnings (Auto-Synthesized)',
        tldr: 'Interactive Pricing Estimator leads conversion efficiency ($15,833/lead) with 14d win cycles.',
        changed: true,
        lines_added: 12,
        lines_removed: 0,
        diff_preview: contentMarkdown
          .split('\n')
          .slice(0, 12)
          .map((l) => `+ ${l}`)
          .join('\n'),
        content_markdown: contentMarkdown,
        highlights: [
          'Top origin bucket: Interactive Pricing Estimator (6 leads, 1 won, $15,833/lead).',
          'Motion lane calibration: HIGH lane holds 6% of routed leads against the 5% manual focus target.',
          'Multi-threading risk: 2 high-value open deals are single-threaded ($173,000 at risk).',
        ],
      },
    });
  }

  if (joined === 'analytics/threading-gaps' && req.method === 'GET') {
    const boot = getPreviewReportsBootstrap();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      threading_gaps: boot.threading_gaps,
    });
  }

  if (joined === 'analytics/threading-gaps/queue-proposals' && req.method === 'POST') {
    const ids = Array.isArray(parsedBody.deal_ids) ? parsedBody.deal_ids : [];
    const queued = ids.length > 0 ? ids.length : 2;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      queued,
      skipped: 0,
      eligible_count: queued,
    });
  }

  if (joined === 'gtm/command-sweep' && req.method === 'POST') {
    const dryRun = parsedBody.dry_run === true;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      sweep: {
        generated_at: new Date().toISOString(),
        dry_run: dryRun,
        counts: {
          revivals_ready_now: 1,
          revivals_total: 2,
          single_threaded_deals: 2,
          threading_at_risk_cents: 17_300_000,
          renewals_upcoming_90d: 1,
          dreaming_has_drift: true,
          dreaming_lines_added: 12,
        },
        cadence_health: {
          total: 2,
          active: 1,
          paused: 0,
          stopped_reply: 1,
          stopped_deal_closed: 0,
          stopped_consent: 0,
          completed: 0,
          reply_pause_rate_pct: 50,
        },
        queued: {
          revival_drafts: dryRun ? 0 : 1,
          threading_drafts: dryRun ? 0 : 2,
          total_queued: dryRun ? 0 : 3,
        },
        top_actions: [
          {
            code: 'MULTI_THREAD_DEALS',
            label: 'Multi-thread 2 high-value deals',
            detail: 'Pacific Craft Grocers (125,000 USD) needs champion and economic_buyer.',
            href: '/reports',
          },
          {
            code: 'REVIVE_CLOSED_LOST',
            label: '1 closed-lost account is ready to revive',
            detail: 'Redwood Supply Co (Buyer cited February 2027).',
            href: '/reports',
          },
          {
            code: 'APPROVE_GTM_DREAMING',
            label: 'Review +12 GTM Knowledge Dreaming lines',
            detail: 'Approve synthesized origin-bucket efficiency and loss objection rules in Knowledge Studio.',
            href: '/catalog?tab=knowledge',
          },
          {
            code: 'REVIEW_SEQUENCES',
            label: '1 active sequence · 1 auto-paused on reply',
            detail: 'Inspect sequence health across inboxes and reply handoffs in Inbox Sequences.',
            href: '/inbox?tab=sequences',
          },
        ],
      },
    });
  }

  if (joined === 'gtm/config/diff' && req.method === 'POST') {
    const parsed = gtmConfigBundleSchema.safeParse(parsedBody.bundle);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: { message: 'Check the settings file before previewing.' } }, { status: 400 });
    }
    // Sample rooms start without custom settings. Never authorize applying this preview.
    const changes = Object.entries(parsed.data).flatMap(([section, value]) => {
      if (typeof value !== 'object') return [];
      return (Array.isArray(value) ? value : [value]).map((item, index) => ({
        section, key: String(index), action: 'add',
        summary: 'name' in item ? item.name : 'title' in item ? item.title : 'New sample setting',
      }));
    });
    return NextResponse.json({ ok: true, previewMode: true, diff: {
      sample: true, has_changes: changes.length > 0, changes,
      summary: { added: changes.length, updated: 0, unchanged: 0 },
    } });
  }

  if (joined === 'gtm/simulate-journey' && req.method === 'POST') {
    const companyName =
      typeof parsedBody.company_name === 'string' && parsedBody.company_name.trim()
        ? parsedBody.company_name.trim()
        : 'Acme Demo Cloud';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        person_id: '01944444-0000-7000-8000-000000000101',
        company_id: '01944444-0000-7000-8000-000000000001',
        email: 'jordan.rivera@acme-demo.io',
        company_name: companyName,
        origin_bucket: 'linkedin_post_engager',
        origin_locked: true,
        initial_lane: 'LOW',
        motion_lane: 'HIGH',
        promoted: true,
        score: 91,
        proposal_queued: false,
        webhook_emitted: false,
        notification_status: 'skipped',
        record_url: '/records/person/01944444-0000-7000-8000-000000000101',
        steps: [
          {
            step: 1,
            title: 'Capture LinkedIn Post Engager',
            status: 'passed',
            detail: 'Locked immutable origin_bucket=linkedin_post_engager in LOW lane (38/100).',
          },
          {
            step: 2,
            title: 'Detect /pricing + /security intent burst',
            status: 'passed',
            detail: `Promoted ${companyName} from LOW to HIGH lane (91/100) with origin preserved.`,
          },
          {
            step: 3,
            title: 'Queue Today draft and speed-to-lead alert',
            status: 'passed',
            detail: 'Preview of the /today draft and simulated crm_lead_scored_v1 notification.',
          },
        ],
      },
      { status: 201 },
    );
  }

  const dealOutcomeMatch = joined.match(/^deals\/([^/]+)\/outcome$/);
  if (dealOutcomeMatch && req.method === 'POST') {
    const result = dealOutcomeReturnStrokeSchema.safeParse(parsedBody);
    if (!result.success) return previewError(422, 'INVALID_REQUEST', result.error.message);
    const input = result.data;
    const deal = DEMO_DEALS.find(d => d.id === dealOutcomeMatch[1]);
    if (!deal) return previewError(404, 'RECORD_NOT_FOUND', 'Deal not found in preview.');
    // Match forecastOutcome in crm-db, including the precedence of an explicit loss.
    const outcome = deal.status === 'lost' ? 'lost' :
      deal.status === 'won' || deal.forecast_category === 'closed' ? 'won' : 'open';
    if (outcome !== input.deal_outcome) {
      return previewError(409, 'DEAL_OUTCOME_MISMATCH',
        `Move the deal to a ${input.deal_outcome} stage before recording this outcome.`);
    }

    const person = DEMO_PEOPLE.find(p => p.id === deal.primary_person_id);
    const company = DEMO_COMPANIES.find(c => c.id === deal.company_id);
    const fields = [deal, person, company].map(r => (r?.custom_fields ?? {}) as Record<string, unknown>);
    const locked = fields.map(f => f.origin_bucket).find((v): v is string => typeof v === 'string' && !!v.trim());
    const origin = gtmOriginBucketSchema.safeParse(locked?.trim().toLowerCase() ?? input.origin_bucket);
    const firstSeen = fields[1]?.first_seen_at ?? fields[2]?.first_seen_at ?? fields[0]?.first_seen_at ??
      person?.created_at ?? deal.created_at;
    const recordedAt = input.closed_at?.trim() || new Date().toISOString();
    const elapsed = Date.parse(recordedAt) - Date.parse(String(firstSeen));
    return NextResponse.json({
      ok: true,
      previewMode: true,
      deal_id: deal.id,
      return_stroke: {
        deal_outcome: input.deal_outcome,
        reason_for_loss: input.reason_for_loss?.trim() || null,
        win_reason: input.win_reason?.trim() || null,
        origin_bucket: origin.success ? origin.data : 'other',
        origin_locked: Boolean(locked),
        competitor: input.competitor?.trim() || null,
        time_in_motion_days: input.time_in_motion_days ?? (elapsed > 0 ? Math.round(elapsed / 86_400_000) : 0),
        recorded_at: recordedAt,
      },
    });
  }

  if (joined === 'deleted-items' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      items: [
        {
          id: '01890000-0000-7000-8000-000000001301',
          object_slug: 'company',
          title: 'Legacy Test Distributor LLC',
          archived_at: new Date(Date.now() - 86_400_000).toISOString(),
        },
      ],
    });
  }

  if (/^objects\/[^/]+\/records\/[^/]+\/restore$/.test(joined) && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, restored: true });
  }

  if (joined === 'capture/policy' && (req.method === 'GET' || req.method === 'PUT')) {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mode: String(parsedBody.mode ?? 'on_outreach'),
      capture_mode: String(parsedBody.capture_mode ?? 'on_outbound'),
      exclusion_categories: Array.isArray(parsedBody.exclusion_categories)
        ? parsedBody.exclusion_categories
        : [
            { slug: 'cold_sales_pitches', label: 'Cold sales pitches', enabled: true, is_custom: false },
            { slug: 'mass_advertising', label: 'Mass advertising', enabled: true, is_custom: false },
            { slug: 'promotional_events', label: 'Promotional events', enabled: true, is_custom: false },
            { slug: 'personal', label: 'Personal', enabled: true, is_custom: false },
            { slug: 'automated_noise', label: 'Automated noise', enabled: true, is_custom: false },
          ],
    });
  }

  if (joined === 'capture/exclusions' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      exclusions: [
        {
          id: '01890000-0000-7000-8000-000000001401',
          source_kind: 'email',
          category_slug: 'cold_sales_pitches',
          category_name: 'Cold sales pitches',
          subject: 'Quick question about boosting your outbound SEO rankings',
          sender_email: 'sdr@growthblast.example',
          snippet: 'Quarantined automatically under Cold sales pitches.',
          status: 'quarantined',
          created_at: new Date(Date.now() - 7200_000).toISOString(),
        },
      ],
    });
  }

  if (/^capture\/exclusions\/[^/]+\/restore$/.test(joined) && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, restored: true });
  }

  if (joined === 'validation-rules' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      rules: [
        {
          id: '01890000-0000-7000-8000-000000001501',
          object_slug: 'deal',
          slug: 'proposal_requires_stakeholder',
          name: 'Proposal requires stakeholder & close date',
          enabled: true,
          conditions_json: { stage_slug: 'proposal' },
          requirements_json: { required_fields: ['close_date'], min_linked_people: 1 },
        },
      ],
    });
  }

  if (joined === 'validation-rules' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, rule: { id: `rule-${Date.now()}`, ...parsedBody } }, { status: 201 });
  }

  if (joined.startsWith('validation-rules/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'formula-fields' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fields: [
        {
          id: '01890000-0000-7000-8000-000000001601',
          object_slug: 'deal',
          slug: 'deal_value_usd',
          label: 'Deal Value (USD)',
          output_type: 'currency',
          expression: 'ROUND(amount_cents / 100, 2)',
          enabled: true,
        },
        {
          id: '01890000-0000-7000-8000-000000001602',
          object_slug: 'company',
          slug: 'open_pipeline_rollup',
          label: 'Open Pipeline Rollup',
          output_type: 'currency',
          expression: 'SUM(deals.amount_cents, status="open")',
          enabled: true,
        },
      ],
    });
  }

  if (joined === 'formula-fields' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, field: { id: `ff-${Date.now()}`, ...parsedBody } }, { status: 201 });
  }

  if (joined.startsWith('formula-fields/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'meetings/prep' && (req.method === 'GET' || req.method === 'POST')) {
    const topDeal = DEMO_DEALS[0]!;
    const prep = {
      id: '01890000-0000-7000-8000-000000001701',
      object_slug: String(parsedBody.object_slug ?? 'deal'),
      record_id: String(parsedBody.record_id ?? topDeal.id),
      title: `Meeting Prep · ${String(topDeal.title)}`,
      brief_markdown: `### CRM-First Meeting Brief\n\n- **Deal:** ${String(topDeal.title)} ($48,000, Proposal)\n- **Primary Stakeholder:** Maya Chen (VP of Wholesale Buying, Warmth 86/100)\n- **Open Commitment:** Confirm Net-30 finance approval before Friday close.`,
      attendees_json: [{ name: 'Maya Chen', email: 'maya@example.com', title: 'VP of Wholesale Buying', warmth_band: 'strong', warmth_score: 86 }],
      talking_points_json: [
        'Confirm CFO Daniel Ortiz review on Net-30 terms for 20-pallet Q1 rollout.',
        'Walk through cold-chain dock delivery terms in Buyer Deal Room.',
        'Lock target e-sign date before Friday afternoon.',
      ],
      risk_flags_json: ['Net-30 approval above $40k requires Finance sign-off per ICP & Pricing policy'],
      kb_sources_json: [{ title: 'B2B Wholesale ICP & Net-30 Tier Pricing', path: 'knowledge/workspace/icp-and-pricing.md' }],
      user_corrections_json: [],
      updated_at: new Date().toISOString(),
    };
    return NextResponse.json(
      req.method === 'GET' ? { ok: true, previewMode: true, preps: [prep] } : { ok: true, previewMode: true, prep },
    );
  }

  if (/^meetings\/prep\/[^/]+\/correction$/.test(joined) && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      prep: { id: joined.split('/')[2], user_corrections_json: [String(parsedBody.correction ?? '')] },
    });
  }

  if (joined === 'warrants/pending' && req.method === 'GET') {
    const rawStatus = (req.nextUrl.searchParams.get('status') ?? 'pending').trim();
    const rawLimit = Number(req.nextUrl.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
    const sample = getPreviewWarrants();
    const warrants =
      rawStatus === 'all' ? sample.slice(0, limit) : sample.filter((w) => w.status === rawStatus).slice(0, limit);
    return NextResponse.json(
      { ok: true, previewMode: true, mode: 'local', warrants },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantApproveMatch = joined.match(/^warrants\/([^/]+)\/approve$/);
  if (warrantApproveMatch && req.method === 'POST') {
    const actionId = warrantApproveMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    if (found.status !== 'pending') {
      return previewError(
        409,
        'WARRANT_NOT_PENDING',
        `Local warrant '${actionId}' cannot be approved from status '${found.status}'`,
      );
    }
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const updated = {
      ...found,
      status: 'approved' as const,
      approved_by: 'user:preview_admin',
      expires_at: expiresAt,
      updated_at: nowIso,
    };
    const warrantToken = `war_local_v1.${actionId}.preview_sample_sig`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        actionId,
        status: updated.status,
        warrant_token: warrantToken,
        expires_at: expiresAt,
        warrant: updated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantRejectMatch = joined.match(/^warrants\/([^/]+)\/reject$/);
  if (warrantRejectMatch && req.method === 'POST') {
    const actionId = warrantRejectMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    if (found.status !== 'pending') {
      return previewError(
        409,
        'WARRANT_NOT_PENDING',
        `Local warrant '${actionId}' cannot be rejected from status '${found.status}'`,
      );
    }
    const reason =
      typeof parsedBody.reason === 'string' && parsedBody.reason.trim()
        ? parsedBody.reason.trim().slice(0, 500)
        : 'Rejected by administrator';
    const updated = {
      ...found,
      status: 'rejected' as const,
      approved_by: 'user:preview_admin',
      reason,
      updated_at: new Date().toISOString(),
    };
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        actionId,
        status: updated.status,
        warrant: updated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'ops/delivery-health' && req.method === 'GET') {
    return NextResponse.json(
      { ok: true, previewMode: true, ...getPreviewDeliveryHealthSnapshot() },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsDispatchResolveMatch = joined.match(
    /^ops\/delivery-health\/cadence-dispatches\/([^/]+)\/(\d+)\/resolve$/,
  );
  if (opsDispatchResolveMatch && req.method === 'POST') {
    const runId = opsDispatchResolveMatch[1]!;
    const stepIndex = Number(opsDispatchResolveMatch[2]!);
    const action = parsedBody.action;
    if (
      action !== 'confirm_sent' &&
      action !== 'release_for_retry' &&
      action !== 'advance_acknowledged'
    ) {
      return previewError(
        422,
        'INVALID_REQUEST',
        "action must be 'confirm_sent', 'release_for_retry', or 'advance_acknowledged'",
      );
    }
    const nowIso = new Date().toISOString();
    const receiptId =
      action === 'advance_acknowledged'
        ? (typeof parsedBody.receipt_id === 'string' && parsedBody.receipt_id.trim()
            ? parsedBody.receipt_id.trim()
            : `provider_ack:preview:${stepIndex}`)
        : action === 'confirm_sent'
          ? (typeof parsedBody.receipt_id === 'string' && parsedBody.receipt_id.trim()
              ? parsedBody.receipt_id.trim()
              : `manual_confirmed:preview:${Date.now()}`)
          : `archway_released_for_retry:preview:${Date.now()}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        run_id: runId,
        step_index: stepIndex,
        action,
        receipt_id: receiptId,
        acknowledged_at: nowIso,
        already_resolved: false,
        released: action === 'release_for_retry',
        run_status: 'active',
        current_step: action === 'release_for_retry' ? stepIndex : stepIndex + 1,
        next_run_at: nowIso,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsBuyerRetryMatch = joined.match(/^ops\/delivery-health\/buyer-outbox\/([^/]+)\/(retry|confirm-sent)$/);
  if (opsBuyerRetryMatch && req.method === 'POST') {
    let effectKey: string;
    try {
      effectKey = decodeURIComponent(opsBuyerRetryMatch[1]!);
    } catch {
      return previewError(400, 'INVALID_REQUEST', 'Malformed URL encoding in effectKey');
    }
    const actionKind = opsBuyerRetryMatch[2]!;
    const nowIso = new Date().toISOString();
    const kind = effectKey.startsWith('booking_create:') ? 'booking_created' : 'quote_accepted';
    const manualMsgId =
      actionKind === 'confirm-sent' && typeof parsedBody.provider_message_id === 'string' && parsedBody.provider_message_id.trim()
        ? parsedBody.provider_message_id.trim()
        : actionKind === 'confirm-sent'
          ? `manual_confirmed:preview:${Date.now()}`
          : undefined;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        already_completed: false,
        item: {
          org_id: 'org_demo',
          effect_key: effectKey,
          kind,
          payload_json: {},
          step_receipts_json: {
            mail_sent: {
              completed_at: nowIso,
              ...(actionKind === 'confirm-sent'
                ? { provider: 'manual_confirmed', message_id: manualMsgId }
                : {}),
            },
          },
          status: 'completed',
          attempts: 1,
          lease_id: null,
          next_attempt_at: null,
          last_error: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
        drained: {
          claimed: 1,
          completed: 1,
          retrying: 0,
          deadLettered: 0,
          results: [
            {
              effectKey,
              kind,
              status: 'completed',
              deliveryPending: false,
              pendingEffects: [],
              estateHandoff: null,
              cadencesPaused: 0,
              calendarEvent: null,
            },
          ],
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const opsQuoteReconcileMatch = joined.match(
    /^ops\/delivery-health\/quotes\/([^/]+)\/(confirm-sent|release-for-retry)$/,
  );
  if (opsQuoteReconcileMatch && req.method === 'POST') {
    const quoteId = opsQuoteReconcileMatch[1]!;
    const actionKind = opsQuoteReconcileMatch[2]!;
    const reason = typeof parsedBody.reason === 'string' ? parsedBody.reason.trim() : '';
    if (!reason) {
      return previewError(422, 'INVALID_REQUEST', 'reason must be a non-empty string');
    }
    const nowIso = new Date().toISOString();
    const deliveryStatus = actionKind === 'confirm-sent' ? 'provider_accepted' : 'failed';
    const providerMsgId =
      actionKind === 'confirm-sent' &&
      typeof parsedBody.provider_message_id === 'string' &&
      parsedBody.provider_message_id.trim()
        ? parsedBody.provider_message_id.trim()
        : actionKind === 'confirm-sent'
          ? `manual_confirmed:preview:${Date.now()}`
          : null;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        already_resolved: false,
        quote: {
          id: quoteId,
          status: actionKind === 'confirm-sent' ? 'sent' : 'draft',
          delivery_status: deliveryStatus,
          provider_message_id: providerMsgId,
          updated_at: nowIso,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const warrantDetailMatch = joined.match(/^warrants\/([^/]+)$/);
  if (warrantDetailMatch && req.method === 'GET') {
    const actionId = warrantDetailMatch[1]!;
    const found = getPreviewWarrants().find((w) => w.action_id === actionId);
    if (!found) {
      return previewError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    return NextResponse.json(
      { ok: true, previewMode: true, mode: 'local', warrant: found },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'subscriptions' && req.method === 'GET') {
    const companyFilter = req.nextUrl.searchParams.get('company_id');
    const subs = DEMO_COMPANIES.filter(
      (c) => Number(c.arr_cents ?? 0) > 0 && (!companyFilter || String(c.id ?? '') === companyFilter),
    ).map((c) => {
      const arr = Number(c.arr_cents ?? 0);
      const cid = String(c.id ?? '');
      const cname = String(c.name ?? 'Company');
      return {
        id: `00000000-0000-4000-8000-${cid.replace(/[^a-f0-9]/gi, '').slice(-12).padStart(12, '0')}`,
        org_id: 'org_demo',
        company_id: cid,
        company_name: cname,
        plan_name: `${cname} Annual Plan`,
        currency: String(c.currency ?? 'USD'),
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: arr,
        current_mrr_cents: Math.round(arr / 12),
        seat_count: null,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2027-01-01',
        auto_renew: true,
        churned_on: null,
        churn_reason_code: null,
      };
    });
    return NextResponse.json(
      { ok: true, previewMode: true, subscriptions: subs, next_cursor: null, total_count: subs.length },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const subDetailMatch = joined.match(/^subscriptions\/([^/]+)$/);
  if (subDetailMatch && req.method === 'GET') {
    const subId = subDetailMatch[1]!;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: {
          id: subId,
          org_id: 'org_demo',
          company_id: DEMO_COMPANIES[0]?.id ?? 'comp_1',
          plan_name: 'Annual Platform Plan',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 1200000,
          current_mrr_cents: 100000,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
          auto_renew: true,
        },
        revisions: [
          {
            id: '00000000-0000-4000-8000-000000000901',
            revision_num: 1,
            event_type: 'new',
            effective_from: '2026-01-01',
            effective_to: null,
            currency: 'USD',
            previous_arr_cents: 0,
            new_arr_cents: 1200000,
            delta_arr_cents: 1200000,
            one_time_cents: 0,
            notes: 'Preview subscription',
            created_by: 'operator',
            created_at: new Date().toISOString(),
          },
        ],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'subscriptions' && req.method === 'POST') {
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const arr = Number(parsedBody.current_arr_cents ?? 0);
    const mrr = Number(parsedBody.current_mrr_cents ?? Math.round(arr / 12));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: { ...parsedBody, id, org_id: 'org_demo', current_arr_cents: arr, current_mrr_cents: mrr, created_at: nowIso, updated_at: nowIso },
        revision: { id: crypto.randomUUID(), subscription_id: id, revision_num: 1, event_type: 'new', effective_from: String(parsedBody.started_on ?? nowIso.slice(0, 10)), effective_to: null, currency: String(parsedBody.currency ?? 'USD'), previous_arr_cents: 0, new_arr_cents: arr, delta_arr_cents: arr, one_time_cents: 0, created_by: actorId, created_at: nowIso },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const subRevMatch = joined.match(/^subscriptions\/([^/]+)\/revisions$/);
  if (subRevMatch && req.method === 'POST') {
    const subId = subRevMatch[1]!;
    const nowIso = new Date().toISOString();
    const newArr = Number(parsedBody.new_arr_cents ?? 0);
    const newMrr = Number(parsedBody.new_mrr_cents ?? Math.round(newArr / 12));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        subscription: { id: subId, status: parsedBody.event_type === 'churn' ? 'churned' : 'active', current_arr_cents: newArr, current_mrr_cents: newMrr, updated_at: nowIso },
        revision: { ...parsedBody, id: crypto.randomUUID(), subscription_id: subId, revision_num: 2, previous_arr_cents: 0, delta_arr_cents: newArr, created_by: actorId, created_at: nowIso },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'analytics/saas-metrics' && req.method === 'GET') {
    const today = new Date().toISOString().slice(0, 10);
    const startDate = req.nextUrl.searchParams.get('start_date') || `${today.slice(0, 4)}-01-01`;
    const endDate = req.nextUrl.searchParams.get('end_date') || today;
    const grain = req.nextUrl.searchParams.get('cohort_grain') === 'month' ? 'month' : 'quarter';
    const totalArr = DEMO_COMPANIES.reduce((s, c) => s + Number(c.arr_cents ?? 0), 0);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        metrics: {
          generated_at: new Date().toISOString(),
          start_date: startDate,
          end_date: endDate,
          cohort_grain: grain,
          target_currency: null,
          fx_conversion_complete: true,
          missing_fx_pairs: [],
          data_source: 'canonical_subscriptions',
          by_currency: [
            {
              currency: 'USD',
              active_subscriptions: DEMO_COMPANIES.filter((c) => Number(c.arr_cents ?? 0) > 0).length,
              active_customers: DEMO_COMPANIES.filter((c) => Number(c.arr_cents ?? 0) > 0).length,
              active_arr_cents: totalArr,
              active_mrr_cents: Math.round(totalArr / 12),
              arpa_cents: totalArr > 0 ? Math.round(totalArr / Math.max(1, DEMO_COMPANIES.length)) : 0,
              beginning_arr_cents: totalArr,
              new_arr_cents: 0,
              expansion_arr_cents: 0,
              reactivation_arr_cents: 0,
              contraction_arr_cents: 0,
              churn_arr_cents: 0,
              net_new_arr_cents: 0,
              ending_arr_cents: totalArr,
              cohort_starting_arr_cents: totalArr,
              cohort_ending_arr_cents: totalArr,
              ndr_bps: totalArr > 0 ? 10000 : null,
              grr_bps: totalArr > 0 ? 10000 : null,
              logo_retention_bps: totalArr > 0 ? 10000 : null,
              unavailable_reason: totalArr > 0 ? null : 'no_starting_cohort',
              recurring_bookings_cents: totalArr,
              one_time_bookings_cents: 0,
            },
          ],
          consolidated: null,
          cohorts: [],
          consolidated_cohorts: null,
          upcoming_renewals: { overdue: 0, next_30d: 0, next_60d: 0, next_90d: 0, total_upcoming: 0, by_currency: [], items: [] },
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return NextResponse.json({ ok: true, previewMode: true, echo: parsedBody });
}

export const GET = handleProxy;
export const POST = handleProxy;
export const PATCH = handleProxy;
export const PUT = handleProxy;
export const DELETE = handleProxy;
