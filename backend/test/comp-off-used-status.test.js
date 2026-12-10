/**
 * Comp-Off "Used" status — a credit consumed by an APPROVED comp-off leave must
 * become `used`, NOT `expired`.
 *
 *   Available (approved) → consumed by approved comp-off leave → USED
 *   Pending credit                → never marked Used
 *   Used credit + expiry sweep    → stays USED (never overwritten with Expired)
 *   Genuinely unused + past expiry → still EXPIRED (unchanged)
 *   Used credit                   → cannot be cancelled or deleted (history + balance safe)
 *   Same credit                   → can never be consumed twice
 *   FIFO                          → soonest-to-expire credit is spent first
 *
 * No network: d365 + policy + ledger calls are stubbed. markUsed is ledger-neutral,
 * so the balance (earned−used) is driven entirely by the existing ledger entries and
 * is never touched here.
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
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (ds, n) => { const d = new Date(`${ds}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// Simulate Dataverse's server-side filter: markUsed/sweep only ever see approved + ledger-linked rows.
const approvedLinked = (rows) => rows.filter((r) => r.hr_status === 'approved' && r.hr_ledgerlinked === 'true');

let orig;
beforeEach(() => {
  orig = { update: d365.update, getById: d365.getById, getList: d365.getList, resolved: payrollSettings.getResolved, ledger: leaveEngine.addLedgerEntry, balance: leaveEngine.getBalance };
  payrollSettings.getResolved = async () => ({ compOff: { expiryDays: 45, autoEarn: true, employeeRaise: true } });
  leaveEngine.addLedgerEntry = async () => {};
});
afterEach(() => { d365.update = orig.update; d365.getById = orig.getById; d365.getList = orig.getList; payrollSettings.getResolved = orig.resolved; leaveEngine.addLedgerEntry = orig.ledger; leaveEngine.getBalance = orig.balance; });

/**
 * In-memory credit store + ledger, wired into the d365 + leaveEngine singletons, so the
 * reconcile/expire lifecycle can be driven end-to-end without a network. The ledger is the
 * source of truth for the balance (earned − used); credit status is a separate label. A
 * comp_off_earned reversal (expiry) decrements `earned`; comp_off_used increments `used`.
 */
function wireStore(credits, ledger) {
  const byId = new Map(credits.map((c) => [c.id, c]));
  const toRow = (c) => ({
    hr_compoffid: c.id, hr_days: String(c.days), hr_status: c.status, hr_expirydate: c.expiry,
    hr_year: String(c.year), hr_employeeid: c.employeeId, hr_employeename: 'V',
    hr_ledgerlinked: c.ledgerlinked === false ? 'false' : 'true', hr_workeddate: `${c.year}-05-28`,
  });
  d365.getList = async (_e, { filter }) => {
    const wantUsed = filter.includes("or hr_status eq 'used'");   // reconcile query → approved + used
    const rows = [...byId.values()]
      .filter((c) => (wantUsed ? (c.status === 'approved' || c.status === 'used') : c.status === 'approved'))
      .map(toRow);
    return { data: rows };
  };
  d365.getById = async (_e, id) => { const c = byId.get(id); return c ? toRow(c) : null; };
  d365.update = async (_e, id, patch) => {
    const c = byId.get(id);
    if (c && patch.hr_status) c.status = patch.hr_status;
    if (c && patch.hr_ledgerlinked !== undefined) c.ledgerlinked = patch.hr_ledgerlinked === 'true';
    return {};
  };
  leaveEngine.getBalance = async () => ({ compOff: { earned: ledger.earned, used: ledger.used, balance: Math.max(0, ledger.earned - ledger.used) } });
  leaveEngine.addLedgerEntry = async (e) => {
    if (e.kind === 'comp_off_earned') ledger.earned += Number(e.days);   // expiry reversal passes negative days
    if (e.kind === 'comp_off_used') ledger.used += Number(e.days);
  };
  return byId;
}
const balOf = (ledger) => Math.max(0, ledger.earned - ledger.used);

// ── 8. comp_off_used written but markUsed failed → sweep reconciles to Used, no reversal ──
test('8. a consumed-but-still-approved credit is reconciled to Used by the sweep, never reversed', async () => {
  const ledger = { earned: 1, used: 1 };   // leave approved (used written); markUsed failed → A still approved
  const byId = wireStore([{ id: 'A', days: 1, status: 'approved', expiry: addDays(today(), -1), year: 2026, employeeId: 'e1' }], ledger);
  const expired = await compOff.sweepExpired('e1');
  assert.strictEqual(expired, 0, 'nothing expired');
  assert.strictEqual(byId.get('A').status, 'used', 'reconciled to used');
  assert.strictEqual(ledger.earned, 1, 'comp_off_earned NOT reversed');
  assert.strictEqual(balOf(ledger), 0, 'balance correct (earned 1 − used 1)');
});

