/**
 * Late Login employee self-service rules (information-only record):
 *   • EDIT is REASON-ONLY — only hr_reason is written; date/time/shift/remarks ignored;
 *     status never touched.
 *   • DELETE is disabled for Late Login (Edit-only) — the lifecycle engine refuses it.
 *   • Early Logout is UNCHANGED — full edit (time + 2-hour window) and delete still work.
 *
 * No network: d365 get/update/delete/create/getList stubbed. Adapters are the real ones.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const lifecycle = require('../src/services/request-lifecycle.service');
require('../src/services/request-adapters');   // registers late_login / early_logout / … adapters

const OWNER = { id: 'emp-1', role: 'employee', name: 'Vishwesh' };

const permRow = (over = {}) => ({ hr_lateloginid: 'll1', hr_employeeid: OWNER.id, hr_employeename: 'V', hr_status: 'submitted', hr_managerstatus: '', hr_date: '2026-05-20', ...over });

let orig;
beforeEach(() => {
  orig = { gio: d365.getByIdOptional, upd: d365.update, del: d365.delete, cr: d365.create, gl: d365.getList };
  d365.create = async () => ({});               // audit write → no-op
  d365.getList = async () => ({ data: [] });    // active-cancellation lookup → none
});
afterEach(() => { d365.getByIdOptional = orig.gio; d365.update = orig.upd; d365.delete = orig.del; d365.create = orig.cr; d365.getList = orig.gl; });

// ── EDIT: reason-only, status preserved ───────────────────────────────────────
test('Late Login edit writes ONLY hr_reason and never the status', async () => {
  let patch; d365.getByIdOptional = async () => permRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'late_login', id: 'll1', edits: { reason: 'traffic', actualTime: '10:45', date: '2026-05-21' }, user: OWNER });
  assert.deepStrictEqual(Object.keys(patch), ['hr_reason'], 'reason is the only field written');
  assert.strictEqual(patch.hr_reason, 'traffic');
});

test('Late Login edit does not change a completed record\'s status (reason edit only)', async () => {
  let patch; d365.getByIdOptional = async () => permRow({ hr_status: 'completed' });   // completed → canonical pending
  d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'late_login', id: 'll1', edits: { reason: 'late, machine issue' }, user: OWNER });
  assert.strictEqual(patch.hr_reason, 'late, machine issue');
  assert.ok(!('hr_status' in patch), 'status untouched — record stays completed');
});

test('Late Login edit on a terminal (cancelled) record is rejected → 409', async () => {
  let updated = false; d365.getByIdOptional = async () => permRow({ hr_status: 'cancelled' });
  d365.update = async () => { updated = true; return {}; };
  await assert.rejects(
    () => lifecycle.edit({ type: 'late_login', id: 'll1', edits: { reason: 'x' }, user: OWNER }),
    (e) => e.status === 409 && /can no longer be modified/i.test(e.message),
  );
  assert.strictEqual(updated, false);
});

// ── DELETE: disabled for Late Login ───────────────────────────────────────────
test('Late Login DELETE is refused (Edit-only) → 400, nothing deleted', async () => {
  let deleted = false; d365.getByIdOptional = async () => permRow(); d365.delete = async () => { deleted = true; return {}; };
  await assert.rejects(
    () => lifecycle.remove({ type: 'late_login', id: 'll1', user: OWNER }),
    (e) => e.status === 400 && /cannot be deleted/i.test(e.message),
  );
  assert.strictEqual(deleted, false, 'no Dataverse delete for a Late Login record');
});

// ── Early Logout: UNCHANGED ───────────────────────────────────────────────────
test('Early Logout edit STILL maps the login time (full edit preserved)', async () => {
  let patch; d365.getByIdOptional = async () => permRow(); d365.update = async (_e, _id, p) => { patch = p; return {}; };
  await lifecycle.edit({ type: 'early_logout', id: 'll1', edits: { expectedTime: '18:00', actualTime: '16:30', reason: 'leave early' }, user: OWNER });
  assert.strictEqual(patch.hr_actualtime, '16:30', 'Early Logout still edits the time');
  assert.strictEqual(patch.hr_expectedtime, '18:00');
});

test('Early Logout DELETE is STILL allowed for a pending record', async () => {
  let deleted = null; d365.getByIdOptional = async () => permRow(); d365.delete = async (entity, id) => { deleted = { entity, id }; return {}; };
  const res = await lifecycle.remove({ type: 'early_logout', id: 'll1', user: OWNER });
  assert.deepStrictEqual(res, { deleted: true });
  assert.ok(deleted && deleted.id === 'll1', 'Early Logout delete reaches Dataverse');
});
