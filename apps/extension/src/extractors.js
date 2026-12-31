/**
 * Pure ES module DOM/HTML/metadata extractors for Archway CRM Browser Clipper.
 * Zero external dependencies. Output conforms strictly to `clipperUpsertRequestSchema`
 * in `packages/contracts/src/v24.ts`.
 */

const VALID_SOURCE_KINDS = new Set([
  'linkedin_person',
  'linkedin_company',
  'gmail_thread',
  'webpage',
]);

export const VALID_ORIGIN_BUCKETS = new Set([
  'linkedin_profile_viewer',
  'linkedin_post_engager',
  'linkedin_connection',
  'linkedin_dm',
  'linkedin_company_page',
  'website_intent',
  'newsletter_sub',
  'demo_or_early_access',
  'website_form',
  'pricing_estimator',
  'mcp_install',
  'cold_outbound',
  'gmail_thread',
  'referral',
  'other',
]);

export const LINKEDIN_AUDIENCE_BUCKETS = Object.freeze([
  { id: 'linkedin_profile_viewer', label: 'Profile Viewer' },
  { id: 'linkedin_post_engager', label: 'Post Engager' },
  { id: 'linkedin_connection', label: 'New Connection' },
  { id: 'linkedin_dm', label: 'Inbound DM' },
]);

export function defaultOriginBucketForSourceKind(sourceKind) {
  switch (sourceKind) {
    case 'linkedin_person':
      return 'linkedin_profile_viewer';
    case 'linkedin_company':
      return 'linkedin_company_page';
    case 'gmail_thread':
      return 'gmail_thread';
    default:
      return 'website_intent';
  }
}

const GENERIC_CONSUMER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'mail.google.com',
  'google.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'fastmail.com',
  'hey.com',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'github.com',
  'medium.com',
  'substack.com',
]);

const ROLE_EMAIL_PREFIXES = new Set([
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'support',
  'help',
  'info',
  'hello',
  'contact',
  'sales',
  'billing',
  'privacy',
  'legal',
  'security',
  'abuse',
  'admin',
  'notifications',
  'mailer-daemon',
]);

const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']{2,}$/;
const EMAIL_INLINE_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const NAME_HONORIFICS = /^(?:dr|mr|mrs|ms|mx|prof)\.?\s+/i;

export function cleanText(value, maxLen = 500) {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLen ? collapsed.slice(0, maxLen).trim() : collapsed;
}

export function normalizeUrl(raw, maxLen = 1000) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const href = parsed.toString();
    return href.length <= maxLen ? href : href.slice(0, maxLen);
  } catch {
    return undefined;
  }
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw.replace(/^mailto:/i, '').split('?')[0].trim().toLowerCase();
  if (!stripped || stripped.length > 240) return undefined;
  return EMAIL_PATTERN.test(stripped) ? stripped : undefined;
}

export function normalizeDomain(raw, { allowGeneric = false } = {}) {
  if (typeof raw !== 'string') return undefined;
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return undefined;
  if (/^https?:\/\//.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return undefined;
    }
  } else {
    // An "@" after the host is part of the address, not an email.
    candidate = candidate.split(/[/?#]/)[0].split('@').pop().split(':')[0];
  }
  candidate = candidate.replace(/^www\./, '').replace(/\.+$/, '');
  if (!candidate || candidate.length > 200 || !candidate.includes('.')) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(candidate)) {
    return undefined;
  }
  if (!allowGeneric && GENERIC_CONSUMER_DOMAINS.has(candidate)) return undefined;
  return candidate;
}

