/**
 * Late Login monthly auto-approval policy + reason-source validation (NO deduction of any kind).
 *
 *   • Reason source is derived from the TRUSTED server-set hr_createdby, never from reason text:
 *     manual submissions carry the signed-in user (route sets it); auto-detected punch records
 *     carry AUTO_CREATED_BY. The source is preserved for the UI badge only.
 *   • ONE combined monthly sequence: manual AND auto-detected punch records count together.
 *     1st–3rd qualifying events/month → auto_approved; 4th+ → manager_pending (HR/Admin approval).
 *   • A blank/whitespace manual reason is rejected (400) by the service (backend-authoritative).
 *   • No CL/leave/salary/attendance/payroll side effect ever (approval only).
 *   • Early Logout behaviour is unchanged.
 * d365 + leave engine + notifications are stubbed — no network, no real email.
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
const payrollSettings = require('../src/services/payroll-settings.service');
const leaveEngine = require('../src/services/leave-engine.service');
const notif = require('../src/services/notification.service');
const ledger = require('../src/services/notification-ledger.service');
const lateLogin = require('../src/services/late-login.service');
const router = require('../src/modules/attendance/late-login.routes');

const EMP = d365.constructor.entities.employee;
const LATE = d365.constructor.entities.lateLogin;
const AUTO = lateLogin.AUTO_CREATED_BY;
const TODAY = new Date().toISOString().slice(0, 10);

let orig, creates, ledgerWrites, mailed;
beforeEach(() => {
  orig = {
    gio: d365.getByIdOptional, gl: d365.getList, glo: d365.getListOptional, cr: d365.create, up: d365.update,
    ps: payrollSettings.getResolved, add: leaveEngine.addLedgerEntry, se: notif.sendEmail, nu: notif.notifyUser, bc: notif.broadcast, so: ledger.sendOnce,
  };
  creates = []; ledgerWrites = []; mailed = [];
  // Stub the notification ledger so background approval emails never write via d365.create
  // (which would otherwise pollute `creates`). We assert on `mailed`/status, not on ledger I/O.
  ledger.sendOnce = async () => ({ sent: true });
  payrollSettings.getResolved = async () => ({ lateLogin: { maxPerMonth: 3, backdatedDays: 30, allowFuture: true, attendanceMode: 'late_present' } });
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00', hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp', hr_employeeid: 'EMP1' } : {});
  d365.getListOptional = async () => ({ data: [] });
  d365.create = async (_e, payload) => { creates.push(payload); return { hr_lateloginid: 'REC' + creates.length }; };
  leaveEngine.addLedgerEntry = async (e) => { ledgerWrites.push(e); return {}; };
  notif.sendEmail = async (to, subject, html, opts) => { mailed.push({ to, subject, opts }); return { success: true }; };
  notif.notifyUser = () => {}; notif.broadcast = () => {};
});
afterEach(() => {
  d365.getByIdOptional = orig.gio; d365.getList = orig.gl; d365.getListOptional = orig.glo; d365.create = orig.cr; d365.update = orig.up;
  payrollSettings.getResolved = orig.ps; leaveEngine.addLedgerEntry = orig.add; ledger.sendOnce = orig.so;
  notif.sendEmail = orig.se; notif.notifyUser = orig.nu; notif.broadcast = orig.bc;
});

// Build the month-count getList: `rows` are the prior qualifying records this month.
function monthRows(rows) {
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };          // duplicate guard → none today
    if (entity === LATE && /hr_month eq/.test(f)) return { data: rows };        // prior monthly records
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };      // recipients
    return { data: [] };
  };
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const mk = (over = {}) => ({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, actualTime: '09:30', reason: 'bus late', requestType: 'late_login', createdBy: 'Emp User', ...over });

// ── 1. Valid manual reason: first three auto-approved ────────────────────────
test('valid manual reason: 1st/2nd/3rd this month → auto_approved, no CL', async () => {
  for (const prior of [0, 1, 2]) {
    creates = []; ledgerWrites = [];
    monthRows(Array.from({ length: prior }, () => ({ hr_status: 'auto_approved' })));   // all manual (no AUTO marker)
    const r = await lateLogin.create(mk());
    assert.strictEqual(r.record.status, 'auto_approved', `prior ${prior} → auto_approved`);
    assert.strictEqual(creates[0].hr_managerstatus, '');
    assert.strictEqual(ledgerWrites.length, 0, 'never a CL/leave write');
  }
});

// ── 2. Valid manual reason: fourth and later manager-pending ─────────────────
test('valid manual reason: 4th and 7th this month → manager_pending, no CL', async () => {
  for (const prior of [3, 6]) {
    creates = []; ledgerWrites = [];
    monthRows(Array.from({ length: prior }, () => ({ hr_status: 'auto_approved' })));
    const r = await lateLogin.create(mk());
    assert.strictEqual(r.record.status, 'manager_pending', `prior ${prior} → manager_pending`);
    assert.strictEqual(creates[0].hr_managerstatus, 'pending');
    assert.strictEqual(ledgerWrites.length, 0, 'never a CL/leave write');
  }
});

// ── 3. Empty / whitespace reason rejected (backend-enforced) ─────────────────
test('empty reason → 400 (service-level validation)', async () => {
  monthRows([]);
  await assert.rejects(() => lateLogin.create(mk({ reason: '' })), (e) => e.status === 400 && /reason/i.test(e.message));
  assert.strictEqual(creates.length, 0, 'no record created for an invalid reason');
});
test('whitespace-only reason → 400 (not a genuine reason)', async () => {
  monthRows([]);
  await assert.rejects(() => lateLogin.create(mk({ reason: '    ' })), (e) => e.status === 400);
  assert.strictEqual(creates.length, 0);
});

// ── 4. Source is preserved but no longer changes the outcome ─────────────────
test('system source (createdBy = AUTO), 1st of month → auto_approved, source preserved', async () => {
  monthRows([]);   // zero prior → 1st event (any source) is auto-approved
  const r = await lateLogin.create(mk({ createdBy: AUTO, reason: 'Auto-detected late punch-in (no permission request)' }));
  assert.strictEqual(r.record.status, 'auto_approved', 'the 1st event of the month is auto-approved regardless of source');
  assert.strictEqual(creates[0].hr_managerstatus, '');
  assert.strictEqual(creates[0].hr_createdby, AUTO, 'source preserved for the UI badge');
  assert.strictEqual(ledgerWrites.length, 0);
});

test('recordPunchLateEvent, 1st of month → auto_approved, source preserved, no CL', async () => {
  monthRows([]);
  const r = await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(r.status, 'auto_approved');
  assert.strictEqual(creates[0].hr_createdby, AUTO);
  assert.strictEqual(creates[0].hr_managerstatus, '');
  assert.strictEqual(ledgerWrites.length, 0);
});

test('recordPunchLateEvent, 4th of month → manager_pending, source preserved, no CL', async () => {
  monthRows([{ hr_status: 'auto_approved' }, { hr_status: 'auto_approved' }, { hr_status: 'auto_approved' }]);
  const r = await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(r.status, 'manager_pending', '4th event (any source) → HR/Admin approval');
  assert.strictEqual(creates[0].hr_createdby, AUTO);
  assert.strictEqual(creates[0].hr_managerstatus, 'pending');
  assert.strictEqual(ledgerWrites.length, 0);
});

// ── 5. Punch-only records DO count toward the combined allowance ─────────────
test('3 prior qualifying events (any source) → next request is the 4th (manager_pending)', async () => {
  // The combined sequence counts every qualifying Late Login this month regardless of source,
  // so three prior events (here auto-detected) make the next request the 4th → manager_pending.
  monthRows([
    { hr_status: 'auto_approved', hr_createdby: AUTO },
    { hr_status: 'auto_approved', hr_createdby: AUTO },
    { hr_status: 'manager_approved', hr_createdby: AUTO },
  ]);
  const r = await lateLogin.create(mk());
  assert.strictEqual(r.record.status, 'manager_pending', 'punch-only records count toward the combined allowance');
});

// ── 5b. Mixed manual + punch share ONE sequence ──────────────────────────────
test('2 manual + 1 punch prior → next (4th) → manager_pending; different reasons do not matter', async () => {
  monthRows([
    { hr_status: 'auto_approved', hr_createdby: 'User A' },
    { hr_status: 'auto_approved', hr_createdby: AUTO },
    { hr_status: 'auto_approved', hr_createdby: 'User A' },
  ]);
  const r = await lateLogin.create(mk({ reason: 'a completely different reason' }));
  assert.strictEqual(r.record.status, 'manager_pending', 'one combined sequence across manual + punch; reason text is irrelevant');
});

// ── 6. Client cannot spoof a manual reason source (route sets it server-side) ─
test('route POST sets hr_createdby from the authenticated user, ignoring any client-supplied value', async () => {
  monthRows([]);
  const res = await new Promise((resolve) => {
    const req = { method: 'POST', url: '/', originalUrl: '/', headers: {}, user: { id: 'E1', name: 'Real User', role: 'employee' },
      body: { date: TODAY, actualTime: '09:30', reason: 'genuine', createdBy: AUTO, hr_status: 'auto_approved', employeeId: 'E9' }, params: {}, query: {} };
    const r = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(o) { resolve({ status: this.statusCode, body: o }); return this; } };
    router(req, r, (err) => resolve({ status: err?.status || 500, body: { error: err?.message } }));
  });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(creates[0].hr_createdby, 'Real User', 'createdBy comes from req.user, not the request body');
  assert.strictEqual(creates[0].hr_employeeid, 'E1', 'employee is forced to the caller (no spoofed employeeId)');
  assert.strictEqual(creates[0].hr_status, 'auto_approved', 'server computed the status; client cannot set it');
});

// ── 7. No deduction / payroll / attendance side effects (covered above) ──────
test('no CL/leave write across auto-approved, manager-pending, and auto-detected paths', async () => {
  monthRows([]);
  await lateLogin.create(mk());                                             // auto-approved
  monthRows(Array.from({ length: 4 }, () => ({ hr_status: 'auto_approved' })));
  await lateLogin.create(mk());                                             // manager-pending
  monthRows([]);
  await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(ledgerWrites.length, 0, 'the Late Login policy never writes to the leave/CL ledger');
});

// ── 8. Early Logout behaviour unchanged ──────────────────────────────────────
test('Early Logout 1st → manager_pending (policy path unchanged, independent of Late Login)', async () => {
  monthRows([]);
  const r = await lateLogin.create(mk({ requestType: 'early_logout', actualTime: '17:00', reason: 'appt' }));
  assert.strictEqual(r.record.status, 'manager_pending', 'Early Logout still requires HR approval');
  assert.strictEqual(ledgerWrites.length, 0);
});
