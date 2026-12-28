/**
 * Overtime deduction for APPROVED Late Login / Early Logout permissions.
 *
 * Policy under test: a period's payable overtime = max(0, gross OT − the
 * permission time the employee was actually GRANTED over that period).
 *
 * Only approvals deduct. Pending, rejected, cancelled and cl_deducted records
 * must not (cl_deducted has already been paid for with a half-day CL debit —
 * deducting overtime as well would penalise one event twice).
 */
process.env.NODE_ENV = 'test';
process.env.EMAIL_DRY_RUN = 'true';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const test = require('node:test');
const assert = require('node:assert');
const svc = require('../src/services/late-login.service');
const PP = require('../src/services/permission-policy.service');

const {
  overtimeDeductionHours,
  deductsOvertime,
  MAX_PERMISSION_MINUTES,
  EARLY_LOGOUT_MAX_MINUTES,
} = svc;

// A shape()'d permission record.
const rec = (over = {}) => ({
  date: '2026-12-10',
  requestType: 'late_login',
  expectedTime: '09:00',
  actualTime: '09:30',
  status: PP.STATUS.AUTO_APPROVED,
  ...over,
});

// ── Which statuses deduct ───────────────────────────────────────────────────

test('deductsOvertime: only auto_approved and manager_approved', () => {
  assert.strictEqual(deductsOvertime({ status: PP.STATUS.AUTO_APPROVED }), true);
  assert.strictEqual(deductsOvertime({ status: PP.STATUS.MANAGER_APPROVED }), true);

  assert.strictEqual(deductsOvertime({ status: PP.STATUS.MANAGER_PENDING }), false);
  assert.strictEqual(deductsOvertime({ status: PP.STATUS.MANAGER_REJECTED }), false);
  assert.strictEqual(deductsOvertime({ status: PP.STATUS.HR_REVIEW }), false);
  assert.strictEqual(deductsOvertime({ status: PP.STATUS.CL_DEDUCTED }), false);
  assert.strictEqual(deductsOvertime({ status: 'pending' }), false);
  assert.strictEqual(deductsOvertime({ status: 'rejected' }), false);
  assert.strictEqual(deductsOvertime({ status: 'cancelled' }), false);
  assert.strictEqual(deductsOvertime({}), false);
});

test('cl_deducted does NOT also lose overtime (no double penalty)', () => {
  const r = overtimeDeductionHours([rec({ status: PP.STATUS.CL_DEDUCTED, actualTime: '11:00' })]);
  assert.strictEqual(r, 0);
});

test('a pending request deducts nothing until it is approved', () => {
  const pending = rec({ status: PP.STATUS.MANAGER_PENDING, actualTime: '10:00' });
  assert.strictEqual(overtimeDeductionHours([pending]), 0);
  const approved = { ...pending, status: PP.STATUS.MANAGER_APPROVED };
  assert.strictEqual(overtimeDeductionHours([approved]), 1);
});

// ── Minutes granted, by request type ────────────────────────────────────────

test('late_login: minutes measured forward from shift start', () => {
  assert.strictEqual(overtimeDeductionHours([rec({ actualTime: '09:30' })]), 0.5);
  assert.strictEqual(overtimeDeductionHours([rec({ actualTime: '10:00' })]), 1);
});

test('early_logout: minutes measured back from shift end', () => {
  const r = rec({ requestType: 'early_logout', expectedTime: '18:00', actualTime: '16:00' });
  assert.strictEqual(overtimeDeductionHours([r]), 2);
});

test('sums across several approved records', () => {
  const r = overtimeDeductionHours([
    rec({ date: '2026-12-01', actualTime: '09:30' }),                                              // 30 min
    rec({ date: '2026-12-02', actualTime: '10:00' }),                                              // 60 min
    rec({ date: '2026-12-03', requestType: 'early_logout', expectedTime: '18:00', actualTime: '17:30' }), // 30 min
  ]);
  assert.strictEqual(r, 2); // 120 min
});

// ── Policy caps ────────────────────────────────────────────────────────────

test('a late_login is capped at its 2h policy maximum', () => {
  // 09:00 → 14:00 is 5h, far beyond what could have been granted.
  const r = overtimeDeductionHours([rec({ actualTime: '14:00' })]);
  assert.strictEqual(r, MAX_PERMISSION_MINUTES / 60);
  assert.strictEqual(r, 2);
});

