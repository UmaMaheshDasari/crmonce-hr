/**
 * Payroll Engine — pure calculation (Gross − PF − PT − TDS − LOP − Advance − Other).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { computePayrollEngine } = require('../src/services/payroll-engine.calc');

const SETTINGS = {
  pf: { employeePercent: 12, wageCeiling: 15000, applicable: true },
  professionalTax: { amount: 200, applicable: true },
  incomeTax: { percent: 0, applicable: false },
  lopBasis: 'salary_working_days', workingHoursPerDay: 8, overtimeMultiplier: 2,
};
const EARN = { basic: 40000, hra: 16000, special: 4000, medical: 1250, conveyance: 1600, otherAllowance: 2150 };

test('gross = sum of all earning components', () => {
  const r = computePayrollEngine({ earnings: EARN, settings: SETTINGS, attendance: { salaryWorkingDays: 26, lopDays: 0, calendarDays: 30 } });
  assert.strictEqual(r.gross, 65000);
});

test('PF = 12% of basic capped at the wage ceiling (15000 → 1800)', () => {
  const r = computePayrollEngine({ earnings: EARN, settings: SETTINGS, attendance: { salaryWorkingDays: 26, lopDays: 0 } });
  assert.strictEqual(r.pf, 1800);              // min(40000,15000)*12% = 1800
  assert.strictEqual(r.professionalTax, 200);
  assert.strictEqual(r.incomeTax, 0);          // IT not applicable
});

test('Net = Gross − PF − PT − TDS − LOP − Advance − Other (exact formula)', () => {
  const r = computePayrollEngine({
    earnings: EARN, settings: SETTINGS,
    overrides: { otherDeductions: 500, incomeTax: 1500 },
    attendance: { salaryWorkingDays: 26, lopDays: 0, calendarDays: 30 },
    advance: 5000,
  });
  // gross 65000; pf 1800; pt 200; tds 1500 (override); lop 0; advance 5000; other 500
  assert.strictEqual(r.totalDeductions, 1800 + 200 + 1500 + 0 + 5000 + 500);
  assert.strictEqual(r.netSalary, 65000 - (1800 + 200 + 1500 + 5000 + 500));
});

test('LOP: per-day = gross / salary working days; amount = per-day × LOP days', () => {
  const r = computePayrollEngine({
    earnings: { basic: 26000, hra: 0, special: 0, medical: 0, conveyance: 0, otherAllowance: 0 },
    settings: { ...SETTINGS, pf: { applicable: false }, professionalTax: { applicable: false } },
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  assert.strictEqual(r.perDay, 1000);   // 26000 / 26
  assert.strictEqual(r.lop, 2000);      // 1000 × 2
  assert.strictEqual(r.netSalary, 24000);
});

test('LOP basis fixed_30 uses gross/30', () => {
  const r = computePayrollEngine({
    earnings: { basic: 30000 }, settings: { ...SETTINGS, pf: { applicable: false }, professionalTax: { applicable: false }, lopBasis: 'fixed_30' },
    attendance: { salaryWorkingDays: 26, lopDays: 3, calendarDays: 31 },
  });
  assert.strictEqual(r.perDay, 1000);   // 30000/30
  assert.strictEqual(r.lop, 3000);
});

test('per-employee PF override wins; Professional Tax is ALWAYS slab-based', () => {
  const r = computePayrollEngine({
    earnings: EARN, settings: SETTINGS,
    overrides: { pfApplicable: true, pfAmount: 2500, professionalTax: 150 },   // PT override is ignored
    attendance: { salaryWorkingDays: 26, lopDays: 0 },
  });
  assert.strictEqual(r.pf, 2500);              // PF override honoured
  assert.strictEqual(r.professionalTax, 200);  // slab on gross 65000 — NOT the 150 override
});

test('engine uses the PT resolved from the Master when provided (overrides the built-in slab)', () => {
  // Gross 65000 → built-in slab would be 200, but the Master resolved 250 (e.g. a new FY rate).
  const r = computePayrollEngine({ earnings: EARN, settings: SETTINGS, professionalTax: 250, attendance: { salaryWorkingDays: 26, lopDays: 0 } });
  assert.strictEqual(r.professionalTax, 250);
  // Settings toggle can still switch PT off entirely.
  const off = computePayrollEngine({ earnings: EARN, settings: { ...SETTINGS, professionalTax: { applicable: false } }, professionalTax: 250, attendance: { salaryWorkingDays: 26, lopDays: 0 } });
  assert.strictEqual(off.professionalTax, 0);
});

test('Professional Tax follows the slab across brackets', () => {
  const at = (basic) => computePayrollEngine({ earnings: { basic }, settings: SETTINGS, attendance: { salaryWorkingDays: 26, lopDays: 0 } }).professionalTax;
  assert.strictEqual(at(15000), 0);      // <= 15000
  assert.strictEqual(at(15001), 150);    // 15001..20000
  assert.strictEqual(at(20000), 150);
  assert.strictEqual(at(20001), 200);    // > 20000
});

test('PF not applicable (structure) → 0', () => {
  const r = computePayrollEngine({ earnings: EARN, settings: SETTINGS, overrides: { pfApplicable: false, pfAmount: 5000 }, attendance: { salaryWorkingDays: 26, lopDays: 0 } });
  assert.strictEqual(r.pf, 0);
});

test('PF disabled at SETTINGS level → 0 even with a fixed structure PF amount', () => {
  const r = computePayrollEngine({
    earnings: EARN, settings: { ...SETTINGS, pf: { applicable: false } },
    overrides: { pfApplicable: true, pfAmount: 2500 }, attendance: { salaryWorkingDays: 26, lopDays: 0 },
  });
  assert.strictEqual(r.pf, 0);            // never deduct PF when disabled globally
  assert.strictEqual(r.pfApplicable, false);
});

test('income tax as a percentage of gross when applicable', () => {
  const r = computePayrollEngine({
    earnings: EARN, settings: { ...SETTINGS, incomeTax: { percent: 10, applicable: true } },
    attendance: { salaryWorkingDays: 26, lopDays: 0 },
  });
  assert.strictEqual(r.incomeTax, 6500);   // 10% of 65000
});

test('overtime pay = hours × (perDay/8) × multiplier, added to gross', () => {
  const r = computePayrollEngine({
    earnings: { basic: 20800 }, settings: { ...SETTINGS, pf: { applicable: false }, professionalTax: { applicable: false } },
    attendance: { salaryWorkingDays: 26, lopDays: 0, overtimeHours: 8 },
  });
  // perDay = 20800/26 = 800; hourly = 100; OT = 8 × 100 × 2 = 1600
  assert.strictEqual(r.overtimePay, 1600);
  assert.strictEqual(r.gross, 22400);
});

// ── Bonus protection: attendance deductions (LOP) must NOT shave the Bonus ──────────────
const NO_STAT = { ...SETTINGS, pf: { applicable: false }, professionalTax: { applicable: false } };

test('Bonus stays whole: a one-time Bonus is in Gross but EXCLUDED from the LOP base', () => {
  // Basic 26000 + one-time Bonus 5000. 2 LOP days. The Bonus must not be prorated by LOP.
  const r = computePayrollEngine({
    earnings: { basic: 26000 }, settings: NO_STAT,
    extraAllowances: 5000, extraAllowancesDeductible: 0,       // one-time bonus → not deductible
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  assert.strictEqual(r.gross, 31000);          // Bonus fully in Gross (26000 + 5000)
  assert.strictEqual(r.extraAllowances, 5000); // Bonus line item unchanged — stays ₹5,000
  assert.strictEqual(r.perDay, 1000);          // LOP base = 26000/26 (Bonus excluded), NOT 31000/26
  assert.strictEqual(r.lop, 2000);             // 1000 × 2 — no part of the 5000 Bonus is lost
  assert.strictEqual(r.netSalary, 29000);      // 31000 − 2000
});

test('Bonus protection: deductions are STILL applied — only the Bonus is spared', () => {
  const r = computePayrollEngine({
    earnings: { basic: 26000 }, settings: NO_STAT,
    extraAllowances: 5000, extraAllowancesDeductible: 0,
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  assert.ok(r.lop > 0, 'LOP must still be deducted');
  // Net = Gross − total deductions, and Gross retains the full Bonus.
  assert.strictEqual(r.netSalary, r.gross - r.totalDeductions);
  assert.strictEqual(r.gross - r.extraAllowances, 26000);     // fixed earnings recoverable, Bonus intact
});

test('Bonus protection: an hourly-shortage (Half-Day) deduction is applied as a separate line, never from the Bonus', () => {
  // Half-Day / attended-shortfall deductions reach the engine as a pre-computed
  // hourShortageDeduction (derived upstream from structure.gross, which already excludes
  // the one-time Bonus). The engine subtracts it as its own line — Gross keeps the full Bonus.
  const r = computePayrollEngine({
    earnings: { basic: 26000 }, settings: NO_STAT,
    extraAllowances: 5000, extraAllowancesDeductible: 0,     // one-time bonus
    attendance: { salaryWorkingDays: 26, lopDays: 0, calendarDays: 30 },
    hourShortageDeduction: 1200,                             // e.g. a half-day/attended-shortfall deduction
  });
  assert.strictEqual(r.gross, 31000);                        // full Bonus still in Gross
  assert.strictEqual(r.extraAllowances, 5000);               // Bonus line unchanged
  assert.strictEqual(r.lop, 0);                              // no LOP this month
  assert.strictEqual(r.hourShortageDeduction, 1200);         // shortage applied as its own line
  assert.strictEqual(r.totalDeductions, 1200);               // only the shortage
  assert.strictEqual(r.netSalary, 29800);                    // 31000 − 1200 (Bonus never shaved)
});

test('legacy unchanged (regression): without extraAllowancesDeductible, allowance stays in the LOP base', () => {
  // A RECURRING allowance (no one-time flag) keeps the existing behaviour: it is part of the
  // LOP base. Omitting extraAllowancesDeductible defaults it to the full extra amount.
  const r = computePayrollEngine({
    earnings: { basic: 26000 }, settings: NO_STAT,
    extraAllowances: 5000,                                    // deductible defaults to 5000
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  assert.strictEqual(r.gross, 31000);
  assert.strictEqual(r.perDay, Math.round(31000 / 26));       // 1192 — allowance INCLUDED (legacy)
  assert.strictEqual(r.lop, Math.round((31000 / 26) * 2));    // engine rounds perDay×days, not perDay then ×days
});

// ── LOP eligibility: a real Basic Salary is required; zero/missing/null → LOP is 0 ──────
test('LOP eligibility: Basic 26000 + one-time Bonus 5000 + 2 LOP days → LOP 2000 (Basic present)', () => {
  const r = computePayrollEngine({
    earnings: { basic: 26000 }, settings: NO_STAT,
    extraAllowances: 5000, extraAllowancesDeductible: 0,
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  assert.strictEqual(r.lop, 2000);
  assert.strictEqual(r.extraAllowances, 5000);   // Bonus unchanged
  assert.strictEqual(r.gross, 31000);
});

for (const [label, basic] of [['zero', 0], ['missing/undefined', undefined], ['null', null], ['empty string', ''], ['non-numeric', 'abc']]) {
  test(`LOP eligibility: Basic ${label} + Bonus 5000 → LOP 0 (no Bonus/allowance fallback)`, () => {
    const r = computePayrollEngine({
      earnings: { basic, hra: 4000 }, settings: NO_STAT,   // note: other earnings present, still no LOP
      extraAllowances: 5000, extraAllowancesDeductible: 5000,  // even if the bonus were "deductible"
      attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
    });
    assert.strictEqual(r.lop, 0, 'LOP must be 0 when Basic is unavailable');
    assert.strictEqual(r.perDay, 0, 'per-day LOP rate is 0 when Basic is unavailable');
    assert.strictEqual(r.extraAllowances, 5000, 'Bonus remains unchanged');
    // Bonus (and other earnings) are still paid in Gross; only LOP is suppressed.
    assert.strictEqual(r.gross, 9000);   // 0 basic + 4000 hra + 5000 bonus
  });
}

test('LOP eligibility: positive Basic WITH recurring allowances → existing LOP calculation preserved', () => {
  // Recurring (deductible) allowance stays in the LOP base when Basic > 0.
  const r = computePayrollEngine({
    earnings: { basic: 20000, hra: 6000 }, settings: NO_STAT,
    extraAllowances: 5000, extraAllowancesDeductible: 5000,   // recurring allowance (in LOP base)
    attendance: { salaryWorkingDays: 26, lopDays: 2, calendarDays: 30 },
  });
  const base = 20000 + 6000 + 5000;                 // 31000
  assert.strictEqual(r.lop, Math.round((base / 26) * 2));
  assert.strictEqual(r.gross, 31000);
});

test('everything together: LOP + advance + overrides is internally consistent', () => {
  const r = computePayrollEngine({
    earnings: EARN, settings: SETTINGS,
    overrides: { otherDeductions: 1000 },
    attendance: { salaryWorkingDays: 25, lopDays: 1, calendarDays: 30 },
    advance: 3000,
  });
  assert.strictEqual(r.gross, 65000);
  const perDay = Math.round(65000 / 25);           // 2600
  assert.strictEqual(r.lop, perDay);               // 1 LOP day
  assert.strictEqual(r.totalDeductions, r.pf + r.professionalTax + r.incomeTax + r.lop + r.advance + r.otherDeductions);
  assert.strictEqual(r.netSalary, r.gross - r.totalDeductions);
});
