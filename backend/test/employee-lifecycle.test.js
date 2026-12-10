process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const lifecycle = require('../src/services/employee-lifecycle.util');
const guard = require('../src/services/employee-active.guard');
const d365 = require('../src/services/d365.service');
const { toValue } = require('../src/services/picklist');
const employeeRouter = require('../src/modules/employees/employee.routes');

const EMP = d365.constructor.entities.employee;
const DOC = d365.constructor.entities.document;
const ACTIVE = toValue('hr_employee_status', 'active');
const INACTIVE = toValue('hr_employee_status', 'inactive');
const ON_LEAVE = toValue('hr_employee_status', 'on_leave');
const ID = '11111111-1111-1111-1111-111111111111';
const HR = { id: '99999999-9999-9999-9999-999999999999', role: 'hr_manager', name: 'HR Bot', email: 'hr@crmonce.com' };
const EMPLOYEE = { id: '22222222-2222-2222-2222-222222222222', role: 'employee', name: 'Self', email: 'self@crmonce.com' };

// ── Minimal Express invocation harness (router.handle + fake req/res) ───────────
function invoke(router, { method, url, user, body }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200, body: undefined, headers: {},
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; resolve(this); return this; },
      set(k, v) { this.headers[k] = v; return this; },
      setHeader(k, v) { this.headers[k] = v; return this; },
      end() { resolve(this); return this; },
      on() { return this; },
    };
    const req = { method, url, originalUrl: url, body: body || {}, user, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => undefined };
    router.handle(req, res, (err) => (err ? reject(err) : resolve(res)));
  });
}

// ── d365 stub (inline monkey-patch, restored per test) ──────────────────────────
let orig;
beforeEach(() => { orig = { gir: d365.getByIdResilient, gio: d365.getByIdOptional, up: d365.update, cr: d365.create }; });
afterEach(() => { d365.getByIdResilient = orig.gir; d365.getByIdOptional = orig.gio; d365.update = orig.up; d365.create = orig.cr; });

/**
 * @param {object} emp   the employee record readLifecycleState / guard will see
 * @param {object} [doc] the proof document getByIdOptional(DOC) will return
 */
function stub(emp, doc) {
  const updates = [];
  d365.getByIdResilient = async (entity, id) => (entity === EMP ? { hr_hremployeeid: id, ...emp } : null);
  d365.getByIdOptional = async (entity, id) => {
    if (entity === DOC) return doc === undefined ? null : doc;
    if (entity === EMP) return { hr_hremployeeid: id, ...emp };
    return null;
  };
  d365.update = async (entity, id, payload) => { updates.push({ entity, id, payload }); return { hr_hremployeeid: id, ...payload }; };
  d365.create = async () => ({});
  return updates;
}

// ════════════════════════════════════════════════════════════════════════════════
// PART A — pure lifecycle util
// ════════════════════════════════════════════════════════════════════════════════
test('util: parseJsonArray tolerates null / empty / malformed / array', () => {
  assert.deepStrictEqual(lifecycle.parseJsonArray(null), []);
  assert.deepStrictEqual(lifecycle.parseJsonArray(''), []);
  assert.deepStrictEqual(lifecycle.parseJsonArray('not json'), []);
  assert.deepStrictEqual(lifecycle.parseJsonArray('{"a":1}'), []);        // object, not array
  assert.deepStrictEqual(lifecycle.parseJsonArray('[1,2]'), [1, 2]);
  assert.deepStrictEqual(lifecycle.parseJsonArray([{ x: 1 }]), [{ x: 1 }]);
});

test('util: appendToBlob is append-only and never mutates the input', () => {
  const before = '[{"id":"a"}]';
  const after = lifecycle.appendToBlob(before, { id: 'b' });
  assert.deepStrictEqual(JSON.parse(after), [{ id: 'a' }, { id: 'b' }]);
  assert.strictEqual(before, '[{"id":"a"}]');   // untouched
});

test('util: replaceInBlob patches only the matching id', () => {
  const raw = JSON.stringify([{ id: 'a', status: 'pending' }, { id: 'b', status: 'pending' }]);
  const out = JSON.parse(lifecycle.replaceInBlob(raw, 'b', { status: 'approved' }));
  assert.strictEqual(out[0].status, 'pending');
  assert.strictEqual(out[1].status, 'approved');
});

test('util: openLongLeave finds a pending or approved (open) request, ignores closed/rejected', () => {
  const raw = JSON.stringify([{ id: 'a', status: 'rejected' }, { id: 'b', status: 'closed' }, { id: 'c', status: 'approved' }]);
  assert.strictEqual(lifecycle.openLongLeave(raw).id, 'c');
  assert.strictEqual(lifecycle.openLongLeave('[{"id":"x","status":"closed"}]'), null);
});

