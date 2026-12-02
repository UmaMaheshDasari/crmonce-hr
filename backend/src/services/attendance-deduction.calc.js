/**
 * Attendance-based salary deduction — PURE, integer-MINUTE math, unit-tested, no I/O.
 *
 * Approved business rules (2026-12):
 *   • Required = 9h/day. Daily shortage = grace-adjusted Late + Early minutes
 *     (from computeSession), combined per day.
 *   • Extra hours (worked beyond 9h, pooled monthly) offset a day's late/early shortage
 *     ONLY when that day has an APPROVED Late Login / Early Logout regularization AND the
 *     pool covers it. Approval ALONE never waives; no regularization → never offset.
 *   • Approved Attendance-Request grants (hour_adjustment / early_logout) reduce that day's
 *     shortage once (Layer 1) and are NOT re-counted in the extra pool.
 *   • Unauthorized full-day absence = 540 min, NEVER offset.
 *   • Missing-punch "firm" shortage and any non-late/early absence portion are preserved and
 *     always deducted (never offset).
 *   • Approved full/half-day leave is excused once (no duplicate deduction).
 *   • Deduction = unadjusted shortage minutes × per-minute salary,
 *     perMinute = monthlyGross / (salaryWorkingDays × deductionHoursPerDay × 60).
 *
 * All arithmetic is in integer minutes so there is no floating-point drift; only the final
 * rupee amount is rounded.
 */
const REQUIRED_MIN_PER_DAY = 540;            // 9h × 60 (default; overridable per day)
const DEDUCTION_HOURS_PER_DAY = 9;           // salary-rate basis (NOT overtime's workingHoursPerDay=8)

const r0 = (v) => Math.round(Number(v) || 0);
const min0 = (v) => Math.max(0, Math.round(Number(v) || 0));   // non-negative integer minutes

/**
 * @param {object} p
 * @param {Array<object>} p.days  per-day facts already gathered by the service:
 *   {
 *     date,
 *     required,                // required minutes for the day (default 540)
 *     leaveFull, leaveHalf,    // approved leave flags (approved-only; pending/rejected excluded upstream)
 *     leaveMin,                // excused minutes (full → required, half → required/2)
 *     absent,                  // true = no punch AND no approved leave → unauthorized FULL-day absence
 *     workedMin,               // effective worked minutes (reporting / actual hours)
 *     lateMin, earlyMin,       // grace-adjusted late + early minutes (from computeSession)
 *     grantMin,                // approved Attendance-Request granted minutes (Layer 1 reduction)
 *     eligible,                // true = approved Late Login / Early Logout regularization that day
 *     extraMin,                // max(0, workedMin − required) surplus for the monthly pool
 *     firmMin,                 // preserved, always-deducted shortage (missing punch, half-leave absent half)
 *   }
 * @param {object} p.salary  { monthlyGross, salaryWorkingDays, deductionHoursPerDay=9 }
 * @param {object} [p.opts]  { enabled=true }
 * @returns full minute-level breakdown + the rupee deduction (audit trail).
 */
