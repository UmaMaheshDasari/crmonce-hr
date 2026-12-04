/**
 * Salary Structure — pure helpers for the effective-dated salary revision table
 * (hr_salarystructures). No I/O here: compute Gross (auto), totals & net, validate
 * input, and shape a raw Dataverse row into a clean API object.
 *
 * Effective-dating model: one row per revision. A salary change NEVER overwrites
 * the previous figures — a new row is created with its own `Effective From`, and
 * the latest-dated row for an employee is the `active` one (others `superseded`).
 * The routes layer keeps that status consistent (resequence).
 *
 * Amounts are whole rupees (Integer columns) — rounded on input.
 */
const { calculateProfessionalTax } = require('./professional-tax');

// The six earning components that sum to Gross (spec §2).
const EARNING_FIELDS = ['basic', 'hra', 'special', 'medical', 'conveyance', 'otherAllowance'];
// Deduction components (Gross − these = Net).
const DEDUCTION_FIELDS = ['pfAmount', 'professionalTax', 'incomeTax', 'otherDeductions'];

// Map API (camelCase) ⇆ Dataverse logical (hr_*) column names.
const TO_LOGICAL = {
  employeeId: 'hr_employeeid', employeeName: 'hr_employeename', effectiveFrom: 'hr_effectivefrom',
  basic: 'hr_basic', hra: 'hr_hra', special: 'hr_special', medical: 'hr_medical',
  conveyance: 'hr_conveyance', otherAllowance: 'hr_otherallowance', gross: 'hr_gross',
  pfApplicable: 'hr_pfapplicable', pfAmount: 'hr_pfamount', professionalTax: 'hr_professionaltax',
  incomeTax: 'hr_incometax', otherDeductions: 'hr_otherdeductions',
  status: 'hr_status', remarks: 'hr_remarks', createdBy: 'hr_createdby',
};

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (v) => Math.round(num(v));
const bool = (v) => v === true || /^(true|yes|1|on)$/i.test(String(v ?? ''));
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// ── Additional (named) allowances — Bonus, Food, Internet, … ──────────────────
// Stored as JSON [{ name, amount }] (whole ₹) in the OPTIONAL `hr_allowancesjson`
// column, separate from the six fixed earning columns. They sum into Gross like any
// earning. The column is read OPTIONALLY so a not-yet-provisioned column never breaks
// a structure read (backward-compatible: absent → []).
const MAX_CUSTOM_ALLOWANCES = 20;
const MAX_ALLOWANCE_NAME = 60;
// Names that already have their own fixed column — a named allowance must not shadow them.
const RESERVED_ALLOWANCE_NAMES = new Set([
  'basic', 'basic salary', 'hra', 'house rent allowance', 'house rent allowance (hra)',
  'special allowance', 'medical allowance', 'conveyance', 'conveyance allowance',
  'other allowance', 'other allowances', 'gross', 'overtime',
]);

/** Parse the stored JSON (string | array | null) into an array. Never throws. */
function parseList(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === '') return [];
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
}

/** True when an entry is a ONE-TIME allowance scoped to a specific month+year (e.g. a
 *  Diwali bonus). A recurring allowance (Food/Internet/…) has no month/year. */
function isOneTime(a) {
  const m = Number(a && a.month), y = Number(a && a.year);
  return Number.isInteger(m) && m >= 1 && m <= 12 && Number.isInteger(y) && y > 0;
}

/** Does a custom-allowance entry apply to a given payroll (month, year)? Recurring entries
 *  apply every month; one-time entries apply ONLY to their exact month+year. */
function appliesToPeriod(a, month, year) {
  if (!isOneTime(a)) return true;
  return Number(a.month) === Number(month) && Number(a.year) === Number(year);
}

/** Σ amounts of the RECURRING custom allowances only (one-time entries are excluded — they
 *  belong to a single month's payroll, not the standing structure Gross / LOP rate base). */
function sumCustom(list) { return parseList(list).reduce((s, a) => s + (isOneTime(a) ? 0 : round(a && a.amount)), 0); }