test('util: transition guards prevent duplicate/conflicting transitions', () => {
  assert.strictEqual(lifecycle.validateDeactivate('active').ok, true);
  assert.strictEqual(lifecycle.validateDeactivate('inactive').ok, false);   // already inactive
  assert.strictEqual(lifecycle.validateDeactivate('on_leave').ok, false);   // must reactivate first
  assert.strictEqual(lifecycle.validateReactivate('inactive').ok, true);
  assert.strictEqual(lifecycle.validateReactivate('on_leave').ok, true);
  assert.strictEqual(lifecycle.validateReactivate('active').ok, false);     // already active
  assert.strictEqual(lifecycle.validateLongLeaveSubmit('active', '[]').ok, true);
  assert.strictEqual(lifecycle.validateLongLeaveSubmit('inactive', '[]').ok, false);
  assert.strictEqual(lifecycle.validateLongLeaveSubmit('active', '[{"id":"a","status":"pending"}]').ok, false);  // open request
});

test('util: isValidExitReason accepts only the allowed set', () => {
  for (const r of ['Resigned', 'Terminated', 'Contract Ended', 'Other']) assert.strictEqual(lifecycle.isValidExitReason(r), true);
  assert.strictEqual(lifecycle.isValidExitReason('Fired'), false);
  assert.strictEqual(lifecycle.isValidExitReason(''), false);
});

// ════════════════════════════════════════════════════════════════════════════════
// PART B — active-employee guard
// ════════════════════════════════════════════════════════════════════════════════
test('guard: active employee passes; inactive & long-leave are blocked (403)', async () => {
  d365.getByIdOptional = async () => ({ hr_status: ACTIVE });
  await assert.doesNotReject(() => guard.assertEmployeeActive(ID, { action: 'punch' }));

  d365.getByIdOptional = async () => ({ hr_status: INACTIVE });
  await assert.rejects(() => guard.assertEmployeeActive(ID, { action: 'punch' }), (e) => e.status === 403 && /inactive/.test(e.message));

  d365.getByIdOptional = async () => ({ hr_status: ON_LEAVE });
  await assert.rejects(() => guard.assertEmployeeActive(ID, { action: 'punch' }), (e) => e.status === 403 && /Long Leave/.test(e.message));

  d365.getByIdOptional = orig.gio;
});

test('guard: fail-open when status is unreadable (never blocks a legitimate active employee)', async () => {
  d365.getByIdOptional = async () => { throw new Error('dataverse down'); };
  await assert.doesNotReject(() => guard.assertEmployeeActive(ID, { action: 'punch' }));
  d365.getByIdOptional = async () => ({});   // no hr_status
  await assert.doesNotReject(() => guard.assertEmployeeActive(ID, { action: 'punch' }));
  d365.getByIdOptional = orig.gio;
});

// ════════════════════════════════════════════════════════════════════════════════
// PART C — Deactivation (Employee Exit)
// ════════════════════════════════════════════════════════════════════════════════
test('deactivate: success → status inactive, relieving date stored, history appended', async () => {
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_lifecyclejson: '' });
  const res = await invoke(employeeRouter, {
    method: 'PATCH', url: `/${ID}/deactivate`, user: HR,
    body: { relievingDate: '2026-12-31', exitReason: 'Resigned', remarks: 'Moving on' },
  });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'inactive');
  assert.strictEqual(res.body.relievingDate, '2026-12-31');
  const w = updates[0].payload;
  assert.strictEqual(w.hr_status, INACTIVE);
  assert.strictEqual(w.hr_relievingdate, '2026-12-31');
  const hist = JSON.parse(w.hr_lifecyclejson);
  assert.strictEqual(hist.length, 1);
  assert.strictEqual(hist[0].action, 'deactivate');
  assert.strictEqual(hist[0].reason, 'Resigned');
  assert.strictEqual(hist[0].prevStatus, 'active');
  assert.strictEqual(hist[0].newStatus, 'inactive');
});

test('deactivate: missing relieving date → 400 (no write)', async () => {
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/deactivate`, user: HR, body: { exitReason: 'Resigned' } });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(updates.length, 0);
});

test('deactivate: invalid exit reason → 400', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/deactivate`, user: HR, body: { relievingDate: '2026-12-31', exitReason: 'Fired' } });
  assert.strictEqual(res.statusCode, 400);
});

