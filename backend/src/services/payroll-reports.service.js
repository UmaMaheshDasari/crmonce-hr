/**
 * Payroll / HR Excel reports (exceljs). Each builder returns an ExcelJS.Workbook:
 *   payroll-register   — every payroll row for the year (earnings/deductions/net)
 *   salary-register    — employee salary structure (CTC)
 *   attendance-register— present/absent/working days per payroll row
 *   employee-master    — full employee master (identity + bank + personal)
 *   bank-transfer      — net pay + bank details for disbursement
 *
 * Data is read from Dataverse; identity/bank columns are optional (degrade if not
 * yet provisioned). Company header comes from Company Settings (never hardcoded).
 */
const ExcelJS = require('exceljs');
const d365 = require('./d365.service');
const companySvc = require('./company.service');
const salaryStructureSvc = require('./salary-structure.service');
const { istDateStr } = require('./time.util');
const { experienceRow, EXPERIENCE_COLUMNS } = require('./experience.util');

const E = d365.constructor.entities;
const PAYROLL = E.payroll;
const MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STATUS = { 123140000: 'Draft', draft: 'Draft', processed: 'Approved', paid: 'Released' };
const statusLabel = (s) => STATUS[s] || (s ? String(s) : '—');
const nameOf = (r) => r['_hr_hremployee_value@OData.Community.Display.V1.FormattedValue'] || '—';

// Gross for a payroll row (stored hr_gross, or Basic+Allowances when the column predates hr_gross).
const grossOf = (r) => (r.hr_gross != null ? Number(r.hr_gross) : (Number(r.hr_basic) || 0) + (Number(r.hr_allowances) || 0));
// TOTAL deductions for the sheet = Gross − Net. hr_deductions stores ONLY the "Other" bucket
// (the engine keeps PF/PT/TDS/LOP/hour-shortage/advance in their own columns), so reading
// hr_deductions understates real deductions to ₹0 for anyone with PF/PT/LOP. Gross − Net is the
// authoritative total and keeps the sheet self-consistent (Net = Gross − Deductions).
const totalDeductionsOf = (r) => Math.max(0, Math.round(grossOf(r) - (Number(r.hr_netpay) || 0)));

function styleHeader(ws) {
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E8FB' } }; });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
}
function autoWidth(ws) {
  ws.columns.forEach((col) => {
    let max = col.header ? String(col.header).length : 10;
    col.eachCell({ includeEmpty: false }, (cell) => { const l = cell.value != null ? String(cell.value).length : 0; if (l > max) max = l; });
    col.width = Math.min(Math.max(max + 2, 10), 48);
  });
}
async function titledSheet(wb, name, company, subtitle) {
  const ws = wb.addWorksheet(name);
  return ws;
}

// Build ONE worksheet per unique (Year, Month) from payroll-style rows (each carrying the
// stored hr_month/hr_year). Shared by the Payroll Register, Attendance Register and Bank
// Transfer exports so the month/year splitting lives in ONE place (no duplicated logic).
//   • `columns`  — the report's existing ExcelJS column set (unchanged).
//   • `shapeRow` — the report's existing row mapping (unchanged); grouping never alters values.
//   • `emptyName`— the single sheet created when there are NO rows (preserves prior behaviour).
// Sheets are named "<Mon> <Year>" (e.g. "Aug 2026", always ≤31 chars / valid), ordered
// chronologically (Year asc, then Month asc — never alphabetical), each containing ONLY its
// own rows in the fetched order. Rows with a missing/invalid Month or Year are NEVER merged
// into a month — they go to a clearly-named "Unassigned" sheet.
function buildMonthlySheets(wb, rows, columns, shapeRow, emptyName) {
  const buildSheet = (name, groupRows) => {
    const ws = wb.addWorksheet(name);
    ws.columns = columns;
    for (const r of groupRows) ws.addRow(shapeRow(r));
    styleHeader(ws); autoWidth(ws);
    return ws;
  };
  const validMonth = (m) => Number.isInteger(m) && m >= 1 && m <= 12;
  const groups = new Map();   // "YYYY-MM" → { y, m, rows }
  const unassigned = [];
  for (const r of rows || []) {
    const y = Number(r.hr_year), m = Number(r.hr_month);
    if (!Number.isFinite(y) || y <= 0 || !validMonth(m)) { unassigned.push(r); continue; }
    const key = `${y}-${String(m).padStart(2, '0')}`;
    if (!groups.has(key)) groups.set(key, { y, m, rows: [] });
    groups.get(key).rows.push(r);
  }
  const ordered = [...groups.values()].sort((a, b) => a.y - b.y || a.m - b.m);
  if (!ordered.length && !unassigned.length) { buildSheet(emptyName, []); return; }   // no records → single empty sheet
  for (const g of ordered) buildSheet(`${MONTHS[g.m]} ${g.y}`, g.rows);
  if (unassigned.length) {
    buildSheet('Unassigned', unassigned);
    (global.logger || console).warn?.(`[${emptyName}] ${unassigned.length} row(s) had a missing/invalid Month or Year → "Unassigned" sheet.`);
  }
}

