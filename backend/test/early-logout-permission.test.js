/**
 * Early Logout reuses the Late Login permission-record flow (same table,
 * hr_requesttype='early_logout') — crucially NO attendance punch is ever inserted or modified.
 * Unlike Late Login, Early Logout has NO 2-hour cap: any early-by within the shift is allowed.
 *
 * Covers: the pure overnight-safe evaluators; create() for Early Logout at any early-by;
 * the wrong-side-of-shift guard; overnight shifts; and that submission never writes an
 * attendance record. Pure/mocked — Dataverse is never contacted.
 */
process.env.NODE_ENV = 'test';
process.env.EMAIL_DRY_RUN = 'true';
process.env.TENANT_MAIL_DOMAINS = 'crmonce.com';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const lateLogin = require('../src/services/late-login.service');
const d365 = require('../src/services/d365.service');
const payrollSettings = require('../src/services/payroll-settings.service');

const LATE = d365.constructor.entities.lateLogin;
const ATT = d365.constructor.entities.attendance;
const EMP = d365.constructor.entities.employee;
const TODAY = new Date().toISOString().slice(0, 10);
const EARLY_LIMIT_MSG = 'Early logout of more than 4 hours is not allowed. Please apply for a half-day leave instead.';

let orig;
beforeEach(() => { orig = { gio: d365.getByIdOptional, gl: d365.getList, glo: d365.getListOptional, cr: d365.create, ps: payrollSettings.getResolved }; });
afterEach(() => { d365.getByIdOptional = orig.gio; d365.getList = orig.gl; d365.getListOptional = orig.glo; d365.create = orig.cr; payrollSettings.getResolved = orig.ps; });

// Stub everything create() touches. Records EVERY d365.create call (entity + payload) so a
// test can prove NO attendance punch was written. shiftStart/shiftEnd drive the shift window.
function stub({ shiftStart = '09:00', shiftEnd = '18:00', backdatedDays = 30 } = {}) {
  payrollSettings.getResolved = async () => ({ lateLogin: { maxPerMonth: 3, backdatedDays, allowFuture: false, attendanceMode: 'late_present' } });
  const creates = [];
  d365.getByIdOptional = async (entity) => (entity === EMP
    ? { hr_hremployeeid: 'E1', hr_shiftstarttime: shiftStart, hr_shiftendtime: shiftEnd, hr_email: 'v@crmonce.com', hr_hremployee1: 'Vishwesh', hr_employeeid: 'EMP1039' } : {});
  d365.getListOptional = async () => ({ data: [] });   // no shift history → falls back to the employee shift
  d365.getList = async () => ({ data: [] });            // dup check / monthlyCount / hrEmails all empty
  d365.create = async (entity, payload) => { creates.push({ entity, payload }); return { hr_lateloginid: 'EL1' }; };
  return creates;
}
const earlyLogout = (actualTime, extra = {}) => lateLogin.create({ employeeId: 'E1', employeeName: 'V', date: TODAY, actualTime, reason: 'personal', requestType: 'early_logout', ...extra });

// ── Pure evaluators (overnight-safe) ─────────────────────────────────────────
test('evaluatePermission — Late Login: on-time=range, ≤2h=ok, >2h=limit', () => {
  const ev = (time) => lateLogin.evaluatePermission({ requestType: 'late_login', shiftStart: '09:00', shiftEnd: '18:00', time });
  assert.strictEqual(ev('09:00').error, 'range');   // not late at all
  assert.strictEqual(ev('09:30').error, null);
  assert.strictEqual(ev('09:30').minutes, 30);
  assert.strictEqual(ev('11:00').error, null);       // exactly 2h → allowed
  assert.strictEqual(ev('11:00').minutes, 120);
  assert.strictEqual(ev('11:01').error, 'limit');    // 2h1m → blocked
});

