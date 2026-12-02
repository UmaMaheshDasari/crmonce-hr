/**
 * Payroll Settings — the single source of truth for ALL configurable payroll
 * parameters (PF %, Professional Tax, Income Tax, LOP formula, working hours,
 * overtime rate, leave policy, default allowances/deductions).
 *
 * Nothing in the payroll engine may hardcode these numbers — every consumer
 * (calc engine, payslip, leave/LOP) reads them via getSettings()/resolve().
 * Modelled on company.service.js: one Dataverse row (hr_payrollsettings),
 * TEXT/MEMO columns, cached, merged over defaults so a value is always present.
 */
const d365 = require('./d365.service');

const ENTITY_SET = 'hr_payrollsettings';

// Sensible startup defaults for CRMONCE (OPC) PRIVATE LIMITED. Seeded once and
// used as a fallback before the table is provisioned. Admin edits win.
const PAYROLL_SETTINGS_DEFAULTS = {
  hr_name: 'Default Payroll Settings',
  // ── Provident Fund ──
  hr_pfemployeepercent: '12',      // % of PF wage (Basic, capped at ceiling)
  hr_pfemployerpercent: '12',
  hr_pfwageceiling: '15000',       // statutory PF wage ceiling (₹/month); 0 = no cap
  hr_pfapplicable: 'true',
  // ── Professional Tax (auto by the PT Master; toggle can switch it off) ──
  hr_ptamount: '200',           // legacy — no longer used (PT comes from the master)
  hr_ptapplicable: 'true',
  hr_defaultptstate: 'Andhra Pradesh',   // used when an employee has no PT state set
  // ── Income Tax (optional flat % override; slab-based TDS handled elsewhere) ──
  hr_itpercent: '0',
  hr_itapplicable: 'false',
  // ── LOP formula ──
  hr_lopbasis: 'salary_working_days',   // salary_working_days | calendar_days | fixed_30
  // NOTE: absence with no approved/pending leave is ALWAYS auto-LOP (mandatory business
  // rule — no on/off setting). See computeMonthFacts in payroll.routes.js.
  // ── Attendance / Overtime ──
  hr_workinghoursperday: '8',
  hr_otmultiplier: '2',            // overtime paid at N × per-hour rate
  hr_calculateotpay: 'true',       // 'true' = pay OT monetarily; 'false' = track OT hours only, OT pay = 0
  hr_weeklyoff: 'Sunday',          // comma-separated weekday names
  // ── Leave policy (drives LOP): 18 paid/year = 12 Casual + 6 Sick, then LOP ──
  hr_paidleavesperyear: '18',
  hr_casualleaves: '12',
  hr_sickleaves: '6',
  // ── Sick-leave medical certificate policy (configurable — never hardcoded) ──
  hr_medcertrequired: 'true',     // require a certificate for longer sick leaves
  hr_medcertafterdays: '1',       // mandatory when Sick Leave days > this (i.e. 2+ days)
  // ── Comp-off policy ──
  hr_compoffexpirydays: '45',     // a comp-off credit expires N calendar days after the worked date (0 = never)
  hr_compoffautoearn: 'true',     // auto-detect comp-off when an employee works a holiday / weekly-off
  hr_compoffemployeeraise: 'true',// allow employees to raise a comp-off request themselves
  // ── Earned Leave (optional — shown on the Leave dashboard only when enabled) ──
  hr_earnedleaveenabled: 'false', // enable Earned Leave allocation + dashboard card
  hr_earnedleaves: '0',           // Earned Leave allocated per year (configurable)
  // ── Backdated leave + Late Login policy (configurable, never hardcoded) ──
  hr_maxbackdatedleavedays: '30', // employee may apply leave up to N calendar days in the past
  hr_histattendancemonths: '6',   // Historical Attendance: employees may raise requests for the last N months
  hr_gracetime: '15',             // late-login grace period (minutes after shift start)
  hr_maxlatelogins: '3',          // max approved Late Logins per employee per month before a warning
  hr_latelogindaysback: '30',     // Late Login backdated window (calendar days)
  hr_lateloginallowfuture: 'true',// allow Late Login requests for today + future dates
  hr_lateloginapprovalrequired: 'true', // manager → HR approval required (else auto-approved)
  hr_lateloginmode: 'late_present',     // attendance label for an approved late login: present | late_present
  hr_lateloginpenalty: 'false',   // FUTURE: deduct salary for excess late logins (off by default)
  // ── Attendance Rules (hour-based monthly calc + salary deduction). Configurable;
  //    the effective date controls WHEN the new rules apply (by ATTENDANCE DATE). ──
  hr_attnruleeffectivedate: '2026-08-01',   // new rules apply on/after this attendance date
  hr_fulldayminhours: '7',                  // worked >= this → Full Day
  hr_halfdayminhours: '5',                  // worked >= this & < Full Day min → Half Day
  hr_fulldayexpectedhours: '9',             // monthly expected hours for a Full Day
  hr_halfdayexpectedhours: '5',             // monthly expected hours for a Half Day
  hr_deductionhoursperday: '9',             // salary-rate basis for the attendance deduction (per-min = gross/(WD×this×60)); separate from overtime's workinghoursperday(8)
  hr_enablemonthlyhourbalance: 'true',      // compute the monthly hour balance
  hr_enablehourlyshortagededuction: 'true', // deduct salary for a negative monthly balance
  hr_approvedleavededuction: 'false',       // approved leave never deducts (default)
  hr_lateloginsalarydeduction: 'false',     // late login never deducts (default)
  hr_overtimecarryforward: 'false',         // no overtime carry-forward
  hr_hourbalancecarryforward: 'false',      // no positive-balance carry-forward
  hr_negativebalancecarryforward: 'false',  // no negative-balance carry-forward
  hr_halfdaylopfromshortage: 'false',       // do NOT convert shortage → 0.5 day LOP
  hr_fulldaylopfromshortage: 'false',       // do NOT convert shortage → 1 day LOP
  hr_absentcreateslop: 'true',              // an absent working day (no leave) → LOP
  hr_enableearlylogout: 'true',             // allow Early Logout requests (approved → reduces required hours)
  hr_hourlydeductionbasis: 'Employee Hourly Rate',
  hr_ruleversion: 'v1',
  // ── Default salary components applied to a new employee's Salary Structure.
  //    JSON: [{ name, type: 'percent'|'fixed', value }]. percent = % of Basic. ──
  hr_defaultallowances: JSON.stringify([
    { name: 'House Rent Allowance (HRA)', type: 'percent', value: 40 },
    { name: 'Special Allowance', type: 'percent', value: 0 },
    { name: 'Medical Allowance', type: 'fixed', value: 0 },
    { name: 'Conveyance Allowance', type: 'fixed', value: 0 },
    { name: 'Food Allowance', type: 'fixed', value: 0 },
    { name: 'Internet Allowance', type: 'fixed', value: 0 },
    { name: 'Travel Allowance', type: 'fixed', value: 0 },
    { name: 'Performance Allowance', type: 'fixed', value: 0 },
    { name: 'Other Allowance', type: 'fixed', value: 0 },
  ]),
  hr_defaultdeductions: JSON.stringify([]),
};