export function humanizeSlug(slug) {
  if (typeof slug !== 'string') return undefined;
  const cleaned = slug
    .trim()
    .replace(/\.[a-z0-9-]+$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned
    .split(' ')
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(' ');
}

export function domainToCompanyName(domain) {
  const normalized = normalizeDomain(domain);
  if (!normalized) return undefined;
  const labels = normalized.split('.');
  const rootLabel = labels.length >= 3 && labels[labels.length - 2].length <= 3
    ? labels[labels.length - 3]
    : labels[labels.length - 2];
  return humanizeSlug(rootLabel);
}

export function splitPersonName(rawFullName) {
  const cleanedRaw = cleanText(rawFullName, 240);
  if (!cleanedRaw) return {};
  const withoutBrand = cleanedRaw
    .replace(/\s*[|–—-]\s*LinkedIn.*$/i, '')
    .replace(/\s*,\s*(?:Ph\.?D\.?|M\.?B\.?A\.?|M\.?D\.?|J\.?D\.?|CPA|CFA|PMP)\b.*$/i, '')
    .trim();
  const full_name = cleanText(withoutBrand, 240);
  if (!full_name) return {};
  const withoutHonorific = full_name.replace(NAME_HONORIFICS, '').trim();
  const parts = withoutHonorific.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    return {
      first_name: cleanText(parts[0], 120),
      full_name,
    };
  }
  return {
    first_name: cleanText(parts[0], 120),
    last_name: cleanText(parts.slice(1).join(' '), 120),
    full_name,
  };
}

function canonicalLinkedInUrl(rawUrl, kind) {
  const normalized = normalizeUrl(rawUrl, 500);
  if (!normalized) return undefined;
  try {
    const parsed = new URL(normalized);
    if (!/(^|\.)linkedin\.com$/i.test(parsed.hostname)) return undefined;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (kind === 'person' && (segments[0] === 'in' || segments[0] === 'pub') && segments[1]) {
      return `https://www.linkedin.com/${segments[0]}/${segments[1]}`.slice(0, 500);
    }
    if (kind === 'company' && (segments[0] === 'company' || segments[0] === 'school' || segments[0] === 'showcase') && segments[1]) {
      return `https://www.linkedin.com/${segments[0]}/${segments[1]}`.slice(0, 500);
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').slice(0, 500);
  } catch {
    return undefined;
  }
}

function safeQuerySelector(doc, selector) {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  try {
    return doc.querySelector(selector) ?? null;
  } catch {
    return null;
  }
}

function safeQuerySelectorAll(doc, selector) {
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    const single = safeQuerySelector(doc, selector);
    return single ? [single] : [];
  }
  try {
    const list = doc.querySelectorAll(selector);
    return list ? Array.from(list) : [];
  } catch {
    return [];
  }
}

function readAttr(el, name) {
  if (!el) return undefined;
  if (typeof el.getAttribute === 'function') {
    const value = el.getAttribute(name);
    if (typeof value === 'string') return value;
  }
  if (typeof el[name] === 'string') return el[name];
  return undefined;
}

function readText(el, maxLen = 500) {
  if (!el) return undefined;
  const raw = typeof el.innerText === 'string' && el.innerText.trim()
    ? el.innerText
    : typeof el.textContent === 'string'
      ? el.textContent
      : '';
  return cleanText(raw, maxLen);
}

function firstText(doc, selectors, maxLen = 500) {
  for (const selector of selectors) {
    const text = readText(safeQuerySelector(doc, selector), maxLen);
    if (text) return text;
  }
  return undefined;
}

function readMeta(doc, selectors, maxLen = 500) {
  for (const selector of selectors) {
    const el = safeQuerySelector(doc, selector);
    const content = cleanText(readAttr(el, 'content'), maxLen);
    if (content) return content;
  }
  return undefined;
}

function resolveRelativeUrl(rawHref, baseUrl) {
  if (typeof rawHref !== 'string' || !rawHref.trim()) return undefined;
  try {
    return normalizeUrl(new URL(rawHref.trim(), baseUrl).toString(), 500);
  } catch {
    return normalizeUrl(rawHref, 500);
  }
}