test('evaluatePermission — Early Logout: at end=range, ≤4h=ok, >4h=limit', () => {
  const ev = (time) => lateLogin.evaluatePermission({ requestType: 'early_logout', shiftStart: '09:00', shiftEnd: '18:00', time });
  assert.strictEqual(ev('18:00').error, 'range');    // not early at all
  assert.strictEqual(ev('17:00').minutes, 60);
  assert.strictEqual(ev('15:59').error, null);       // 2h1m → allowed (within 4h)
  assert.strictEqual(ev('14:00').error, null);       // exactly 4h → allowed
  assert.strictEqual(ev('14:00').minutes, 240);
  assert.strictEqual(ev('13:59').error, 'limit');    // 4h1m → blocked (apply half-day leave)
  assert.strictEqual(ev('13:59').minutes, 241);
  assert.strictEqual(ev('12:00').error, 'limit');    // 6h early → blocked
});

test('evaluatePermission — OVERNIGHT shift 22:00→06:00', () => {
  const late = (t) => lateLogin.evaluatePermission({ requestType: 'late_login', shiftStart: '22:00', shiftEnd: '06:00', time: t });
  const early = (t) => lateLogin.evaluatePermission({ requestType: 'early_logout', shiftStart: '22:00', shiftEnd: '06:00', time: t });
  assert.strictEqual(late('23:30').minutes, 90);         // 90 min late
  assert.strictEqual(late('00:30').minutes, 150);        // after midnight → 2.5h late
  assert.strictEqual(late('00:30').error, 'limit');      // > 2h → blocked
  assert.strictEqual(early('04:00').minutes, 120);       // leaving 04:00, shift ends 06:00 → 2h early (allowed)
  assert.strictEqual(early('04:00').error, null);
  assert.strictEqual(early('03:59').error, null);        // 2h1m early → allowed (within 4h)
  assert.strictEqual(early('03:59').minutes, 121);
  assert.strictEqual(early('01:30').minutes, 270);       // 4h30m early → blocked (> 4h)
  assert.strictEqual(early('01:30').error, 'limit');
});

test('evaluatePermission — midnight & date boundaries', () => {
  const ev = (rt, s, e, t) => lateLogin.evaluatePermission({ requestType: rt, shiftStart: s, shiftEnd: e, time: t });
  // Day shift 09:00–18:00: a 00:00 login is OUTSIDE the shift → range (not "within 2h").
  assert.strictEqual(ev('late_login', '09:00', '18:00', '00:00').error, 'range');
  // Overnight 22:00→06:00: midnight (00:00) is 2h after start → allowed (crosses the date boundary).
  assert.strictEqual(ev('late_login', '22:00', '06:00', '00:00').minutes, 120);
  assert.strictEqual(ev('late_login', '22:00', '06:00', '00:00').error, null);
  // Overnight early logout: leaving 05:00 (next day) when shift ends 06:00 → 1h early (allowed).
  assert.strictEqual(ev('early_logout', '22:00', '06:00', '05:00').minutes, 60);
  // Overnight early logout at midnight → 6h early → blocked (> 4h cap).
  assert.strictEqual(ev('early_logout', '22:00', '06:00', '00:00').error, 'limit');
  assert.strictEqual(ev('early_logout', '22:00', '06:00', '00:00').minutes, 360);
});

test('evaluatePermission — invalid / unparseable times fail OPEN (skipped, never a crash or false block)', () => {
  for (const bad of ['', 'abc', null, undefined, '9am']) {
    const late = lateLogin.evaluatePermission({ requestType: 'late_login', shiftStart: '09:00', shiftEnd: '18:00', time: bad });
    assert.strictEqual(late.skipped, true, `late/${bad} → skipped`);
    assert.strictEqual(late.error, null);
    const early = lateLogin.evaluatePermission({ requestType: 'early_logout', shiftStart: '09:00', shiftEnd: '18:00', time: bad });
    assert.strictEqual(early.skipped, true, `early/${bad} → skipped`);
  }
  // An unresolved shift reference also fails open (never blocks a legit submit on a lookup miss).
  assert.strictEqual(lateLogin.evaluatePermission({ requestType: 'late_login', shiftStart: '', shiftEnd: '', time: '09:30' }).skipped, true);
});

