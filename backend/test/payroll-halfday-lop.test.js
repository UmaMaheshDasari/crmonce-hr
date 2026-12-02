/**
 * Payroll generation — day-based LOP for UNCOVERED absences under the new (hour-balance)
 * rules. Locks the company rule "no approved leave applied → LOP", ALWAYS cut and never
 * offset by extra hours worked on other days:
 *   • full ABSENT working day (no punch, no approved leave)      → 1.0 day LOP
 *   • uncovered HALF-DAY (hr_halfday, no approved leave)          → 0.5 day LOP
 * and proves a half-day is never deducted TWICE (its 0.5-day LOP AND its short hours):
 * the half-day is removed from the hour balance, so the hourly-shortage deduction covers
 * only full PRESENT days that fell short.
 *
 * Runs the REAL runGeneration + the REAL computeMonthlySummary (the exclusion math is the
 * thing under test); only buildMonthlyBalance (the per-day attendance roll-up) and the
 * salary-deduction rate are stubbed. No network.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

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
const monthlyBalance = require('../src/services/monthly-balance.service');
const { rangeCounts } = require('../src/services/attendance-summary.util');
const { runGeneration } = require('../src/modules/payroll/payroll.routes');

const E = d365.constructor.entities;
const PAYROLL = E.payroll;
const EMP = '11111111-1111-1111-1111-111111111111';
const MONTH = 11, YEAR = 2026;                       // new-rules month (>= effectiveDate below)
const GROSS = 40000;                                 // basic only → simplest per-day
const WD = rangeCounts(`${YEAR}-11-01`, `${YEAR}-11-30`).working;   // salary working days for the month
const perDay = GROSS / WD;
const lopFor = (days) => Math.round(perDay * days);

const STRUCTURE = { id: 'ss-1', effectiveFrom: '2026-01-01', basic: GROSS, hra: 0, special: 0, medical: 0, conveyance: 0, otherAllowance: 0, pfApplicable: false, pfAmount: 0, professionalTax: 0, incomeTax: 0, otherDeductions: 0 };

// New-rules settings: hour balance ON, hourly shortage ON, absent-creates-LOP ON.
const RULES = { effectiveDate: '2026-01-01', enableMonthlyHourBalance: true, enableHourlyShortageDeduction: true, absentCreatesLop: true };

let saved, created, balToReturn;

beforeEach(() => {
  created = [];
  saved = {
    gl: d365.getListOptional, g: d365.getList, c: d365.create, u: d365.update,
    ps: payrollSettings.getResolved, slabs: ptMaster.loadActiveSlabs, pt: ptMaster.getProfessionalTax,
    st: salaryStructure.getActiveStructure, adv: advanceService.applyMonthlyRecovery,
    split: leaveEngine.splitMonthLeave, bal: leaveEngine.getBalance, pend: leaveEngine.pendingMonthDays,
    rec: activity.record, bmb: monthlyBalance.buildMonthlyBalance, esd: monthlyBalance.estimateSalaryDeduction,
  };

  d365.getListOptional = async (entity) => {
    if (entity === E.employee) return { data: [{ hr_hremployeeid: EMP, hr_hremployee1: 'Test Emp', hr_ptstate: 'Karnataka' }], count: 1 };
    if (entity === PAYROLL) return { data: [], count: 0 };   // no existing row → create path
    return { data: [] };
  };
  d365.getList = async () => ({ data: [] });                 // computeMonthFacts attendance read → none
  d365.create = async (entity, data) => { created.push(data); return { hr_hrpayrollid: `new-${created.length}` }; };
  d365.update = async () => ({});

  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: RULES });
  ptMaster.loadActiveSlabs = async () => [{ id: 'pt-1' }];
  ptMaster.getProfessionalTax = async () => 0;
  salaryStructure.getActiveStructure = async () => STRUCTURE;
  advanceService.applyMonthlyRecovery = async () => 0;
  leaveEngine.splitMonthLeave = async () => ({ paidLeaveDays: 0, lopLeaveDays: 0 });
  leaveEngine.getBalance = async () => ({ casual: { remaining: 0 }, sick: { remaining: 0 }, earned: { used: 0 }, compOff: { balance: 0 } });
  leaveEngine.pendingMonthDays = async () => 0;
  activity.record = () => {};

  // REAL computeMonthlySummary is used (the exclusion math under test). Only the per-day
  // roll-up is stubbed, and the hourly rate is fixed at ₹100/h so a shortage is visible.
  monthlyBalance.buildMonthlyBalance = async () => balToReturn;
  monthlyBalance.estimateSalaryDeduction = async ({ shortageHours }) => ({ shortageHours, hourlyRate: 100, salaryDeduction: Math.round((Number(shortageHours) || 0) * 100) });
});

afterEach(() => {
  Object.assign(d365, { getListOptional: saved.gl, getList: saved.g, create: saved.c, update: saved.u });
  payrollSettings.getResolved = saved.ps;
  ptMaster.loadActiveSlabs = saved.slabs; ptMaster.getProfessionalTax = saved.pt;
  salaryStructure.getActiveStructure = saved.st;
  advanceService.applyMonthlyRecovery = saved.adv;
  Object.assign(leaveEngine, { splitMonthLeave: saved.split, getBalance: saved.bal, pendingMonthDays: saved.pend });
  activity.record = saved.rec;
  Object.assign(monthlyBalance, { buildMonthlyBalance: saved.bmb, estimateSalaryDeduction: saved.esd });
});

// A balance roll-up for the month. baseRequiredHours = workingDays × 9.
const makeBal = (o) => ({
  year: YEAR, month: MONTH, workingDays: 0, presentDays: 0, presentWorkedHours: 0, halfDays: 0, halfWorkedHours: 0,
  incompleteDays: 0, incompleteConfirmedHours: 0, incompleteSurplusHours: 0, incompleteFirmShortageHours: 0,
  absentDays: 0, approvedLeaveDays: 0, adjustedDays: 0, approvedLeaveHours: 0, approvedAdjustmentHours: 0,
  monthlyDifference: 0, shortageHours: 0, ...o, baseRequiredHours: (o.workingDays || 0) * 9,
});

test('uncovered HALF-DAY + full ABSENT → 0.5 + 1.0 day LOP, shown as hr_lop; half NOT double-deducted', async () => {
  // 22 working days: 20 present (9h each = 180h), 1 half-day (5h), 1 absent.
  // Full balance would short 4h (189 required − 185 worked) — but the half-day is day-LOP'd,
  // so once it is excluded the present days exactly meet their hours → NO hourly shortage.
  balToReturn = makeBal({ workingDays: 22, presentDays: 20, presentWorkedHours: 180, halfDays: 1, halfWorkedHours: 5, absentDays: 1, monthlyDifference: -4, shortageHours: 4 });
  const r = await runGeneration({ month: MONTH, year: YEAR, employeeIds: [EMP] });
  assert.strictEqual(r.created, 1);
  const row = created[0];
  // LOP = (1 absent + 0.5 half) = 1.5 days × per-day salary.
  assert.strictEqual(row.hr_lop, lopFor(1.5), 'hr_lop reflects 1.5 day-based LOP (half + full)');
  assert.ok(row.hr_lop > 0, 'the cut amount is present in deductions (payslip + Excel read hr_lop)');
  // The half-day is removed from the hour balance → no double deduction.
  assert.strictEqual(row.hr_hourdeduction, 0, 'half-day not also charged as an hourly shortage');
  assert.strictEqual(row.hr_absentdays, 2, 'stored Int32 absent/LOP days = round(1.5)');
});

test('half-day is cut EVEN WITH surplus hours on other days (always day-based, never netted away)', async () => {
  // 21 working days: 20 present at 10h each (+20h surplus), 1 half-day (5h), 0 absent.
  // Net monthly balance is +16h (surplus) → the OLD hour-netting would cut nothing. The new
  // rule still cuts the uncovered half-day as 0.5 day LOP.
  balToReturn = makeBal({ workingDays: 21, presentDays: 20, presentWorkedHours: 200, halfDays: 1, halfWorkedHours: 5, absentDays: 0, monthlyDifference: 16, shortageHours: 0 });
  const r = await runGeneration({ month: MONTH, year: YEAR, employeeIds: [EMP] });
  const row = created[0];
  assert.strictEqual(row.hr_lop, lopFor(0.5), 'uncovered half-day = 0.5 day LOP despite monthly surplus');
  assert.strictEqual(row.hr_hourdeduction, 0, 'surplus month → no hourly shortage, and no double count');
});

test('missing-punch (incomplete) days are NOT treated as half-day LOP (hr_halfday status only)', async () => {
  // 20 present + 1 incomplete (counted under halfDays for display) + 0 true half, 0 absent.
  // The incomplete day must NOT become a 0.5 LOP — it flows through its own firm-shortage path.
  balToReturn = makeBal({ workingDays: 21, presentDays: 20, presentWorkedHours: 180, halfDays: 1, halfWorkedHours: 0, incompleteDays: 1, incompleteConfirmedHours: 5, incompleteFirmShortageHours: 4, absentDays: 0, monthlyDifference: -4, shortageHours: 4 });
  const r = await runGeneration({ month: MONTH, year: YEAR, employeeIds: [EMP] });
  const row = created[0];
  assert.strictEqual(row.hr_lop, 0, 'no day-based LOP: the only non-present day is a missing-punch, not a half-day absence');
  assert.strictEqual(row.hr_hourdeduction, 400, 'incomplete firm shortage (4h × ₹100) still deducts hourly, unchanged');
});

test('absentCreatesLop = false → no day-based LOP (half-days fall back to the hour balance)', async () => {
  balToReturn = makeBal({ workingDays: 22, presentDays: 20, presentWorkedHours: 180, halfDays: 1, halfWorkedHours: 5, absentDays: 1, monthlyDifference: -4, shortageHours: 4 });
  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: { ...RULES, absentCreatesLop: false } });
  const r = await runGeneration({ month: MONTH, year: YEAR, employeeIds: [EMP] });
  const row = created[0];
  assert.strictEqual(row.hr_lop, 0, 'day-based LOP disabled by setting');
  assert.strictEqual(row.hr_hourdeduction, 400, 'half-day short hours flow through the hour balance (4h × ₹100)');
});
