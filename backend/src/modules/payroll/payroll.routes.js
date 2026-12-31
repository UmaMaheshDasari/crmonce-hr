// ── PAYROLL ───────────────────────────────────────────────────────
const express = require('express');
const payrollRouter = express.Router();
const d365 = require('../../services/d365.service');
const { requireRole, requirePermission, requireAnyPermission } = require('../../middleware/auth.middleware');
const { notifyPayrollProcessed, broadcast, notifyUser, sendEmail } = require('../../services/notification.service');
const { toValue, toLabel, labelsForList } = require('../../services/picklist');
const { resolveDays } = require('../../services/leave-summary.util');
const payrollDashboard = require('../../services/payroll-dashboard.service');
const { rangeCounts } = require('../../services/attendance-summary.util');
const { odStr, odInt, odGuid } = require('../../services/odata.util');
const attnCfg = require('../../services/attendance.config');
// A punch only counts toward "present" on an actual working day — a weekend/holiday
// punch must NOT inflate present days (which would erase genuine LOP).
const isWorkingDay = (ds) => { try { return !attnCfg.holidays.includes(ds) && !attnCfg.weekOffDays.includes(new Date(`${ds}T00:00:00Z`).getUTCDay()); } catch { return true; } };
const { computePayroll, round2 } = require('../../services/payroll.calc');
const { computePayrollEngine } = require('../../services/payroll-engine.calc');
const leaveEngine = require('../../services/leave-engine.service');
const advanceService = require('../../services/advance.service');
const salaryStructure = require('../../services/salary-structure.service');
const { addMissingColumn: addPayrollColumn } = require('../../services/provision-payroll-columns');
const payrollSettings = require('../../services/payroll-settings.service');
const ptMaster = require('../../services/pt-master.service');
const activity = require('../../services/activity.service');
const policy = require('../../services/company.policy');
const monthlyBalance = require('../../services/monthly-balance.service');
const { buildPayslipPdf, payslipModel, computeFigures } = require('../../services/payslip.service');
const { emailPayslip } = require('../../services/payslip-notify.service');
const { buildReport } = require('../../services/payroll-reports.service');

const E = d365.constructor.entities;
const PAYROLL = E.payroll;
const pad2 = (n) => String(n).padStart(2, '0');
// Upper bound on rows a single bulk month-release will page through (one row per employee
// per month — far above any real headcount, but a hard guard against a runaway cursor).
const RELEASE_MONTH_CAP = 100000;

// A payslip is visible to the EMPLOYEE only after HR releases it (status 'paid').
// Draft / approved (processed) rows stay HR-only until release.
const RELEASED_STATUS = toValue('hr_payroll_status', 'paid');
const isReleased = (p) => String(p?.hr_status) === String(RELEASED_STATUS) || toLabel('hr_payroll_status', p?.hr_status) === 'paid';

// Base columns always present + computed/workflow columns that may not be
// provisioned yet (selected/stored optionally so payroll works before migration).
const BASE_SELECT = 'hr_hrpayrollid,hr_month,hr_year,hr_basic,hr_allowances,hr_deductions,hr_netpay,hr_status,hr_processeddate,_hr_hremployee_value';
const OPT_SELECT = 'hr_gross,hr_overtime,hr_lop,hr_hourdeduction,hr_advance,hr_hra,hr_special,hr_medical,hr_conveyance,hr_pf,hr_professionaltax,hr_incometax,hr_allowancesjson,hr_presentdays,hr_absentdays,hr_workingdays,hr_paydays,hr_approvedby,hr_approveddate,hr_releasedby,hr_releaseddate,hr_emailsent,hr_emailsenttime,hr_locked,hr_lockedby,hr_lockeddate';
const OPT_FIELDS = OPT_SELECT.split(',');

// Resilient optional write. If Dataverse rejects an UNKNOWN optional column, we recover
// PER-COLUMN — never all-or-nothing — so one missing column (e.g. a not-yet-provisioned
// hr_allowancesjson) can NEVER discard other valid optionals like hr_gross:
//   1) try to PROVISION the missing column once, then retry the FULL payload (value persists);
//   2) if it still can't be used (creation refused / metadata still propagating), drop ONLY
//      that column and retry. Other optional fields are always preserved.
// Returns the list of columns that had to be dropped ([] = the full payload persisted), so
// callers can tell the truth about what was (not) saved. Non-missing-property errors bubble.
async function writeResilient(op, data) {
  const payload = { ...data };
  const dropped = [];
  const provisionTried = new Set();
  for (let attempt = 0; attempt <= OPT_FIELDS.length + 2; attempt++) {
    try { await op(payload); return dropped; }
    catch (err) {
      if (!d365._isMissingProperty(err)) throw err;              // unrelated error → never hide
      const col = d365._missingPropertyName(err);
      if (!col || !(col in payload)) throw err;                   // can't act precisely → bubble
      // Request-time self-heal (create the missing column) ONLY when auto-provisioning is
      // enabled — same semantics as server.js (`AUTO_PROVISION !== 'false'`). When it is
      // disabled we NEVER POST schema metadata; we fall straight through to the safe
      // per-column drop below (hr_gross and other valid fields are still preserved).
      if (process.env.AUTO_PROVISION !== 'false' && !provisionTried.has(col)) {
        provisionTried.add(col);
        const made = await addPayrollColumn(col, global.logger || console).catch(() => false);
        if (made) continue;                                       // column exists now → retry FULL
      }
      delete payload[col]; dropped.push(col);                     // drop ONLY this one, keep the rest
      (global.logger || console).warn?.(`[payroll] column '${col}' unavailable — saved without it (other fields preserved)`);
    }
  }
  await op(payload);                                              // final safety net
  return dropped;
}
/** @returns {Promise<string[]>} columns dropped because they could not be persisted ([] = all saved). */
async function createOpt(data) { return writeResilient((d) => d365.create(PAYROLL, d), data); }
async function updateOpt(id, data) { return writeResilient((d) => d365.update(PAYROLL, id, d), data); }

// ── Salary-structure gate for approve / release ───────────────────
// A payroll ROW stores only snapshot amounts — it carries NO reference to the salary
// structure/revision it was generated from. So before approving or releasing a row we
// RE-RESOLVE the structure effective for that row's own period. Two outcomes block:
//   • DISABLED  → reason 'salary_structure_disabled' — a disabled structure must never
//     produce a released payslip, and we must NOT fall back to an older revision's amount.
//   • UNVERIFIED (the lookup itself errored) → reason 'structure_unverified' — we FAIL
//     CLOSED: a row we could not verify must not be approved/released on a guess.
// A MISSING structure (resolved cleanly to null) does NOT block — the row keeps the
// snapshot it was generated with. Returns { blocked, reason, unverified? }.
const STRUCTURE_DISABLED_MSG = "This employee's salary structure for the payroll period is disabled. Enable it (or add a new revision) and re-generate before approving or releasing.";
const STRUCTURE_UNVERIFIED_MSG = "Couldn't verify this employee's salary structure right now (temporary lookup failure). No payroll was released — please try again.";
async function structureGate(employeeId, month, year) {
  if (!employeeId) return { blocked: false };
  const m = odInt(month), y = odInt(year);
  if (m === null || y === null) return { blocked: false };
  const asOf = `${y}-${pad2(m)}-${pad2(new Date(y, m, 0).getDate())}`;   // last day of the period
  let structure = null;
  try { structure = await salaryStructure.getActiveStructureStrict(d365, employeeId, asOf); }
  catch { return { blocked: true, reason: 'structure_unverified', unverified: true }; }   // fail CLOSED
  return structure && structure.status === 'disabled'
    ? { blocked: true, reason: 'salary_structure_disabled' }
    : { blocked: false };
}

