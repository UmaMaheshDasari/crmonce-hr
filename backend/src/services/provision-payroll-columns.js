/**
 * Adds payroll computation + workflow columns to the EXISTING Payroll table
 * (hr_hrpayroll). Integer amounts (whole ₹) + attendance counts + TEXT workflow
 * fields. Idempotent, best-effort, lock-aware. Basic/Allowances/Deductions/NetPay
 * already exist as Money columns on the entity — untouched.
 */
const axios = require('axios');
const d365 = require('./d365.service');

const ENTITY_LOGICAL = 'hr_hrpayroll';

const label = (t) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.Label', LocalizedLabels: [{ '@odata.type': 'Microsoft.Dynamics.CRM.LocalizedLabel', Label: t, LanguageCode: 1033 }] });
const req = () => ({ Value: 'None', CanBeChanged: true, ManagedPropertyLogicalName: 'canmodifyrequirementlevelsettings' });
const int = (schema, display, minValue = 0, maxValue = 100000000) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.IntegerAttributeMetadata',
  SchemaName: schema, Format: 'None', MinValue: minValue, MaxValue: maxValue, RequiredLevel: req(), DisplayName: label(display), Description: label(display),
});
const str = (schema, display, maxLength = 40) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  SchemaName: schema, MaxLength: maxLength, FormatName: { Value: 'Text' }, RequiredLevel: req(), DisplayName: label(display), Description: label(display),
});
const memo = (schema, display, maxLength = 4000) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.MemoAttributeMetadata',
  SchemaName: schema, MaxLength: maxLength, Format: 'Text', RequiredLevel: req(), DisplayName: label(display), Description: label(display),
});

const COLUMNS = [
  int('hr_Gross', 'Gross Salary'),
  int('hr_Overtime', 'Overtime Pay'),
  int('hr_LOP', 'LOP Amount'),
  int('hr_HourDeduction', 'Hourly Shortage Deduction'),   // exact-hours attendance deduction (₹)
  int('hr_Advance', 'Advance Salary Recovery'),
  // Itemised earnings (from the Salary Structure) — payslip renders these.
  int('hr_HRA', 'House Rent Allowance'),
  int('hr_Special', 'Special Allowance'),
  int('hr_Medical', 'Medical Allowance'),
  int('hr_Conveyance', 'Conveyance Allowance'),
  memo('hr_AllowancesJson', 'Itemised Allowances', 4000),   // JSON snapshot [{name, amount}] of named allowances paid this month
  // Itemised statutory deductions (from Payroll Settings / structure overrides).
  int('hr_PF', 'Provident Fund'),
  int('hr_ProfessionalTax', 'Professional Tax'),
  int('hr_IncomeTax', 'Income Tax (TDS)'),
  // Payroll process: lock flag + full audit snapshot.
  str('hr_Locked', 'Locked', 10),
  str('hr_LockedBy', 'Locked By', 200),
  str('hr_LockedDate', 'Locked Date', 30),
  int('hr_PresentDays', 'Present Days', 0, 366),
  int('hr_AbsentDays', 'Absent Days', 0, 366),
  int('hr_WorkingDays', 'Salary Working Days', 0, 366),
  int('hr_PayDays', 'Payable Days', 0, 366),
  str('hr_ApprovedBy', 'Approved By', 200),
  str('hr_ApprovedDate', 'Approved Date', 30),
  str('hr_ReleasedBy', 'Released By', 200),
  str('hr_ReleasedDate', 'Released Date', 30),
  str('hr_EmailSent', 'Payslip Email Sent', 10),
  str('hr_EmailSentTime', 'Payslip Email Time', 30),
];

const isExists = (m) => /already exists|duplicate|with the name|with a name|is not unique/i.test(m || '');
const sanitize = (e) => (e?.response?.data?.error?.message || e?.message || 'unknown error').toString().slice(0, 500);
async function post(path, body) { const headers = await d365.getHeaders({ 'Content-Type': 'application/json' }); return axios.post(`${d365.baseUrl}/${path}`, body, { headers }); }
async function get(path) { const headers = await d365.getHeaders({}); return axios.get(`${d365.baseUrl}/${path}`, { headers }); }