// Columns that hold JSON — validated on write, parsed on read.
const JSON_FIELDS = ['hr_defaultallowances', 'hr_defaultdeductions'];

const FIELDS = Object.keys(PAYROLL_SETTINGS_DEFAULTS);
const SELECT = ['hr_payrollsettingid', ...FIELDS].join(',');
// Base = always-present columns; the value columns are OPTIONAL so a read still
// returns the row (and its id) even before every column is provisioned — otherwise
// a single missing column would throw, hide the row id, and force the save onto the
// CREATE path (duplicate rows / never updates → "not saving").
const BASE_SELECT = 'hr_payrollsettingid,hr_name';
const OPT_SELECT = FIELDS.filter((f) => f !== 'hr_name').join(',');

let cache = null;
let cacheAt = 0;
const TTL = 5 * 60 * 1000;

function invalidate() { cache = null; cacheAt = 0; }

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const bool = (v) => v === true || /^(true|yes|1|on)$/i.test(String(v ?? ''));
const parseJson = (v, fallback) => {
  if (Array.isArray(v) || (v && typeof v === 'object')) return v;
  try { const p = JSON.parse(v); return p == null ? fallback : p; } catch { return fallback; }
};

/** Merge a raw DB row over the defaults so every field is always present. */
function merge(row = {}) {
  const m = { ...PAYROLL_SETTINGS_DEFAULTS };
  for (const f of FIELDS) if (row[f] !== undefined && row[f] !== null && row[f] !== '') m[f] = row[f];
  if (row.hr_payrollsettingid) m.hr_payrollsettingid = row.hr_payrollsettingid;
  return m;
}

