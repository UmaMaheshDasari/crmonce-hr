/**
 * Named-allowances round-trip over the REAL salary-structure router (C1 fix).
 *
 * Verifies the three UI reads (list / get-by-id / history) now request the OPTIONAL
 * hr_allowancesjson column and return `customAllowances`, that a missing column still
 * strips-and-retries (backward-compatible), and that editing + saving a structure
 * preserves its additional allowances instead of wiping them to [].
 *
 * No network: d365 is stubbed. The router, svc.validate/shape/toDataverse and the real
 * getListOptional/getByIdOptional strip logic are exercised for real (not mocked results).
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const axios = require('axios');
const d365 = require('../src/services/d365.service');
const router = require('../src/modules/payroll/salary-structure.routes');

const ENTITY = d365.constructor.entities.salaryStructure;
const EMP = '11111111-1111-1111-1111-111111111111';
const HR = { id: 'hr-guid', role: 'super_admin', name: 'Admin' };

const structRow = (over = {}) => ({
  hr_salarystructureid: 's1', hr_employeeid: EMP, hr_employeename: 'Asha', hr_effectivefrom: '2026-08-01',
  hr_basic: 30000, hr_hra: 0, hr_special: 0, hr_medical: 0, hr_conveyance: 0, hr_otherallowance: 2000,
  hr_status: 'active', hr_allowancesjson: '[{"name":"Bonus","amount":5000}]', ...over,
});

let server, base, currentUser;
let calls, updates, created, listRows, byId, saved;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = currentUser; next(); });
  app.use('/salary', router);
  app.use((err, req, res, next) => { res.status(err.status || 500).json({ error: err.message || 'error' }); });   // eslint-disable-line no-unused-vars
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

beforeEach(() => {
  currentUser = HR; calls = []; updates = []; created = []; listRows = [structRow()]; byId = { s1: structRow() };
  saved = { gl: d365.getListOptional, gb: d365.getByIdOptional, g: d365.getList, c: d365.create, u: d365.update };

  d365.getListOptional = async (entity, params) => {
    calls.push({ fn: 'list', entity, params });
    if (entity === ENTITY) return { data: listRows, count: listRows.length };
    return { data: [], count: 0 };   // employee enrich → harmless
  };
  d365.getByIdOptional = async (entity, id, params) => {
    calls.push({ fn: 'byId', entity, id, params });
    if (entity === ENTITY) return byId[id] || structRow();
    return {};
  };
  d365.create = async (entity, data) => { created.push(data); return { hr_salarystructureid: 'new1', ...data }; };
  d365.update = async (entity, id, data) => { updates.push({ id, data }); return { ...(byId[id] || structRow()), ...data }; };
});
afterEach(() => { Object.assign(d365, { getListOptional: saved.gl, getByIdOptional: saved.gb, getList: saved.g, create: saved.c, update: saved.u }); });

test('LIST returns customAllowances and requests the optional hr_allowancesjson column', async () => {
  const body = await (await fetch(`${base}/salary`)).json();
  assert.strictEqual(body.data[0].customAllowances[0].name, 'Bonus');
  assert.strictEqual(body.data[0].customAllowances[0].amount, 5000);
  const c = calls.find((x) => x.fn === 'list' && x.entity === ENTITY);
  assert.match(c.params.optionalSelect || '', /hr_allowancesjson/, 'list read passes optionalSelect');
});

test('GET /:id returns customAllowances and requests the optional column', async () => {
  const body = await (await fetch(`${base}/salary/s1`)).json();
  assert.strictEqual(body.customAllowances[0].amount, 5000);
  const c = calls.find((x) => x.fn === 'byId' && x.entity === ENTITY);
  assert.match(c.params.optionalSelect || '', /hr_allowancesjson/, 'get-by-id passes optionalSelect');
});

test('HISTORY returns customAllowances and requests the optional column', async () => {
  listRows = [structRow(), structRow({ hr_salarystructureid: 's0', hr_effectivefrom: '2026-01-01', hr_allowancesjson: '[]' })];
  const body = await (await fetch(`${base}/salary/employee/${EMP}`)).json();
  const latest = body.data.find((r) => r.id === 's1');
  assert.strictEqual(latest.customAllowances[0].name, 'Bonus');
  const c = calls.find((x) => x.fn === 'list' && x.entity === ENTITY);
  assert.match(c.params.optionalSelect || '', /hr_allowancesjson/, 'history read passes optionalSelect');
});

test('LIST with a MISSING hr_allowancesjson column strips-and-retries (backward-compatible)', async () => {
  // Use the REAL getListOptional so its strip-and-retry runs; make the primitive getList
  // throw a missing-property error ONLY when the select includes the optional column.
  d365.getListOptional = saved.gl;
  d365.getList = async (entity, params) => {
    if (String(params.select || '').includes('hr_allowancesjson')) {
      const e = new Error("Could not find a property named 'hr_allowancesjson'");
      e.response = { status: 400, data: { error: { message: "Could not find a property named 'hr_allowancesjson'" } } };
      throw e;
    }
    if (entity === ENTITY) return { data: [structRow({ hr_allowancesjson: undefined })], count: 1 };
    return { data: [], count: 0 };
  };
  const res = await fetch(`${base}/salary`);
  assert.strictEqual(res.status, 200, 'still 200 despite the missing column');
  const body = await res.json();
  assert.deepStrictEqual(body.data[0].customAllowances, [], 'degrades to [] (no crash, no 500)');
});

test('EDIT without touching allowances PRESERVES them (not wiped to [])', async () => {
  // UI-independent guarantee: a PATCH body that omits customAllowances keeps the stored list.
  const res = await fetch(`${base}/salary/s1`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ basic: 40000 }),
  });
  assert.strictEqual(res.status, 200);
  const mainUpdate = updates.find((u) => u.id === 's1' && u.data.hr_allowancesjson !== undefined);
  assert.ok(mainUpdate, 'the update wrote hr_allowancesjson');
  assert.match(mainUpdate.data.hr_allowancesjson, /"Bonus"/, 'Bonus preserved, not wiped to []');
  assert.match(mainUpdate.data.hr_allowancesjson, /5000/);
});

test('EDIT re-sending the same allowances (UI flow) preserves them', async () => {
  const res = await fetch(`${base}/salary/s1`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ basic: 40000, customAllowances: [{ name: 'Bonus', amount: 5000 }] }),
  });
  assert.strictEqual(res.status, 200);
  const mainUpdate = updates.find((u) => u.id === 's1' && u.data.hr_allowancesjson !== undefined);
  assert.deepStrictEqual(JSON.parse(mainUpdate.data.hr_allowancesjson), [{ name: 'Bonus', amount: 5000 }]);
});

// ── Fix 2: safe writes when the hr_allowancesjson column is (not) available ──
test('7 — a NORMAL save (column available) persists allowances and does NOT flag them pending', async () => {
  const res = await fetch(`${base}/salary/s1`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ basic: 40000, customAllowances: [{ name: 'Bonus', amount: 5000 }] }),
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.allowancesSaved, undefined, 'ordinary success — no pending flag');
  assert.strictEqual(body.warning, undefined);
  const upd = updates.find((u) => u.id === 's1' && u.data.hr_allowancesjson !== undefined);
  assert.match(upd.data.hr_allowancesjson, /Bonus/);
});

test('8 — MISSING column: base saved WITHOUT allowances, response flags it, submitted data preserved (no silent loss)', async () => {
  // addMissingColumn (inside writeWithRepair) must not hit the network.
  const savedGh = d365.getHeaders, savedPost = axios.post;
  d365.getHeaders = async () => ({}); axios.post = async () => ({ data: {} });
  // update throws "property does not exist" while the body carries hr_allowancesjson; succeeds without it.
  d365.update = async (entity, id, data) => {
    if (data.hr_allowancesjson !== undefined) {
      const e = new Error("The property 'hr_allowancesjson' does not exist on type 'hr_salarystructure'.");
      e.response = { status: 400, data: { error: { message: "The property 'hr_allowancesjson' does not exist on type 'hr_salarystructure'." } } };
      throw e;
    }
    updates.push({ id, data });
    return { ...structRow(), ...data, hr_allowancesjson: undefined };
  };
  try {
    const res = await fetch(`${base}/salary/s1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ basic: 40000, customAllowances: [{ name: 'Bonus', amount: 5000 }] }),
    });
    assert.strictEqual(res.status, 200, 'base structure still saved');
    const body = await res.json();
    assert.strictEqual(body.allowancesSaved, false, 'clearly reports allowances were NOT saved');
    assert.ok(/not saved yet|still being set up/i.test(body.warning || ''), 'includes a warning');
    assert.deepStrictEqual(body.pendingAllowances, [{ name: 'Bonus', amount: 5000 }], 'submitted allowances preserved for retry');
    const succeeded = updates.find((u) => u.id === 's1');
    assert.ok(succeeded, 'the base structure was written');
    assert.strictEqual(succeeded.data.hr_allowancesjson, undefined, 'the successful write carried NO allowances column');
    assert.strictEqual(succeeded.data.hr_basic, 40000, 'the rest of the structure was saved');
  } finally { d365.getHeaders = savedGh; axios.post = savedPost; }
});

test('9 — an UNRELATED Dataverse 400 is NOT treated as a missing-column error (no strip, surfaces the error)', async () => {
  d365.update = async (entity, id, data) => {
    const e = new Error('A validation error occurred: hr_basic is out of range.');
    e.response = { status: 400, data: { error: { message: 'A validation error occurred: hr_basic is out of range.' } } };
    e.status = 400; throw e;
  };
  const res = await fetch(`${base}/salary/s1`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ basic: 40000, customAllowances: [{ name: 'Bonus', amount: 5000 }] }),
  });
  assert.strictEqual(res.status, 400, 'unrelated error surfaces as a failure, not a partial success');
  const body = await res.json();
  assert.match(body.error || '', /validation error|out of range/i);
  assert.strictEqual(body.allowancesSaved, undefined, 'never a partial-success shape for an unrelated error');
  assert.strictEqual(updates.length, 0, 'no stripped retry was written');
});
