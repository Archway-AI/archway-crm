import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';
import {
  computeSequenceMetrics,
  CrmV20Repository,
  extractMentionedHandles,
  normalizeSequenceSteps,
} from '../dist/v20-collab-sequences.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const TABLES = ['crm_notifications', 'crm_sequence_templates'];

const step = (overrides = {}) => ({ delay_days: 2, subject: 'Hello', body_template: 'Hi {{first_name}}', ...overrides });

describe('0014 migration structure', () => {
  const read = (name) => readFileSync(new URL(`../../../sql/${name}`, import.meta.url), 'utf8');
  const sql = read('0014_notifications_and_sequences.sql');

  it('creates exactly the two tables, each with the org_id check', () => {
    const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(crm_[a-z_]+) \(([\s\S]*?)\n\);/g)];
    assert.deepEqual(created.map((m) => m[1]), TABLES);
    for (const [, name, body] of created) {
      assert.ok(body.includes("org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')"), name);
    }
  });

  it('uses the RLS and grant block of 0012 word for word', () => {
    const block = (text) => text.slice(text.lastIndexOf('DO $$')).replace(/ARRAY\[[^\]]+\]/, 'ARRAY[]');
    assert.equal(block(sql), block(read('0012_deal_room_map_and_evals.sql')));
    assert.match(sql, /ARRAY\['crm_notifications', 'crm_sequence_templates'\]/);
  });
});

describe('extractMentionedHandles', () => {
  it('finds unique lowercased handles after whitespace or punctuation', () => {
    assert.deepEqual(extractMentionedHandles('@Maya please ask (@sam_lee), @maya and "@j.doe-2"'), [
      'maya',
      'sam_lee',
      'j.doe-2',
    ]);
    assert.deepEqual(extractMentionedHandles('Thanks @maya. Over to @sam...\n@lee'), ['maya', 'sam', 'lee']);
  });

  it('never matches email addresses', () => {
    for (const text of ['maya@northstar.com', 'Mail maya.chen+crm@northstar.com', 'x-@northstar.com', 'josé@northstar.com']) {
      assert.deepEqual(extractMentionedHandles(text), [], text);
    }
  });

  it('ignores handles that are too short, too long, or start with a digit', () => {
    assert.deepEqual(extractMentionedHandles(`@ @a @a. @1abc @${'x'.repeat(65)}`), []);
    assert.deepEqual(extractMentionedHandles(`@${'x'.repeat(64)}`), ['x'.repeat(64)]);
  });
});

describe('normalizeSequenceSteps', () => {
  it('numbers steps in order, trims text, and drops unknown keys', () => {
    assert.deepEqual(normalizeSequenceSteps([step({ step_number: 9, subject: ' A ', extra: 1 }), step({ delay_days: 0 })]), [
      { step_number: 1, delay_days: 2, subject: 'A', body_template: 'Hi {{first_name}}' },
      { step_number: 2, delay_days: 0, subject: 'Hello', body_template: 'Hi {{first_name}}' },
    ]);
  });

  it('accepts every limit exactly', () => {
    const max = step({ delay_days: 90, subject: 's'.repeat(200), body_template: 'b'.repeat(8000) });
    assert.equal(normalizeSequenceSteps(Array(10).fill(max)).length, 10);
  });

  it('rejects anything outside the limits', () => {
    const bad = [
      undefined,
      null,
      {},
      [],
      Array(11).fill(step()),
      [null],
      [step({ delay_days: -1 })],
      [step({ delay_days: 91 })],
      [step({ delay_days: 1.5 })],
      [step({ delay_days: '2' })],
      [step({ delay_days: undefined })],
      [step({ subject: '  ' })],
      [step({ subject: 's'.repeat(201) })],
      [step({ body_template: '' })],
      [step({ body_template: 'b'.repeat(8001) })],
    ];
    for (const steps of bad) {
      assert.throws(() => normalizeSequenceSteps(steps), { status: 422, code: 'INVALID_SEQUENCE_STEPS' });
    }
  });
});

