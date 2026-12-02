/**
 * Attendance-based salary deduction — the 21 approved scenarios, exercised on the PURE calc
 * (computeAttendanceDeduction). Integer-minute math; ₹35,000 / 21 working days / 9h/day,
 * so per-minute = 35000 / (21 × 9 × 60) = 35000/11340 = ₹3.0864.
 *
 * Covers: no-shortage, late/early/both, approval-only (no waive), approval+extra (full &
 * partial offset), extra-without-approval (no offset), pending/rejected (not eligible),
 * approved half/full-day leave, unauthorized full-day absence (never offset, even with a
 * huge pool), Attendance-Request grants (Layer 1) + no double-count in the pool, missing-
 * punch firm shortage (never offset), multi-day aggregation (pool consumed once), PT net,
 * and the worked example.
 */
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert');
const { computeAttendanceDeduction } = require('../src/services/attendance-deduction.calc');

const SALARY = { monthlyGross: 35000, salaryWorkingDays: 21, deductionHoursPerDay: 9 };
const PM = 35000 / (21 * 9 * 60);                         // ₹ per minute
const rupees = (min) => Math.round(min * PM);             // expected deduction for N unadjusted minutes
const run = (days, salary = SALARY, opts = {}) => computeAttendanceDeduction({ days, salary, opts });

// A single working day, defaulted to a clean full day; override per scenario.
const day = (o = {}) => ({
  date: o.date || '2026-11-02', required: 540, leaveFull: false, leaveHalf: false, leaveMin: 0,
  absent: false, workedMin: 540, lateMin: 0, earlyMin: 0, grantMin: 0, eligible: false, extraMin: 0, firmMin: 0, ...o,
});

// 1 ────────────────────────────────────────────────────────────────────────
test('1. normal 9h day → no shortage, no deduction', () => {
  const r = run([day()]);
  assert.strictEqual(r.unadjustedShortageMinutes, 0);
  assert.strictEqual(r.attendanceDeduction, 0);
});

// 2 ──
test('2. late login only, no regularization → deduct late minutes', () => {
  const r = run([day({ lateMin: 30, workedMin: 510 })]);
  assert.strictEqual(r.totalLateMinutes, 30);
  assert.strictEqual(r.nonEligibleShortageMinutes, 30);
  assert.strictEqual(r.attendanceDeduction, rupees(30));   // ₹93
});

// 3 ──
test('3. early logout only, no regularization → deduct early minutes', () => {
  const r = run([day({ earlyMin: 45, workedMin: 495 })]);
  assert.strictEqual(r.totalEarlyMinutes, 45);
  assert.strictEqual(r.attendanceDeduction, rupees(45));   // ₹139
});

// 4 ──
test('4. late + early, no regularization → deduct the combined minutes', () => {
  const r = run([day({ lateMin: 30, earlyMin: 30, workedMin: 480 })]);
  assert.strictEqual(r.unadjustedShortageMinutes, 60);
  assert.strictEqual(r.attendanceDeduction, rupees(60));   // ₹185
});

// 5 ── approval alone must NOT waive
test('5. approved regularization but NO extra hours → remainder still deducted', () => {
  const r = run([day({ lateMin: 60, eligible: true, extraMin: 0, workedMin: 480 })]);
  assert.strictEqual(r.eligibleShortageMinutes, 60);
  assert.strictEqual(r.adjustedMinutes, 0, 'no pool → nothing offset');
  assert.strictEqual(r.unadjustedShortageMinutes, 60);
  assert.strictEqual(r.attendanceDeduction, rupees(60));
});

// 6 ──
test('6. approved regularization + sufficient extra → fully offset, 0 deduction', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 60, eligible: true, workedMin: 480 }),
    day({ date: '2026-11-03', workedMin: 600, extraMin: 60 }),   // +1h surplus elsewhere
  ]);
  assert.strictEqual(r.eligibleShortageMinutes, 60);
  assert.strictEqual(r.totalExtraMinutes, 60);
  assert.strictEqual(r.adjustedMinutes, 60);
  assert.strictEqual(r.unadjustedShortageMinutes, 0);
  assert.strictEqual(r.attendanceDeduction, 0);
});