test('deactivate: already inactive → 409 (duplicate transition blocked)', async () => {
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: INACTIVE });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/deactivate`, user: HR, body: { relievingDate: '2026-12-31', exitReason: 'Resigned' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(updates.length, 0);
});

test('deactivate: cannot deactivate yourself → 403', async () => {
  stub({ hr_hremployee1: 'HR Bot', hr_status: ACTIVE });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${HR.id}/deactivate`, user: HR, body: { relievingDate: '2026-12-31', exitReason: 'Resigned' } });
  assert.strictEqual(res.statusCode, 403);
});

test('deactivate: unauthorized role (employee) → 403', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/deactivate`, user: EMPLOYEE, body: { relievingDate: '2026-12-31', exitReason: 'Resigned' } });
  assert.strictEqual(res.statusCode, 403);
});

// ════════════════════════════════════════════════════════════════════════════════
// PART D — Reactivation
// ════════════════════════════════════════════════════════════════════════════════
test('reactivate: success from inactive → active; prior history preserved; relieving date NOT overwritten', async () => {
  const priorEvent = { action: 'deactivate', prevStatus: 'active', newStatus: 'inactive', effectiveDate: '2026-06-30', at: '2026-06-30T00:00:00Z' };
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: INACTIVE, hr_relievingdate: '2026-06-30', hr_lifecyclejson: JSON.stringify([priorEvent]) });
  const res = await invoke(employeeRouter, {
    method: 'PATCH', url: `/${ID}/reactivate`, user: HR,
    body: { joiningDate: '2026-12-01', reason: 'Rehired', remarks: 'Back on the team' },
  });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'active');
  const w = updates[0].payload;
  assert.strictEqual(w.hr_status, ACTIVE);
  assert.ok(!('hr_relievingdate' in w), 'previous relieving date must be preserved, not overwritten');
  const hist = JSON.parse(w.hr_lifecyclejson);
  assert.strictEqual(hist.length, 2, 'prior history retained + new event appended');
  assert.strictEqual(hist[0].action, 'deactivate');
  assert.strictEqual(hist[1].action, 'reactivate');
  assert.strictEqual(hist[1].effectiveDate, '2026-12-01');
});

test('reactivate: from Long Leave closes the open request (proof retained) and returns to active', async () => {
  const req0 = { id: 'R1', status: 'approved', leaveType: 'Medical', startDate: '2026-09-01', expectedReturnDate: '2026-12-01', docId: 'DOC1' };
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ON_LEAVE, hr_longleavejson: JSON.stringify([req0]), hr_lifecyclejson: '[]' });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/reactivate`, user: HR, body: { joiningDate: '2026-11-20', reason: 'Returned early' } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.closedLongLeaveId, 'R1');
  const w = updates[0].payload;
  assert.strictEqual(w.hr_status, ACTIVE);
  const ll = JSON.parse(w.hr_longleavejson);
  assert.strictEqual(ll[0].status, 'closed');
  assert.strictEqual(ll[0].returnedDate, '2026-11-20');
  assert.strictEqual(ll[0].docId, 'DOC1', 'proof document reference retained');
});

test('reactivate: missing joining date → 400; missing reason → 400; already active → 409', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: INACTIVE });
  assert.strictEqual((await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/reactivate`, user: HR, body: { reason: 'x' } })).statusCode, 400);
  assert.strictEqual((await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/reactivate`, user: HR, body: { joiningDate: '2026-12-01' } })).statusCode, 400);
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE });
  assert.strictEqual((await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/reactivate`, user: HR, body: { joiningDate: '2026-12-01', reason: 'x' } })).statusCode, 409);
});

// ════════════════════════════════════════════════════════════════════════════════
// PART E — Long Leave (submit + approve/reject)
// ════════════════════════════════════════════════════════════════════════════════
test('long-leave submit: success → pending request stored, status unchanged until approval', async () => {
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: '[]', hr_lifecyclejson: '[]' },
    { hr_hrdocumentid: 'DOC1', _hr_hremployee_value: ID, hr_name: 'medical.pdf', hr_fileurl: '/uploads/x.pdf' });
  const res = await invoke(employeeRouter, {
    method: 'POST', url: `/${ID}/long-leave`, user: HR,
    body: { leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15', docId: 'DOC1', remarks: 'surgery' },
  });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.request.status, 'pending');
  const w = updates[0].payload;
  assert.ok(!('hr_status' in w), 'status is NOT changed on submit (only on approval)');
  const ll = JSON.parse(w.hr_longleavejson);
  assert.strictEqual(ll.length, 1);
  assert.strictEqual(ll[0].docId, 'DOC1');
  assert.strictEqual(ll[0].status, 'pending');
});

test('long-leave submit: mandatory proof document required → 400 when missing', async () => {
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: '[]' });
  const res = await invoke(employeeRouter, {
    method: 'POST', url: `/${ID}/long-leave`, user: HR,
    body: { leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15' },
  });
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /supporting document/i);
  assert.strictEqual(updates.length, 0);
});

test('long-leave submit: proof that does not belong to the employee → 400', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: '[]' },
    { hr_hrdocumentid: 'DOC1', _hr_hremployee_value: 'SOMEONE-ELSE' });
  const res = await invoke(employeeRouter, {
    method: 'POST', url: `/${ID}/long-leave`, user: HR,
    body: { leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15', docId: 'DOC1' },
  });
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /does not belong/i);
});

test('long-leave submit: expected return before start → 400', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: '[]' }, { hr_hrdocumentid: 'DOC1', _hr_hremployee_value: ID });
  const res = await invoke(employeeRouter, {
    method: 'POST', url: `/${ID}/long-leave`, user: HR,
    body: { leaveType: 'Medical', startDate: '2027-02-15', expectedReturnDate: '2026-12-15', docId: 'DOC1' },
  });
  assert.strictEqual(res.statusCode, 400);
});

test('long-leave approve: flips employee to Long Leave (on_leave); request marked approved', async () => {
  const pending = { id: 'R1', status: 'pending', leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15', docId: 'DOC1' };
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: JSON.stringify([pending]), hr_lifecyclejson: '[]' });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/long-leave/R1`, user: HR, body: { action: 'approve' } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'on_leave');
  const w = updates[0].payload;
  assert.strictEqual(w.hr_status, ON_LEAVE);
  assert.strictEqual(JSON.parse(w.hr_longleavejson)[0].status, 'approved');
});

