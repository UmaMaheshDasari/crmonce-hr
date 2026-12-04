/**
 * Named-allowance PAYROLL GENERATION + write hardening (prod incident: Basic 12000 + Bonus 5000).
 *
 *  - A normal generation persists hr_gross=17000 AND hr_allowancesjson with the Bonus; the
 *    payslip (computeFigures) then shows Basic 12000, Bonus 5000, Gross 17000.
 *  - When hr_hrpayroll.hr_allowancesjson is UNKNOWN (not provisioned) and cannot be created,
 *    the write drops ONLY that column — hr_gross is still persisted (NOT all-or-nothing) — and
 *    the run reports a warning instead of silently claiming the snapshot was saved.
 *  - A structure with no custom allowances is unaffected (no snapshot, no warning).
 *
 * No network: d365 + the payroll services are stubbed (mirrors payroll-scope.test.js). axios +
 * getHeaders are also blocked so the self-heal (addMissingColumn) can't reach the network.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const d365 = require('../src/services/d365.service');
const { toValue } = require('../src/services/picklist');
const payrollSettings = require('../src/services/payroll-settings.service');
const ptMaster = require('../src/services/pt-master.service');
const salaryStructure = require('../src/services/salary-structure.service');
const advanceService = require('../src/services/advance.service');
const leaveEngine = require('../src/services/leave-engine.service');
const activity = require('../src/services/activity.service');
const company = require('../src/services/company.service');
const { runGeneration } = require('../src/modules/payroll/payroll.routes');
const { computeFigures } = require('../src/services/payslip.service');

const E = d365.constructor.entities;
const PAYROLL = E.payroll;
const EMP = '11111111-1111-1111-1111-111111111111';
const DRAFT = toValue('hr_payroll_status', 'draft');
const STRUCTURE = {
  id: 'ss-1', effectiveFrom: '2026-11-01', status: 'active',
  basic: 12000, hra: 0, special: 0, medical: 0, conveyance: 0, otherAllowance: 0,
  customAllowances: [{ name: 'Diwali Bouns', amount: 5000 }],
  pfApplicable: false, pfAmount: 0, professionalTax: 0, incomeTax: 0, otherDeductions: 0,
};

let created, updates, saved, missingAllowancesCol, existingDraft, getHeadersCalls, savedAutoProv;

beforeEach(() => {
  created = []; updates = []; missingAllowancesCol = false; existingDraft = null; getHeadersCalls = 0;
  savedAutoProv = process.env.AUTO_PROVISION;
  saved = {
    gl: d365.getListOptional, g: d365.getList, c: d365.create, u: d365.update, gh: d365.getHeaders,
    ap: axios.post, ps: payrollSettings.getResolved, slabs: ptMaster.loadActiveSlabs, pt: ptMaster.getProfessionalTax,
    st: salaryStructure.getActiveStructure, adv: advanceService.applyMonthlyRecovery,
    split: leaveEngine.splitMonthLeave, bal: leaveEngine.getBalance, pend: leaveEngine.pendingMonthDays,
    rec: activity.record, co: company.getCompany,
  };
  d365.getListOptional = async (entity) => {
    if (entity === E.employee) return { data: [{ hr_hremployeeid: EMP, hr_hremployee1: 'Asha', hr_ptstate: 'Andhra Pradesh' }], count: 1 };
    if (entity === PAYROLL) return existingDraft ? { data: [existingDraft], count: 1 } : { data: [], count: 0 };
    return { data: [] };
  };
  d365.getList = async () => ({ data: [] });   // no attendance this month
  // getHeaders is called ONLY by the self-heal (addMissingColumn → post/get); count + block it
  // so a test can prove whether request-time provisioning was attempted.
  d365.getHeaders = async () => { getHeadersCalls++; throw new Error('no creds in test'); };
  axios.post = async () => { throw new Error('no network in test'); };
  // create: when the allowances column is "missing", reject any payload that includes it.
  d365.create = async (entity, data) => {
    if (missingAllowancesCol && data.hr_allowancesjson !== undefined) {
      const e = new Error("The property 'hr_allowancesjson' does not exist on type 'hr_hrpayroll'.");
      e.response = { status: 400, data: { error: { message: "The property 'hr_allowancesjson' does not exist on type 'hr_hrpayroll'." } } };
      throw e;
    }
    created.push(data); return { hr_hrpayrollid: `new-${created.length}` };
  };
  d365.update = async (entity, id, data) => {
    if (missingAllowancesCol && data.hr_allowancesjson !== undefined) {
      const e = new Error("The property 'hr_allowancesjson' does not exist on type 'hr_hrpayroll'.");
      e.response = { status: 400, data: { error: { message: "The property 'hr_allowancesjson' does not exist on type 'hr_hrpayroll'." } } };
      throw e;
    }
    updates.push({ id, data }); return {};
  };

  payrollSettings.getResolved = async () => ({ ...payrollSettings.resolve(null), attendanceRules: { effectiveDate: '2100-01-01' } });
  ptMaster.loadActiveSlabs = async () => [{ id: 'pt-1' }];
  ptMaster.getProfessionalTax = async () => 0;                 // slab on Basic 12000 = 0
  salaryStructure.getActiveStructure = async () => STRUCTURE;
  advanceService.applyMonthlyRecovery = async () => 0;
  leaveEngine.splitMonthLeave = async () => ({ paidLeaveDays: 0, lopLeaveDays: 0 });
  leaveEngine.getBalance = async () => ({ casual: { remaining: 0 }, sick: { remaining: 0 }, earned: { used: 0 }, compOff: { balance: 0 } });
  leaveEngine.pendingMonthDays = async () => 0;
  activity.record = () => {};
  company.getCompany = async () => ({ hr_name: 'C' });
});
afterEach(() => {
  Object.assign(d365, { getListOptional: saved.gl, getList: saved.g, create: saved.c, update: saved.u, getHeaders: saved.gh });
  axios.post = saved.ap;
  payrollSettings.getResolved = saved.ps; ptMaster.loadActiveSlabs = saved.slabs; ptMaster.getProfessionalTax = saved.pt;
  salaryStructure.getActiveStructure = saved.st; advanceService.applyMonthlyRecovery = saved.adv;
  Object.assign(leaveEngine, { splitMonthLeave: saved.split, getBalance: saved.bal, pendingMonthDays: saved.pend });
  activity.record = saved.rec; company.getCompany = saved.co;
  if (savedAutoProv === undefined) delete process.env.AUTO_PROVISION; else process.env.AUTO_PROVISION = savedAutoProv;
});

test('generation PERSISTS hr_gross=17000 and the Bonus snapshot; payslip shows Basic 12000 / Bonus 5000 / Gross 17000', async () => {
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.created, 1);
  assert.strictEqual(created.length, 1);
  const row = created[0];
  assert.strictEqual(row.hr_basic, 12000);
  assert.strictEqual(row.hr_gross, 17000, 'gross includes the bonus');
  assert.deepStrictEqual(JSON.parse(row.hr_allowancesjson), [{ name: 'Diwali Bouns', amount: 5000 }]);
  assert.ok(!r.warnings.some((w) => w.code === 'allowance_snapshot_pending'), 'no pending warning when it persisted');
  // Payslip renders the stored snapshot.
  const f = computeFigures(row);
  assert.strictEqual(f.gross, 17000);
  const bonus = f.earnings.find((e) => e[0] === 'Diwali Bouns');
  assert.ok(bonus && bonus[1] === 5000, 'Bonus is its own earning line');
  assert.strictEqual(f.earnings.find((e) => e[0] === 'Basic')[1], 12000);
});

test('MISSING hr_allowancesjson column: hr_gross is STILL persisted (not all-or-nothing) + a warning is raised', async () => {
  missingAllowancesCol = true;   // column unknown AND self-heal cannot create it (network blocked)
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(created.length, 1, 'the base row was still written');
  const row = created[0];
  assert.strictEqual(row.hr_gross, 17000, 'hr_gross preserved — NOT dropped with the missing column');
  assert.strictEqual(row.hr_allowancesjson, undefined, 'only the unavailable column was dropped');
  assert.ok(r.warnings.some((w) => w.code === 'allowance_snapshot_pending'), 'run reports the snapshot was NOT stored');
});

test('structure with NO custom allowances is unaffected (no snapshot, no warning)', async () => {
  salaryStructure.getActiveStructure = async () => ({ ...STRUCTURE, customAllowances: [] });
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  const row = created[0];
  assert.strictEqual(row.hr_gross, 12000, 'gross = basic only');
  assert.deepStrictEqual(JSON.parse(row.hr_allowancesjson), [], 'empty snapshot');
  assert.ok(!r.warnings.some((w) => w.code === 'allowance_snapshot_pending'));
});

test('UPDATE path with a missing hr_allowancesjson column: only that column is dropped, hr_gross remains, update succeeds (no duplicate)', async () => {
  existingDraft = { hr_hrpayrollid: 'row-1', hr_status: DRAFT, hr_locked: 'false' };
  missingAllowancesCol = true;
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(r.updated, 1);
  assert.strictEqual(created.length, 0, 'updated in place — no new/duplicate row');
  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0].data.hr_gross, 17000, 'hr_gross preserved on the update');
  assert.strictEqual(updates[0].data.hr_allowancesjson, undefined, 'only the unavailable column was dropped');
  assert.ok(r.warnings.some((w) => w.code === 'allowance_snapshot_pending'));
});

test('an UNRELATED Dataverse error bubbles unchanged — no provisioning, no column stripping', async () => {
  d365.create = async () => { const e = new Error('A validation error: hr_basic is out of range.'); e.response = { status: 400, data: { error: { message: 'A validation error: hr_basic is out of range.' } } }; throw e; };
  await assert.rejects(runGeneration({ month: 11, year: 2026, employeeIds: [EMP] }), /validation error|out of range/i);
  assert.strictEqual(getHeadersCalls, 0, 'an unrelated error never triggers schema provisioning');
});

test('AUTO_PROVISION=false: NO metadata creation is attempted; safe fallback (drop column + warning) is used', async () => {
  process.env.AUTO_PROVISION = 'false';
  missingAllowancesCol = true;
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.strictEqual(getHeadersCalls, 0, 'NO schema POST attempted when auto-provisioning is disabled');
  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].hr_gross, 17000, 'hr_gross still persisted');
  assert.strictEqual(created[0].hr_allowancesjson, undefined, 'only the unavailable column dropped');
  assert.ok(r.warnings.some((w) => w.code === 'allowance_snapshot_pending'));
});

test('AUTO_PROVISION enabled (default): request-time self-heal IS attempted, then falls back safely', async () => {
  delete process.env.AUTO_PROVISION;   // unset ⇒ enabled, matching server.js semantics
  missingAllowancesCol = true;
  const r = await runGeneration({ month: 11, year: 2026, employeeIds: [EMP] });
  assert.ok(getHeadersCalls >= 1, 'self-heal (addMissingColumn) was attempted');
  assert.strictEqual(created[0].hr_gross, 17000);
  assert.strictEqual(created[0].hr_allowancesjson, undefined);
  assert.ok(r.warnings.some((w) => w.code === 'allowance_snapshot_pending'));
});
