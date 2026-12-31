/**
 * Late Login requests (and, future-ready, other self-service request types via
 * hr_requesttype: Early Logout / WFH / Permission / On Duty / Client Visit /
 * Business Travel — the same table + API serve all of them).
 *
 * An employee submits a Late Login (Date, Expected/Actual login time, Reason,
 * Remarks, optional Attachment). Two-step approval: reporting manager → HR (unless
 * settings disable approval, then it is auto-approved). Attendance stays Present
 * and NO leave/salary is deducted — this is purely a record (a future payroll
 * penalty hook exists in settings but is off by default).
 */
const d365 = require('./d365.service');
const payrollSettings = require('./payroll-settings.service');
const { toValue } = require('./picklist');
const requestNotify = require('./request-notify.service');       // getApprovers() → HR recipients (reused)
const { punchesFromRecord } = require('./attendance.util');       // check-in verification
const { hrSender, infoSender, mergeCc } = require('./email/sender');   // §C/§E: ALL Late Login mail FROM HR, CC info@
const ledger = require('./notification-ledger.service');          // one-email idempotency (reused)
const time = require('./time.util');                             // company-timezone (IST) "today"
const T = require('./email/templates');                          // shared HTML email templates
const PP = require('./permission-policy.service');                // monthly tier policy + CL debit
const { withKeyLock } = require('./concurrency.util');            // process-local per-event serialisation
let notif; try { notif = require('./notification.service'); } catch (_) { notif = null; }
let activity; try { activity = require('./activity.service'); } catch (_) { activity = null; }

const LATE = d365.constructor.entities.lateLogin;
const EMP = d365.constructor.entities.employee;
const ATT = d365.constructor.entities.attendance;
const ATT_PUNCH_SELECT = 'hr_hrattendanceid,hr_date,hr_allpunches,hr_intime,hr_outtime,hr_punchcount,_hr_hremployee_value';

const audit = (p) => { try { activity?.record?.(p); } catch (_) {} };
const notifyUser = (id, ev, p) => { try { notif?.notifyUser?.(id, ev, p); } catch (_) {} };
const broadcast = (ev, p) => { try { notif?.broadcast?.(ev, p); } catch (_) {} };
const esc = (v) => String(v ?? '').replace(/'/g, "''");
const today = () => time.istDateStr();   // "today" in the company timezone (Asia/Kolkata), not raw UTC
const addDays = (dateStr, days) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + Number(days)); return d.toISOString().slice(0, 10); };

// New columns (requestType/attachmentId/ip) are optional so reads degrade until provisioned.
const SELECT_BASE = 'hr_lateloginid,hr_employeeid,hr_employeename,hr_date,hr_month,hr_expectedtime,hr_actualtime,hr_reason,hr_remarks,hr_status,hr_managerstatus,hr_approvedby,hr_approveddate,hr_createdby,createdon';
const SELECT_OPT = 'hr_requesttype,hr_attachmentid,hr_ip';

const shape = (r) => ({
  id: r.hr_lateloginid,
  employeeId: r.hr_employeeid,
  employeeName: r.hr_employeename || '',
  date: r.hr_date || '',
  month: r.hr_month || '',
  expectedTime: r.hr_expectedtime || '',
  actualTime: r.hr_actualtime || '',
  reason: r.hr_reason || '',
  remarks: r.hr_remarks || '',
  status: r.hr_status || 'pending',
  managerStatus: r.hr_managerstatus || 'pending',
  approvedBy: r.hr_approvedby || '',
  approvedDate: r.hr_approveddate || '',
  createdBy: r.hr_createdby || '',
  requestType: r.hr_requesttype || 'late_login',
  attachmentId: r.hr_attachmentid || '',
  ip: r.hr_ip || '',
  createdOn: r.createdon,
});

async function getRaw(id) {
  const r = await d365.getByIdOptional(LATE, id, { select: SELECT_BASE, optionalSelect: SELECT_OPT });
  return r;
}

// OData clause for the request-type filter. Legacy Late Login rows created before hr_requesttype
// was populated have a NULL type; they ARE late-login records (the table only ever held those),
// so a late_login query must INCLUDE null-typed rows — otherwise those rows silently disappear
// from the list/counts. Early Logout stays strict (eq) so null-typed legacy rows never leak into
// it. Returns null when no type filter applies.
const typeClause = (requestType) => {
  if (!requestType) return null;
  if (requestType === 'late_login') return `(hr_requesttype eq 'late_login' or hr_requesttype eq null)`;
  return `hr_requesttype eq '${esc(requestType)}'`;
};

async function list({ employeeId, month, status, requestType, from, to } = {}) {
  const filters = [];
  // Portal shows ACTIVE records only — a record deactivated in CRM (Dataverse statecode
  // Inactive = 1) must never appear in the Late Login / Early Logout lists.
  filters.push('statecode eq 0');
  if (employeeId) filters.push(`hr_employeeid eq '${esc(employeeId)}'`);
  if (month) filters.push(`hr_month eq '${esc(month)}'`);
  if (status) filters.push(`hr_status eq '${esc(status)}'`);
  const tc = typeClause(requestType);
  if (tc) filters.push(tc);
  if (from) filters.push(`hr_date ge '${esc(from)}'`);
  if (to) filters.push(`hr_date le '${esc(to)}'`);
  const { data } = await d365.getListOptional(LATE, { select: SELECT_BASE, optionalSelect: SELECT_OPT, filter: filters.join(' and ') || undefined, orderby: 'createdon desc', top: 5000 });
  return (data || []).map(shape);
}

async function policy() {
  // Late Login is an INFORMATION record — FUTURE requests are ALWAYS allowed (an
  // employee can flag they will be late), regardless of the generic allow-future
  // setting. Everything else (limit, backdated window, timezone) comes from settings.
  try { return { ...(await payrollSettings.getResolved()).lateLogin, allowFuture: true }; }
  catch { return { graceMinutes: 15, maxPerMonth: 3, backdatedDays: 30, allowFuture: true, approvalRequired: false, attendanceMode: 'late_present', penaltyEnabled: false }; }
}

/** How many active requests (of this type) the employee already has this month. */
async function monthlyCount(employeeId, month, requestType) {
  try {
    const tc = typeClause(requestType);
    const typeFilter = tc ? ` and ${tc}` : '';
    const { data } = await d365.getList(LATE, {
      select: 'hr_lateloginid,hr_status',
      filter: `hr_employeeid eq '${esc(employeeId)}' and hr_month eq '${esc(month)}'${typeFilter}`, top: 200,
    });
    return (data || []).filter(r => !['rejected', 'cancelled'].includes(r.hr_status)).length;
  } catch { return 0; }
}

/** QUALIFYING events this month for a type (drives the monthly tier; a rejected 3rd request
 *  and cancellations never count — spec §2). */
async function qualifyingCount(employeeId, month, requestType) {
  try {
    const tc = typeClause(requestType);
    const typeFilter = tc ? ` and ${tc}` : '';
    const { data } = await d365.getList(LATE, {
      select: 'hr_lateloginid,hr_status',
      filter: `hr_employeeid eq '${esc(employeeId)}' and hr_month eq '${esc(month)}'${typeFilter}`, top: 200,
    });
    return (data || []).filter(r => PP.isQualifying(r.hr_status)).length;
  } catch { return 0; }
}

/** Monthly usage snapshot for the UI/policy route: qualifying count + remaining auto permissions.
 *  Late Login auto-approves the first `lateLoginAutoApprovals` (default 3) qualifying events each
 *  month (manual AND punch-only, one combined sequence); Early Logout has no auto allowance when
 *  approval is required (every one goes to HR). `used` is the combined qualifying count. */
async function monthlyUsage(employeeId, month, requestType) {
  const used = await qualifyingCount(employeeId, month, requestType);
  const autoApprovals = requestType === 'early_logout'
    ? (PP.POLICY.requireApproval ? 0 : Number(PP.POLICY.lateLoginAutoApprovals) || 3)
    : (Number(PP.POLICY.lateLoginAutoApprovals) || 3);
  return {
    used,
    autoApprovals,
    autoRemaining: Math.max(0, autoApprovals - used),
    managerApprovalAt: autoApprovals + 1,
    clPerEvent: PP.POLICY.clPerEvent,
    effectiveFrom: PP.POLICY.effectiveFrom,
  };
}

// ── email helpers (best-effort; never throw / block) ──────────────────────────
async function getEmployee(id) { try { return await d365.getByIdOptional(EMP, id, { select: 'hr_email,hr_hremployee1,hr_department', optionalSelect: '_hr_manager_value,hr_employeeid,hr_etimecode' }); } catch { return null; } }
// The employee's reporting-manager email (for policy approval notifications). '' if none.
// Note: this HRMS has no distinct "manager" login role — HR/Admin perform approvals — so the
// manager is notified for awareness while the authorized decision is made via the approve/
// reject endpoints (latelogin.approve / earlylogout.approve permissions). Best-effort.
async function managerEmailFor(employeeId) {
  try {
    const emp = await getEmployee(employeeId);
    const mid = emp?._hr_manager_value;
    if (!mid) return '';
    const mgr = await d365.getByIdOptional(EMP, mid, { select: 'hr_email' });
    return mgr?.hr_email || '';
  } catch { return ''; }
}