test('long-leave reject: request rejected, employee status unchanged', async () => {
  const pending = { id: 'R1', status: 'pending', leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15', docId: 'DOC1' };
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: JSON.stringify([pending]), hr_lifecyclejson: '[]' });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/long-leave/R1`, user: HR, body: { action: 'reject', remarks: 'insufficient proof' } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'active');
  const w = updates[0].payload;
  assert.ok(!('hr_status' in w), 'rejection must not change employee status');
  assert.strictEqual(JSON.parse(w.hr_longleavejson)[0].status, 'rejected');
});

test('long-leave decide: a non-pending request → 409 (replay / duplicate-decision safe)', async () => {
  const done = { id: 'R1', status: 'approved', leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15' };
  const updates = stub({ hr_hremployee1: 'Asha', hr_status: ON_LEAVE, hr_longleavejson: JSON.stringify([done]) });
  const res = await invoke(employeeRouter, { method: 'PATCH', url: `/${ID}/long-leave/R1`, user: HR, body: { action: 'reject' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(updates.length, 0);
});

test('long-leave submit: an already-open request → 409 (one active long leave at a time)', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_longleavejson: JSON.stringify([{ id: 'R0', status: 'pending' }]) },
    { hr_hrdocumentid: 'DOC1', _hr_hremployee_value: ID });
  const res = await invoke(employeeRouter, {
    method: 'POST', url: `/${ID}/long-leave`, user: HR,
    body: { leaveType: 'Medical', startDate: '2026-12-15', expectedReturnDate: '2027-02-15', docId: 'DOC1' },
  });
  assert.strictEqual(res.statusCode, 409);
});

// ════════════════════════════════════════════════════════════════════════════════
// PART F — Lifecycle History read (append-only, access-controlled)
// ════════════════════════════════════════════════════════════════════════════════
test('lifecycle GET: HR sees history (newest first) + long-leave requests', async () => {
  stub({
    hr_hremployee1: 'Asha', hr_status: INACTIVE, hr_relievingdate: '2026-06-30',
    hr_lifecyclejson: JSON.stringify([{ action: 'deactivate', at: '1' }, { action: 'reactivate', at: '2' }]),
    hr_longleavejson: JSON.stringify([{ id: 'R1', status: 'closed' }]),
  });
  const res = await invoke(employeeRouter, { method: 'GET', url: `/${ID}/lifecycle`, user: HR });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.history[0].action, 'reactivate');   // newest first
  assert.strictEqual(res.body.history[1].action, 'deactivate');
  assert.strictEqual(res.body.longLeave.length, 1);
  assert.strictEqual(res.body.relievingDate, '2026-06-30');
});

test('lifecycle GET: another employee cannot read someone else history → 403', async () => {
  stub({ hr_hremployee1: 'Asha', hr_status: ACTIVE, hr_lifecyclejson: '[]' });
  const res = await invoke(employeeRouter, { method: 'GET', url: `/${ID}/lifecycle`, user: EMPLOYEE });
  assert.strictEqual(res.statusCode, 403);
});
