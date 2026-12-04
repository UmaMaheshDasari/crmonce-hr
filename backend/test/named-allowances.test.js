/**
 * Named (additional) employee allowances — e.g. Bonus, Food, Internet.
 *
 * Covers the feature end to end WITHOUT network:
 *   • Salary-structure Gross includes named allowances; validation (duplicate / reserved /
 *     invalid / blank) ; shape round-trips the JSON; backward-compat (no column → []).
 *   • Professional Tax is cut on BASIC SALARY ONLY — never Other/named allowances or HRA etc.
 *   • Payroll engine folds named allowances into Gross but not the PT base.
 *   • Payslip computeFigures emits a line per named allowance, includes them in Gross, uses the
 *     STORED snapshot (immutability), and is unchanged for a row without the new column.
 *   • Excel payroll-register and salary-register include named allowances in the Allowances column.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test } = require('node:test');
const assert = require('node:assert');

const salary = require('../src/services/salary-structure.service');
const { computePayrollEngine } = require('../src/services/payroll-engine.calc');
const { computeFigures } = require('../src/services/payslip.service');
const reports = require('../src/services/payroll-reports.service');
const d365 = require('../src/services/d365.service');
const companySvc = require('../src/services/company.service');

const GUID = '11111111-1111-1111-1111-111111111111';

// ── Salary structure: Gross + validation ─────────────────────────────────────
test('computeGross includes named allowances', () => {
  assert.strictEqual(salary.computeGross({ basic: 30000, hra: 0, customAllowances: [{ name: 'Bonus', amount: 5000 }, { name: 'Food', amount: 1000 }] }), 36000);
  assert.strictEqual(salary.computeGross({ basic: 30000 }), 30000);                 // none → unchanged
  assert.strictEqual(salary.computeGross({ basic: 30000, customAllowances: '[{"name":"Bonus","amount":5000}]' }), 35000); // accepts stored JSON
});

test('PT base = fixed salary incl regular allowances, but EXCLUDES named allowances', () => {
  // Bonus excluded: fixed sum 15000 → slab 0, even with a 10000 bonus (gross 25000).
  const a = salary.computeTotals({ basic: 15000, customAllowances: [{ name: 'Bonus', amount: 10000 }] });
  assert.strictEqual(a.gross, 25000, 'gross includes the bonus');
  assert.strictEqual(a.professionalTax, 0, 'bonus excluded: slab(15000)=0, NOT slab(25000)=200');
  // Regular allowances DO count toward PT: Basic 10000 + HRA 10000 → base 20000 → slab 150.
  const b = salary.computeTotals({ basic: 10000, hra: 10000 });
  assert.strictEqual(b.professionalTax, 150, 'HRA counts toward the PT base');
  // A huge bonus never changes PT.
  const c = salary.computeTotals({ basic: 30000, customAllowances: [{ name: 'Bonus', amount: 100000 }] });
  assert.strictEqual(c.professionalTax, 200);
});

test('validate: valid named allowances pass and compute Gross/PT', () => {
  const r = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: 'Bonus', amount: 5000 }] }, { requireEmployee: true });
  assert.ok(r.ok, r.errors.join('; '));
  assert.strictEqual(r.value.gross, 35000);
  assert.strictEqual(r.value.professionalTax, 200);        // slab(basic)
  assert.deepStrictEqual(r.value.customAllowances, [{ name: 'Bonus', amount: 5000 }]);
});

test('validate: duplicate names rejected (case-insensitive)', () => {
  const r = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: 'Bonus', amount: 1000 }, { name: 'bonus', amount: 2000 }] }, { requireEmployee: true });
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /duplicate/i.test(e)), r.errors.join('; '));
});

test('validate: reserved/standard name rejected, negative amount rejected, blank-named amount rejected', () => {
  const reserved = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: 'HRA', amount: 100 }] }, { requireEmployee: true });
  assert.strictEqual(reserved.ok, false);
  assert.ok(reserved.errors.some((e) => /standard component/i.test(e)));

  const neg = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: 'Bonus', amount: -5 }] }, { requireEmployee: true });
  assert.strictEqual(neg.ok, false);

  const noName = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: '', amount: 100 }] }, { requireEmployee: true });
  assert.strictEqual(noName.ok, false);
});

test('validate: fully-blank placeholder rows are dropped (not an error)', () => {
  const r = salary.validate({ employeeId: GUID, effectiveFrom: '2026-08-01', basic: 30000, customAllowances: [{ name: '', amount: 0 }, { name: '  ', amount: '' }] }, { requireEmployee: true });
  assert.ok(r.ok, r.errors.join('; '));
  assert.deepStrictEqual(r.value.customAllowances, []);
});

test('shape round-trips hr_allowancesjson; absent column → [] (backward-compatible)', () => {
  const withJson = salary.shape({ hr_salarystructureid: 's1', hr_basic: 30000, hr_allowancesjson: '[{"name":"Bonus","amount":5000}]' });
  assert.strictEqual(withJson.gross, 35000);
  assert.deepStrictEqual(withJson.customAllowances, [{ name: 'Bonus', amount: 5000 }]);
  const legacy = salary.shape({ hr_salarystructureid: 's0', hr_basic: 30000 });     // no new column
  assert.deepStrictEqual(legacy.customAllowances, []);
  assert.strictEqual(legacy.gross, 30000);
});

// ── Engine ────────────────────────────────────────────────────────────────────
test('engine: extraAllowances raise Gross but are excluded from the PT base', () => {
  const settings = { pf: { applicable: false }, professionalTax: { applicable: true }, incomeTax: { applicable: false }, lopBasis: 'salary_working_days', workingHoursPerDay: 8, overtimeMultiplier: 0, calculateOtPay: true };
  const attendance = { salaryWorkingDays: 26, lopDays: 0, calendarDays: 30, overtimeHours: 0 };
  const c = computePayrollEngine({ earnings: { basic: 30000, otherAllowance: 2000 }, extraAllowances: 5000, settings, attendance });
  assert.strictEqual(c.gross, 37000, 'gross = basic + other + named');
  assert.strictEqual(c.extraAllowances, 5000);
  assert.strictEqual(c.professionalTax, 200, 'PT slab on fixed base (32000)');

  // Bonus excluded (boundary): fixed 15000 → slab 0 even though gross is 25000.
  const c2 = computePayrollEngine({ earnings: { basic: 15000 }, extraAllowances: 10000, settings, attendance });
  assert.strictEqual(c2.gross, 25000);
  assert.strictEqual(c2.professionalTax, 0, 'named allowance excluded from PT base');

  // Regular allowance included in the PT base.
  const c3 = computePayrollEngine({ earnings: { basic: 10000, hra: 10000 }, settings, attendance });
  assert.strictEqual(c3.professionalTax, 150, 'HRA counts toward PT');
});

// ── Payslip figures ─────────────────────────────────────────────────────────
test('computeFigures: named allowance is its own line and counts toward Gross', () => {
  const f = computeFigures({ hr_basic: 30000, hr_professionaltax: 200, hr_allowancesjson: '[{"name":"Bonus","amount":5000},{"name":"Food","amount":1000}]' });
  assert.strictEqual(f.gross, 36000);
  const labels = f.earnings.map((e) => e[0]);
  assert.ok(labels.includes('Bonus') && labels.includes('Food'), 'named lines present');
  assert.strictEqual(f.earnings.find((e) => e[0] === 'Bonus')[1], 5000);
});

test('computeFigures: uses the STORED snapshot + stored PT (historical immutability)', () => {
  // Even though some current structure might differ, the payslip reflects ONLY the row snapshot.
  const f = computeFigures({ hr_basic: 30000, hr_professionaltax: 200, hr_allowancesjson: '[{"name":"Bonus","amount":5000}]', hr_netpay: 34800 });
  assert.strictEqual(f.gross, 35000);
  const pt = f.deductionRows.find((d) => d[0] === 'Professional Tax');
  assert.strictEqual(pt[1], 200, 'stored PT is shown verbatim');
});

test('computeFigures: row WITHOUT the new column is unchanged (backward-compatible)', () => {
  const f = computeFigures({ hr_basic: 30000, hr_hra: 5000, hr_professionaltax: 200 });
  assert.strictEqual(f.gross, 35000);
  assert.ok(!f.earnings.some((e) => e[0] === 'Bonus'));
});

test('computeFigures: legacy PT fallback uses the fixed salary, EXCLUDES named allowances', () => {
  // Named excluded: fixed 15000 → slab 0 → PT row hidden, despite a 10000 bonus.
  const f = computeFigures({ hr_basic: 15000, hr_allowancesjson: '[{"name":"Bonus","amount":10000}]' });   // no hr_professionaltax
  assert.strictEqual(f.deductionRows.find((d) => d[0] === 'Professional Tax'), undefined, 'bonus excluded → slab(15000)=0');
  // Regular Other-allowance INCLUDED in the PT base: base 20000 → slab 150 shown.
  const g = computeFigures({ hr_basic: 10000, hr_allowances: 10000 });
  assert.strictEqual(g.deductionRows.find((d) => d[0] === 'Professional Tax')[1], 150, 'Other Allowance counts toward PT');
});

// ── Excel registers (no network — d365.getList + company stubbed) ────────────
const E = d365.constructor.entities;
const fv = '_hr_hremployee_value@OData.Community.Display.V1.FormattedValue';
function stub(byEntity) {
  const orig = { getList: d365.getList, getCompany: companySvc.getCompany };
  companySvc.getCompany = async () => ({ hr_name: 'C' });
  d365.getList = async (entity) => byEntity[entity] || { data: [], count: 0 };
  return () => { d365.getList = orig.getList; companySvc.getCompany = orig.getCompany; };
}

test('payroll-register: Allowances column includes the named-allowance snapshot', async () => {
  const restore = stub({
    [E.payroll]: { data: [{ hr_hrpayrollid: 'p1', _hr_hremployee_value: 'gA', [fv]: 'Asha', hr_month: 8, hr_year: 2026, hr_basic: 30000, hr_allowances: 2000, hr_overtime: 0, hr_gross: 37000, hr_netpay: 36800, hr_allowancesjson: '[{"name":"Bonus","amount":5000}]' }], count: 1 },
    [E.employee]: { data: [{ hr_hremployeeid: 'gA', hr_employeeid: 'EMP1', hr_hremployee1: 'Asha' }], count: 1 },
  });
  try {
    const ws = (await reports.buildReport('payroll-register', { year: 2026, month: 8 })).getWorksheet('Aug 2026');
    const row = ws.getRow(2);   // cols: eid1 emp2 month3 year4 basic5 allow6 ot7 gross8 ded9 net10
    assert.strictEqual(row.getCell(6).value, 7000, 'Allowances = Other (2000) + Bonus (5000)');
    assert.strictEqual(row.getCell(8).value, 37000, 'Gross');
    assert.strictEqual(row.getCell(9).value, 200, 'Deductions = Gross − Net');
  } finally { restore(); }
});

test('salary-register: Allowances includes named allowances; Deductions = PT on BASIC only', async () => {
  const restore = stub({
    [E.employee]: { data: [{ hr_hremployeeid: 'gA', hr_employeeid: 'EMP1', hr_hremployee1: 'Asha', hr_department: 'Eng', hr_designation: 'Dev' }], count: 1 },
    [E.salaryStructure]: { data: [{ hr_salarystructureid: 's1', hr_employeeid: 'gA', hr_status: 'active', hr_effectivefrom: '2026-08-01', hr_basic: 10000, hr_hra: 0, hr_special: 0, hr_medical: 0, hr_conveyance: 0, hr_otherallowance: 2000, hr_allowancesjson: '[{"name":"Bonus","amount":5000}]', hr_pfapplicable: 'false' }], count: 1 },
  });
  try {
    const ws = (await reports.buildReport('salary-register', { year: 2026, month: 8 })).getWorksheet('Salary Register');
    const row = ws.getRow(2);   // cols: eid1 name2 dept3 desig4 basic5 allow6 ded7 gross8 net9
    assert.strictEqual(row.getCell(5).value, 10000, 'Basic');
    assert.strictEqual(row.getCell(6).value, 7000, 'Allowances = Other 2000 + Bonus 5000');
    assert.strictEqual(row.getCell(7).value, 0, 'Deductions = PT on basic 10000 = 0 (not gross)');
    assert.strictEqual(row.getCell(8).value, 17000, 'Gross = 10000 + 2000 + 5000');
    assert.strictEqual(row.getCell(9).value, 17000, 'Net = Gross (no deductions)');
  } finally { restore(); }
});
