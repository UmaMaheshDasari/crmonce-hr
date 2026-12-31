/**
 * Monthly Attendance Hour Balance (independent per month — NO carry-forward).
 *
 * SIMPLE, transparent monthly calculation from ACTUAL attendance punches:
 *   Base Required Hours  = Working Days × 9h            (every scheduled working day = 9h)
 *   Approved Leave Hours = full leave × 9h + half leave × 5h   (reduces the requirement)
 *   Approved Adjustment  = Σ approved hour-adjustments + approved early-logouts (the days they apply to)
 *   Final Required Hours = Base Required − Approved Leave − Approved Adjustment − (Absent Days × 9h)
 *   Total Worked Hours   = Σ actual punch hours of Present days + Half days
 *   Monthly Difference   = Total Worked Hours − Final Required Hours
 *   Shortage Hours       = max(0, −Monthly Difference)
 *   Salary Deduction     = Shortage Hours × existing hourly rate
 *
 * NOTES:
 *  - "Actual punch hours" = computeSession.effectiveHours (span − breaks). Late arrival is
 *    NEVER subtracted again — the real worked duration is used as-is.
 *  - The Half Day LABEL never reduces required hours by itself (§7). A short day only
 *    shorts if worked < its ADJUSTED requirement (9h − any approved hour adjustment).
 *  - An APPROVED HOUR ADJUSTMENT (from the Attendance Request approval system) reduces
 *    ONLY that day's required hours (capped at a full day). It is NOT a deduction, NOT
 *    counted as worked hours, and never applied twice (§3, §20).
 *  - ABSENT (scheduled working day, no punch, no approved leave) is a SEPARATE day-based
 *    LOP category (existing payroll mechanism); its hours are removed from Final Required
 *    so an absent day is never double-counted (LOP + hourly shortage).
 *  - NO Effective-Hours line, NO Overtime, NO carry-forward feed this calculation. Overtime
 *    stays a separate payroll figure and does NOT affect the Monthly Difference.
 *  - Historical dates use the shift effective on that date (shift history).
 *
 * EFFECTIVE DATE: only attendance on/after company.policy.newRulesFrom (2026-08-01) is
 * counted; pre-cutoff days never enter this calc, so August 2026 starts fresh.
 */
const d365 = require('./d365.service');
const attnCfg = require('./attendance.config');
const policy = require('./company.policy');
const { toValue } = require('./picklist');
const time = require('./time.util');
const { computeSession, punchesFromRecord } = require('./attendance.util');
const { expandLeaveDays, gracePassedToday } = require('./attendance-summary.util');

const ATT = d365.constructor.entities.attendance;
const LEAVE = d365.constructor.entities.leave;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const pad2 = (n) => String(n).padStart(2, '0');

const fullDayExpected = () => policy.attendance.fullDayExpectedHours();

/**
 * PURE monthly summary from already-aggregated inputs. No I/O, no carry-forward.
 * This is the per-day balance model, aggregated:
 *   Base Required   = Working Days × fullDayExpected (9)
 *   Final Required  = Base − Approved Leave Hours − Approved Adjustment Hours − (Absent Days × 9)
 *   Total Worked    = Present punch hours + Half-day punch hours   (ACTUAL punch hours)
 *   Difference      = Total Worked − Final Required        (= Σ daily balances)
 *   Shortage        = max(0, −Difference)
 * An APPROVED HOUR ADJUSTMENT (HR-granted, per day) reduces ONLY that day's required
 * hours — it is NOT a deduction, NOT worked hours (never double-counted, §20). The
 * Half Day LABEL never reduces required hours by itself (§7): a short day only shorts
 * if worked < its adjusted requirement. ABSENT days are removed entirely (separate
 * day-based LOP). Overtime/late never enter this calc.
 * @param {{workingDays:number, approvedLeaveHours:number, approvedAdjustmentHours:number,
 *          absentDays:number, presentWorkedHours:number, halfWorkedHours:number, fullDayExpected?:number}} p
 */
