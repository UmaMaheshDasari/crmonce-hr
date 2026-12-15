/**
 * Late Login — HR/Admin APPROVAL workflow (NO deduction of any kind).
 *   • A submitted Late Login is created as manager_pending (see late-login create tests).
 *   • HR Manager AND Super Admin can Approve and Reject (route guard + managerDecision).
 *   • An ordinary employee is 403 at the route guard.
 *   • Rejection requires a reason; the employee is emailed the decision.
 *   • NO leave/salary/CL is ever written (approval only — never a penalty).
 * This mirrors the Early Logout workflow because managerDecision + the route are type-agnostic:
 * they act on ANY record in manager_pending regardless of requestType. d365 / notifications /
 * audit are stubbed — no network, no real email.
 */
process.env.NODE_ENV = 'test';
process.env.EMAIL_DRY_RUN = 'true';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const notif = require('../src/services/notification.service');
const activity = require('../src/services/activity.service');
const leaveEngine = require('../src/services/leave-engine.service');
const lateLogin = require('../src/services/late-login.service');
const router = require('../src/modules/attendance/late-login.routes');

const EMP = d365.constructor.entities.employee;

// Drive the REAL express router with a mock req/res (the inline isHR guard runs as in production).
function callRoute(method, url, user, body = {}, query = {}) {
  return new Promise((resolve) => {
    const req = { method, url, originalUrl: url, headers: {}, user, params: {}, body, query };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(obj) { resolve({ status: this.statusCode, body: obj }); return this; },
    };
    router(req, res, (err) => resolve({ status: err?.status || 500, body: { error: err?.message } }));
  });
}

let orig, updates, mailed, audits, ledgerWrites;
beforeEach(() => {
  orig = { gio: d365.getByIdOptional, up: d365.update, se: notif.sendEmail, nu: notif.notifyUser, bc: notif.broadcast, ar: activity.record, add: leaveEngine.addLedgerEntry };
  updates = []; mailed = []; audits = []; ledgerWrites = 0;
  notif.notifyUser = () => {}; notif.broadcast = () => {};
  notif.sendEmail = async (to, subject, html, opts) => { mailed.push({ to, subject, opts }); return { success: true }; };
  activity.record = (p) => { audits.push(p); };
  leaveEngine.addLedgerEntry = async () => { ledgerWrites++; return {}; };   // must stay 0 — Late Login never deducts
  // A manager_pending LATE LOGIN row with a valid ETag for the decision tests.
  const row = { hr_lateloginid: 'LL1', hr_employeeid: 'E1', hr_employeename: 'Emp', hr_status: 'manager_pending', hr_requesttype: 'late_login', hr_date: '2026-12-10', '@odata.etag': 'W/"1"' };
  d365.getByIdOptional = async (entity) => {
    if (entity === EMP) return { hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp' };
    return { ...row };
  };
  d365.update = async (_e, id, patch) => { updates.push(patch); return {}; };
});
afterEach(() => {
  Object.assign(d365, { getByIdOptional: orig.gio, update: orig.up });
  Object.assign(notif, { sendEmail: orig.se, notifyUser: orig.nu, broadcast: orig.bc });
  activity.record = orig.ar; leaveEngine.addLedgerEntry = orig.add;
});

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

// ── Both HR roles can APPROVE a Late Login via the route ─────────────────────
for (const role of ['hr_manager', 'super_admin']) {
  test(`${role} approves Late Login via route → manager_approved, employee emailed, NO deduction`, async () => {
    const res = await callRoute('PATCH', '/LL1/approve', { id: `U-${role}`, name: 'Approver', role });
    assert.strictEqual(res.status, 200, 'authorized → not 403');
    assert.strictEqual(res.body.status, 'manager_approved');
    assert.strictEqual(updates[0].hr_status, 'manager_approved');
    assert.strictEqual(updates[0].hr_managerstatus, 'approved');
    await flush();
    assert.ok(mailed.some(m => m.to === 'emp@crmonce.com' && /Approved/i.test(m.subject)), 'employee notified of approval');
    assert.strictEqual(ledgerWrites, 0, 'approval never writes CL/leave/salary');
  });
}

// ── Both HR roles can REJECT a Late Login (reason recorded, employee emailed) ──
for (const role of ['hr_manager', 'super_admin']) {
  test(`${role} rejects Late Login via route → manager_rejected, reason recorded, employee emailed`, async () => {
    const res = await callRoute('PATCH', '/LL1/reject', { id: `U-${role}`, name: 'Approver', role }, { reason: 'Not justified' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'manager_rejected');
    assert.strictEqual(updates[0].hr_managerstatus, 'rejected');
    assert.match(updates[0].hr_remarks, /Rejected: Not justified/, 'rejection reason persisted');
    await flush();
    assert.ok(mailed.some(m => m.to === 'emp@crmonce.com' && /Rejected/i.test(m.subject)), 'employee notified of rejection');
    assert.strictEqual(ledgerWrites, 0, 'rejection never writes CL/leave/salary');
  });
}

// ── Rejection reason is MANDATORY ────────────────────────────────────────────
test('reject Late Login without a reason → 400, no status change', async () => {
  const res = await callRoute('PATCH', '/LL1/reject', { id: 'U1', name: 'HR', role: 'hr_manager' }, {});
  assert.strictEqual(res.status, 400);
  assert.match(res.body.error, /rejection reason is required/i);
  assert.strictEqual(updates.length, 0, 'no record update when the reason is missing');
});

// ── An ordinary employee cannot approve/reject (403 at the route guard) ───────
test('employee attempts to approve a Late Login → 403, no status change', async () => {
  const res = await callRoute('PATCH', '/LL1/approve', { id: 'E1', name: 'Emp', role: 'employee' });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(updates.length, 0, 'no record update for an unauthorized caller');
});

// ── A second decision on an already-decided Late Login → 409 ─────────────────
test('a second decision on an already-decided Late Login → 409', async () => {
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp' }
    : { hr_lateloginid: 'LL1', hr_employeeid: 'E1', hr_status: 'manager_approved', hr_requesttype: 'late_login', hr_date: '2026-12-10' });
  const res = await callRoute('PATCH', '/LL1/reject', { id: 'U1', name: 'HR', role: 'hr_manager' }, { reason: 'x' });
  assert.strictEqual(res.status, 409, 'conflicting decision rejected');
  assert.strictEqual(updates.length, 0, 'status not changed by the conflicting attempt');
});
