/**
 * Payroll-column backfill on an EXISTING hr_hrpayroll entity (the hr_AllowancesJson gap).
 *
 * ensurePayrollColumns() must create columns MISSING from the existing table, verify each
 * created column is queryable before counting it ready, never modify existing columns, be
 * idempotent, and report failure accurately (never a false success). addMissingColumn() must
 * self-create one column on demand (used by the payroll write path).
 *
 * No network: axios.get/post + d365.getHeaders are stubbed to emulate Dataverse metadata.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';
process.env.PROVISION_VERIFY_TRIES = '3';
process.env.PROVISION_VERIFY_DELAY_MS = '1';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const d365 = require('../src/services/d365.service');
const prov = require('../src/services/provision-payroll-columns');

let present, posted, propagate, failFor, saved;

beforeEach(() => {
  present = new Set(['hr_gross', 'hr_pf']);   // a couple already exist — must never be re-created
  posted = []; propagate = true; failFor = null;
  saved = { get: axios.get, post: axios.post, gh: d365.getHeaders };
  d365.getHeaders = async () => ({});
  axios.get = async (url) => {
    if (/\/Attributes\?/.test(url)) return { data: { value: [...present].map((l) => ({ LogicalName: l })) } };
    return { data: {} };
  };
  axios.post = async (url, body) => {
    const name = body?.SchemaName;
    if (failFor && name === failFor) { const e = new Error('privilege'); e.response = { status: 403, data: { error: { message: 'User lacks prvCreateAttribute' } } }; throw e; }
    posted.push(name);
    if (propagate || name !== 'hr_AllowancesJson') present.add(String(name).toLowerCase());
    return { data: {} };
  };
});
afterEach(() => { Object.assign(axios, { get: saved.get, post: saved.post }); d365.getHeaders = saved.gh; });

test('missing hr_allowancesjson on an existing table → created, verified, status ok', async () => {
  const r = await prov.ensurePayrollColumns(console);
  assert.ok(posted.includes('hr_AllowancesJson'), 'the missing column was created');
  assert.ok(!posted.includes('hr_Gross') && !posted.includes('hr_PF'), 'existing columns never re-created');
  assert.strictEqual(r.status, 'ok');
});

test('idempotent: when every column is present, nothing is created', async () => {
  await prov.ensurePayrollColumns(console);   // first run creates the rest
  posted = [];
  const r2 = await prov.ensurePayrollColumns(console);
  assert.deepStrictEqual(posted, []);
  assert.strictEqual(r2.status, 'ok');
});

test('create failure is reported (status partial, column in failed)', async () => {
  failFor = 'hr_AllowancesJson';
  const r = await prov.ensurePayrollColumns(console);
  assert.strictEqual(r.status, 'partial');
  assert.ok(r.failed.includes('hr_AllowancesJson'));
});

test('created but NOT queryable (metadata delay) → NOT reported ready (status partial)', async () => {
  propagate = false;
  const r = await prov.ensurePayrollColumns(console);
  assert.ok(posted.includes('hr_AllowancesJson'), 'create attempted');
  assert.ok(r.failed.includes('hr_AllowancesJson'), 'not counted ready while unqueryable');
  assert.strictEqual(r.status, 'partial');
});

test('addMissingColumn creates + verifies one column on demand (write-path self-heal)', async () => {
  const ok = await prov.addMissingColumn('hr_allowancesjson', console);
  assert.strictEqual(ok, true);
  assert.ok(posted.includes('hr_AllowancesJson'));
});

test('addMissingColumn returns false when creation is refused (e.g. no customizer privilege)', async () => {
  failFor = 'hr_AllowancesJson';
  const ok = await prov.addMissingColumn('hr_allowancesjson', console);
  assert.strictEqual(ok, false);
});