const isPresent = (v) => v !== undefined && v !== null && v !== '';

/**
 * Resolve a settings row with the CORRECT priority:
 *
 *   latest database column  >  JSON blob (hr_settingsjson)  >  defaults
 *
 * A populated database column ALWAYS wins. The JSON blob only FILLS fields whose
 * column is absent/empty (e.g. a column that isn't provisioned yet). An older blob
 * value must NEVER overwrite a live column. Applies uniformly to every setting
 * (PF, Professional Tax, Default Allowances/Deductions, Late Login, Comp Off,
 * Leave, …) because they all flow through here. Pure.
 */
function mergeSaved(row = {}) {
  const r = { ...row };
  if (isPresent(r.hr_settingsjson)) {
    try {
      const blob = JSON.parse(r.hr_settingsjson);
      if (blob && typeof blob === 'object') {
        for (const f of FIELDS) {
          if (!isPresent(r[f]) && isPresent(blob[f])) r[f] = blob[f];   // blob fills ONLY missing columns
        }
      }
    } catch { /* corrupt blob → columns/defaults only */ }
  }
  return merge(r);
}

/**
 * Turn raw (string) settings into a typed, ready-to-use config object. This is
 * the shape the payroll engine consumes — no parsing anywhere else.
 */
function resolve(settings = null) {
  const g = merge(settings || {});
  return {
    pf: {
      employeePercent: num(g.hr_pfemployeepercent, 12),
      employerPercent: num(g.hr_pfemployerpercent, 12),
      wageCeiling: num(g.hr_pfwageceiling, 15000),
      applicable: bool(g.hr_pfapplicable),
    },
    professionalTax: { amount: num(g.hr_ptamount, 200), applicable: bool(g.hr_ptapplicable) },
    defaultPtState: g.hr_defaultptstate || 'Andhra Pradesh',
    incomeTax: { percent: num(g.hr_itpercent, 0), applicable: bool(g.hr_itapplicable) },
    lopBasis: g.hr_lopbasis || 'salary_working_days',
    workingHoursPerDay: num(g.hr_workinghoursperday, 8),
    overtimeMultiplier: num(g.hr_otmultiplier, 2),
    // Whether OT is PAID monetarily. When false, OT hours are still tracked (attendance) and
    // can still cover an attendance shortage — only the OT PAY amount is forced to 0.
    calculateOtPay: bool(g.hr_calculateotpay),
    weeklyOff: String(g.hr_weeklyoff || 'Sunday').split(',').map(s => s.trim()).filter(Boolean),
    leavePolicy: {
      paidPerYear: num(g.hr_paidleavesperyear, 18),
      casual: num(g.hr_casualleaves, 12),
      sick: num(g.hr_sickleaves, 6),
      // Max Casual Leave days carried into the next year (default 5). Configurable so
      // the rule is never hardcoded; carry-forward = MIN(prev-year CL remaining, this).
      casualCarryForwardMax: num(g.hr_casualcarryforwardmax, 5),
    },
    // Sick-leave medical-certificate policy.
    medCert: { required: bool(g.hr_medcertrequired), afterDays: num(g.hr_medcertafterdays, 1) },
    // Comp-off policy.
    compOff: {
      expiryDays: num(g.hr_compoffexpirydays, 45),
      autoEarn: bool(g.hr_compoffautoearn),
      employeeRaise: bool(g.hr_compoffemployeeraise),
    },
    // Earned Leave (optional dashboard card).
    earnedLeave: { enabled: bool(g.hr_earnedleaveenabled), allocated: num(g.hr_earnedleaves, 0) },
    // Backdated leave window + Late Login policy.
    maxBackdatedLeaveDays: num(g.hr_maxbackdatedleavedays, 30),
    // Historical Attendance: how many months back an employee may raise a request.
    historicalAttendance: { monthsBack: num(g.hr_histattendancemonths, 6) },
    lateLogin: {
      graceMinutes: num(g.hr_gracetime, 15),
      maxPerMonth: num(g.hr_maxlatelogins, 3),
      backdatedDays: num(g.hr_latelogindaysback, 30),
      allowFuture: bool(g.hr_lateloginallowfuture),
      approvalRequired: bool(g.hr_lateloginapprovalrequired),
      attendanceMode: (g.hr_lateloginmode === 'present' ? 'present' : 'late_present'),
      penaltyEnabled: bool(g.hr_lateloginpenalty),   // future payroll deduction hook
    },
    defaultAllowances: parseJson(g.hr_defaultallowances, []),
    defaultDeductions: parseJson(g.hr_defaultdeductions, []),
    // ── Attendance Rules — typed. The engine reads these via company.policy (DB provider). ──
    attendanceRules: {
      effectiveDate: String(g.hr_attnruleeffectivedate || '2026-08-01').slice(0, 10),
      fullDayMinHours: num(g.hr_fulldayminhours, 7),
      halfDayMinHours: num(g.hr_halfdayminhours, 5),
      fullDayExpectedHours: num(g.hr_fulldayexpectedhours, 9),
      halfDayExpectedHours: num(g.hr_halfdayexpectedhours, 5),
      deductionHoursPerDay: num(g.hr_deductionhoursperday, 9),   // attendance-deduction salary-rate basis (NOT overtime)

      enableMonthlyHourBalance: bool(g.hr_enablemonthlyhourbalance),
      enableHourlyShortageDeduction: bool(g.hr_enablehourlyshortagededuction),
      approvedLeaveDeduction: bool(g.hr_approvedleavededuction),
      lateLoginDeduction: bool(g.hr_lateloginsalarydeduction),
      overtimeCarryForward: bool(g.hr_overtimecarryforward),
      hourBalanceCarryForward: bool(g.hr_hourbalancecarryforward),
      negativeBalanceCarryForward: bool(g.hr_negativebalancecarryforward),
      halfDayLopFromShortage: bool(g.hr_halfdaylopfromshortage),
      fullDayLopFromShortage: bool(g.hr_fulldaylopfromshortage),
      absentCreatesLop: bool(g.hr_absentcreateslop),
      enableEarlyLogout: bool(g.hr_enableearlylogout),
      hourlyDeductionBasis: g.hr_hourlydeductionbasis || 'Employee Hourly Rate',
      ruleVersion: g.hr_ruleversion || 'v1',
    },
  };
}