// ── 9. The multi-credit understatement bug: an available credit is preserved ──
test('9. expiry never understates the balance — a genuinely available credit survives', async () => {
  const ledger = { earned: 2, used: 1 };   // 2 earned, 1 used; markUsed failed → both still approved
  const byId = wireStore([
    { id: 'A', days: 1, status: 'approved', expiry: addDays(today(), -1), year: 2026, employeeId: 'e1' }, // older, past expiry
    { id: 'B', days: 1, status: 'approved', expiry: addDays(today(), 30), year: 2026, employeeId: 'e1' }, // newer, still valid
  ], ledger);
  const expired = await compOff.sweepExpired('e1');
  assert.strictEqual(expired, 0, 'nothing wrongly expired');
  assert.strictEqual(byId.get('A').status, 'used', 'the consumed (oldest) credit is marked used');
  assert.strictEqual(byId.get('B').status, 'approved', 'the available credit is untouched');
  assert.strictEqual(ledger.earned, 2, 'earned never reversed');
  assert.strictEqual(balOf(ledger), 1, 'balance stays 1 — employee keeps the available day');
});

// ── 10. Concurrent approvals that both flip the same credit → reconcile heals the rest ──
test('10. a second credit left approved by a concurrency race cannot stay eligible for expiry', async () => {
  const ledger = { earned: 2, used: 2 };   // two approvals (used=2) but the race flipped only A
  const byId = wireStore([
    { id: 'A', days: 1, status: 'used', expiry: addDays(today(), 5), year: 2026, employeeId: 'e1' },
    { id: 'B', days: 1, status: 'approved', expiry: addDays(today(), 10), year: 2026, employeeId: 'e1' },
  ], ledger);
  const { ok, flipped } = await compOff.reconcileUsed('e1', 2026);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(flipped, ['B'], 'the stray approved credit is reconciled to used');
  assert.strictEqual(byId.get('B').status, 'used', 'no approved credit remains to be wrongly expired');
  assert.strictEqual(ledger.earned, 2, 'reconcile never touches the ledger');
});

// ── 11. Repeated expiry/reconciliation runs are safe (no double reversal) ──
test('11. repeated sweep runs never double-reverse a credit', async () => {
  const ledger = { earned: 1, used: 0 };   // genuinely unused, past expiry
  const byId = wireStore([{ id: 'A', days: 1, status: 'approved', expiry: addDays(today(), -1), year: 2026, employeeId: 'e1' }], ledger);
  assert.strictEqual(await compOff.sweepExpired('e1'), 1, 'first run expires it');
  assert.strictEqual(byId.get('A').status, 'expired');
  assert.strictEqual(ledger.earned, 0, 'earned reversed exactly once');
  assert.strictEqual(await compOff.sweepExpired('e1'), 0, 'second run is a no-op');
  assert.strictEqual(ledger.earned, 0, 'no second reversal');
});

// ── 12. Existing normal unused-credit expiry still works through the reconcile path ──
test('12. a genuinely unused credit past expiry is still expired and reversed', async () => {
  const ledger = { earned: 1, used: 0 };
  const byId = wireStore([{ id: 'A', days: 1, status: 'approved', expiry: addDays(today(), -1), year: 2026, employeeId: 'e1' }], ledger);
  assert.strictEqual(await compOff.sweepExpired('e1'), 1, 'expired');
  assert.strictEqual(byId.get('A').status, 'expired');
  assert.strictEqual(ledger.earned, 0, 'earned reversed');
  assert.strictEqual(balOf(ledger), 0);
});

// ── 13. A Used credit is never expired and its earned entry is never reversed ──
test('13. a USED credit is never expired or reversed by the sweep or a direct expire', async () => {
  const ledger = { earned: 1, used: 1 };
  const byId = wireStore([{ id: 'A', days: 1, status: 'used', expiry: addDays(today(), -5), year: 2026, employeeId: 'e1' }], ledger);
  assert.strictEqual(await compOff.sweepExpired('e1'), 0, 'sweep ignores used credits entirely');
  assert.strictEqual(byId.get('A').status, 'used');
  const r = await compOff.expire('A');                 // direct expire is guarded too
  assert.strictEqual(r.status, 'used');
  assert.strictEqual(ledger.earned, 1, 'earned never reversed for a used credit');
});

// ── 1. Approved → Used on consumption ────────────────────────────────────────
test('1. an approved credit consumed by an approved comp-off leave becomes Used', async () => {
  const cred = { hr_compoffid: 'c1', hr_days: '1', hr_status: 'approved', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), 40) };
  d365.getList = async () => ({ data: approvedLinked([cred]) });
  const updates = [];
  d365.update = async (_e, id, patch) => { updates.push({ id, patch }); return {}; };
  const n = await compOff.markUsed('e1', 1);
  assert.strictEqual(n, 1, 'one credit marked');
  assert.deepStrictEqual(updates, [{ id: 'c1', patch: { hr_status: 'used' } }], 'status flipped to used, nothing else');
});

