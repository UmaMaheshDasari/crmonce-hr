/**
 * Partial-day reminder scanner — nudges an employee whose worked time fell short of a full day
 * WITHOUT the applicable approved application (exactly the days monthly-balance firm-deducts):
 *   • below 5h → apply for Half-Day leave   • 5–7h → submit a Late Login / Early Logout request.
 *
 * Verifies: correct reminder TYPE per band; approved leave / approved Early-Logout-Hour-Adjustment
 * suppress the reminder; PENDING is not treated as approved; full days are untouched; duplicate
 * prevention via the ledger (employee|date|type); routing From HR@ / To employee / CC info@;
 * feature gate (effective date + settings). In-memory ledger + mocked transport — no network.
 */
process.env.NODE_ENV = 'test';
process.env.EMAIL_DRY_RUN = 'true';
process.env.TENANT_MAIL_DOMAINS = 'crmonce.com';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const attnCfg = require('../src/services/attendance.config');
const shiftHistory = require('../src/services/shift-history.service');
const payrollSettings = require('../src/services/payroll-settings.service');
const notif = require('../src/services/notification.service');
const ledger = require('../src/services/notification-ledger.service');
const svc = require('../src/services/partial-day-reminder.service');

const dstr = (d) => String(d ?? '').slice(0, 10);
const toOf = (r) => r.body.message.toRecipients.map((x) => x.emailAddress.address);
const ccOf = (r) => r.body.message.ccRecipients.map((x) => x.emailAddress.address);

// In-memory ledger store (mirrors the Dataverse key semantics) for dedupe + lastSentOn.
function memStore() {
  const rows = [];
  return {
    rows,
    async hasSent(e, d, t) { return rows.some((r) => r.employeeId === e && r.date === dstr(d) && r.type === t && r.status === 'sent'); },
    async claim() { return { won: true, id: null }; },
    async finalize(_id, rec) { rows.push({ ...rec, date: dstr(rec.date) }); },
    async record(rec) { rows.push({ ...rec, date: dstr(rec.date) }); },
    async lastSentOn(e, t) { const s = rows.filter((r) => r.employeeId === e && r.type === t && r.status === 'sent').map((r) => r.date).sort(); return s.length ? s[s.length - 1] : null; },
  };
}

const DATE = '2026-08-28';   // a Friday, on/after the 2026-08-01 effective date
const EMP = { hr_hremployeeid: 'E1', hr_hremployee1: 'Arjun', hr_email: 'arjun@crmonce.com' };
const SHIFT = { name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 };
const RULES_ON = { effectiveDate: '2026-08-01', enableMonthlyHourBalance: true, enableHourlyShortageDeduction: true };

function rec(date, punches) { return { hr_hrattendanceid: `a-${date}`, hr_date: date, hr_allpunches: JSON.stringify(punches), hr_punchcount: punches.length }; }
function empFromFilter(opts, key) { const m = new RegExp(`${key} eq '([^']+)'`).exec((opts && opts.filter) || ''); return m ? m[1] : null; }

/** Run scanDate for ONE date with per-employee stubbed attendance / leave / adjustment data. */
async function scan({ employees = [EMP], recByEmp = {}, leavesByEmp = {}, adjByEmp = {}, lateByEmp = {}, date = DATE, rules = RULES_ON, holidays = [], weekOff = [] } = {}) {
  const orig = { glo: d365.getListOptional, gl: d365.getList, sr: shiftHistory.resolveShiftForDate, ps: payrollSettings.getResolved, woff: attnCfg.weekOffDays };
  attnCfg.weekOffDays = weekOff; attnCfg.setDynamicHolidays(holidays);
  payrollSettings.getResolved = async () => ({ attendanceRules: rules });
  shiftHistory.resolveShiftForDate = async () => SHIFT;
  const LEAVE = d365.constructor.entities.leave;
  const REQ = d365.constructor.entities.attendanceRequest;
  const LATE = d365.constructor.entities.lateLogin;
  d365.getListOptional = async (entity, opts) => {
    if (entity === LEAVE) return { data: leavesByEmp[empFromFilter(opts, '_hr_hremployee_value')] || [] };
    if (entity === REQ) return { data: (adjByEmp[empFromFilter(opts, 'hr_employeeid')] || []).filter((a) => a.hr_status === 'approved') };   // server filters pending out
    if (entity === LATE) return { data: lateByEmp[empFromFilter(opts, 'hr_employeeid')] || [] };   // self-service permissions (hr_latelogins)
    return { data: [] };
  };
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.attendance) { const r = recByEmp[empFromFilter(opts, '_hr_hremployee_value')]; return { data: r ? [r] : [] }; }
    return { data: [] };
  };
  try { return await svc.scanDate(date, { employees }); }
  finally { d365.getListOptional = orig.glo; d365.getList = orig.gl; shiftHistory.resolveShiftForDate = orig.sr; payrollSettings.getResolved = orig.ps; attnCfg.weekOffDays = orig.woff; attnCfg.setDynamicHolidays([]); }
}

