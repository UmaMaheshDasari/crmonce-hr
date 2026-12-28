/**
 * Employee-wise attendance summary math — pure, testable, single source of truth.
 * Reads week-off / holidays from the Company/Attendance config (overridable for tests).
 */
const attnCfg = require('./attendance.config');
const round2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Calendar / Holiday / Weekly-off / Working-day counts for a date range (inclusive).
 * Working Days = Calendar Days - Office Holidays - Weekly Off.
 * A day that is BOTH a holiday and a week-off is counted once (as a holiday).
 */
function rangeCounts(from, to, opts = {}) {
  const weekOffDays = opts.weekOffDays || attnCfg.weekOffDays;
  const holidays = opts.holidays || attnCfg.holidays;
  let calendar = 0, hol = 0, woff = 0;
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = new Date(`${from}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    calendar++;
    const ds = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    if (holidays.includes(ds)) hol++;
    else if (weekOffDays.includes(d.getUTCDay())) woff++;
  }
  return { calendar, holidays: hol, weeklyOff: woff, working: calendar - hol - woff };
}

/**
 * Aggregate one employee's computed sessions into summary figures.
 * @param sessions array of computeSession() results (or {count,status,effectiveHours,breakHours,overtimeHours})
 * Absent = Working Days - (days with a punch) - Approved Leave  (never counts a punch day or holiday/week-off as absent).
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(dateStr) {
  const d = String(dateStr || '').slice(0, 10).split('-');
  if (d.length !== 3) return String(dateStr || '');
  return `${d[2]} ${MONTHS[Number(d[1]) - 1] || d[1]} ${d[0]}`;
}

/**
 * Hours to subtract from a PERIOD's overtime: the measured late-arrival and
 * early-departure time across that period's sessions.
 *
 * Both figures arrive already grace-adjusted from computeSession() — it
 * subtracts attendance.config's lateGraceMinutes / earlyGraceMinutes before
 * reporting them — so arriving late but inside the grace window deducts
 * nothing, and the policy stays in one place.
 *
 * PERIOD-SCOPED ONLY. Do not apply this to a single-day figure. Leaving early
 * already lowers that day's effectiveHours, and therefore that day's overtime,
 * so netting the same deviation against one day's OT would count it twice.
 * The per-day overtime that /my-status and /hr/overview report is a measured
 * fact about that day and stays untouched.
 */
function otDeductionHours(sessions = []) {
  let min = 0;
  for (const c of sessions) {
    min += (c.lateArrivalMin || 0) + (c.earlyDepartureMin || 0);
  }
  return round2(min / 60);
}

/**
 * @param sessions array of computeSession() results, optionally carrying { date, attendanceIssue }
 * Also returns missingPunchDetails: ["05 Jul 2026 – Missing Check Out", …] for incomplete days.
 *
 * `overtimeHours` is NET of otDeductionHours(); `grossOvertimeHours` is the
 * figure before that subtraction. Both are reported so payroll can show the
 * deduction rather than only its result.
 */
function summarizeEmployee(sessions = [], { working = 0, leaveDays = 0 } = {}) {
  let present = 0, half = 0, incomplete = 0, attended = 0, eff = 0, brk = 0, ot = 0;
  const missingPunchDetails = [];
  for (const c of sessions) {
    if ((c.count || 0) > 0) attended++;                 // any punch → not absent (rule 8)
    if (c.status === 'present') present++;
    else if (c.status === 'half_day') half++;
    else if (c.status === 'incomplete') {
      incomplete++;
      if (c.date) missingPunchDetails.push(`${fmtDate(c.date)} – ${c.attendanceIssue || 'Missing Check Out'}`);
    }
    eff += c.effectiveHours || 0;
    brk += c.breakHours || 0;
    ot += c.overtimeHours || 0;
  }
  const absent = Math.max(0, working - attended - (leaveDays || 0));
  const grossOt = round2(ot);
  const deduction = otDeductionHours(sessions);
  return {
    present, half, incomplete, attended, absent, missingPunchDetails,
    effectiveHours: round2(eff), breakHours: round2(brk),
    overtimeHours: Math.max(0, round2(grossOt - deduction)),
    grossOvertimeHours: grossOt,
    otDeductionHours: deduction,
  };
}

/**
 * Working days for an employee within [from, capTo], starting at their FIRST
 * attendance date — never before their first punch. Returns 0 when the employee
 * has no attendance history (firstDate falsy) or their first date is after capTo.
 */
function effectiveWorking(from, capTo, firstDate, opts = {}) {
  if (!firstDate) return 0;
  const effFrom = firstDate > from ? firstDate : from;
  if (!capTo || capTo < effFrom) return 0;
  return rangeCounts(effFrom, capTo, opts).working;
}

module.exports = { rangeCounts, summarizeEmployee, fmtDate, effectiveWorking, otDeductionHours };
