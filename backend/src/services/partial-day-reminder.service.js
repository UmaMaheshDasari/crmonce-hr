/**
 * Daily PARTIAL-DAY reminder scanner.
 *
 * After a day's attendance is finalized, this nudges any employee whose worked time fell short of
 * a full day (a Half Day, i.e. effective hours < fullDayMinHours) WITHOUT the applicable approved
 * application — exactly the days the monthly hour balance firm-deducts (monthly-balance.service
 * §Scenario 2). It mirrors that firm rule so a reminder is sent precisely when a firm deduction
 * would apply:
 *   • below the half-day threshold (<5h) → ask the employee to apply for a HALF-DAY LEAVE;
 *   • the 5–7h band                        → ask for a LATE LOGIN / EARLY LOGOUT request.
 *
 * Safety / correctness (spec Rule 5):
 *   • Not retroactive: only dates on/after the attendance-rules effective date, and only while the
 *     monthly hour balance + hourly shortage deduction are enabled (fail-closed if settings unread).
 *   • Approved application → NO reminder: an approved leave covering the day excuses it, and an
 *     approved Early-Logout / Late-Login / Hour-Adjustment waives the firm treatment (same signals
 *     the balance uses, so the reminder never nags an employee who already has an approved request).
 *   • PENDING is never treated as approved (the queries filter hr_status eq 'approved').
 *   • Duplicate-proof: every send goes through the notification ledger keyed by
 *     employeeId|attendanceDate|type, so a re-run, a multi-day window, or multiple PM2 workers
 *     never re-send; and this runs in the daily scanner, NEVER inside payroll generation.
 *   • Fail-safe for email: a read failure for an employee skips that employee (no email on an
 *     uncertain state) rather than risking a wrong reminder.
 *   • Routing: From HR@, To the employee, CC info@ (same as the other automated reminders).
 *
 * Does NOT compute or change any salary figure — it only sends reminders. The deduction itself is
 * owned by monthly-balance.service + payroll.routes (unchanged here).
 */
const d365 = require('./d365.service');
const { toValue } = require('./picklist');
const ledger = require('./notification-ledger.service');
const policy = require('./company.policy');
const payrollSettings = require('./payroll-settings.service');
const attnCfg = require('./attendance.config');
const { computeSession, punchesFromRecord } = require('./attendance.util');
const shiftHistory = require('./shift-history.service');
const { hrSender, infoSender, mergeCc } = require('./email/sender');
const T = require('./email/templates');
let ecfg; try { ecfg = require('./email/config'); } catch (_) { ecfg = { brand: { appUrl: '' } }; }
let time; try { time = require('./time.util'); } catch (_) { time = null; }

const EMP = d365.constructor.entities.employee;
const ATT = d365.constructor.entities.attendance;
const LEAVE = d365.constructor.entities.leave;
const ATT_SELECT = 'hr_hrattendanceid,hr_date,hr_intime,hr_outtime,hr_allpunches,hr_punchcount,_hr_hremployee_value';

