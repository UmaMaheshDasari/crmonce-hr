/**
 * Leave-apply eligibility guard — a NEW JOINER cannot apply for leave.
 *
 * Rule (business decision): an employee may apply for leave ONLY for a year AFTER their
 * joining year. An employee who joined in the leave's year (a current-year joiner) OR whose
 * joining date is missing/unparseable is blocked from applying for ANY leave type. This
 * mirrors the Casual Leave carry-forward exclusion (no complete prior year → no entitlement
 * carried; likewise → no leave to apply).
 *
 * Kept as a tiny standalone service (only d365) so the leave route can require it without a
 * require cycle, alongside the existing employee-active.guard.
 */
const d365 = require('./d365.service');

const EMP = d365.constructor.entities.employee;

/** Calendar year of a joining date, or null when missing/unparseable (timezone-safe YYYY slice). */
function joiningYearOf(dateStr) {
  const y = Number(String(dateStr || '').slice(0, 4));
  return Number.isInteger(y) && y > 1900 ? y : null;
}

/**
 * PURE eligibility check. Blocked when there is no verifiable joining date, or the employee
 * joined in `forYear` or later (current-year joiner → partial/absent entitlement).
 * @returns {{ok:true}|{ok:false,reason:string}}
 */
function evaluateLeaveApplyEligibility({ joiningDate, forYear } = {}) {
  const jy = joiningYearOf(joiningDate);
  if (!jy) {
    return { ok: false, reason: 'Your joining date is not set. Please contact HR before applying for leave.' };
  }
  if (forYear != null && jy >= Number(forYear)) {
    return { ok: false, reason: `Employees who joined in ${jy} can apply for leave only from the next calendar year (${jy + 1}). Please contact HR for an exception.` };
  }
  return { ok: true };
}

/**
 * Throw a 403-tagged error when the employee may NOT apply for a leave whose from-date is in
 * `forYear`. A Dataverse READ FAILURE fails open (never blocks on a transient blip) — but a
 * successfully-read EMPTY joining date is treated as "blocked" per the rule above.
 * @param {string} employeeId
 * @param {{forYear?:number}} [opts]
 */
async function assertCanApplyLeave(employeeId, { forYear } = {}) {
  let emp;
  try {
    emp = await d365.getByIdOptional(EMP, employeeId, { select: 'hr_hremployeeid', optionalSelect: 'hr_joiningdate' });
  } catch {
    return;   // read error → fail open (the active-employee guard + other validations still apply)
  }
  if (!emp) return;   // employee unreadable → fail open
  const chk = evaluateLeaveApplyEligibility({ joiningDate: emp.hr_joiningdate, forYear });
  if (!chk.ok) { const e = new Error(chk.reason); e.status = 403; throw e; }
}

module.exports = { joiningYearOf, evaluateLeaveApplyEligibility, assertCanApplyLeave };