/**
 * Validate + normalize the additional-allowances input. Rejects duplicate names
 * (case-insensitive), reserved/standard names, blank-named amounts, invalid/negative
 * amounts, and over-long names; fully-blank rows (no name, no amount — a UI placeholder)
 * are dropped silently. Returns { ok, errors, value:[{name, amount}] }.
 */
function normalizeCustomAllowances(input) {
  const errors = [];
  if (input === undefined || input === null) return { ok: true, errors, value: [] };
  if (!Array.isArray(input)) return { ok: false, errors: ['Additional allowances must be a list.'], value: [] };
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    const name = String((raw && raw.name) ?? '').trim();
    const rawAmt = raw && raw.amount;
    // A name-less row is a UI placeholder (amount defaults to 0) → drop silently; it is
    // only an error when a POSITIVE amount was entered without a name.
    if (!name) { if (Number(rawAmt) > 0) errors.push('An additional allowance has an amount but no name.'); continue; }
    if (name.length > MAX_ALLOWANCE_NAME) { errors.push(`Allowance name is too long (max ${MAX_ALLOWANCE_NAME} characters).`); continue; }
    if (RESERVED_ALLOWANCE_NAMES.has(name.toLowerCase())) { errors.push(`"${name}" is a standard component — use its own field, not an additional allowance.`); continue; }
    // Optional one-time scope: BOTH month (1–12) and year, or NEITHER (recurring every month).
    const hasM = raw.month !== undefined && raw.month !== null && raw.month !== '';
    const hasY = raw.year !== undefined && raw.year !== null && raw.year !== '';
    let month, year;
    if (hasM || hasY) {
      if (!(hasM && hasY)) { errors.push(`Allowance "${name}": set BOTH month and year for a one-time allowance, or leave both blank for a recurring one.`); continue; }
      month = Number(raw.month); year = Number(raw.year);
      if (!(Number.isInteger(month) && month >= 1 && month <= 12)) { errors.push(`Allowance "${name}": month must be 1–12.`); continue; }
      if (!(Number.isInteger(year) && year >= 2000 && year <= 2100)) { errors.push(`Allowance "${name}": year is invalid.`); continue; }
    }
    // Dedup by name + period, so a recurring "Bonus" and a one-time "Bonus (Dec 2026)" can
    // coexist, but two identical-period entries are rejected.
    const key = `${name.toLowerCase()}|${month || ''}|${year || ''}`;
    if (seen.has(key)) { errors.push(`Duplicate allowance "${name}"${month ? ` for ${month}/${year}` : ''}.`); continue; }
    const p = parseAmount(`Allowance "${name}"`, rawAmt);
    if (!p.ok) { errors.push(p.error); continue; }
    seen.add(key);
    out.push(month ? { name, amount: p.value, month, year } : { name, amount: p.value });
  }
  if (out.length > MAX_CUSTOM_ALLOWANCES) return { ok: false, errors: [`Too many additional allowances (max ${MAX_CUSTOM_ALLOWANCES}).`], value: out.slice(0, MAX_CUSTOM_ALLOWANCES) };
  return { ok: errors.length === 0, errors, value: out };
}

/**
 * One salary amount. 0 is VALID everywhere (a placeholder structure before the
 * pay is finalised). Negative amounts are rejected, and null / non-numeric
 * values are rejected outright — never silently coerced to 0. `undefined`
 * (field absent) and '' (a cleared number input) read as 0 for the OPTIONAL
 * components; the basic salary has its own presence check first.
 * Returns { ok, value } or { ok:false, error }.
 */
function parseAmount(label, x) {
  if (x === undefined || x === '') return { ok: true, value: 0 };
  if (x === null) return { ok: false, error: `${label} must be a number.` };
  const n = Number(x);
  if (!Number.isFinite(n)) return { ok: false, error: `${label} must be a number.` };
  if (n < 0) return { ok: false, error: `${label} cannot be negative.` };
  return { ok: true, value: Math.round(n) };
}

