/**
 * Payroll Engine — the single, pure calculation that ties every module together:
 * Salary Structure (earnings) + Payroll Settings (PF/PT/TDS rates) + Attendance/
 * Leave (LOP) + Advance recovery + Other Deductions.
 *
 *   Gross = Basic + HRA + Special + Medical + Conveyance + Other Allowance (+ OT)
 *   Net   = Gross − PF − PT − TDS − LOP − Advance − Other Deductions
 *
 * Rate precedence (nothing hardcoded): a non-zero per-employee value on the salary
 * structure OVERRIDES the global setting; otherwise the setting's rate applies.
 * Pure & unit-tested — no I/O.
 */
const { calculateProfessionalTax } = require('./professional-tax');

const round = (v) => Math.round(Number(v) || 0);
const nn = (v) => Math.max(0, Number(v) || 0);

const EARNING_KEYS = ['basic', 'hra', 'special', 'medical', 'conveyance', 'otherAllowance'];
// Professional Tax base = the fixed salary components (Basic + HRA + Special + Medical
// + Conveyance + Other Allowance). Business rule: PT applies to the regular monthly
// salary but NOT to named/additional allowances (Bonus, …) or overtime.
const PT_BASE_KEYS = [...EARNING_KEYS];

/** Per-day salary base for LOP, per the configured LOP basis. */
function perDaySalary(gross, { lopBasis, salaryWorkingDays, calendarDays }) {
  const g = nn(gross);
  if (lopBasis === 'calendar_days') return calendarDays > 0 ? g / calendarDays : 0;
  if (lopBasis === 'fixed_30') return g / 30;
  return salaryWorkingDays > 0 ? g / salaryWorkingDays : 0;   // default: salary_working_days
}

/**
 * @param {object} p
 * @param {object} p.earnings          { basic, hra, special, medical, conveyance, otherAllowance }
 * @param {object} p.settings          resolved payroll settings (pf/professionalTax/incomeTax/lopBasis/...)
 * @param {object} [p.overrides]       per-employee salary-structure deductions (pfApplicable, pfAmount, professionalTax, incomeTax, otherDeductions)
 * @param {object} p.attendance        { salaryWorkingDays, lopDays, calendarDays, overtimeHours }
 * @param {number} [p.advance]         advance-salary recovery this month
 * @returns full itemised breakdown
 */