// ── 2. A pending credit is never consumed ────────────────────────────────────
test('2. a PENDING credit is never marked Used', async () => {
  const dataset = [{ hr_compoffid: 'p1', hr_days: '1', hr_status: 'pending', hr_ledgerlinked: 'false', hr_expirydate: '' }];
  d365.getList = async () => ({ data: approvedLinked(dataset) });
  const updates = [];
  d365.update = async (_e, id, patch) => { updates.push({ id, patch }); return {}; };
  const n = await compOff.markUsed('e1', 1);
  assert.strictEqual(n, 0, 'nothing consumed');
  assert.strictEqual(updates.length, 0, 'pending credit left untouched');
});

// ── 3. A used credit survives the expiry sweep ───────────────────────────────
test('3. a USED credit is never re-classified as Expired', async () => {
  // (a) the sweep queries approved-only → a used credit is never even returned
  d365.getList = async (e) => (e === COMP ? { data: approvedLinked([{ hr_compoffid: 'u1', hr_status: 'used', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), -5), hr_days: '1' }]) } : { data: [] });
  const updates = [];
  d365.update = async (_e, _id, patch) => { updates.push(patch); return {}; };
  assert.strictEqual(await compOff.sweepExpired('e1'), 0, 'used credit not swept');
  // (b) even a direct expire() call is a no-op on a used credit (guarded)
  d365.getById = async () => ({ hr_compoffid: 'u1', hr_status: 'used', hr_ledgerlinked: 'true', hr_employeeid: 'e1', hr_days: '1', hr_workeddate: '2026-05-28' });
  const r = await compOff.expire('u1');
  assert.strictEqual(r.status, 'used', 'stays used');
  assert.ok(!updates.some((u) => u.hr_status === 'expired'), 'never flipped to expired');
});

// ── 4. A genuinely unused expired credit is still Expired ─────────────────────
test('4. a genuinely UNUSED approved credit past expiry still becomes Expired', async () => {
  const exp = { hr_compoffid: 'x1', hr_status: 'approved', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), -1), hr_employeeid: 'e1', hr_employeename: 'V', hr_days: '1', hr_year: '2026', hr_workeddate: '2026-05-28' };
  d365.getList = async (e) => (e === COMP ? { data: [exp] } : { data: [] });
  d365.getById = async () => exp;
  leaveEngine.getBalance = async () => ({ compOff: { earned: 1, used: 0, balance: 1 } });   // genuinely unused
  const updates = [];
  d365.update = async (_e, _id, patch) => { updates.push(patch); return {}; };
  assert.strictEqual(await compOff.sweepExpired(), 1, 'still expired');
  assert.ok(updates.some((u) => u.hr_status === 'expired'), 'status set to expired');
});

// ── 5. A used credit cannot be cancelled or deleted ───────────────────────────
test('5. a USED credit cannot be cancelled or deleted (consumption + history protected)', async () => {
  const used = { hr_compoffid: 'u5', hr_status: 'used', hr_ledgerlinked: 'true', hr_days: '1', hr_employeeid: 'e1', hr_year: '2026', hr_workeddate: '2026-05-28' };
  d365.getById = async () => used;
  let updated;
  d365.update = async (_e, _id, patch) => { updated = patch; return {}; };
  await assert.rejects(() => compOff.cancel('u5', { name: 'HR' }), /already been used/, 'cancel blocked');
  await assert.rejects(() => compOff.remove('u5', { id: 'e1', role: 'employee' }), /already been used/, 'delete blocked');
  assert.strictEqual(updated, undefined, 'no status change → credit + balance preserved');
});

// ── 6. The same credit can never be consumed twice ───────────────────────────
test('6. a credit already Used can never be consumed again (no double-spend)', async () => {
  const dataset = [{ hr_compoffid: 'd1', hr_days: '1', hr_status: 'approved', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), 30) }];
  d365.getList = async () => ({ data: approvedLinked(dataset) });
  d365.update = async (_e, id, patch) => { const row = dataset.find((r) => r.hr_compoffid === id); if (row) Object.assign(row, patch); return {}; };
  assert.strictEqual(await compOff.markUsed('e1', 1), 1, 'first consumption marks it');
  assert.strictEqual(dataset[0].hr_status, 'used');
  assert.strictEqual(await compOff.markUsed('e1', 1), 0, 'second approval finds nothing left to consume');
});

// ── 7. FIFO — the soonest-to-expire credit is spent first ─────────────────────
test('7. consumption spends the soonest-to-expire credit first', async () => {
  const dataset = [
    { hr_compoffid: 'late', hr_days: '1', hr_status: 'approved', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), 60) },
    { hr_compoffid: 'soon', hr_days: '1', hr_status: 'approved', hr_ledgerlinked: 'true', hr_expirydate: addDays(today(), 5) },
  ];
  d365.getList = async () => ({ data: approvedLinked(dataset) });
  const updates = [];
  d365.update = async (_e, id) => { updates.push(id); return {}; };
  await compOff.markUsed('e1', 1);
  assert.deepStrictEqual(updates, ['soon'], 'soonest-expiring credit consumed first');
});
