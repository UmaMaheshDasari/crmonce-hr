/**
 * Proves the retired Dataverse column hr_employeecode is NOT read at runtime by:
 *   (1) Employee ID generation  — uniqueness comes from the canonical hr_employeeid only.
 *   (2) Employee import resolution — identifiers resolve via hr_employeeid + the eTime
 *       device code (hr_etimecode); the old Employee Code no longer resolves (intentional).
 * GUID relationships are preserved throughout (resolution yields hr_hremployeeid).
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const empRoutes = require('../src/modules/employees/employee.routes');
const ieRoutes = require('../src/modules/shared/import-export.routes');

const EMP = d365.constructor.entities.employee;

// Record every select/optionalSelect d365.getListOptional is asked for, so we can prove
// no query ever requests hr_employeecode.
let selects;
let listData;
let origGetListOptional;
beforeEach(() => {
  selects = [];
  listData = [];
  origGetListOptional = d365.getListOptional;
  d365.getListOptional = async (_entity, opts) => {
    selects.push(`${opts?.select || ''},${opts?.optionalSelect || ''}`);
    return { data: listData };
  };
});
afterEach(() => { d365.getListOptional = origGetListOptional; });

const noEmployeeCodeQueried = () => selects.every((s) => !/hr_employeecode/i.test(s));

// ── (1) Employee ID generation ──────────────────────────────────────────────
test('generation: maxEmployeeCodeNumber never queries hr_employeecode', async () => {
  listData = [{ hr_employeeid: 'EMP1012' }];
  await empRoutes.maxEmployeeCodeNumber();
  assert.ok(selects.length > 0, 'a query was made');
  assert.ok(noEmployeeCodeQueried(), `no select requested hr_employeecode: ${selects.join(' ; ')}`);
});

test('generation: next Employee ID = max(hr_employeeid)+1; a number living only in the retired code is ignored', async () => {
  listData = [
    { hr_employeeid: 'EMP1043' },
    { hr_employeeid: 'EMP1041' },
    { hr_employeecode: 'EMP9999' },   // retired column — MUST NOT influence the next ID
  ];
  const next = await empRoutes.nextEmployeeId();
  assert.strictEqual(next, 'EMP1044', 'derives from hr_employeeid max (1043), not the retired 9999');
  assert.match(next, /^EMP\d{4}$/, 'existing EMP#### format preserved');
});

test('generation: no existing hr_employeeid → starts at EMP0001 (format preserved)', async () => {
  listData = [];
  assert.strictEqual(await empRoutes.nextEmployeeId(), 'EMP0001');
});

// ── (2) Employee import resolution ──────────────────────────────────────────
const buildIndex = async (data) => { listData = data; return ieRoutes.employeeIndex(); };

test('import: employeeIndex never queries hr_employeecode', async () => {
  await buildIndex([{ hr_hremployeeid: 'GUID-1', hr_employeeid: 'EMP1039', hr_etimecode: '40' }]);
  assert.ok(noEmployeeCodeQueried(), `no select requested hr_employeecode: ${selects.join(' ; ')}`);
});

test('import: resolves by Employee ID and by eTime device code → the employee GUID (GUID preserved)', async () => {
  const idx = await buildIndex([
    { hr_hremployeeid: 'GUID-1', hr_hremployee1: 'Alice', hr_employeeid: 'EMP1039', hr_etimecode: '40', hr_employeecode: 'OLD7' },
  ]);
  assert.strictEqual(idx.byCode.get('emp1039').guid, 'GUID-1', 'Employee ID resolves to the GUID');
  assert.strictEqual(idx.byCode.get('40').guid, 'GUID-1', 'eTime device code still resolves to the GUID');
  assert.strictEqual(idx.byCode.has('old7'), false, 'retired Employee Code is NOT indexed → no longer resolves');
});

test('import: resolveEmployees accepts an Employee ID, rejects an old Employee Code (documented compat removal)', async () => {
  const idx = await buildIndex([
    { hr_hremployeeid: 'GUID-9', hr_hremployee1: 'Bob', hr_employeeid: 'EMP2001', hr_etimecode: '77', hr_employeecode: 'LEGACY1' },
  ]);
  const preview = {
    rows: [
      { status: 'valid', errors: [], data: { employeeId: 'EMP2001', category: 'casual', days: 1 } },  // by Employee ID
      { status: 'valid', errors: [], data: { employeeId: '77', category: 'casual', days: 1 } },        // by eTime code
      { status: 'valid', errors: [], data: { employeeId: 'LEGACY1', category: 'casual', days: 1 } },   // by retired code → fails
    ],
    summary: {},
  };
  ieRoutes.resolveEmployees('leavebalance', preview, idx);
  assert.strictEqual(preview.rows[0]._guid, 'GUID-9', 'Employee ID import resolves to the GUID');
  assert.strictEqual(preview.rows[1]._guid, 'GUID-9', 'eTime device-code import still resolves');
  assert.strictEqual(preview.rows[2].status, 'error', 'old Employee Code row is rejected, not silently mapped');
  assert.ok(/Unknown employee/i.test(preview.rows[2].errors.join(' ')), 'rejection is explicit');
});
