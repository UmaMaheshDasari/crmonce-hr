process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const d365 = require('../src/services/d365.service');
const { toValue } = require('../src/services/picklist');
const payrollSettings = require('../src/services/payroll-settings.service');
const leaveEngine = require('../src/services/leave-engine.service');
const sickRun = require('../src/services/sick-run.service');
const requestNotify = require('../src/services/request-notify.service');
const leaveRouter = require('../src/modules/attendance/leave.routes');

const EMP = d365.constructor.entities.employee;
const DOC = d365.constructor.entities.document;
const LEAVE = d365.constructor.entities.leave;
const USER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const APPROVER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const DOCID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const APPLICANT = { id: USER, role: 'employee', name: 'Emp One', email: 'emp@crmonce.com' };

// A safe FUTURE weekday-spanning range (5 days → always ≥1 working day; future → never
// blocked by the backdated-leave window).
function futureRange() {
  const d = new Date(); d.setDate(d.getDate() + 7);
  const from = d.toISOString().slice(0, 10);
  const d2 = new Date(d); d2.setDate(d2.getDate() + 4);
  const to = d2.toISOString().slice(0, 10);
  return { from, to };
}

function invoke({ body }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200, body: undefined,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; resolve(this); return this; },
      set() { return this; }, setHeader() { return this; }, on() { return this; }, end() { resolve(this); return this; },
    };
    const req = { method: 'POST', url: '/', originalUrl: '/api/attendance/leave', body, user: APPLICANT, params: {}, query: {}, headers: {}, ip: '127.0.0.1', get: () => undefined };
    leaveRouter.handle(req, res, (err) => (err ? reject(err) : resolve(res)));
  });
}

let orig;
beforeEach(() => {
  orig = {
    gio: d365.getByIdOptional, gbi: d365.getById, gl: d365.getList, cr: d365.create,
    ps: payrollSettings.getResolved, lb: leaveEngine.getBalance, sr: sickRun.sickLeaveRunDays,
    nnr: requestNotify.notifyNewRequest, eaa: requestNotify.emailApplyAcknowledgement, ipe: requestNotify.isPlaceholderEmail,
  };
});
afterEach(() => {
  d365.getByIdOptional = orig.gio; d365.getById = orig.gbi; d365.getList = orig.gl; d365.create = orig.cr;
  payrollSettings.getResolved = orig.ps; leaveEngine.getBalance = orig.lb; sickRun.sickLeaveRunDays = orig.sr;
  requestNotify.notifyNewRequest = orig.nnr; requestNotify.emailApplyAcknowledgement = orig.eaa; requestNotify.isPlaceholderEmail = orig.ipe;
});

// Stub every dependency the apply route touches. `medCertRequired` toggles the Sick-Leave
// policy; `docOwner` is who the proof document belongs to.
function stub({ medCertRequired = false, docOwner = USER } = {}) {
  const creates = [];
  payrollSettings.getResolved = async () => ({ maxBackdatedLeaveDays: 30, medCert: { required: medCertRequired, afterDays: 1 } });
  leaveEngine.getBalance = async () => ({ casual: { remaining: 10 }, sick: { remaining: 10 }, compOff: { balance: 0 } });
  sickRun.sickLeaveRunDays = async () => 3;   // > afterDays, so the Sick policy can require a cert
  requestNotify.notifyNewRequest = () => {};
  requestNotify.emailApplyAcknowledgement = () => {};
  requestNotify.isPlaceholderEmail = () => false;
  d365.getByIdOptional = async (entity, id) => {
    if (entity === EMP) return { hr_hremployeeid: id, hr_status: toValue('hr_employee_status', 'active'), hr_joiningdate: '2020-01-01' };   // active-employee + joining-date guard (existing employee)
    if (entity === DOC) return { hr_hrdocumentid: id, _hr_hremployee_value: docOwner };                       // proof ownership
    return null;
  };
  d365.getById = async (entity, id) => {
    if (entity === EMP && id === APPROVER) return { hr_hremployeeid: APPROVER, hr_hremployee1: 'HR Boss', hr_email: 'hr@crmonce.com', hr_role: toValue('hr_role', 'hr_manager'), hr_status: toValue('hr_employee_status', 'active') };
    return { hr_hremployeeid: id, hr_hremployee1: 'Mgr', hr_email: 'mgr@crmonce.com' };   // manager-chain lookups (best-effort)
  };
  d365.getList = async () => ({ data: [] });
  d365.create = async (entity, payload) => { if (entity === LEAVE) creates.push(payload); return { hr_hrleaveid: 'NEW-LEAVE', ...payload }; };
  return creates;
}

const base = (type, extra = {}) => {
  const { from, to } = futureRange();
  return { hr_leavetype: type, hr_fromdate: from, hr_todate: to, hr_reason: 'Personal work', approverId: APPROVER, ...extra };
};

// ── Casual Leave: supporting document is OPTIONAL ───────────────────────────────
test('Casual Leave submits WITHOUT an attachment → 201, no document linked', async () => {
  const creates = stub();
  const res = await invoke({ body: base('Casual Leave') });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(creates.length, 1);
  assert.ok(!('hr_medcertdocid' in creates[0]) || !creates[0].hr_medcertdocid, 'no supporting document should be linked');
  assert.strictEqual(creates[0].hr_leavetype, toValue('hr_leave_type', 'Casual Leave'));
});

test('Casual Leave submits WITH an attachment → 201, document linked', async () => {
  const creates = stub({ docOwner: USER });
  const res = await invoke({ body: base('Casual Leave', { medCertDocId: DOCID }) });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(creates[0].hr_medcertdocid, DOCID);
});

// ── LOP: supporting document is OPTIONAL ────────────────────────────────────────
test('LOP submits WITHOUT an attachment → 201, no document linked', async () => {
  const creates = stub();
  const res = await invoke({ body: base('LOP') });
  assert.strictEqual(res.statusCode, 201);
  assert.ok(!creates[0].hr_medcertdocid, 'no supporting document should be linked');
  assert.strictEqual(creates[0].hr_leavetype, toValue('hr_leave_type', 'LOP'));
});

test('LOP submits WITH an attachment → 201, document linked', async () => {
  const creates = stub({ docOwner: USER });
  const res = await invoke({ body: base('LOP', { medCertDocId: DOCID }) });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(creates[0].hr_medcertdocid, DOCID);
});

// ── Sick Leave: existing mandatory behaviour must remain UNCHANGED ──────────────
test('Sick Leave still REQUIRES a document when policy applies → 400 without one (unchanged)', async () => {
  const creates = stub({ medCertRequired: true });
  const res = await invoke({ body: base('Sick Leave') });
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /Medical Certificate/i);
  assert.strictEqual(creates.length, 0, 'no leave created when the mandatory certificate is missing');
});

test('Sick Leave with the required document → 201 (unchanged happy path)', async () => {
  const creates = stub({ medCertRequired: true, docOwner: USER });
  const res = await invoke({ body: base('Sick Leave', { medCertDocId: DOCID }) });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(creates[0].hr_medcertdocid, DOCID);
});
