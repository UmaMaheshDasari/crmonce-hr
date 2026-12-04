/**
 * Named allowances — one-time Month/Year scoping (e.g. a Diwali bonus for a single month).
 *
 *  - A recurring allowance (no month/year) applies every month and is part of the standing
 *    Gross; a one-time allowance (month+year set) applies ONLY to that payroll month and is
 *    NOT in the standing Gross / LOP rate base.
 *  - Validation: both-or-neither month+year, month 1–12, sane year; a recurring + a one-time
 *    of the same name may coexist; same-period duplicates are rejected.
 *  - Generation snapshots only the allowances applicable to the payroll month, so a one-time
 *    bonus never recurs.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const salary = require('../src/services/salary-structure.service');
const { toValue } = require('../src/services/picklist');

const GUID = '11111111-1111-1111-1111-111111111111';

// ── appliesToPeriod / sumCustom / computeGross (pure) ──
test('appliesToPeriod: recurring every month; one-time only its exact month+year', () => {
  const recurring = { name: 'Food', amount: 1000 };
  const oneTime = { name: 'Bonus', amount: 5000, month: 12, year: 2026 };
  assert.equal(salary.appliesToPeriod(recurring, 11, 2026), true);
  assert.equal(salary.appliesToPeriod(recurring, 1, 2027), true);
  assert.equal(salary.appliesToPeriod(oneTime, 12, 2026), true);
  assert.equal(salary.appliesToPeriod(oneTime, 11, 2026), false);
  assert.equal(salary.appliesToPeriod(oneTime, 12, 2027), false);
});

test('sumCustom & computeGross EXCLUDE one-time allowances (standing Gross = recurring only)', () => {
  const list = [{ name: 'Food', amount: 1000 }, { name: 'Bonus', amount: 5000, month: 12, year: 2026 }];
  assert.equal(salary.sumCustom(list), 1000, 'only the recurring Food counts');
  assert.equal(salary.computeGross({ basic: 30000, customAllowances: list }), 31000, '30000 + 1000 (bonus excluded)');
});

// ── Validation ──
test('validate: a valid one-time allowance is stored with month+year', () => {
  const r = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [{ name: 'Diwali Bonus', amount: 5000, month: 12, year: 2026 }] }, { requireEmployee: true });
  assert.ok(r.ok, r.errors.join('; '));
  assert.deepStrictEqual(r.value.customAllowances, [{ name: 'Diwali Bonus', amount: 5000, month: 12, year: 2026 }]);
  assert.equal(r.value.gross, 30000, 'one-time bonus NOT in standing gross');
});

test('validate: month-only or year-only (incomplete period) is rejected', () => {
  for (const bad of [{ name: 'B', amount: 100, month: 12 }, { name: 'B', amount: 100, year: 2026 }]) {
    const r = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [bad] }, { requireEmployee: true });
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => /BOTH month and year/i.test(e)), r.errors.join('; '));
  }
});

test('validate: out-of-range month / bad year rejected', () => {
  const m = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [{ name: 'B', amount: 100, month: 13, year: 2026 }] }, { requireEmployee: true });
  assert.strictEqual(m.ok, false);
  const y = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [{ name: 'B', amount: 100, month: 12, year: 1800 }] }, { requireEmployee: true });
  assert.strictEqual(y.ok, false);
});

test('validate: a recurring AND a one-time of the same name may coexist; same-period dup rejected', () => {
  const ok = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [{ name: 'Bonus', amount: 1000 }, { name: 'Bonus', amount: 5000, month: 12, year: 2026 }] }, { requireEmployee: true });
  assert.ok(ok.ok, ok.errors.join('; '));
  assert.equal(ok.value.customAllowances.length, 2);
  const dup = salary.validate({ employeeId: GUID, effectiveFrom: '2026-12-01', basic: 30000, customAllowances: [{ name: 'Bonus', amount: 5000, month: 12, year: 2026 }, { name: 'bonus', amount: 7000, month: 12, year: 2026 }] }, { requireEmployee: true });
  assert.strictEqual(dup.ok, false);
  assert.ok(dup.errors.some((e) => /duplicate/i.test(e)));
});

test('shape: round-trips month/year from stored JSON; recurring entries have none', () => {
  const s = salary.shape({ hr_salarystructureid: 's1', hr_basic: 30000, hr_allowancesjson: '[{"name":"Food","amount":1000},{"name":"Bonus","amount":5000,"month":12,"year":2026}]' });
  assert.deepStrictEqual(s.customAllowances, [{ name: 'Food', amount: 1000 }, { name: 'Bonus', amount: 5000, month: 12, year: 2026 }]);
  assert.equal(s.gross, 31000, 'standing gross excludes the one-time bonus');
});

// ── Generation: one-time bonus lands only in its month (runGeneration, I/O stubbed) ──
const d365 = require('../src/services/d365.service');
const payrollSettings = require('../src/services/payroll-settings.service');
const ptMaster = require('../src/services/pt-master.service');
const advanceService = require('../src/services/advance.service');
const leaveEngine = require('../src/services/leave-engine.service');
const activity = require('../src/services/activity.service');
const company = require('../src/services/company.service');
const { runGeneration } = require('../src/modules/payroll/payroll.routes');

const EMP = GUID;
const STRUCTURE = {
  id: 'ss1', effectiveFrom: '2026-01-01', status: 'active',
  basic: 30000, hra: 0, special: 0, medical: 0, conveyance: 0, otherAllowance: 0,
  customAllowances: [{ name: 'Food', amount: 1000 }, { name: 'Diwali Bonus', amount: 5000, month: 12, year: 2026 }],
  pfApplicable: false, pfAmount: 0, professionalTax: 0, incomeTax: 0, otherDeductions: 0,
};
let created, updates, existingPayroll, currentStructure, saved;
beforeEach(() => {
  created = []; updates = []; existingPayroll = null; currentStructure = STRUCTURE;
  saved = { gl: d365.getListOptional, g: d365.getList, c: d365.create, u: d365.update, ps: payrollSettings.getResolved, slabs: ptMaster.loadActiveSlabs, pt: ptMaster.getProfessionalTax, st: salary.getActiveStructure, adv: advanceService.applyMonthlyRecovery, split: leaveEngine.splitMonthLeave, bal: leaveEngine.getBalance, pend: leaveEngine.pendingMonthDays, rec: activity.record, co: company.getCompany };
  d365.getListOptional = async (entity) => {
    if (entity === d365.constructor.entities.employee) return { data: [{ hr_hremployeeid: EMP, hr_hremployee1: 'Asha', hr_ptstate: 'AP' }], count: 1 };
    if (entity === d365.constructor.entities.payroll) return existingPayroll ? { data: [existingPayroll], count: 1 } : { data: [], count: 0 };
    return { data: [], count: 0 };
  };
  d365.getList = async () => ({ data: [] });
  d365.create = async (entity, data) => { created.push(data); return { hr_hrpayrollid: `n${created.length}` }; };
  d365.update = async (entity, id, data) => { updates.push({ id, data }); return {}; };
  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: { effectiveDate: '2100-01-01' } });
  ptMaster.loadActiveSlabs = async () => [{ id: 'pt' }];
  ptMaster.getProfessionalTax = async () => 0;
  salary.getActiveStructure = async () => currentStructure;
  advanceService.applyMonthlyRecovery = async () => 0;
  leaveEngine.splitMonthLeave = async () => ({ paidLeaveDays: 0, lopLeaveDays: 0 });
  leaveEngine.getBalance = async () => ({ casual: { remaining: 0 }, sick: { remaining: 0 }, earned: { used: 0 }, compOff: { balance: 0 } });
  leaveEngine.pendingMonthDays = async () => 0;
  activity.record = () => {};
  company.getCompany = async () => ({ hr_name: 'C' });
});
afterEach(() => { Object.assign(d365, { getListOptional: saved.gl, getList: saved.g, create: saved.c, update: saved.u }); payrollSettings.getResolved = saved.ps; ptMaster.loadActiveSlabs = saved.slabs; ptMaster.getProfessionalTax = saved.pt; salary.getActiveStructure = saved.st; advanceService.applyMonthlyRecovery = saved.adv; Object.assign(leaveEngine, { splitMonthLeave: saved.split, getBalance: saved.bal, pendingMonthDays: saved.pend }); activity.record = saved.rec; company.getCompany = saved.co; });

test('generation Nov 2026: recurring Food only — one-time Dec bonus is NOT included', async () => {
  await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.equal(created.length, 1);
  const snap = JSON.parse(created[0].hr_allowancesjson);
  assert.deepStrictEqual(snap, [{ name: 'Food', amount: 1000 }], 'only the recurring allowance');
  assert.equal(created[0].hr_gross, 31000, 'basic + Food (no bonus)');
});

test('generation Dec 2026: recurring Food + one-time Diwali Bonus; it lands only this month', async () => {
  await runGeneration({ month: 12, year: 2026, employeeIds: [EMP] });
  assert.equal(created.length, 1);
  const snap = JSON.parse(created[0].hr_allowancesjson);
  assert.ok(snap.some((a) => a.name === 'Diwali Bonus' && a.amount === 5000), 'bonus present in December');
  assert.ok(snap.some((a) => a.name === 'Food' && a.amount === 1000));
  assert.equal(created[0].hr_gross, 36000, 'basic + Food + bonus');
});

test('YEAR BOUNDARY: Dec 2026 includes the bonus; Jan 2027 excludes it (recurring Food stays)', async () => {
  await runGeneration({ month: 12, year: 2026, employeeIds: [EMP] });        // December 2026
  const dec = JSON.parse(created[0].hr_allowancesjson);
  assert.ok(dec.some((a) => a.name === 'Diwali Bonus' && a.amount === 5000), 'Dec 2026 has the bonus');
  assert.equal(created[0].hr_gross, 36000);

  created = [];
  await runGeneration({ month: 1, year: 2027, employeeIds: [EMP] });          // January 2027 (next year)
  const jan = JSON.parse(created[0].hr_allowancesjson);
  assert.deepStrictEqual(jan, [{ name: 'Food', amount: 1000 }], 'Jan 2027 = recurring Food only; Dec-2026 bonus excluded');
  assert.equal(created[0].hr_gross, 31000, 'basic + Food (no bonus)');
});

test('IMMUTABILITY: an APPROVED (and a LOCKED) Dec row is not rewritten when the bonus later changes — no duplicate', async () => {
  // A Dec 2026 payroll already generated & APPROVED, carrying the original ₹5000 snapshot.
  existingPayroll = { hr_hrpayrollid: 'p1', hr_status: toValue('hr_payroll_status', 'processed'), hr_locked: 'false', hr_allowancesjson: JSON.stringify([{ name: 'Diwali Bonus', amount: 5000 }]) };
  // Someone edits the structure's one-time bonus to ₹9999.
  currentStructure = { ...STRUCTURE, customAllowances: [{ name: 'Food', amount: 1000 }, { name: 'Diwali Bonus', amount: 9999, month: 12, year: 2026 }] };
  const r1 = await runGeneration({ month: 12, year: 2026, employeeIds: [EMP] });
  assert.equal(r1.skipped, 1, 'approved row is skipped (not regenerated)');
  assert.equal(created.length, 0, 'no new/duplicate row created');
  assert.equal(updates.length, 0, 'the approved row was NOT rewritten — its ₹5000 snapshot is immutable');

  // Same guarantee for a LOCKED row.
  created = []; updates = [];
  existingPayroll = { hr_hrpayrollid: 'p1', hr_status: toValue('hr_payroll_status', 'draft'), hr_locked: 'true', hr_allowancesjson: JSON.stringify([{ name: 'Diwali Bonus', amount: 5000 }]) };
  const r2 = await runGeneration({ month: 12, year: 2026, employeeIds: [EMP] });
  assert.equal(r2.locked, 1, 'locked row is skipped');
  assert.equal(created.length, 0);
  assert.equal(updates.length, 0, 'locked row never rewritten');
});
