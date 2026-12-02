/**
 * Production-readiness (#5): end-to-end REALISTIC month through the real
 * attendance-deduction service (gather → calc), with Dataverse / shift-history / settings
 * stubbed (no network). One Nov-2026 month for one employee exercises, in a single run:
 *   late login (no regularization), early logout (approved regularization + offsetting extra
 *   hours), an extra-hours day, an approved full-day leave, an approved half-day leave (worked
 *   the other half), an unauthorized full-day absence, and ~15 normal 9h days.
 * ₹35,000 / 21 working days / 9h → per-minute = 35000/11340.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const time = require('../src/services/time.util');
const policy = require('../src/services/company.policy');
const payrollSettings = require('../src/services/payroll-settings.service');
const shiftHistory = require('../src/services/shift-history.service');
const { buildAttendanceDeduction } = require('../src/services/attendance-deduction.service');

const E = d365.constructor.entities;
const EMP = '11111111-1111-1111-1111-111111111111';
const PM = 35000 / (21 * 9 * 60);
const rupees = (min) => Math.round(min * PM);
const pad = (n) => String(n).padStart(2, '0');
const mkRec = (date, inT, outT) => ({ hr_date: `${date}T00:00:00Z`, hr_allpunches: JSON.stringify([{ t: inT, d: 'in' }, { t: outT, d: 'out' }]) });

let saved, recByDate;

beforeEach(() => {
  saved = {
    gl: d365.getListOptional, g: d365.getList, ps: payrollSettings.getResolved,
    sh: shiftHistory.shiftResolverFor, ids: time.istDateStr, ihm: time.istHHMM,
    fde: policy.attendance.fullDayExpectedHours, nrf: policy.attendance.newRulesFrom,
  };
  // Nov 2026 weekdays (Sat+Sun are week-offs). Default: a normal 09:00–18:00 day.
  recByDate = new Map();
  for (let d = 2; d <= 30; d++) {
    const dow = new Date(Date.UTC(2026, 10, d)).getUTCDay();
    if (dow === 0 || dow === 6) continue;                  // weekend
    recByDate.set(`2026-11-${pad(d)}`, mkRec(`2026-11-${pad(d)}`, '09:00', '18:00'));
  }
  recByDate.set('2026-11-02', mkRec('2026-11-02', '09:35', '18:00'));   // late 30 (grace 5), no regularization
  recByDate.set('2026-11-03', mkRec('2026-11-03', '09:00', '16:30'));   // early 90, approved early_logout reg
  recByDate.set('2026-11-04', mkRec('2026-11-04', '09:00', '19:30'));   // +90 extra hours
  recByDate.set('2026-11-06', mkRec('2026-11-06', '13:30', '18:00'));   // half-day leave (morning) + worked afternoon
  recByDate.delete('2026-11-05');                                       // approved FULL-day leave (no punch)
  recByDate.delete('2026-11-09');                                       // unauthorized absence (no punch, no leave)

  time.istDateStr = () => '2026-12-02';                 // "today" is after the month → full month counts
  time.istHHMM = () => '10:00';
  policy.attendance.fullDayExpectedHours = () => 9;
  policy.attendance.newRulesFrom = () => '2026-08-01';
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ code: 'GEN', name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false }) });

  d365.getList = async (entity, params) => {
    if (entity === E.attendance) {
      if (String(params.select || '').includes('hr_allpunches')) return { data: [...recByDate.values()] };
      return { data: [{ hr_date: '2026-11-02T00:00:00Z' }] };   // firstAttendanceDate
    }
    return { data: [] };
  };
  d365.getListOptional = async (entity) => {
    if (entity === E.leave) return { data: [
      { hr_fromdate: '2026-11-05', hr_todate: '2026-11-05', hr_days: 1, hr_status: 'approved', hr_halfday: 'false' },
      { hr_fromdate: '2026-11-06', hr_todate: '2026-11-06', hr_days: 1, hr_status: 'approved', hr_halfday: 'true' },
    ] };
    if (entity === E.lateLogin) return { data: [{ hr_date: '2026-11-03', hr_status: 'approved', hr_requesttype: 'early_logout' }] };
    return { data: [] };   // attendance requests (grants): none
  };
});

afterEach(() => {
  Object.assign(d365, { getListOptional: saved.gl, getList: saved.g });
  payrollSettings.getResolved = saved.ps; shiftHistory.shiftResolverFor = saved.sh;
  time.istDateStr = saved.ids; time.istHHMM = saved.ihm;
  policy.attendance.fullDayExpectedHours = saved.fde; policy.attendance.newRulesFrom = saved.nrf;
});

test('realistic Nov-2026 month: late / early+reg+extra / full & half leave / unauthorized absence', async () => {
  const r = await buildAttendanceDeduction({ employeeId: EMP, year: 2026, month: 11, monthlyGross: 35000, salaryWorkingDays: 21, deductionHoursPerDay: 9 });

  assert.strictEqual(r.approvedFullDayLeaves, 1, 'Nov 5 full-day leave');
  assert.strictEqual(r.approvedHalfDayLeaves, 1, 'Nov 6 half-day leave');
  assert.strictEqual(r.nonEligibleShortageMinutes, 30, 'Nov 2 late 30, no regularization → deducted');
  assert.strictEqual(r.eligibleShortageMinutes, 90, 'Nov 3 early 90 with approved regularization → eligible');
  assert.strictEqual(r.totalExtraMinutes, 90, 'Nov 4 +90 extra hours');
  assert.strictEqual(r.adjustedMinutes, 90, 'the 90 extra offsets the eligible 90');
  assert.strictEqual(r.unauthorizedAbsenceMinutes, 540, 'Nov 9 unauthorized full-day absence');
  // Nov 6: half-day leave covers the morning; worked the afternoon → late measured vs full shift
  // is cancelled by the leave minutes → NOT deducted.
  assert.strictEqual(r.unadjustedShortageMinutes, 30 + 0 + 540, 'late(30) + remaining eligible(0) + absence(540)');
  assert.strictEqual(r.attendanceDeduction, rupees(570), `570 min × per-minute = ₹${rupees(570)}`);
});

test('the SAME absence is NOT offset even when extra hours exist (absence is firm)', async () => {
  // Add a big extra-hours day; the Nov-9 absence must still cost a full 540.
  recByDate.set('2026-11-10', mkRec('2026-11-10', '09:00', '23:00'));   // ~+6h extra
  const r = await buildAttendanceDeduction({ employeeId: EMP, year: 2026, month: 11, monthlyGross: 35000, salaryWorkingDays: 21, deductionHoursPerDay: 9 });
  assert.strictEqual(r.unauthorizedAbsenceMinutes, 540);
  assert.ok(r.unadjustedShortageMinutes >= 540 + 30, 'absence (540) + Nov-2 late (30) still deducted; extra only offset the eligible day');
});

test('disabling the deduction (enabled:false) reports the breakdown but charges ₹0', async () => {
  const r = await buildAttendanceDeduction({ employeeId: EMP, year: 2026, month: 11, monthlyGross: 35000, salaryWorkingDays: 21, deductionHoursPerDay: 9, enabled: false });
  assert.ok(r.unadjustedShortageMinutes > 0, 'shortage still computed for the report');
  assert.strictEqual(r.attendanceDeduction, 0, 'but nothing deducted');
});
