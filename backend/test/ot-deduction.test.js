/**
 * OT deduction: measured late-arrival and early-departure time comes off a
 * PERIOD's overtime, never off a single day's.
 *
 * Policy under test: overtimeHours (period) = max(0, gross OT − (late + early)).
 * Grace windows are applied upstream in computeSession(), so anything inside
 * the grace window must deduct nothing.
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  summarizeEmployee,
  otDeductionHours,
} = require('../src/services/attendance-summary.util');
const { computeSession } = require('../src/services/attendance.util');

// A session shaped like computeSession()'s output, for arithmetic tests.
const S = (over) => ({
  count: 2,
  status: 'present',
  effectiveHours: 9 + (over.overtimeHours || 0),
  breakHours: 0,
  overtimeHours: 0,
  lateArrivalMin: 0,
  earlyDepartureMin: 0,
  ...over,
});

// ── otDeductionHours: the pure helper ───────────────────────────────────────

test('otDeductionHours: no deviations → 0', () => {
  assert.strictEqual(otDeductionHours([S({}), S({})]), 0);
});

test('otDeductionHours: sums late across sessions', () => {
  const r = otDeductionHours([S({ lateArrivalMin: 30 }), S({ lateArrivalMin: 90 })]);
  assert.strictEqual(r, 2); // 120 min
});

test('otDeductionHours: sums early-departure across sessions', () => {
  const r = otDeductionHours([S({ earlyDepartureMin: 45 }), S({ earlyDepartureMin: 15 })]);
  assert.strictEqual(r, 1); // 60 min
});

test('otDeductionHours: late and early on the same day both count', () => {
  const r = otDeductionHours([S({ lateArrivalMin: 30, earlyDepartureMin: 30 })]);
  assert.strictEqual(r, 1);
});

test('otDeductionHours: rounds to 2 decimals', () => {
  // 10 min = 0.1667 h → 0.17
  assert.strictEqual(otDeductionHours([S({ lateArrivalMin: 10 })]), 0.17);
});

test('otDeductionHours: empty / missing fields are 0, never NaN', () => {
  assert.strictEqual(otDeductionHours([]), 0);
  assert.strictEqual(otDeductionHours(), 0);
  assert.strictEqual(otDeductionHours([{ count: 0 }]), 0);
});

// ── summarizeEmployee: the period figures ───────────────────────────────────

test('summarizeEmployee: deduction comes off gross OT', () => {
  const s = summarizeEmployee(
    [S({ overtimeHours: 3 }), S({ lateArrivalMin: 60 })],
    { working: 2 },
  );
  assert.strictEqual(s.grossOvertimeHours, 3);
  assert.strictEqual(s.otDeductionHours, 1);
  assert.strictEqual(s.overtimeHours, 2);
});

test('summarizeEmployee: net OT floors at 0, never negative', () => {
  const s = summarizeEmployee(
    [S({ overtimeHours: 1 }), S({ lateArrivalMin: 300 })],
    { working: 2 },
  );
  assert.strictEqual(s.grossOvertimeHours, 1);
  assert.strictEqual(s.otDeductionHours, 5);
  assert.strictEqual(s.overtimeHours, 0, 'must not go negative');
});

test('summarizeEmployee: no deviations → net equals gross', () => {
  const s = summarizeEmployee([S({ overtimeHours: 4 })], { working: 1 });
  assert.strictEqual(s.overtimeHours, 4);
  assert.strictEqual(s.grossOvertimeHours, 4);
  assert.strictEqual(s.otDeductionHours, 0);
});

test('summarizeEmployee: deviations but no OT → stays 0, not negative', () => {
  const s = summarizeEmployee([S({ lateArrivalMin: 120 })], { working: 1 });
  assert.strictEqual(s.overtimeHours, 0);
  assert.strictEqual(s.grossOvertimeHours, 0);
  assert.strictEqual(s.otDeductionHours, 2);
});

test('summarizeEmployee: deduction offsets ACROSS days, not within one', () => {
  // Day 1: 4h OT, clean. Day 2: no OT, 2h late.
  const s = summarizeEmployee(
    [S({ overtimeHours: 4 }), S({ lateArrivalMin: 120 })],
    { working: 2 },
  );
  assert.strictEqual(s.overtimeHours, 2, 'day 2 lateness reduces the period total');
});

test('summarizeEmployee: gross/deduction/net stay self-consistent', () => {
  const s = summarizeEmployee(
    [S({ overtimeHours: 2.5, lateArrivalMin: 15 }), S({ overtimeHours: 1.25, earlyDepartureMin: 45 })],
    { working: 2 },
  );
  assert.strictEqual(s.grossOvertimeHours, 3.75);
  assert.strictEqual(s.otDeductionHours, 1);
  assert.strictEqual(s.overtimeHours, 2.75);
  assert.strictEqual(
    Math.round((s.overtimeHours + s.otDeductionHours) * 100) / 100,
    s.grossOvertimeHours,
    'net + deduction must equal gross whenever net has not floored',
  );
});

// ── Regression guard: existing summary fields must not shift ────────────────

test('summarizeEmployee: absent/present/leave maths unchanged by this feature', () => {
  const sessions = [
    S({ status: 'present' }),
    S({ status: 'half_day' }),
    S({ status: 'incomplete', date: '2026-07-03' }),
  ];
  const s = summarizeEmployee(sessions, { working: 23, leaveDays: 1 });
  assert.strictEqual(s.present, 1);
  assert.strictEqual(s.half, 1);
  assert.strictEqual(s.incomplete, 1);
  assert.strictEqual(s.attended, 3);
  assert.strictEqual(s.absent, 19); // 23 - 3 - 1
  assert.strictEqual(s.missingPunchDetails.length, 1);
});

// ── Grace is honoured because computeSession applies it ─────────────────────

test('grace window: arriving inside it deducts nothing', () => {
  const shift = { start: '09:00', end: '18:00' };
  // Exactly on time.
  const onTime = computeSession(['09:00', '18:00'], shift);
  assert.strictEqual(otDeductionHours([onTime]), 0, 'on-time day must deduct 0');
});

test('grace window: a genuinely late arrival does deduct', () => {
  const shift = { start: '09:00', end: '18:00' };
  const late = computeSession(['10:30', '19:30'], shift);
  assert.ok(late.lateArrivalMin > 0, 'fixture must actually be late');
  assert.ok(otDeductionHours([late]) > 0, 'a late day must deduct more than 0');
});

// ── Single-day views must NOT be netted ─────────────────────────────────────

test('computeSession stays gross: per-day OT is untouched by the deduction', () => {
  const shift = { start: '09:00', end: '18:00' };
  const c = computeSession(['10:00', '21:00'], shift); // late AND long
  assert.ok(c.lateArrivalMin > 0);
  // computeSession must not subtract its own lateness from its own overtime —
  // /my-status and /hr/overview depend on it reporting the measured day.
  assert.strictEqual(
    c.overtimeHours,
    Math.max(0, Math.round((c.effectiveHours - 9) * 100) / 100),
    'per-day overtime must remain effectiveHours − threshold, ungrossed',
  );
});