function parseJsonLdNodes(doc) {
  const scripts = safeQuerySelectorAll(doc, 'script[type="application/ld+json"]');
  const nodes = [];
  for (const script of scripts) {
    const raw = typeof script.textContent === 'string' ? script.textContent.trim() : '';
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (stack.length > 0) {
        const item = stack.shift();
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item['@graph'])) {
          stack.push(...item['@graph']);
        }
        nodes.push(item);
      }
    } catch {
      // Ignore malformed JSON-LD blocks on untrusted web pages.
    }
  }
  return nodes;
}

function hasJsonLdType(node, expectedTypes) {
  const rawType = node?.['@type'];
  const types = Array.isArray(rawType) ? rawType : rawType ? [rawType] : [];
  return types.some((t) => expectedTypes.includes(String(t)));
}

function findLinkedInInSameAs(sameAs, segment) {
  const list = Array.isArray(sameAs) ? sameAs : typeof sameAs === 'string' ? [sameAs] : [];
  for (const entry of list) {
    const url = normalizeUrl(entry, 500);
    if (url && url.includes(`linkedin.com/${segment}/`)) {
      return canonicalLinkedInUrl(url, segment === 'in' ? 'person' : 'company');
    }
  }
  return undefined;
}

function extractEmailFromContactNodes(doc, { skipRoleAddresses = false } = {}) {
  const mailtoLinks = safeQuerySelectorAll(doc, 'a[href^="mailto:"]');
  for (const link of mailtoLinks) {
    const email = normalizeEmail(readAttr(link, 'href'));
    if (!email) continue;
    const localPart = email.split('@')[0];
    if (skipRoleAddresses && ROLE_EMAIL_PREFIXES.has(localPart)) continue;
    return email;
  }
  const explicitEmail = firstText(doc, [
    '[data-test-id="contact-email"]',
    '.ci-email a',
    '.ci-email',
    '.pv-contact-info__ci-container.ci-email',
  ], 240);
  if (explicitEmail) {
    const match = explicitEmail.match(EMAIL_INLINE_PATTERN);
    if (match) {
      const email = normalizeEmail(match[0]);
      if (email && (!skipRoleAddresses || !ROLE_EMAIL_PREFIXES.has(email.split('@')[0]))) {
        return email;
      }
    }
  }
  return undefined;
}

function parseHeadlineCompany(headline) {
  if (!headline) return undefined;
  const match = headline.match(/\b(?:at|@)\s+([^|•·]+?)(?:\s*[|•·]|$)/i);
  if (!match) return undefined;
  return cleanText(match[1], 200);
}