// Employee ID (EMP1039) = the eTime business ID — never the GUID.
const empId = (e) => e?.hr_employeeid || e?.hr_employeecode || e?.hr_etimecode || '';
const empCode = (e) => e?.hr_etimecode || '';   // device Empcode (40)

async function fetchEmployees() {
  const res = await d365.getListOptional(E.employee, {
    // Salary is NEVER read from the Employee record — the Salary Structure is the
    // single source of truth (see activeStructureMap + the salary-register builder).
    select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_phone,hr_department,hr_designation,hr_status,hr_joiningdate,hr_etimecode',
    optionalSelect: 'hr_employeeid,hr_employeecode,hr_pan,hr_aadhaar,hr_uan,hr_pfnumber,hr_bloodgroup,hr_emergencycontact,hr_emergencyphone,hr_bankname,hr_accountholder,hr_accountnumber,hr_ifsc,hr_branch',
    top: 5000, orderby: 'hr_hremployee1 asc',
  });
  return res.data || [];
}
// GUID → { id, code } map (for payroll-row reports that only carry the lookup value).
async function empInfoMap() {
  const emps = await fetchEmployees();
  return new Map(emps.map((e) => [e.hr_hremployeeid, { id: empId(e), code: empCode(e) }]));
}
// Payroll rows for a period. Scope by BOTH hr_year and hr_month at the QUERY so a report can
// never mix months: an August export asks the database for August only. hr_month/hr_year are
// integer columns; month/year are coerced to integers (never interpolated as raw strings).
async function fetchPayroll(year, month) {
  const y = Number.isFinite(Number(year)) && year ? Math.trunc(Number(year)) : null;
  const m = Number.isFinite(Number(month)) && month ? Math.trunc(Number(month)) : null;
  const clauses = [];
  if (y !== null) clauses.push(`hr_year eq ${y}`);
  if (m !== null) clauses.push(`hr_month eq ${m}`);
  const res = await d365.getListOptional(PAYROLL, {
    select: 'hr_hrpayrollid,hr_month,hr_year,hr_basic,hr_allowances,hr_deductions,hr_netpay,hr_status,_hr_hremployee_value',
    optionalSelect: 'hr_gross,hr_overtime,hr_lop,hr_hourdeduction,hr_presentdays,hr_absentdays,hr_workingdays,hr_paydays,hr_approvedby,hr_releasedby,hr_attendancecalc',
    filter: clauses.length ? clauses.join(' and ') : undefined,
    orderby: 'hr_year desc,hr_month desc', top: 5000,
  });
  // Belt-and-suspenders: even if a caller ever passes an unfiltered list, never emit another
  // month's rows when a month was requested.
  const rows = res.data || [];
  return m !== null ? rows.filter((r) => Number(r.hr_month) === m) : rows;
}

// employeeGuid → shaped active Salary Structure, effective as of `asOf`. ONE query
// for the whole company (not one per employee). Mirrors getActiveStructure's rule:
// the latest active revision effective on/before asOf, else the latest active revision.
async function activeStructureMap(asOf) {
  const res = await d365.getListOptional(E.salaryStructure, {
    select: salaryStructureSvc.SELECT,
    filter: `hr_status eq 'active'`,
    orderby: 'hr_effectivefrom desc,createdon desc', top: 5000,
  });
  const cut = String(asOf || '').slice(0, 10);
  const byEmp = new Map();   // employeeGuid → rows[] (already newest-first)
  for (const row of res.data || []) {
    const eid = row.hr_employeeid;
    if (!eid) continue;
    if (!byEmp.has(eid)) byEmp.set(eid, []);
    byEmp.get(eid).push(row);
  }
  const out = new Map();
  for (const [eid, list] of byEmp) {
    const effective = cut ? list.find((r) => (r.hr_effectivefrom || '').slice(0, 10) <= cut) : null;
    out.set(eid, salaryStructureSvc.shape(effective || list[0]));
  }
  return out;
}

