/**
 * Monthly permission-policy notifications (EARLY LOGOUT only; revised policy — no penalty).
 *   1st–3rd qualifying event:
 *     • employee SUBMITTED a request (requested:true)  → AUTO-APPROVED → NO email (silent).
 *     • NO request (punch-only, requested:false)       → a "late without a request" warning.
 *   4th → HR warning · 5th → Super Admin final warning · 6th+ → HR/manager escalation — ALWAYS.
 * The 1st–3rd emails are keyed by the EVENT DATE; 4th/5th per month; 6th+ per event count.
 *
 * LATE LOGIN is EXEMPT from the Early-Logout monthly tier (notifyPolicyOutcome never fires for
 * it). It runs its own auto-approval policy over ONE combined monthly sequence (manual AND
 * auto-detected punch records counted together): the 1st–3rd events/month → auto_approved
 * (no email); the 4th+ → manager_pending + approval-required email. A punch record's source is
 * preserved (hr_createdby) for the UI badge only; an auto_approved punch sends NO email, while a
 * 4th+ punch sends the SAME approval-required email, deduped per (employee, date) so a repeated
 * punch never re-notifies. NO leave/salary/CL is ever touched (no deduction of any kind).
 * d365 / leave engine / notifications stubbed; no network.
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
const leaveEngine = require('../src/services/leave-engine.service');
const notif = require('../src/services/notification.service');
const ledger = require('../src/services/notification-ledger.service');
const PP = require('../src/services/permission-policy.service');
const lateLogin = require('../src/services/late-login.service');

const EMP = d365.constructor.entities.employee;
const LATE = d365.constructor.entities.lateLogin;
const flushUntil = async (fn, tries = 100) => { for (let i = 0; i < tries; i++) { if (fn()) return; await new Promise(r => setImmediate(r)); } };
const TODAY = new Date().toISOString().slice(0, 10);   // within the backdated window (runnable)

let orig, sent, ledgerWrites, mailed;
beforeEach(() => {
  orig = { gio: d365.getByIdOptional, gl: d365.getList, cr: d365.create, so: ledger.sendOnce, add: leaveEngine.addLedgerEntry, se: notif.sendEmail, nu: notif.notifyUser, bc: notif.broadcast };
  sent = [];
  ledgerWrites = 0;
  mailed = [];
  // Capture every policy email (ledger.sendOnce) and every direct email (notif.sendEmail).
  ledger.sendOnce = async (o) => { sent.push(o); return { sent: true }; };
  notif.sendEmail = async (to, subject, html, opts) => { mailed.push({ to, subject, opts }); return { success: true }; };
  leaveEngine.addLedgerEntry = async () => { ledgerWrites++; return {}; };   // must stay 0 at every tier
  notif.notifyUser = () => {}; notif.broadcast = () => {};
  // Employee + manager lookups; role-filtered recipient queries.
  d365.getByIdOptional = async (entity, id) => {
    if (entity !== EMP) return {};
    if (id === 'MGR') return { hr_email: 'boss@crmonce.com' };
    return { hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp', hr_department: 'Eng', _hr_manager_value: 'MGR', hr_employeeid: 'EMP1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00' };
  };
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === EMP && / or hr_role eq /.test(f)) return { data: [{ hr_email: 'hrteam@crmonce.com' }] };   // distinct from the HR@ sender
    if (entity === EMP) return { data: [{ hr_email: 'admin@crmonce.com' }] };
    return { data: [] };
  };
});
afterEach(() => { Object.assign(d365, { getByIdOptional: orig.gio, getList: orig.gl, create: orig.cr }); ledger.sendOnce = orig.so; leaveEngine.addLedgerEntry = orig.add; Object.assign(notif, { sendEmail: orig.se, notifyUser: orig.nu, broadcast: orig.bc }); });

// The policy notifier is exercised with EARLY LOGOUT (the only tiered type).
const notify = (over) => lateLogin.notifyPolicyOutcome({ employeeId: 'E1', name: 'Emp', label: 'Early Logout', requestType: 'early_logout', date: '2026-11-05', decision: PP.decide(0), requested: false, ...over });

// ── 1st–3rd: AUTO-APPROVED with a request → NO email (silent) ────────────────
test('Early Logout 1st/2nd/3rd WITH a request → auto-approved → NO email sent', async () => {
  for (const [prior, date] of [[0, '2026-11-03'], [1, '2026-11-10'], [2, '2026-11-18']]) {
    sent = [];
    await notify({ date, decision: PP.decide(prior), requested: true });
    assert.strictEqual(sent.length, 0, 'auto-approved Early Logout must not send an approval/confirmation email');
  }
  assert.strictEqual(ledgerWrites, 0, 'no CL/leave write for an auto-approved request');
});

// ── 1st–3rd: no-request warning when NOT requested ───────────────────────────
test('Early Logout 1st/2nd/3rd WITHOUT a request → "without a request" warning, keyed per event date', async () => {
  for (const [prior, date] of [[0, '2026-11-04'], [1, '2026-11-11'], [2, '2026-11-20']]) {
    sent = [];
    await notify({ date, decision: PP.decide(prior), requested: false });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].type, 'LATE_LOGIN_NO_REQUEST');
    assert.strictEqual(sent[0].to, 'emp@crmonce.com');
    assert.deepStrictEqual(sent[0].cc, ['info@crmonce.com'], 'no-request nudge CC = INFO mailbox only (§E)');
    assert.strictEqual(sent[0].date, date);
    assert.match(sent[0].subject, /Without a Request/i);
  }
  assert.strictEqual(ledgerWrites, 0);
});

test('two different-date events are NOT collapsed onto one key (count alone is never the key)', async () => {
  await notify({ date: '2026-11-05', decision: PP.decide(0), requested: false });   // 1st
  await notify({ date: '2026-11-12', decision: PP.decide(1), requested: false });   // 2nd
  assert.deepStrictEqual(sent.map(s => s.date), ['2026-11-05', '2026-11-12']);
  assert.strictEqual(new Set(sent.map(s => `${s.type}|${s.date}`)).size, 2, 'distinct ledger keys');
});

// ── 4th / 5th / 6th: preserved escalations, regardless of request status ──────
for (const requested of [true, false]) {
  test(`Early Logout 4th → HR warning (cc HR) regardless of request status (requested=${requested}), keyed per month`, async () => {
    await notify({ date: '2026-11-21', decision: PP.decide(3), requested });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].type, 'LATE_LOGIN_HR_WARNING');
    assert.strictEqual(sent[0].to, 'emp@crmonce.com');
    assert.deepStrictEqual(sent[0].cc, ['hrteam@crmonce.com', 'info@crmonce.com']);   // HR recipients + §E info@
    assert.strictEqual(sent[0].date, '2026-11-01', 'monthly key');
    assert.strictEqual(ledgerWrites, 0);
  });

  test(`Early Logout 5th → Super Admin FINAL warning regardless of request status (requested=${requested})`, async () => {
    await notify({ date: '2026-11-22', decision: PP.decide(4), requested });
    assert.strictEqual(sent[0].type, 'LATE_LOGIN_FINAL_WARNING');
    assert.deepStrictEqual(sent[0].cc, ['admin@crmonce.com', 'info@crmonce.com'], 'super_admin recipients + §E info@');
    assert.strictEqual(sent[0].date, '2026-11-01');
  });

  test(`Early Logout 6th → HR/manager escalation regardless of request status (requested=${requested})`, async () => {
    await notify({ date: '2026-11-23', decision: PP.decide(5), requested });
    assert.strictEqual(sent[0].type, 'LATE_LOGIN_ESCALATION_6');
    assert.ok(sent[0].cc.includes('boss@crmonce.com') && sent[0].cc.includes('hrteam@crmonce.com') && sent[0].cc.includes('info@crmonce.com'), 'manager + HR + §E info@ cc');
  });
}

test('6th and 7th use distinct per-count keys (no cross-event suppression)', async () => {
  await notify({ date: '2026-11-24', decision: PP.decide(5), requested: false });   // n=6
  await notify({ date: '2026-11-27', decision: PP.decide(6), requested: false });   // n=7
  assert.deepStrictEqual(sent.map(s => s.type), ['LATE_LOGIN_ESCALATION_6', 'LATE_LOGIN_ESCALATION_7']);
});

test('missing employee mailbox → the email is attempted with a null recipient (ledger then skips); never throws', async () => {
  d365.getByIdOptional = async () => ({ hr_email: '', hr_hremployee1: 'Emp' });
  // Use the no-request nudge (still emailed) since an auto-approved request is now silent.
  await notify({ decision: PP.decide(0), requested: false });
  assert.strictEqual(sent[0].to, null);
});

// ── LATE LOGIN EXEMPTION: the monthly notifier never fires for Late Login ─────
test('EXEMPT: notifyPolicyOutcome does NOTHING for late_login (no policy email at any tier)', async () => {
  for (const prior of [0, 3, 5]) {
    sent = [];
    await lateLogin.notifyPolicyOutcome({ employeeId: 'E1', name: 'Emp', label: 'Late Login', requestType: 'late_login', date: '2026-11-05', decision: PP.decide(prior), requested: true });
    assert.strictEqual(sent.length, 0, `late_login prior=${prior} → no policy notification`);
  }
});

// ── End-to-end wiring ────────────────────────────────────────────────────────
test('create() Early Logout → manager_pending + HR approval email (no auto-approved confirm)', async () => {
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00', hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp', hr_department: 'Eng', hr_employeecode: 'EMP1' } : {});
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };       // dup guard → none
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [] };      // 0 prior → 1st
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };  // role recipient queries
    return { data: [] };
  };
  d365.create = async () => ({ hr_lateloginid: 'REC1' });
  const r = await lateLogin.create({ employeeId: 'E1', employeeName: 'Emp', date: '2026-11-06', actualTime: '17:00', reason: 'r', requestType: 'early_logout' });
  assert.strictEqual(r.record.status, 'manager_pending');
  await flushUntil(() => sent.length >= 1);
  assert.strictEqual(sent.length, 1, 'one HR-approval email');
  assert.strictEqual(sent[0].type, 'EARLY_LOGOUT_APPROVAL_REQUIRED', 'HR approval-required email, not an auto-approved confirm');
  assert.ok(!sent.some(s => s.type === 'LATE_LOGIN_CONFIRM'), 'no auto-approved confirmation email');
  assert.strictEqual(ledgerWrites, 0);
});

test('create() Late Login 1st manual this month → auto_approved, NO email (approval only)', async () => {
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00', hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp' } : {});
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [] };       // 0 prior manual → 1st
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };
    return { data: [] };
  };
  d365.create = async () => ({ hr_lateloginid: 'REC1' });
  const r = await lateLogin.create({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, actualTime: '09:30', reason: 'r', requestType: 'late_login' });
  assert.strictEqual(r.record.status, 'auto_approved', '1st–3rd manual Late Login/month → auto-approved');
  await flushUntil(() => true);
  assert.strictEqual(sent.length, 0, 'auto-approved sends NO approval email (nothing to decide)');
  assert.ok(!mailed.some(m => m.opts?.meta?.type === 'late_login_info'), 'no information-only email either');
  assert.strictEqual(ledgerWrites, 0, 'no CL/leave/salary write (no deduction)');
});

test('create() Late Login 4th manual this month → manager_pending + HR approval-required email', async () => {
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00', hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp' } : {});
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };        // no duplicate today
    // 3 prior MANUAL qualifying requests this month (no AUTO marker) → this is the 4th.
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [{ hr_status: 'auto_approved' }, { hr_status: 'auto_approved' }, { hr_status: 'manager_approved' }] };
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };
    return { data: [] };
  };
  d365.create = async () => ({ hr_lateloginid: 'REC4' });
  const r = await lateLogin.create({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, actualTime: '09:30', reason: 'r', requestType: 'late_login' });
  assert.strictEqual(r.record.status, 'manager_pending', '4th+ manual → HR/Admin approval');
  await flushUntil(() => sent.length >= 1);
  assert.strictEqual(sent.length, 1, 'one HR approval-required email');
  assert.strictEqual(sent[0].type, 'LATE_LOGIN_APPROVAL_REQUIRED');
  assert.strictEqual(ledgerWrites, 0, 'no CL/leave/salary write (no deduction)');
});

test('recordPunchLateEvent() auto-detected Late Login, 4th event → manager_pending + HR approval email, source preserved', async () => {
  // Three prior qualifying events this month (any source) → this punch is the 4th → manager_pending.
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };       // existingLateFor → none
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [{ hr_status: 'auto_approved' }, { hr_status: 'auto_approved' }, { hr_status: 'auto_approved' }] };
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };
    return { data: [] };
  };
  let payload = null;
  d365.create = async (_e, p) => { payload = p; return { hr_lateloginid: 'AUTO1' }; };
  const r = await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(r.status, 'manager_pending', '4th auto-detected event routes to HR/Admin approval');
  assert.strictEqual(payload.hr_managerstatus, 'pending');
  assert.strictEqual(payload.hr_createdby, lateLogin.AUTO_CREATED_BY, 'system source preserved (for the UI badge)');
  await flushUntil(() => sent.length >= 1);
  assert.strictEqual(sent.length, 1, 'the SAME approval-required email as a manual 4th+ request');
  assert.strictEqual(sent[0].type, 'LATE_LOGIN_APPROVAL_REQUIRED');
  assert.strictEqual(ledgerWrites, 0, 'no CL/leave/salary (no deduction)');
});

test('recordPunchLateEvent() auto-detected Late Login, 1st event → auto_approved + NO approval email', async () => {
  // Zero prior events this month → this punch is the 1st → auto_approved (no HR decision needed).
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [] };       // existingLateFor → none
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [] };      // no prior events
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };
    return { data: [] };
  };
  let payload = null;
  d365.create = async (_e, p) => { payload = p; return { hr_lateloginid: 'AUTO1' }; };
  const r = await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(r.status, 'auto_approved', '1st auto-detected event is auto-approved');
  assert.strictEqual(payload.hr_managerstatus, '', 'auto-approved → no manager status');
  assert.strictEqual(payload.hr_createdby, lateLogin.AUTO_CREATED_BY, 'system source preserved (for the UI badge)');
  await new Promise(res => setImmediate(res));
  assert.strictEqual(sent.length, 0, 'an auto-approved punch sends NO approval email (nothing to decide)');
  assert.strictEqual(ledgerWrites, 0, 'no CL/leave/salary (no deduction)');
});

test('recordPunchLateEvent() duplicate punch (record already exists) → NO new record, NO duplicate email', async () => {
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    // A record already exists for this employee+date → existingLateFor returns it.
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [{ hr_lateloginid: 'AUTO1', hr_status: 'manager_pending' }] };
    if (entity === EMP) return { data: [{ hr_email: 'hr@crmonce.com' }] };
    return { data: [] };
  };
  let creates = 0; d365.create = async () => { creates++; return { hr_lateloginid: 'X' }; };
  const r = await lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, firstPunch: '09:30', shiftStart: '09:00' });
  assert.strictEqual(r.skipped, 'exists', 'no second record for the same punch event');
  assert.strictEqual(creates, 0);
  await new Promise(res => setImmediate(res));
  assert.strictEqual(sent.length, 0, 'a duplicate punch never re-sends the approval email');
});

// ── §2: ambiguous / failed permission lookup must NOT produce a record ────────
test('recordPunchLateEvent: a FAILED permission lookup aborts (no record) for retry', async () => {
  let created = 0;
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) throw new Error('dataverse 503');   // lookup FAILS
    return { data: [] };
  };
  d365.create = async () => { created++; return { hr_lateloginid: 'X' }; };
  await assert.rejects(() => lateLogin.recordPunchLateEvent({ employeeId: 'E1', employeeName: 'Emp', date: '2026-11-06', firstPunch: '09:30', shiftStart: '09:00' }), /503/);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(created, 0, 'no record created on an ambiguous lookup');
  assert.strictEqual(sent.length, 0, 'no notification on an ambiguous lookup');
});

// ── §2: a late-arriving request after an auto record exists → duplicate-guarded (409) ──
test('request submitted AFTER a punch auto record exists → rejected 409 (no duplicate record/email)', async () => {
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00', hr_email: 'emp@crmonce.com', hr_hremployee1: 'Emp' } : {});
  d365.getList = async (entity, opts) => {
    const f = String(opts?.filter || '');
    if (entity === LATE && /hr_date eq/.test(f)) return { data: [{ hr_lateloginid: 'AUTO1', hr_status: 'submitted' }] };   // auto record already present
    if (entity === LATE && /hr_month eq/.test(f)) return { data: [] };
    return { data: [] };
  };
  let created = 0; d365.create = async () => { created++; return { hr_lateloginid: 'REC' }; };
  await assert.rejects(() => lateLogin.create({ employeeId: 'E1', employeeName: 'Emp', date: TODAY, actualTime: '09:30', reason: 'r', requestType: 'late_login' }), (e) => e.status === 409);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(created, 0, 'the second record is never created');
  assert.strictEqual(sent.length, 0, 'no email for the rejected duplicate');
});