let sent;
beforeEach(() => { ledger.setStore(memStore()); sent = []; notif.setTransport((req) => sent.push(req)); notif.clearOutbox(); });
afterEach(() => { ledger.setStore(null); notif.resetTransport(); notif.clearOutbox(); });

// ── Pure classifier ────────────────────────────────────────────────────────────
test('classify: a full-day present (≥7h) → no reminder', () => {
  assert.equal(svc.classifyPartialDay({ status: 'present', effectiveHours: 9 }), null);
});
test('classify: <5h, no application → Half-Day leave reminder; shortage = 9 − worked', () => {
  const d = svc.classifyPartialDay({ status: 'half_day', effectiveHours: 4.22 });   // 4h13m
  assert.equal(d.band, 'below5');
  assert.equal(d.reminderType, svc.TYPE.halfDayLeave);
  assert.equal(d.shortageHours, 4.78);
});
test('classify: 5–7h, no application → Late/Early reminder; shortage = 9 − worked', () => {
  const d = svc.classifyPartialDay({ status: 'half_day', effectiveHours: 6.37 });   // 6h22m
  assert.equal(d.band, 'between5and7');
  assert.equal(d.reminderType, svc.TYPE.lateEarly);
  assert.equal(d.shortageHours, 2.63);
});
test('classify: exactly 5h → 5–7h band (not below-5)', () => {
  assert.equal(svc.classifyPartialDay({ status: 'half_day', effectiveHours: 5 }).band, 'between5and7');
});
test('classify: approved leave covers the day → no reminder', () => {
  assert.equal(svc.classifyPartialDay({ status: 'half_day', effectiveHours: 4, hasApprovedLeave: true }), null);
});
test('classify: approved Early-Logout/Hour-Adjustment hours > 0 → no reminder (poolable)', () => {
  assert.equal(svc.classifyPartialDay({ status: 'half_day', effectiveHours: 6, approvedAdjustmentHours: 3 }), null);
});
test('hoursLabel: decimal hours → h/m label', () => {
  assert.equal(svc.hoursLabel(4.78), '4h 47m');
  assert.equal(svc.hoursLabel(6.37), '6h 22m');
  assert.equal(svc.hoursLabel(9), '9h');
  assert.equal(svc.hoursLabel(0), '0h');
});

// ── Scanner integration ──────────────────────────────────────────────────────────
test('Rule 1: <5h worked, NO application → ONE Half-Day-leave reminder (From HR / To employee / CC info)', async () => {
  const r = await scan({ recByEmp: { E1: rec(DATE, ['09:00', '13:13']) } });   // 4h13m
  assert.equal(r.sent, 1);
  assert.equal(r.halfDayLeave, 1);
  assert.equal(r.lateEarly, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(toOf(sent[0]), ['arjun@crmonce.com']);
  assert.ok(!ccOf(sent[0]).includes('arjun@crmonce.com'), 'employee is never CC');
  assert.ok(ccOf(sent[0]).length >= 1, 'CC info@');
  assert.match(sent[0].body.message.subject, /Half-Day leave/i);
});

test('Rule 2: 6h22m worked, NO application → ONE Late/Early reminder', async () => {
  const r = await scan({ recByEmp: { E1: rec(DATE, ['09:00', '15:22']) } });   // 6h22m
  assert.equal(r.sent, 1);
  assert.equal(r.lateEarly, 1);
  assert.equal(r.halfDayLeave, 0);
  assert.match(sent[0].body.message.subject, /Late Login \/ Early Logout/i);
});

test('<5h WITH approved half-day leave → excused, NO reminder', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '13:00']) },   // 4h
    leavesByEmp: { E1: [{ hr_fromdate: DATE, hr_todate: DATE, hr_status: 123140001, hr_halfday: 'true' }] },
  });
  assert.equal(r.sent, 0);
  assert.equal(r.excusedLeave, 1);
  assert.equal(sent.length, 0);
});

test('6h WITH approved Early-Logout → waived, NO reminder', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '15:00']) },   // 6h
    adjByEmp: { E1: [{ hr_attendancedate: DATE, hr_punchtype: 'early_logout', hr_status: 'approved', hr_adjustmenthours: '3' }] },
  });
  assert.equal(r.sent, 0);
  assert.equal(r.waivedAdjustment, 1);
  assert.equal(sent.length, 0);
});

test('6h with PENDING Early-Logout → still reminded (pending ≠ approved)', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '15:00']) },
    adjByEmp: { E1: [{ hr_attendancedate: DATE, hr_punchtype: 'early_logout', hr_status: 'pending', hr_adjustmenthours: '3' }] },
  });
  assert.equal(r.sent, 1);
  assert.equal(r.lateEarly, 1);
});