/** The employee's SHIFT START ("HH:MM") — the SAME source of truth Attendance uses
 *  (attendance.config.resolveEmployeeShift). Never a hardcoded 09:00; when no shift is
 *  configured it falls back to the configured default shift. '' only on a lookup error. */
async function resolveShiftStart(employeeId, date) {
  try {
    const emp = await d365.getByIdOptional(EMP, employeeId, { select: 'hr_hremployeeid', optionalSelect: 'hr_shiftname,hr_shiftstarttime,hr_shiftendtime' });
    // When a date is given, use the shift EFFECTIVE on that date (history-aware) so a
    // backdated Late Login is measured against the shift the employee actually worked;
    // the just-fetched employee record is the fallback when there is no history.
    if (date) {
      const s = await require('./shift-history.service').resolveShiftForDate(employeeId, String(date).slice(0, 10), emp);
      return s?.start || '';
    }
    const attnCfg = require('./attendance.config');
    return attnCfg.resolveEmployeeShift(emp?.hr_shiftname, emp?.hr_shiftstarttime, emp?.hr_shiftendtime)?.start || '';
  } catch { return ''; }
}

/** The employee's full shift WINDOW { start, end } ("HH:MM") effective on `date` — the
 *  SAME source Attendance/Late Login use (history-aware, with the configured default as
 *  fallback). Both '' only on a lookup error. Early Logout measures "early by" against the
 *  shift END, so it needs the end; Late Login uses start. One lookup serves both. */
async function resolveShiftWindow(employeeId, date) {
  try {
    const emp = await d365.getByIdOptional(EMP, employeeId, { select: 'hr_hremployeeid', optionalSelect: 'hr_shiftname,hr_shiftstarttime,hr_shiftendtime' });
    if (date) {
      const s = await require('./shift-history.service').resolveShiftForDate(employeeId, String(date).slice(0, 10), emp);
      return { start: s?.start || '', end: s?.end || '' };
    }
    const attnCfg = require('./attendance.config');
    const s = attnCfg.resolveEmployeeShift(emp?.hr_shiftname, emp?.hr_shiftstarttime, emp?.hr_shiftendtime);
    return { start: s?.start || '', end: s?.end || '' };
  } catch { return { start: '', end: '' }; }
}
/** The employee's SHIFT END ("HH:MM") — the reference point for Early Logout. */
async function resolveShiftEnd(employeeId, date) { return (await resolveShiftWindow(employeeId, date)).end; }
async function hrEmails() {
  try {
    const { data } = await d365.getList(EMP, {
      select: 'hr_email',
      filter: `(hr_role eq ${toValue('hr_role', 'super_admin')} or hr_role eq ${toValue('hr_role', 'hr_manager')}) and hr_status eq ${toValue('hr_employee_status', 'active')}`,
    });
    return (data || []).map(e => e.hr_email).filter(Boolean);
  } catch { return []; }
}

const REQ_LABEL = { late_login: 'Late Login', early_logout: 'Early Logout', wfh: 'Work From Home', permission: 'Permission', on_duty: 'On Duty', client_visit: 'Client Visit', travel: 'Business Travel' };