// Components that count toward the Professional Tax base. Business rule: PT applies to
// the REGULAR monthly salary — Basic + the fixed allowances (HRA, Special, Medical,
// Conveyance, Other Allowance) — but NOT to named/additional allowances (Bonus, …),
// which are occasional/rare, nor to overtime. (Gross still includes everything.)
const PT_BASE_FIELDS = [...EARNING_FIELDS];   // the six fixed components, excluding named allowances

/** The Professional Tax base = the fixed salary components (excludes named allowances + OT). */
function ptBaseOf(src = {}) {
  return PT_BASE_FIELDS.reduce((sum, f) => sum + round(src[f]), 0);
}

/** Gross = Basic + HRA + Special + Medical + Conveyance + Other Allowance + Σ named allowances. */
function computeGross(src = {}) {
  return EARNING_FIELDS.reduce((sum, f) => sum + round(src[f]), 0) + sumCustom(src.customAllowances);
}

/** { gross, professionalTax, totalDeductions, netSalary } from a source. PT is
 *  ALWAYS derived from the slab on the PT BASE (not full gross) — never taken from
 *  `src.professionalTax`, and never inflated by Other/named allowances. */
function computeTotals(src = {}) {
  const gross = computeGross(src);
  const pfApplicable = src.pfApplicable === undefined ? true : bool(src.pfApplicable);
  const pfAmount = pfApplicable ? round(src.pfAmount) : 0;
  const professionalTax = calculateProfessionalTax(ptBaseOf(src));
  const totalDeductions = pfAmount + professionalTax + round(src.incomeTax) + round(src.otherDeductions);
  return { gross, professionalTax, totalDeductions, netSalary: gross - totalDeductions };
}

/**
 * Validate + normalize a create/update payload. Returns { ok, errors, value }.
 * `value` holds camelCase normalized fields (numbers rounded, gross computed).
 * @param {object} input   raw request body
 * @param {object} [opts]  { requireEmployee } — POST requires an employee id
 */
function validate(input = {}, opts = {}) {
  const errors = [];
  const v = {};

  if (opts.requireEmployee) {
    const id = String(input.employeeId || '').trim();
    if (!id) errors.push('Please select an employee.');
    else if (!/^[0-9a-fA-F-]{36}$/.test(id)) errors.push('Invalid employee — pick one from the list.');
    else v.employeeId = id;
  }

  if (!isDate(input.effectiveFrom)) errors.push('Effective From must be a valid date (YYYY-MM-DD).');
  else v.effectiveFrom = String(input.effectiveFrom).slice(0, 10);

  // Basic Salary: the field is required, but 0 IS a valid amount (a placeholder
  // structure before the pay is finalised). Missing, null, non-numeric and
  // negative values are all rejected.
  if (input.basic === undefined || input.basic === null || input.basic === '') {
    errors.push('Basic Salary is required.');
  } else {
    const p = parseAmount('Basic Salary', input.basic);
    if (p.ok) v.basic = p.value; else errors.push(p.error);
  }

  // Every other amount must be a valid non-negative number (0 allowed).
  // Professional Tax is intentionally EXCLUDED — it is never accepted from the
  // client; it is derived from the slab.
  for (const f of ['hra', 'special', 'medical', 'conveyance', 'otherAllowance', 'pfAmount', 'incomeTax', 'otherDeductions']) {
    const p = parseAmount(f, input[f]);
    if (p.ok) v[f] = p.value; else errors.push(p.error);
  }

  v.pfApplicable = input.pfApplicable === undefined ? true : bool(input.pfApplicable);
  if (!v.pfApplicable) v.pfAmount = 0;   // no PF → force amount to 0

  // Additional (named) allowances — validated & de-duplicated. Reserved/standard
  // names, blank-named amounts, invalid/negative amounts and duplicates are rejected.
  const ca = normalizeCustomAllowances(input.customAllowances);
  if (!ca.ok) errors.push(...ca.errors);
  v.customAllowances = ca.value;

  v.gross = computeGross(v);                                 // includes named allowances
  v.professionalTax = calculateProfessionalTax(ptBaseOf(v)); // auto — slab on the PT base (never Other/named)
  v.status = ['active', 'superseded', 'draft', 'disabled'].includes(input.status) ? input.status : 'active';
  v.remarks = input.remarks != null ? String(input.remarks) : '';
  if (input.employeeName != null) v.employeeName = String(input.employeeName);

  return { ok: errors.length === 0, errors, value: v };
}

