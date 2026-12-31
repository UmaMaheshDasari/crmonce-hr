/**
 * Monthly hour balance — SIMPLE model (independent per month, NO carry-forward).
 *
 *   Base Required   = Working Days × 9
 *   Final Required  = Base − Approved Leave Hours − (Absent Days × 9)   [absent → separate LOP]
 *   Total Worked    = actual punch hours of Present + Half days (half NOT forced to 5h)
 *   Difference      = Total Worked − Final Required
 *   Shortage        = max(0, −Difference)  → hours × hourly rate (no LOP conversion)
 * No Effective-Hours, no Overtime, no carry-forward feed this calc.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test } = require('node:test');
const assert = require('node:assert');
const mb = require('../src/services/monthly-balance.service');
const { computeMonthlySummary, buildMonthlyBalance, estimateSalaryDeduction } = mb;
const round2 = (n) => Math.round(n * 100) / 100;

// ── §21 exact case ────────────────────────────────────────────────────
test('§21: 17 WD, 1 approved leave, present 140h → final 144, total 140, diff -4', () => {
  const r = computeMonthlySummary({ workingDays: 17, approvedLeaveHours: 9, absentDays: 0, presentWorkedHours: 140 });
  assert.equal(r.baseRequiredHours, 153);        // 17 × 9
  assert.equal(r.approvedLeaveHours, 9);
  assert.equal(r.finalRequiredHours, 144);       // 153 − 9
  assert.equal(r.totalWorkedHours, 140);
  assert.equal(r.monthlyDifference, -4);         // 140 − 144
  assert.equal(r.shortageHours, 4);
});

test('§21: positive difference — total 148.27h → +4.27, no shortage', () => {
  const r = computeMonthlySummary({ workingDays: 17, approvedLeaveHours: 9, presentWorkedHours: 148.27 });
  assert.equal(r.finalRequiredHours, 144);
  assert.equal(r.totalWorkedHours, 148.27);
  assert.equal(r.monthlyDifference, 4.27);
  assert.equal(r.shortageHours, 0);
});

// ── §7: the Half Day LABEL never reduces required by itself (no adjustment) ──
test('§26 TEST 1: 1 WD, worked 6h49m, NO adjustment → −2h11m (label is irrelevant)', () => {
  const r = computeMonthlySummary({ workingDays: 1, presentWorkedHours: round2(6 + 49 / 60) });
  assert.equal(r.baseRequiredHours, 9);
  assert.equal(r.approvedAdjustmentHours, 0);
  assert.equal(r.finalRequiredHours, 9);          // 9h, NOT 5h — the half-day label doesn't reduce it
  assert.equal(r.monthlyDifference, round2(6 + 49 / 60 - 9));   // ≈ −2h11m
  assert.equal(r.shortageHours, round2(9 - (6 + 49 / 60)));
});

// ── §2/§4: an APPROVED HOUR ADJUSTMENT reduces ONLY that day's required hours ──
test('§26 TEST 2: 9h req, 3h approved adjustment, worked 6h49m → +49m, no shortage', () => {
  const r = computeMonthlySummary({ workingDays: 1, approvedAdjustmentHours: 3, presentWorkedHours: round2(6 + 49 / 60) });
  assert.equal(r.approvedAdjustmentHours, 3);
  assert.equal(r.finalRequiredHours, 6);          // 9 − 3 adjustment → adjusted requirement 6h
  assert.equal(r.monthlyDifference, round2(6 + 49 / 60 - 6));   // +0.82h ≈ +49m
  assert.equal(r.shortageHours, 0);               // approved adjustment → NO deduction
});

test('§26 TEST 3 / §20 no double-count: 9h req, 3h adjustment, worked 7h → +1h (not 7−3−6)', () => {
  const r = computeMonthlySummary({ workingDays: 1, approvedAdjustmentHours: 3, presentWorkedHours: 7 });
  assert.equal(r.finalRequiredHours, 6);          // adjustment reduces REQUIRED only, never worked
  assert.equal(r.totalWorkedHours, 7);            // full actual punch hours retained
  assert.equal(r.monthlyDifference, 1);           // 7 − 6
});

test('adjustment stacks with leave & absent in Final Required (§19)', () => {
  // 17 WD, 1 leave (9h), 3h total approved adjustments, 1 absent (9h).
  const r = computeMonthlySummary({ workingDays: 17, approvedLeaveHours: 9, approvedAdjustmentHours: 3, absentDays: 1, presentWorkedHours: 133 });
  assert.equal(r.baseRequiredHours, 153);         // 17 × 9
  assert.equal(r.finalRequiredHours, 132);        // 153 − 9 leave − 3 adjustment − 9 absent
  assert.equal(r.monthlyDifference, 1);           // 133 − 132
  assert.equal(r.shortageHours, 0);
});

// ── Approved leave reduces required, never deducts ────────────────────
test('approved full-day leave removes 9h from required (worked to spec → 0)', () => {
  // 17 WD, 1 leave, 16 present days worked exactly 9h each = 144.
  const r = computeMonthlySummary({ workingDays: 17, approvedLeaveHours: 9, presentWorkedHours: 144 });
  assert.equal(r.finalRequiredHours, 144);
  assert.equal(r.monthlyDifference, 0);
  assert.equal(r.shortageHours, 0);
});

// ── Absent excluded from the hourly requirement (separate LOP) ─────────
test('absent days are removed from Final Required (handled as day-based LOP)', () => {
  const r = computeMonthlySummary({ workingDays: 17, approvedLeaveHours: 9, absentDays: 2, presentWorkedHours: 126 });
  assert.equal(r.baseRequiredHours, 153);
  assert.equal(r.finalRequiredHours, 126);       // 153 − 9 leave − 18 absent
  assert.equal(r.monthlyDifference, 0);          // 126 worked − 126 required → absent NOT an hourly shortage
  assert.equal(r.shortageHours, 0);
});

// ── Overtime never affects the difference (no overtime input at all) ──
test('overtime does not affect the monthly difference', () => {
  // A day worked 12h counts its full 12h as worked; required is a flat 9 — no OT term.
  const r = computeMonthlySummary({ workingDays: 1, presentWorkedHours: 12 });
  assert.equal(r.monthlyDifference, 3);          // 12 − 9, purely worked − required
  assert.ok(!('overtime' in r) && !('effectiveHours' in r) && !('carryForward' in r));
});

// ── Salary deduction = shortage × hourly rate ─────────────────────────
test('estimateSalaryDeduction: shortage 4.5h × ₹200/h = ₹900', async () => {
  const salaryStructure = require('../src/services/salary-structure.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const { rangeCounts } = require('../src/services/attendance-summary.util');
  const { perDaySalary } = require('../src/services/payroll-engine.calc');
  const orig = { gs: salaryStructure.getActiveStructure, ps: payrollSettings.getResolved };
  salaryStructure.getActiveStructure = async () => ({ gross: 26000 });
  payrollSettings.getResolved = async () => ({ lopBasis: 'salary_working_days', workingHoursPerDay: 8 });
  try {
    assert.deepEqual(await estimateSalaryDeduction({ employeeId: 'e', year: 2026, month: 8, shortageHours: 0 }), { shortageHours: 0, hourlyRate: 0, salaryDeduction: 0 });
    const wd = rangeCounts('2026-08-01', '2026-08-31').working;
    const hourly = Math.round((perDaySalary(26000, { lopBasis: 'salary_working_days', salaryWorkingDays: wd, calendarDays: 31 }) / 8) * 100) / 100;
    const r = await estimateSalaryDeduction({ employeeId: 'e', year: 2026, month: 8, shortageHours: 4.5 });
    assert.equal(r.hourlyRate, hourly);
    assert.equal(r.salaryDeduction, Math.round(4.5 * hourly));
  } finally { salaryStructure.getActiveStructure = orig.gs; payrollSettings.getResolved = orig.ps; }
});

// ── Builder integration (I/O stubbed) — Aug 2026, real punch hours ────
test('buildMonthlyBalance: Aug 2026 — working days, present/half punch hours, leave, absent', async () => {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const EMP = 'emp-1';
  const recs = [
    { hr_hrattendanceid: 'a1', hr_date: '2026-08-29', hr_allpunches: JSON.stringify(['09:00', '19:00']), hr_punchcount: 2 },   // 10h present
    { hr_hrattendanceid: 'a2', hr_date: '2026-08-30', hr_allpunches: JSON.stringify(['09:00', '15:00']), hr_punchcount: 2 },   // 6h half
  ];
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr };
  attnCfg.weekOffDays = [];
  attnCfg.setDynamicHolidays(['2026-08-28']);
  time.istDateStr = () => '2026-09-15';   // month complete
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  // Leaves now read via getListOptional (hr_halfday is an optional column); adjustments too.
  d365.getListOptional = async (entity) => {
    if (entity === d365.constructor.entities.leave) return { data: [{ hr_fromdate: '2026-08-27', hr_todate: '2026-08-27', hr_status: 123140001 }] };
    return { data: [] };   // no approved hour adjustments
  };
  d365.getList = async (entity, opts) => {
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-27' }] };
    return { data: recs };
  };
  try {
    const r = await buildMonthlyBalance({ employeeId: EMP, year: 2026, month: 8 });
    // Window Aug 27–31; 28 is a holiday (excluded). Working days: 27(leave)+29(present)+30(half)+31(absent) = 4.
    assert.equal(r.workingDays, 4);
    assert.equal(r.approvedLeaveDays, 1);
    assert.equal(r.approvedLeaveHours, 9);
    assert.equal(r.presentDays, 1);
    assert.equal(r.presentWorkedHours, 10);
    assert.equal(r.halfDays, 1);
    assert.equal(r.halfWorkedHours, 6);
    assert.equal(r.absentDays, 1);
    assert.equal(r.approvedAdjustmentHours, 0);
    assert.equal(r.baseRequiredHours, 36);      // 4 × 9
    // The 6h half-day (no approved permission) is now FIRM (Rule 2, 5–7h band): pulled out of the
    // poolable requirement, its (9 − 6) = 3h deducted firmly; OT on other days cannot absorb it.
    assert.equal(r.halfDayFirmDays, 1);
    assert.equal(r.halfDayFirmShortageHours, 3);   // 9 − 6
    assert.equal(r.finalRequiredHours, 9);      // 36 − 9 leave − 9 absent − 9 firm half-day
    assert.equal(r.totalWorkedHours, 10);       // only the 10h present day is poolable (firm 6h excluded)
    assert.equal(r.monthlyDifference, 1);       // 10 − 9 → +1 OT surplus, NOT consumed by the firm day
    assert.equal(r.shortageHours, 3);           // firm 3h stands despite the OT surplus
    assert.ok(!('effectiveHours' in r) && !('overtime' in r) && !('carryForward' in r));
  } finally {
    d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds;
    attnCfg.setDynamicHolidays([]);
  }
});

// ── §30: approved hour adjustment offsets a half-day so there is NO shortage ──
test('buildMonthlyBalance: 6h49m half day + approved 3h adjustment → +49m, no deduction', async () => {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const EMP = 'emp-3';
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  attnCfg.weekOffDays = []; attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => '2026-08-26';   // day after; Aug 25 is complete
  time.istHHMM = () => '08:00';           // before today's shift start+grace → Aug 26 stays pending
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  // Approved 3h hour-adjustment for Aug 25 (via the Attendance Request approval system).
  d365.getListOptional = async () => ({ data: [{ hr_attendancedate: '2026-08-25', hr_punchtype: 'hour_adjustment', hr_status: 'approved', hr_adjustmenthours: '3' }] });
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.leave) return { data: [] };
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-25' }] };   // first attendance = Aug 25 → window starts there
    // Aug 25: 09:00–13:00, 13:49–16:38 → 4h + 2h49m = 6h49m worked (a half day by label).
    return { data: [{ hr_hrattendanceid: 'c1', hr_date: '2026-08-25', hr_allpunches: JSON.stringify(['09:00', '13:00', '13:49', '16:38']), hr_punchcount: 4 }] };
  };
  try {
    const r = await buildMonthlyBalance({ employeeId: EMP, year: 2026, month: 8 });
    assert.equal(r.workingDays, 1);
    assert.equal(r.halfDays, 1);                    // labelled Half Day (6h49m < 7h)
    assert.equal(r.approvedAdjustmentHours, 3);
    assert.equal(r.adjustedDays, 1);
    assert.equal(r.baseRequiredHours, 9);
    assert.equal(r.finalRequiredHours, 6);          // 9 − 3 approved adjustment
    assert.equal(r.totalWorkedHours, 6.81);         // 6h49m actual punch hours (span 7.63 − 0.82 break)
    assert.equal(r.monthlyDifference, 0.81);        // 6.81 − 6 → +49m surplus (displayed)
    assert.equal(r.shortageHours, 0);               // approved adjustment → NO deduction
  } finally {
    d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh;
  }
});

// ── Open session TODAY → Pending (not finalized): no working-day, no phantom shortage ──
test('buildMonthlyBalance: an OPEN session today is excluded (pending), no mid-day shortage', async () => {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const EMP = 'emp-2';
  const orig = { gl: d365.getList, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  attnCfg.weekOffDays = [];
  attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => '2026-08-03';   // "today" is Aug 3; open session in progress
  time.istHHMM = () => '12:00';
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.leave) return { data: [] };
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-01' }] };
    return { data: [
      { hr_hrattendanceid: 'b1', hr_date: '2026-08-01', hr_allpunches: JSON.stringify(['09:00', '18:00']), hr_punchcount: 2 },   // present 9h
      { hr_hrattendanceid: 'b2', hr_date: '2026-08-03', hr_allpunches: JSON.stringify(['09:00']), hr_punchcount: 1 },            // OPEN (today, in progress)
    ] };
  };
  try {
    const r = await buildMonthlyBalance({ employeeId: EMP, year: 2026, month: 8 });
    // Aug 1 present (working day). Aug 3 open-today → pending, NOT counted. (Aug 2 is Sunday-excluded? weekOff=[] so it's a working day with no punch → absent.)
    assert.equal(r.presentDays, 1);
    assert.equal(r.presentWorkedHours, 9);
    // The open day today must NOT appear as present/half/absent and must NOT add a working day.
    assert.equal(r.workingDays, 2);              // Aug 1 (present) + Aug 2 (absent); Aug 3 pending/excluded
    assert.equal(r.absentDays, 1);               // Aug 2 only — the open today is NOT absent
    assert.equal(r.totalWorkedHours, 9);         // today's partial/open work does not inflate worked
    assert.equal(r.finalRequiredHours, 9);       // 2×9 − 9 absent = 9 (today not required yet)
    assert.equal(r.monthlyDifference, 0);        // no phantom shortage from the in-progress day
    assert.equal(r.shortageHours, 0);
  } finally {
    d365.getList = orig.gl; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh;
  }
});

// Shared harness for Early Logout / adjustment builder tests: one working day (Aug 25),
// worked 6h49m, plus the approved Attendance-Requests returned by getListOptional.
async function runEarlyLogoutCase(reqRows) {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  attnCfg.weekOffDays = []; attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => '2026-08-26'; time.istHHMM = () => '08:00';   // Aug 25 finalized
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  d365.getListOptional = async () => ({ data: reqRows });
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.leave) return { data: [] };
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-25' }] };
    // Aug 25: 09:00–13:00, 13:49–16:38 → 6h49m worked (effective 6.81 after rounding).
    return { data: [{ hr_hrattendanceid: 'c1', hr_date: '2026-08-25', hr_allpunches: JSON.stringify(['09:00', '13:00', '13:49', '16:38']), hr_punchcount: 4 }] };
  };
  try { return await buildMonthlyBalance({ employeeId: 'emp-el', year: 2026, month: 8 }); }
  finally { d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh; }
}

// ── Approved Early Logout keeps the short day POOLABLE but does NOT reduce required hours — the
//    missed hours are netted against the month's OT surplus. With only this one day (no surplus),
//    the gap (fd − worked) stays a shortage/LOP. ──
test('buildMonthlyBalance: 6h49m + APPROVED 3h Early Logout, no OT in month → gap is a shortage', async () => {
  const r = await runEarlyLogoutCase([{ hr_attendancedate: '2026-08-25', hr_punchtype: 'early_logout', hr_status: 'approved', hr_adjustmenthours: '3' }]);
  assert.equal(r.approvedEarlyLogoutHours, 3);    // recorded for display
  assert.equal(r.approvedHourAdjustmentHours, 0);
  assert.equal(r.approvedAdjustmentHours, 0);     // Early Logout does NOT feed Final Required
  assert.equal(r.finalRequiredHours, 9);          // required stays a full day
  assert.equal(r.halfDayFirmDays, 0);             // poolable, NOT a firm half-day (permission applied)
  assert.equal(r.totalWorkedHours, 6.81);         // ACTUAL worked
  assert.equal(r.monthlyDifference, -2.19);       // 6.81 − 9, no surplus to cover it
  assert.equal(r.shortageHours, 2.19);            // netted vs OT (none) → shortage stands
});

// ── §29 TEST 6/7: pending or rejected Early Logout does NOT reduce required hours → FIRM shortage ──
test('buildMonthlyBalance: PENDING/REJECTED Early Logout → no reduction, FIRM shortage stands', async () => {
  // The builder filters hr_status eq 'approved'; a non-approved row is never returned. With no
  // applicable approved permission, this 6h49m half-day (<7h) is FIRM (Rule 2, 5–7h band): the
  // remaining hours are pulled out of the OT pool and deducted, never absorbed by surplus days.
  const r = await runEarlyLogoutCase([]);           // nothing approved
  assert.equal(r.approvedEarlyLogoutHours, 0);
  assert.equal(r.halfDayFirmDays, 1);             // 6h49m (<7h), no approved permission → firm
  assert.equal(r.halfDayFirmShortageHours, 2.19); // 9 − 6.81
  assert.equal(r.finalRequiredHours, 0);          // the firm day is pulled OUT of the poolable requirement
  assert.equal(r.totalWorkedHours, 0);            // firm worked hours are NOT in the pool
  assert.equal(r.poolShortageHours, 0);
  assert.equal(r.monthlyDifference, 0);
  assert.equal(r.shortageHours, 2.19);            // 2h11m FIRM shortage (same amount, now non-poolable)
});

// ── Hour Adjustment still reduces required (full excuse); an Early Logout on the SAME day stays
//    poolable and does NOT. Only the 1h adjustment comes off required; the EL gap nets vs OT. ──
test('buildMonthlyBalance: 1h hour-adjustment reduces required; 2h early logout stays OT-netted', async () => {
  const r = await runEarlyLogoutCase([
    { hr_attendancedate: '2026-08-25', hr_punchtype: 'hour_adjustment', hr_status: 'approved', hr_adjustmenthours: '1' },
    { hr_attendancedate: '2026-08-25', hr_punchtype: 'early_logout', hr_status: 'approved', hr_adjustmenthours: '2' },
  ]);
  assert.equal(r.approvedHourAdjustmentHours, 1);
  assert.equal(r.approvedEarlyLogoutHours, 2);
  assert.equal(r.approvedAdjustmentHours, 1);     // ONLY the hour-adjustment reduces required
  assert.equal(r.finalRequiredHours, 8);          // 9 − 1 (EL does not reduce)
  assert.equal(r.monthlyDifference, -1.19);       // 6.81 − 8, no surplus
  assert.equal(r.shortageHours, 1.19);
});

// ── CURRENT Early-Logout source: approved request in hr_latelogins (hr_requesttype='early_logout').
//    This is where the self-service Early Logout feature actually stores requests — the legacy
//    Attendance-Request path above never sees them. Granted hours = shift end − requested logout. ──
test('buildMonthlyBalance: APPROVED early logout from hr_latelogins (manager_approved) → poolable, does NOT reduce required', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_approved' }]);
  assert.equal(r.approvedEarlyLogoutHours, 3);    // 18:00 − 15:00 = 3h granted (display only)
  assert.equal(r.approvedAdjustmentHours, 0);     // does NOT feed Final Required
  assert.equal(r.finalRequiredHours, 9);          // required stays a full day
  assert.equal(r.halfDayFirmDays, 0);             // poolable, not firm
  assert.equal(r.totalWorkedHours, 6.81);         // ACTUAL worked
  assert.equal(r.monthlyDifference, -2.19);       // 6.81 − 9, no month surplus
  assert.equal(r.shortageHours, 2.19);            // netted vs OT (none) → shortage
});

test('buildMonthlyBalance: AUTO-approved early logout from hr_latelogins is also poolable (OT-netted)', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'auto_approved' }]);
  assert.equal(r.approvedEarlyLogoutHours, 3);
  assert.equal(r.halfDayFirmDays, 0);             // poolable (approved) — not firm
  assert.equal(r.shortageHours, 2.19);            // but no OT in month → gap stands
});

test('buildMonthlyBalance: early logout from hr_latelogins is capped at the 4h policy maximum (display)', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '13:00', hr_status: 'manager_approved' }]);
  // 18:00 − 13:00 = 5h early, capped at the Early Logout maximum (4h) for display.
  assert.equal(r.approvedEarlyLogoutHours, 4);
  assert.equal(r.finalRequiredHours, 9);          // EL never reduces required (regardless of granted hours)
});

test('buildMonthlyBalance: PENDING/REJECTED early logout in hr_latelogins does NOT reduce required → firm shortage stands', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_pending' }]);
  assert.equal(r.approvedEarlyLogoutHours, 0);    // not approved → not counted
  assert.equal(r.halfDayFirmDays, 1);             // 6h49m (<7h), no approved permission → firm
  assert.equal(r.shortageHours, 2.19);            // 9 − 6.81 firm shortage stands
});

// ── LATE LOGIN from hr_latelogins (hr_requesttype='late_login'). An approved Late Login keeps its
//    short day POOLABLE (same as Early Logout) but does NOT reduce required — its missed hours are
//    netted only against the month's overtime surplus. ──
test('buildMonthlyBalance: APPROVED late login from hr_latelogins is poolable, does NOT reduce required', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '11:00', hr_status: 'manager_approved' }]);
  assert.equal(r.approvedLateLoginHours, 2);      // 11:00 − 09:00 = 2h granted (display only)
  assert.equal(r.approvedEarlyLogoutHours, 0);
  assert.equal(r.approvedAdjustmentHours, 0);     // does NOT feed Final Required
  assert.equal(r.finalRequiredHours, 9);          // required stays a full day
  assert.equal(r.halfDayFirmDays, 0);             // POOLABLE, not firm
  assert.equal(r.shortageHours, 2.19);            // 6.81 − 9, no month surplus → gap stands
});

test('buildMonthlyBalance: late login from hr_latelogins capped at 2h (display), still does not reduce required', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '14:00', hr_status: 'manager_approved' }]);
  // 14:00 − 09:00 = 5h late, capped at the Late Login maximum (2h) for display.
  assert.equal(r.approvedLateLoginHours, 2);
  assert.equal(r.finalRequiredHours, 9);          // never reduces required
});

test('buildMonthlyBalance: PENDING late login does NOT reduce required → firm shortage stands', async () => {
  const r = await runEarlyLogoutCase([{ hr_date: '2026-08-25', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '11:00', hr_status: 'manager_pending' }]);
  assert.equal(r.approvedLateLoginHours, 0);      // not approved → not counted
  assert.equal(r.halfDayFirmDays, 1);             // no approved permission → firm
  assert.equal(r.shortageHours, 2.19);            // 9 − 6.81 firm shortage stands
});

test('buildMonthlyBalance: late login + early logout on the same day are both poolable, neither reduces required', async () => {
  const r = await runEarlyLogoutCase([
    { hr_date: '2026-08-25', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '10:00', hr_status: 'manager_approved' },   // 1h
    { hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '16:00', hr_status: 'manager_approved' },  // 2h
  ]);
  assert.equal(r.approvedLateLoginHours, 1);
  assert.equal(r.approvedEarlyLogoutHours, 2);
  assert.equal(r.approvedAdjustmentHours, 0);     // neither EL nor LL reduces required
  assert.equal(r.finalRequiredHours, 9);          // required stays a full day
  assert.equal(r.halfDayFirmDays, 0);             // poolable
  assert.equal(r.shortageHours, 2.19);            // 6.81 − 9, no month surplus
});

// ── REGRESSION: hr_latelogins.hr_date is a STRING column — the permission query MUST quote the
//    date bounds. The previous UNQUOTED filter (`hr_date ge 2026-08-01`) was a 400 (Edm.Date vs
//    Edm.String) that the loader re-threw and the service swallowed, so NO approved Early Logout /
//    Late Login was read → every approved short day was treated as FIRM → the "LEAVE NOT APPLIED"
//    half-day warning fired despite an approved request. This STRICT harness emulates Dataverse
//    rejecting an unquoted date, so the test fails on the old (unquoted) code and passes on the fix. ──
async function runStrictLateQuoteCase(lateRows) {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  let lateFilter = '';
  attnCfg.weekOffDays = []; attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => '2026-08-26'; time.istHHMM = () => '08:00';
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  d365.getListOptional = async (entity, opts) => {
    if (entity === d365.constructor.entities.lateLogin) {
      lateFilter = String((opts && opts.filter) || '');
      // Emulate Dataverse: an UNQUOTED date bound against the String hr_date column is a 400.
      if (/hr_date (ge|le|eq|gt|lt) \d/.test(lateFilter)) {
        const e = new Error('A binary operator with incompatible types was detected. Found operand types Edm.String and Edm.Date for operator kind GreaterThanOrEqual.');
        e.response = { status: 400 }; throw e;
      }
      return { data: lateRows };
    }
    return { data: [] };   // leave + legacy attendance-request paths: none here
  };
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.leave) return { data: [] };
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-25' }] };
    return { data: [{ hr_hrattendanceid: 'c1', hr_date: '2026-08-25', hr_allpunches: JSON.stringify(['09:00', '13:00', '13:49', '16:38']), hr_punchcount: 4 }] };  // 6h49m
  };
  try { const r = await buildMonthlyBalance({ employeeId: 'emp-el', year: 2026, month: 8 }); return { r, lateFilter }; }
  finally { d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh; }
}

test('REGRESSION: the hr_latelogins permission query QUOTES the date (string column)', async () => {
  const { lateFilter } = await runStrictLateQuoteCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_approved' }]);
  assert.match(lateFilter, /hr_date ge '2026-08-01'/, 'lower bound is quoted');
  assert.match(lateFilter, /hr_date le '[^']+'/, 'upper bound is quoted');
  assert.ok(!/hr_date (ge|le) \d/.test(lateFilter), 'no UNQUOTED date bound (the swallowed-400 bug)');
});

test('REGRESSION: approved Early Logout IS read under a strict string-date query → day POOLABLE (not firm)', async () => {
  // Would THROW (and be swallowed → firm → warning) on the old unquoted filter; the quoting fix reads it.
  const { r } = await runStrictLateQuoteCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_approved' }]);
  assert.equal(r.approvedEarlyLogoutHours, 3, 'the approved Early Logout is actually read (18:00−15:00)');
  assert.equal(r.halfDayFirmDays, 0, 'the short day is POOLABLE, not a FIRM half-day');
  assert.equal(r.halfDayFirmShortageHours, 0, 'not a firm shortage — its gap is OT-poolable');
  // The gap is now netted against the month OT pool (none here → poolable shortage), NOT firm-deducted.
  assert.equal(r.poolShortageHours, 2.19, 'gap sits in the OT pool (coverable by surplus elsewhere)');
});

test('REGRESSION: approved Late Login IS read under a strict string-date query → poolable', async () => {
  const { r } = await runStrictLateQuoteCase([{ hr_date: '2026-08-25', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '11:00', hr_status: 'auto_approved' }]);
  assert.equal(r.approvedLateLoginHours, 2);
  assert.equal(r.halfDayFirmDays, 0, 'poolable, not firm');
});

test('REGRESSION: PENDING Early Logout under strict query → still firm (not approved)', async () => {
  const { r } = await runStrictLateQuoteCase([{ hr_date: '2026-08-25', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_pending' }]);
  assert.equal(r.approvedEarlyLogoutHours, 0, 'pending → not counted');
  assert.equal(r.halfDayFirmDays, 1, 'no approved permission → firm (Case B preserved)');
});

// ── OT-NETTING (the core rule): an approved Early Logout / Late Login does NOT reduce required
//    hours — its missed hours are cut ONLY from the month's overtime surplus (extra hours worked on
//    OTHER days). If surplus covers the gap → no shortage; if it falls short → only the uncovered
//    part is a shortage/LOP. Two-day month: Day A (surplus) + Day B (short day with the permission). ──
async function runOtNettingCase({ aPunches, bPunches, lateRows = [], adjRows = [] }) {
  const d365 = require('../src/services/d365.service');
  const attnCfg = require('../src/services/attendance.config');
  const shiftHistory = require('../src/services/shift-history.service');
  const payrollSettings = require('../src/services/payroll-settings.service');
  const time = require('../src/services/time.util');
  const orig = { gl: d365.getList, glo: d365.getListOptional, woff: attnCfg.weekOffDays, sr: shiftHistory.shiftResolverFor, ps: payrollSettings.getResolved, ds: time.istDateStr, hh: time.istHHMM };
  attnCfg.weekOffDays = []; attnCfg.setDynamicHolidays([]);
  time.istDateStr = () => '2026-08-27'; time.istHHMM = () => '08:00';   // Aug 25 & 26 finalized; Aug 27 pending
  payrollSettings.getResolved = async () => ({ lateLogin: { graceMinutes: 15 } });
  shiftHistory.shiftResolverFor = async () => ({ forDate: () => ({ name: 'General', start: '09:00', end: '18:00', durationHours: 9, isNight: false, grace: 5 }) });
  d365.getListOptional = async (entity) => {
    if (entity === d365.constructor.entities.lateLogin) return { data: lateRows };
    if (entity === d365.constructor.entities.attendanceRequest) return { data: adjRows };
    return { data: [] };
  };
  d365.getList = async (entity, opts) => {
    if (entity === d365.constructor.entities.leave) return { data: [] };
    if (opts && opts.top === 1) return { data: [{ hr_date: '2026-08-25' }] };
    return { data: [
      { hr_hrattendanceid: 'a', hr_date: '2026-08-25', hr_allpunches: JSON.stringify(aPunches), hr_punchcount: aPunches.length },
      { hr_hrattendanceid: 'b', hr_date: '2026-08-26', hr_allpunches: JSON.stringify(bPunches), hr_punchcount: bPunches.length },
    ] };
  };
  try { return await buildMonthlyBalance({ employeeId: 'emp-otnet', year: 2026, month: 8 }); }
  finally { d365.getList = orig.gl; d365.getListOptional = orig.glo; attnCfg.weekOffDays = orig.woff; shiftHistory.shiftResolverFor = orig.sr; payrollSettings.getResolved = orig.ps; time.istDateStr = orig.ds; time.istHHMM = orig.hh; }
}

test('OT-netting: a surplus day FULLY covers an approved Early Logout gap → NO shortage', async () => {
  // Day A = 12h (surplus +3 over 9). Day B = 6h49m with an approved Early Logout (gap 2.19h).
  const r = await runOtNettingCase({
    aPunches: ['09:00', '21:00'],
    bPunches: ['09:00', '13:00', '13:49', '16:38'],
    lateRows: [{ hr_date: '2026-08-26', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_approved' }],
  });
  assert.equal(r.approvedEarlyLogoutHours, 3);    // recorded (display)
  assert.equal(r.approvedAdjustmentHours, 0);     // required NOT reduced
  assert.equal(r.finalRequiredHours, 18);         // 2 working days × 9
  assert.equal(r.totalWorkedHours, 18.81);        // 12 + 6.81
  assert.equal(r.halfDayFirmDays, 0);             // Day B poolable
  assert.equal(r.monthlyDifference, 0.81);        // +0.81 → OT fully absorbed the 2.19h gap
  assert.equal(r.shortageHours, 0);               // cut from overtime → no LOP
});

test('OT-netting: a smaller surplus only PARTIALLY covers the gap → uncovered part is a shortage', async () => {
  // Day A = 10h (surplus +1). Day B gap = 2.19h. OT covers 1h; the remaining 1.19h is LOP.
  const r = await runOtNettingCase({
    aPunches: ['09:00', '19:00'],
    bPunches: ['09:00', '13:00', '13:49', '16:38'],
    lateRows: [{ hr_date: '2026-08-26', hr_requesttype: 'early_logout', hr_expectedtime: '18:00', hr_actualtime: '15:00', hr_status: 'manager_approved' }],
  });
  assert.equal(r.finalRequiredHours, 18);
  assert.equal(r.totalWorkedHours, 16.81);        // 10 + 6.81
  assert.equal(r.monthlyDifference, -1.19);       // surplus +1 against the 2.19 gap
  assert.equal(r.halfDayFirmDays, 0);             // still poolable, not firm
  assert.equal(r.shortageHours, 1.19);            // only the part OT could not cover
});

test('OT-netting: a surplus day covers an approved Late Login gap too → NO shortage', async () => {
  const r = await runOtNettingCase({
    aPunches: ['09:00', '21:00'],                 // +3 surplus
    bPunches: ['09:00', '13:00', '13:49', '16:38'],
    lateRows: [{ hr_date: '2026-08-26', hr_requesttype: 'late_login', hr_expectedtime: '09:00', hr_actualtime: '11:00', hr_status: 'manager_approved' }],
  });
  assert.equal(r.approvedLateLoginHours, 2);
  assert.equal(r.approvedAdjustmentHours, 0);
  assert.equal(r.finalRequiredHours, 18);
  assert.equal(r.shortageHours, 0);
});

test('OT-netting: an Hour Adjustment still fully excuses its day (reduces required), unlike EL/LL', async () => {
  // Day A = exactly 9h (NO surplus). Day B = 6h49m with an approved HOUR ADJUSTMENT of 3h.
  // Unlike EL/LL, an hour-adjustment DOES reduce required, so Day B is excused with no OT needed.
  const r = await runOtNettingCase({
    aPunches: ['09:00', '18:00'],                 // exactly 9h, no surplus
    bPunches: ['09:00', '13:00', '13:49', '16:38'],
    adjRows: [{ hr_attendancedate: '2026-08-26', hr_punchtype: 'hour_adjustment', hr_status: 'approved', hr_adjustmenthours: '3' }],
  });
  assert.equal(r.approvedHourAdjustmentHours, 3);
  assert.equal(r.approvedAdjustmentHours, 3);     // hour-adjustment DOES feed Final Required
  assert.equal(r.finalRequiredHours, 15);         // 18 − 3 (Day B required 9 → 6)
  assert.equal(r.totalWorkedHours, 15.81);        // 9 + 6.81
  assert.equal(r.halfDayFirmDays, 0);
  assert.equal(r.shortageHours, 0);               // excused via required-reduction, no OT required
});

test('OT-netting: baseline — a short day with NO permission is a firm shortage even beside a surplus day', async () => {
  // Day A surplus +3, Day B short (6h49m) with NO permission → FIRM, the OT pool can NEVER absorb it.
  const r = await runOtNettingCase({
    aPunches: ['09:00', '21:00'],
    bPunches: ['09:00', '13:00', '13:49', '16:38'],
  });
  assert.equal(r.halfDayFirmDays, 1);
  assert.equal(r.halfDayFirmShortageHours, 2.19);
  assert.equal(r.shortageHours, 2.19);            // firm — surplus does NOT cover a no-permission short day
});