async function buildReport(type, { year, month } = {}) {
  const company = await companySvc.getCompany();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CRMONCE HRMS';

  if (type === 'payroll-register') {
    const [rows, ids] = await Promise.all([fetchPayroll(year, month), empInfoMap()]);
    // Column set + row shaping are IDENTICAL for every sheet — only the grouping differs.
    // (Payroll values/calculations are untouched; this is purely export organisation.)
    const COLUMNS = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'emp', width: 24 }, { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 }, { header: 'Basic', key: 'basic', width: 12 },
      { header: 'Allowances', key: 'allow', width: 12 }, { header: 'Overtime', key: 'ot', width: 10 },
      { header: 'Gross', key: 'gross', width: 12 }, { header: 'Deductions', key: 'ded', width: 12 },
      { header: 'Net Pay', key: 'net', width: 12 }, { header: 'Status', key: 'status', width: 12 },
    ];
    const shapeRow = (r) => ({
      eid: ids.get(r._hr_hremployee_value)?.id || '—', emp: nameOf(r), month: MONTHS[r.hr_month] || r.hr_month, year: r.hr_year,
      basic: r.hr_basic || 0, allow: r.hr_allowances || 0, ot: r.hr_overtime || 0,
      gross: grossOf(r),
      // TOTAL deductions (PF+PT+TDS+LOP+hour-shortage+advance+other) = Gross − Net, NOT the
      // hr_deductions "Other" bucket which is ₹0 for most employees.
      ded: totalDeductionsOf(r), net: r.hr_netpay || 0, status: statusLabel(r.hr_status),
    });
    buildMonthlySheets(wb, rows, COLUMNS, shapeRow, 'Payroll Register');   // one sheet per Month+Year
  }

  else if (type === 'salary-register') {
    // Basic / Allowances / Deductions / Gross / Net come from the employee's active
    // Salary Structure (the single source of truth) — NEVER the Employee record.
    // asOf = end of the requested month, else today, so the register reflects the
    // revision in force for that period.
    const asOf = (year && month)
      ? `${year}-${String(month).padStart(2, '0')}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`
      : new Date().toISOString().slice(0, 10);
    const [emps, structures] = await Promise.all([fetchEmployees(), activeStructureMap(asOf)]);
    const ws = await titledSheet(wb, 'Salary Register', company);
    ws.columns = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'name', width: 24 }, { header: 'Department', key: 'dept', width: 16 },
      { header: 'Designation', key: 'desig', width: 18 }, { header: 'Basic', key: 'basic', width: 12 },
      { header: 'Allowances', key: 'allow', width: 12 }, { header: 'Deductions', key: 'ded', width: 12 },
      { header: 'Gross', key: 'gross', width: 12 }, { header: 'Net Pay', key: 'net', width: 14 },
    ];
    for (const e of emps) {
      const base = { eid: empId(e) || '—', name: e.hr_hremployee1, dept: e.hr_department || '—', desig: e.hr_designation || '—' };
      const s = structures.get(e.hr_hremployeeid);
      if (s) {
        const allow = s.hra + s.special + s.medical + s.conveyance + s.otherAllowance;
        ws.addRow({ ...base, basic: s.basic, allow, ded: s.totalDeductions, gross: s.gross, net: s.netSalary });
      } else {
        // Flag clearly — no misleading ₹0 when no structure is assigned.
        ws.addRow({ ...base, basic: '—', allow: '—', ded: '—', gross: '—', net: 'No Salary Structure' });
      }
    }
    styleHeader(ws); autoWidth(ws);
  }

  else if (type === 'attendance-register') {
    const [rows, ids] = await Promise.all([fetchPayroll(year, month), empInfoMap()]);
    // Existing columns + row mapping UNCHANGED — only split into one sheet per Month+Year.
    const COLUMNS = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'emp', width: 24 }, { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 }, { header: 'Present', key: 'present', width: 10 },
      { header: 'Absent', key: 'absent', width: 10 }, { header: 'Salary Working Days', key: 'wd', width: 18 },
      { header: 'Payable Days', key: 'pd', width: 12 },
      // Attendance-based deduction breakdown (minutes) — audit trail from the stored snapshot.
      { header: 'Late (min)', key: 'late', width: 10 }, { header: 'Early (min)', key: 'early', width: 10 },
      { header: 'Extra (min)', key: 'extra', width: 10 }, { header: 'Adjusted (min)', key: 'adj', width: 12 },
      { header: 'Unadjusted (min)', key: 'unadj', width: 14 },
      // Salary-affecting attendance deductions — read from the stored payroll row (no recompute).
      { header: 'Absent LOP (₹)', key: 'lop', width: 14 }, { header: 'Attendance Deduction (₹)', key: 'hrded', width: 24 },
      { header: 'Total Deduction (₹)', key: 'totded', width: 18 },
    ];
    const parseCalc = (raw) => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
    const shapeRow = (r) => {
      const c = parseCalc(r.hr_attendancecalc) || {};
      return {
        eid: ids.get(r._hr_hremployee_value)?.id || '—', emp: nameOf(r), month: MONTHS[r.hr_month] || r.hr_month, year: r.hr_year,
        present: r.hr_presentdays ?? '—', absent: r.hr_absentdays ?? '—', wd: r.hr_workingdays ?? '—', pd: r.hr_paydays ?? '—',
        late: c.lateMin ?? '—', early: c.earlyMin ?? '—', extra: c.extraMin ?? '—', adj: c.adjustedMin ?? '—', unadj: c.unadjustedMin ?? '—',
        lop: r.hr_lop != null ? Number(r.hr_lop) : 0, hrded: r.hr_hourdeduction != null ? Number(r.hr_hourdeduction) : 0, totded: totalDeductionsOf(r),
      };
    };
    buildMonthlySheets(wb, rows, COLUMNS, shapeRow, 'Attendance Register');   // one sheet per Month+Year
  }

  else if (type === 'employee-master') {
    const emps = await fetchEmployees();
    const ws = await titledSheet(wb, 'Employee Master', company);
    ws.columns = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee Code', key: 'code', width: 12 }, { header: 'Employee', key: 'name', width: 24 }, { header: 'Email', key: 'email', width: 24 },
      { header: 'Phone', key: 'phone', width: 14 }, { header: 'Department', key: 'dept', width: 16 },
      { header: 'Designation', key: 'desig', width: 18 }, { header: 'Joining Date', key: 'doj', width: 14 },
      { header: 'PAN', key: 'pan', width: 12 }, { header: 'Aadhaar', key: 'aadhaar', width: 14 },
      { header: 'UAN', key: 'uan', width: 14 }, { header: 'PF No', key: 'pf', width: 16 },
      { header: 'Blood Group', key: 'blood', width: 10 },
      { header: 'Emergency Contact', key: 'ec', width: 18 }, { header: 'Emergency Phone', key: 'ep', width: 14 },
      { header: 'Bank', key: 'bank', width: 18 }, { header: 'Account No', key: 'acc', width: 18 }, { header: 'IFSC', key: 'ifsc', width: 14 },
    ];
    for (const e of emps) ws.addRow({
      eid: empId(e) || '—', code: empCode(e) || '—', name: e.hr_hremployee1, email: e.hr_email || '—', phone: e.hr_phone || '—', dept: e.hr_department || '—',
      desig: e.hr_designation || '—', doj: (e.hr_joiningdate || '').slice(0, 10) || '—',
      pan: e.hr_pan || '—', aadhaar: e.hr_aadhaar || '—', uan: e.hr_uan || '—', pf: e.hr_pfnumber || '—',
      blood: e.hr_bloodgroup || '—', ec: e.hr_emergencycontact || '—', ep: e.hr_emergencyphone || '—',
      bank: e.hr_bankname || '—', acc: e.hr_accountnumber || '—', ifsc: e.hr_ifsc || '—',
    });
    styleHeader(ws); autoWidth(ws);
  }

  else if (type === 'employee-experience') {
    // Date of Joining → total experience (calendar Years/Months/Days) up to the CURRENT date.
    // Current date is resolved in the app timezone (IST) exactly like every other report, and
    // is identical for every row in a given export. Missing/invalid DOJ and future DOJ are
    // handled by experienceRow (never a wrong or negative tenure). All employees, no period.
    const emps = await fetchEmployees();
    const asOf = istDateStr();   // "YYYY-MM-DD" today in the app timezone (dynamic)
    const ws = await titledSheet(wb, 'Employee Experience', company);
    ws.columns = EXPERIENCE_COLUMNS;
    for (const e of emps) ws.addRow(experienceRow({ eid: empId(e), name: e.hr_hremployee1, doj: e.hr_joiningdate }, asOf));
    styleHeader(ws); autoWidth(ws);
  }

  else if (type === 'bank-transfer') {
    const [rows, emps] = await Promise.all([fetchPayroll(year, month), fetchEmployees()]);
    const byId = new Map(emps.map((e) => [e.hr_hremployeeid, e]));
    // Existing columns + bank/account mapping UNCHANGED — only split into one sheet per Month+Year.
    const COLUMNS = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'emp', width: 24 }, { header: 'Month', key: 'month', width: 8 }, { header: 'Year', key: 'year', width: 8 },
      { header: 'Account Holder', key: 'holder', width: 22 }, { header: 'Bank', key: 'bank', width: 18 },
      { header: 'Account No', key: 'acc', width: 20 }, { header: 'IFSC', key: 'ifsc', width: 14 }, { header: 'Net Pay', key: 'net', width: 12 },
    ];
    const shapeRow = (r) => {
      const e = byId.get(r._hr_hremployee_value) || {};
      return {
        eid: empId(e) || '—', emp: nameOf(r), month: MONTHS[r.hr_month] || r.hr_month, year: r.hr_year,
        holder: e.hr_accountholder || e.hr_hremployee1 || nameOf(r), bank: e.hr_bankname || '—',
        acc: e.hr_accountnumber || '—', ifsc: e.hr_ifsc || '—', net: r.hr_netpay || 0,
      };
    };
    buildMonthlySheets(wb, rows, COLUMNS, shapeRow, 'Bank Transfer');   // one sheet per Month+Year
  }

  else if (type === 'payslip-register') {
    const [rows, ids] = await Promise.all([fetchPayroll(year, month), empInfoMap()]);
    const ws = await titledSheet(wb, 'Payslip Register', company);
    ws.columns = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'emp', width: 24 },
      { header: 'Month', key: 'month', width: 8 }, { header: 'Year', key: 'year', width: 8 },
      { header: 'Gross', key: 'gross', width: 12 }, { header: 'Deductions', key: 'ded', width: 12 },
      { header: 'Net Pay', key: 'net', width: 12 }, { header: 'Status', key: 'status', width: 12 },
    ];
    const filtered = month ? rows.filter((r) => r.hr_month === month) : rows;
    for (const r of filtered) ws.addRow({
      eid: ids.get(r._hr_hremployee_value)?.id || '—', emp: nameOf(r), month: MONTHS[r.hr_month] || r.hr_month, year: r.hr_year,
      gross: grossOf(r),
      // TOTAL deductions = Gross − Net (not the hr_deductions "Other" bucket).
      ded: totalDeductionsOf(r), net: r.hr_netpay || 0, status: statusLabel(r.hr_status),
    });
    styleHeader(ws); autoWidth(ws);
  }

  else if (type === 'leave') {
    const { toLabel } = require('./picklist');
    const [{ data }, ids] = await Promise.all([
      d365.getList(E.leave, { select: 'hr_leavetype,hr_fromdate,hr_todate,hr_days,hr_status,_hr_hremployee_value', top: 5000 }),
      empInfoMap(),
    ]);
    const ws = await titledSheet(wb, 'Leave Report', company);
    ws.columns = [
      { header: 'Employee ID', key: 'eid', width: 12 }, { header: 'Employee', key: 'emp', width: 24 },
      { header: 'Leave Type', key: 'type', width: 16 }, { header: 'From', key: 'from', width: 12 },
      { header: 'To', key: 'to', width: 12 }, { header: 'Days', key: 'days', width: 8 }, { header: 'Status', key: 'status', width: 12 },
    ];
    const rows = (year ? (data || []).filter((l) => String(l.hr_fromdate || '').slice(0, 4) === String(year)) : (data || []));
    for (const l of rows) ws.addRow({
      eid: ids.get(l._hr_hremployee_value)?.id || '—', emp: l['_hr_hremployee_value@OData.Community.Display.V1.FormattedValue'] || '—',
      type: toLabel('hr_leave_type', l.hr_leavetype), from: String(l.hr_fromdate || '').slice(0, 10), to: String(l.hr_todate || '').slice(0, 10),
      days: l.hr_days || 0, status: toLabel('hr_leave_status', l.hr_status),
    });
    styleHeader(ws); autoWidth(ws);
  }

  else {
    throw Object.assign(new Error(`Unknown report type: ${type}`), { status: 400 });
  }

  return wb;
}

module.exports = { buildReport };
