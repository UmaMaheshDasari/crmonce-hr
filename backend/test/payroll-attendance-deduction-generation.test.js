/**
 * Production-readiness: runGeneration wiring + safeguards for the attendance-based deduction.
 * Verifies — (2) the JSON snapshot is saved during draft generation; (3) an existing DRAFT row
 * is regenerated in place with the new figures; (4) locked / approved (released) rows and
 * pre-cutoff (legacy) months are NOT recomputed with the new model. The pure math lives in the
 * calc test; here attendanceDeduction.buildAttendanceDeduction is stubbed to a known breakdown
 * so we test the ROUTE wiring (field mapping + snapshot), no network.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const { toValue } = require('../src/services/picklist');
const payrollSettings = require('../src/services/payroll-settings.service');
const ptMaster = require('../src/services/pt-master.service');
const salaryStructure = require('../src/services/salary-structure.service');
const advanceService = require('../src/services/advance.service');
const leaveEngine = require('../src/services/leave-engine.service');
const activity = require('../src/services/activity.service');
const attendanceDeduction = require('../src/services/attendance-deduction.service');
const { runGeneration } = require('../src/modules/payroll/payroll.routes');

const E = d365.constructor.entities;
const PAYROLL = E.payroll;
const EMP = '11111111-1111-1111-1111-111111111111';
const DRAFT = toValue('hr_payroll_status', 'draft');
const RELEASED = toValue('hr_payroll_status', 'paid');
const GROSS = 35000;
const STRUCTURE = { id: 'ss-1', effectiveFrom: '2026-01-01', basic: GROSS, hra: 0, special: 0, medical: 0, conveyance: 0, otherAllowance: 0, pfApplicable: false, pfAmount: 0, professionalTax: 0, incomeTax: 0, otherDeductions: 0 };
const NEW_RULES = { effectiveDate: '2026-01-01', enableHourlyShortageDeduction: true, deductionHoursPerDay: 9 };

// A realistic breakdown the stubbed service returns (worked example: 90 unadjusted min → ₹278).
const CALC = {
  requiredMinutes: 11340, actualWorkedMinutes: 10000,
  totalLateMinutes: 90, totalEarlyMinutes: 30, totalExtraMinutes: 30, totalGrantMinutes: 0,
  approvedFullDayLeaves: 1, approvedHalfDayLeaves: 1, totalApprovedLeaveMinutes: 810,
  eligibleShortageMinutes: 60, nonEligibleShortageMinutes: 60,
  unauthorizedAbsenceMinutes: 0, firmShortageMinutes: 0,
  adjustedMinutes: 30, unadjustedShortageMinutes: 90,
  perMinuteSalary: 35000 / 11340, perHourSalary: (35000 / 11340) * 60, deductionHoursPerDay: 9,
  attendanceDeduction: 278,
  perDay: [{ date: '2026-11-02', kind: 'attended', shortageMin: 60, offsettable: false }],
};

let saved, created, updates, payrollRows, buildCalls;

beforeEach(() => {
  created = []; updates = []; payrollRows = []; buildCalls = [];
  saved = {
    gl: d365.getListOptional, g: d365.getList, c: d365.create, u: d365.update,
    ps: payrollSettings.getResolved, slabs: ptMaster.loadActiveSlabs, pt: ptMaster.getProfessionalTax,
    st: salaryStructure.getActiveStructure, adv: advanceService.applyMonthlyRecovery,
    split: leaveEngine.splitMonthLeave, bal: leaveEngine.getBalance, pend: leaveEngine.pendingMonthDays,
    rec: activity.record, build: attendanceDeduction.buildAttendanceDeduction,
  };
  d365.getListOptional = async (entity, params) => {
    if (entity === E.employee) return { data: [{ hr_hremployeeid: EMP, hr_hremployee1: 'Test Emp', hr_ptstate: 'Karnataka' }], count: 1 };
    if (entity === PAYROLL) {
      const f = String(params.filter || '');
      let rows = payrollRows.slice();
      if (/hr_month eq \d+ and hr_year/.test(f)) return { data: rows, count: rows.length };
      return { data: rows, count: rows.length };
    }
    return { data: [] };
  };
  d365.getList = async () => ({ data: [] });
  d365.create = async (entity, data) => { created.push(data); return { hr_hrpayrollid: `new-${created.length}` }; };
  d365.update = async (entity, id, data) => { updates.push({ id, data }); const r = payrollRows.find((x) => x.hr_hrpayrollid === id); if (r) Object.assign(r, data); return {}; };
  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: NEW_RULES });
  ptMaster.loadActiveSlabs = async () => [{ id: 'pt-1' }];
  ptMaster.getProfessionalTax = async () => 200;
  salaryStructure.getActiveStructure = async () => STRUCTURE;
  advanceService.applyMonthlyRecovery = async () => 0;
  leaveEngine.splitMonthLeave = async () => ({ paidLeaveDays: 0, lopLeaveDays: 0 });
  leaveEngine.getBalance = async () => ({ casual: { remaining: 0 }, sick: { remaining: 0 }, earned: { used: 0 }, compOff: { balance: 0 } });
  leaveEngine.pendingMonthDays = async () => 0;
  activity.record = () => {};
  attendanceDeduction.buildAttendanceDeduction = async (args) => { buildCalls.push(args); return { ...CALC, year: args.year, month: args.month }; };
});
afterEach(() => {
  Object.assign(d365, { getListOptional: saved.gl, getList: saved.g, create: saved.c, update: saved.u });
  payrollSettings.getResolved = saved.ps; ptMaster.loadActiveSlabs = saved.slabs; ptMaster.getProfessionalTax = saved.pt;
  salaryStructure.getActiveStructure = saved.st; advanceService.applyMonthlyRecovery = saved.adv;
  Object.assign(leaveEngine, { splitMonthLeave: saved.split, getBalance: saved.bal, pendingMonthDays: saved.pend });
  activity.record = saved.rec; attendanceDeduction.buildAttendanceDeduction = saved.build;
});

// (2) snapshot saved + field mapping
test('(2) draft generation stores the attendance deduction + a correct JSON snapshot', async () => {
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.created, 1);
  const rec = created[0];
  assert.strictEqual(rec.hr_hourdeduction, 278, 'attendance deduction stored in hr_hourdeduction');
  assert.strictEqual(rec.hr_lop, 0, 'no day-based LOP (minute model)');
  assert.strictEqual(rec.hr_netpay, GROSS - 278 - 200, 'net = gross − deduction − PT');
  assert.strictEqual(rec.hr_status, DRAFT, 'generated as a DRAFT (preview before approval)');
  assert.ok(rec.hr_attendancecalc, 'snapshot present');
  const snap = JSON.parse(rec.hr_attendancecalc);
  assert.strictEqual(snap.deduction, 278);
  assert.strictEqual(snap.unadjustedMin, 90);
  assert.strictEqual(snap.lateMin, 90);
  assert.strictEqual(snap.earlyMin, 30);
  assert.strictEqual(snap.adjustedMin, 30);
  assert.strictEqual(snap.fullLeaves, 1);
  assert.strictEqual(snap.halfLeaves, 1);
  assert.strictEqual(snap.gross, GROSS);
  assert.strictEqual(snap.pt, 200);
  assert.ok(Array.isArray(snap.days));
});

// (3) regenerate an existing draft in place
test('(3) an existing DRAFT row is regenerated IN PLACE with the new figures (no duplicate)', async () => {
  payrollRows = [{ hr_hrpayrollid: 'row-draft', hr_month: 11, hr_year: 2026, hr_status: DRAFT, hr_locked: 'false', _hr_hremployee_value: EMP, hr_lop: 999, hr_hourdeduction: 0 }];
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.updated, 1);
  assert.strictEqual(r.created, 0);
  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0].data.hr_hourdeduction, 278, 'recomputed deduction written');
  assert.strictEqual(updates[0].data.hr_lop, 0, 'stale day-LOP cleared');
  assert.ok(updates[0].data.hr_attendancecalc, 'snapshot refreshed');
});

// (4) locked / approved rows are never recomputed
test('(4) a LOCKED month is skipped — attendance deduction never recomputed', async () => {
  payrollRows = [{ hr_hrpayrollid: 'row-lock', hr_month: 11, hr_year: 2026, hr_status: DRAFT, hr_locked: 'true', _hr_hremployee_value: EMP }];
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.locked, 1);
  assert.strictEqual(r.created + r.updated, 0);
  assert.strictEqual(buildCalls.length, 0, 'deduction service never called for a locked row');
});

test('(4) a RELEASED (finalised) month is skipped — never recomputed', async () => {
  payrollRows = [{ hr_hrpayrollid: 'row-paid', hr_month: 11, hr_year: 2026, hr_status: RELEASED, hr_locked: 'false', _hr_hremployee_value: EMP }];
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.skipped, 1);
  assert.strictEqual(buildCalls.length, 0, 'deduction service never called for a released row');
});

// (4) legacy pre-cutoff month does NOT use the new model
test('(4) a PRE-cutoff (legacy) month does NOT invoke the attendance-deduction model', async () => {
  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: { ...NEW_RULES, effectiveDate: '2100-01-01' } });
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.created, 1);
  assert.strictEqual(buildCalls.length, 0, 'legacy month keeps the old day-based path');
  assert.strictEqual(created[0].hr_hourdeduction, 0, 'no new attendance deduction on a legacy month');
});
