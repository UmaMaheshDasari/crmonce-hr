/**
 * READ-ONLY diagnostic: why is a named allowance (e.g. Bonus) missing from a generated payroll?
 *
 * It reads (never writes) the employee's Salary Structure revisions and the payroll row for a
 * given month/year, selects the revision exactly as runGeneration does (latest revision whose
 * Effective From is on/before the month-END), and reports where the allowance is / isn't:
 *   NO_APPLICABLE_REVISION | BONUS_ON_NEWER_REVISION_NOT_EFFECTIVE |
 *   BONUS_ABSENT_FROM_APPLICABLE_REVISION | NO_PAYROLL_ROW | OK_BONUS_PRESENT_IN_SNAPSHOT |
 *   STALE_SNAPSHOT_REGENERATE | LOCKED_OR_FINALIZED
 *
 * Usage (run from the backend/ directory so ../.env resolves):
 *   node scripts/diagnose-named-allowance.js <employeeIdOrGuid> <month> <year> [allowanceName]
 * Examples:
 *   node scripts/diagnose-named-allowance.js EMP1039 11 2026
 *   node scripts/diagnose-named-allowance.js 11111111-1111-1111-1111-111111111111 12 2026 Bonus
 *
 * Safety: performs ONLY GET requests; d365.create/update/delete are hard-blocked at runtime
 * below. It prints no tokens/secrets and only the structure/payroll fields needed for the
 * diagnosis (no bank/personal data is read).
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const d365 = require('../src/services/d365.service');
const salary = require('../src/services/salary-structure.service');

// ── Hard read-only guard: block every write method, even if called indirectly. ──
for (const m of ['create', 'update', 'delete', 'createAll', 'executeBatch', 'patch', 'post']) {
  if (typeof d365[m] === 'function') d365[m] = async () => { throw new Error(`READ-ONLY diagnostic: ${m}() is blocked`); };
}

const E = d365.constructor.entities;
const pad2 = (n) => String(n).padStart(2, '0');
const isGuid = (s) => /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(s || ''));
const esc = (s) => String(s).replace(/'/g, "''");
const names = (list) => (Array.isArray(list) ? list.map((a) => `${a.name}=${a.amount}${a.month || a.year ? ` (only ${a.month || '?'}/${a.year || '?'})` : ''}`).join(', ') || '(none)' : '(none)');
const hasBonus = (list, name) => Array.isArray(list) && list.some((a) => a && a.amount > 0 && (!name || String(a.name).toLowerCase() === String(name).toLowerCase()));

async function main() {
  const [idArg, monthArg, yearArg, nameArg] = process.argv.slice(2);
  const month = Number(monthArg); const year = Number(yearArg);
  if (!idArg || !(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) {
    console.error('Usage: node scripts/diagnose-named-allowance.js <employeeIdOrGuid> <month 1-12> <year> [allowanceName]');
    process.exit(2);
  }

  // 1) Resolve the employee GUID (accept a GUID directly, or an Employee ID like EMP1039).
  let empGuid = null; let empName = ''; let empCode = '';
  if (isGuid(idArg)) {
    empGuid = idArg;
    try {
      const { data } = await d365.getList(E.employee, { select: 'hr_hremployeeid,hr_hremployee1,hr_employeeid', filter: `hr_hremployeeid eq '${esc(idArg)}'`, top: 1 });
      if (data && data[0]) { empName = data[0].hr_hremployee1 || ''; empCode = data[0].hr_employeeid || ''; }
    } catch (_) { /* name is cosmetic */ }
  } else {
    const { data } = await d365.getList(E.employee, { select: 'hr_hremployeeid,hr_hremployee1,hr_employeeid', filter: `hr_employeeid eq '${esc(idArg)}'`, top: 1 });
    if (!data || !data[0]) { console.error(`No employee found with Employee ID '${idArg}'.`); process.exit(1); }
    empGuid = data[0].hr_hremployeeid; empName = data[0].hr_hremployee1 || ''; empCode = data[0].hr_employeeid || '';
  }

  const asOf = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`;   // month end — same rule as runGeneration
  console.log('\n=== Named-allowance diagnosis (READ-ONLY) ===');
  console.log(`Employee : ${empName || '(unknown)'}  ${empCode ? `[${empCode}]` : ''}`);
  console.log(`Period   : ${pad2(month)}/${year}  (effective-date cutoff asOf = ${asOf})`);
  if (nameArg) console.log(`Checking : allowance name "${nameArg}"`);

  // 2) All Salary Structure revisions (newest first), with custom allowances.
  const { data: rows } = await d365.getListOptional(E.salaryStructure, {
    select: salary.SELECT, optionalSelect: salary.OPTIONAL_SELECT,
    filter: `hr_employeeid eq '${esc(empGuid)}'`, orderby: 'hr_effectivefrom desc,createdon desc', top: 50,
  });
  const revisions = (rows || []).map(salary.shape);
  console.log(`\nSalary Structure revisions (${revisions.length}):`);
  for (const r of revisions) {
    const sel = (r.effectiveFrom || '') <= asOf ? '' : '  [after period — NOT effective]';
    console.log(`  - ${r.effectiveFrom}  id=${r.id}  status=${r.status}  allowances: ${names(r.customAllowances)}${sel}`);
  }

  // 3) The revision runGeneration would select for this period: latest with effectiveFrom <= asOf.
  const selected = revisions.find((r) => (r.effectiveFrom || '') <= asOf) || null;
  const newerWithBonus = revisions.find((r) => (r.effectiveFrom || '') > asOf && hasBonus(r.customAllowances, nameArg)) || null;
  console.log(`\nSelected revision for ${pad2(month)}/${year}: ${selected ? `${selected.effectiveFrom} (id=${selected.id})` : 'NONE'}`);

  // 4) The payroll row for this period, if any.
  const { data: prows } = await d365.getListOptional(E.payroll, {
    select: 'hr_hrpayrollid,hr_month,hr_year,hr_status,hr_processeddate,hr_basic,hr_allowances,hr_netpay,_hr_hremployee_value',
    optionalSelect: 'hr_gross,hr_allowancesjson,hr_locked',
    filter: `_hr_hremployee_value eq '${esc(empGuid)}' and hr_month eq ${month} and hr_year eq ${year}`, top: 1,
  });
  const payroll = (prows && prows[0]) || null;
  let snapshot = [];
  if (payroll && payroll.hr_allowancesjson) { try { snapshot = JSON.parse(payroll.hr_allowancesjson) || []; } catch (_) { snapshot = []; } }
  if (payroll) {
    console.log(`\nPayroll row: id=${payroll.hr_hrpayrollid}  status=${payroll.hr_status}  locked=${payroll.hr_locked || 'false'}`);
    console.log(`  processedDate=${payroll.hr_processeddate || '(none)'}  gross=${payroll.hr_gross ?? '(n/a)'}`);
    console.log(`  snapshot hr_allowancesjson: ${names(snapshot)}`);
  } else {
    console.log('\nPayroll row: NONE for this period.');
  }

  // 5) Verdict.
  const structBonus = selected && hasBonus(selected.customAllowances, nameArg);
  const snapBonus = hasBonus(snapshot, nameArg);
  const finalized = payroll && (payroll.hr_locked === 'true' || ['processed', 'paid'].includes(String(payroll.hr_status)) || [123140001, 123140002].includes(Number(payroll.hr_status)));
  let verdict, advice;
  if (!selected) { verdict = 'NO_APPLICABLE_REVISION'; advice = 'No Salary Structure revision is effective on/before the period. Add/adjust a revision effective on or before the month end.'; }
  else if (!structBonus && newerWithBonus) { verdict = 'BONUS_ON_NEWER_REVISION_NOT_EFFECTIVE'; advice = `The allowance is on a later revision (${newerWithBonus.effectiveFrom}) that is NOT effective for ${pad2(month)}/${year}. Put it on the revision effective for this month, or generate the month the newer revision covers.`; }
  else if (!structBonus) { verdict = 'BONUS_ABSENT_FROM_APPLICABLE_REVISION'; advice = 'The applicable revision has no such allowance. Add it to that revision (note: Company Settings → Default Allowances only SEEDS the form; the amount must be on the employee structure).'; }
  else if (!payroll) { verdict = 'NO_PAYROLL_ROW'; advice = 'The structure has the allowance but no payroll exists yet for this period — generate payroll for this month.'; }
  else if (snapBonus) { verdict = 'OK_BONUS_PRESENT_IN_SNAPSHOT'; advice = 'The allowance IS in the payroll snapshot — it should render on the payslip. If it does not, the issue is in the payslip READ/display, not generation.'; }
  else if (finalized) { verdict = 'LOCKED_OR_FINALIZED'; advice = 'The structure has the allowance but the payroll row is locked/approved/released, so it was not (and cannot be) regenerated. It stays immutable by design.'; }
  else { verdict = 'STALE_SNAPSHOT_REGENERATE'; advice = `The structure has the allowance but the DRAFT payroll snapshot does not — it was generated before the allowance was saved. Re-generate this draft month.${payroll.hr_processeddate && selected ? '' : ''}`; }

  console.log(`\nVERDICT: ${verdict}`);
  console.log(`DETAIL : structure(selected) hasBonus=${!!structBonus}  payrollSnapshot hasBonus=${snapBonus}  payrollFinalized=${!!finalized}`);
  console.log(`NEXT   : ${advice}`);
  console.log('\n(READ-ONLY: no data was changed; no payroll was generated.)\n');
}

main().catch((e) => { console.error('Diagnostic failed:', e.response?.data?.error?.message || e.message); process.exit(1); });