// 7 ──
test('7. approved regularization + INSUFFICIENT extra → partial offset, remainder deducted', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 60, eligible: true, workedMin: 480 }),
    day({ date: '2026-11-03', workedMin: 560, extraMin: 20 }),
  ]);
  assert.strictEqual(r.adjustedMinutes, 20);
  assert.strictEqual(r.unadjustedShortageMinutes, 40);
  assert.strictEqual(r.attendanceDeduction, rupees(40));   // ₹123
});

// 8 ── extra hours but NO approval → cannot be used
test('8. extra hours but NO approved regularization → no offset, full deduction', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 60, eligible: false, workedMin: 480 }),
    day({ date: '2026-11-03', workedMin: 640, extraMin: 100 }),
  ]);
  assert.strictEqual(r.eligibleShortageMinutes, 0);
  assert.strictEqual(r.adjustedMinutes, 0, 'pool can only offset eligible shortage');
  assert.strictEqual(r.nonEligibleShortageMinutes, 60);
  assert.strictEqual(r.attendanceDeduction, rupees(60));
});

// 9 / 10 ── pending & rejected regularizations are mapped to eligible=false upstream
test('9/10. pending or rejected regularization is not eligible → deducted', () => {
  const pending = run([day({ lateMin: 50, eligible: false, extraMin: 0, workedMin: 490 }),
    day({ date: '2026-11-03', workedMin: 650, extraMin: 110 })]);
  assert.strictEqual(pending.adjustedMinutes, 0);
  assert.strictEqual(pending.attendanceDeduction, rupees(50));
});

// 11 ──
test('11. approved half-day leave → no duplicate deduction for the leave half', () => {
  const r = run([day({ leaveHalf: true, leaveMin: 270, workedMin: 270, lateMin: 0, earlyMin: 0 })]);
  assert.strictEqual(r.approvedHalfDayLeaves, 1);
  assert.strictEqual(r.unadjustedShortageMinutes, 0);
  assert.strictEqual(r.attendanceDeduction, 0);
});

// 11b ── half-day leave reduces the shortage by the leave minutes (leave is never deducted)
test('11b. half-day leave (morning) + arrived late to the worked half → only the real late is deducted', () => {
  // Leave covers 270 min; computeSession measures late vs the FULL shift (300), so the leave
  // minutes must be removed → real late into the worked half = 30.
  const r = run([day({ leaveHalf: true, leaveMin: 270, lateMin: 300, earlyMin: 0, workedMin: 240 })]);
  assert.strictEqual(r.nonEligibleShortageMinutes, 30, 'leave-covered minutes are not deducted');
  assert.strictEqual(r.attendanceDeduction, rupees(30));
});

// 12 ──
test('12. approved full-day leave → zero deduction', () => {
  const r = run([day({ leaveFull: true, leaveMin: 540, workedMin: 0 })]);
  assert.strictEqual(r.approvedFullDayLeaves, 1);
  assert.strictEqual(r.attendanceDeduction, 0);
});

// 13 / 14 ── pending/rejected leave → treated as unauthorized absence upstream
test('13/14. pending or rejected leave (no punch) → unauthorized full-day absence (540)', () => {
  const r = run([day({ absent: true, workedMin: 0 })]);
  assert.strictEqual(r.unauthorizedAbsenceMinutes, 540);
  assert.strictEqual(r.attendanceDeduction, rupees(540));   // ₹1667 ≈ one day
});

// 15 ── unauthorized absence never offset
test('15. unauthorized full-day absence is NEVER offset, even with a large extra pool', () => {
  const r = run([
    day({ date: '2026-11-02', absent: true, workedMin: 0 }),
    day({ date: '2026-11-03', workedMin: 1080, extraMin: 540, eligible: true }),   // huge surplus + eligible
  ]);
  assert.strictEqual(r.adjustedMinutes, 0, 'pool cannot touch an absence');
  assert.strictEqual(r.unadjustedShortageMinutes, 540);
  assert.strictEqual(r.attendanceDeduction, rupees(540));
});

// 16 ── Attendance-Request grant reduces the day's shortage (Layer 1)
test('16. approved Attendance-Request grant reduces that day’s shortage', () => {
  const r = run([day({ lateMin: 120, grantMin: 120, workedMin: 420 })]);
  assert.strictEqual(r.totalGrantMinutes, 120);
  assert.strictEqual(r.unadjustedShortageMinutes, 0, 'granted hours cover the shortage');
  assert.strictEqual(r.attendanceDeduction, 0);
});

