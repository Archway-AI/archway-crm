import type { ClipperUpsertRequest } from '@archwayai/crm-contracts';
import type { ActorContext, CrmRepository } from '@archwayai/crm-db';

type Row = Record<string, unknown>;

/** The first name written when a clip carries none. */
const NO_NAME = 'Contact';

const blank = (value: unknown) => !String(value ?? '').trim();

/**
 * Stores a clip for the REST route and the MCP tool. A company matches on its
 * domain and a person on their email. A match keeps the names it already has.
 */
export async function storeClip(
  repo: CrmRepository,
  actor: ActorContext,
  clip: ClipperUpsertRequest,
): Promise<{ company: Row | null; person: Row | null; note: Row | null }> {
  let company: Row | null = null;
  let person: Row | null = null;

  if (clip.company) {
    const { name, industry, linkedin_url } = clip.company;
    const domain = clip.company.domain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    const fields = {
      name,
      ...(industry ? { industry } : {}),
      custom_fields: {
        source_url: clip.source_url,
        // A person carries the source kind when the clip has one.
        ...(clip.person ? {} : { source_kind: clip.source_kind }),
        ...(linkedin_url ? { linkedin_url } : {}),
      },
    };
    company = domain && domain.includes('.')
      ? await upsertMatch(repo, actor, 'company', 'domain_norm', domain, { ...fields, domain }, (stored) => ({
          name: blank(stored.name) ? name : stored.name,
        }))
      : await repo.createRecord(actor, 'company', fields);
  }

  if (clip.person) {
    const parts = (clip.person.full_name ?? '').trim().split(/\s+/).filter(Boolean);
    const first = clip.person.first_name?.trim() || parts[0] || '';
    const last = clip.person.last_name?.trim() || parts.slice(1).join(' ');
    const email = clip.person.email?.trim().toLowerCase();
    const { title, linkedin_url } = clip.person;
    const fields = {
      first_name: first || NO_NAME,
      last_name: last,
      ...(title ? { title } : {}),
      ...(company?.id ? { company_id: String(company.id) } : {}),
      custom_fields: {
        source_url: clip.source_url,
        source_kind: clip.source_kind,
        ...(linkedin_url ? { linkedin_url } : {}),
      },
    };
    person = email
      ? await upsertMatch(repo, actor, 'person', 'primary_email_norm', email, { ...fields, primary_email: email }, (stored) =>
          keepPersonName(stored, first, last),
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
        summary: `Clipped from ${clip.source_kind}`,
        body_text: `${text}\nSource: ${clip.source_url}`,
      })
    : null;

  return { company, person, note };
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
 * Upserts one clipped record. A match takes the names `keepNames` returns and
 * adds the clip's custom fields to the stored ones.
 */
async function upsertMatch(
  repo: CrmRepository,
  actor: ActorContext,
  objectSlug: 'company' | 'person',
  uniqueField: string,
  value: string,
  data: Row & { custom_fields: Row },
  keepNames: (stored: Row) => Row,
): Promise<Row> {
  const upsert = () =>
    repo.upsertByUniqueField(actor, objectSlug, uniqueField, value, data, (stored, patch) => ({
      ...patch,
      ...keepNames(stored),
      custom_fields: { ...(stored.custom_fields as Row), ...data.custom_fields },
    }));
  // The unique index rejects the later of two concurrent creates once the first
  // has committed, so a second try finds that record and updates it.
  const { record } = await upsert().catch((err: { code?: string }) => {
    if (err.code !== '23505') throw err;
    return upsert();
  });
  return record;
}
