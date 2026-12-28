/**
 * Leave-apply eligibility guard — a NEW JOINER cannot apply for leave.
 *   • May apply ONLY for a year AFTER the joining year.
 *   • Current-year joiner (joined in the leave's year or later) → blocked (403).
 *   • Missing / unparseable joining date → blocked (403).
 *   • A Dataverse READ FAILURE fails open (never blocks on a transient blip).
 * d365 is stubbed — no network.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const d365 = require('../src/services/d365.service');
const guard = require('../src/services/leave-eligibility.guard');

// ── pure predicate ──
test('joiningYearOf parses YYYY; missing/garbage → null', () => {
  assert.strictEqual(guard.joiningYearOf('2026-03-01'), 2026);
  assert.strictEqual(guard.joiningYearOf('2024-11-20T00:00:00Z'), 2024);
  assert.strictEqual(guard.joiningYearOf(''), null);
  assert.strictEqual(guard.joiningYearOf(null), null);
  assert.strictEqual(guard.joiningYearOf('N/A'), null);
});

test('evaluateLeaveApplyEligibility: only a year AFTER joining is allowed', () => {
  assert.strictEqual(guard.evaluateLeaveApplyEligibility({ joiningDate: '2020-01-01', forYear: 2026 }).ok, true, 'existing employee → ok');
  assert.strictEqual(guard.evaluateLeaveApplyEligibility({ joiningDate: '2026-07-15', forYear: 2026 }).ok, false, 'current-year joiner → blocked');
  assert.strictEqual(guard.evaluateLeaveApplyEligibility({ joiningDate: '2026-07-15', forYear: 2027 }).ok, true, 'next year → allowed');
  assert.strictEqual(guard.evaluateLeaveApplyEligibility({ joiningDate: '', forYear: 2026 }).ok, false, 'no joining date → blocked');
  const r = guard.evaluateLeaveApplyEligibility({ joiningDate: '', forYear: 2026 });
  assert.match(r.reason, /joining date is not set/i);
  const r2 = guard.evaluateLeaveApplyEligibility({ joiningDate: '2026-02-02', forYear: 2026 });
  assert.match(r2.reason, /joined in 2026/i);
});

// ── async guard (d365 stubbed) ──
let orig;
beforeEach(() => { orig = d365.getByIdOptional; });
afterEach(() => { d365.getByIdOptional = orig; });

test('assertCanApplyLeave: existing employee (joined 2020) applying for 2026 → allowed', async () => {
  d365.getByIdOptional = async () => ({ hr_joiningdate: '2020-05-01' });
  await assert.doesNotReject(() => guard.assertCanApplyLeave('E1', { forYear: 2026 }));
});

test('assertCanApplyLeave: current-year joiner → 403', async () => {
  d365.getByIdOptional = async () => ({ hr_joiningdate: '2026-07-15' });
  await assert.rejects(() => guard.assertCanApplyLeave('E1', { forYear: 2026 }), (e) => e.status === 403 && /joined in 2026/i.test(e.message));
});

test('assertCanApplyLeave: missing joining date → 403', async () => {
  d365.getByIdOptional = async () => ({ hr_joiningdate: '' });
  await assert.rejects(() => guard.assertCanApplyLeave('E1', { forYear: 2026 }), (e) => e.status === 403 && /joining date is not set/i.test(e.message));
});

test('assertCanApplyLeave: a Dataverse read FAILURE fails open (no throw)', async () => {
  d365.getByIdOptional = async () => { throw new Error('transient'); };
  await assert.doesNotReject(() => guard.assertCanApplyLeave('E1', { forYear: 2026 }));
});