// 17 ── grant is NOT re-counted in the extra pool (duplicate prevention)
test('17. granted hours are not re-counted as extra pool (no double credit)', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 60, grantMin: 30, eligible: true, workedMin: 480 }),  // net 30 eligible
    day({ date: '2026-11-03', workedMin: 570, extraMin: 30 }),                                // pool 30
  ]);
  assert.strictEqual(r.totalGrantMinutes, 30);
  assert.strictEqual(r.totalExtraMinutes, 30, 'grant did not inflate the pool');
  assert.strictEqual(r.adjustedMinutes, 30);
  assert.strictEqual(r.unadjustedShortageMinutes, 0);
});

// 18 ── missing-punch firm shortage preserved, never offset
test('18. incomplete/missing-punch firm shortage is preserved and never offset', () => {
  const r = run([day({ firmMin: 240, eligible: true, extraMin: 1000, workedMin: 300 })]);
  assert.strictEqual(r.firmShortageMinutes, 240);
  assert.strictEqual(r.adjustedMinutes, 0);
  assert.strictEqual(r.attendanceDeduction, rupees(240));   // ₹741
});

// 19 ── multi-day: extra pool consumed once (never reused per day)
test('19. multiple eligible shortage days → extra pool consumed once, not per day', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 60, eligible: true, workedMin: 480 }),
    day({ date: '2026-11-03', lateMin: 60, eligible: true, workedMin: 480 }),   // eligible total 120
    day({ date: '2026-11-04', workedMin: 600, extraMin: 60 }),                  // pool 60
  ]);
  assert.strictEqual(r.eligibleShortageMinutes, 120);
  assert.strictEqual(r.adjustedMinutes, 60, 'the 60-min pool offsets 60 total, not 60 per day');
  assert.strictEqual(r.unadjustedShortageMinutes, 60);
  assert.strictEqual(r.attendanceDeduction, rupees(60));
});

// 20 ── Net with Professional Tax
test('20. net salary = gross − attendance deduction − professional tax', () => {
  const r = run([day({ lateMin: 30, earlyMin: 30, workedMin: 480 })]);
  const pt = 200;
  const net = 35000 - r.attendanceDeduction - pt;
  assert.strictEqual(r.attendanceDeduction, rupees(60));
  assert.strictEqual(net, 35000 - rupees(60) - 200);       // ₹34,615
});

// 21 ── the worked example from the spec
test('21. worked example (₹35,000 / 21d / 9h / PT ₹200) → ₹278 deduction, ₹34,522 net', () => {
  const r = run([
    day({ date: '2026-11-02', lateMin: 30, earlyMin: 30, workedMin: 480 }),               // 60, no regularization
    day({ date: '2026-11-03', lateMin: 60, eligible: true, workedMin: 480 }),             // 60 eligible
    day({ date: '2026-11-04', workedMin: 510, extraMin: 30 }),                            // pool 30 → offsets 30 of day2
    day({ date: '2026-11-05', leaveHalf: true, leaveMin: 270, workedMin: 270 }),          // half leave
    day({ date: '2026-11-06', leaveFull: true, leaveMin: 540, workedMin: 0 }),            // full leave
  ]);
  assert.strictEqual(r.nonEligibleShortageMinutes, 60);
  assert.strictEqual(r.adjustedMinutes, 30);
  assert.strictEqual(r.unadjustedShortageMinutes, 90);
  assert.strictEqual(r.attendanceDeduction, 278);
  assert.strictEqual(35000 - r.attendanceDeduction - 200, 34522);
  assert.strictEqual(r.perMinuteSalary > 3.08 && r.perMinuteSalary < 3.09, true);
});

// enabled=false safeguard
test('enableHourlyShortageDeduction=false → never deducts (still reports the breakdown)', () => {
  const r = run([day({ lateMin: 60, workedMin: 480 })], SALARY, { enabled: false });
  assert.strictEqual(r.unadjustedShortageMinutes, 60);
  assert.strictEqual(r.attendanceDeduction, 0);
});
