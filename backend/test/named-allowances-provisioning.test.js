/**
 * Salary-structure column backfill (the Dataverse `hr_allowancesjson` provisioning fix).
 *
 * ensureColumns() must add columns that are MISSING from an ALREADY-EXISTING table,
 * verify each created column is actually queryable before counting it ready, never touch
 * existing columns, be idempotent, and report failure accurately (so a caller can't claim
 * provisioning success when a required column could not be created/verified).
 *
 * No network: axios.get/post + d365.getHeaders are stubbed to emulate Dataverse metadata.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';
process.env.PROVISION_VERIFY_TRIES = '3';     // keep metadata-verify polling fast in tests
process.env.PROVISION_VERIFY_DELAY_MS = '1';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const d365 = require('../src/services/d365.service');
const prov = require('../src/services/provision-salary-structure');

const ALLOW = 'hr_allowancesjson';
let present;          // Set of attribute logical names Dataverse currently reports
let posted;           // SchemaNames POSTed (column creates)
let propagate;        // whether a created column becomes queryable (metadata propagation)
let postFailFor;      // SchemaName whose create should fail (non-exists error)
let saved;

beforeEach(() => {
  present = new Set(['hr_basic', 'hr_hra']);   // a couple already exist — must never be re-created
  posted = []; propagate = true; postFailFor = null;
  saved = { get: axios.get, post: axios.post, gh: d365.getHeaders };
  d365.getHeaders = async () => ({});
  axios.get = async (url) => {
    if (/\/Attributes\?/.test(url)) return { data: { value: [...present].map((l) => ({ LogicalName: l })) } };
    return { data: {} };
  };
  axios.post = async (url, body) => {
    const name = body?.SchemaName;
    if (postFailFor && name === postFailFor) { const e = new Error('privilege'); e.response = { status: 403, data: { error: { message: 'User lacks prvCreateAttribute' } } }; throw e; }
    posted.push(name);
    if (propagate || name !== 'hr_AllowancesJson') present.add(String(name).toLowerCase());   // created & queryable
    return { data: {} };
  };
});
afterEach(() => { Object.assign(axios, { get: saved.get, post: saved.post }); d365.getHeaders = saved.gh; });

test('1 — missing hr_allowancesjson on an existing table → it is created, ok:true', async () => {
  const r = await prov.ensureColumns(console);
  assert.ok(posted.includes('hr_AllowancesJson'), 'the missing column was created');
  assert.ok(r.created.includes('hr_AllowancesJson'));
  assert.strictEqual(r.ok, true);
});

test('4 — existing columns are NEVER re-created/modified', async () => {
  await prov.ensureColumns(console);
  assert.ok(!posted.includes('hr_Basic') && !posted.includes('hr_HRA'), 'present columns are skipped');
});

test('2 & 3 — all columns present → nothing created; repeated runs are idempotent', async () => {
  await prov.ensureColumns(console);   // first run creates everything missing
  posted = [];                          // now every column is present
  const r2 = await prov.ensureColumns(console);
  assert.deepStrictEqual(posted, [], 'second run creates nothing');
  assert.strictEqual(r2.ok, true);
  assert.deepStrictEqual(r2.created, []);
});

test('5 — column CREATE failure is reported accurately (ok:false, named + not created)', async () => {
  postFailFor = 'hr_AllowancesJson';
  const r = await prov.ensureColumns(console);
  assert.strictEqual(r.ok, false);
  assert.ok(r.failed.includes('hr_AllowancesJson'));
  assert.ok(!r.created.includes('hr_AllowancesJson'), 'a failed create is never reported as created');
});

test('6 — created but NOT yet queryable (metadata delay) → NOT reported ready (ok:false)', async () => {
  propagate = false;   // POST "succeeds" but the attribute never shows up in metadata
  const r = await prov.ensureColumns(console);
  assert.ok(posted.includes('hr_AllowancesJson'), 'create was attempted');
  assert.ok(!r.created.includes('hr_AllowancesJson'), 'not counted ready while unqueryable');
  assert.ok(r.failed.includes('hr_AllowancesJson'));
  assert.strictEqual(r.ok, false, 'provisioning does NOT report success on a false-ready column');
});

test('ensureSalaryStructureTable on an existing table reports partial when a column cannot be created', async () => {
  // Existing table (getList probe succeeds) + allowances create fails → status 'partial'.
  const savedGetList = d365.getList;
  d365.getList = async () => ({ data: [], count: 0 });
  postFailFor = 'hr_AllowancesJson';
  try {
    const res = await prov.ensureSalaryStructureTable(console);
    assert.strictEqual(res.status, 'partial');
    assert.ok(res.failed.includes('hr_AllowancesJson'));
  } finally { d365.getList = savedGetList; }
});
