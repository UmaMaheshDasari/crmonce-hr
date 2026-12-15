/**
 * Shared Request-Lifecycle EDIT (pending-only, owner-only) — the reusable security core
 * used by Attendance Correction, Leave, etc. An employee may edit their OWN PENDING
 * request's content; a non-owner is 403; a request that has left 'pending' is 409;
 * status/approval fields are never touched (only the adapter's mapped content fields).
 *
 * No network: d365 get/update/create stubbed. Adapters are the real registered ones.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const { toValue } = require('../src/services/picklist');
const lifecycle = require('../src/services/request-lifecycle.service');
require('../src/services/request-adapters');   // registers leave / attendance_correction / … adapters

const OWNER = { id: 'emp-1', role: 'employee', name: 'Vishwesh' };
const OTHER = { id: 'emp-2', role: 'employee', name: 'Someone' };
const HR = { id: 'hr-1', role: 'hr_manager', name: 'HR' };

let orig;
beforeEach(() => { orig = { gid: d365.getById, gio: d365.getByIdOptional, upd: d365.update, cr: d365.create }; d365.create = async () => ({}); });
afterEach(() => { d365.getById = orig.gid; d365.getByIdOptional = orig.gio; d365.update = orig.upd; d365.create = orig.cr; });

// attendance_correction adapter uses d365.getById; row fields per its get() select.
function acRow(over = {}) { return { hr_attendancerequestid: 'r1', hr_employeeid: OWNER.id, hr_employeename: 'Vishwesh', hr_status: 'pending', hr_date: '2026-05-29', ...over }; }
function stubAC(row) { let patch; d365.getById = async () => row; d365.update = async (_e, _id, p) => { patch = p; return {}; }; return () => patch; }

test('owner edits own PENDING attendance correction → content fields patched', async () => {
  const getPatch = stubAC(acRow());
  await lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'Forgot to punch out', requestedTime: '19:05', punchType: 'missing_check_out', date: '2026-05-30' }, user: OWNER });
  const p = getPatch();
  assert.strictEqual(p.hr_reason, 'Forgot to punch out');
  assert.strictEqual(p.hr_requestedtime, '19:05');
  assert.strictEqual(p.hr_punchtype, 'missing_check_out');
  assert.strictEqual(p.hr_attendancedate, '2026-05-30');
  assert.ok(!('hr_status' in p), 'status is never touched by an edit');
});

test('a NON-owner employee cannot edit → 403', async () => {
  stubAC(acRow());
  await assert.rejects(() => lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'x' }, user: OTHER }), /Access denied/);
});

test('editing a non-PENDING (rejected) request → 409 cannot be modified', async () => {
  let updated = false; d365.getById = async () => acRow({ hr_status: 'rejected' }); d365.update = async () => { updated = true; return {}; };
  await assert.rejects(() => lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'x' }, user: OWNER }), (e) => e.status === 409 && /can no longer be modified/i.test(e.message));
  assert.strictEqual(updated, false, 'no write on a locked request');
});

test('editing an approved request → 409 (locked)', async () => {
  d365.getById = async () => acRow({ hr_status: 'approved' });
  await assert.rejects(() => lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'x' }, user: OWNER }), (e) => e.status === 409);
});

test('HR bypasses ownership but the pending-only lock still applies', async () => {
  const getPatch = stubAC(acRow());
  await lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'HR tweak' }, user: HR });   // pending → ok
  assert.strictEqual(getPatch().hr_reason, 'HR tweak');
  d365.getById = async () => acRow({ hr_status: 'approved' });
  await assert.rejects(() => lifecycle.edit({ type: 'attendance_correction', id: 'r1', edits: { reason: 'x' }, user: HR }), (e) => e.status === 409);
});

// Historical Attendance adapter (text status; more_info counts as pending).
test('owner edits own PENDING historical attendance → date/time/reason patched', async () => {
  const row = { hr_histattendanceid: 'h1', hr_employeeid: OWNER.id, hr_employeename: 'V', hr_status: 'pending', hr_date: '2026-05-20' };
  let patch; d365.getById = async () => row; d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'historical_attendance', id: 'h1', edits: { date: '2026-05-21', inTime: '09:00', outTime: '18:00', reason: 'was present' }, user: OWNER });
  assert.strictEqual(patch.hr_date, '2026-05-21');
  assert.strictEqual(patch.hr_intime, '09:00');
  assert.strictEqual(patch.hr_reason, 'was present');
  assert.ok(!('hr_status' in patch), 'status never touched');
});
test('approved historical attendance cannot be edited → 409', async () => {
  d365.getById = async () => ({ hr_histattendanceid: 'h1', hr_employeeid: OWNER.id, hr_status: 'approved', hr_date: '2026-05-20' });
  await assert.rejects(() => lifecycle.edit({ type: 'historical_attendance', id: 'h1', edits: { reason: 'x' }, user: OWNER }), (e) => e.status === 409);
});
test('a non-owner cannot edit a historical attendance → 403', async () => {
  d365.getById = async () => ({ hr_histattendanceid: 'h1', hr_employeeid: OWNER.id, hr_status: 'pending', hr_date: '2026-05-20' });
  await assert.rejects(() => lifecycle.edit({ type: 'historical_attendance', id: 'h1', edits: { reason: 'x' }, user: OTHER }), /Access denied/);
});

// ── Late Login: EDIT is REASON-ONLY (information-only record) ──────────────────
// Only hr_reason is written; date/login time/shift reference/remarks are IGNORED (never
// trusted from the client), and the status is never touched. Early Logout is UNCHANGED and
// still validates the 2-hour permission window on edit (see the Early Logout tests below).
const permRow = (over = {}) => ({ hr_lateloginid: 'll1', hr_employeeid: OWNER.id, hr_employeename: 'V', hr_status: 'submitted', hr_managerstatus: '', hr_date: '2026-05-20', ...over });

test('edit Late Login → ONLY reason patched; date/time/shift/remarks ignored; status untouched', async () => {
  let patch; d365.getByIdOptional = async () => permRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'late_login', id: 'll1', edits: { expectedTime: '09:00', actualTime: '10:30', date: '2026-05-25', remarks: 'r', reason: 'bus' }, user: OWNER });
  assert.strictEqual(patch.hr_reason, 'bus');
  assert.ok(!('hr_actualtime' in patch), 'login time is not editable');
  assert.ok(!('hr_expectedtime' in patch), 'shift reference is not editable');
  assert.ok(!('hr_date' in patch), 'date is not editable');
  assert.ok(!('hr_remarks' in patch), 'remarks are not editable');
  assert.ok(!('hr_status' in patch), 'status never touched by an edit');
});

test('edit Late Login with an over-limit time is harmless — time ignored, only reason saved', async () => {
  let patch; d365.getByIdOptional = async () => permRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  // A client sending a 2h+ time must NOT trigger the permission-window error for Late Login,
  // because the time is ignored entirely; only the reason is persisted.
  await lifecycle.edit({ type: 'late_login', id: 'll1', edits: { expectedTime: '09:00', actualTime: '11:30', reason: 'updated reason' }, user: OWNER });
  assert.strictEqual(patch.hr_reason, 'updated reason');
  assert.ok(!('hr_actualtime' in patch), 'over-limit time never written');
});

// ── Early Logout: EDIT still enforces the 2-hour permission window (UNCHANGED) ──
test('edit Early Logout within 2h early → patched', async () => {
  let patch; d365.getByIdOptional = async () => permRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'early_logout', id: 'll1', edits: { expectedTime: '18:00', actualTime: '16:30', reason: 'leave early' }, user: OWNER });
  assert.strictEqual(patch.hr_actualtime, '16:30');
});

test('edit Early Logout beyond 2h early → 400 leave message, nothing written', async () => {
  let updated = false; d365.getByIdOptional = async () => permRow(); d365.update = async () => { updated = true; return {}; };
  await assert.rejects(
    () => lifecycle.edit({ type: 'early_logout', id: 'll1', edits: { expectedTime: '18:00', actualTime: '15:30', reason: 'x' }, user: OWNER }),
    (e) => e.status === 400 && /only up to 2 hours/i.test(e.message),
  );
  assert.strictEqual(updated, false);
});

// Leave adapter uses getByIdOptional + numeric option-set status; edit maps dates/days/reason.
test('owner edits own PENDING leave → dates/days/reason patched, type/status untouched', async () => {
  const leaveRow = { hr_hrleaveid: 'l1', _hr_hremployee_value: OWNER.id, hr_status: toValue('hr_leave_status', 'pending'), hr_l1status: 'pending', hr_leavetype: toValue('hr_leave_type', 'Casual Leave'), hr_startdate: '2026-05-10', hr_enddate: '2026-05-12' };
  let patch; d365.getByIdOptional = async () => leaveRow; d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { fromDate: '2026-05-11', toDate: '2026-05-13', days: 3, reason: 'updated' }, user: OWNER });
  assert.strictEqual(patch.hr_fromdate, '2026-05-11');
  assert.strictEqual(patch.hr_todate, '2026-05-13');
  assert.strictEqual(patch.hr_days, '3');
  assert.strictEqual(patch.hr_reason, 'updated');
  assert.ok(!('hr_leavetype' in patch) && !('hr_status' in patch), 'type + status never edited');
});

// ── Leave Full/Half-day edit (employee self-service, pending only) ──────────────
// A half day is stored as hr_days = 1 (Int32) + hr_halfday = 'true' (authoritative
// 0.5 flag), mirroring the create route. The edit path recomputes both from the
// dates so the flag can never be forged.
const halfLeaveRow = (over = {}) => ({ hr_hrleaveid: 'l1', _hr_hremployee_value: OWNER.id, hr_status: toValue('hr_leave_status', 'pending'), hr_l1status: 'pending', hr_leavetype: toValue('hr_leave_type', 'Casual Leave'), hr_fromdate: '2026-05-11', hr_todate: '2026-05-11', hr_days: 1, hr_halfday: 'false', ...over });

test('edit Full → Half on a single working day → hr_halfday=true, hr_days=1', async () => {
  let patch; d365.getByIdOptional = async () => halfLeaveRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { fromDate: '2026-05-11', toDate: '2026-05-11', days: 0.5, reason: 'half now', halfDay: true }, user: OWNER });
  assert.strictEqual(patch.hr_halfday, 'true');
  assert.strictEqual(patch.hr_days, '1', 'hr_days stays the Int32 span (never 0.5)');
  assert.ok(!('hr_leavetype' in patch) && !('hr_status' in patch), 'type + status never touched');
});

test('edit Half → Full on a single day → hr_halfday=false, hr_days=1', async () => {
  let patch; d365.getByIdOptional = async () => halfLeaveRow({ hr_halfday: 'true' }); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { fromDate: '2026-05-11', toDate: '2026-05-11', days: 1, halfDay: false }, user: OWNER });
  assert.strictEqual(patch.hr_halfday, 'false');
  assert.strictEqual(patch.hr_days, '1');
});

test('a stale Half flag on a now MULTI-day range is normalised to Full (never trusted)', async () => {
  let patch; d365.getByIdOptional = async () => halfLeaveRow({ hr_halfday: 'true' }); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { fromDate: '2026-05-11', toDate: '2026-05-13', days: 3, halfDay: true }, user: OWNER });
  assert.strictEqual(patch.hr_halfday, 'false', 'half day is impossible for a 3-day range → forced full');
  assert.strictEqual(patch.hr_days, '3');
});

test('an edit that omits halfDay leaves the flag untouched (back-compat)', async () => {
  let patch; d365.getByIdOptional = async () => halfLeaveRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { fromDate: '2026-05-11', toDate: '2026-05-11', reason: 'just reason' }, user: OWNER });
  assert.ok(!('hr_halfday' in patch), 'flag only written when the client sends halfDay');
});

// ── Block editing once ANY approver (L1) has acted — the core self-service rule ──
test('editing a leave already approved by L1 (manager_approved) → 409, nothing written', async () => {
  let updated = false;
  d365.getByIdOptional = async () => halfLeaveRow({ hr_l1status: 'approved' });   // L1 approved → canonical manager_approved
  d365.update = async () => { updated = true; return {}; };
  await assert.rejects(
    () => lifecycle.edit({ type: 'leave', id: 'l1', edits: { halfDay: true, fromDate: '2026-05-11', toDate: '2026-05-11' }, user: OWNER }),
    (e) => e.status === 409 && /can no longer be modified/i.test(e.message),
  );
  assert.strictEqual(updated, false, 'an L1-approved leave is locked for the employee');
});

test('a non-owner cannot edit someone else\'s pending leave → 403', async () => {
  let updated = false;
  d365.getByIdOptional = async () => halfLeaveRow();
  d365.update = async () => { updated = true; return {}; };
  await assert.rejects(() => lifecycle.edit({ type: 'leave', id: 'l1', edits: { halfDay: true, fromDate: '2026-05-11', toDate: '2026-05-11' }, user: OTHER }), /Access denied/);
  assert.strictEqual(updated, false);
});

// ── Leave Reason 4000-char limit on the EDIT path (matches the create route) ──
const pendingLeaveRow = () => ({ hr_hrleaveid: 'l1', _hr_hremployee_value: OWNER.id, hr_status: toValue('hr_leave_status', 'pending'), hr_l1status: 'pending', hr_leavetype: toValue('hr_leave_type', 'Casual Leave'), hr_startdate: '2026-05-10', hr_enddate: '2026-05-12' });

test('edit leave with a 4000-char reason → accepted and saved WITHOUT truncation', async () => {
  const reason = 'x'.repeat(4000);
  let patch; d365.getByIdOptional = async () => pendingLeaveRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'leave', id: 'l1', edits: { reason }, user: OWNER });
  assert.strictEqual(patch.hr_reason.length, 4000, 'full 4000 chars persisted');
  assert.strictEqual(patch.hr_reason, reason, 'reason is never truncated on edit');
});

test('edit leave with a 4001-char reason → rejected (400), nothing written', async () => {
  let updated = false; d365.getByIdOptional = async () => pendingLeaveRow(); d365.update = async () => { updated = true; return {}; };
  await assert.rejects(
    () => lifecycle.edit({ type: 'leave', id: 'l1', edits: { reason: 'x'.repeat(4001) }, user: OWNER }),
    (e) => e.status === 400 && /within 4000/.test(e.message),
  );
  assert.strictEqual(updated, false, 'over-limit reason never reaches Dataverse');
});

test('resubmit (rejected → new cycle) also enforces the 4000-char reason limit', async () => {
  let updated = false;
  d365.getByIdOptional = async () => ({ ...pendingLeaveRow(), hr_status: toValue('hr_leave_status', 'rejected') });
  d365.update = async () => { updated = true; return {}; };
  await assert.rejects(
    () => lifecycle.resubmit({ type: 'leave', id: 'l1', edits: { reason: 'x'.repeat(4001) }, user: OWNER }),
    (e) => e.status === 400,
  );
  assert.strictEqual(updated, false);
});

// HR/Manager retrieve the COMPLETE reason: the adapter's read select includes
// hr_reason (full column), so a 4000-char reason round-trips to the approval view.
test('HR/Manager can retrieve the complete 4000-char reason (adapter get returns it in full)', async () => {
  const reason = 'y'.repeat(4000);
  d365.getByIdOptional = async () => ({ ...pendingLeaveRow(), hr_reason: reason });
  const v = await lifecycle.view({ type: 'leave', id: 'l1' });
  assert.strictEqual(v.raw.hr_reason.length, 4000, 'approver sees the full reason, untruncated');
});