test('permissionMinutes (edit path): overnight-safe forward distance', () => {
  // late-by = START→login; early-by = logout→END.
  assert.strictEqual(lateLogin.permissionMinutes({ requestType: 'late_login', ref: '09:00', time: '10:30' }), 90);
  assert.strictEqual(lateLogin.permissionMinutes({ requestType: 'early_logout', ref: '18:00', time: '16:30' }), 90);
  assert.strictEqual(lateLogin.permissionMinutes({ requestType: 'early_logout', ref: '06:00', time: '04:00' }), 120);  // overnight
});

// ── lastPunchFor + earlyLogoutPreview (auto logout detection) ────────────────
test('lastPunchFor → the LAST punch HH:MM from the attendance record', async () => {
  const origGl = d365.getList;
  d365.getList = async () => ({ data: [{ hr_allpunches: JSON.stringify(['09:05', '13:00', '14:00', '16:30']) }] });
  try { assert.strictEqual(await lateLogin.lastPunchFor('E1', TODAY), '16:30'); }
  finally { d365.getList = origGl; }
});

test('lastPunchFor → no record / no punches → "" (manual fallback)', async () => {
  const origGl = d365.getList;
  d365.getList = async () => ({ data: [] });
  try { assert.strictEqual(await lateLogin.lastPunchFor('E1', TODAY), ''); }
  finally { d365.getList = origGl; }
});

test('earlyLogoutPreview → auto logout from last punch, early-by, within 4h', async () => {
  const sh = require('../src/services/shift-history.service');
  const origRs = sh.resolveShiftForDate, origGl = d365.getList, origGio = d365.getByIdOptional;
  sh.resolveShiftForDate = async () => ({ start: '09:00', end: '18:00' });
  d365.getByIdOptional = async () => ({ hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00' });
  d365.getList = async () => ({ data: [{ hr_allpunches: JSON.stringify(['09:05', '16:00']) }] });
  try {
    const p = await lateLogin.earlyLogoutPreview('E1', TODAY);
    assert.strictEqual(p.shiftEnd, '18:00');
    assert.strictEqual(p.lastPunch, '16:00');
    assert.strictEqual(p.earlyMinutes, 120);   // 18:00 − 16:00
    assert.strictEqual(p.withinLimit, true);
    assert.strictEqual(p.limitMinutes, 240);
  } finally { sh.resolveShiftForDate = origRs; d365.getList = origGl; d365.getByIdOptional = origGio; }
});

test('earlyLogoutPreview → last punch > 4h early → withinLimit false', async () => {
  const sh = require('../src/services/shift-history.service');
  const origRs = sh.resolveShiftForDate, origGl = d365.getList, origGio = d365.getByIdOptional;
  sh.resolveShiftForDate = async () => ({ start: '09:00', end: '18:00' });
  d365.getByIdOptional = async () => ({ hr_shiftstarttime: '09:00', hr_shiftendtime: '18:00' });
  d365.getList = async () => ({ data: [{ hr_allpunches: JSON.stringify(['09:05', '13:00']) }] });
  try {
    const p = await lateLogin.earlyLogoutPreview('E1', TODAY);
    assert.strictEqual(p.lastPunch, '13:00');
    assert.strictEqual(p.earlyMinutes, 300);   // 5h early
    assert.strictEqual(p.withinLimit, false);
  } finally { sh.resolveShiftForDate = origRs; d365.getList = origGl; d365.getByIdOptional = origGio; }
});

// ── create(): Early Logout 4-hour rule + record shape ────────────────────────
test('Early Logout 1 hour early (post-effective) → manager_pending (requires HR approval); record shape preserved', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  const r = await earlyLogout('17:00');   // TODAY is post-effective (Early Logout policy is live from 2026-11-01)
  assert.strictEqual(r.record.status, 'manager_pending');   // Early Logout now requires HR/Admin approval
  const payload = creates[0].payload;
  assert.strictEqual(payload.hr_requesttype, 'early_logout');
  assert.strictEqual(payload.hr_expectedtime, '18:00', 'reference time stored is the shift END');
  assert.strictEqual(payload.hr_actualtime, '17:00');
  assert.strictEqual(payload.hr_status, 'manager_pending');
  assert.strictEqual(payload.hr_managerstatus, 'pending');
});

test('Early Logout create persists the SUBMITTED logout time verbatim (never a last punch)', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await earlyLogout('17:30');   // employee's chosen time (create() has no knowledge of punches)
  assert.strictEqual(creates[0].payload.hr_actualtime, '17:30', 'exactly the submitted time is saved');
  assert.strictEqual(creates[0].payload.hr_expectedtime, '18:00', 'reference stored is the shift END');
});