function computeMonthlySummary({ workingDays = 0, approvedLeaveHours = 0, approvedAdjustmentHours = 0, absentDays = 0, presentWorkedHours = 0, halfWorkedHours = 0, incompleteDays = 0, incompleteSurplusHours = 0, incompleteFirmShortageHours = 0, halfDayFirmDays = 0, halfDayFirmShortageHours = 0, fullDayExpected = 9 } = {}) {
  const fd = num(fullDayExpected) || 9;
  const baseRequiredHours = round2(num(workingDays) * fd);
  // INCOMPLETE (missing-punch) days are pulled OUT of the OT-poolable requirement (like absent
  // days), so OT / other days' surplus can NEVER cover a missing-punch shortfall (that shortfall
  // is FIRM — added below and only ever resolved by an approved correction). Their genuine
  // SURPLUS (worked beyond required) still flows into totalWorkedHours, so an employee who worked
  // a long/OT day with a missing punch is not broken — their extra hours still cover other days.
  // HALF-DAY FIRM days (ANY Half Day worked < full-day, NO approved early-logout/hour-adjustment)
  // are handled IDENTICALLY to incomplete days: pulled out of the poolable requirement, their
  // remaining hours (fd − worked) become a FIRM shortage that OT can never absorb (§Scenario 2).
  const finalRequiredHours = Math.max(0, round2(baseRequiredHours - num(approvedLeaveHours) - num(approvedAdjustmentHours) - num(absentDays) * fd - num(incompleteDays) * fd - num(halfDayFirmDays) * fd));
  const totalWorkedHours = round2(num(presentWorkedHours) + num(halfWorkedHours) + num(incompleteSurplusHours));
  const monthlyDifference = round2(totalWorkedHours - finalRequiredHours);
  // Pool shortage = complete-day shortfall after OT/surplus. Firm incomplete + firm half-day
  // shortages are added on top and are never reducible by OT. Total = employee-explainable LOP hours.
  const poolShortageHours = monthlyDifference < 0 ? round2(-monthlyDifference) : 0;
  const shortageHours = round2(poolShortageHours + num(incompleteFirmShortageHours) + num(halfDayFirmShortageHours));
  return { baseRequiredHours, approvedLeaveHours: round2(approvedLeaveHours), approvedAdjustmentHours: round2(approvedAdjustmentHours), finalRequiredHours, totalWorkedHours, monthlyDifference, poolShortageHours, incompleteFirmShortageHours: round2(incompleteFirmShortageHours), halfDayFirmShortageHours: round2(halfDayFirmShortageHours), shortageHours };
}

/** First-ever attendance date (min hr_date) — clamps the month so days before an
 *  employee's first punch never count as absent/shortage. Never throws. */
async function firstAttendanceDate(employeeId) {
  try {
    const { data } = await d365.getList(ATT, {
      select: 'hr_date', filter: `_hr_hremployee_value eq '${employeeId}'`, orderby: 'hr_date asc', top: 1,
    });
    return (data && data[0]) ? String(data[0].hr_date).slice(0, 10) : null;
  } catch { return null; }
}

async function resolveGraceMinutes() {
  try { return (await require('./payroll-settings.service').getResolved()).lateLogin.graceMinutes; }
  catch { return 15; }
}

/**
 * Build one employee's monthly hour balance for a single month (independent — no
 * carry). Reuses the daily engine (computeSession), the shift-history resolver
 * (per-date shift), approved-leave expansion, and the shared holiday/week-off config.
 * Batched I/O (records + leaves), computed in memory.
 * @returns {Promise<object>} the monthly report (see rollupMonthlyBalance) + { year, month }
 */