function computeAttendanceDeduction({ days = [], salary = {}, opts = {} } = {}) {
  const enabled = opts.enabled !== false;

  let requiredMinutes = 0, actualWorkedMinutes = 0;
  let totalLateMinutes = 0, totalEarlyMinutes = 0, totalGrantMinutes = 0, totalExtraMinutes = 0;
  let eligibleShortageMinutes = 0, nonEligibleShortageMinutes = 0;
  let unauthorizedAbsenceMinutes = 0, firmShortageMinutes = 0;
  let approvedFullDayLeaves = 0, approvedHalfDayLeaves = 0, totalApprovedLeaveMinutes = 0;

  const perDay = [];
  for (const d of days) {
    const required = min0(d.required != null ? d.required : REQUIRED_MIN_PER_DAY);
    requiredMinutes += required;
    actualWorkedMinutes += min0(d.workedMin);

    // 1) Approved FULL-day leave → fully excused, never deducted.
    if (d.leaveFull) {
      approvedFullDayLeaves++; totalApprovedLeaveMinutes += min0(d.leaveMin || required);
      perDay.push({ date: d.date, kind: 'leave_full', shortageMin: 0, offsettable: false }); continue;
    }
    // 2) Unauthorized FULL-day absence → 540 min, NEVER offset.
    if (d.absent) {
      unauthorizedAbsenceMinutes += required;
      perDay.push({ date: d.date, kind: 'absent', shortageMin: required, offsettable: false }); continue;
    }
    // 3) Approved HALF-day leave → excuse its half (no duplicate deduction); worked half still assessed.
    const leaveMin = d.leaveHalf ? min0(d.leaveMin) : 0;
    if (d.leaveHalf) { approvedHalfDayLeaves++; totalApprovedLeaveMinutes += leaveMin; }

    totalLateMinutes += min0(d.lateMin);
    totalEarlyMinutes += min0(d.earlyMin);
    totalGrantMinutes += min0(d.grantMin);
    totalExtraMinutes += min0(d.extraMin);

    // Preserved firm shortage (missing-punch, half-leave absent portion) — always deducted.
    const firm = min0(d.firmMin);
    firmShortageMinutes += firm;

    // Late+Early shortage, reduced by the Layer-1 grant AND any approved half-day-leave minutes
    // (the leave authorizes that part of the day, so its late/early is never deducted — this also
    // corrects computeSession measuring late/early against the FULL shift on a half-leave day).
    const lateEarly = Math.max(0, min0(d.lateMin) + min0(d.earlyMin) - min0(d.grantMin) - leaveMin);
    if (d.eligible) eligibleShortageMinutes += lateEarly; else nonEligibleShortageMinutes += lateEarly;
    perDay.push({ date: d.date, kind: d.leaveHalf ? 'leave_half' : 'attended', shortageMin: lateEarly + firm, firmMin: firm, offsettable: !!d.eligible && lateEarly > 0 });
  }

  // Extra-hours pool offsets ONLY eligible late/early shortage, consumed once (no double use).
  const adjustedMinutes = Math.min(totalExtraMinutes, eligibleShortageMinutes);
  const remainingEligibleMinutes = eligibleShortageMinutes - adjustedMinutes;
  const unadjustedShortageMinutes =
    nonEligibleShortageMinutes + remainingEligibleMinutes + unauthorizedAbsenceMinutes + firmShortageMinutes;

  const monthlyGross = Math.max(0, Number(salary.monthlyGross) || 0);
  const salaryWorkingDays = min0(salary.salaryWorkingDays);
  const deductionHoursPerDay = Number(salary.deductionHoursPerDay) > 0 ? Number(salary.deductionHoursPerDay) : DEDUCTION_HOURS_PER_DAY;
  const perMinuteSalary = (salaryWorkingDays > 0 && deductionHoursPerDay > 0)
    ? monthlyGross / (salaryWorkingDays * deductionHoursPerDay * 60) : 0;
  const attendanceDeduction = enabled ? r0(unadjustedShortageMinutes * perMinuteSalary) : 0;

  return {
    // required / actual
    requiredMinutes, requiredHours: r2(requiredMinutes / 60),
    actualWorkedMinutes: r0(actualWorkedMinutes), actualWorkedHours: r2(actualWorkedMinutes / 60),
    // raw components
    totalLateMinutes, totalEarlyMinutes, totalGrantMinutes, totalExtraMinutes,
    approvedFullDayLeaves, approvedHalfDayLeaves, totalApprovedLeaveMinutes,
    totalApprovedLeaveHours: r2(totalApprovedLeaveMinutes / 60),
    // shortage buckets
    eligibleShortageMinutes, nonEligibleShortageMinutes,
    unauthorizedAbsenceMinutes, firmShortageMinutes,
    adjustedMinutes, unadjustedShortageMinutes,
    // rate + money
    perMinuteSalary, perHourSalary: perMinuteSalary * 60, deductionHoursPerDay,
    attendanceDeduction,
    perDay,
  };
}

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

module.exports = { computeAttendanceDeduction, REQUIRED_MIN_PER_DAY, DEDUCTION_HOURS_PER_DAY };
