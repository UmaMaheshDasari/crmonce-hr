/**
 * Half-Day remaining-hours salary deduction (ANY half-day worked < full-day / 7h).
 *
 * Rule: standard day = 9h. A Half-Day (worked < fullDayMinHours = 7h) with NO applicable approved
 * permission (Early-Logout / Hour-Adjustment) incurs a FIRM deduction of (9 − worked) hours that
 * the monthly OT pool can NEVER absorb (§Scenario 2). This covers BOTH bands:
 *   • below the half-day threshold (<5h) — the employee must apply for Half-Day leave;
 *   • the 5–7h band — the employee must apply for a Late Login / Early Logout request.
 * Only an approved Early-Logout/Hour-Adjustment keeps the remaining hours poolable-against-OT
 * (§Scenario 1); a Late Login is information-only and never waives the firm deduction. Approved
 * leave fully excuses the day. The firm hours are NOT double-counted (pulled out of the pool).
 *
 * Does NOT change Late/Early/OT/leave/full-day (≥7h) logic — only how an unpermitted half-day's
 * remainder is treated in the monthly hour balance. No network (I/O stubbed, real computeSession).
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test } = require('node:test');
const assert = require('node:assert');
const { computeMonthlySummary, buildMonthlyBalance } = require('../src/services/monthly-balance.service');

// ── Pure math on the aggregator (firm bucket is additive and never OT-reducible) ──
test('computeMonthlySummary: firm half-day shortage is deducted even with NO other days', () => {
  const s = computeMonthlySummary({ workingDays: 1, halfDayFirmDays: 1, halfDayFirmShortageHours: 5 });
  assert.equal(s.finalRequiredHours, 0, 'the firm day is pulled out of the poolable requirement');
  assert.equal(s.totalWorkedHours, 0);
  assert.equal(s.poolShortageHours, 0);
  assert.equal(s.shortageHours, 5, 'firm remainder (9−4) deducted');
});

test('computeMonthlySummary: OT/surplus on other days CANNOT absorb a firm half-day shortage', () => {
  const s = computeMonthlySummary({ workingDays: 2, presentWorkedHours: 10, halfDayFirmDays: 1, halfDayFirmShortageHours: 5 });
  assert.equal(s.finalRequiredHours, 9, '18 − 9 (firm day removed)');
  assert.equal(s.totalWorkedHours, 10, 'firm half-day worked hours are NOT in the pool');
  assert.equal(s.monthlyDifference, 1, '+1 OT surplus');
  assert.equal(s.poolShortageHours, 0);
  assert.equal(s.shortageHours, 5, 'firm shortage stands despite the OT surplus');
});

test('computeMonthlySummary: firm shortage ADDS on top of a genuine pool shortage', () => {
  const s = computeMonthlySummary({ workingDays: 2, presentWorkedHours: 5, halfDayFirmDays: 1, halfDayFirmShortageHours: 6 });
  assert.equal(s.poolShortageHours, 4, 'pool short 4 (worked 5 vs required 9)');
  assert.equal(s.shortageHours, 10, '4 pool + 6 firm');
});

test('computeMonthlySummary: no firm input → behaviour unchanged (present day, no shortage)', () => {
  const s = computeMonthlySummary({ workingDays: 1, presentWorkedHours: 9 });
  assert.equal(s.shortageHours, 0);
  assert.equal(s.halfDayFirmShortageHours, 0);
});

// ── Builder integration (I/O stubbed; real computeSession classifies the day) ──
const d365 = require('../src/services/d365.service');
const attnCfg = require('../src/services/attendance.config');
const shiftHistory = require('../src/services/shift-history.service');
const payrollSettings = require('../src/services/payroll-settings.service');
const time = require('../src/services/time.util');

const rec = (id, date, punches) => ({ hr_hrattendanceid: id, hr_date: date, hr_allpunches: JSON.stringify(punches), hr_punchcount: punches.length });

// Build Aug 2026 with exactly the given recs as the working-day window (trailing `today`
// is kept pending via hhmm='00:00', so there are NO phantom absent days).
async function build({ recs, firstDate, today, leaves = [], adjustments = [] }) {
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  attnCfg.weekOffDays = []; attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => today; time.istHHMM = () => '00:00';   // trailing today stays pending (before shift+grace)
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  // The real builder queries attendance-requests with `hr_status eq 'approved'`; simulate that
  // server-side filter so a PENDING/REJECTED row is never returned (pending ≠ approved).
  d365.getListOptional = async (entity) => (entity === d365.constructor.entities.leave
    ? { data: leaves }
    : { data: (adjustments || []).filter((a) => a.hr_status === 'approved') });
  d365.getList = async (entity, opts) => ((opts && opts.top === 1) ? { data: [{ hr_date: firstDate }] } : { data: recs });
  try { return await buildMonthlyBalance({ employeeId: 'emp-x', year: 2026, month: 8 }); }
  finally { d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh; attnCfg.setDynamicHolidays([]); }
}

test('4h half-day, NO permission → FIRM 5h; OT on another day does NOT absorb it; no double-count', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-27', ['09:00', '13:00']), rec('d2', '2026-08-28', ['09:00', '19:00'])],  // 4h half, 10h present(OT+1)
    firstDate: '2026-08-27', today: '2026-08-29',
  });
  assert.equal(r.halfDayFirmDays, 1);
  assert.equal(r.halfDayFirmShortageHours, 5, '9 − 4');
  assert.equal(r.presentDays, 1);
  assert.equal(r.presentWorkedHours, 10);
  assert.equal(r.totalWorkedHours, 10, 'firm half-day 4h NOT added to the pool (no double count)');
  assert.equal(r.poolShortageHours, 0, 'the +1 OT is NOT consumed by the firm day');
  assert.equal(r.shortageHours, 5, 'firm 5h deducted regardless of OT');
});

test('3h half-day, NO permission → FIRM 6h', async () => {
  const r = await build({ recs: [rec('d1', '2026-08-28', ['09:00', '12:00'])], firstDate: '2026-08-28', today: '2026-08-29' });
  assert.equal(r.halfDayFirmDays, 1);
  assert.equal(r.halfDayFirmShortageHours, 6);
  assert.equal(r.shortageHours, 6);
  assert.equal(r.totalWorkedHours, 0, 'firm hours excluded from the pool');
});

test('exactly 5h worked (5–7h band, no permission) → FIRM 4h, NOT poolable', async () => {
  const r = await build({ recs: [rec('d1', '2026-08-28', ['09:00', '14:00'])], firstDate: '2026-08-28', today: '2026-08-29' });
  assert.equal(r.halfDayFirmDays, 1, 'a half-day with no approved Early-Logout/Hour-Adjustment is firm');
  assert.equal(r.halfDayFirmShortageHours, 4, '9 − 5');
  assert.equal(r.halfDays, 1);
  assert.equal(r.halfWorkedHours, 5, 'display worked hours still show the 5h');
  assert.equal(r.poolShortageHours, 0, 'firm — pulled out of the pool, never nets against OT');
  assert.equal(r.shortageHours, 4);
});

// ── Rule 2 (5–7h band): firm unless an approved Early-Logout/Hour-Adjustment covers it ──
test('6h22m (5–7h band), NO permission → FIRM 2.63h; OT elsewhere cannot absorb it', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-27', ['09:00', '15:22']), rec('d2', '2026-08-28', ['09:00', '19:00'])],  // 6h22m half, 10h present (+1 OT)
    firstDate: '2026-08-27', today: '2026-08-29',
  });
  assert.equal(r.halfDayFirmDays, 1);
  assert.equal(r.halfDayFirmShortageHours, 2.63, '9 − 6h22m');
  assert.equal(r.presentWorkedHours, 10);
  assert.equal(r.totalWorkedHours, 10, 'the 6h22m firm day is NOT added to the pool (no double count)');
  assert.equal(r.poolShortageHours, 0, 'the +1 OT is NOT consumed by the firm day');
  assert.equal(r.shortageHours, 2.63, 'firm 2h38m deducted regardless of OT');
});

test('6h (5–7h band) WITH approved Early-Logout → poolable (not firm); gap nets vs OT (none here → shortage)', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-28', ['09:00', '15:00'])], firstDate: '2026-08-28', today: '2026-08-29',  // 6h
    adjustments: [{ hr_attendancedate: '2026-08-28', hr_punchtype: 'early_logout', hr_status: 'approved', hr_adjustmenthours: '3' }],
  });
  assert.equal(r.halfDayFirmDays, 0, 'approved Early-Logout → poolable, not firm');
  assert.equal(r.approvedEarlyLogoutHours, 3);
  assert.equal(r.finalRequiredHours, 9, 'Early-Logout does NOT reduce required');
  assert.equal(r.shortageHours, 3, 'gap (9 − 6) netted vs OT — none this month → shortage');
});

test('6h (5–7h band) with PENDING Early-Logout → still FIRM (pending ≠ approved)', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-28', ['09:00', '15:00'])], firstDate: '2026-08-28', today: '2026-08-29',
    adjustments: [{ hr_attendancedate: '2026-08-28', hr_punchtype: 'early_logout', hr_status: 'pending', hr_adjustmenthours: '3' }],
  });
  assert.equal(r.halfDayFirmDays, 1, 'a pending request is never treated as approved');
  assert.equal(r.halfDayFirmShortageHours, 3, '9 − 6');
  assert.equal(r.shortageHours, 3);
});

test('4h half-day WITH an approved Early-Logout (5h) → §Scenario 1 poolable; gap nets vs OT (none → shortage)', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-28', ['09:00', '13:00'])], firstDate: '2026-08-28', today: '2026-08-29',
    adjustments: [{ hr_attendancedate: '2026-08-28', hr_punchtype: 'early_logout', hr_status: 'approved', hr_adjustmenthours: '5' }],
  });
  assert.equal(r.halfDayFirmDays, 0, 'permission present → poolable, not firm');
  assert.equal(r.approvedEarlyLogoutHours, 5);
  assert.equal(r.halfWorkedHours, 4);
  assert.equal(r.finalRequiredHours, 9, 'Early-Logout does NOT reduce required');
  assert.equal(r.shortageHours, 5, 'gap (9 − 4) netted vs OT — none this month → shortage');
});

test('4h half-day WITH an approved Hour-Adjustment (2h) → poolable remainder (not firm)', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-28', ['09:00', '13:00'])], firstDate: '2026-08-28', today: '2026-08-29',
    adjustments: [{ hr_attendancedate: '2026-08-28', hr_punchtype: 'hour_adjustment', hr_status: 'approved', hr_adjustmenthours: '2' }],
  });
  assert.equal(r.halfDayFirmDays, 0);
  assert.equal(r.finalRequiredHours, 7, '9 − 2 adjustment');
  assert.equal(r.poolShortageHours, 3, 'worked 4 vs required 7 → poolable 3 (nets against OT)');
});

test('4h half-day WITH approved half-day LEAVE → fully excused (no firm, no shortage)', async () => {
  const r = await build({
    recs: [rec('d1', '2026-08-28', ['09:00', '13:00'])], firstDate: '2026-08-28', today: '2026-08-29',
    leaves: [{ hr_fromdate: '2026-08-28', hr_todate: '2026-08-28', hr_status: 123140001 }],
  });
  assert.equal(r.halfDayFirmDays, 0);
  assert.equal(r.approvedLeaveDays, 1);
  assert.equal(r.shortageHours, 0, 'approved leave excuses the day entirely');
});

test('full-day present (9h) is UNAFFECTED — no firm, no shortage', async () => {
  const r = await build({ recs: [rec('d1', '2026-08-28', ['09:00', '18:00'])], firstDate: '2026-08-28', today: '2026-08-29' });
  assert.equal(r.halfDayFirmDays, 0);
  assert.equal(r.presentDays, 1);
  assert.equal(r.presentWorkedHours, 9);
  assert.equal(r.shortageHours, 0);
});