async function buildMonthlyBalance({ employeeId, year, month } = {}) {
  const y = Number(year), m = Number(month);
  const mm = pad2(m);
  const from = `${y}-${mm}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const monthEnd = `${y}-${mm}-${pad2(lastDay)}`;
  const today = time.istDateStr();
  const capTo = today < monthEnd ? today : monthEnd;   // never count future days

  // Attendance records for the month → by date.
  const { data: recs } = await d365.getList(ATT, {
    select: 'hr_hrattendanceid,hr_date,hr_intime,hr_outtime,hr_allpunches,hr_punchcount',
    filter: `_hr_hremployee_value eq '${employeeId}' and hr_date ge ${from} and hr_date le ${capTo}`,
    orderby: 'hr_date asc',
  }).catch(() => ({ data: [] }));
  const recByDate = new Map((recs || []).map((r) => [String(r.hr_date).slice(0, 10), r]));

  // Per-date shift (history-aware) — one history load, reused for every day.
  const shiftResolver = await require('./shift-history.service').shiftResolverFor(employeeId);

  // Approved-leave working dates (holiday/week-off excluded, multi-day expanded).
  const { data: leaves } = await d365.getListOptional(LEAVE, {
    select: 'hr_days,hr_fromdate,hr_todate,hr_status',
    optionalSelect: 'hr_halfday',   // half-day approved leave → 0.5 (present once provisioned)
    filter: `_hr_hremployee_value eq '${employeeId}' and hr_status eq ${toValue('hr_leave_status', 'approved')}`,
  }).catch(() => ({ data: [] }));
  const leaveMap = expandLeaveDays(
    (leaves || []).map((l) => ({ employeeId, fromDate: l.hr_fromdate, toDate: l.hr_todate, status: 'approved', halfDay: l.hr_halfday === 'true' })),
    from, capTo,
  ).get(employeeId) || new Map();

  // Approved permissions → date → { adj, el, late }. They differ in how they affect required hours:
  //   • hour_adjustment — HR-granted make-up hours → REDUCE that day's required working hours.
  //   • early_logout / late_login — keep a short day POOLABLE but do NOT reduce required; their
  //     missed hours are netted only against the month's overtime surplus (else shortage/LOP).
  const adjMap = new Map();

  // (a) LEGACY Attendance-Request path (hr_attendancerequests, hr_punchtype='early_logout'
  //     with hr_adjustmenthours). Kept for backward compatibility; the optional hours column
  //     degrades to "none" until provisioned.
  try {
    const REQ = d365.constructor.entities.attendanceRequest;
    const { data: reqs } = await d365.getListOptional(REQ, {
      select: 'hr_attendancedate,hr_punchtype,hr_status', optionalSelect: 'hr_adjustmenthours',
      filter: `hr_employeeid eq '${employeeId}' and hr_status eq 'approved' and (hr_punchtype eq 'hour_adjustment' or hr_punchtype eq 'early_logout')`,
    });
    for (const a of (reqs || [])) {
      const ds = String(a.hr_attendancedate || '').slice(0, 10);
      const h = Number(a.hr_adjustmenthours) || 0;
      if (!ds || !(h > 0)) continue;
      const cur = adjMap.get(ds) || { adj: 0, el: 0, late: 0 };
      if (a.hr_punchtype === 'early_logout') cur.el = round2(cur.el + h);
      else cur.adj = round2(cur.adj + h);
      adjMap.set(ds, cur);
    }
  } catch { /* table/column not provisioned yet → no adjustments */ }

  // (b) CURRENT self-service permission path (hr_latelogins, hr_requesttype 'early_logout' or
  //     'late_login'). This is where the Late Login / Early Logout features actually store their
  //     requests — the legacy path above never sees them. An APPROVED permission (auto_approved /
  //     manager_approved) records its GRANTED time:
  //       • early_logout → shift END − requested logout
  //       • late_login  → requested login − shift START
  //     An approved Late Login / Early Logout keeps its short day POOLABLE (§Scenario 1) rather than
  //     a firm half-day shortage (§Scenario 2), but — unlike an Hour Adjustment — it does NOT reduce
  //     the day's required hours. The missed hours are netted ONLY against the month's overtime
  //     surplus; if the month has no surplus to absorb them, they remain a shortage/LOP (a 2h
  //     permission is cut from overtime, never added back as worked). Granted minutes + per-type cap
  //     (Late Login 2h, Early Logout 4h) come from the SAME helpers the overtime deduction uses
  //     (permissionMinutes / maxMinutesFor / deductsOvertime), so the two never drift.
  try {
    const ll = require('./late-login.service');
    const LATE = d365.constructor.entities.lateLogin;
    const { data: els } = await d365.getListOptional(LATE, {
      select: 'hr_date,hr_expectedtime,hr_actualtime,hr_status', optionalSelect: 'hr_requesttype',
      // hr_latelogins.hr_date is a Dataverse STRING column (provision-late-login.js) — the bounds
      // MUST be quoted. An unquoted literal (hr_date ge 2026-12-01) is parsed as an Edm.Date and
      // compared to an Edm.String property → a 400 the loader re-throws → this whole block was
      // silently swallowed by the catch below, so NO approved Early Logout / Late Login was ever
      // read and every approved short day stayed FIRM (the "LEAVE NOT APPLIED" bug). Every other
      // hr_latelogins date query in the codebase quotes this column; this was the lone exception.
      filter: `hr_employeeid eq '${employeeId}' and (hr_requesttype eq 'early_logout' or hr_requesttype eq 'late_login') and hr_date ge '${from}' and hr_date le '${capTo}'`,
    });
    for (const r of (els || [])) {
      if (!ll.deductsOvertime(r)) continue;   // ONLY approved records (auto/manager approved)
      const ds = String(r.hr_date || '').slice(0, 10);
      if (!ds) continue;
      const requestType = String(r.hr_requesttype || 'late_login');
      const mins = ll.permissionMinutes({ requestType, ref: r.hr_expectedtime, time: r.hr_actualtime });
      if (!(mins > 0)) continue;
      const h = round2(Math.min(mins, ll.maxMinutesFor(requestType)) / 60);   // capped (2h late / 4h early)
      if (!(h > 0)) continue;
      const cur = adjMap.get(ds) || { adj: 0, el: 0, late: 0 };
      if (requestType === 'early_logout') cur.el = round2(cur.el + h);
      else cur.late = round2(cur.late + h);
      adjMap.set(ds, cur);
    }
  } catch { /* table/column not provisioned or helper unavailable → no permission reduction */ }

  const firstDate = await firstAttendanceDate(employeeId);
  let effFrom = firstDate && firstDate > from ? firstDate : from;   // clamp to first punch
  // EFFECTIVE DATE: never look at dates before the cutoff, so pre-cutoff days never
  // enter the balance and a pre-cutoff month yields an empty (zero) result.
  const cutoff = policy.attendance.newRulesFrom();
  if (effFrom < cutoff) effFrom = cutoff;
  const graceMin = await resolveGraceMinutes();
  const nowMin = (() => { const [h, mi] = String(time.istHHMM() || '00:00').split(':').map(Number); return (h || 0) * 60 + (mi || 0); })();

  const fd = fullDayExpected();   // 9 (configurable via Company Settings)
  // NOTE: the half-day classification threshold (halfDayMinHours, 5h) decides present-vs-half in
  // attendance.util; it is NOT the firm boundary here. ANY Half Day (worked < fullDayMinHours)
  // with no approved Early-Logout/Hour-Adjustment is firm-deducted (§Scenario 2 below).
  let workingDays = 0, presentDays = 0, presentWorkedHours = 0, halfDays = 0, halfWorkedHours = 0;
  let absentDays = 0, approvedLeaveDays = 0, approvedLeaveHours = 0, approvedAdjustmentHours = 0, adjustedDays = 0;
  // Missing-punch (incomplete) days: tracked SEPARATELY from the OT pool. Confirmed hours cover
  // only their own required (firm shortfall never OT-covered); surplus stays poolable.
  let incompleteDays = 0, incompleteConfirmedHours = 0, incompleteFirmShortageHours = 0, incompleteSurplusHours = 0;
  // Half-Day FIRM days: ANY Half Day (worked < full-day) with NO approved early-logout/
  // hour-adjustment (approved leave already excused the day) → the remaining hours (fd − worked)
  // are a FIRM shortage, never OT-poolable (§Scenario 2). Covers the <5h band and the 5–7h band.
  // Tracked separately (like incomplete) so they are not double-counted.
  let halfDayFirmDays = 0, halfDayFirmWorkedHours = 0, halfDayFirmShortageHours = 0;
  let approvedHourAdjustmentHours = 0, approvedEarlyLogoutHours = 0, approvedLateLoginHours = 0;   // breakdown of the reduction (display)
  const end = new Date(`${capTo}T00:00:00Z`);
  for (let d = new Date(`${effFrom}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const dow = d.getUTCDay();

    // Holiday / Weekly-off → NOT a scheduled working day (excluded from Working Days).
    if (attnCfg.holidays.includes(ds) || attnCfg.weekOffDays.includes(dow)) continue;

    const shift = shiftResolver.forDate(ds);
    const rec = recByDate.get(ds);
    const worked = rec ? computeSession(punchesFromRecord(rec), shift, { graceMinutes: shift.grace, date: ds }) : null;

    // Today, before shift-start + grace, is Pending — not yet a scheduled/countable day.
    if (!worked && ds === today && !gracePassedToday(shift, graceMin, nowMin)) continue;

    // TODAY with an OPEN session (checked in, not yet out) → NOT finalized. Treat it as
    // Pending — exactly like a no-punch today — so a day still in progress never inflates
    // Working Days / Required Hours and never creates a phantom mid-day shortage (§5, §14).
    if (worked && worked.status === 'in_progress' && ds === today) continue;

    workingDays++;   // a scheduled working day (present / half / approved-leave / absent)

    // Approved leave → fully excuses the day's required hours (never worked, never Absent,
    // never LOP — satisfies "approved half-day → 0 LOP"). The Approved-Leave-Days METRIC
    // counts the leave's weight (0.5 for a half-day, 1 for a full day); the required-hours
    // reduction stays a full day so an approved leave never produces a phantom shortage.
    if (leaveMap.has(ds)) { approvedLeaveDays = round2(approvedLeaveDays + (Number(leaveMap.get(ds).weight) || 1)); approvedLeaveHours += fd; continue; }

    if (worked) {
      // ATTENDED: credit ACTUAL punch hours (effective = span − breaks; open sessions
      // count only completed IN→OUT time). The Half Day LABEL never reduces required hours
      // by itself (§7) — a short day only shorts if worked < its ADJUSTED requirement.
      // An approved HOUR ADJUSTMENT reduces THIS day's required hours (capped at a full
      // day) — applied on attended days only, so it is never double-counted with leave
      // (already 0 required) or absent (separate LOP).
      const cur = adjMap.get(ds) || { adj: 0, el: 0, late: 0 };
      // The approved-permission TOTAL (hour-adjustment + Early Logout + Late Login) decides ONLY
      // whether a short day is POOLABLE vs FIRM — any approved permission keeps the day poolable.
      const permissionTotal = round2(cur.adj + cur.el + cur.late);
      // REQUIRED-HOUR REDUCTION: only an approved HOUR ADJUSTMENT reduces this day's required hours
      // (a true "make-up granted" full excuse). An approved Early Logout / Late Login does NOT reduce
      // required — its missed hours are netted ONLY against the month's overtime surplus (hours the
      // employee actually worked beyond requirement on other days). If the month has no surplus to
      // cover them, the gap stays a shortage/LOP. (Per the rule: a 2h permission is cut from
      // overtime, never added back as if worked.) EL/LL therefore keep the day poolable but leave
      // its full required standing.
      const requiredReduction = Math.min(round2(cur.adj), fd);   // hour-adjustment only
      const requiredForDay = Math.max(0, round2(fd - requiredReduction));  // this day's required after an hour-adjustment

      // MISSING-PUNCH (incomplete) day — handled OUTSIDE the OT pool. Its confirmed hours offset
      // only its OWN required; any unmet hours are a FIRM shortage (never covered by OT until an
      // Attendance Correction is approved, which makes the punches even → a normal day). Any
      // surplus (worked beyond required) is genuine OT and still helps the pool.
      if (worked.status === 'incomplete') {
        const confirmed = num(worked.effectiveHours);
        incompleteDays++;
        halfDays++;   // DISPLAY day-count unchanged (incomplete still shows as a 0.5 present day, like before)
        incompleteConfirmedHours = round2(incompleteConfirmedHours + confirmed);
        incompleteFirmShortageHours = round2(incompleteFirmShortageHours + Math.max(0, round2(requiredForDay - confirmed)));
        incompleteSurplusHours = round2(incompleteSurplusHours + Math.max(0, round2(confirmed - requiredForDay)));
        continue;   // never enters the poolable required/worked totals
      }

      // §Scenario 2 — a Half Day (worked < full-day, i.e. < fullDayMinHours) with NO applicable
      // approved permission. Approved leave already excused the day (continue above); any approved
      // permission makes permissionTotal>0 → §Scenario 1 (stays OT-poolable below).
      // Here permissionTotal===0: the remaining hours (fd − worked) are a FIRM shortage the monthly
      // OT pool can NEVER absorb — pulled out of the poolable totals so the same hours are never both
      // pooled and firm-deducted (safeguards 7 & 8). This covers BOTH the below-half-day-threshold
      // band (<5h → employee must apply Half-Day leave) AND the 5–7h band (must apply Late Login /
      // Early Logout): only an approved permission (permissionTotal>0, from an approved Late Login,
      // Early Logout or Hour-Adjustment) keeps a short day poolable; with none, the day is firm.
      if (worked.status === 'half_day' && permissionTotal === 0) {
        const confirmed = num(worked.effectiveHours);
        halfDays++;                                                  // DISPLAY count unchanged
        halfDayFirmDays++;
        halfDayFirmWorkedHours = round2(halfDayFirmWorkedHours + confirmed);
        halfDayFirmShortageHours = round2(halfDayFirmShortageHours + Math.max(0, round2(fd - confirmed)));
        continue;                                                    // excluded from the poolable required/worked totals
      }

      // Only the HOUR-ADJUSTMENT portion reduces Final Required (full excuse). Early Logout / Late
      // Login are tracked for display but do NOT feed approvedAdjustmentHours — they stay poolable
      // so their missed hours can only be covered by the month's overtime surplus (else shortage).
      if (requiredReduction > 0) {
        approvedAdjustmentHours = round2(approvedAdjustmentHours + requiredReduction);   // feeds Final Required (adj only)
        approvedHourAdjustmentHours = round2(approvedHourAdjustmentHours + cur.adj);
      }
      if (permissionTotal > 0) {
        approvedEarlyLogoutHours = round2(approvedEarlyLogoutHours + cur.el);   // display only (netted vs OT, not subtracted from required)
        approvedLateLoginHours = round2(approvedLateLoginHours + cur.late);     // display only
        adjustedDays++;
      }
      if (worked.status === 'present') { presentDays++; presentWorkedHours += num(worked.effectiveHours); }
      else { halfDays++; halfWorkedHours += num(worked.effectiveHours); }   // half_day (≥ hdMin, or with an approved adjustment)
    } else {
      absentDays++;   // scheduled working day, no punch, no approved leave → day-based LOP (separate)
    }
  }

  const summary = computeMonthlySummary({ workingDays, approvedLeaveHours, approvedAdjustmentHours, absentDays, presentWorkedHours, halfWorkedHours, incompleteDays, incompleteSurplusHours, incompleteFirmShortageHours, halfDayFirmDays, halfDayFirmShortageHours, fullDayExpected: fd });
  return {
    year: y, month: m,
    workingDays,
    presentDays, presentWorkedHours: round2(presentWorkedHours),
    // DISPLAY half-day worked hours include the firm (<hdMin, no-permission) half-days too, so
    // reports stay consistent; only the POOLABLE half-day hours were passed to the summary above.
    halfDays, halfWorkedHours: round2(halfWorkedHours + halfDayFirmWorkedHours),
    halfDayFirmDays, halfDayFirmWorkedHours: round2(halfDayFirmWorkedHours), halfDayFirmShortageHours: round2(halfDayFirmShortageHours),
    // Missing-punch days: confirmed hours + FIRM shortfall (not OT-covered) + poolable surplus.
    incompleteDays, incompleteConfirmedHours: round2(incompleteConfirmedHours),
    incompleteSurplusHours: round2(incompleteSurplusHours),
    absentDays, approvedLeaveDays, adjustedDays,
    approvedHourAdjustmentHours: round2(approvedHourAdjustmentHours),
    approvedEarlyLogoutHours: round2(approvedEarlyLogoutHours),
    approvedLateLoginHours: round2(approvedLateLoginHours),
    ...summary,   // baseRequiredHours, approvedLeaveHours, approvedAdjustmentHours (total), finalRequiredHours, totalWorkedHours, monthlyDifference, shortageHours
  };
}

