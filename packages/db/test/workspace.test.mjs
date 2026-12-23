import assert from 'node:assert/strict';
import test from 'node:test';
import { generateFreeBusySlots } from '../dist/workspace.js';

test('generateFreeBusySlots respects working hours, weekends, and busy buffers', () => {
  // Fixed Monday 2026-12-28 08:00 UTC
  const fromDate = new Date('2026-12-28T08:00:00.000Z');
  // Busy slot at 10:00-10:30 EST (15:00-15:30 UTC) with 15 min buffer blocks 14:45-15:45 UTC
  const busyStart = new Date('2026-12-28T15:00:00.000Z').getTime();
  const busyEnd = new Date('2026-12-28T15:30:00.000Z').getTime();

  const slots = generateFreeBusySlots({
    workingHours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 12, slotMinutes: 30, bufferMinutes: 15 },
    busyIntervals: [{ startMs: busyStart, endMs: busyEnd }],
    fromDate,
    daysAhead: 2,
    maxSlots: 8,
    timezone: 'America/New_York',
  });

  assert.ok(slots.length >= 4);
  const starts = slots.map((s) => s.start_at);
  // 14:00 UTC (9:00 AM EST) should be free
  assert.ok(starts.includes('2026-12-28T14:00:00.000Z'));
  // 14:30 UTC ends at 15:00 -> within 15m buffer of 15:00 busy start, so excluded!
  assert.equal(starts.includes('2026-12-28T14:30:00.000Z'), false);
  // 15:00 UTC is directly busy -> excluded!
  assert.equal(starts.includes('2026-12-28T15:00:00.000Z'), false);
  // 15:30 UTC is within 15m trailing buffer of 15:30 -> excluded!
  assert.equal(starts.includes('2026-12-28T15:30:00.000Z'), false);
  // 16:00 UTC (11:00 AM EST) should be free again!
  assert.ok(starts.includes('2026-12-28T16:00:00.000Z'));
});