export function sanitizePerson(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const fullFromParts = cleanText([raw.first_name, raw.last_name].filter(Boolean).join(' '), 240);
  const split = splitPersonName(raw.full_name || fullFromParts);
  const first_name = cleanText(raw.first_name, 120) ?? split.first_name;
  const last_name = cleanText(raw.last_name, 120) ?? split.last_name;
  const full_name = split.full_name ?? cleanText(raw.full_name, 240) ?? cleanText([first_name, last_name].filter(Boolean).join(' '), 240);
  const email = normalizeEmail(raw.email);
  const title = cleanText(raw.title, 200);
  const linkedin_url = normalizeUrl(raw.linkedin_url, 500);

  const out = {};
  if (first_name) out.first_name = first_name;
  if (last_name) out.last_name = last_name;
  if (full_name) out.full_name = full_name;
  if (email) out.email = email;
  if (title) out.title = title;
  if (linkedin_url) out.linkedin_url = linkedin_url;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeCompany(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const domain = normalizeDomain(raw.domain);
  const name = cleanText(raw.name, 200) ?? (domain ? domainToCompanyName(domain) : undefined);
  if (!name) return undefined;
  const industry = cleanText(raw.industry, 120);
  const linkedin_url = normalizeUrl(raw.linkedin_url, 500);

  const out = { name };
  if (domain) out.domain = domain;
  if (industry) out.industry = industry;
  if (linkedin_url) out.linkedin_url = linkedin_url;
  return out;
}

/**
 * Normalizes any candidate clipper payload into a strict object matching
 * `clipperUpsertRequestSchema` (`packages/contracts/src/v24.ts`).
 */
export function buildClipperPayload(input, opts = {}) {
  const source_url =
    normalizeUrl(input?.source_url, 1000) ??
    normalizeUrl(opts?.fallbackSourceUrl, 1000) ??
    '';
  const source_kind = VALID_SOURCE_KINDS.has(input?.source_kind) ? input.source_kind : 'webpage';
  const rawBucket = typeof input?.origin_bucket === 'string' ? input.origin_bucket.trim().toLowerCase() : '';
  const origin_bucket = VALID_ORIGIN_BUCKETS.has(rawBucket) ? rawBucket : undefined;
  const person = sanitizePerson(input?.person);
  const company = sanitizeCompany(input?.company);
  const note = cleanText(input?.note, 4000);

  const payload = {
    source_url,
    source_kind,
  };
  if (origin_bucket) payload.origin_bucket = origin_bucket;
  if (person) payload.person = person;
  if (company) payload.company = company;
  if (note) payload.note = note;
  // Sent because the contract defaults to true. Enrichment is started in the CRM.
  payload.auto_enrich = false;
  return payload;
}

/**
 * The host a person may choose as the company domain of a plain web page. A page
 * address does not prove that the site belongs to the company.
 */
export function pageHost(context) {
  return context?.source_kind === 'webpage' ? normalizeDomain(context.source_url) : undefined;
}

export function extractLinkedInPerson(doc, url) {
  const effectiveUrl = normalizeUrl(url ?? doc?.location?.href ?? doc?.URL, 1000) ?? 'https://www.linkedin.com/';
  const canonicalHref =
    canonicalLinkedInUrl(
      readAttr(safeQuerySelector(doc, 'link[rel="canonical"]'), 'href') ??
      readMeta(doc, ['meta[property="og:url"]']) ??
      effectiveUrl,
      'person',
    ) ?? canonicalLinkedInUrl(effectiveUrl, 'person');

  const rawTitle = cleanText(doc?.title, 240) ?? readMeta(doc, ['meta[property="og:title"]'], 240);
  const titleParts = rawTitle
    ? rawTitle.replace(/\s*[|–—-]\s*LinkedIn.*$/i, '').split(/\s+[-–—]\s+/).map((s) => s.trim()).filter(Boolean)
    : [];

  const h1Name = firstText(doc, [
    'h1.text-heading-xlarge',
    'h1[data-anonymize="person-name"]',
    '.pv-top-card h1',
    'main h1',
    'h1',
  ], 240);

  const fullName = h1Name ?? titleParts[0];

  const headline =
    firstText(doc, [
      '.text-body-medium.break-words',
      '[data-anonymize="headline"]',
      '.pv-top-card--list .text-body-medium',
      '[data-field="headline"]',
    ], 200) ??
    (titleParts.length >= 2 ? cleanText(titleParts[1], 200) : undefined);

  const currentCompanyBtn = safeQuerySelector(doc, 'button[aria-label^="Current company:"]');
  const currentCompanyLabel = cleanText(
    readAttr(currentCompanyBtn, 'aria-label')
      ?.replace(/^Current company:\s*/i, '')
      .replace(/\.\s*Click to skip.*$/i, ''),
    200,
  );

  const companyLinkEl = safeQuerySelector(doc, 'a[href*="/company/"]');
  const companyLinkedinUrl = canonicalLinkedInUrl(
    resolveRelativeUrl(readAttr(companyLinkEl, 'href'), effectiveUrl),
    'company',
  );

  const companyName =
    currentCompanyLabel ??
    firstText(doc, [
      '[data-anonymize="company-name"]',
      '.pv-text-details__right-panel-item-text',
      '[data-field="experience_company_logo"]',
    ], 200) ??
    readText(companyLinkEl, 200) ??
    parseHeadlineCompany(headline) ??
    (titleParts.length >= 3 ? cleanText(titleParts[2], 200) : undefined);

  const email = extractEmailFromContactNodes(doc, { skipRoleAddresses: false });
  const inferredDomain = email ? normalizeDomain(email) : undefined;

  const aboutSnippet =
    firstText(doc, [
      '[data-section="summary"]',
      '.pv-about-section',
      '#about ~ div .inline-show-more-text',
      '#about ~ div',
    ], 4000) ?? readMeta(doc, ['meta[name="description"]', 'meta[property="og:description"]'], 4000);

  const person = sanitizePerson({
    full_name: fullName,
    email,
    title: headline,
    linkedin_url: canonicalHref,
  });

  const company = sanitizeCompany({
    name: companyName,
    domain: inferredDomain,
    linkedin_url: companyLinkedinUrl,
  });

  return buildClipperPayload({
    source_url: effectiveUrl,
    source_kind: 'linkedin_person',
    person,
    company,
    note: aboutSnippet,
  });
}

export function extractLinkedInCompany(doc, url) {
  const effectiveUrl = normalizeUrl(url ?? doc?.location?.href ?? doc?.URL, 1000) ?? 'https://www.linkedin.com/';
  const canonicalHref =
    canonicalLinkedInUrl(
      readAttr(safeQuerySelector(doc, 'link[rel="canonical"]'), 'href') ??
      readMeta(doc, ['meta[property="og:url"]']) ??
      effectiveUrl,
      'company',
    ) ?? canonicalLinkedInUrl(effectiveUrl, 'company');

  let slugFallback;
  try {
    const segments = new URL(effectiveUrl).pathname.split('/').filter(Boolean);
    if ((segments[0] === 'company' || segments[0] === 'school' || segments[0] === 'showcase') && segments[1]) {
      slugFallback = humanizeSlug(decodeURIComponent(segments[1]));
    }
  } catch {
    // ignore malformed URL
  }

  const rawTitle = (cleanText(doc?.title, 240) ?? readMeta(doc, ['meta[property="og:title"]'], 240) ?? '')
    .replace(/\s*(?::\s*(?:Overview|About|People|Posts|Jobs))?\s*[|–—-]\s*LinkedIn.*$/i, '')
    .trim();

  const name =
    firstText(doc, [
      'h1.org-top-card-summary__title',
      'h1[data-anonymize="company-name"]',
      '.org-top-card h1',
      'main h1',
      'h1',
    ], 200) ??
    cleanText(rawTitle, 200) ??
    slugFallback;

  const industry = firstText(doc, [
    '[data-test-id="about-us__industry"]',
    '[data-anonymize="industry"]',
    '.org-top-card-summary-info-list__info-item',
    '.org-page-details__definition-text',
  ], 120);

  let domain;
  const websiteSelectors = [
    'a[data-test-id="about-us__website"]',
    'a.org-about-company-module__company-page-url',
    '.org-top-card-primary-actions a[href^="http"]',
    'dd a[href^="http"]',
    'a[rel*="noopener"][href^="http"]',
  ];
  for (const selector of websiteSelectors) {
    for (const el of safeQuerySelectorAll(doc, selector)) {
      const candidate = normalizeDomain(readAttr(el, 'href') ?? readText(el, 200));
      if (candidate) {
        domain = candidate;
        break;
      }
    }
    if (domain) break;
  }
  if (!domain) {
    const websiteText = firstText(doc, ['[data-test-id="org-website"]'], 200);
    domain = normalizeDomain(websiteText);
  }

  const note =
    firstText(doc, [
      '.org-top-card-summary__tagline',
      '[data-test-id="about-us__description"]',
      'p.org-about-us-organization-description__text',
    ], 4000) ?? readMeta(doc, ['meta[property="og:description"]', 'meta[name="description"]'], 4000);

  const company = sanitizeCompany({
    name,
    domain,
    industry,
    linkedin_url: canonicalHref,
  });

  return buildClipperPayload({
    source_url: effectiveUrl,
    source_kind: 'linkedin_company',
    company,
    note,
  });
}

function parseMailboxAddress(raw) {
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const angle = trimmed.match(/^"?([^"<]+?)"?\s*<\s*([^>\s]+@[^>\s]+)\s*>$/);
  if (angle) {
    return {
      full_name: cleanText(angle[1], 240),
      email: normalizeEmail(angle[2]),
    };
  }
  const emailMatch = trimmed.match(EMAIL_INLINE_PATTERN);
  if (emailMatch) {
    const email = normalizeEmail(emailMatch[0]);
    const namePart = cleanText(trimmed.replace(emailMatch[0], '').replace(/[<>"]/g, ''), 240);
    return { full_name: namePart, email };
  }
  return { full_name: cleanText(trimmed, 240) };
}

export function extractGmailThread(doc, url) {
  const effectiveUrl = normalizeUrl(url ?? doc?.location?.href ?? doc?.URL, 1000) ?? 'https://mail.google.com/';

  const subjectFromTitle = cleanText(
    (doc?.title ?? '')
      .replace(/\s+-\s+[^\s]+@[^\s]+\s+-\s+Gmail\s*$/i, '')
      .replace(/\s+-\s+Gmail\s*$/i, ''),
    240,
  );
  const subject =
    firstText(doc, [
      'h2.hP',
      '[data-thread-perm-id] h2',
      'h2[data-legacy-thread-id]',
      '.ha h2',
    ], 240) ?? subjectFromTitle;

  let senderEmail;
  let senderName;
  const senderCandidates = [
    ...safeQuerySelectorAll(doc, 'span.gD[email]'),
    ...safeQuerySelectorAll(doc, '[email][name]'),
    ...safeQuerySelectorAll(doc, '.gD'),
    ...safeQuerySelectorAll(doc, '[data-hovercard-id*="@"]'),
    ...safeQuerySelectorAll(doc, 'a[href^="mailto:"]'),
  ];

  for (const el of senderCandidates) {
    const attrEmail = normalizeEmail(
      readAttr(el, 'email') ??
      readAttr(el, 'data-hovercard-id') ??
      readAttr(el, 'href'),
    );
    const attrName = cleanText(readAttr(el, 'name') ?? readText(el, 240), 240);
    if (attrEmail) {
      senderEmail = attrEmail;
      senderName = attrName && attrName.toLowerCase() !== attrEmail ? attrName : undefined;
      break;
    }
    const parsed = parseMailboxAddress(readText(el, 240) ?? readAttr(el, 'aria-label'));
    if (parsed.email) {
      senderEmail = parsed.email;
      senderName = parsed.full_name;
      break;
    }
  }

  const bodySnippet = firstText(doc, [
    '.a3s.aiL',
    '.a3s',
    '[data-message-id] .ii',
    '.y2',
  ], 3600);

  const noteParts = [];
  if (subject) noteParts.push(`Subject: ${subject}`);
  if (bodySnippet) noteParts.push(bodySnippet);
  const note = cleanText(noteParts.join('\n\n'), 4000);

  const companyDomain = senderEmail ? normalizeDomain(senderEmail) : undefined;
  const explicitCompanyName = firstText(doc, ['[data-archway-company]'], 200);
  const company = sanitizeCompany({
    name: explicitCompanyName ?? (companyDomain ? domainToCompanyName(companyDomain) : undefined),
    domain: companyDomain,
  });

  const person = sanitizePerson({
    full_name: senderName,
    email: senderEmail,
  });

  return buildClipperPayload({
    source_url: effectiveUrl,
    source_kind: 'gmail_thread',
    person,
    company,
    note,
  });
}

export function extractWebpageMetadata(doc, url) {
  const effectiveUrl = normalizeUrl(url ?? doc?.location?.href ?? doc?.URL, 1000) ?? 'https://example.com/';
  const host = normalizeDomain(effectiveUrl);

  const jsonLdNodes = parseJsonLdNodes(doc);
  const orgNode = jsonLdNodes.find((n) => hasJsonLdType(n, ['Organization', 'Corporation', 'LocalBusiness', 'Company']));
  const personNode = jsonLdNodes.find((n) => hasJsonLdType(n, ['Person']));

  const ogTitle = readMeta(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]'], 240);
  const rawTitle = cleanText(doc?.title, 240) ?? ogTitle;

  const companyLinkedinEl = safeQuerySelector(doc, 'a[href*="linkedin.com/company/"]');
  const companyLinkedinUrl =
    findLinkedInInSameAs(orgNode?.sameAs, 'company') ??
    canonicalLinkedInUrl(resolveRelativeUrl(readAttr(companyLinkedinEl, 'href'), effectiveUrl), 'company');

  // The whole title: a part of it, or the host, is often the same on every page of a site.
  const companyName =
    cleanText(typeof orgNode?.name === 'string' ? orgNode.name : undefined, 200) ??
    cleanText(rawTitle, 200) ??
    (host ? domainToCompanyName(host) : undefined);

  const companyIndustry =
    cleanText(typeof orgNode?.industry === 'string' ? orgNode.industry : undefined, 120) ??
    readMeta(doc, ['meta[name="industry"]', 'meta[property="article:section"]'], 120);

  const personLinkedinEl = safeQuerySelector(doc, 'a[href*="linkedin.com/in/"]');
  const personLinkedinUrl =
    findLinkedInInSameAs(personNode?.sameAs, 'in') ??
    canonicalLinkedInUrl(resolveRelativeUrl(readAttr(personLinkedinEl, 'href'), effectiveUrl), 'person');

  const authorMeta = readMeta(doc, ['meta[name="author"]', 'meta[property="article:author"]'], 240);
  const pageEmail =
    normalizeEmail(typeof personNode?.email === 'string' ? personNode.email : undefined) ??
    extractEmailFromContactNodes(doc, { skipRoleAddresses: true });

  const personFullName =
    cleanText(typeof personNode?.name === 'string' ? personNode.name : undefined, 240) ??
    (authorMeta && !/^https?:\/\//i.test(authorMeta) ? authorMeta : undefined);
  const personTitle = cleanText(typeof personNode?.jobTitle === 'string' ? personNode.jobTitle : undefined, 200);

  const person = sanitizePerson({
    full_name: personFullName,
    email: pageEmail,
    title: personTitle,
    linkedin_url: personLinkedinUrl,
  });

  const company = sanitizeCompany({
    name: companyName,
    industry: companyIndustry,
    linkedin_url: companyLinkedinUrl,
  });

  const description = readMeta(doc, [
    'meta[property="og:description"]',
    'meta[name="description"]',
    'meta[name="twitter:description"]',
  ], 3600);

  const noteParts = [];
  if (rawTitle) noteParts.push(rawTitle);
  if (description && description !== rawTitle) noteParts.push(description);
  const note = cleanText(noteParts.join(' — '), 4000);

  return buildClipperPayload({
    source_url: effectiveUrl,
    source_kind: 'webpage',
    person,
    company,
    note,
  });
}

export function detectPageContext(doc, url) {
  const effectiveUrl = normalizeUrl(url ?? doc?.location?.href ?? doc?.URL, 1000) ?? 'https://example.com/';
  try {
    const parsed = new URL(effectiveUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
      if (pathname.startsWith('/in/') || pathname.startsWith('/pub/')) {
        return extractLinkedInPerson(doc, effectiveUrl);
      }
      if (
        pathname.startsWith('/company/') ||
        pathname.startsWith('/school/') ||
        pathname.startsWith('/showcase/')
      ) {
        return extractLinkedInCompany(doc, effectiveUrl);
      }
    }

    if (host === 'mail.google.com' || host === 'inbox.google.com') {
      return extractGmailThread(doc, effectiveUrl);
    }
  } catch {
    // Fall through to generic webpage extractor.
  }

  return extractWebpageMetadata(doc, effectiveUrl);
}