/**
 * Salary deduction for a NEGATIVE monthly balance — EXACT hours × the existing hourly
 * salary rate. READ ONLY: reuses the existing per-day rate (perDaySalary, honouring
 * lopBasis) divided by the configured working-hours-per-day (the same hourly rate the
 * payroll engine uses for overtime). No LOP days; no half/full-day conversion. The
 * payroll engine is NOT modified here.
 * @returns {Promise<{shortageHours:number, hourlyRate:number|null, salaryDeduction:number|null}>}
 */
async function estimateSalaryDeduction({ employeeId, year, month, shortageHours } = {}) {
  const sh = round2(shortageHours);
  if (!(sh > 0)) return { shortageHours: Math.max(0, sh), hourlyRate: 0, salaryDeduction: 0 };
  try {
    const salaryStructure = require('./salary-structure.service');
    const { perDaySalary } = require('./payroll-engine.calc');
    const { rangeCounts } = require('./attendance-summary.util');
    const settings = await require('./payroll-settings.service').getResolved();
    const y = Number(year), m = Number(month);
    const lastDay = new Date(y, m, 0).getDate();
    const asOf = `${y}-${pad2(m)}-${pad2(lastDay)}`;
    const s = await salaryStructure.getActiveStructure(d365, employeeId, asOf);
    if (!s || !(Number(s.gross) > 0)) return { shortageHours: sh, hourlyRate: null, salaryDeduction: null };
    const salaryWorkingDays = rangeCounts(`${y}-${pad2(m)}-01`, asOf).working;
    const perDay = perDaySalary(s.gross, { lopBasis: settings.lopBasis, salaryWorkingDays, calendarDays: lastDay });
    const workingHoursPerDay = Number(settings.workingHoursPerDay) || 8;
    const hourlyRate = workingHoursPerDay > 0 ? round2(perDay / workingHoursPerDay) : 0;
    return { shortageHours: sh, hourlyRate, salaryDeduction: Math.round(sh * hourlyRate) };
  } catch { return { shortageHours: sh, hourlyRate: null, salaryDeduction: null }; }
}

module.exports = { computeMonthlySummary, buildMonthlyBalance, estimateSalaryDeduction, firstAttendanceDate };