/** camelCase normalized value → Dataverse payload (hr_* keys, strings/ints). */
function toDataverse(value = {}) {
  const body = {};
  for (const [k, col] of Object.entries(TO_LOGICAL)) {
    if (value[k] === undefined) continue;
    if (k === 'pfApplicable') body[col] = value[k] ? 'true' : 'false';
    else if (['status', 'remarks', 'employeeId', 'employeeName', 'effectiveFrom', 'createdBy'].includes(k)) body[col] = value[k] == null ? '' : String(value[k]);
    else body[col] = round(value[k]);   // integer amounts
  }
  // Additional (named) allowances → JSON memo column. Serialized even when empty so
  // clearing the list persists. Written only when the field was provided.
  if (value.customAllowances !== undefined) {
    body.hr_allowancesjson = JSON.stringify(Array.isArray(value.customAllowances) ? value.customAllowances : []);
  }
  return body;
}

/** Raw Dataverse row → clean API object (with computed totals). */
function shape(row = {}) {
  const customAllowances = parseList(row.hr_allowancesjson).map((a) => {
    const o = { name: String((a && a.name) ?? '').trim(), amount: round(a && a.amount) };
    if (isOneTime(a)) { o.month = Number(a.month); o.year = Number(a.year); }   // preserve one-time scope
    return o;
  });
  const src = {
    basic: row.hr_basic, hra: row.hr_hra, special: row.hr_special, medical: row.hr_medical,
    conveyance: row.hr_conveyance, otherAllowance: row.hr_otherallowance, customAllowances,
    pfApplicable: row.hr_pfapplicable, pfAmount: row.hr_pfamount,
    professionalTax: row.hr_professionaltax, incomeTax: row.hr_incometax, otherDeductions: row.hr_otherdeductions,
  };
  const { gross, professionalTax, totalDeductions, netSalary } = computeTotals(src);
  return {
    id: row.hr_salarystructureid,
    employeeId: row.hr_employeeid || '',
    employeeName: row.hr_employeename || '',
    effectiveFrom: (row.hr_effectivefrom || '').slice(0, 10),
    basic: round(row.hr_basic), hra: round(row.hr_hra), special: round(row.hr_special),
    medical: round(row.hr_medical), conveyance: round(row.hr_conveyance), otherAllowance: round(row.hr_otherallowance),
    customAllowances,
    gross,
    pfApplicable: bool(row.hr_pfapplicable),
    pfAmount: bool(row.hr_pfapplicable) ? round(row.hr_pfamount) : 0,
    professionalTax, incomeTax: round(row.hr_incometax), otherDeductions: round(row.hr_otherdeductions),   // PT from slab, not stored
    totalDeductions, netSalary,
    status: row.hr_status || 'active',
    remarks: row.hr_remarks || '',
    createdBy: row.hr_createdby || '',
    createdOn: row.createdon || null,
    modifiedOn: row.modifiedon || null,
  };
}

// Column list for $select (logical names). The named-allowances column is kept
// OPTIONAL (see OPTIONAL_SELECT) so a not-yet-provisioned column never breaks a read.
const SELECT = [
  'hr_salarystructureid', 'hr_employeeid', 'hr_employeename', 'hr_effectivefrom',
  'hr_basic', 'hr_hra', 'hr_special', 'hr_medical', 'hr_conveyance', 'hr_otherallowance', 'hr_gross',
  'hr_pfapplicable', 'hr_pfamount', 'hr_professionaltax', 'hr_incometax', 'hr_otherdeductions',
  'hr_status', 'hr_remarks', 'hr_createdby', 'createdon', 'modifiedon',
].join(',');
// Optional columns stripped-and-retried by getListOptional if absent — NEVER put these
// in SELECT, or one missing column would fail (and null-out) every structure read.
const OPTIONAL_SELECT = 'hr_allowancesjson';

