import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CrmDomainError } from '@archwayai/crm-db';
import {
  assertCadenceTransition,
  cancelRepCadenceRun,
  pauseRepCadenceRun,
  resumeRepCadenceRun,
  transitionRepCadenceRun,
} from '../dist/cadence-controls.js';

const RUN_ID = '0198c0de-0000-7000-8000-000000000001';
const CTX = { orgId: 'org_a', actorId: 'rep_1', actorKind: 'person', sourceKind: 'ui', role: 'rep' };
const STATUSES = ['active', 'paused', 'completed', 'stopped_reply', 'stopped_consent', 'stopped_deal_closed', 'cancelled'];
const ALLOWED = {
  pause: { active: 'paused' },
  resume: { paused: 'active' },
  cancel: { active: 'cancelled', paused: 'cancelled' },
};
const CONTROLS = { pause: pauseRepCadenceRun, resume: resumeRepCadenceRun, cancel: cancelRepCadenceRun };

const domainError = (status, code) => (err) => {
  assert.ok(err instanceof CrmDomainError);
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
};

/** Holds at most one run. The UPDATE reply echoes its parameters, as `RETURNING *` would. */
function mockPool(status, { failUpdate } = {}) {
  const queries = [];
  const pool = { queries, connects: 0, releases: 0 };
  const client = {
    query: async (sql, params) => {
      queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('SELECT status')) return { rows: status ? [{ status }] : [] };
      if (sql.includes('UPDATE')) {
        if (failUpdate) throw failUpdate;
        return { rows: [{ id: params[0], status: params[1], stopped_reason: params[2] ?? null }] };
      }
      return { rows: [] };
    },
    release: () => {
      pool.releases += 1;
    },
  };
  pool.connect = async () => {
    pool.connects += 1;
    return client;
  };
  pool.update = () => queries.find((q) => q.sql.startsWith('UPDATE'));
  pool.last = () => queries.at(-1).sql;
  return pool;
}

describe('assertCadenceTransition', () => {
  for (const action of Object.keys(ALLOWED)) {
    for (const status of STATUSES) {
      const next = ALLOWED[action][status];
      it(`${action} from ${status} ${next ? `leads to ${next}` : 'is rejected'}`, () => {
        if (next) assert.equal(assertCadenceTransition(status, action), next);
        else assert.throws(() => assertCadenceTransition(status, action), domainError(409, 'INVALID_CADENCE_TRANSITION'));
      });
    }
  }

  it('rejects an unknown status and names both the status and the action', () => {
    assert.throws(() => assertCadenceTransition('archived', 'cancel'), (err) => {
      assert.match(err.message, /cancel.*'archived'/);
      assert.deepEqual(err.details, { current_status: 'archived', action: 'cancel' });
      return true;
    });
  });
});

describe('cadence run controls', () => {
  it('locks the run in the caller\'s org, updates it and commits', async () => {
    for (const [action, from] of [['pause', 'active'], ['resume', 'paused'], ['cancel', 'active'], ['cancel', 'paused']]) {
      const pool = mockPool(from);
      const row = await CONTROLS[action](pool, CTX, RUN_ID);
      assert.deepEqual([row.id, row.status], [RUN_ID, ALLOWED[action][from]]);

      const [begin, select, update, commit, ...rest] = pool.queries;
      assert.match(begin.sql, /^BEGIN; SELECT set_config\('app\.org_id', 'org_a', true\)$/);
      assert.match(select.sql, /FROM public\.crm_cadence_runs WHERE id = \$1 FOR UPDATE$/);
      assert.deepEqual(select.params, [RUN_ID]);
      assert.match(update.sql, /^UPDATE public\.crm_cadence_runs SET .*updated_at = now\(\) WHERE id = \$1 RETURNING \*$/);
      assert.equal(commit.sql, 'COMMIT');
      assert.deepEqual(rest, []);
      assert.equal(pool.releases, 1);
    }
  });

  it('makes an overdue or unscheduled run due now on resume, and clears the reason', async () => {
    const pool = mockPool('paused');
    const row = await resumeRepCadenceRun(pool, CTX, RUN_ID);
    const { sql, params } = pool.update();
    assert.match(
      sql,
      /next_run_at = CASE WHEN next_run_at IS NULL OR next_run_at < now\(\) THEN now\(\) ELSE next_run_at END/,
    );
    assert.match(sql, /stopped_reason = NULL/);
    assert.deepEqual(params, [RUN_ID, 'active']);
    assert.equal(row.stopped_reason, null);
  });

  it('records a reason on pause and cancel without touching the schedule', async () => {
    for (const [action, fallback] of [['pause', 'Paused by rep_1'], ['cancel', 'Cancelled by rep_1']]) {
      for (const [reason, stored] of [['  Buyer on leave ', 'Buyer on leave'], ['   ', fallback], [undefined, fallback]]) {
        const pool = mockPool('active');
        const row = await CONTROLS[action](pool, CTX, RUN_ID, { reason });
        assert.equal(row.stopped_reason, stored);
        assert.deepEqual(pool.update().params, [RUN_ID, ALLOWED[action].active, stored]);
        assert.doesNotMatch(pool.update().sql, /next_run_at/);
      }
    }
  });

  it('never puts a caller-supplied reason into the SQL text', async () => {
    const pool = mockPool('active');
    const reason = `x'; DROP TABLE crm_people; --`;
    await cancelRepCadenceRun(pool, CTX, RUN_ID, { reason });
    assert.ok(pool.queries.every((q) => !q.sql.includes('DROP TABLE')));
    assert.equal(pool.update().params[2], reason);
  });

  it('rejects an invalid transition with 409 and rolls back without updating', async () => {
    for (const [action, control] of Object.entries(CONTROLS)) {
      for (const status of STATUSES.filter((s) => !ALLOWED[action][s])) {
        const pool = mockPool(status);
        await assert.rejects(control(pool, CTX, RUN_ID), domainError(409, 'INVALID_CADENCE_TRANSITION'));
        assert.equal(pool.update(), undefined, `${action} from ${status}`);
        assert.equal(pool.last(), 'ROLLBACK');
        assert.equal(pool.releases, 1);
      }
    }
  });

  it('rejects a read-only role with 403 before opening a connection', async () => {
    for (const control of Object.values(CONTROLS)) {
      const pool = mockPool('active');
      await assert.rejects(control(pool, { ...CTX, role: 'read_only' }, RUN_ID), domainError(403, 'FORBIDDEN'));
      assert.equal(pool.connects, 0);
    }
  });

  it('returns 404 for a missing run, and for a malformed id without querying', async () => {
    for (const control of Object.values(CONTROLS)) {
      const missing = mockPool(null);
      await assert.rejects(control(missing, CTX, RUN_ID), domainError(404, 'CADENCE_NOT_FOUND'));
      assert.equal(missing.update(), undefined);
      assert.equal(missing.last(), 'ROLLBACK');

      const malformed = mockPool('active');
      await assert.rejects(control(malformed, CTX, 'not-a-uuid'), domainError(404, 'CADENCE_NOT_FOUND'));
      assert.equal(malformed.connects, 0);
    }
  });

  it('rolls back and releases the connection when the update fails', async () => {
    const pool = mockPool('active', { failUpdate: new Error('connection lost') });
    await assert.rejects(transitionRepCadenceRun(pool, CTX, RUN_ID, 'pause'), /connection lost/);
    assert.equal(pool.last(), 'ROLLBACK');
    assert.equal(pool.releases, 1);
  });
});