test('an early_logout is capped at its 4h policy maximum', () => {
  const r = overtimeDeductionHours([
    rec({ requestType: 'early_logout', expectedTime: '18:00', actualTime: '10:00' }), // 8h
  ]);
  assert.strictEqual(r, EARLY_LOGOUT_MAX_MINUTES / 60);
  assert.strictEqual(r, 4);
});

// ── Overnight shifts ───────────────────────────────────────────────────────

test('overnight shift: late login past midnight measures forward, not negative', () => {
  // 22:00 shift start, logged in 23:30 → 90 min late.
  const r = overtimeDeductionHours([rec({ expectedTime: '22:00', actualTime: '23:30' })]);
  assert.strictEqual(r, 1.5);
});

test('overnight shift: early logout before a 06:00 end', () => {
  const r = overtimeDeductionHours([
    rec({ requestType: 'early_logout', expectedTime: '06:00', actualTime: '05:00' }),
  ]);
  assert.strictEqual(r, 1);
});

// ── Date filtering ─────────────────────────────────────────────────────────

test('records outside [from, to] are ignored', () => {
  const records = [
    rec({ date: '2026-11-30', actualTime: '10:00' }),   // before
    rec({ date: '2026-12-10', actualTime: '10:00' }),   // inside
    rec({ date: '2027-01-02', actualTime: '10:00' }),   // after
  ];
  const r = overtimeDeductionHours(records, { from: '2026-12-01', to: '2026-12-31' });
  assert.strictEqual(r, 1, 'only the in-range record deducts');
});

test('omitting from/to counts every record given', () => {
  const records = [rec({ date: '2026-11-30', actualTime: '10:00' }), rec({ date: '2026-12-10', actualTime: '10:00' })];
  assert.strictEqual(overtimeDeductionHours(records), 2);
});

// ── Raw D365 rows are accepted too ─────────────────────────────────────────

test('raw hr_* rows work as well as shape()d ones', () => {
  const raw = [{
    hr_date: '2026-12-10',
    hr_requesttype: 'late_login',
    hr_expectedtime: '09:00',
    hr_actualtime: '10:00',
    hr_status: PP.STATUS.AUTO_APPROVED,
  }];
  assert.strictEqual(overtimeDeductionHours(raw), 1);
});

test('a raw row with no hr_requesttype is treated as late_login', () => {
  const raw = [{
    hr_date: '2026-12-10', hr_expectedtime: '09:00', hr_actualtime: '09:45',
    hr_status: PP.STATUS.AUTO_APPROVED,
  }];
  assert.strictEqual(overtimeDeductionHours(raw), 0.75);
});

// ── Robustness ─────────────────────────────────────────────────────────────

test('unparseable or zero-gap times deduct nothing, never NaN', () => {
  assert.strictEqual(overtimeDeductionHours([rec({ actualTime: '' })]), 0);
  assert.strictEqual(overtimeDeductionHours([rec({ expectedTime: 'abc', actualTime: 'def' })]), 0);
  assert.strictEqual(overtimeDeductionHours([rec({ actualTime: '09:00' })]), 0, 'same time = 0 gap');
});

test('empty / missing input is 0', () => {
  assert.strictEqual(overtimeDeductionHours([]), 0);
  assert.strictEqual(overtimeDeductionHours(), 0);
});

test('result is rounded to 2dp', () => {
  // 10 min = 0.1667 h → 0.17
  assert.strictEqual(overtimeDeductionHours([rec({ actualTime: '09:10' })]), 0.17);
});

// ── The netting arithmetic the routes perform ──────────────────────────────

const net = (gross, deduction) => Math.max(0, Math.round((gross - deduction) * 100) / 100);

test('netting: payable OT = gross − granted permission time', () => {
  const deduction = overtimeDeductionHours([
    rec({ date: '2026-12-01', actualTime: '09:45' }),                                              // 45 min
    rec({ date: '2026-12-02', requestType: 'early_logout', expectedTime: '18:00', actualTime: '17:30' }), // 30 min
  ]);
  assert.strictEqual(deduction, 1.25);
  assert.strictEqual(net(6.5, deduction), 5.25);
});

test('netting: never negative when permissions exceed overtime', () => {
  const deduction = overtimeDeductionHours([rec({ actualTime: '11:00' })]); // 2h
  assert.strictEqual(deduction, 2);
  assert.strictEqual(net(0.5, deduction), 0);
});

test('netting: no approved permissions → payable equals gross', () => {
  const deduction = overtimeDeductionHours([rec({ status: PP.STATUS.MANAGER_PENDING })]);
  assert.strictEqual(deduction, 0);
  assert.strictEqual(net(4, deduction), 4);
});
