/**
 * Comp-Off earned reconciliation — CONCURRENCY + partial-approval recovery.
 *
 * Covers: concurrent reconcileEarned for the same employee (in-process mutex → no duplicate),
 * different employees not blocking each other, a create whose response is lost (retry does not
 * duplicate), a ledger READ failure (never treated as present/absent → no create, flagged not-ok),
 * and the approve() partial-failure path (ledger create succeeds, status update fails, re-approval
 * does not duplicate). Everything is isolated in-memory — no network / Dataverse.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const payrollSettings = require('../src/services/payroll-settings.service');
const leaveEngine = require('../src/services/leave-engine.service');
const compOff = require('../src/services/comp-off.service');

const COMP = d365.constructor.entities.compOff;
const LEDGER = d365.constructor.entities.leaveLedger;
const tick = () => new Promise((r) => setImmediate(r));

let orig;
beforeEach(() => { orig = { getList: d365.getList, create: d365.create, update: d365.update, getById: d365.getById, resolved: payrollSettings.getResolved }; payrollSettings.getResolved = async () => ({ compOff: { expiryDays: 45, autoEarn: true, employeeRaise: true } }); });
afterEach(() => { d365.getList = orig.getList; d365.create = orig.create; d365.update = orig.update; d365.getById = orig.getById; payrollSettings.getResolved = orig.resolved; });

// In-memory COMP + LEDGER. `opts.readDelay` yields to the event loop on every ledger read so
// that, absent the mutex, two concurrent reconciliations WOULD both observe "absent".
// `opts.createThenThrow` models a create that persists the row but loses its response.
function wire(credits, ledger, opts = {}) {
  const comp = new Map(credits.map((c) => [c.id, c]));
  const compRow = (c) => ({ hr_compoffid: c.id, hr_employeeid: c.emp, hr_employeename: c.name || 'V', hr_year: String(c.year), hr_type: c.type || 'manual', hr_workeddate: c.worked, hr_holidayname: '', hr_days: String(c.days), hr_status: c.status, hr_ledgerlinked: c.linked ? 'true' : 'false' });
  const m = (s, re) => (String(s).match(re) || [])[1];
  let createCalls = 0;
  d365.getList = async (entity, { filter }) => {
    if (entity === LEDGER) {
      if (opts.readDelay) await tick();
      const emp = m(filter, /hr_employeeid eq '([^']*)'/); const ds = m(filter, /hr_effectivedate eq '([^']*)'/);
      return { data: ledger.filter((l) => l.kind === 'comp_off_earned' && l.emp === emp && l.date === ds).map(() => ({ hr_leaveledgerid: 'x' })) };
    }
    const emp = m(filter, /hr_employeeid eq '([^']*)'/); const yr = m(filter, /hr_year eq '([^']*)'/);
    return { data: [...comp.values()].filter((c) => c.emp === emp && String(c.year) === yr && (c.status === 'approved' || c.status === 'used')).map(compRow) };
  };
  d365.create = async (_e, body) => {
    createCalls += 1;
    ledger.push({ kind: body.hr_kind, emp: body.hr_employeeid, date: String(body.hr_effectivedate).slice(0, 10), days: Number(body.hr_days), year: body.hr_year });
    if (opts.createThenThrow && createCalls === 1) throw new Error('response lost after write');   // row persisted, call rejected
    return { hr_leaveledgerid: 'new' + ledger.length };
  };
  d365.update = async (_e, id, patch) => { if (opts.updateThrows) throw new Error('status update failed'); const c = comp.get(id); if (c && patch.hr_ledgerlinked !== undefined) c.linked = patch.hr_ledgerlinked === 'true'; if (c && patch.hr_status) c.status = patch.hr_status; return {}; };
  d365.getById = async (_e, id) => { const c = comp.get(id); return c ? compRow(c) : null; };
  return { comp, ledger };
}
const earned = (ledger, emp) => ledger.filter((l) => l.kind === 'comp_off_earned' && l.emp === emp);

// ── 1. Two concurrent reconciliations for the same employee → exactly one earned entry ──
test('1. concurrent reconcileEarned for the same employee never double-credits', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger, { readDelay: true });
  const [a, b] = await Promise.all([compOff.reconcileEarned('eA', 2026), compOff.reconcileEarned('eA', 2026)]);
  assert.strictEqual(earned(ledger, 'eA').length, 1, 'exactly one earned entry despite concurrency');
  const total = a.created.length + b.created.length;
  assert.strictEqual(total, 1, 'only one of the two concurrent calls created the entry');
});

// ── 2. Concurrent reconciliations for DIFFERENT employees both proceed ──
test('2. concurrent reconciliations for different employees do not block each other', async () => {
  const ledger = [];
  wire([
    { id: 'a1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false },
    { id: 'b1', emp: 'eB', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false },
  ], ledger, { readDelay: true });
  await Promise.all([compOff.reconcileEarned('eA', 2026), compOff.reconcileEarned('eB', 2026)]);
  assert.strictEqual(earned(ledger, 'eA').length, 1);
  assert.strictEqual(earned(ledger, 'eB').length, 1, 'both employees healed independently');
});

// ── 3. Create persists but its response is lost → retry does not duplicate ──
test('3. a create whose response is lost does not cause a duplicate on retry', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger, { createThenThrow: true });
  const first = await compOff.reconcileEarned('eA', 2026);   // create writes the row, then throws
  assert.strictEqual(first.ok, false, 'first run reports the failure (not a silent success)');
  assert.strictEqual(earned(ledger, 'eA').length, 1, 'row was persisted once');
  const second = await compOff.reconcileEarned('eA', 2026);  // retry sees it present → no new create
  assert.deepStrictEqual(second.created, []);
  assert.strictEqual(earned(ledger, 'eA').length, 1, 'retry did not duplicate');
});

// ── 4. Ledger READ failure is neither "present" nor "absent" ──
test('4. a ledger read failure never creates and never claims the entry exists', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger);
  const goodList = d365.getList;
  d365.getList = async (entity, params) => { if (entity === LEDGER) throw new Error('transient read error'); return goodList(entity, params); };
  const r = await compOff.reconcileEarned('eA', 2026);
  assert.strictEqual(r.ok, false, 'read failure surfaces as not-ok (not treated as confirmed present/absent)');
  assert.deepStrictEqual(r.created, [], 'nothing created on an unknown read');
  assert.strictEqual(earned(ledger, 'eA').length, 0, 'no entry fabricated');
  // Tri-state is explicit:
  assert.strictEqual(await compOff.earnedEntryState('eA', '2026-10-20'), 'unknown');
});

// ── 5. approve(): ledger create succeeds but the status update fails ──
test('5. approve with a failing status update still persists exactly one earned entry', async () => {
  const ledger = [];
  const origLedger = leaveEngine.addLedgerEntry;
  leaveEngine.addLedgerEntry = async (e) => d365.create(LEDGER, { hr_kind: e.kind, hr_employeeid: e.employeeId, hr_effectivedate: e.effectiveDate, hr_days: e.days, hr_year: e.year });
  try {
    wire([{ id: 'x1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'pending', linked: false }], ledger, { updateThrows: true });
    await assert.rejects(() => compOff.approve('x1', { name: 'HR' }), /status update failed/);
    assert.strictEqual(earned(ledger, 'eA').length, 1, 'earned entry was written before the status update failed');
  } finally { leaveEngine.addLedgerEntry = origLedger; }
});

// ── 6. Re-approval after that partial failure does NOT duplicate ──
test('6. re-approval after a partial failure recognizes the existing entry (no duplicate)', async () => {
  const ledger = [{ kind: 'comp_off_earned', emp: 'eA', date: '2026-10-20', days: 1, year: '2026' }];   // entry from the failed attempt
  const origLedger = leaveEngine.addLedgerEntry;
  leaveEngine.addLedgerEntry = async (e) => d365.create(LEDGER, { hr_kind: e.kind, hr_employeeid: e.employeeId, hr_effectivedate: e.effectiveDate, hr_days: e.days, hr_year: e.year });
  try {
    wire([{ id: 'x1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'pending', linked: false }], ledger);   // credit still pending (update had failed)
    await compOff.approve('x1', { name: 'HR' });
    assert.strictEqual(earned(ledger, 'eA').length, 1, 're-approval reused the existing earned entry');
  } finally { leaveEngine.addLedgerEntry = origLedger; }
});

// ── 7. Normal first-time approval creates exactly one earned entry ──
test('7. a normal first approval creates exactly one earned entry', async () => {
  const ledger = [];
  const origLedger = leaveEngine.addLedgerEntry;
  leaveEngine.addLedgerEntry = async (e) => d365.create(LEDGER, { hr_kind: e.kind, hr_employeeid: e.employeeId, hr_effectivedate: e.effectiveDate, hr_days: e.days, hr_year: e.year });
  try {
    const { comp } = wire([{ id: 'x1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'pending', linked: false }], ledger);
    await compOff.approve('x1', { name: 'HR' });
    assert.strictEqual(earned(ledger, 'eA').length, 1, 'exactly one earned entry');
    assert.strictEqual(comp.get('x1').status, 'approved');
    assert.strictEqual(comp.get('x1').linked, true);
  } finally { leaveEngine.addLedgerEntry = origLedger; }
});

// ── 8. Repeated sequential reconciliation remains idempotent ──
test('8. repeated sequential reconciliation never adds a second entry', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger);
  await compOff.reconcileEarned('eA', 2026);
  await compOff.reconcileEarned('eA', 2026);
  await compOff.reconcileEarned('eA', 2026);
  assert.strictEqual(earned(ledger, 'eA').length, 1, 'still exactly one after three runs');
});