describe('computeSequenceMetrics', () => {
  it('maps the stored run statuses and rounds the reply rate', () => {
    const statuses = ['active', 'paused', 'completed', 'stopped_reply', 'stopped_consent', 'stopped_deal_closed', 'cancelled'];
    const runs = statuses.map((status) => ({ cadence_name: 'intro', status }));
    assert.deepEqual(computeSequenceMetrics([...runs, { cadence_name: 'other', status: 'stopped_reply', count: 3 }]), {
      intro: { enrolled: 7, active: 1, replied: 1, completed: 1, opted_out: 1, reply_rate_bps: 1429 },
      other: { enrolled: 3, active: 0, replied: 3, completed: 0, opted_out: 0, reply_rate_bps: 10000 },
    });
    assert.deepEqual(computeSequenceMetrics([]), {});
    assert.equal(computeSequenceMetrics([{cadence_name:"empty",status:"active",count:0}]).empty.reply_rate_bps, null);
  });

  it('is safe for cadences named like object members', () => {
    assert.equal(computeSequenceMetrics([{ cadence_name: 'constructor', status: 'active' }]).constructor.enrolled, 1);
  });
});

describe('CrmV20Repository on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG_A = `org_v20_a_${run}`;
  const ORG_B = `org_v20_b_${run}`;
  const actor = (actorId, role = 'rep', orgId = ORG_A) => ({ orgId, actorId, actorKind: 'person', sourceKind: 'ui', role });
  const rep = actor('Rep_One');
  const maya = actor('maya');
  const admin = actor('boss', 'admin');
  // node --test runs files in parallel, so this suite gets its own database and login role.
  const scratch = `crm_v20_test_${run}`;
  const appPassword = 'crm_app_v20_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    // Twice, because every deploy replays all migrations.
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmV20Repository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  const notify = (recipient, extra = {}) =>
    repo.createNotification(rep, { recipient_actor_id: recipient, kind: 'buyer_reply', title: 'Reply', ...extra });

  it('has FORCE RLS on both tables', async () => {
    const res = await adminPool.query(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity`,
      [TABLES],
    );
    assert.equal(res.rows.length, TABLES.length);
  });

  it('creates notifications, shortens long text, and rejects bad input', async () => {
    const row = await notify(' long ', { title: 't'.repeat(500), body: 'b'.repeat(5000), href: '/records/deal/1' });
    assert.equal(row.recipient_actor_id, 'long');
    assert.equal(row.title.length, 200);
    assert.equal(row.body.length, 2000);
    assert.equal(row.actor_id, 'Rep_One');
    assert.equal(row.read_at, null);
    const bad = [
      ['', {}],
      ['x'.repeat(257), {}],
      ['maya', { title: '  ' }],
      ['maya', { kind: 'nope' }],
      ['maya', { record_id: 'nope' }],
      ['maya', { href: 'javascript:alert(1)' }],
    ];
    for (const [recipient, extra] of bad) {
      await assert.rejects(notify(recipient, extra), { status: 422, code: 'INVALID_NOTIFICATION' });
    }
  });

  it('notifies each mentioned member once, skips the author, and links the record', async () => {
    const recordId = '01944444-3000-7000-8000-000000000003';
    const created = await repo.notifyMentionsInText(rep, {
      text: 'Hey @Maya and @rep_one, also @maya. cc sam@x.co',
      objectSlug: 'deal',
      recordId,
      href: `/records/deal/${recordId}`,
      contextLabel: 'Northstar Rollout',
    });
    assert.deepEqual(created.map((n) => n.recipient_actor_id), ['maya']);
    assert.equal(created[0].kind, 'mention');
    assert.equal(created[0].title, 'Rep_One mentioned you in Northstar Rollout');
    assert.equal(created[0].record_id, recordId);
    assert.deepEqual(await repo.notifyMentionsInText(rep, { text: 'no one', contextLabel: 'x' }), []);
  });

  it('delivers a mention to a member whose actor id has capitals', async () => {
    await repo.notifyMentionsInText(maya, { text: '@Rep_One look', contextLabel: 'Deal' });
    const { notifications, unread_count } = await repo.listNotifications(rep);
    assert.deepEqual([notifications.length, unread_count], [1, 1]);
    assert.deepEqual(await repo.markNotificationsRead(rep, { all: true }), { updated: 1 });
  });

  it('lists unread first, pages, and counts all unread', async () => {
    const lee = actor('lee');
    const ids = [];
    for (const title of ['one', 'two', 'three']) ids.push((await notify('lee', { title })).id);
    await repo.markNotificationsRead(lee, { ids: [ids[2]] });
    const titles = async (opts) => (await repo.listNotifications(lee, opts)).notifications.map((n) => n.title);
    assert.deepEqual(await titles(), ['two', 'one', 'three']);
    assert.deepEqual(await titles({ unreadOnly: true }), ['two', 'one']);
    const page = await repo.listNotifications(lee, { limit: 1 });
    assert.deepEqual([page.notifications.length, page.unread_count], [1, 2]);
  });

  it('keeps members out of each other’s notifications and lets admins in', async () => {
    const { id } = await notify('kim');
    await assert.rejects(repo.listNotifications(rep, { recipientActorId: 'kim' }), { status: 403 });
    await assert.rejects(repo.listNotifications(rep, { recipientActorId: '*' }), { status: 403 });
    await assert.rejects(repo.markNotificationsRead(rep, { all: true, recipientActorId: 'kim' }), { status: 403 });
    assert.deepEqual(await repo.markNotificationsRead(rep, { ids: [id] }), { updated: 0 });

    const everyone = await repo.listNotifications(admin, { recipientActorId: '*' });
    assert.ok(new Set(everyone.notifications.map((n) => n.recipient_actor_id)).size > 1);
    // An admin clearing their own bell must not clear the team's.
    assert.deepEqual(await repo.markNotificationsRead(admin, { all: true }), { updated: 0 });
    assert.deepEqual(await repo.markNotificationsRead(admin, { ids: [id] }), { updated: 1 });
    assert.deepEqual(await repo.markNotificationsRead(admin, { ids: [id] }), { updated: 0 });
    assert.deepEqual(await repo.markNotificationsRead(admin, { all: true, recipientActorId: '*' }), {
      updated: everyone.unread_count - 1,
    });
  });

  it('requires a target when marking read', async () => {
    await assert.rejects(repo.markNotificationsRead(rep, {}), { status: 422 });
    await assert.rejects(repo.markNotificationsRead(rep, { ids: ['nope'] }), { status: 422 });
    assert.deepEqual(await repo.markNotificationsRead(rep, { ids: [] }), { updated: 0 });
  });

  it('creates and updates templates, keeping fields the caller omits', async () => {
    const first = await repo.upsertSequenceTemplate(rep, {
      slug: 'intro',
      name: 'Intro',
      description: 'First touch',
      stop_on_reply: false,
      status: 'paused',
      steps: [step()],
    });
    assert.equal(first.created_by, 'Rep_One');
    assert.equal(first.stop_on_deal_close, true);
    const second = await repo.upsertSequenceTemplate(maya, { slug: 'intro', name: 'Intro v2', steps: [step(), step()] });
    assert.deepEqual(
      [second.id, second.name, second.description, second.status, second.stop_on_reply, second.created_by],
      [first.id, 'Intro v2', 'First touch', 'paused', false, 'Rep_One'],
    );
    assert.deepEqual(second.steps_json.map((s) => s.step_number), [1, 2]);
    const cleared = await repo.upsertSequenceTemplate(rep, { slug: 'intro', name: 'Intro', description: null, steps: [step()] });
    assert.equal(cleared.description, null);
    assert.equal((await repo.getSequenceTemplateBySlug(rep, 'intro')).name, 'Intro');
    assert.equal(await repo.getSequenceTemplateBySlug(rep, 'missing'), null);
  });

  it('rejects invalid templates and read-only editors', async () => {
    const valid = { slug: 'ok', name: 'Ok', steps: [step()] };
    for (const slug of ['A', '1ab', 'intro-test']) {
      await assert.rejects(repo.upsertSequenceTemplate(rep, { ...valid, slug }), { code: 'INVALID_CADENCE_SLUG' });
    }
    for (const patch of [{ name: ' ' }, { status: 'x' }, { stop_on_reply: 'no' }]) {
      await assert.rejects(repo.upsertSequenceTemplate(rep, { ...valid, ...patch }), { code: 'INVALID_SEQUENCE_TEMPLATE' });
    }
    await assert.rejects(repo.upsertSequenceTemplate(rep, { ...valid, steps: [] }), { code: 'INVALID_SEQUENCE_STEPS' });
    const viewer = actor('viewer', 'read_only');
    await assert.rejects(repo.upsertSequenceTemplate(viewer, valid), { status: 403 });
    await assert.rejects(repo.deleteSequenceTemplate(viewer, 'intro'), { status: 403 });
  });

  it('merges live run metrics matched by slug or name', async () => {
    await repo.upsertSequenceTemplate(rep, { slug: 'follow_up', name: 'follow_up_runs', steps: [step()] });
    await withOrgTx(appPool, ORG_A, async (client) => {
      const mailbox = await client.query(
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider) VALUES ($1, 'rep', $2, 'gmail') RETURNING id`,
        [ORG_A, `rep@${run}.co`],
      );
      const person = await client.query(
        `INSERT INTO public.crm_people (org_id, first_name) VALUES ($1, 'Maya') RETURNING id`,
        [ORG_A],
      );
      for (const [slug, status] of [
        ['intro', 'active'],
        ['intro', 'stopped_reply'],
        ['intro', 'stopped_consent'],
        ['follow_up_runs', 'completed'],
        ['unrelated', 'active'],
      ]) {
        await client.query(
          `INSERT INTO public.crm_cadence_runs (org_id, cadence_slug, mailbox_id, person_id, status, started_by)
           VALUES ($1, $2, $3, $4, $5, 'rep')`,
          [ORG_A, slug, mailbox.rows[0].id, person.rows[0].id, status],
        );
      }
    });
    const metrics = Object.fromEntries((await repo.listSequenceTemplates(rep)).map((t) => [t.slug, t.metrics]));
    assert.deepEqual(metrics, {
      intro: { enrolled: 3, active: 1, replied: 1, completed: 0, opted_out: 1, reply_rate_bps: 3333 },
      'follow_up': { enrolled: 1, active: 0, replied: 0, completed: 1, opted_out: 0, reply_rate_bps: 0 },
    });
  });

  it('keeps tenants apart', async () => {
    const outsider = actor('maya', 'admin', ORG_B);
    assert.deepEqual(await repo.listNotifications(outsider, { recipientActorId: '*' }), { notifications: [], unread_count: 0 });
    assert.deepEqual(await repo.listSequenceTemplates(outsider), []);
    await assert.rejects(repo.deleteSequenceTemplate(outsider, 'intro'), { status: 404 });
    // The same slug in another org is a separate template.
    await repo.upsertSequenceTemplate(outsider, { slug: 'intro', name: 'Theirs', steps: [step()] });
    assert.equal((await repo.getSequenceTemplateBySlug(rep, 'intro')).name, 'Intro');
  });

  it('deletes a template once', async () => {
    assert.deepEqual(await repo.deleteSequenceTemplate(rep, 'intro'), { deleted: true, slug: 'intro' });
    await assert.rejects(repo.deleteSequenceTemplate(rep, 'intro'), { status: 404, code: 'SEQUENCE_TEMPLATE_NOT_FOUND' });
  });
});