const TYPE = { halfDayLeave: 'HALFDAY_LEAVE_REMINDER', lateEarly: 'LATE_EARLY_REMINDER' };
const MAX_SCAN_WINDOW = 31;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (v) => String(v ?? '').replace(/'/g, "''");
const ds10 = (v) => String(v ?? '').slice(0, 10);
const filled = (v) => v !== undefined && v !== null && String(v).trim() !== '';
const appUrl = (ecfg && ecfg.brand && ecfg.brand.appUrl) || '';
function todayDs() { try { return time?.istDateStr ? ds10(time.istDateStr()) : new Date().toISOString().slice(0, 10); } catch { return new Date().toISOString().slice(0, 10); } }
function addDays(dateStr, days) { const d = new Date(`${ds10(dateStr)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + Number(days)); return d.toISOString().slice(0, 10); }

/** Decimal hours → a human label, e.g. 6.37 → "6h 22m", 9 → "9h". PURE. */
function hoursLabel(h) {
  const n = Math.max(0, Number(h) || 0);
  let hh = Math.floor(n + 1e-9);
  let mm = Math.round((n - hh) * 60);
  if (mm === 60) { hh += 1; mm = 0; }
  return mm ? `${hh}h ${mm}m` : `${hh}h`;
}

/**
 * Decide the reminder (if any) for ONE finalized day. PURE — mirrors the firm-shortage rule in
 * monthly-balance so a reminder fires exactly when a firm deduction would:
 *   - not a Half Day (absent / present ≥ full / incomplete / in-progress) → no reminder
 *   - approved leave covers the day                                       → excused → no reminder
 *   - approved Early-Logout / Late-Login / Hour-Adjustment (hours > 0)     → poolable → no reminder
 *   - else FIRM → remind: worked < halfDayMinHours → Half-Day leave ; else (5–7h) → Late/Early
 * @returns {null | { band:'below5'|'between5and7', reminderType:string, workedHours:number, shortageHours:number }}
 */
function classifyPartialDay({ status, effectiveHours, hasApprovedLeave, approvedAdjustmentHours, fullDayExpected = 9, halfDayMinHours = 5 } = {}) {
  if (status !== 'half_day') return null;                         // only sub-full-day worked days (< fullDayMinHours)
  if (hasApprovedLeave) return null;                             // approved leave excuses the day
  if (Number(approvedAdjustmentHours) > 0) return null;          // approved Early-Logout / Hour-Adjustment → poolable
  const worked = Math.max(0, Number(effectiveHours) || 0);
  const shortageHours = Math.max(0, round2(Number(fullDayExpected) - worked));
  const band = worked < Number(halfDayMinHours) ? 'below5' : 'between5and7';
  return { band, reminderType: band === 'below5' ? TYPE.halfDayLeave : TYPE.lateEarly, workedHours: round2(worked), shortageHours };
}

async function activeEmployees() {
  try {
    const { data } = await d365.getListOptional(EMP, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_email',
      optionalSelect: 'hr_shiftname,hr_shiftstarttime,hr_shiftendtime,hr_status',
      top: 5000, orderby: 'hr_hremployee1 asc',
    });
    const rows = data || [];
    const activeVal = (() => { try { return toValue('hr_employee_status', 'active'); } catch { return null; } })();
    return rows.filter((e) => e.hr_status == null || activeVal == null || e.hr_status === activeVal);
  } catch (e) { global.logger?.error?.(`[partial-day-reminder] employee fetch failed: ${e.message}`); return []; }
}

async function attendanceRecordFor(employeeId, ds) {
  const { data } = await d365.getList(ATT, { select: ATT_SELECT, filter: `_hr_hremployee_value eq '${esc(employeeId)}' and hr_date eq ${ds}`, top: 1 });
  return (data && data[0]) || null;
}

/** Any APPROVED leave whose [from,to] span covers ds. Throws on read failure (caller fails safe). */
async function approvedLeaveCovers(employeeId, ds) {
  const { data } = await d365.getListOptional(LEAVE, {
    select: 'hr_fromdate,hr_todate,hr_status', optionalSelect: 'hr_halfday',
    filter: `_hr_hremployee_value eq '${esc(employeeId)}' and hr_status eq ${toValue('hr_leave_status', 'approved')}`,
  });
  return (data || []).some((l) => { const f = ds10(l.hr_fromdate), t = ds10(l.hr_todate); return f && t && f <= ds && ds <= t; });
}

/** Sum of APPROVED permission/adjustment hours on ds — the signals that waive firm treatment.
 *  Mirrors monthly-balance.service EXACTLY (single source) so the reminder fires precisely when a
 *  firm deduction would. Reads BOTH:
 *   (a) LEGACY attendance-requests (hr_attendancerequests, hour_adjustment / early_logout), and
 *   (b) the CURRENT self-service permission table (hr_latelogins, early_logout + late_login) — where
 *       the Late Login / Early Logout features actually store requests. Without (b) a real approved
 *       Early Logout was invisible here and the reminder was sent anyway (the reported bug). Granted
 *       minutes + per-type cap come from the SAME helpers the overtime deduction uses. Throws on failure
 *       (the caller fails safe — an uncertain state skips the employee rather than sending a wrong email). */
async function approvedAdjustmentHoursFor(employeeId, ds) {
  let h = 0;
  // (a) legacy attendance-request path
  const REQ = d365.constructor.entities.attendanceRequest;
  const { data } = await d365.getListOptional(REQ, {
    select: 'hr_attendancedate,hr_punchtype,hr_status', optionalSelect: 'hr_adjustmenthours',
    filter: `hr_employeeid eq '${esc(employeeId)}' and hr_status eq 'approved' and (hr_punchtype eq 'hour_adjustment' or hr_punchtype eq 'early_logout')`,
  });
  for (const a of (data || [])) { if (ds10(a.hr_attendancedate) === ds) h += Number(a.hr_adjustmenthours) || 0; }

  // (b) current self-service permission path (hr_latelogins) — approved Early Logout + Late Login.
  try {
    const ll = require('./late-login.service');
    const LATE = d365.constructor.entities.lateLogin;
    const { data: els } = await d365.getListOptional(LATE, {
      select: 'hr_date,hr_expectedtime,hr_actualtime,hr_status', optionalSelect: 'hr_requesttype',
      filter: `hr_employeeid eq '${esc(employeeId)}' and (hr_requesttype eq 'early_logout' or hr_requesttype eq 'late_login') and hr_date eq ${ds}`,
    });
    for (const r of (els || [])) {
      if (!ll.deductsOvertime(r)) continue;                       // ONLY approved (auto/manager approved)
      if (ds10(r.hr_date) !== ds) continue;
      const requestType = String(r.hr_requesttype || 'late_login');
      const mins = ll.permissionMinutes({ requestType, ref: r.hr_expectedtime, time: r.hr_actualtime });
      if (!(mins > 0)) continue;
      h += Math.min(mins, ll.maxMinutesFor(requestType)) / 60;    // capped (2h late / 4h early)
    }
  } catch { /* table/column not provisioned or helper unavailable → legacy sum only */ }

  return round2(h);
}

/** Feature gate: firm deductions (and therefore these reminders) apply only on/after the rules
 *  effective date, and only while the monthly hour balance + hourly shortage deduction are on.
 *  FAIL-CLOSED on a settings read error (no reminders when configuration is unknown). */
async function featureActive(ds) {
  try {
    const s = await payrollSettings.getResolved();
    const rules = (s && s.attendanceRules) || {};
    const eff = rules.effectiveDate || policy.attendance.newRulesFrom();
    if (ds < ds10(eff)) return false;
    if (rules.enableMonthlyHourBalance === false) return false;
    if (rules.enableHourlyShortageDeduction === false) return false;
    return true;
  } catch { return false; }
}

async function sendReminder({ emp, ds, decision, fullDayExpected }) {
  const email = emp.hr_email;
  const from = hrSender();
  const cc = mergeCc([infoSender()], { excludeTo: [email], from });   // §E: CC info@, never the employee / sender
  const tmpl = decision.band === 'below5' ? T.partialDayHalfDayLeaveReminder : T.partialDayLateEarlyReminder;
  const { subject, html } = tmpl({
    employeeName: emp.hr_hremployee1, date: ds,
    workedLabel: hoursLabel(decision.workedHours),
    shortageLabel: hoursLabel(decision.shortageHours),
    expectedLabel: hoursLabel(fullDayExpected),
    portalUrl: appUrl ? `${appUrl}/attendance` : '',
  });
  return ledger.sendOnce({ employeeId: emp.hr_hremployeeid, date: ds, type: decision.reminderType, to: email, cc, subject, html, from, entity: 'partial_day_reminder' });
}

/**
 * Scan ONE finalized date for all active employees and send the appropriate reminder for each
 * firm partial day without an approved application. Idempotent (ledger-deduped). Side-effect-free
 * for pre-effective / feature-off dates and for holidays / weekly-offs.
 */
async function scanDate(dateStr, { employees, fullDayExpected, halfDayMinHours } = {}) {
  const ds = ds10(dateStr);
  const summary = { date: ds, scanned: 0, halfDayLeave: 0, lateEarly: 0, excusedLeave: 0, waivedAdjustment: 0, notPartial: 0, noPunch: 0, skippedNoEmail: 0, sent: 0, held: 0, errors: 0 };
  if (!(await featureActive(ds))) { summary.skipped = 'inactive'; return summary; }
  const dow = new Date(`${ds}T00:00:00Z`).getUTCDay();
  if (attnCfg.holidays.includes(ds) || attnCfg.weekOffDays.includes(dow)) { summary.skipped = 'non_working'; return summary; }

  const fd = fullDayExpected != null ? fullDayExpected : policy.attendance.fullDayExpectedHours();
  const hdMin = halfDayMinHours != null ? halfDayMinHours : policy.attendance.halfDayMinHours();
  const emps = employees || await activeEmployees();
  for (const emp of emps) {
    summary.scanned++;
    try {
      const employeeId = emp.hr_hremployeeid;
      const record = await attendanceRecordFor(employeeId, ds).catch(() => null);
      if (!record) { summary.noPunch++; continue; }
      const shift = await shiftHistory.resolveShiftForDate(employeeId, ds, emp).catch(() => null);
      const worked = computeSession(punchesFromRecord(record), shift, { graceMinutes: shift && shift.grace, date: ds });
      if (!worked || worked.status === 'in_progress') { summary.noPunch++; continue; }
      if (worked.status !== 'half_day') { summary.notPartial++; continue; }   // present/absent/incomplete are not our concern

      // A read failure here THROWS → caught below → employee skipped (no email on uncertain state).
      const hasApprovedLeave = await approvedLeaveCovers(employeeId, ds);
      const approvedAdjustmentHours = await approvedAdjustmentHoursFor(employeeId, ds);
      const decision = classifyPartialDay({ status: worked.status, effectiveHours: worked.effectiveHours, hasApprovedLeave, approvedAdjustmentHours, fullDayExpected: fd, halfDayMinHours: hdMin });
      if (!decision) { if (hasApprovedLeave) summary.excusedLeave++; else summary.waivedAdjustment++; continue; }

      if (!filled(emp.hr_email)) { summary.skippedNoEmail++; continue; }
      const r = await sendReminder({ emp, ds, decision, fullDayExpected: fd });
      if (r && r.sent) { summary.sent++; if (decision.band === 'below5') summary.halfDayLeave++; else summary.lateEarly++; }
      else if (r && r.skipped) { summary.held++; }
    } catch (e) { summary.errors++; global.logger?.warn?.(`[partial-day-reminder] ${ds} ${emp.hr_hremployeeid}: ${e.message}`); }
  }
  return summary;
}

function resolveWindow(days) {
  const raw = Number(days != null ? days : process.env.PARTIAL_DAY_REMINDER_SCAN_DAYS);
  if (!Number.isFinite(raw)) return 3;                                       // unset / invalid → safe default
  return Math.min(MAX_SCAN_WINDOW, Math.max(1, Math.trunc(raw)));            // clamp to [1, 31]
}

/**
 * Daily entry point (scheduler). Scans a short window of recently-FINALIZED days (default the
 * last 3 ending YESTERDAY — today is not finalized), each idempotently so a late-finalized day
 * or a missed tick still reminds exactly once. `endDate` defaults to yesterday (company TZ).
 */
async function runDaily({ endDate, days } = {}) {
  const end = ds10(endDate || addDays(todayDs(), -1));
  const window = resolveWindow(days);
  const emps = await activeEmployees();
  const results = [];
  for (let i = window - 1; i >= 0; i--) results.push(await scanDate(addDays(end, -i), { employees: emps }));
  return { window, endDate: end, results };
}

module.exports = {
  scanDate, runDaily, classifyPartialDay, hoursLabel, resolveWindow,
  activeEmployees, approvedLeaveCovers, approvedAdjustmentHoursFor, featureActive,
  TYPE, MAX_SCAN_WINDOW,
};
