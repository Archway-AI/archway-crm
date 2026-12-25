import type { ClipperUpsertRequest } from '@archwayai/crm-contracts';
import type { ActorContext, CrmRepository } from '@archwayai/crm-db';
import {
  computeGtmRouterDecision,
  inferOriginBucketFromSourceKind,
  mergeImmutableOriginBucket,
  type GtmOriginBucket,
  type GtmRouterDecision,
} from './gtm-router.js';

type Row = Record<string, unknown>;

/** The first name written when a clip carries none. */
const NO_NAME = 'Contact';

const blank = (value: unknown) => !String(value ?? '').trim();

/**
 * Stores a clip for the REST route and the MCP tool. A company matches on its
 * domain and a person on their email. A match keeps the names it already has,
 * preserves first-touch origin_bucket immutability, and evaluates GTM routing.
 */
export async function storeClip(
  repo: CrmRepository,
  actor: ActorContext,
  clip: ClipperUpsertRequest,
): Promise<{
  company: Row | null;
  person: Row | null;
  note: Row | null;
  origin_bucket: GtmOriginBucket;
  origin_locked: boolean;
  router: GtmRouterDecision | null;
}> {
  let company: Row | null = null;
  let person: Row | null = null;
  const sourceKind = clip.source_kind ?? 'webpage';
  const resolvedBucket = clip.origin_bucket ?? inferOriginBucketFromSourceKind(sourceKind);
  const nowIso = new Date().toISOString();
  let lockedOriginBucket: GtmOriginBucket = resolvedBucket;
  let originLocked = false;
  let routerDecision: GtmRouterDecision | null = null;

  if (clip.company) {
    const { name, industry, linkedin_url } = clip.company;
    const domain = clip.company.domain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    const extraFields: Row = {
      source_url: clip.source_url,
      // A person carries the source kind when the clip has one.
      ...(clip.person ? {} : { source_kind: sourceKind }),
      ...(linkedin_url ? { linkedin_url } : {}),
    };
    const buildCompanyCustomFields = (existingCf: Row | null | undefined) => {
      const merged = mergeImmutableOriginBucket(existingCf, resolvedBucket, {
        eventType: `clipper_${sourceKind}`,
        sourceUrl: clip.source_url,
        nowIso,
        extraFields,
      });
      lockedOriginBucket = merged.origin_bucket;
      originLocked = merged.origin_locked;
      return merged.custom_fields;
    };
    const fields = {
      name,
      ...(industry ? { industry } : {}),
      custom_fields: buildCompanyCustomFields(null),
    };
    company = domain && domain.includes('.')
      ? await upsertMatch(
          repo,
          actor,
          'company',
          'domain_norm',
          domain,
          { ...fields, domain },
          (stored) => ({
            name: blank(stored.name) ? name : stored.name,
            custom_fields: buildCompanyCustomFields(stored.custom_fields as Row | undefined),
          }),
        )
      : await repo.createRecord(actor, 'company', fields);
  }

  if (clip.person) {
    const parts = (clip.person.full_name ?? '').trim().split(/\s+/).filter(Boolean);
    const first = clip.person.first_name?.trim() || parts[0] || '';
    const last = clip.person.last_name?.trim() || parts.slice(1).join(' ');
    const email = clip.person.email?.trim().toLowerCase();
    const { title, linkedin_url } = clip.person;
    const extraFields: Row = {
      source_url: clip.source_url,
      source_kind: sourceKind,
      ...(linkedin_url ? { linkedin_url } : {}),
    };
    const buildPersonCustomFields = (existingCf: Row | null | undefined) => {
      const merged = mergeImmutableOriginBucket(existingCf, resolvedBucket, {
        eventType: `clipper_${sourceKind}`,
        sourceUrl: clip.source_url,
        nowIso,
        extraFields,
      });
      const router = computeGtmRouterDecision({
        originBucket: merged.origin_bucket,
        latestBucket: resolvedBucket,
        email: clip.person?.email ?? null,
        title: clip.person?.title ?? null,
        industry: clip.company?.industry ?? null,
        companyName: clip.company?.name ?? null,
        firstName: first || NO_NAME,
        distinctBucketCount: merged.distinct_bucket_count,
        captureEventCount: merged.capture_event_count,
        previousMotionLane: merged.previous_motion_lane,
        priorScore: typeof existingCf?.gtm_score === 'number' ? existingCf.gtm_score : null,
        note: clip.note ?? null,
      });
      lockedOriginBucket = merged.origin_bucket;
      originLocked = merged.origin_locked;
      routerDecision = router;
      return {
        ...merged.custom_fields,
        gtm_score: router.total_score,
        gtm_motion_lane: router.motion_lane,
        gtm_promoted: Boolean(existingCf?.gtm_promoted) || router.promoted,
      };
    };
    const fields = {
      first_name: first || NO_NAME,
      last_name: last,
      ...(title ? { title } : {}),
      ...(company?.id ? { company_id: String(company.id) } : {}),
      custom_fields: buildPersonCustomFields(null),
    };
    person = email
      ? await upsertMatch(
          repo,
          actor,
          'person',
          'primary_email_norm',
          email,
          { ...fields, primary_email: email },
          (stored) => ({
            ...keepPersonName(stored, first, last),
            custom_fields: buildPersonCustomFields(stored.custom_fields as Row | undefined),
          }),
        )
      : await repo.createRecord(actor, 'person', fields);
  }

  const text = clip.note?.trim();
  const target = person ?? company;
  const note = text && target
    ? await repo.createActivity(actor, {
        object_slug: person ? 'person' : 'company',
        record_id: String(target.id),
        kind: 'note',
        summary: `Clipped from ${sourceKind} (${resolvedBucket})`,
        body_text: `${text}\nSource: ${clip.source_url}`,
      })
    : null;

  return {
    company,
    person,
    note,
    origin_bucket: lockedOriginBucket,
    origin_locked: originLocked,
    router: routerDecision,
  };
}

/**
 * First and last name are one name. A clip fills a missing part only when the
 * part both sides have is the same, so two names are never mixed.
 */
function keepPersonName(stored: Row, first: string, last: string): Row {
  const storedFirst = stored.first_name === NO_NAME ? '' : String(stored.first_name ?? '').trim();
  const storedLast = String(stored.last_name ?? '').trim();
  const unnamed = !storedFirst && !storedLast;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return {
    first_name: first && !storedFirst && (unnamed || same(last, storedLast)) ? first : stored.first_name,
    last_name: !storedLast && (unnamed || same(first, storedFirst)) ? last : stored.last_name,
  };
}

/**
 * Upserts one clipped record. A match applies `reviseMatch` to preserve stored
 * names and merge custom fields with immutable first-touch attribution.
 */
async function upsertMatch(
  repo: CrmRepository,
  actor: ActorContext,
  objectSlug: 'company' | 'person',
  uniqueField: string,
  value: string,
  data: Row & { custom_fields: Row },
  reviseMatch: (stored: Row) => Row,
): Promise<Row> {
  const upsert = () =>
    repo.upsertByUniqueField(actor, objectSlug, uniqueField, value, data, (stored, patch) => ({
      ...patch,
      ...reviseMatch(stored),
    }));
  // The unique index rejects the later of two concurrent creates once the first
  // has committed, so a second try finds that record and updates it.
  const { record } = await upsert().catch((err: { code?: string }) => {
    if (err.code !== '23505') throw err;
    return upsert();
  });
  return record;
}