/** Attribute logical names currently on the entity (lower-case). Throws on a metadata-read
 *  failure so the caller treats it as "inconclusive" (never a falsely-empty set). */
async function listColumns() {
  const r = await get(`EntityDefinitions(LogicalName='${ENTITY_LOGICAL}')/Attributes?$select=LogicalName`);
  return new Set((r.data?.value || []).map((a) => String(a.LogicalName).toLowerCase()));
}

/** Poll metadata until `logical` is queryable (Dataverse publishes attribute metadata
 *  ASYNCHRONOUSLY — a column can exist seconds before it is usable). Bounded; returns true
 *  only when actually present — never a false "ready". Timing overridable for tests. */
async function waitForColumn(logical, { tries = Number(process.env.PROVISION_VERIFY_TRIES) || 6, delayMs = Number(process.env.PROVISION_VERIFY_DELAY_MS) || 1500 } = {}) {
  const key = String(logical).toLowerCase();
  for (let i = 0; i < tries; i++) {
    try { if ((await listColumns()).has(key)) return true; } catch (_) { /* inconclusive → keep polling */ }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  try { return (await listColumns()).has(key); } catch { return false; }
}

/** Create one DECLARED column by its logical name if missing, then verify it is queryable.
 *  Returns true only when the column now exists. Used by the payroll write path to self-heal
 *  a not-yet-provisioned column (so a value is never lost once the column can be created). */
async function addMissingColumn(logicalName, log = console) {
  const col = COLUMNS.find((c) => c.SchemaName.toLowerCase() === String(logicalName).toLowerCase());
  if (!col) return false;   // not one of ours → never create arbitrary columns
  try { await post(`EntityDefinitions(LogicalName='${ENTITY_LOGICAL}')/Attributes`, col); log?.info?.(`[provision] added payroll column ${col.SchemaName}`); }
  catch (e) { const m = sanitize(e); if (!isExists(m)) { log?.warn?.(`[provision] payroll column ${col.SchemaName} create failed: ${m}`); return false; } }
  return waitForColumn(col.SchemaName);
}

/**
 * Backfill the declared COLUMNS that are MISSING from the existing payroll entity. Lists the
 * entity's attributes ONCE, creates only the absent ones, NEVER modifies an existing column,
 * treats "already exists" as success, logs each failure with the column name + sanitized
 * Dataverse error, and VERIFIES each created column is queryable before counting it ready.
 * Returns { status:'ok'|'partial', created, existing, failed:[names] } — status is 'ok' ONLY
 * when every required column exists/was created-and-verified (never a false success).
 */
async function ensurePayrollColumns(log = console) {
  let present = null;
  try { present = await listColumns(); }
  catch (e) { log?.warn?.(`[provision] payroll attribute list failed (will attempt creates): ${sanitize(e)}`); }
  let created = 0, existing = 0; const failed = [];
  for (const col of COLUMNS) {
    const logical = col.SchemaName.toLowerCase();
    if (present && present.has(logical)) { existing++; continue; }   // already there → never touch
    try {
      await post(`EntityDefinitions(LogicalName='${ENTITY_LOGICAL}')/Attributes`, col);
      log?.info?.(`[provision] added payroll column ${col.SchemaName}`);
    } catch (e) {
      const m = sanitize(e);
      if (isExists(m)) { existing++; continue; }
      log?.warn?.(`[provision] payroll column ${col.SchemaName} create failed: ${m}`);
      failed.push(col.SchemaName); continue;
    }
    if (await waitForColumn(logical)) created++;
    else { log?.warn?.(`[provision] payroll column ${col.SchemaName} created but not yet queryable (metadata propagating)`); failed.push(col.SchemaName); }
  }
  log?.info?.(`[provision] payroll columns → created ${created}, existing ${existing}, failed ${failed.length}`);
  return { status: failed.length ? 'partial' : 'ok', created, existing, failed };
}

module.exports = { ensurePayrollColumns, addMissingColumn, waitForColumn, listColumns };