test('Early Logout PRE-effective (before 2026-11-01) → legacy information-only submitted', async () => {
  // Generous backdate window so the fixed pre-effective date stays submittable as time passes.
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00', backdatedDays: 100000 });
  const r = await earlyLogout('17:00', { date: '2026-10-31' });   // pre-effective date
  assert.strictEqual(r.record.status, 'submitted');
  assert.strictEqual(creates[0].payload.hr_requesttype, 'early_logout');
});

test('Early Logout EXACTLY 2 hours early → allowed (boundary inclusive)', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await earlyLogout('16:00');
  assert.strictEqual(creates.length, 1);
});

test('Early Logout 2h 1min early → allowed (within 4h); record created', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await earlyLogout('15:59');
  assert.strictEqual(creates.length, 1);
});

test('Early Logout EXACTLY 4 hours early → allowed (boundary inclusive)', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await earlyLogout('14:00');
  assert.strictEqual(creates.length, 1);
});

test('Early Logout 4h 1min early → blocked with the half-day-leave message (400)', async () => {
  stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await assert.rejects(() => earlyLogout('13:59'), (e) => e.status === 400 && e.message === EARLY_LIMIT_MSG);
});

test('Early Logout well beyond 4 hours (6h early) → blocked (apply half-day leave)', async () => {
  stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await assert.rejects(() => earlyLogout('12:00'), (e) => e.status === 400 && e.message === EARLY_LIMIT_MSG);
});

test('Early Logout at/after shift end → 400 "must be earlier than Shift End Time"', async () => {
  stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await assert.rejects(() => earlyLogout('18:00'), (e) => e.status === 400 && /earlier than Shift End Time/i.test(e.message));
});

test('Early Logout OVERNIGHT (22:00→06:00): 04:00 and 03:59 both allowed (no cap)', async () => {
  const creates = stub({ shiftStart: '22:00', shiftEnd: '06:00' });
  await earlyLogout('04:00');
  assert.strictEqual(creates.length, 1, '2h early on an overnight shift is allowed');
  const creates2 = stub({ shiftStart: '22:00', shiftEnd: '06:00' });
  await earlyLogout('03:59');
  assert.strictEqual(creates2.length, 1, '2h1m early is now also allowed (no cap)');
});

test('Early Logout submission inserts NO attendance punch (permission record only)', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await earlyLogout('17:00');
  // Every write went to the Late Login table — never the attendance table.
  assert.ok(creates.length >= 1);
  assert.ok(creates.every(c => c.entity === LATE), 'only permission-record writes');
  assert.ok(!creates.some(c => c.entity === ATT), 'no attendance record created');
  const p = creates[0].payload;
  for (const punchField of ['hr_allpunches', 'hr_intime', 'hr_outtime', 'hr_punchcount']) {
    assert.ok(!(punchField in p), `no punch field ${punchField} written`);
  }
});

// ── Late Login unchanged: still an information record, no punch ──────────────
test('Late Login submission also inserts NO attendance punch', async () => {
  const creates = stub({ shiftStart: '09:00', shiftEnd: '18:00' });
  await lateLogin.create({ employeeId: 'E1', employeeName: 'V', date: TODAY, actualTime: '09:45', reason: 'bus' });
  assert.ok(creates.every(c => c.entity === LATE));
  assert.ok(!creates.some(c => c.entity === ATT));
});