/**
 * Month facts for ONE employee, from APPROVED data only (attendance punches,
 * approved leave, approved comp-off, PT master). Implements the leave priority and
 * the LOP waterfall (spec §Leave):
 *
 *   working day → Holiday / Weekly-Off (excluded from Working Days) → Approved
 *   Leave (paid) → Present / Half Day → uncovered Absent.
 *
 * An uncovered absent day is NEVER converted straight to LOP. It becomes LOP only
 * after CL + SL + Earned + Comp Off balances are ALL exhausted; while balance is
 * still available the day is flagged "Leave Not Applied" (a warning, no deduction).
 * Pending requests never affect payroll (only approved leave is fetched).
 */
async function computeMonthFacts(empId, month, year, settings, { balance = null } = {}) {
  const from = `${year}-${pad2(month)}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const to = `${year}-${pad2(month)}-${pad2(lastDay)}`;
  const rc = rangeCounts(from, to);
  const workingDays = rc.working;

  // Present / Half Day from APPROVED attendance (working-day punches only).
  let presentDays = 0, halfDays = 0, overtimeHours = 0, attendanceRows = 0;
  try {
    const { data } = await d365.getList(E.attendance, {
      select: 'hr_date,hr_intime,hr_status,hr_overtime,_hr_hremployee_value',
      filter: `_hr_hremployee_value eq '${empId}' and hr_date ge '${from}' and hr_date le '${to}'`,
      top: 400,
    });
    attendanceRows = (data || []).length;
    const seen = new Set();
    for (const r of data || []) {
      const ds = String(r.hr_date || '').slice(0, 10);
      if (!ds || !isWorkingDay(ds) || seen.has(ds)) continue;
      seen.add(ds);
      overtimeHours += Number(r.hr_overtime) || 0;
      if (toLabel('hr_attendance_status', r.hr_status) === 'half_day') halfDays++;
      else if (r.hr_intime) presentDays++;
    }
  } catch { /* no attendance rows → flagged below */ }

  // Approved leave split into PAID (covered by the available balance — which already
  // has the Opening Balance folded into "used") vs LOP (approved leave that exceeded
  // the balance / explicit LOP-type leave). The Opening Balance only lowers the
  // available balance here; it is NEVER itself a leave or LOP day.
  const { paidLeaveDays, lopLeaveDays } = await leaveEngine.splitMonthLeave(empId, { year, month });

  // Balances (CL → SL → Earned → Comp Off), approved data + opening only. Shown in
  // the "Leave Not Applied" warning so HR can decide.
  const bal = await leaveEngine.getBalance(empId, year).catch(() => null);
  const earnedCfg = settings.earnedLeave || {};
  const earnedRemaining = earnedCfg.enabled ? Math.max(0, (Number(earnedCfg.allocated) || 0) - (bal?.earned?.used || 0)) : 0;
  const available = bal ? round2(bal.casual.remaining + bal.sick.remaining + earnedRemaining + bal.compOff.balance) : 0;

  // PENDING (undecided) leave — held OUT of BOTH Payable and LOP until the decision:
  // approved → becomes paid (Payable), rejected → becomes LOP. Never paid while pending,
  // never auto-LOP'd while pending.
  const pendingRaw = await leaveEngine.pendingMonthDays(empId, { year, month }).catch(() => 0);

  // ── FINAL business rule (mandatory — no on/off setting) ──
  // Payable Days = Present + ½·Half-day + Approved Paid Leave (CL/SL within cap, Comp Off,
  //   Earned/Maternity/Paternity). A Late Login keeps its punch → it is already Present
  //   (never a half-day, never LOP).
  const payDays = Math.max(0, round2(presentDays + halfDays * 0.5 + paidLeaveDays));

  // Non-payable working-day pool = Working − Payable. Pending leave is reserved from it
  // (clamped to the pool); EVERYTHING else is LOP. An absence with no approved AND no
  // pending leave is ALWAYS LOP — automatically, without waiting for an HR application.
  const uncovered = Math.max(0, round2(workingDays - payDays));
  const pendingLeaveDays = Math.min(round2(pendingRaw), uncovered);
  const lopDays = Math.max(0, round2(uncovered - pendingLeaveDays));

  // ── Permission excusal for the "leave not applied" WARNING (single source: PR #61) ──
  // An ATTENDED short day (Half Day) that an approved Late Login / Early Logout / Hour
  // Adjustment has excused is POOLABLE — its missing half-day is covered by the month's
  // hour balance / OT, NOT a "leave not applied" day. Without this, every Half Day leaves
  // 0.5 in `lopDays` and fires the warning even when an approved Early Logout already covers
  // the shortfall (the reported bug). Only GENUINELY absent days and FIRM half-days (worked
  // short with NO approved permission — Scenario B) still warrant the warning. This changes
  // ONLY the warning surface; the stored LOP/day counts are unchanged (generation overrides
  // them from buildMonthlyBalance). Legacy (pre-rules) months keep the day-based behaviour.
  let warnLopDays = lopDays;
  try {
    const rules = settings.attendanceRules || {};
    const useNewRules = from >= (rules.effectiveDate || policy.attendance.newRulesFrom());
    if (lopDays > 0 && useNewRules && rules.enableMonthlyHourBalance !== false) {
      const bmb = balance || await monthlyBalance.buildMonthlyBalance({ employeeId: empId, year, month });
      // Poolable (permission-excused) attended half-days = all attended half-days MINUS the
      // FIRM (no-permission) and missing-punch ones. These are exactly the days an approved
      // Late Login / Early Logout / Hour Adjustment waived (combined > 0 in the balance).
      const poolableHalfDays = Math.max(0, round2((bmb.halfDays || 0) - (bmb.halfDayFirmDays || 0) - (bmb.incompleteDays || 0)));
      warnLopDays = Math.max(0, round2(lopDays - poolableHalfDays * 0.5));
    }
  } catch { /* balance unavailable → keep the day-based warning (fail-safe, never blocks payroll) */ }

  const warnings = [];
  if (attendanceRows === 0) warnings.push({ code: 'attendance_missing', message: 'No attendance records exist for this month.' });
  if (workingDays === 0) warnings.push({ code: 'working_days_missing', message: 'No working days are configured for this month.' });
  if (warnLopDays > 0) warnings.push({
    // Code kept as `leave_not_applied` so the UI's Approve-Leave / Send-Reminder actions still fire.
    code: 'leave_not_applied', days: warnLopDays,
    message: available >= warnLopDays
      ? 'This employee has available leave balance but no approved leave request — these absent days are LOP (approve leave to reverse).'
      : 'This employee has absent days with no approved leave request — automatically LOP (approve leave or record an approved LOP to reverse).',
    balances: bal ? { casual: bal.casual.remaining, sick: bal.sick.remaining, earned: earnedRemaining, compOff: bal.compOff.balance } : null,
  });
  if (pendingLeaveDays > 0) warnings.push({
    code: 'leave_pending', days: pendingLeaveDays,
    message: 'This employee has a PENDING leave request for these days — held from LOP until decided (paid if approved, LOP if rejected).',
  });

  return {
    workingDays, presentDays, halfDays, holidays: rc.holidays, weeklyOff: rc.weeklyOff,
    approvedLeaveDays: round2(paidLeaveDays), pendingLeaveDays, compOffBalance: bal?.compOff?.balance || 0,
    absentDays: lopDays,                 // the "Absent" column == LOP (auto for unapproved absence)
    lopDays, payDays,
    overtimeHours, calendarDays: lastDay,
    warnings,
    snapshot: { workingDays, present: presentDays, halfDays, paidLeave: round2(paidLeaveDays), pendingLeave: pendingLeaveDays, lopLeave: round2(lopLeaveDays), availableBalance: available, openingFoldedIntoBalance: true },
  };
}

// GET /  — list payroll (employees scoped to their own)
payrollRouter.get('/', requireAnyPermission('payroll.view', 'payslip.view'), async (req, res, next) => {
  try {
    const { employeeId, month, year, page = 1, limit = 20 } = req.query;
    const filters = [];
    // Employees are locked to their own id; HR may pass an employeeId (validated GUID).
    const isEmployee = req.user.role === 'employee';
    const targetId = isEmployee ? req.user.id : employeeId;
    if (targetId) filters.push(`_hr_hremployee_value eq '${odGuid(targetId) || odStr(targetId)}'`);
    // Until HR RELEASES a payslip, the employee must not see it at all (draft or approved).
    if (isEmployee) filters.push(`hr_status eq ${RELEASED_STATUS}`);
    // month/year are interpolated UNQUOTED — must be integers or a crafted value could
    // break out of the self-scope (`?month=1 or hr_year eq 2025`). Validate strictly.
    const m = odInt(month); if (m !== null) filters.push(`hr_month eq ${m}`);
    const y = odInt(year); if (y !== null) filters.push(`hr_year eq ${y}`);

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const lim = Math.max(1, parseInt(limit, 10) || 20);
    const result = await d365.getListResilient(PAYROLL, {
      select: BASE_SELECT, optionalSelect: OPT_SELECT,
      filter: filters.join(' and ') || undefined,
      orderby: 'hr_year desc,hr_month desc',
      top: pageNum * lim,
    });
    const pageData = (result.data || []).slice((pageNum - 1) * lim);
    // Attach the AUTHORITATIVE totals from the SAME engine the Payroll Detail + Payslip
    // use (computeFigures) so all three screens agree. hr_allowances / hr_deductions are
    // only the "Other" buckets — NOT the totals — so the list must never show them raw.
    for (const r of pageData) {
      const f = computeFigures(r);
      const basic = Number(r.hr_basic) || 0;
      r._basic = basic;
      r._allowances = f.gross - basic;   // total of ALL allowances (HRA/special/medical/conveyance/other/OT)
      r._deductions = f.deductions;      // PF + Professional Tax + TDS + LOP + advance + other deductions
      r._gross = f.gross;
      r._net = f.net;
    }
    res.json(labelsForList('hr_hrpayrolls', { data: pageData, count: result.count }));
  } catch (err) { next(err); }
});

// The reusable generation CORE — used by the POST /generate handler AND the
// Payroll Automation orchestrator. Idempotent: updates an existing DRAFT, skips
// locked/finalised months. Returns counts (no HTTP). Runs Attendance → Leave →
// LOP → Advance → Salary Calculation → Payroll for each employee.
// `employeeIds` (optional) restricts the run to exactly those employees — a
// single id generates ONE employee's payroll. Ids are GUID-validated: anything
// invalid is dropped, never interpolated (an id can only narrow the run).
async function runGeneration({ month, year, employeeIds } = {}) {
  month = odInt(month); year = odInt(year);   // never interpolate a raw month/year
  const validIds = [...new Set((Array.isArray(employeeIds) ? employeeIds : []).map(odGuid).filter(Boolean))];
  const filter = validIds.length
    ? validIds.map(id => `hr_hremployeeid eq '${id}'`).join(' or ')
    : `hr_status eq ${toValue('hr_employee_status', 'active')}`;
  const { data: employees } = await d365.getListOptional(E.employee, {
    select: 'hr_hremployeeid,hr_hremployee1',   // NEVER read salary from Employee Master (spec §Salary Source)
    optionalSelect: 'hr_ptstate', filter,
  });

  // Rates come from Payroll Settings — never hardcoded (§15).
  const settings = await payrollSettings.getResolved().catch(() => payrollSettings.resolve(null));
  const asOf = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`;   // last day of the month
  const payrollDate = `${year}-${pad2(month)}-01`;   // the month PT slabs are resolved against
  const ptConfigured = (await ptMaster.loadActiveSlabs().catch(() => [])).length > 0;

  const draft = toValue('hr_payroll_status', 'draft');
  let created = 0, updated = 0, skipped = 0, locked = 0, noStructure = 0, disabledStructure = 0;
  const warnings = [];   // per-employee payroll warnings (surfaced in the UI)
  {
    for (const emp of employees) {
      // Skip a locked or finalised month for this employee up front.
      const existing = await d365.getListOptional(PAYROLL, {
        select: 'hr_hrpayrollid,hr_status', optionalSelect: 'hr_locked',
        filter: `_hr_hremployee_value eq '${emp.hr_hremployeeid}' and hr_month eq ${month} and hr_year eq ${year}`, top: 1,
      });
      const row = existing.data?.[0];
      if (row && row.hr_locked === 'true') { locked++; continue; }             // never regenerate locked months
      if (row && row.hr_status !== draft) { skipped++; continue; }             // don't overwrite approved/released

      // ── Earnings + deductions come ONLY from the latest ACTIVE Salary Structure.
      //    Employee-Master salary is never used; no structure → warn + skip. ──
      const structure = await salaryStructure.getActiveStructure(d365, emp.hr_hremployeeid, asOf);
      if (!structure) {
        noStructure++;
        warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, code: 'no_salary_structure', message: `Salary Structure not found for the payroll period (no revision effective on or before ${month}/${year}).` });
        continue;
      }
      // A DISABLED salary structure is excluded from payroll: the effective revision for this
      // period is disabled, so skip the employee (no silent fall-back to an older revision — that
      // could pay a stale amount). Enable it, or add a new revision, to include them.
      if (structure.status === 'disabled') {
        disabledStructure++;
        warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, code: 'salary_structure_disabled', message: `Salary Structure is disabled for the payroll period — payroll skipped. Enable it or add a new revision to include this employee.` });
        continue;
      }
      const earnings = { basic: structure.basic, hra: structure.hra, special: structure.special, medical: structure.medical, conveyance: structure.conveyance, otherAllowance: structure.otherAllowance };
      // Named/additional allowances (Bonus, Food, …) — part of Gross, snapshotted onto
      // the payroll row so the payslip shows each line and history stays immutable.
      // Named allowances applicable to THIS payroll period: recurring ones every month, plus
      // any one-time (month/year-scoped) bonus whose period matches — so a one-time bonus lands
      // in exactly its month and never recurs.
      const extraAllowancesList = (Array.isArray(structure.customAllowances) ? structure.customAllowances : [])
        .filter((a) => salaryStructure.appliesToPeriod(a, month, year));
      const extraAllowancesTotal = extraAllowancesList.reduce((s, a) => s + (Number(a && a.amount) || 0), 0);
      // Deductible portion = RECURRING named allowances only. One-time / period-scoped
      // allowances (e.g. a Diwali Bonus) are excluded from the attendance-deduction (LOP)
      // basis, so Half-Day/LOP shortages never shave the Bonus — it is paid in full.
      const recurringAllowancesTotal = extraAllowancesList
        .filter((a) => !salaryStructure.isOneTime(a))
        .reduce((s, a) => s + (Number(a && a.amount) || 0), 0);
      const overrides = { pfApplicable: structure.pfApplicable, pfAmount: structure.pfAmount, professionalTax: structure.professionalTax, incomeTax: structure.incomeTax, otherDeductions: structure.otherDeductions };

      // ── NEW hour-based rules (from the configured effective date, by attendance MONTH). ──
      // Legacy months keep the existing day-based LOP untouched. For new-rules months:
      //   • ABSENT day (no punch, no leave) → day-based LOP (respecting Absent-Creates-LOP)
      //   • ATTENDED day shortfall → EXACT hourly deduction (monthly hour balance)
      // The two are disjoint day-sets, so an absent day is never double-counted.
      // Build the hour balance FIRST (new-rules months) so computeMonthFacts can reuse it to
      // excuse permission-covered short days from the "leave not applied" warning — ONE call.
      const monthStart = `${year}-${pad2(month)}-01`;
      const rules = settings.attendanceRules || {};
      const useNewRules = monthStart >= (rules.effectiveDate || policy.attendance.newRulesFrom());
      const bal = (useNewRules && rules.enableMonthlyHourBalance !== false)
        ? await monthlyBalance.buildMonthlyBalance({ employeeId: emp.hr_hremployeeid, year, month })
        : null;

      const att = await computeMonthFacts(emp.hr_hremployeeid, month, year, settings, { balance: bal });
      const advanceRecovery = await advanceService.applyMonthlyRecovery(emp.hr_hremployeeid, { year, month });

      let lopDaysForEngine = att.lopDays;                 // default: legacy day-based LOP
      let hourShortageDeduction = 0, shortageHours = 0, hourlyRate = 0, monthlyHourBalance = 0;
      let presentDaysStore = att.presentDays, absentDaysStore = att.absentDays, payDaysStore = att.payDays;
      if (bal) {
        monthlyHourBalance = bal.monthlyDifference; shortageHours = bal.shortageHours;
        // Absent LOP = truly-absent working days only (half/short attended days are NOT
        // day-LOP'd here — they flow through the hour balance instead).
        lopDaysForEngine = rules.absentCreatesLop !== false ? bal.absentDays : 0;
        presentDaysStore = round2(bal.presentDays + bal.halfDays * 0.5);
        absentDaysStore = lopDaysForEngine;
        payDaysStore = Math.max(0, round2(att.workingDays - lopDaysForEngine));
        if (rules.enableHourlyShortageDeduction !== false && shortageHours > 0) {
          const ded = await monthlyBalance.estimateSalaryDeduction({ employeeId: emp.hr_hremployeeid, year, month, shortageHours });
          hourShortageDeduction = Number(ded.salaryDeduction) || 0;
          hourlyRate = Number(ded.hourlyRate) || 0;
        }
      }

      // Professional Tax from the MASTER (state + gross + month). The resolved
      // amount is stored on the row, so this month's payslip is immutable even if
      // slabs change later.
      // PT base = the fixed salary components (Basic + HRA + Special + Medical + Conveyance
      // + Other Allowance). Business rule: named/additional allowances (Bonus, …) are
      // occasional and must NOT inflate PT. (Overtime is also excluded.)
      const ptBaseGross = ['basic', 'hra', 'special', 'medical', 'conveyance', 'otherAllowance'].reduce((s, k) => s + (Number(earnings[k]) || 0), 0);
      const ptAmount = await ptMaster.getProfessionalTax(emp.hr_ptstate || settings.defaultPtState, ptBaseGross, payrollDate);

      // Collect this employee's warnings (attendance/leave/PT/working-days).
      for (const w of att.warnings) warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, ...w });
      if (!ptConfigured) warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, code: 'pt_missing', message: 'Professional Tax master has no slabs — using the built-in fallback slab.' });

      // The one engine: Gross − PF − PT − TDS − LOP − Hour-Shortage − Advance − Other = Net.
      const c = computePayrollEngine({
        earnings, extraAllowances: extraAllowancesTotal, extraAllowancesDeductible: recurringAllowancesTotal, settings, overrides, advance: advanceRecovery, professionalTax: ptAmount,
        attendance: { salaryWorkingDays: att.workingDays, lopDays: lopDaysForEngine, calendarDays: att.calendarDays, overtimeHours: att.overtimeHours },
        hourShortageDeduction,
      });

      const record = {
        hr_month: month, hr_year: year,
        hr_basic: round2(c.basic), hr_hra: c.hra, hr_special: c.special, hr_medical: c.medical, hr_conveyance: c.conveyance,
        hr_allowances: round2(c.otherAllowance), hr_overtime: c.overtimePay, hr_gross: c.gross,
        // Snapshot of the named/additional allowances paid this month (immutable on the row).
        hr_allowancesjson: JSON.stringify(extraAllowancesList.map((a) => ({ name: String((a && a.name) ?? '').trim(), amount: Number(a && a.amount) || 0 }))),
        hr_pf: c.pf, hr_professionaltax: c.professionalTax, hr_incometax: c.incomeTax,
        hr_lop: c.lop, hr_hourdeduction: round2(c.hourShortageDeduction), hr_advance: c.advance, hr_deductions: c.otherDeductions,
        hr_netpay: c.netSalary,
        // Day-count columns are Edm.Int32 — round the half-day fractions for storage
        // (LOP money is computed on the exact fractional days inside the engine).
        hr_presentdays: Math.round(presentDaysStore), hr_absentdays: Math.round(absentDaysStore),
        hr_workingdays: Math.round(att.workingDays), hr_paydays: Math.round(payDaysStore),
        hr_status: draft, hr_locked: 'false', hr_processeddate: new Date().toISOString(),
      };

      let droppedCols;
      if (row) { droppedCols = await updateOpt(row.hr_hrpayrollid, record); updated++; }
      else { droppedCols = await createOpt({ 'hr_hremployee@odata.bind': `/hr_hremployees(${emp.hr_hremployeeid})`, ...record }); created++; }
      // Never silently claim the allowance snapshot was saved if the column was unavailable.
      if (Array.isArray(droppedCols) && droppedCols.includes('hr_allowancesjson') && extraAllowancesList.length) {
        warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, code: 'allowance_snapshot_pending', message: 'Named allowances could not be stored yet — the hr_allowancesjson column is still being provisioned. Re-generate this month once provisioning completes.' });
      }

      // Audit snapshot (spec §Audit): salary-structure version, attendance + leave
      // snapshot, PT amount — captured immutably at generation time.
      try {
        activity.record({
          category: 'Payroll', type: 'payroll_calculated', title: 'Payroll Calculated', name: emp.hr_hremployee1,
          meta: `${emp.hr_hremployee1}: structure ${structure.id} (eff ${structure.effectiveFrom}) · WD ${att.workingDays} P ${att.presentDays} AL ${att.approvedLeaveDays} LOP ${att.lopDays} · PT ₹${c.professionalTax} · Net ₹${c.netSalary}`,
        });
      } catch { /* audit is best-effort */ }
    }
  }
  return { created, updated, skipped, locked, noStructure, disabledStructure, count: created + updated, warnings };
}

