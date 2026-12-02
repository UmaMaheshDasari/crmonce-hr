/**
 * Attendance-based salary deduction — data gathering (I/O) for one employee + month.
 *
 * Reuses the existing daily engine (computeSession), shift history, approved-leave expansion,
 * the Attendance-Request grant map (hour_adjustment / early_logout), and adds the approved
 * Late Login / Early Logout regularization lookup that gates the extra-hours offset. The pure
 * math lives in attendance-deduction.calc.js. Approved-only everywhere (pending/rejected never
 * qualify). Effective-date aware: pre-cutoff (pre-2026-08-01) days never enter this calc.
 *
 * NOTE: this does NOT change monthly-balance.service.js (dashboard / attendance hour-balance
 * displays), payroll-engine.calc.js, or overtime — it is an isolated payroll-generation input.
 */
const d365 = require('./d365.service');
const attnCfg = require('./attendance.config');
const policy = require('./company.policy');
const time = require('./time.util');
const { toValue } = require('./picklist');
const { computeSession, punchesFromRecord } = require('./attendance.util');
const { expandLeaveDays, gracePassedToday } = require('./attendance-summary.util');
const { computeAttendanceDeduction } = require('./attendance-deduction.calc');

const ATT = d365.constructor.entities.attendance;
const LEAVE = d365.constructor.entities.leave;
const LATE = d365.constructor.entities.lateLogin;
const pad2 = (n) => String(n).padStart(2, '0');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toMin = (h) => Math.round((Number(h) || 0) * 60);

// A regularization counts as APPROVED when its status is any of these (manager/HR/auto paths).
const APPROVED_REG = new Set(['approved', 'auto_approved', 'manager_approved', 'completed']);
// Only Late Login / Early Logout request types gate the extra-hours offset.
const REG_TYPES = new Set(['late_login', 'early_logout']);

async function resolveGraceMinutes() {
  try { return (await require('./payroll-settings.service').getResolved()).lateLogin.graceMinutes; }
  catch { return 15; }
}

/** Approved Late Login / Early Logout regularization dates for the month → Set('YYYY-MM-DD'). */
async function approvedRegularizationDates(employeeId, from, to) {
  const dates = new Set();
  try {
    const { data } = await d365.getListOptional(LATE, {
      select: 'hr_lateloginid,hr_date,hr_status',
      optionalSelect: 'hr_requesttype',
      filter: `hr_employeeid eq '${employeeId}' and hr_date ge '${from}' and hr_date le '${to}'`,
      top: 500,
    });
    for (const r of data || []) {
      const ds = String(r.hr_date || '').slice(0, 10);
      const type = r.hr_requesttype || 'late_login';   // legacy null rows are Late Login
      if (ds && REG_TYPES.has(type) && APPROVED_REG.has(String(r.hr_status || '').toLowerCase())) dates.add(ds);
    }
  } catch { /* table/column not provisioned → no eligible regularizations */ }
  return dates;
}

/** Approved Attendance-Request grants (hour_adjustment / early_logout) → Map(date → granted minutes). */
async function grantedAdjustmentMinutes(employeeId, fullDayMin) {
  const map = new Map();
  try {
    const REQ = d365.constructor.entities.attendanceRequest;
    const { data } = await d365.getListOptional(REQ, {
      select: 'hr_attendancedate,hr_punchtype,hr_status', optionalSelect: 'hr_adjustmenthours',
      filter: `hr_employeeid eq '${employeeId}' and hr_status eq 'approved' and (hr_punchtype eq 'hour_adjustment' or hr_punchtype eq 'early_logout')`,
    });
    for (const a of data || []) {
      const ds = String(a.hr_attendancedate || '').slice(0, 10);
      const mins = toMin(a.hr_adjustmenthours);
      if (!ds || !(mins > 0)) continue;
      // Cap the day's granted minutes at a full day; sum multiple grants but never beyond it.
      map.set(ds, Math.min(fullDayMin, (map.get(ds) || 0) + mins));
    }
  } catch { /* not provisioned → no grants */ }
  return map;
}

/**
 * Build one employee's attendance-based deduction for a month.
 * @param {object} p { employeeId, year, month, monthlyGross, salaryWorkingDays, deductionHoursPerDay?, enabled? }
 * @returns the computeAttendanceDeduction() breakdown + { year, month }.
 */