/**
 * Read the payroll-settings row (merged over defaults). Cached 5 min. Never
 * throws — returns defaults if the table is not provisioned yet.
 */
async function getSettings() {
  const now = Date.now();
  if (cache && now - cacheAt < TTL) return cache;
  let row = {};
  // Resilient read: select id + name + the JSON blob + every value column. If a
  // column isn't provisioned yet (e.g. a newly-added field), strip ONLY that column
  // and retry — so we still get every EXISTING column AND the blob. (getListOptional
  // is all-or-nothing: one missing column would drop it to base-only, losing every
  // value AND the blob, which made getSettings return defaults — the read bug.)
  let cols = ['hr_payrollsettingid', 'hr_name', 'hr_settingsjson', ...FIELDS.filter((f) => f !== 'hr_name')];
  for (let i = 0; i <= cols.length; i++) {
    try {
      const { data } = await d365.getList(ENTITY_SET, { select: cols.join(','), top: 1, orderby: 'createdon asc' });
      row = (data && data[0]) || {};
      break;
    } catch (err) {
      if (d365._isMissingProperty?.(err)) {
        const prop = d365._missingPropertyName?.(err);
        if (prop && cols.includes(prop)) { cols = cols.filter((c) => c !== prop); continue; }   // drop only the missing column
      }
      break;   // table missing / other error → defaults (row stays {})
    }
  }
  // Priority: latest database column > JSON blob > defaults (a live column wins).
  cache = mergeSaved(row);
  cacheAt = now;
  return cache;
}

/** Convenience: typed config in one call. Also caches the resolved object so
 *  synchronous consumers (company.policy DB provider) can read it without I/O. */
let _resolvedCache = null;
async function getResolved() { const r = resolve(await getSettings()); _resolvedCache = r; return r; }
/** Last resolved settings (sync, no I/O). null until getResolved() has run once. */
function peekResolved() { return _resolvedCache; }

module.exports = {
  getSettings, getResolved, resolve, merge, mergeSaved, invalidate, peekResolved,
  PAYROLL_SETTINGS_DEFAULTS, FIELDS, JSON_FIELDS, ENTITY_SET, SELECT,
};