// ── Self-service permissions in hr_latelogins (the reported secondary bug) ──
// The reminder used to read Early Logout ONLY from the legacy attendanceRequest table, so a real
// approved Early Logout / Late Login submitted through the permission flow (hr_latelogins) was
// invisible and the reminder was sent anyway. These lock in that an APPROVED hr_latelogins record
// waives the reminder, while a non-approved one does not.
test('6h with approved Early-Logout in hr_latelogins → waived, NO reminder (the fix)', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '15:00']) },   // 6h
    lateByEmp: { E1: [{ hr_date: DATE, hr_requesttype: 'early_logout', hr_status: 'manager_approved', hr_expectedtime: '18:00', hr_actualtime: '15:00' }] },
  });
  assert.equal(r.sent, 0);
  assert.equal(r.waivedAdjustment, 1);
  assert.equal(sent.length, 0);
});

test('6h with approved Late Login in hr_latelogins → waived, NO reminder (same rule for both types)', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['11:00', '17:00']) },   // 6h, came in late
    lateByEmp: { E1: [{ hr_date: DATE, hr_requesttype: 'late_login', hr_status: 'auto_approved', hr_expectedtime: '09:00', hr_actualtime: '11:00' }] },
  });
  assert.equal(r.sent, 0);
  assert.equal(r.waivedAdjustment, 1);
  assert.equal(sent.length, 0);
});

test('6h with manager_pending Early-Logout in hr_latelogins → still reminded (not finally approved)', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '15:00']) },
    lateByEmp: { E1: [{ hr_date: DATE, hr_requesttype: 'early_logout', hr_status: 'manager_pending', hr_expectedtime: '18:00', hr_actualtime: '15:00' }] },
  });
  assert.equal(r.sent, 1);
  assert.equal(r.lateEarly, 1);
});

test('6h with manager_rejected Early-Logout in hr_latelogins → still reminded', async () => {
  const r = await scan({
    recByEmp: { E1: rec(DATE, ['09:00', '15:00']) },
    lateByEmp: { E1: [{ hr_date: DATE, hr_requesttype: 'early_logout', hr_status: 'manager_rejected', hr_expectedtime: '18:00', hr_actualtime: '15:00' }] },
  });
  assert.equal(r.sent, 1);
  assert.equal(r.lateEarly, 1);
});

test('full-day present (9h) → no reminder, unchanged behaviour', async () => {
  const r = await scan({ recByEmp: { E1: rec(DATE, ['09:00', '18:00']) } });
  assert.equal(r.sent, 0);
  assert.equal(r.notPartial, 1);
  assert.equal(sent.length, 0);
});

test('duplicate prevention: a second scan of the same day sends NO second email', async () => {
  const args = { recByEmp: { E1: rec(DATE, ['09:00', '13:13']) } };
  const r1 = await scan(args);
  const r2 = await scan(args);   // same ledger store (set in beforeEach) → deduped
  assert.equal(r1.sent, 1);
  assert.equal(r2.sent, 0);
  assert.equal(r2.held, 1);
  assert.equal(sent.length, 1, 'exactly one email across both runs');
});

test('feature OFF (hourly shortage deduction disabled) → no reminders', async () => {
  const r = await scan({ recByEmp: { E1: rec(DATE, ['09:00', '13:13']) }, rules: { ...RULES_ON, enableHourlyShortageDeduction: false } });
  assert.equal(r.skipped, 'inactive');
  assert.equal(sent.length, 0);
});

test('pre-effective date → skipped (not retroactive)', async () => {
  const r = await scan({ date: '2026-07-20', recByEmp: { E1: rec('2026-07-20', ['09:00', '13:13']) } });
  assert.equal(r.skipped, 'inactive');
  assert.equal(sent.length, 0);
});

test('no attendance record (absent) → not our concern, no reminder', async () => {
  const r = await scan({ recByEmp: {} });
  assert.equal(r.noPunch, 1);
  assert.equal(r.sent, 0);
});

test('employee without an email → skipped, no send', async () => {
  const r = await scan({ employees: [{ ...EMP, hr_email: '' }], recByEmp: { E1: rec(DATE, ['09:00', '13:13']) } });
  assert.equal(r.skippedNoEmail, 1);
  assert.equal(sent.length, 0);
});

test('two employees, different bands → one of each reminder', async () => {
  const e2 = { hr_hremployeeid: 'E2', hr_hremployee1: 'Pavan', hr_email: 'pavan@crmonce.com' };
  const r = await scan({
    employees: [EMP, e2],
    recByEmp: { E1: rec(DATE, ['09:00', '13:13']), E2: rec(DATE, ['09:00', '15:21']) },   // 4h13m / 6h21m
  });
  assert.equal(r.sent, 2);
  assert.equal(r.halfDayLeave, 1);
  assert.equal(r.lateEarly, 1);
});

// ── window helper ────────────────────────────────────────────────────────────────
test('resolveWindow: default 3, clamps to [1,31]', () => {
  assert.equal(svc.resolveWindow(), 3);
  assert.equal(svc.resolveWindow(1), 1);
  assert.equal(svc.resolveWindow(0), 1);
  assert.equal(svc.resolveWindow(99), 31);
  assert.equal(svc.resolveWindow(7), 7);
});