/**
 * Validate the optional `employeeIds` selection (single-employee or small-batch
 * generation). Returns { ok, ids } — ids is a de-duplicated GUID array, or null
 * when the field is absent (→ bulk generation for ALL active employees, the
 * unchanged legacy behaviour). A malformed selection (non-array / empty / any
 * non-GUID entry) is REJECTED: silently dropping a bad id must never widen the
 * run back to "everyone" — that would expose salary rows HR never asked to touch.
 */
function parseEmployeeIds(v) {
  if (v === undefined || v === null) return { ok: true, ids: null };
  const bad = () => { const e = new Error('employeeIds must be a non-empty array of employee GUIDs (omit it to generate for all employees).'); e.status = 400; return { ok: false, error: e }; };
  if (!Array.isArray(v) || v.length === 0) return bad();
  if (!v.every((x) => typeof x === 'string' && odGuid(x))) return bad();
  return { ok: true, ids: [...new Set(v)] };   // de-duplicated GUIDs
}

// POST /generate  — HTTP wrapper around runGeneration (HR).
async function generatePayroll(req, res, next) {
  try {
    const month = odInt(req.body.month), year = odInt(req.body.year);
    if (month === null || year === null || month < 1 || month > 12) return res.status(400).json({ error: 'A valid month (1-12) and year are required.' });
    const sel = parseEmployeeIds(req.body.employeeIds);
    if (!sel.ok) return res.status(sel.error.status).json({ error: sel.error.message });
    const r = await runGeneration({ month, year, employeeIds: sel.ids });
    try { activity.record({ category: 'Payroll', type: 'payroll_generated', title: 'Payroll Generated', name: req.user?.name, meta: `${req.user?.name || 'Admin'} generated payroll for ${month}/${year} — ${r.created + r.updated} employees${r.locked ? `, ${r.locked} locked skipped` : ''}${r.noStructure ? `, ${r.noStructure} without salary structure` : ''}` }); } catch {}
    broadcast('payroll:processed', { month: `${month}/${year}`, count: r.created + r.updated });
    res.json({ message: `Payroll generated for ${r.created + r.updated} employees (${r.skipped} finalised, ${r.locked} locked skipped${r.noStructure ? `, ${r.noStructure} without salary structure` : ''}${r.disabledStructure ? `, ${r.disabledStructure} with a disabled salary structure` : ''})`, ...r });
  } catch (err) { next(err); }
}