async function buildAttendanceDeduction({ employeeId, year, month, monthlyGross, salaryWorkingDays, deductionHoursPerDay = 9, enabled = true } = {}) {
  const y = Number(year), m = Number(month);
  const mm = pad2(m);
  const from = `${y}-${mm}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const monthEnd = `${y}-${mm}-${pad2(lastDay)}`;
  const today = time.istDateStr();
  const capTo = today < monthEnd ? today : monthEnd;     // never count future days

  const fullDayHours = policy.attendance.fullDayExpectedHours();   // 9 (configurable)
  const fullDayMin = toMin(fullDayHours);

  // Attendance records → by date.
  const { data: recs } = await d365.getList(ATT, {
    select: 'hr_hrattendanceid,hr_date,hr_intime,hr_outtime,hr_allpunches,hr_punchcount',
    filter: `_hr_hremployee_value eq '${employeeId}' and hr_date ge ${from} and hr_date le ${capTo}`,
    orderby: 'hr_date asc',
  }).catch(() => ({ data: [] }));
  const recByDate = new Map((recs || []).map((r) => [String(r.hr_date).slice(0, 10), r]));

  const shiftResolver = await require('./shift-history.service').shiftResolverFor(employeeId);

  // Approved leave working-dates (holiday/week-off excluded, multi-day expanded, half=0.5).
  const { data: leaves } = await d365.getListOptional(LEAVE, {
    select: 'hr_days,hr_fromdate,hr_todate,hr_status', optionalSelect: 'hr_halfday',
    filter: `_hr_hremployee_value eq '${employeeId}' and hr_status eq ${toValue('hr_leave_status', 'approved')}`,
  }).catch(() => ({ data: [] }));
  const leaveMap = expandLeaveDays(
    (leaves || []).map((l) => ({ employeeId, fromDate: l.hr_fromdate, toDate: l.hr_todate, status: 'approved', halfDay: l.hr_halfday === 'true' })),
    from, capTo,
  ).get(employeeId) || new Map();

  const grantMap = await grantedAdjustmentMinutes(employeeId, fullDayMin);
  const regDates = await approvedRegularizationDates(employeeId, from, capTo);

  // First-ever punch clamp + effective-date cutoff (pre-cutoff never enters the calc).
  let firstDate = from;
  try {
    const { data } = await d365.getList(ATT, { select: 'hr_date', filter: `_hr_hremployee_value eq '${employeeId}'`, orderby: 'hr_date asc', top: 1 });
    if (data && data[0]) firstDate = String(data[0].hr_date).slice(0, 10);
  } catch { /* keep month start */ }
  let effFrom = firstDate > from ? firstDate : from;
  const cutoff = policy.attendance.newRulesFrom();
  if (effFrom < cutoff) effFrom = cutoff;

  const graceMin = await resolveGraceMinutes();
  const nowMin = (() => { const [h, mi] = String(time.istHHMM() || '00:00').split(':').map(Number); return (h || 0) * 60 + (mi || 0); })();

  const days = [];
  const end = new Date(`${capTo}T00:00:00Z`);
  for (let d = new Date(`${effFrom}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const dow = d.getUTCDay();
    if (attnCfg.holidays.includes(ds) || attnCfg.weekOffDays.includes(dow)) continue;   // not a scheduled working day

    const shift = shiftResolver.forDate(ds);
    const rec = recByDate.get(ds);
    const worked = rec ? computeSession(punchesFromRecord(rec), shift, { graceMinutes: shift.grace, date: ds }) : null;

    // Today before (shift start + grace), or an open in-progress session today → Pending, not counted.
    if (!worked && ds === today && !gracePassedToday(shift, graceMin, nowMin)) continue;
    if (worked && worked.status === 'in_progress' && ds === today) continue;

    const grantMin = grantMap.get(ds) || 0;
    const eligible = regDates.has(ds);
    const lv = leaveMap.get(ds);
    const leaveFull = !!lv && Number(lv.weight) >= 1;
    const leaveHalf = !!lv && Number(lv.weight) > 0 && Number(lv.weight) < 1;
    const leaveMin = leaveFull ? fullDayMin : (leaveHalf ? Math.round(fullDayMin / 2) : 0);

    if (leaveFull) { days.push({ date: ds, required: fullDayMin, leaveFull: true, leaveMin, workedMin: 0 }); continue; }

    if (!worked) {
      // No punch. A half-day leave excuses its half; the remaining half is an (unauthorized)
      // absence → firm, always deducted. No leave at all → unauthorized FULL-day absence.
      if (leaveHalf) days.push({ date: ds, required: fullDayMin, leaveHalf: true, leaveMin, workedMin: 0, firmMin: Math.max(0, fullDayMin - leaveMin) });
      else days.push({ date: ds, required: fullDayMin, absent: true, workedMin: 0 });
      continue;
    }

    const workedMin = Math.round((Number(worked.effectiveHours) || 0) * 60);
    if (worked.status === 'incomplete') {
      // Missing-punch day: confirmed hours cover their own required; the rest is a FIRM shortage
      // (never offset). Surplus is genuine extra for the pool. Late/early are NOT separately
      // charged here (the day is already a firm-shortage category — no double count).
      const reqForDay = Math.max(0, fullDayMin - grantMin);
      days.push({
        date: ds, required: fullDayMin, workedMin, grantMin,
        firmMin: Math.max(0, reqForDay - workedMin),
        extraMin: Math.max(0, workedMin - reqForDay),
        eligible,
      });
      continue;
    }

    // Completed present / half day: shortage = grace-adjusted late + early (from computeSession),
    // reduced by the grant in the calc; extra = worked beyond a full day (grant NOT re-counted).
    days.push({
      date: ds, required: fullDayMin,
      leaveHalf, leaveMin,
      workedMin,
      lateMin: Math.max(0, Math.round(Number(worked.lateArrivalMin) || 0)),
      earlyMin: Math.max(0, Math.round(Number(worked.earlyDepartureMin) || 0)),
      grantMin,
      eligible,
      extraMin: Math.max(0, workedMin - fullDayMin),
    });
  }

  const result = computeAttendanceDeduction({
    days,
    salary: { monthlyGross, salaryWorkingDays, deductionHoursPerDay },
    opts: { enabled },
  });
  return { ...result, year: y, month: m };
}

module.exports = { buildAttendanceDeduction, approvedRegularizationDates, grantedAdjustmentMinutes, APPROVED_REG, REG_TYPES };