function computePayrollEngine({ earnings = {}, settings = {}, overrides = {}, attendance = {}, advance = 0, professionalTax: resolvedPT = null, hourShortageDeduction = 0, extraAllowances = 0, extraAllowancesDeductible } = {}) {
  // ── Earnings ──
  const e = {};
  for (const k of EARNING_KEYS) e[k] = round(earnings[k]);
  // Σ named/additional allowances (Bonus, Food, …) — part of Gross, but NOT the PT base.
  const extra = Math.max(0, round(extraAllowances));
  // Deductible portion of the named allowances = the base that attendance deductions (LOP)
  // may prorate. One-time / period-scoped allowances (e.g. a Diwali Bonus) are EXCLUDED here
  // so they are paid in full and never shaved by a Half-Day/LOP shortage. Defaults to `extra`
  // (full) when the caller does not distinguish, preserving legacy behaviour.
  const extraDeductible = Math.max(0, round(extraAllowancesDeductible === undefined ? extra : extraAllowancesDeductible));
  const fixedEarnings = EARNING_KEYS.reduce((s, k) => s + e[k], 0);
  const baseGross = fixedEarnings + extra;                 // full Gross basis (incl. Bonus) for pay + OT
  const lopBaseGross = fixedEarnings + extraDeductible;    // attendance-deduction basis (excl. one-time Bonus)
  // PT base excludes Other Allowance + named allowances + overtime (business rule).
  const ptBase = PT_BASE_KEYS.reduce((s, k) => s + e[k], 0);

  const salaryWorkingDays = nn(attendance.salaryWorkingDays);
  const calendarDays = nn(attendance.calendarDays);
  const lopDays = nn(attendance.lopDays);
  const overtimeHours = nn(attendance.overtimeHours);

  // Overtime pay = hours × hourly rate × OT multiplier (all from settings).
  // "Calculate OT Pay" = No (settings.calculateOtPay === false) → OT is NOT paid: OT pay is
  // forced to 0. OT HOURS are unaffected (tracked in attendance) and still cover an attendance
  // shortage via the monthly hour balance — only the monetary OT amount is suppressed here.
  // Undefined/true keeps the existing behaviour (OT paid), so existing callers are unchanged.
  const workingHours = nn(settings.workingHoursPerDay) || 8;
  const otMultiplier = Number(settings.overtimeMultiplier) || 0;
  const perDayForOt = salaryWorkingDays > 0 ? baseGross / salaryWorkingDays : 0;
  const overtimePay = settings.calculateOtPay === false
    ? 0
    : round(overtimeHours * (perDayForOt / workingHours) * otMultiplier);

  const gross = round(baseGross + overtimePay);

  // ── LOP ──
  // LOP requires a real Basic Salary. If Basic is zero / missing / null / empty / invalid
  // (e.basic is 0 after coercion, or negative), LOP is ZERO — we never fall back to prorating
  // the Bonus or recurring allowances as a stand-in for an unavailable Basic. When Basic > 0,
  // LOP prorates lopBaseGross (which EXCLUDES one-time Bonus), so LOP never reduces the Bonus.
  const lopEligible = e.basic > 0;
  const perDay = lopEligible ? perDaySalary(lopBaseGross, { lopBasis: settings.lopBasis, salaryWorkingDays, calendarDays }) : 0;
  const lop = round(perDay * lopDays);

  // ── Statutory deductions (override → setting) ──
  const pfSet = settings.pf || {};
  const ptSet = settings.professionalTax || {};
  const itSet = settings.incomeTax || {};

  // PF applies ONLY when it is Applicable = Yes at BOTH levels — the employee's
  // salary structure AND the global Payroll Setting. If disabled at either level
  // PF is 0 and is NEVER deducted (spec §PF), even if a fixed PF amount is set.
  const structurePfApplicable = overrides.pfApplicable === undefined ? true : !!overrides.pfApplicable;
  const settingsPfApplicable = pfSet.applicable !== false;
  const pfApplicable = structurePfApplicable && settingsPfApplicable;
  let pf = 0;
  if (pfApplicable) {
    if (round(overrides.pfAmount) > 0) {
      pf = round(overrides.pfAmount);                     // fixed PF from the salary structure
    } else {
      const ceiling = round(pfSet.wageCeiling);           // configured PF calculation: % of PF wage
      const pfWage = ceiling > 0 ? Math.min(e.basic, ceiling) : e.basic;
      pf = round(pfWage * (Number(pfSet.employeePercent) || 0) / 100);
    }
  }

  // Professional Tax: use the amount RESOLVED from the PT Master (state + gross +
  // month) when the caller provides it; otherwise the built-in slab. Never manual.
  // The settings toggle can switch PT off entirely (company policy).
  const ptApplicable = !(settings.professionalTax && settings.professionalTax.applicable === false);
  const professionalTax = !ptApplicable ? 0
    : (resolvedPT != null ? round(resolvedPT) : calculateProfessionalTax(ptBase));

  const incomeTax = round(overrides.incomeTax) > 0
    ? round(overrides.incomeTax)
    : (itSet.applicable ? round(gross * (Number(itSet.percent) || 0) / 100) : 0);

  const otherDeductions = round(overrides.otherDeductions);
  const advanceRecovery = round(advance);
  // Hourly Shortage Deduction — the EXACT-hours attendance deduction (negative monthly
  // hour balance × hourly rate), computed upstream (monthly-balance service) and passed
  // in. Separate from the day-based `lop`; both are attendance-derived deductions.
  const hourShortage = nn(hourShortageDeduction);

  const totalDeductions = pf + professionalTax + incomeTax + lop + hourShortage + advanceRecovery + otherDeductions;
  const netSalary = round(gross - totalDeductions);

  return {
    ...e, extraAllowances: extra, overtimePay,
    gross,
    perDay: round(perDay),
    pf, professionalTax, incomeTax, lop, hourShortageDeduction: hourShortage,
    advance: advanceRecovery, otherDeductions,
    totalDeductions, netSalary,
    lopDays, salaryWorkingDays,
    pfApplicable,
  };
}

module.exports = { computePayrollEngine, perDaySalary, EARNING_KEYS, PT_BASE_KEYS };
