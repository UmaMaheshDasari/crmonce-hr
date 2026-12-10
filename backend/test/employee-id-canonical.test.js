/**
 * Employee ID is the canonical employee identifier; the retired Employee Code
 * (hr_employeecode) is no longer read for display, resolution, or import keys.
 * The eTime device code (hr_etimecode) is kept only as a last-resort fallback.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test } = require('node:test');
const assert = require('node:assert');
const { employeeIdOf } = require('../src/services/request-notify.service');
const ie = require('../src/services/import-export.service');

// ── Canonical resolver: hr_employeeid → hr_etimecode; retired Employee Code ignored ──
test('employeeIdOf: uses hr_employeeid when present', () => {
  assert.strictEqual(employeeIdOf({ hr_employeeid: 'EMP1039', hr_etimecode: '40', hr_employeecode: '40' }), 'EMP1039');
});

test('employeeIdOf: the retired hr_employeecode is NEVER used as a fallback', () => {
  // Only the retired code present → resolves to empty, not the retired code.
  assert.strictEqual(employeeIdOf({ hr_employeecode: 'OLD7' }), '');
});

test('employeeIdOf: falls back to the eTime device code when hr_employeeid is missing', () => {
  assert.strictEqual(employeeIdOf({ hr_etimecode: '42', hr_employeecode: 'OLD7' }), '42');
});

test('employeeIdOf: empty when no identifier at all (no fabricated id, GUID never used)', () => {
  assert.strictEqual(employeeIdOf({ hr_hremployeeid: 'GUID-1', hr_hremployee1: 'A' }), '');
});

// ── Import/Export: every employee-keyed type keys on the Employee ID ──
test('import schema: employeeKey is "employeeId" and the header reads "Employee ID" (never Employee Code)', () => {
  const employeeKeyedTypes = Object.entries(ie.TYPES).filter(([, cfg]) => cfg.employeeKey);
  assert.ok(employeeKeyedTypes.length > 0, 'at least one employee-keyed import type exists');
  for (const [name, cfg] of employeeKeyedTypes) {
    assert.strictEqual(cfg.employeeKey, 'employeeId', `${name}.employeeKey must be employeeId`);
    const col = cfg.columns.find((c) => c.key === cfg.employeeKey);
    assert.ok(col, `${name} has a column for its employeeKey`);
    assert.strictEqual(col.header, 'Employee ID', `${name} identifier column header is "Employee ID"`);
    assert.ok(!cfg.columns.some((c) => c.key === 'employeeCode'), `${name} has no legacy employeeCode column key`);
  }
});

test('import validation resolves rows keyed by employeeId (payroll)', () => {
  const v = ie.validateRows('payroll', [{ __row: 2, employeeId: 'EMP1039', month: 3, year: 2026, status: 'draft' }]);
  // employeeId is honoured (no "required" error on the identifier column).
  assert.ok(!v.rows[0].errors.some((e) => /employee id/i.test(e)), 'employeeId satisfies the required identifier');
});