// POST /validate — pre-flight checks WITHOUT writing anything (spec §Validation).
// Returns readiness + the same warnings the generation would surface, so HR can
// review "Leave Not Applied" / missing structure / attendance before generating.
async function validateGeneration(req, res, next) {
  try {
    const month = odInt(req.body.month), year = odInt(req.body.year);
    if (month === null || year === null || month < 1 || month > 12) return res.status(400).json({ error: 'A valid month (1-12) and year are required.' });
    const sel = parseEmployeeIds(req.body.employeeIds);
    if (!sel.ok) return res.status(sel.error.status).json({ error: sel.error.message });
    const validIds = sel.ids || [];
    const filter = validIds.length ? validIds.map(id => `hr_hremployeeid eq '${id}'`).join(' or ') : `hr_status eq ${toValue('hr_employee_status', 'active')}`;
    const { data: employees } = await d365.getListOptional(E.employee, { select: 'hr_hremployeeid,hr_hremployee1', optionalSelect: 'hr_ptstate', filter });
    const settings = await payrollSettings.getResolved().catch(() => payrollSettings.resolve(null));
    const asOf = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`;
    const ptConfigured = (await ptMaster.loadActiveSlabs().catch(() => [])).length > 0;

    const warnings = [];
    let ready = 0, blocked = 0, lockedCount = 0;
    for (const emp of employees) {
      const existing = await d365.getListOptional(PAYROLL, { select: 'hr_hrpayrollid', optionalSelect: 'hr_locked', filter: `_hr_hremployee_value eq '${emp.hr_hremployeeid}' and hr_month eq ${month} and hr_year eq ${year}`, top: 1 });
      if (existing.data?.[0]?.hr_locked === 'true') { lockedCount++; continue; }
      const structure = await salaryStructure.getActiveStructure(d365, emp.hr_hremployeeid, asOf);
      if (!structure) { blocked++; warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, code: 'no_salary_structure', message: `Salary Structure not found for the payroll period (no revision effective on or before ${month}/${year}).` }); continue; }
      const att = await computeMonthFacts(emp.hr_hremployeeid, month, year, settings);
      for (const w of att.warnings) warnings.push({ employeeId: emp.hr_hremployeeid, employeeName: emp.hr_hremployee1, ...w });
      ready++;
    }
    if (!ptConfigured) warnings.push({ code: 'pt_missing', message: 'Professional Tax master has no slabs — the built-in fallback slab will be used.' });
    res.json({ month, year, ready, blocked, locked: lockedCount, checks: { salaryStructure: blocked === 0, professionalTax: ptConfigured }, warnings });
  } catch (err) { next(err); }
}
payrollRouter.post('/validate', requireAnyPermission('payroll.process'), validateGeneration);

// POST /remind-leave — HR reminds an employee to apply leave for absent days that
// have available balance but no approved request (the "Leave Not Applied" warning).
payrollRouter.post('/remind-leave', requireAnyPermission('payroll.process'), async (req, res, next) => {
  try {
    const employeeId = odGuid(req.body.employeeId);
    if (!employeeId) return res.status(400).json({ error: 'A valid employeeId is required.' });
    const emp = await d365.getByIdOptional(E.employee, employeeId, { select: 'hr_hremployee1,hr_email' });
    const monthLabel = req.body.month ? `${req.body.month}/${req.body.year || ''}` : 'the current month';
    try { notifyUser(employeeId, 'leave:reminder', { message: `Please apply leave for your absent days in ${monthLabel} — payroll is being processed.` }); } catch {}
    if (emp?.hr_email) await sendEmail(emp.hr_email, 'Please apply for leave', `<p>Hi ${emp.hr_hremployee1 || ''},</p><p>Our records show absent days in ${monthLabel} without an approved leave request. Please apply for leave so your attendance and payroll reflect it correctly.</p><p>Regards,<br/>CRMONCE HR Team</p>`, { employeeId, category: 'leave', meta: { type: 'leave_remind' } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
payrollRouter.post('/generate', requireAnyPermission('payroll.process'), generatePayroll);
payrollRouter.post('/process', requireAnyPermission('payroll.process'), generatePayroll);   // backward-compat alias

// Finalise a month for the Automation orchestrator: approve every DRAFT row,
// email its payslip PDF and notify the employee. Idempotent — rows already
// approved are not fetched (only DRAFT), so a retry only handles what's left.
async function finalizeMonth({ month, year, employeeIds } = {}) {
  const draft = toValue('hr_payroll_status', 'draft');
  const processed = toValue('hr_payroll_status', 'processed');
  const filters = [`hr_year eq ${odInt(year)}`, `hr_month eq ${odInt(month)}`, `hr_status eq ${draft}`];
  const validIds = [...new Set((Array.isArray(employeeIds) ? employeeIds : []).map(odGuid).filter(Boolean))];
  if (validIds.length) filters.push('(' + validIds.map(id => `_hr_hremployee_value eq '${id}'`).join(' or ') + ')');
  const { data } = await d365.getListResilient(PAYROLL, { select: BASE_SELECT, optionalSelect: OPT_SELECT, filter: filters.join(' and '), top: 2000 });
  let approved = 0, emailed = 0, emailFailed = 0, notified = 0, failed = 0, skippedDisabled = 0, skippedUnverified = 0;
  for (const payroll of data || []) {
    try {
      const empId = payroll._hr_hremployee_value;
      // Never auto-finalise a draft whose effective salary structure is now disabled, nor one
      // we could not verify — leave it a draft for HR (same gate the endpoints enforce). A
      // verification failure must NOT be finalised on a guess.
      const gate = await structureGate(empId, month, year);
      if (gate.unverified) { skippedUnverified++; continue; }
      if (gate.blocked) { skippedDisabled++; continue; }
      const employee = empId ? await d365.getByIdOptional(E.employee, empId, {
        select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_department,hr_designation,_hr_manager_value',
        optionalSelect: 'hr_pan,hr_aadhaar,hr_accountnumber,hr_ifsc,hr_bankname,hr_etimecode,hr_joiningdate,hr_uan,hr_pfnumber,hr_employeeid',
      }) : {};
      const mail = await emailPayslip({ payroll, employee });   // builds the PDF + sends
      await updateOpt(payroll.hr_hrpayrollid, {
        hr_status: processed, hr_approvedby: 'Payroll Automation', hr_approveddate: new Date().toISOString(),
        hr_emailsent: mail.success ? 'sent' : 'failed', hr_emailsenttime: mail.sentAt || '',
      });
      approved++; if (mail.success) emailed++; else emailFailed++;
      if (empId) { try { notifyUser(empId, 'payroll:processed', { month: `${month}/${year}` }); notified++; } catch {} }
    } catch (e) { failed++; global.logger?.warn?.(`[automation] finalise row ${payroll.hr_hrpayrollid}: ${e.message}`); }
  }
  return { approved, emailed, emailFailed, notified, failed, skippedDisabled, skippedUnverified };
}

// PATCH /:id/approve  — approve payroll → status 'processed' + email the payslip
payrollRouter.patch('/:id/approve', requireAnyPermission('payroll.process'), async (req, res, next) => {
  try {
    let payroll;
    try {
      payroll = await d365.getByIdResilient(PAYROLL, req.params.id, { select: BASE_SELECT, optionalSelect: OPT_SELECT });
    } catch (e) {
      if (e?.response?.status === 404) return res.status(404).json({ error: 'Payroll record not found.' });
      throw e;
    }
    if (!payroll || !payroll.hr_hrpayrollid) return res.status(404).json({ error: 'Payroll record not found.' });

    // State gate: approval is valid ONLY from Draft. An already-approved (processed) or
    // released (paid) row must not be re-approved (which would re-email a payslip / reset
    // the approval audit) → 409.
    const draft = toValue('hr_payroll_status', 'draft');
    const processed = toValue('hr_payroll_status', 'processed');
    const status = String(payroll.hr_status);
    if (status === String(processed)) return res.status(409).json({ error: 'This payroll is already approved.' });
    if (status === String(RELEASED_STATUS)) return res.status(409).json({ error: 'This payroll is already released and cannot be re-approved.' });
    if (status !== String(draft)) return res.status(409).json({ error: 'Only a draft payroll can be approved.' });

    const empId = payroll._hr_hremployee_value;

    // Never approve (and email) a row whose effective salary structure is now disabled —
    // that would push out a payslip built on a structure HR has excluded from payroll.
    // A verification failure fails CLOSED (503) so we never approve what we couldn't check.
    const gate = await structureGate(empId, payroll.hr_month, payroll.hr_year);
    if (gate.unverified) return res.status(503).json({ error: STRUCTURE_UNVERIFIED_MSG, code: gate.reason });
    if (gate.blocked) return res.status(409).json({ error: STRUCTURE_DISABLED_MSG, code: gate.reason });

    const employee = empId ? await d365.getByIdOptional(E.employee, empId, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_department,hr_designation,_hr_manager_value',
      optionalSelect: 'hr_pan,hr_aadhaar,hr_accountnumber,hr_ifsc,hr_bankname,hr_etimecode,hr_joiningdate,hr_uan,hr_pfnumber,hr_employeeid',
    }) : {};

    // Email the payslip (best-effort — never blocks approval).
    const mail = await emailPayslip({ payroll, employee });

    await updateOpt(req.params.id, {
      hr_status: processed,
      hr_approvedby: req.user?.name || req.user?.email || 'HR',
      hr_approveddate: new Date().toISOString(),
      hr_emailsent: mail.success ? 'sent' : 'failed',
      hr_emailsenttime: mail.sentAt || '',
    });
    if (empId) notifyUser(empId, 'payroll:processed', { month: `${payroll.hr_month}/${payroll.hr_year}` });
    try { activity.record({ category: 'Payroll', type: 'payroll_approved', title: 'Payroll Approved', name: req.user?.name, meta: `${req.user?.name || 'Admin'} approved payroll ${payroll.hr_month}/${payroll.hr_year}` }); } catch {}
    res.json({ message: `Payroll approved${mail.success ? ' and payslip emailed' : ' (payslip email failed — will retry)'}`, emailSent: mail.success });
  } catch (err) {
    console.error('[payroll/approve] FAILED:', err.message);
    res.status(err.status || 400).json({ error: err.message || 'Failed to approve payroll' });
  }
});

// PATCH /:id/lock  — lock a payroll row so it can never be regenerated (HR).
payrollRouter.patch('/:id/lock', requireAnyPermission('payroll.edit'), async (req, res, next) => {
  try {
    const p = await d365.getByIdOptional(PAYROLL, req.params.id, { select: 'hr_hrpayrollid,hr_month,hr_year', optionalSelect: 'hr_status' });
    await updateOpt(req.params.id, { hr_locked: 'true', hr_lockedby: req.user?.name || req.user?.email || 'HR', hr_lockeddate: new Date().toISOString() });
    try { activity.record({ category: 'Payroll', type: 'payroll_locked', title: 'Payroll Locked', name: req.user?.name, meta: `${req.user?.name || 'Admin'} locked payroll ${p.hr_month}/${p.hr_year}` }); } catch {}
    res.json({ message: 'Payroll locked — this month can no longer be regenerated.' });
  } catch (err) { res.status(err.status || 400).json({ error: err.message || 'Failed to lock payroll' }); }
});

// PATCH /:id/unlock  — unlock (Super Admin only).
payrollRouter.patch('/:id/unlock', requireRole('super_admin'), async (req, res, next) => {
  try {
    const p = await d365.getByIdOptional(PAYROLL, req.params.id, { select: 'hr_hrpayrollid,hr_month,hr_year' });
    await updateOpt(req.params.id, { hr_locked: 'false', hr_lockedby: '', hr_lockeddate: '' });
    try { activity.record({ category: 'Payroll', type: 'payroll_unlocked', title: 'Payroll Unlocked', name: req.user?.name, meta: `${req.user?.name || 'Admin'} unlocked payroll ${p.hr_month}/${p.hr_year}` }); } catch {}
    res.json({ message: 'Payroll unlocked.' });
  } catch (err) { res.status(err.status || 400).json({ error: err.message || 'Failed to unlock payroll' }); }
});

// POST /lock-month  — bulk-lock every APPROVED/PAID row for a month (HR).
payrollRouter.post('/lock-month', requireAnyPermission('payroll.edit'), async (req, res, next) => {
  try {
    const month = odInt(req.body.month), year = odInt(req.body.year);
    if (month === null || year === null) return res.status(400).json({ error: 'A valid month and year are required.' });
    const processed = toValue('hr_payroll_status', 'processed');
    const paid = toValue('hr_payroll_status', 'paid');
    const { data } = await d365.getListOptional(PAYROLL, {
      select: 'hr_hrpayrollid,hr_status', optionalSelect: 'hr_locked',
      filter: `hr_month eq ${month} and hr_year eq ${year} and (hr_status eq ${processed} or hr_status eq ${paid})`,
    });
    let n = 0;
    for (const r of data || []) {
      if (r.hr_locked === 'true') continue;
      await updateOpt(r.hr_hrpayrollid, { hr_locked: 'true', hr_lockedby: req.user?.name || 'HR', hr_lockeddate: new Date().toISOString() });
      n++;
    }
    try { activity.record({ category: 'Payroll', type: 'payroll_locked', title: 'Payroll Month Locked', name: req.user?.name, meta: `${req.user?.name || 'Admin'} locked ${n} payroll rows for ${month}/${year}` }); } catch {}
    res.json({ message: `Locked ${n} payroll record(s) for ${month}/${year}.`, locked: n });
  } catch (err) { res.status(err.status || 400).json({ error: err.message || 'Failed to lock month' }); }
});

// POST /release-month  — bulk-release EVERY APPROVED (processed) row for a month → 'paid' (HR).
// Only 'processed' rows are released; DRAFT rows are never released (they must be approved first),
// and already-released ('paid') rows are left unchanged. Returns how many were released + skipped.
payrollRouter.post('/release-month', requireAnyPermission('payroll.process'), async (req, res, next) => {
  try {
    const month = odInt(req.body.month), year = odInt(req.body.year);
    if (month === null || year === null || month < 1 || month > 12) return res.status(400).json({ error: 'A valid month (1-12) and year are required.' });
    const processed = toValue('hr_payroll_status', 'processed');
    const draft = toValue('hr_payroll_status', 'draft');
    const paid = RELEASED_STATUS;
    // Fetch EVERY row for the month — a Dataverse page caps at 5,000 rows, so follow the
    // @odata.nextLink cursor (getAll) instead of taking only the first page. All columns
    // here are base columns, so getAll (no optional-select retry) is safe.
    const { data } = await d365.getAll(PAYROLL, {
      select: 'hr_hrpayrollid,hr_status,hr_month,hr_year,_hr_hremployee_value',
      filter: `hr_month eq ${month} and hr_year eq ${year}`,
    }, RELEASE_MONTH_CAP);

    let released = 0, skippedDrafts = 0, alreadyPaid = 0, skippedDisabled = 0, failed = 0;
    const failures = [];   // { id, reason } — payroll id (a GUID) only, no names/amounts/emails
    const releasedBy = req.user?.name || req.user?.email || 'HR';
    for (const r of data || []) {
      // Process each row INDEPENDENTLY — one bad row never aborts the batch.
      if (String(r.hr_status) === String(draft)) { skippedDrafts++; continue; }       // never release a draft
      if (String(r.hr_status) === String(paid)) { alreadyPaid++; continue; }          // retry-safe: already released, no re-notify
      if (String(r.hr_status) !== String(processed)) continue;                         // other states → leave as-is
      // Same safety rule as the single-row release: never release against a disabled
      // structure, and never release a row we could not verify. A verification failure is
      // counted as FAILED (not released), recorded, and the batch continues with the rest.
      let gate;
      try { gate = await structureGate(r._hr_hremployee_value, month, year); }
      catch { gate = { blocked: true, reason: 'structure_unverified', unverified: true }; }
      if (gate.unverified) { failed++; failures.push({ id: r.hr_hrpayrollid, reason: gate.reason }); continue; }
      if (gate.blocked) { skippedDisabled++; failures.push({ id: r.hr_hrpayrollid, reason: gate.reason }); continue; }
      try {
        await updateOpt(r.hr_hrpayrollid, { hr_status: RELEASED_STATUS, hr_releasedby: releasedBy, hr_releaseddate: new Date().toISOString() });
        released++;
        // Notify ONLY on a successful status flip (and only here, never on a retry's
        // already-paid rows) — so re-running the release never re-notifies an employee.
        if (r._hr_hremployee_value) { try { notifyUser(r._hr_hremployee_value, 'payroll:processed', { month: `${month}/${year}` }); } catch {} }
      } catch (e) {
        failed++;
        failures.push({ id: r.hr_hrpayrollid, reason: 'update_failed' });
        global.logger?.warn?.(`[payroll/release-month] row ${r.hr_hrpayrollid} failed: ${e.message}`);
      }
    }
    try { activity.record({ category: 'Payroll', type: 'payroll_released', title: 'Payroll Month Released', name: req.user?.name, meta: `${releasedBy} released ${released}/${released + failed + skippedDisabled} approved payroll row(s) for ${month}/${year} — ${skippedDrafts} draft(s), ${alreadyPaid} already-paid skipped; ${skippedDisabled} disabled-structure, ${failed} failed` }); } catch {}
    const parts = [];
    if (skippedDrafts) parts.push(`${skippedDrafts} draft(s) skipped (approve them first)`);
    if (alreadyPaid) parts.push(`${alreadyPaid} already released`);
    if (skippedDisabled) parts.push(`${skippedDisabled} skipped (salary structure disabled)`);
    if (failed) parts.push(`${failed} failed (see details)`);
    res.json({
      message: `Released ${released} approved payroll record(s) for ${month}/${year}.${parts.length ? ' ' + parts.join('; ') + '.' : ''}`,
      released, skippedDrafts, alreadyPaid, skippedDisabled, failed,
      failures: failures.slice(0, 100),   // bounded; ids only, never sensitive data
    });
  } catch (err) { res.status(err.status || 400).json({ error: err.message || 'Failed to release month' }); }
});

// PATCH /:id/release  — release an APPROVED payroll → status 'paid'. Only a row currently
// in 'processed' (Approved) may be released: a draft or an already-paid row → 409. The row's
// effective salary structure must not be disabled (same rule as the bulk release).
payrollRouter.patch('/:id/release', requireAnyPermission('payroll.process'), async (req, res, next) => {
  try {
    let p;
    try {
      p = await d365.getByIdOptional(PAYROLL, req.params.id, { select: 'hr_hrpayrollid,hr_month,hr_year,_hr_hremployee_value', optionalSelect: 'hr_status' });
    } catch (e) {
      if (e?.response?.status === 404) return res.status(404).json({ error: 'Payroll record not found.' });
      throw e;
    }
    if (!p || !p.hr_hrpayrollid) return res.status(404).json({ error: 'Payroll record not found.' });

    // State gate: release is valid ONLY from Approved (processed).
    const processed = toValue('hr_payroll_status', 'processed');
    const status = String(p.hr_status);
    if (status === String(RELEASED_STATUS)) return res.status(409).json({ error: 'This payroll is already released.' });
    if (status !== String(processed)) return res.status(409).json({ error: 'Only an approved payroll can be released. Approve it first.' });

    // Salary-structure gate: never release against a disabled structure (no stale fall-back),
    // and fail CLOSED (503) if we could not verify the structure at all.
    const gate = await structureGate(p._hr_hremployee_value, p.hr_month, p.hr_year);
    if (gate.unverified) return res.status(503).json({ error: STRUCTURE_UNVERIFIED_MSG, code: gate.reason });
    if (gate.blocked) return res.status(409).json({ error: STRUCTURE_DISABLED_MSG, code: gate.reason });

    await updateOpt(req.params.id, {
      hr_status: RELEASED_STATUS,
      hr_releasedby: req.user?.name || req.user?.email || 'HR',
      hr_releaseddate: new Date().toISOString(),
    });
    // Releasing is what makes the payslip visible to the employee — tell them.
    if (p._hr_hremployee_value) { try { notifyUser(p._hr_hremployee_value, 'payroll:processed', { month: `${p.hr_month}/${p.hr_year}` }); } catch {} }
    try { activity.record({ category: 'Payroll', type: 'payroll_released', title: 'Payroll Released', name: req.user?.name, meta: `${req.user?.name || 'HR'} released payroll ${p.hr_month}/${p.hr_year}` }); } catch {}
    res.json({ message: 'Payroll released' });
  } catch (err) {
    console.error('[payroll/release] FAILED:', err.message);
    res.status(err.status || 400).json({ error: err.message || 'Failed to release payroll' });
  }
});

// GET /dashboard  — aggregated payroll analytics (HR). Filters: year, month,
// department, employeeId. Powers cards, charts and the status pipeline.
payrollRouter.get('/dashboard', requireAnyPermission('payroll.view'), async (req, res, next) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const filters = {
      month: req.query.month ? Number(req.query.month) : undefined,
      department: req.query.department || undefined,
      employeeId: req.query.employeeId || undefined,
    };

    // Employees (active) — for the total count + department map.
    const { data: emps } = await d365.getList(E.employee, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_department',
      filter: `hr_status eq ${toValue('hr_employee_status', 'active')}`, top: 5000,
    });
    const employees = (emps || []).map(e => ({ id: e.hr_hremployeeid, department: e.hr_department || 'Unassigned', name: e.hr_hremployee1 }));
    const deptOf = new Map(employees.map(e => [e.id, e.department]));

    // Payroll rows for the whole year (trends need all 12 months).
    const pr = await d365.getListResilient(PAYROLL, {
      select: BASE_SELECT, optionalSelect: OPT_SELECT, filter: `hr_year eq ${year}`, top: 5000,
    });
    const rows = (pr.data || []).map(r => ({
      month: r.hr_month, gross: r.hr_gross, net: r.hr_netpay, lop: r.hr_lop, advance: r.hr_advance,
      status: toLabel('hr_payroll_status', r.hr_status), locked: r.hr_locked === 'true',
      employeeId: r._hr_hremployee_value, department: deptOf.get(r._hr_hremployee_value),
    }));

    // Approved leaves in the year → month/days for the Leave Trend.
    let leaves = [];
    try {
      const { data } = await d365.getListOptional(E.leave, {
        select: 'hr_days,hr_fromdate,hr_todate,hr_status,_hr_hremployee_value',
        optionalSelect: 'hr_halfday',   // half-day → 0.5
        filter: `hr_status eq ${toValue('hr_leave_status', 'approved')}`, top: 5000,
      });
      leaves = (data || [])
        .filter(l => String(l.hr_fromdate || '').slice(0, 4) === String(year))
        .map(l => ({ month: Number(String(l.hr_fromdate).slice(5, 7)) || 0, days: Number(resolveDays(l.hr_days, l.hr_fromdate, l.hr_todate, l.hr_halfday)) || 0, employeeId: l._hr_hremployee_value, department: deptOf.get(l._hr_hremployee_value) }));
    } catch { /* leave trend is best-effort */ }

    res.json({ year, filters, ...payrollDashboard.aggregate({ rows, employees, leaves, filters }) });
  } catch (err) {
    console.error('[payroll/dashboard] FAILED:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to load payroll dashboard' });
  }
});

// GET /reports/:type  — Excel reports (HR). type ∈ payroll-register, salary-register,
// attendance-register, employee-master, bank-transfer. ?year=&month=
payrollRouter.get('/reports/:type', requireAnyPermission('payroll.export'), async (req, res, next) => {
  try {
    const y = Number(req.query.year) || undefined;
    const m = Number(req.query.month) || undefined;
    const wb = await buildReport(req.params.type, { year: y, month: m });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // Filename identifies the exact period so July and August downloads are never confused.
    const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const period = (m && MONTHS[m]) ? `${MONTHS[m]}_${y || ''}` : (y ? String(y) : 'all');
    res.setHeader('Content-Disposition', `attachment; filename=${req.params.type}_${period}.xlsx`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) { res.status(err.status || 500).json({ error: err.message || 'Failed to generate report' }); }
});

// GET /:id/payslip  — download the payslip PDF (shared generator)
payrollRouter.get('/:id/payslip', requireAnyPermission('payroll.view', 'payslip.view'), async (req, res, next) => {
  try {
    const payroll = await d365.getByIdResilient(PAYROLL, req.params.id, { select: BASE_SELECT, optionalSelect: OPT_SELECT });
    if (req.user.role === 'employee' && payroll._hr_hremployee_value !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (req.user.role === 'employee' && !isReleased(payroll)) {
      return res.status(403).json({ error: 'This payslip has not been released yet.' });
    }
    const empId = payroll._hr_hremployee_value;
    const employee = empId ? await d365.getByIdOptional(E.employee, empId, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_department,hr_designation,_hr_manager_value',
      optionalSelect: 'hr_pan,hr_aadhaar,hr_accountnumber,hr_ifsc,hr_bankname,hr_etimecode,hr_joiningdate,hr_uan,hr_pfnumber,hr_employeeid',
    }) : {};

    const pdf = await buildPayslipPdf({ payroll, employee });
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fname = `Payslip_${String(employee.hr_hremployee1 || 'Employee').replace(/\s+/g, '_')}_${months[(payroll.hr_month || 1) - 1]}_${payroll.hr_year}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${fname}`);
    res.end(pdf);
  } catch (err) { next(err); }
});

// Load a payroll row + its employee (with the 403 self-scope check). Shared by the
// payslip-data and email endpoints.
async function loadPayrollWithEmployee(id, user) {
  const payroll = await d365.getByIdResilient(PAYROLL, id, { select: BASE_SELECT, optionalSelect: OPT_SELECT });
  if (user.role === 'employee' && payroll._hr_hremployee_value !== user.id) { const e = new Error('Access denied'); e.status = 403; throw e; }
  if (user.role === 'employee' && !isReleased(payroll)) { const e = new Error('This payslip has not been released yet.'); e.status = 403; throw e; }
  const empId = payroll._hr_hremployee_value;
  const employee = empId ? await d365.getByIdOptional(E.employee, empId, {
    select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_department,hr_designation,_hr_manager_value',
    optionalSelect: 'hr_pan,hr_aadhaar,hr_accountnumber,hr_ifsc,hr_bankname,hr_etimecode,hr_joiningdate,hr_uan,hr_pfnumber,hr_employeeid',
  }) : {};
  return { payroll, employee };
}

// GET /:id/payslip-data  — structured payslip for the responsive on-screen view.
payrollRouter.get('/:id/payslip-data', requireAnyPermission('payroll.view', 'payslip.view'), async (req, res, next) => {
  try {
    const { payroll, employee } = await loadPayrollWithEmployee(req.params.id, req.user);
    res.json(await payslipModel({ payroll, employee }));
  } catch (err) { res.status(err.status || 500).json({ error: err.message || 'Failed to load payslip' }); }
});

// POST /:id/email  — email the payslip PDF to the employee (self or HR). The same
// document as the download, reusing the approval-email service.
payrollRouter.post('/:id/email', requireAnyPermission('payroll.view', 'payslip.view'), async (req, res, next) => {
  try {
    const { payroll, employee } = await loadPayrollWithEmployee(req.params.id, req.user);
    if (!employee?.hr_email) return res.status(400).json({ error: 'This employee has no email address on file.' });
    const mail = await emailPayslip({ payroll, employee });
    try { activity.record({ category: 'Payroll', type: 'payslip_emailed', title: 'Payslip Emailed', name: req.user?.name, meta: `Payslip ${payroll.hr_month}/${payroll.hr_year} emailed to ${employee.hr_hremployee1 || 'employee'}` }); } catch {}
    res.json({ success: !!mail.success, message: mail.success ? `Payslip emailed to ${employee.hr_email}` : 'Payslip email failed — please retry.' });
  } catch (err) { res.status(err.status || 500).json({ error: err.message || 'Failed to email payslip' }); }
});

module.exports = payrollRouter;
module.exports.runGeneration = runGeneration;    // reused by the Automation orchestrator
module.exports.finalizeMonth = finalizeMonth;
module.exports.computeMonthFacts = computeMonthFacts;   // exported for unit tests (attendance → payable/LOP)
module.exports.parseEmployeeIds = parseEmployeeIds;     // shared with the automation routes (same validation)