/**
 * The salary structure in effect for an employee AS OF a date — the latest
 * revision whose Effective From is on/before the date (any status). Returns a
 * shaped object or null. Used by the payroll engine to source earnings.
 * @param {object} d365  the d365 service (injected to keep this module I/O-light)
 */
async function getEffectiveStructure(d365, employeeId, asOfDate) {
  const ENTITY = d365.constructor.entities.salaryStructure;
  const q = `'${String(employeeId).replace(/'/g, "''")}'`;
  const asOf = String(asOfDate || '').slice(0, 10);
  try {
    const { data } = await d365.getListOptional(ENTITY, {
      select: SELECT, optionalSelect: OPTIONAL_SELECT,
      filter: `hr_employeeid eq ${q}${asOf ? ` and hr_effectivefrom le '${asOf}'` : ''}`,
      orderby: 'hr_effectivefrom desc,createdon desc', top: 1,
    });
    return data && data[0] ? shape(data[0]) : null;
  } catch { return null; }
}

/**
 * The salary structure that APPLIES to a payroll period — selected by Effective From
 * ONLY: the latest revision whose `hr_effectivefrom` is on/before `asOfDate`,
 * IGNORING the mutable active/superseded flag (an older, now-superseded revision is
 * exactly what an earlier period needs). There is NO date-blind fallback: if no
 * revision is effective on/before the period, this returns null so payroll flags
 * "Salary Structure not found for the payroll period" — a future/current structure is
 * NEVER used for an earlier period. Returns a shaped object or null.
 *
 * (Name kept for call-site stability; selection is effective-date based, not status.)
 */
async function getActiveStructure(d365, employeeId, asOfDate) {
  const ENTITY = d365.constructor.entities.salaryStructure;
  const q = `'${String(employeeId).replace(/'/g, "''")}'`;
  const asOf = String(asOfDate || '').slice(0, 10);
  try {
    const r = await d365.getListOptional(ENTITY, {
      select: SELECT, optionalSelect: OPTIONAL_SELECT,
      filter: `hr_employeeid eq ${q}${asOf ? ` and hr_effectivefrom le '${asOf}'` : ''}`,
      orderby: 'hr_effectivefrom desc,createdon desc', top: 1,
    });
    return r.data && r.data[0] ? shape(r.data[0]) : null;
  } catch { return null; }
}

/**
 * STRICT variant of getActiveStructure for the approve/release GATE: same effective-date
 * selection, but it does NOT swallow a lookup error — it RETHROWS. A caller that must be
 * sure a structure is not disabled needs to tell "no such structure" (→ null) apart from
 * "couldn't check right now" (→ throw), so it can fail CLOSED on a verification failure
 * instead of silently allowing a release/approval it never actually verified. Returns a
 * shaped object or null; throws on any Dataverse/transport error.
 */
async function getActiveStructureStrict(d365, employeeId, asOfDate) {
  const ENTITY = d365.constructor.entities.salaryStructure;
  const q = `'${String(employeeId).replace(/'/g, "''")}'`;
  const asOf = String(asOfDate || '').slice(0, 10);
  const r = await d365.getListOptional(ENTITY, {
    select: SELECT, optionalSelect: OPTIONAL_SELECT,
    filter: `hr_employeeid eq ${q}${asOf ? ` and hr_effectivefrom le '${asOf}'` : ''}`,
    orderby: 'hr_effectivefrom desc,createdon desc', top: 1,
  });
  return r.data && r.data[0] ? shape(r.data[0]) : null;
}

module.exports = {
  EARNING_FIELDS, DEDUCTION_FIELDS, PT_BASE_FIELDS, TO_LOGICAL, SELECT, OPTIONAL_SELECT,
  computeGross, computeTotals, ptBaseOf, sumCustom, normalizeCustomAllowances, parseList, appliesToPeriod, isOneTime,
  validate, toDataverse, shape, getEffectiveStructure, getActiveStructure, getActiveStructureStrict,
};
