/**
 * Comp-Off EARNED reconciliation — an Approved (or Used) credit must always be reflected
 * in the ledger-driven balance. Approval bridges a `comp_off_earned` entry in a separate,
 * non-atomic step; if that entry is missing (partial/failed approval, legacy record, or a
 * credit approved before the ledger table existed) the credit shows Approved and surfaces
 * its expiry via nextExpiry, yet contributes 0 to the balance. reconcileEarned heals that,
 * idempotently and keyed on (employee, worked date) so it never double-credits.
 *
 * No network: d365 (COMP + LEDGER) and the ledger are simulated in-memory. bridgeEarned is
 * exercised for real; only d365 create/read/update are stubbed.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'test-client';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'test-secret';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'test-tenant';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const compOff = require('../src/services/comp-off.service');

const COMP = d365.constructor.entities.compOff;
const LEDGER = d365.constructor.entities.leaveLedger;

let orig;
beforeEach(() => { orig = { getList: d365.getList, update: d365.update, create: d365.create }; });
afterEach(() => { d365.getList = orig.getList; d365.update = orig.update; d365.create = orig.create; });

// In-memory COMP + LEDGER wired into d365. Mirrors the two queries reconcileEarned makes:
// COMP (approved|used for employee+year) and LEDGER (comp_off_earned for employee+date).
function wire(credits, ledger) {
  const comp = new Map(credits.map((c) => [c.id, c]));
  const compRow = (c) => ({
    hr_compoffid: c.id, hr_employeeid: c.emp, hr_employeename: c.name || 'V', hr_year: String(c.year),
    hr_type: c.type || 'auto', hr_workeddate: c.worked, hr_holidayname: '', hr_days: String(c.days),
    hr_status: c.status, hr_ledgerlinked: c.linked ? 'true' : 'false',
  });
  const m = (s, re) => (String(s).match(re) || [])[1];
  d365.getList = async (entity, { filter }) => {
    if (entity === LEDGER) {
      const emp = m(filter, /hr_employeeid eq '([^']*)'/);
      const ds = m(filter, /hr_effectivedate eq '([^']*)'/);
      return { data: ledger.filter((l) => l.kind === 'comp_off_earned' && l.emp === emp && l.date === ds).map(() => ({ hr_leaveledgerid: 'x' })) };
    }
    const emp = m(filter, /hr_employeeid eq '([^']*)'/);
    const yr = m(filter, /hr_year eq '([^']*)'/);
    return {
      data: [...comp.values()]
        .filter((c) => c.emp === emp && String(c.year) === yr && (c.status === 'approved' || c.status === 'used'))
        .map(compRow),
    };
  };
  d365.update = async (_e, id, patch) => { const c = comp.get(id); if (c && patch.hr_ledgerlinked !== undefined) c.linked = patch.hr_ledgerlinked === 'true'; return {}; };
  d365.create = async (_e, body) => { ledger.push({ kind: body.hr_kind, emp: body.hr_employeeid, date: String(body.hr_effectivedate).slice(0, 10), days: Number(body.hr_days), year: body.hr_year }); return { hr_leaveledgerid: 'new' + ledger.length }; };
  return { comp, ledger };
}
const sumEarned = (ledger, emp, yr) => ledger.filter((l) => l.kind === 'comp_off_earned' && l.emp === emp && String(l.year) === String(yr)).reduce((s, l) => s + l.days, 0);

// ── 1. Approved credit WITH earned entry → reflected; reconcile is a no-op (no duplicate) ──
test('1. an approved credit that already has its earned entry is left untouched', async () => {
  const ledger = [{ kind: 'comp_off_earned', emp: 'eA', date: '2026-10-20', days: 1, year: '2026' }];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: true }], ledger);
  const { ok, created } = await compOff.reconcileEarned('eA', 2026);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(created, [], 'nothing created');
  assert.strictEqual(ledger.filter((l) => l.kind === 'comp_off_earned').length, 1, 'no duplicate earned entry');
  assert.strictEqual(sumEarned(ledger, 'eA', 2026), 1, 'earned reflects the 1-day credit');
});

// ── 2. Approved credit WITHOUT earned entry → exactly one created + linked (no fabrication) ──
test('2. an approved credit missing its earned entry is healed with exactly one entry', async () => {
  const ledger = [];
  const { comp } = wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger);
  const { created } = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(created, ['c1']);
  assert.strictEqual(sumEarned(ledger, 'eA', 2026), 1, 'earned now reflects the credit');
  assert.strictEqual(comp.get('c1').linked, true, 'credit marked ledger-linked');
});

// ── 3. Repeated recovery → no duplicate earned entry ──
test('3. running reconcile twice never creates a duplicate', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger);
  const first = await compOff.reconcileEarned('eA', 2026);
  const second = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(first.created, ['c1']);
  assert.deepStrictEqual(second.created, [], 'second run creates nothing');
  assert.strictEqual(ledger.filter((l) => l.kind === 'comp_off_earned').length, 1, 'exactly one earned entry');
});

// ── 4. Pending / rejected / cancelled / expired credits are never credited ──
test('4. non-live credits (pending/rejected/cancelled/expired) are not credited', async () => {
  const ledger = [];
  wire([
    { id: 'p', emp: 'eA', year: 2026, worked: '2026-10-01', days: 1, status: 'pending', linked: false },
    { id: 'r', emp: 'eA', year: 2026, worked: '2026-10-02', days: 1, status: 'rejected', linked: false },
    { id: 'x', emp: 'eA', year: 2026, worked: '2026-10-03', days: 1, status: 'cancelled', linked: false },
    { id: 'e', emp: 'eA', year: 2026, worked: '2026-10-04', days: 1, status: 'expired', linked: false },
  ], ledger);
  const { created } = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(created, [], 'none credited');
  assert.strictEqual(sumEarned(ledger, 'eA', 2026), 0, 'no earned balance fabricated');
});

// ── 5. Used credit missing earned → earned created; earned and used both correct ──
test('5. a used credit missing its earned entry is healed (earned + used both present)', async () => {
  const ledger = [{ kind: 'comp_off_used', emp: 'eA', date: '2026-10-20', days: 1, year: '2026' }];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'used', linked: false }], ledger);
  const { created } = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(created, ['c1']);
  assert.strictEqual(sumEarned(ledger, 'eA', 2026), 1, 'earned healed');
  const used = ledger.filter((l) => l.kind === 'comp_off_used').reduce((s, l) => s + l.days, 0);
  assert.strictEqual(used, 1, 'used unchanged');
  assert.strictEqual(sumEarned(ledger, 'eA', 2026) - used, 0, 'balance = earned − used = 0');
});

// ── 6. Employee + year filtering → no cross-employee / cross-year leakage ──
test('6. reconcile touches only the requested employee and year', async () => {
  const ledger = [];
  const { comp } = wire([
    { id: 'A26', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false },
    { id: 'B26', emp: 'eB', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false },
    { id: 'A25', emp: 'eA', year: 2025, worked: '2025-10-20', days: 1, status: 'approved', linked: false },
  ], ledger);
  const { created } = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(created, ['A26'], 'only eA/2026 healed');
  assert.strictEqual(sumEarned(ledger, 'eA', 2026), 1);
  assert.strictEqual(sumEarned(ledger, 'eB', 2026), 0, 'no cross-employee leak');
  assert.strictEqual(sumEarned(ledger, 'eA', 2025), 0, 'no cross-year leak');
  assert.strictEqual(comp.get('B26').linked, false);
  assert.strictEqual(comp.get('A25').linked, false);
});

// ── 7. Consistency: repeated reads (both pages) see the same healed balance ──
test('7. the two balance surfaces read a consistent earned total after healing', async () => {
  const ledger = [];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: false }], ledger);
  await compOff.reconcileEarned('eA', 2026);          // Comp-Off page load
  const afterPage1 = sumEarned(ledger, 'eA', 2026);
  await compOff.reconcileEarned('eA', 2026);          // Leave Management load
  const afterPage2 = sumEarned(ledger, 'eA', 2026);
  assert.strictEqual(afterPage1, 1);
  assert.strictEqual(afterPage2, 1, 'both surfaces see the same earned total — no drift, no double');
});

// ── 8. A read failure never fabricates a duplicate (hasEarnedEntry fails safe) ──
test('8. a ledger read failure never creates a duplicate earned entry', async () => {
  const ledger = [{ kind: 'comp_off_earned', emp: 'eA', date: '2026-10-20', days: 1, year: '2026' }];
  wire([{ id: 'c1', emp: 'eA', year: 2026, worked: '2026-10-20', days: 1, status: 'approved', linked: true }], ledger);
  const goodList = d365.getList;
  d365.getList = async (entity, params) => { if (entity === LEDGER) throw new Error('transient ledger read error'); return goodList(entity, params); };
  const { created } = await compOff.reconcileEarned('eA', 2026);
  assert.deepStrictEqual(created, [], 'on read failure, assume present → create nothing');
  assert.strictEqual(ledger.filter((l) => l.kind === 'comp_off_earned').length, 1, 'no duplicate');
});
