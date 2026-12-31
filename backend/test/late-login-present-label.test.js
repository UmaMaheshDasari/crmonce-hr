/**
 * "Late Present" attendance-grid label (approvedOn / approvedSet) must come from LATE LOGIN
 * records only. Early Logout permission records live on the SAME table (hr_requesttype) and
 * must NEVER cause a day to be labelled late-present. Legacy Late Login rows with a null
 * request type keep their label (`ne 'early_logout'` is null-safe in OData).
 *
 * The stub emulates Dataverse applying the OData filter the service builds — proving the
 * exclusion is enforced at the QUERY, not just in post-processing. No network.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const lateLogin = require('../src/services/late-login.service');

// Mixed rows on the shared hr_lateLogin table for one employee across three days.
const ROWS = [
  { hr_employeeid: 'E1', hr_date: '2026-05-10', hr_status: 'submitted', hr_requesttype: 'late_login' },
  { hr_employeeid: 'E1', hr_date: '2026-05-11', hr_status: 'submitted', hr_requesttype: 'early_logout' },
  { hr_employeeid: 'E1', hr_date: '2026-05-12', hr_status: 'submitted', hr_requesttype: null },   // legacy → treated as Late Login
];

let orig;
beforeEach(() => { orig = d365.getList; });
afterEach(() => { d365.getList = orig; });

// Emulate Dataverse honouring the relevant predicates in the service's OData filter.
function stubDb() {
  let lastFilter = '';
  d365.getList = async (_e, opts) => {
    const f = lastFilter = String(opts.filter || '');
    const eq = f.match(/hr_date eq '?(\d{4}-\d{2}-\d{2})'?/);
    const ge = f.match(/hr_date ge '?(\d{4}-\d{2}-\d{2})'?/);
    const le = f.match(/hr_date le '?(\d{4}-\d{2}-\d{2})'?/);
    const excludeEarly = /hr_requesttype ne 'early_logout'/.test(f);
    let rows = ROWS.slice();
    if (eq) rows = rows.filter(r => r.hr_date === eq[1]);
    if (ge) rows = rows.filter(r => r.hr_date >= ge[1]);
    if (le) rows = rows.filter(r => r.hr_date <= le[1]);
    if (excludeEarly) rows = rows.filter(r => r.hr_requesttype !== 'early_logout');   // null-safe: null kept
    return { data: rows.map(r => ({ hr_employeeid: r.hr_employeeid, hr_date: r.hr_date, hr_lateloginid: 'x' })) };
  };
  return () => lastFilter;
}

test('approvedSet: Early Logout day is NOT labelled late-present; Late Login + legacy days are', async () => {
  const getFilter = stubDb();
  const set = await lateLogin.approvedSet({ from: '2026-05-01', to: '2026-05-31', employeeId: 'E1' });
  assert.match(getFilter(), /hr_requesttype ne 'early_logout'/, 'query excludes early_logout at the source');
  assert.ok(set.has('E1|2026-05-10'), 'Late Login day → late-present');
  assert.ok(set.has('E1|2026-05-12'), 'legacy null-type Late Login day retained');
  assert.ok(!set.has('E1|2026-05-11'), 'Early Logout day must NOT be late-present');
});

test('approvedOn: true for a Late Login day, false for an Early-Logout-only day', async () => {
  stubDb();
  assert.strictEqual(await lateLogin.approvedOn('E1', '2026-05-10'), true, 'Late Login → labelled');
  assert.strictEqual(await lateLogin.approvedOn('E1', '2026-05-11'), false, 'Early Logout → not labelled');
  assert.strictEqual(await lateLogin.approvedOn('E1', '2026-05-12'), true, 'legacy null-type → labelled');
});

// ── approvedPermissionTypeMap — the attendance-grid "Half Day | Early Logout / Late Login" label ──
// Returns employee|date → the FINALLY approved request type. Only auto/manager approved qualify;
// pending / rejected / cancelled / submitted are excluded at the query. early_logout wins a same-day tie.
const TYPE_ROWS = [
  { hr_employeeid: 'E1', hr_date: '2026-12-02', hr_status: 'manager_approved', hr_requesttype: 'early_logout' },  // Pavankumar case
  { hr_employeeid: 'E1', hr_date: '2026-12-03', hr_status: 'auto_approved',    hr_requesttype: 'late_login' },
  { hr_employeeid: 'E1', hr_date: '2026-12-04', hr_status: 'manager_pending',  hr_requesttype: 'early_logout' },  // pending → excluded
  { hr_employeeid: 'E1', hr_date: '2026-12-05', hr_status: 'manager_rejected', hr_requesttype: 'early_logout' },  // rejected → excluded
  { hr_employeeid: 'E1', hr_date: '2026-12-06', hr_status: 'cancelled',        hr_requesttype: 'late_login' },    // cancelled → excluded
  // same day, both types approved → early_logout wins
  { hr_employeeid: 'E2', hr_date: '2026-12-02', hr_status: 'manager_approved', hr_requesttype: 'late_login' },
  { hr_employeeid: 'E2', hr_date: '2026-12-02', hr_status: 'manager_approved', hr_requesttype: 'early_logout' },
];

// Emulate Dataverse applying the service's status + requesttype + date predicates.
function stubTypeDb() {
  let lastFilter = '';
  d365.getList = async (_e, opts) => {
    const f = lastFilter = String(opts.filter || '');
    const statuses = [...f.matchAll(/hr_status eq '([^']+)'/g)].map(m => m[1]);
    const types = [...f.matchAll(/hr_requesttype eq '([^']+)'/g)].map(m => m[1]);
    const ge = f.match(/hr_date ge '?(\d{4}-\d{2}-\d{2})'?/);
    const le = f.match(/hr_date le '?(\d{4}-\d{2}-\d{2})'?/);
    const empM = f.match(/hr_employeeid eq '([^']+)'/);
    let rows = TYPE_ROWS.slice();
    if (statuses.length) rows = rows.filter(r => statuses.includes(r.hr_status));
    if (types.length) rows = rows.filter(r => types.includes(r.hr_requesttype));
    if (empM) rows = rows.filter(r => r.hr_employeeid === empM[1]);
    if (ge) rows = rows.filter(r => r.hr_date >= ge[1]);
    if (le) rows = rows.filter(r => r.hr_date <= le[1]);
    return { data: rows.map(r => ({ hr_employeeid: r.hr_employeeid, hr_date: r.hr_date, hr_requesttype: r.hr_requesttype })) };
  };
  return () => lastFilter;
}

test('approvedPermissionTypeMap: query is scoped to FINALLY-approved statuses only', async () => {
  const getFilter = stubTypeDb();
  await lateLogin.approvedPermissionTypeMap({ from: '2026-12-01', to: '2026-12-31' });
  const f = getFilter();
  assert.match(f, /hr_status eq 'auto_approved'/);
  assert.match(f, /hr_status eq 'manager_approved'/);
  assert.ok(!/manager_pending|manager_rejected|'cancelled'|'submitted'/.test(f), 'pending/rejected/cancelled/submitted never queried');
  assert.match(f, /hr_requesttype eq 'early_logout'/);
  assert.match(f, /hr_requesttype eq 'late_login'/);
});

test('approvedPermissionTypeMap: approved Early Logout → early_logout; approved Late Login → late_login', async () => {
  stubTypeDb();
  const map = await lateLogin.approvedPermissionTypeMap({ from: '2026-12-01', to: '2026-12-31', employeeId: 'E1' });
  assert.strictEqual(map.get('E1|2026-12-02'), 'early_logout', 'approved Early Logout labelled');
  assert.strictEqual(map.get('E1|2026-12-03'), 'late_login', 'approved Late Login labelled');
});

test('approvedPermissionTypeMap: pending / rejected / cancelled are NOT labelled', async () => {
  stubTypeDb();
  const map = await lateLogin.approvedPermissionTypeMap({ from: '2026-12-01', to: '2026-12-31', employeeId: 'E1' });
  assert.ok(!map.has('E1|2026-12-04'), 'pending → no label');
  assert.ok(!map.has('E1|2026-12-05'), 'rejected → no label');
  assert.ok(!map.has('E1|2026-12-06'), 'cancelled → no label');
});

test('approvedPermissionTypeMap: no matching request → empty (no label)', async () => {
  stubTypeDb();
  const map = await lateLogin.approvedPermissionTypeMap({ from: '2026-12-10', to: '2026-12-31', employeeId: 'E1' });
  assert.strictEqual(map.size, 0);
});

test('approvedPermissionTypeMap: a same-day approved Early Logout + Late Login → Early Logout wins', async () => {
  stubTypeDb();
  const map = await lateLogin.approvedPermissionTypeMap({ from: '2026-12-01', to: '2026-12-31', employeeId: 'E2' });
  assert.strictEqual(map.get('E2|2026-12-02'), 'early_logout');
});

test('approvedPermissionTypeMap: a Dataverse failure yields an empty map (best-effort, no label)', async () => {
  d365.getList = async () => { throw new Error('table not provisioned'); };
  const map = await lateLogin.approvedPermissionTypeMap({ from: '2026-12-01', to: '2026-12-31' });
  assert.strictEqual(map.size, 0);
});
