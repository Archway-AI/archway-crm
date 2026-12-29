import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DUE_CADENCE_RUNS_SQL } from '../src/cadence-selection.ts';

test('20 earlier approval holds cannot crowd a later automatic step out of a worker tick', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('now', () => 100);
    db.exec(`
      ATTACH DATABASE ':memory:' AS public;
      CREATE TABLE public.crm_cadence_runs (
        id INTEGER PRIMARY KEY, status TEXT, next_run_at INTEGER, current_step INTEGER, steps_json TEXT
      );
    `);
    const add = db.prepare('INSERT INTO public.crm_cadence_runs VALUES (?, ?, ?, ?, ?)');
    const held = { requires_approval: true };
    const automatic = { requires_approval: false };
    const pick = () => db.prepare(DUE_CADENCE_RUNS_SQL).all().map(row => row.id);
    for (let i = 1; i <= 20; i++) {
      add.run(i, 'active', i, 1, JSON.stringify([automatic, held]));
    }
    add.run(21, 'active', 21, 1, JSON.stringify([held, automatic]));
    add.run(22, 'paused', 1, 0, JSON.stringify([automatic]));
    add.run(23, 'active', 101, 0, JSON.stringify([automatic]));
    assert.deepEqual(pick(), [21]);

    // Legacy steps may omit the flag. Exhausted runs must be marked complete by the worker.
    add.run(24, 'active', 24, 0, '[{}]');
    add.run(25, 'active', 25, 1, JSON.stringify([held]));
    assert.deepEqual(pick(), [21, 24, 25]);
    for (let i = 26; i <= 50; i++) add.run(i, 'active', i, 0, '[{}]');
    assert.deepEqual(pick(), [21, ...Array.from({ length: 19 }, (_, i) => i + 24)]);
  } finally {
    db.close();
  }
});