// "Late By" from the submitted Expected vs Actual login times (minutes). null when a
// time is unparseable (then we DON'T suppress the email — fail open to sending).
const toMin = (hhmm) => { const m = String(hhmm || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
function lateByMinutes(expectedTime, actualTime) {
  const e = toMin(expectedTime), a = toMin(actualTime);
  if (e == null || a == null) return null;
  return a - e;   // >0 = late, <=0 = on time / early
}

// ── Permission window (spec: Late Login AND Early Logout) ─────────────────────
// Each type has its OWN cap; within it → allowed, beyond it → blocked (apply for
// leave instead). Enforced server-side here (never rely on the UI); the UI mirrors it.
//   • Late Login  : up to and INCLUDING 2 hours.
//   • Early Logout: up to and INCLUDING 4 hours; beyond 4h → apply a HALF-DAY leave.
const MAX_PERMISSION_MINUTES = 120;          // Late Login cap (2h)
const EARLY_LOGOUT_MAX_MINUTES = 240;        // Early Logout cap (4h)
const LIMIT_MESSAGE = 'Permission is allowed only up to 2 hours. Please apply for leave for a longer duration.';
const EARLY_LIMIT_MESSAGE = 'Early logout of more than 4 hours is not allowed. Please apply for a half-day leave instead.';
// The cap that applies to a given request type.
const maxMinutesFor = (requestType) => (requestType === 'early_logout' ? EARLY_LOGOUT_MAX_MINUTES : MAX_PERMISSION_MINUTES);
const limitMessageFor = (requestType) => (requestType === 'early_logout' ? EARLY_LIMIT_MESSAGE : LIMIT_MESSAGE);

/**
 * Evaluate a Late Login / Early Logout against the employee's shift — PURE & overnight-aware.
 *   late_login : how LATE the login is  (login − shift START)
 *   early_logout: how EARLY the logout is (shift END − logout)
 * Returns { minutes, error, skipped }:
 *   error 'range' → the time is on the wrong side of the shift (not late / not early at all)
 *   error 'limit' → within the shift but MORE than 2 hours → must apply for leave
 *   error null    → OK; `minutes` is the late-by / early-by (1..120)
 *   skipped true  → not enough shift context to validate (fail-open; never blocks a legit submit)
 * When the shift END is known, times are placed on an overnight-aware timeline so a shift
 * that crosses midnight (e.g. 22:00–06:00) is measured correctly. Without a configured end
 * it falls back to a same-day comparison (legacy Late Login behaviour, overnight unsupported).
 */
function evaluatePermission({ requestType, shiftStart, shiftEnd, time }) {
  const isEarly = requestType === 'early_logout';
  const sMin = toMin(shiftStart), eMin = toMin(shiftEnd), tMin = toMin(time);
  if (sMin == null || tMin == null) return { minutes: null, error: null, skipped: true };

  if (eMin != null) {
    // Overnight-aware: endAbs = shift end on a timeline that starts at sMin (adds a day when
    // the shift crosses midnight; a 0-length end is treated as a full 24h shift). Each clock
    // time is mapped into [sMin, sMin+1440) the same way.
    const endAbs = sMin + ((((eMin - sMin) % 1440) + 1440) % 1440 || 1440);
    const tAbs = sMin + (((tMin - sMin) % 1440) + 1440) % 1440;
    if (isEarly) {
      if (tAbs <= sMin || tAbs >= endAbs) return { minutes: null, error: 'range' };   // not before shift end
      const early = endAbs - tAbs;
      return early > EARLY_LOGOUT_MAX_MINUTES ? { minutes: early, error: 'limit' } : { minutes: early, error: null };
    }
    if (tAbs <= sMin || tAbs > endAbs) return { minutes: null, error: 'range' };       // not after shift start / outside shift
    const late = tAbs - sMin;
    return late > MAX_PERMISSION_MINUTES ? { minutes: late, error: 'limit' } : { minutes: late, error: null };
  }

  // Fallback with no configured shift end (legacy same-day semantics).
  if (isEarly) return { minutes: null, error: null, skipped: true };   // need an end to measure "early" — fail-open
  if (tMin <= sMin) return { minutes: null, error: 'range' };
  const late = tMin - sMin;
  return late > MAX_PERMISSION_MINUTES ? { minutes: late, error: 'limit' } : { minutes: late, error: null };
}

// The user-facing "wrong side of the shift" message per request type.
const rangeMessage = (requestType) => requestType === 'early_logout'
  ? 'Logout Time must be earlier than Shift End Time.'
  : 'Late Login Time must be later than Shift Start Time.';

/**
 * Minutes a request is past its shift reference, from JUST the reference + the time
 * (overnight-safe via forward wrap): late-by (shift START → login) or early-by
 * (logout → shift END). 0 = on the boundary (invalid), >120 = beyond the 2h window.
 * Used by the EDIT path, where only the stored reference time is on hand (create() uses
 * the richer, window-aware evaluatePermission). null when a time is unparseable.
 */
function permissionMinutes({ requestType, ref, time }) {
  const r = toMin(ref), t = toMin(time);
  if (r == null || t == null) return null;
  return requestType === 'early_logout'
    ? (((r - t) % 1440) + 1440) % 1440    // logout → shift END
    : (((t - r) % 1440) + 1440) % 1440;   // shift START → login
}

/**
 * ── OVERTIME DEDUCTION FOR APPROVED PERMISSIONS ──────────────────────────────
 *
 * Hours to subtract from a PERIOD's overtime: the Late Login / Early Logout time
 * an employee was actually GRANTED over that period.
 *
 * ONLY APPROVED RECORDS COUNT. `auto_approved` (the first N of the month under
 * POLICY) and `manager_approved` are approvals, so they deduct. Nothing else
 * does, and each exclusion is deliberate:
 *   • manager_pending / hr_review  — not approved YET
 *   • manager_rejected / rejected / cancelled — refused, nothing was granted
 *   • cl_deducted — ALREADY paid for with a half-day casual-leave debit; taking
 *     overtime on top would penalise one event twice
 *
 * Each record is capped at its own type's policy maximum via maxMinutesFor(), so
 * a hand-edited or malformed time cannot deduct more than the request could
 * legitimately have been granted for. Minutes come from permissionMinutes(),
 * the same overnight-safe helper the edit path uses — hr_expectedtime is the
 * shift boundary the request was measured against, so the two can never drift.
 *
 * PERIOD-SCOPED ONLY. Never apply this to one day's overtime: leaving early
 * already lowers that day's effectiveHours and therefore that day's overtime,
 * so netting the same permission against it would count the loss twice. The
 * per-day figures /my-status and /hr/overview report stay untouched.
 *
 * Pure: takes records that are already loaded, reads nothing.
 */
const OT_DEDUCTING_STATUSES = new Set([PP.STATUS.AUTO_APPROVED, PP.STATUS.MANAGER_APPROVED]);

/** Does this permission record deduct from overtime? (see the reasoning above) */
const deductsOvertime = (record) =>
  OT_DEDUCTING_STATUSES.has(String(record?.status ?? record?.hr_status ?? ''));

/**
 * @param records permission records — shape()'d or raw hr_*, both accepted
 * @param from/to  inclusive "YYYY-MM-DD" bounds; omit to count every record given
 * @returns hours, rounded to 2dp
 */
function overtimeDeductionHours(records = [], { from, to } = {}) {
  let minutes = 0;
  for (const r of records || []) {
    if (!deductsOvertime(r)) continue;
    const ds = String(r.date ?? r.hr_date ?? '').slice(0, 10);
    if (from && ds && ds < String(from)) continue;
    if (to && ds && ds > String(to)) continue;
    const requestType = String(r.requestType ?? r.hr_requesttype ?? 'late_login');
    const granted = permissionMinutes({
      requestType,
      ref: r.expectedTime ?? r.hr_expectedtime,
      time: r.actualTime ?? r.hr_actualtime,
    });
    if (granted == null || !(granted > 0)) continue;
    minutes += Math.min(granted, maxMinutesFor(requestType));
  }
  return Math.round((minutes / 60) * 100) / 100;
}

// The LAST (logout) punch "HH:MM" for an employee on a date, from the authoritative
// attendance record, or '' when there is no record / no punch yet. Best-effort (a read
// failure or an un-synced day returns '' so Early Logout falls back to manual entry).
async function lastPunchFor(employeeId, date) {
  try {
    const ds = String(date || '').slice(0, 10);
    if (!employeeId || !ds) return '';
    const { data } = await d365.getList(ATT, {
      select: ATT_PUNCH_SELECT,
      filter: `_hr_hremployee_value eq '${esc(employeeId)}' and hr_date eq ${ds}`, top: 1,
    });
    const rec = (data && data[0]) || null;
    if (!rec) return '';
    const times = (punchesFromRecord(rec) || []).map((p) => (p && p.t) || p).filter(Boolean);
    const last = times.length ? times[times.length - 1] : '';
    const m = String(last || '').match(/(\d{1,2}):(\d{2})/);
    return m ? `${String(+m[1]).padStart(2, '0')}:${m[2]}` : '';
  } catch { return ''; }
}

/**
 * Early Logout preview for the submit form: resolve the employee's shift END for the date,
 * read their LAST punch (auto-detected logout), and compute the early-by minutes + whether it
 * is within the 4-hour permission cap. The UI auto-fills the logout time from `lastPunch`,
 * shows `earlyMinutes`, and (when !withinLimit) tells the employee to apply a half-day leave.
 * All fields degrade gracefully ('' / null) when attendance/shift data is unavailable.
 */
async function earlyLogoutPreview(employeeId, date) {
  const ds = String(date || '').slice(0, 10);
  const window = await resolveShiftWindow(employeeId, ds).catch(() => ({}));
  const shiftEnd = window.end || '';
  const lastPunch = await lastPunchFor(employeeId, ds);
  let earlyMinutes = null, withinLimit = true;
  if (shiftEnd && lastPunch) {
    const ev = evaluatePermission({ requestType: 'early_logout', shiftStart: window.start || '', shiftEnd, time: lastPunch });
    if (!ev.skipped && ev.error !== 'range') {
      earlyMinutes = ev.minutes;
      withinLimit = ev.error !== 'limit';
    }
  }
  return { shiftEnd, lastPunch, earlyMinutes, withinLimit, limitMinutes: EARLY_LOGOUT_MAX_MINUTES };
}

/**
 * INFORMATION-ONLY email to HR after a Late Login is submitted (NO approval — no
 * Approve/Reject, no token, no manager). Sent FROM the submitting employee's own
 * company mailbox (dynamic sender, reused from Leave); TO = configured HR recipients.
 * Best-effort: a bad/absent employee mailbox is logged and skipped, never failing the
 * submission (the record is already saved by the time this runs).
 */
async function emailLateLoginInfoToHR({ employeeId, employeeName, date, expectedTime, actualTime, reason, remarks }) {
  const [emp, hrs] = await Promise.all([getEmployee(employeeId), hrEmails()]);

  const info = infoSender();
  const norm = (e) => String(e || '').trim().toLowerCase();
  const submitter = norm(emp?.hr_email);

  // Sender = the submitting employee's VERIFIED company mailbox (spec §A). If it can't be
  // verified/used, employeeFrom returns the safe fallback — FROM info@ with Reply-To set to
  // the employee when the address is valid — never spoofing the employee's address.
  const origin = await requestNotify.employeeFrom(emp?.hr_email);   // { from } | { from: info, replyTo? }

  // TO = active HR / Super Admin, EXCLUDING the submitting employee AND info@ (normalized +
  // de-duplicated) so the submitter is never a recipient and info@ reaches TO only via the
  // explicit fallback below.
  const excluded = new Set([submitter, norm(info)].filter(Boolean));
  const seen = new Set();
  let to = [];
  for (const e of (hrs || [])) {
    const n = norm(e);
    if (!n || excluded.has(n) || seen.has(n)) continue;
    seen.add(n); to.push(e);
  }
  // Fallback: excluding the submitter left no HR recipient → send to info@ instead of
  // skipping — UNLESS info@ is ALREADY the sender (the employee mailbox was unusable, so it
  // fell back to info@). info@ must never email itself, so in that exact case skip and log a
  // MASKED reason (domain only — never a full address or personal data). Still sent whenever
  // any valid recipient remains (we only reach here when the HR list is empty).
  if (!to.length) {
    if (info && norm(origin.from) !== norm(info)) {
      to = [info];
    } else {
      const domain = String(emp?.hr_email || '').split('@')[1] || 'unknown';
      global.logger?.warn?.(`[late-login] HR info email skipped: no valid recipient (sender=info@, no HR) — submitter ***@${domain}`);
      return;
    }
  }

  const { subject, html } = T.lateLoginInfo({
    // Show the HUMAN Employee ID (EMP1039), never the Dataverse GUID passed in as employeeId.
    employeeName: employeeName || emp?.hr_hremployee1 || '', employeeId: requestNotify.employeeIdOf(emp) || '—',
    department: emp?.hr_department || '', date: time.fmtDate(date),
    // Display 12-hour times (4:30 PM / 11:30 PM) — AM/PM preserved from the stored 24h
    // value; Late By is computed from the raw 24h times.
    expectedTime: time.to12h(expectedTime) || expectedTime, actualTime: time.to12h(actualTime) || actualTime,
    lateBy: lateByMinutes(expectedTime, actualTime), reason, remarks,
  });

  // CC = info@ ONLY when the sender is not INFO itself AND the TO line does not already
  // include INFO — never CC a mailbox that is the sender, never double-list info@.
  const cc = (norm(origin.from) !== norm(info) && !to.some(e => norm(e) === norm(info))) ? [info] : [];
  const r = await notif.sendEmail(to, subject, html, { ...origin, cc, saveToSentItems: false, meta: { type: 'late_login_info' } });
  global.logger?.[r?.success ? 'info' : 'error'](`[late-login] HR info email FROM ${origin.from} → ${to.join(',')} (cc: ${cc.join(', ') || 'none'}): ${r?.success ? 'sent' : (r?.error || 'failed')}`);
}

/** Does the employee have ANY punch (a valid Check-In) on `date`? Reads attendance in
 *  the company timezone. Best-effort → false on any read failure (never blocks). */
async function hasCheckIn(employeeId, date) {
  try {
    const ds = String(date).slice(0, 10);
    const { data } = await d365.getList(ATT, {
      select: ATT_PUNCH_SELECT,
      filter: `_hr_hremployee_value eq '${esc(employeeId)}' and hr_date eq ${ds}`, top: 5,
    });
    return (data || []).some(r => punchesFromRecord(r).length > 0);
  } catch (e) { global.logger?.warn?.(`[late-login] check-in lookup failed for ${employeeId}/${date}: ${e.message}`); return false; }
}

/** "Leave Request Required" email to the EMPLOYEE — ONE per (employee, date) via the
 *  notification ledger, so re-runs / multiple PM2 workers / restarts never duplicate it. */
async function emailLeaveRequired(row) {
  const emp = await getEmployee(row.employeeId);
  if (!emp?.hr_email || requestNotify.isPlaceholderEmail(emp.hr_email)) { global.logger?.warn?.(`[late-login] leave-required email skipped: no employee mailbox (${row.employeeId})`); return { skipped: true }; }
  const { subject, html } = T.lateLoginLeaveRequired({ employeeName: emp.hr_hremployee1 || row.employeeName || '', date: time.fmtDate(row.date) });
  return ledger.sendOnce({
    employeeId: row.employeeId, date: row.date, type: 'LATE_LOGIN_LEAVE_REQUIRED',
    to: emp.hr_email, subject, html, entity: 'attendance', from: hrSender(),   // §E: Late Login mail from HR
    cc: mergeCc([infoSender()], { excludeTo: [emp.hr_email], from: hrSender() }),   // §E: CC info@
  });
}

/**
 * Daily attendance check for Late Login requests dated TODAY (company TZ).
 * For each of today's active records: if the employee has NO valid Check-In, email them a
 * reminder to apply Leave (deduped by the ledger). This is an INFORMATIONAL safety reminder
 * only — it NEVER changes the request's status. Late Login status is owned entirely by the
 * HR/Admin approval lifecycle (manager_pending → manager_approved / manager_rejected); the
 * daily job must not flip it. Safe under PM2 (scheduler runs on one instance) and idempotent
 * (the ledger) so a re-run never re-emails. Early Logout is not touched by this job.
 */
async function verifyTodaysAttendance() {
  const ds = today();
  let rows = [];
  try { rows = await list({ from: ds, to: ds, requestType: 'late_login' }); }
  catch (e) { global.logger?.error?.(`[late-login] daily verify read failed: ${e.message}`); return { processed: 0, attended: 0, absent: 0 }; }

  let attended = 0, absent = 0;
  for (const r of rows) {
    // Withdrawn/denied requests carry no attendance expectation → no reminder.
    if (['cancelled', 'rejected', 'manager_rejected'].includes(r.status)) continue;
    const present = await hasCheckIn(r.employeeId, ds);
    if (present) { attended++; continue; }   // checked in → nothing to do; status untouched
    // No check-in → send the "apply Leave" reminder ONLY. Status is intentionally left
    // unchanged (the approval lifecycle owns it). The ledger dedupes so we email once.
    try { await emailLeaveRequired(r); absent++; }
    catch (e) { global.logger?.warn?.(`[late-login] daily reminder failed for ${r.id}: ${e.message}`); }
  }
  global.logger?.info?.(`[late-login] daily check ${ds}: ${rows.length} record(s), present ${attended}, reminded ${absent}`);
  return { processed: rows.length, attended, absent };
}

/**
 * Create a request. Returns { record, warning }. Validates the date window
 * (backdated ≤ setting; future only when allowed). `warning` is set when the
 * monthly limit is exceeded (submission still proceeds; HR keeps authority).
 */
async function create({ employeeId, employeeName, date, expectedTime, actualTime, reason, remarks, attachmentId, requestType = 'late_login', ip, createdBy }) {
  const ds = String(date || '').slice(0, 10);
  const label = REQ_LABEL[requestType] || 'Late Login';
  const isEarly = requestType === 'early_logout';
  const isLate = requestType === 'late_login';
  // REASON SOURCE (trusted, server-side): manual submissions arrive through the authenticated
  // route, which sets `createdBy` to the signed-in user; auto-detected punch records are created
  // by recordPunchLateEvent with createdBy === AUTO_CREATED_BY. We derive the source from this
  // server-set value, NEVER from the reason text, and the client cannot set it. If createdBy ever
  // equals the system marker here, the request is treated as system-generated (never granted a
  // manual auto-approval) — the safe/strict failure mode.
  const isAutoSource = String(createdBy || '') === AUTO_CREATED_BY;
  // MANUAL Late Login reason validation (backend-enforced — the service is authoritative, not
  // just the route/UI): a genuine, non-empty, employee-entered reason is required.
  if (isLate && !isAutoSource && !String(reason || '').trim()) {
    const e = new Error('Please enter a reason for your Late Login request.'); e.status = 400; throw e;
  }
  const p = await policy();
  const t = today();
  // Future / backdated validation (spec §3/§4).
  if (ds > t && !p.allowFuture) { const e = new Error(`Future ${label} requests are not allowed.`); e.status = 400; throw e; }
  const earliest = addDays(t, -(Number(p.backdatedDays) || 30));
  if (ds < earliest) { const e = new Error(`You can submit ${label} requests only within the previous ${Number(p.backdatedDays) || 30} days.`); e.status = 400; throw e; }

  // DUPLICATE GUARD (backend-enforced, never rely on the UI): one ACTIVE request per
  // employee + date + TYPE. Scoping by type lets an employee have (at most) one Late Login
  // AND one Early Logout on the same day — both are legitimate — while still blocking a
  // second of the same kind.
  const month = ds.slice(0, 7);
  const name = employeeName || '';
  // Shift window is AUTHORITATIVE from the shift config (source of truth), not the client —
  // the form shows it read-only, but a submitted value is never trusted. Late Login is
  // measured against the shift START; Early Logout against the shift END. (Pure validation —
  // computed BEFORE the per-event lock since it needs no serialisation.)
  const window = await resolveShiftWindow(employeeId, ds);
  const shiftStart = window.start || (isEarly ? '' : String(expectedTime || ''));
  const shiftEnd = window.end || '';
  const refTime = isEarly ? shiftEnd : shiftStart;   // stored in hr_expectedtime (authoritative reference)

  // 2-HOUR PERMISSION RULE (spec §2) + wrong-side-of-shift guard — enforced server-side
  // (the UI mirrors it). Validated only when the shift reference resolved; a shift-lookup
  // miss fails open (never blocks a legitimate submit), matching this service's resilience.
  if (refTime) {
    const ev = evaluatePermission({ requestType, shiftStart, shiftEnd, time: actualTime });
    if (!ev.skipped) {
      if (ev.error === 'range') { const e = new Error(rangeMessage(requestType)); e.status = 400; throw e; }
      if (ev.error === 'limit') { const e = new Error(limitMessageFor(requestType)); e.status = 400; throw e; }
    }
  }
  // Late Login is INFORMATION-ONLY and exempt from the monthly permission policy — only
  // Early Logout is tiered/counted. Late Login records therefore stay 'submitted' (no monthly
  // counting, auto-approval, manager approval, escalation, or CL/salary). Early Logout is
  // unchanged (policy still applies from the effective date).
  const policyActive = PP.effectiveFor(ds) && requestType === 'early_logout';

  // ── Dedupe-critical section, serialised per (type, employee, date) WITHIN this process ──
  // The duplicate guard, tier decision, CL debit, and record create run under a process-local
  // lock so two submissions on the SAME worker for the same event cannot interleave. Under PM2
  // cluster (2 workers) this does NOT serialise a submission on another worker or the scanner on
  // instance 0 — the CL debit stays event-keyed/idempotent and the daily scan reconciles the net,
  // so the financial outcome is safe; see the residual-risk note in the report.
  const lockKey = `late:${requestType}:${employeeId}:${ds}`;
  const result = await withKeyLock(lockKey, async () => {
    // DUPLICATE GUARD (backend-enforced): one ACTIVE request per employee + date + TYPE.
    try {
      const { data: dup } = await d365.getList(LATE, {
        select: 'hr_lateloginid,hr_status',
        filter: `hr_employeeid eq '${esc(employeeId)}' and hr_date eq '${esc(ds)}' and hr_requesttype eq '${esc(requestType)}' and hr_status ne 'cancelled'`, top: 1,
      });
      if (dup && dup[0]) { const e = new Error(`A ${label} request already exists for this date.`); e.status = 409; throw e; }
    } catch (err) { if (err.status) throw err; /* lookup failure (e.g. table not provisioned) must not block a legit submit */ }

    // ── Monthly permission policy (effective 2026-11-01), applied PER TYPE (spec §2) ──
    // Pre-effective dates keep the legacy information-only behaviour ('submitted'). From the
    // effective date the Nth QUALIFYING event this month decides the outcome. NO attendance
    // punch is ever inserted/modified and no attendance status changes — this only sets the
    // permission record's own workflow state (+ a CL ledger debit for the 4th+ event).
    let decision = null, warning = '';
    let finalStatus = 'submitted', finalManagerStatus = '';
    if (isLate) {
      // LATE LOGIN monthly auto-approval policy (NO deduction of any kind — approval only):
      // ONE monthly sequence covers EVERY eligible Late Login — manual (employee-entered) AND
      // auto-detected punch-only records count together (source is irrelevant to the sequence).
      // The 1st–3rd qualifying events this month → auto_approved; the 4th onward → manager_pending
      // (HR/Admin approval). The trusted hr_createdby source is still PRESERVED on the record (so
      // the UI can badge "Punch-only" vs "Manual") but it no longer changes the approval outcome.
      // Reason text is NEVER an eligibility condition — a manual request only needs a non-empty
      // reason (validated above); changing the reason cannot alter the sequence.
      const priorQualifying = await qualifyingCount(employeeId, month, requestType);
      decision = PP.decideLateLogin(priorQualifying);
      finalStatus = decision.outcome;
      finalManagerStatus = finalStatus === PP.STATUS.MANAGER_PENDING ? 'pending' : '';
      warning = finalStatus === PP.STATUS.MANAGER_PENDING
        ? `You have used your ${PP.POLICY.lateLoginAutoApprovals} auto-approved Late Logins this month — this request is pending HR approval.`
        : '';
    }
    if (policyActive) {
      const priorQualifying = await qualifyingCount(employeeId, month, requestType);
      decision = PP.decide(priorQualifying);
      // Current policy: EVERY Early Logout requires HR / Super Admin approval → the record is
      // created `manager_pending` (NOT auto-approved) and HR is emailed to decide. No leave or
      // salary penalty is ever applied. (If EARLY_LOGOUT_REQUIRE_APPROVAL=false, decision.outcome
      // falls back to auto_approved and the previous stage-based notifications apply.)
      finalStatus = decision.outcome;
      finalManagerStatus = finalStatus === PP.STATUS.MANAGER_PENDING ? 'pending' : '';
      warning = finalStatus === PP.STATUS.MANAGER_PENDING
        ? `Your ${label} request was submitted and is pending HR approval.`
        : policyWarningText(decision, label);
    }
    const payloadInner = {
      hr_name: `${name || employeeId} · ${label} · ${ds}`.slice(0, 250),
      hr_employeeid: String(employeeId), hr_employeename: name, hr_date: ds, hr_month: month,
      hr_expectedtime: String(refTime || ''), hr_actualtime: String(actualTime || ''),
      hr_reason: reason || '', hr_remarks: remarks || '',
      hr_status: finalStatus, hr_managerstatus: finalManagerStatus,
      hr_createdby: createdBy || '', hr_requesttype: requestType || 'late_login',
      hr_ip: ip || '',
    };
    // Resilient create — strip a not-yet-provisioned optional column and retry.
    let createdInner;
    for (let i = 0; i < 5; i++) {
      try { createdInner = await d365.create(LATE, payloadInner); break; }
      catch (err) {
        if (d365._isMissingProperty?.(err)) { const prop = d365._missingPropertyName?.(err); if (prop && payloadInner[prop] !== undefined) { delete payloadInner[prop]; continue; } }
        throw err;
      }
    }
    return { created: createdInner, payload: payloadInner, decision, warning };
  });
  const { created, payload, decision, warning } = result;

  // Pass requestType so the bell distinguishes Early Logout from Late Login
  // (both funnel through this single create()/event).
  notifyUser(employeeId, 'latelogin:submitted', { date: ds, requestType });
  broadcast('latelogin:submitted', { employeeName: name, date: ds, requestType });
  audit({ category: 'Attendance', type: 'latelogin_submitted', title: `${label} submitted`, name, meta: { date: ds, requestType, ip, status: payload.hr_status, policyEvent: decision?.n, outcome: decision?.outcome } });

  if (policyActive) {
    // Auto-approved Early Logout sends NO confirmation email (handled in notifyPolicyOutcome);
    // only the 4th/5th/6th+ escalation WARNINGS are emailed. If a record ever lands in
    // `manager_pending` (HR approval required — dormant under the current auto-approve policy),
    // notify HR (TO) + Super Admin (CC) instead.
    if (payload.hr_status === PP.STATUS.MANAGER_PENDING) {
      notifyEarlyLogoutApprovalRequired({ employeeId, employeeName: name, requestType, date: ds, actualTime, reason, status: payload.hr_status, createdon: created?.createdon })
        .catch(e => global.logger?.warn?.(`[late-login] approval-required notify error: ${e.message}`));
    } else {
      notifyPolicyOutcome({ employeeId, name, label, requestType, date: ds, status: payload.hr_status, decision, requested: true })
        .catch(e => global.logger?.warn?.(`[late-login] policy notify error: ${e.message}`));
    }
  } else if (isLate && payload.hr_status === PP.STATUS.MANAGER_PENDING) {
    // Late Login that needs a decision (manual 4th+ this month, OR a system/auto-detected record)
    // → notify approvers (HR TO + Super Admin CC). No deduction/penalty is ever applied.
    notifyEarlyLogoutApprovalRequired({ employeeId, employeeName: name, requestType, date: ds, actualTime, reason, status: payload.hr_status, createdon: created?.createdon })
      .catch(e => global.logger?.warn?.(`[late-login] approval-required notify error: ${e.message}`));
  }
  // An auto_approved Late Login (manual 1st–3rd) is approval-only: no HR approval email is sent
  // (there is nothing to decide); the employee simply receives the success response.

  return { record: shape({ ...payload, hr_lateloginid: created.hr_lateloginid }), warning };
}

// Short banner returned to the submitter (toast). Never mentions a penalty — there is none.
function policyWarningText(decision, label) {
  switch (decision?.stage) {
    case 'hr_warning': return `This is your 4th ${label} this month — an HR warning has been sent. Please arrive on time going forward.`;
    case 'final_warning': return `This is your 5th ${label} this month — a FINAL warning has been sent. Please correct your arrival time.`;
    case 'escalation': return `This is ${label} #${decision.n} this month — please contact HR or your manager to discuss repeated late arrivals.`;
    default: return '';
  }
}

// Super Admin recipients = employees with the super_admin ROLE (reliable, config-free). '' list
// on error. (There is no separate "Super Admin mailbox" — the role query IS the mechanism.)
async function superAdminEmails() {
  try {
    const { data } = await d365.getList(EMP, {
      select: 'hr_email',
      filter: `hr_role eq ${toValue('hr_role', 'super_admin')} and hr_status eq ${toValue('hr_employee_status', 'active')}`,
    });
    return (data || []).map(e => e.hr_email).filter(Boolean);
  } catch { return []; }
}

// HR Manager recipients = employees with the hr_manager ROLE only (config-free; the role query
// IS the mechanism). Used as the TO for an HR-approval-required notice so HR managers are the
// primary recipients and Super Admins can be CC'd separately. '' list on error.
async function hrManagerEmails() {
  try {
    const { data } = await d365.getList(EMP, {
      select: 'hr_email',
      filter: `hr_role eq ${toValue('hr_role', 'hr_manager')} and hr_status eq ${toValue('hr_employee_status', 'active')}`,
    });
    return (data || []).map(e => e.hr_email).filter(Boolean);
  } catch { return []; }
}

/**
 * HR-APPROVAL-REQUIRED notification for a Late Login OR Early Logout in `manager_pending` status.
 * Copy, subject, link and ledger key are type-aware (see `isLate`). TO = configured HR
 * (hr_manager role) addresses, CC = Super Admin role addresses — both resolved by role query,
 * never hardcoded. Idempotent per (employee, date) via the ledger. Best-effort (never throws):
 * the request is already persisted before this runs, so an email failure never affects the
 * stored request/approval state (spec §3 / scenario G).
 *
 * Late Login: fired for EVERY employee-submitted request (all start manager_pending; no deduction).
 * Early Logout: under the current monthly policy qualifying events are auto-approved, so this
 * path fires only for an early-logout record that is manager_pending (e.g. legacy rows). It does
 * NOT change the early-logout auto-approval policy.
 */
async function notifyEarlyLogoutApprovalRequired(record = {}) {
  try {
    const employeeId = record.employeeId || record.hr_employeeid;
    if (!employeeId) return;
    const label = REQ_LABEL[record.requestType || record.hr_requesttype] || 'Early Logout';
    const date = String(record.date || record.hr_date || '').slice(0, 10);
    const emp = await getEmployee(employeeId);
    const empName = record.employeeName || record.hr_employeename || emp?.hr_hremployee1 || 'Employee';
    const department = emp?.hr_department || '—';
    const empCode = emp?.hr_employeeid || emp?.hr_etimecode || employeeId;
    const logoutTime = record.actualTime || record.hr_actualtime || '—';
    const reason = record.reason || record.hr_reason || '—';
    const appliedAt = record.createdOn || record.createdon
      ? time.fmtDateTime?.(record.createdOn || record.createdon) || String(record.createdOn || record.createdon)
      : time.fmtDate(date);
    const status = record.status || record.hr_status || PP.STATUS.MANAGER_PENDING;
    const prettyDate = time.fmtDate(date);

    // TO = HR managers (fall back to Super Admins if no HR manager is configured); CC = Super Admins.
    let to = await hrManagerEmails();
    const admins = await superAdminEmails();
    if (!to.length) to = admins;                                   // never leave TO empty
    const cc = mergeCc([admins], { excludeTo: to, from: hrSender() });   // Super Admin in CC (minus any TO overlap)
    if (!to.length) return;                                        // nobody to notify

    // Type-aware copy: Late Login and Early Logout share this approval-required notification.
    const isLate = (record.requestType || record.hr_requesttype) === 'late_login';
    const timeLabel = isLate ? 'Requested Login Time' : 'Requested Logout Time';
    const dateLabel = `${label} Date`;
    const rows = [
      ['Employee', `${esc(empName)} (${esc(empCode)})`],
      ['Department', esc(department)],
      [dateLabel, esc(prettyDate)],
      [timeLabel, esc(logoutTime)],
      ['Reason', esc(reason)],
      ['Applied On', esc(appliedAt)],
      ['Current Status', esc(status)],
    ].map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;">${k}</td><td style="padding:4px 0;"><b>${v}</b></td></tr>`).join('');

    const appBase = (process.env.APP_URL || process.env.FRONTEND_URL || process.env.BASE_URL || 'https://hr.crmonce.com').replace(/\/+$/, '');
    const approvalLink = `${appBase}/${isLate ? 'late-login' : 'early-logout'}`;
    await ledger.sendOnce({
      employeeId, date, type: isLate ? 'LATE_LOGIN_APPROVAL_REQUIRED' : 'EARLY_LOGOUT_APPROVAL_REQUIRED', to,
      from: hrSender(), cc,
      subject: `${label} Approval Required — ${empName} — ${prettyDate}`,
      html: `<p>A ${label} request requires HR approval.</p>`
        + `<table style="border-collapse:collapse;font-size:14px;margin:8px 0;">${rows}</table>`
        + `<p><a href="${approvalLink}">Open the ${label} approvals in CRMONCE HRMS</a> to <b>approve or reject</b> this request. Approval is validated on the server and restricted to authorized HR Managers and Super Admins.</p>`
        + `<p style="color:#6b7280;font-size:12px;">CRMONCE HRMS · ${label} · ${prettyDate}</p>`,
      entity: 'attendance',
    });
  } catch (e) { global.logger?.warn?.(`[late-login] early-logout approval-required notify error: ${e.message}`); }
}

/**
 * Stage-based policy notification (revised policy — NO penalty wording ever). Every email is
 * idempotent via the notification ledger (employee + date + type), so retries, re-scans and
 * multiple workers never duplicate, and a failed send is recorded 'failed' (retryable), never
 * 'sent'. `requested` = did the employee SUBMIT a Late Login request for this real-world event?
 *
 *   1st–3rd (no escalation stage) — keyed per EVENT (the event DATE, so each of the three
 *            distinct events gets its own notification; a monthly-count key would wrongly
 *            suppress the 2nd/3rd):
 *      • requested  → a normal confirmation that the request was recorded/auto-approved.
 *      • !requested → a "late without submitting a request" warning (employee only).
 *   4th  → HR warning to the employee (+ HR recipients)            — keyed per MONTH.
 *   5th  → FINAL warning via the Super Admin role recipients (+ employee) — keyed per MONTH.
 *   6th+ → escalation to contact HR/manager (+ manager + HR)       — keyed per EVENT COUNT.
 * The 4th/5th/6th+ stages fire regardless of `requested`. Best-effort; never throws.
 */
async function notifyPolicyOutcome({ employeeId, name, label, requestType, date, decision, requested = false }) {
  try {
    // Defence in depth: the monthly-policy notifications apply ONLY to Early Logout. Late Login
    // is information-only and must never trigger confirmation/no-request/escalation policy mail.
    if (requestType === 'late_login') return;
    const stage = decision?.stage || null;
    const n = decision?.n;
    const month = String(date).slice(0, 7);
    const eventDate = String(date).slice(0, 10);   // per-event idempotency key (1st–3rd)
    const monthKeyDate = `${month}-01`;            // per-month idempotency key (4th / 5th)
    const emp = await getEmployee(employeeId);
    const empTo = emp?.hr_email && !requestNotify.isPlaceholderEmail(emp.hr_email) ? emp.hr_email : null;
    const prettyMonth = time.fmtDate(`${month}-01`).replace(/^\d+ /, '');   // e.g. "November 2026"
    const prettyDate = time.fmtDate(eventDate);
    const footer = `<p style="color:#6b7280;font-size:12px;">CRMONCE HRMS · ${label} · ${prettyMonth}${n != null ? ` · event #${n}` : ''}</p>`;
    const send = (keyDate, to, cc, type, subject, body) => ledger.sendOnce({
      employeeId, date: keyDate, type, to, from: hrSender(),   // §E: ALL Late Login mail FROM HR, CC info@
      cc: mergeCc([cc, infoSender()], { excludeTo: [to], from: hrSender() }),   // keep any HR/admin/manager CC + add info@
      subject, html: `<p>Dear ${T._esc(name || 'Employee')},</p>${body}${footer}`, entity: 'attendance',
    }).catch((e) => global.logger?.warn?.(`[late-login] email (${type}) failed: ${e.message}`));

    if (!stage) {
      // 1st–3rd qualifying event. Keyed by the EVENT DATE so the three distinct events are not
      // collapsed onto a single monthly key (spec §3). No HR/salary/leave action at this tier.
      if (requested) {
        // Auto-approved request: send NO email. An Early Logout that the monthly policy
        // auto-approves must not generate an approval/auto-approved confirmation email.
        // (The 4th/5th/6th+ escalation warnings below are policy notifications, not approval
        // confirmations, and are intentionally preserved.)
        return;
      }
      // No request was submitted for a detected event → information-only notice (unchanged).
      await send(eventDate, empTo, null, 'LATE_LOGIN_NO_REQUEST',
        `${label} Without a Request (${prettyDate})`,
        `<p>Our attendance system recorded a <b>late login on ${prettyDate}</b> for which <b>no ${label} request was submitted</b>. Please submit a ${label} request when you arrive late. This notice is for your information — no leave or salary is deducted.</p>`);
      return;
    }

    if (stage === 'hr_warning') {
      const hrs = await hrEmails();
      await send(monthKeyDate, empTo, hrs, 'LATE_LOGIN_HR_WARNING',
        `${label} — HR Warning (${prettyMonth})`,
        `<p>You have reached <b>four ${label.toLowerCase()}s</b> during ${prettyMonth}. Please ensure you arrive on time going forward.</p>`);
    } else if (stage === 'final_warning') {
      const admins = await superAdminEmails();
      await send(monthKeyDate, empTo, admins, 'LATE_LOGIN_FINAL_WARNING',
        `${label} — FINAL Warning (${prettyMonth})`,
        `<p>This is a <b>final warning</b> for repeated late arrival during ${prettyMonth} (${n} ${label.toLowerCase()}s). Immediate improvement is expected.</p>`);
    } else if (stage === 'escalation') {
      const mgr = await managerEmailFor(employeeId);
      const hrs = await hrEmails();
      const cc = [...new Set([mgr, ...(hrs || [])])].filter(Boolean);
      await send(`${month}-01`, empTo, cc, `LATE_LOGIN_ESCALATION_${n}`,   // per-count key → one per event, retry-safe
        `${label} — Please contact HR/Manager (${prettyMonth})`,
        `<p>You now have <b>${n} ${label.toLowerCase()}s</b> during ${prettyMonth}. Please <b>contact HR or your manager</b> to discuss the repeated late arrivals.</p>`);
    }
  } catch (e) { global.logger?.warn?.(`[late-login] notifyPolicyOutcome error: ${e.message}`); }
}

/**
 * Manager/HR decision on a 3rd (manager_pending) permission. 'approved' → manager_approved
 * (now counts); 'rejected' → manager_rejected (does NOT count). Employee is notified. No
 * attendance punch is touched.
 */
async function managerDecision(id, decision, by, { reason } = {}) {
  const row = await getRaw(id);
  if (String(row.hr_status) !== PP.STATUS.MANAGER_PENDING) {
    const e = new Error('Only a request pending manager approval can be decided.'); e.status = 409; throw e;
  }
  // A rejection REQUIRES a reason (shown to the employee). Validated before any write.
  const rejectReason = String(reason || '').trim();
  if (decision === 'rejected' && !rejectReason) {
    const e = new Error('A rejection reason is required.'); e.status = 400; throw e;
  }
  // MANDATORY optimistic concurrency: an approval/rejection is NEVER written without a valid
  // ETag, so two approvers can never both commit. A missing/empty ETag means concurrency
  // validation is unavailable → REFUSE the write (no record update, no audit, no employee email)
  // with a retryable 503. Log the condition without any employee PII (record id only).
  const etag = row['@odata.etag'];
  if (!etag || !String(etag).trim()) {
    global.logger?.error?.(`[late-login] managerDecision refused for ${id}: missing @odata.etag (concurrency validation unavailable)`);
    const e = new Error('Approval could not be processed: concurrency validation is unavailable. Please retry.'); e.status = 503; throw e;
  }
  const status = decision === 'approved' ? PP.STATUS.MANAGER_APPROVED : PP.STATUS.MANAGER_REJECTED;
  const patch = { hr_status: status, hr_managerstatus: decision, hr_approvedby: by?.name || '', hr_approveddate: today() };
  // Persist the rejection reason (shown to the employee) without losing their original remarks.
  if (decision === 'rejected') {
    patch.hr_remarks = row.hr_remarks ? `Rejected: ${rejectReason}\n(Original remarks: ${row.hr_remarks})` : `Rejected: ${rejectReason}`;
  }
  // Condition the write on the ETag. If another HR Manager / Super Admin decided between our read
  // and write, the ETag changed → Dataverse returns 412, surfaced as 409 WITHOUT overwriting the
  // first decision.
  try {
    await d365.update(LATE, id, patch, { ifMatch: etag });
  } catch (err) {
    if (d365._isPreconditionFailed?.(err) || err?.response?.status === 412 || err?.status === 412) {
      const e = new Error('This request was already decided by another approver.'); e.status = 409; throw e;
    }
    throw err;
  }
  const label = REQ_LABEL[row.hr_requesttype] || 'Late Login';
  // Record approver ID + role (+ name/decision/timestamp on the record) for the audit trail.
  audit({ category: 'Attendance', type: `permission_${decision}`, title: `${label} ${decision}`, name: row.hr_employeename, meta: { by: by?.name, byId: by?.id, byRole: by?.role, decision, id } });
  // Notify the employee of the decision (best-effort).
  (async () => {
    const emp = await getEmployee(row.hr_employeeid);
    const to = emp?.hr_email && !requestNotify.isPlaceholderEmail(emp.hr_email) ? emp.hr_email : null;
    if (to && notif?.sendEmail) {
      const msg = decision === 'approved'
        ? `Your ${label} on ${time.fmtDate(row.hr_date)} has been approved by ${by?.name || 'your manager'}.`
        : `Your ${label} on ${time.fmtDate(row.hr_date)} has been rejected by ${by?.name || 'your manager'}.<br/>Reason: ${T._esc(rejectReason)}`;
      try { await notif.sendEmail(to, `${label} ${decision === 'approved' ? 'Approved' : 'Rejected'} (${time.fmtDate(row.hr_date)})`, `<p>Dear ${T._esc(row.hr_employeename || 'Employee')},</p><p>${msg}</p>`, { from: hrSender(), cc: mergeCc([infoSender()], { excludeTo: [to], from: hrSender() }), meta: { type: 'permission_policy' } }); } catch (_) {}
    }
  })().catch(() => {});
  return shape({ ...row, ...patch });
}

// Employee cancels their own submitted request (or HR).
async function cancel(id, by) {
  const row = await getRaw(id);
  await d365.update(LATE, id, { hr_status: 'cancelled' });
  audit({ category: 'Attendance', type: 'latelogin_cancelled', title: 'Late Login cancelled', name: row.hr_employeename, meta: { by: by?.name } });
  return shape({ ...row, hr_status: 'cancelled' });
}

/** Dashboard counts for an employee (or all, for HR). */
async function summary({ employeeId, month, requestType } = {}) {
  const rows = await list({ employeeId, month, requestType });
  const n = (s) => rows.filter(r => r.status === s).length;
  return {
    total: rows.length,
    submitted: n('submitted'),
    completed: n('completed'),
    absentLeaveRequired: n('absent_leave_required'),
    cancelled: n('cancelled'),
    // legacy statuses (records created before Late Login became information-only)
    pending: n('pending'), approved: n('approved'), rejected: n('rejected'),
  };
}

// A recorded late login means the employee was PRESENT-but-late that day: 'submitted'
// (claimed), 'completed' (verified check-in) — plus legacy 'approved'. It is NOT
// 'absent_leave_required' / 'rejected' / 'cancelled'. Used only to LABEL the attendance
// grid ("Late Present"); it never changes the computed attendance status.
// A recorded late login (present-but-late) in ANY of these states: legacy submitted/completed/
// approved, plus the policy states that still mean "a late login happened that day"
// (auto_approved, manager_pending/approved, cl_deducted, hr_review). manager_rejected and
// cancelled are NOT present-late.
const PRESENT_LATE_STATUSES = `(hr_status eq 'submitted' or hr_status eq 'completed' or hr_status eq 'approved' or hr_status eq 'auto_approved' or hr_status eq 'manager_pending' or hr_status eq 'manager_approved' or hr_status eq 'cl_deducted' or hr_status eq 'hr_review')`;
// The "Late Present" label is for LATE LOGIN only — the shared table also holds Early Logout
// permission records, which must NEVER label a day as late-present. `ne 'early_logout'` is
// null-safe in OData (a legacy row with no request type evaluates true), so older Late Login
// records keep their existing behaviour.
const NOT_EARLY_LOGOUT = `hr_requesttype ne 'early_logout'`;

/** Is there a recorded (present-late) late login for this employee on this date? */
async function approvedOn(employeeId, date) {
  try {
    const { data } = await d365.getList(LATE, {
      select: 'hr_lateloginid',
      filter: `hr_employeeid eq '${esc(employeeId)}' and hr_date eq '${esc(String(date).slice(0, 10))}' and ${PRESENT_LATE_STATUSES} and ${NOT_EARLY_LOGOUT}`, top: 1,
    });
    return !!(data && data[0]);
  } catch { return false; }
}

/**
 * A Set of `${employeeId}|${date}` for every present-late late login in a window —
 * used by the attendance list to label days without extra per-row queries.
 * Best-effort: any failure (e.g. table not yet provisioned) yields an empty Set.
 */
async function approvedSet({ from, to, employeeId } = {}) {
  try {
    const filters = [PRESENT_LATE_STATUSES, NOT_EARLY_LOGOUT];
    if (employeeId) filters.push(`hr_employeeid eq '${esc(employeeId)}'`);
    if (from) filters.push(`hr_date ge '${esc(String(from).slice(0, 10))}'`);
    if (to) filters.push(`hr_date le '${esc(String(to).slice(0, 10))}'`);
    const { data } = await d365.getList(LATE, { select: 'hr_employeeid,hr_date', filter: filters.join(' and '), top: 5000 });
    return new Set((data || []).map(r => `${r.hr_employeeid}|${String(r.hr_date || '').slice(0, 10)}`));
  } catch { return new Set(); }
}

// FINALLY-approved only (auto-approved or HR/manager-approved). Pending / rejected / cancelled /
// submitted are deliberately excluded — a day is labelled with its request type only once the
// request is actually approved (task rule 4). Reuses the SAME statuses as the OT-deduction gate.
const APPROVED_PERMISSION_STATUSES = `(hr_status eq '${PP.STATUS.AUTO_APPROVED}' or hr_status eq '${PP.STATUS.MANAGER_APPROVED}')`;

/**
 * Map of `${employeeId}|${date}` → approved permission request type ('early_logout' | 'late_login')
 * for a date window. Lets the attendance grid label a row with the ACTUAL approved request type
 * (Early Logout / Late Login) in ONE query — no per-row lookups. Only FINALLY approved records
 * qualify (auto/manager approved); pending / rejected / cancelled are excluded at the query. If a
 * day has BOTH an approved early_logout and late_login (rare), early_logout wins — it is the one
 * tied to the short/early-exit half day. Best-effort: any failure (incl. the requesttype column
 * not provisioned) yields an empty Map, so the grid simply shows no extra label (task rule 3).
 */
async function approvedPermissionTypeMap({ from, to, employeeId } = {}) {
  try {
    const filters = [APPROVED_PERMISSION_STATUSES, `(hr_requesttype eq 'early_logout' or hr_requesttype eq 'late_login')`];
    if (employeeId) filters.push(`hr_employeeid eq '${esc(employeeId)}'`);
    if (from) filters.push(`hr_date ge '${esc(String(from).slice(0, 10))}'`);
    if (to) filters.push(`hr_date le '${esc(String(to).slice(0, 10))}'`);
    const { data } = await d365.getList(LATE, { select: 'hr_employeeid,hr_date,hr_requesttype', filter: filters.join(' and '), top: 5000 });
    const map = new Map();
    for (const r of (data || [])) {
      const key = `${r.hr_employeeid}|${String(r.hr_date || '').slice(0, 10)}`;
      const type = String(r.hr_requesttype || 'late_login');
      if (map.get(key) === 'early_logout') continue;   // early_logout already won for this day
      map.set(key, type);
    }
    return map;
  } catch { return new Map(); }
}

// Marker that distinguishes a SCANNER-created (punch-only) record from an employee-submitted
// one — so the scanner can reconcile/reverse only its OWN records, and the UI can badge them.
const AUTO_CREATED_BY = 'Late Login Policy (auto)';

/** The non-cancelled late_login record for (employee, date), or null. Used by the scanner to
 *  reconcile a punch with an existing permission request → the SAME event is counted once.
 *  With { strict:true } a lookup FAILURE re-throws instead of returning null, so a caller can
 *  tell "no matching request exists" apart from "could not determine" — the latter must NOT be
 *  treated as a no-request event (spec §2: never warn when the request lookup is ambiguous). */
async function existingLateFor(employeeId, date, requestType = 'late_login', { strict = false } = {}) {
  try {
    const { data } = await d365.getList(LATE, {
      select: 'hr_lateloginid,hr_status,hr_createdby,hr_date,hr_employeeid,hr_employeename,hr_requesttype,hr_actualtime',
      filter: `hr_employeeid eq '${esc(employeeId)}' and hr_date eq '${esc(String(date).slice(0, 10))}' and hr_requesttype eq '${esc(requestType)}' and hr_status ne 'cancelled'`, top: 1,
    });
    return (data && data[0]) || null;
  } catch (e) { if (strict) throw e; return null; }
}

/**
 * Record a PUNCH-ONLY Late Login event (no permission request was submitted). It shares the SAME
 * one monthly auto-approval sequence as manual requests: the 1st–3rd qualifying Late Logins this
 * month (manual or punch, counted together) → auto_approved; the 4th+ → manager_pending (HR/Admin
 * decide). hr_createdby = AUTO_CREATED_BY preserves the system source for the UI badge only.
 * Creates an auto-tagged hr_lateLogin record (the auditable event identity) and NEVER touches
 * attendance punches or the leave/CL/salary ledger (no deduction of any kind). The dedupe guard
 * (existingLateFor) shares the request path's key, so a punch event and a manual request for the
 * same (employee, date) can never both create a record. Returns { recordId, status }.
 */
async function recordPunchLateEvent({ employeeId, employeeName, date, firstPunch, shiftStart, createdBy }) {
  const ds = String(date).slice(0, 10);
  const month = ds.slice(0, 7);
  const requestType = 'late_login';
  const name = employeeName || '';
  // DEFENCE IN DEPTH (spec §3): never create/penalise a pre-effective event, even if a caller
  // forgets the gate. The scanner already gates; this makes the function safe on its own.
  if (!PP.effectiveFor(ds)) return { skipped: 'pre_effective' };

  // Serialise per (type, employee, date) WITHIN this process, and RE-CHECK existence inside the
  // lock so two same-process scanner/record calls for one event cannot both create a record.
  // (Process-local only — see concurrency.util; cross-worker races rely on the event-keyed CL
  // debit + the daily reconciliation pass for financial safety.)
  const lockKey = `late:${requestType}:${employeeId}:${ds}`;
  return withKeyLock(lockKey, async () => {
    // STRICT: a lookup FAILURE here must abort (throw) — never fall through and create a record
    // (and a no-request warning) when we cannot confirm whether a matching request already exists.
    const already = await existingLateFor(employeeId, ds, requestType, { strict: true });
    if (already) return { recordId: already.hr_lateloginid, status: already.hr_status, skipped: 'exists' };

    // Auto-detected / system-generated Late Login — same ONE monthly sequence as manual requests
    // (punch-only records now count toward and receive the first-3 auto-approval; 4th+ →
    // manager_pending). The source is preserved in hr_createdby = AUTO_CREATED_BY purely so the UI
    // can badge "Punch-only" vs "Manual"; it no longer changes the approval outcome. The tier is
    // computed INSIDE the lock, AFTER the existence re-check, so a single event is counted once.
    // No attendance punch is inserted/modified and no CL/leave/salary is ever written.
    const priorQualifying = await qualifyingCount(employeeId, month, requestType);
    const decision = PP.decideLateLogin(priorQualifying);
    const status = decision.outcome;
    let payload = {
      hr_name: `${name || employeeId} · Late Login (auto) · ${ds}`.slice(0, 250),
      hr_employeeid: String(employeeId), hr_employeename: name, hr_date: ds, hr_month: month,
      hr_expectedtime: String(shiftStart || ''), hr_actualtime: String(firstPunch || ''),
      hr_reason: 'Auto-detected late punch-in (no permission request)', hr_remarks: `Punch-in ${firstPunch || ''}`,
      hr_status: status, hr_managerstatus: status === PP.STATUS.MANAGER_PENDING ? 'pending' : '',
      hr_createdby: AUTO_CREATED_BY, hr_requesttype: requestType, hr_ip: '',
    };
    let created;
    for (let i = 0; i < 5; i++) {
      try { created = await d365.create(LATE, payload); break; }
      catch (err) { if (d365._isMissingProperty?.(err)) { const prop = d365._missingPropertyName?.(err); if (prop && payload[prop] !== undefined) { delete payload[prop]; continue; } } throw err; }
    }
    audit({ category: 'Attendance', type: 'latelogin_auto_detected', title: 'Late Login auto-detected', name, meta: { date: ds, status, policyEvent: decision.n, outcome: status } });
    // Only the 4th+ event (manager_pending) needs an HR/Admin decision → send the SAME
    // approval-required email manual 4th+ requests send. An auto_approved punch (1st–3rd) is
    // approval-only, so NO email is sent (nothing to decide), matching the manual auto-approved
    // path. Best-effort (never blocks the record); reached ONLY when a NEW record is created (a
    // duplicate punch returns `skipped: 'exists'` above), and notifyEarlyLogoutApprovalRequired
    // dedupes via the ledger per (employee, date, type), so a repeat can never duplicate the email.
    if (status === PP.STATUS.MANAGER_PENDING) {
      notifyEarlyLogoutApprovalRequired({ employeeId, employeeName: name, requestType, date: ds, actualTime: firstPunch, reason: payload.hr_reason, status, createdon: created?.createdon })
        .catch(e => global.logger?.warn?.(`[late-login] auto approval-required notify error: ${e.message}`));
    }
    return { recordId: created.hr_lateloginid, status };
  });
}

/** Cancel a SCANNER-created auto record when a later correction makes the day on-time. The
 *  revised policy applies NO leave/salary penalty, so this ONLY cancels the record — it never
 *  writes to the CL ledger. (Legacy penalty rows are never auto-reversed; they are flagged for an
 *  approved remediation plan by the reconciler.) Only auto records. */
async function reversePunchAutoRecord(record) {
  const id = record.hr_lateloginid;
  const ds = String(record.hr_date).slice(0, 10);
  try { await d365.update(LATE, id, { hr_status: 'cancelled', hr_remarks: 'Cancelled: attendance corrected to on-time (within grace)' }); } catch (e) { global.logger?.warn?.(`[late-login] auto cancel update failed for ${id}: ${e.message}`); }
  audit({ category: 'Attendance', type: 'latelogin_auto_cancelled', title: 'Late Login auto-cancelled (correction)', name: record.hr_employeename, meta: { date: ds } });
  return { cancelled: true };
}

/** Cancel a SCANNER-created AUTO record because leave/holiday/week-off now makes the date
 *  INELIGIBLE (e.g. a retrospectively-approved leave covers it). Only auto records; cancel-only
 *  (no ledger write). Idempotent: an already-cancelled record is left as-is. The event row and all
 *  notification-ledger audit are PRESERVED — only the status/remark change, so it stops counting. */
async function markAutoRecordIneligible(record, reason) {
  const id = record.hr_lateloginid;
  const ds = String(record.hr_date).slice(0, 10);
  if (String(record.hr_createdby) !== AUTO_CREATED_BY) return { skipped: 'not_auto' };
  if (String(record.hr_status) === 'cancelled') return { skipped: 'already_cancelled' };
  try { await d365.update(LATE, id, { hr_status: 'cancelled', hr_remarks: `Ineligible: ${reason || 'excused by leave'}` }); }
  catch (e) { global.logger?.warn?.(`[late-login] ineligible cancel failed for ${id}: ${e.message}`); return { error: e.message }; }
  audit({ category: 'Attendance', type: 'latelogin_excused', title: 'Late Login marked ineligible', name: record.hr_employeename, meta: { date: ds, reason } });
  return { cancelled: true, reason };
}

module.exports = {
  list, getRaw, shape, create, cancel, monthlyCount, qualifyingCount, monthlyUsage, managerDecision,
  summary, approvedOn, approvedSet, approvedPermissionTypeMap, policy, REQ_LABEL,
  lateByMinutes, emailLateLoginInfoToHR, emailLeaveRequired, hasCheckIn, verifyTodaysAttendance,
  resolveShiftStart, resolveShiftEnd, resolveShiftWindow,
  evaluatePermission, permissionMinutes, rangeMessage, MAX_PERMISSION_MINUTES, LIMIT_MESSAGE,
  overtimeDeductionHours, deductsOvertime, OT_DEDUCTING_STATUSES,
  EARLY_LOGOUT_MAX_MINUTES, EARLY_LIMIT_MESSAGE, maxMinutesFor, limitMessageFor,
  lastPunchFor, earlyLogoutPreview,
  existingLateFor, recordPunchLateEvent, reversePunchAutoRecord, markAutoRecordIneligible, AUTO_CREATED_BY,
  notifyPolicyOutcome, notifyEarlyLogoutApprovalRequired, hrManagerEmails, superAdminEmails,
};
