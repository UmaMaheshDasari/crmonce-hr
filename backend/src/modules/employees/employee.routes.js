const express = require('express');
const axios = require('axios');
const router = express.Router();
const d365 = require('../../services/d365.service');
const authService = require('../../services/auth.service');
const { requireRole, requirePermission, requireAnyPermission } = require('../../middleware/auth.middleware');
const { toValue, toLabel, labelsForList, labelsForEntity } = require('../../services/picklist');
const { validateCompanyEmail, hrSender, infoSender, mergeCc } = require('../../services/email/sender');
const { validateEmployeeIdentity } = require('../../services/validators');
const { dateOnly, isDueReached, isPassportEmpty, PASSPORT_MANDATORY_MESSAGE } = require('../../services/passport-status');
const { istDateStr } = require('../../services/time.util');
const profile = require('../../services/profile.service');
const { sendEmail } = require('../../services/notification.service');
const T = require('../../services/email/templates');
const lifecycle = require('../../services/employee-lifecycle.util');
const { assertEmployeeActive } = require('../../services/employee-active.guard');

const ENTITY = d365.constructor.entities.employee;
const DOC_ENTITY = d365.constructor.entities.document;

// ESS columns (provisioned by provision-employee-columns.js). Selected as OPTIONAL
// so the module keeps working before the columns exist.
const IDENTITY_FIELDS = 'hr_aadhaar,hr_pan,hr_passport,hr_uan,hr_pfnumber,hr_bloodgroup';
// Self-editable fields that make up the profile's IDENTITY section. The passport
// due-date mandatory rule fires only when a save actually changes one of these, so
// Address/Bank/Emergency/Documents saves are never blocked by a missing passport.
const IDENTITY_SELF_FIELDS = new Set(['hr_aadhaar', 'hr_pan', 'hr_passport', 'hr_uan', 'hr_pfnumber']);
const PERSONAL_FIELDS = 'hr_altphone,hr_personalemail,hr_dob,hr_certificatedob,hr_gender,hr_maritalstatus,hr_marriagedate,hr_nationality,hr_photourl,hr_personalphotourl,hr_photoremoved';
const ADDRESS_FIELDS = 'hr_permaddress,hr_city,hr_state,hr_country,hr_pincode';
const EMERGENCY_FIELDS = 'hr_emergencyphone,hr_emergencyrelation';
const VERIFY_FIELDS = 'hr_verifystatus,hr_verifiedby,hr_verifieddate,hr_verifynote';
const BANK_FIELDS = 'hr_bankname,hr_accountholder,hr_accountnumber,hr_ifsc,hr_branch,hr_chequeurl';
// Employee-master fields (HR-managed): Employee ID + employment metadata.
const MASTER_FIELDS = 'hr_employeeid,hr_confirmationdate,hr_relievingdate,hr_employmenttype,hr_worklocation,hr_webcheckinenabled,hr_passportduedate';
// The canonical business Employee ID (EMP1039). hr_employeeid is the single source of
// truth — never the GUID and never the retired Employee Code (hr_employeecode). The
// eTime device code (hr_etimecode) is kept only as a last-resort fallback so an ID is
// never blank; it is also shown separately as the "eTime Code".
const employeeIdOf = (e) => e.hr_employeeid || e.hr_etimecode || '';

// ── Profile photo ─────────────────────────────────────────────────────────────
// THREE values:
//   hr_photourl          → HR/Admin DEFAULT employee photo
//   hr_personalphotourl  → the employee's own PERSONAL photo (wins when present)
//   hr_photoremoved      → 'true' suppresses the default so a removed photo shows
//                          initials (does NOT restore the CRMONCE default)
// ONE shared resolver (employee-photo.util), mirrored on the frontend
// (getEmployeeProfilePhoto): personal → (removed? '') → default → '' (initials).
const { resolvePhoto } = require('../../services/employee-photo.util');
const PHOTO_FIELD = { personal: 'hr_personalphotourl', default: 'hr_photourl' };
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
// Accept ONLY an image produced by our own /documents/upload (/uploads/<file>) or an
// absolute http(s) image URL. Returns '' to clear, the value to set, or null=invalid.
function validPhotoUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!/^(\/uploads\/[A-Za-z0-9._-]+|https?:\/\/[^\s'"<>]+)$/.test(s)) return null;
  const ext = require('path').extname(s.split('?')[0]).toLowerCase();
  return IMAGE_EXT.has(ext) ? s : null;   // non-image files can never become a photo
}
const ESS_OPTIONAL_SELECT = [MASTER_FIELDS, IDENTITY_FIELDS, PERSONAL_FIELDS, ADDRESS_FIELDS, EMERGENCY_FIELDS, VERIFY_FIELDS, BANK_FIELDS].join(',');
// Every optional column that may not exist yet — stripped on a missing-property
// error so a not-yet-provisioned field never blocks create/edit.
const OPTIONAL_WRITE_FIELDS = [
  'hr_shiftname', 'hr_shiftstarttime', 'hr_shiftendtime',
  ...ESS_OPTIONAL_SELECT.split(','),
];

// Apply default shift when the (optional) columns are absent or empty, so the
// Employee module works before the Dataverse columns exist / migration runs.
function withShiftDefaults(e) {
  if (e && typeof e === 'object') {
    if (!e.hr_shiftname) e.hr_shiftname = 'General Shift';
    if (!e.hr_shiftstarttime) e.hr_shiftstarttime = '09:00';
    if (!e.hr_shiftendtime) e.hr_shiftendtime = '18:00';
  }
  return e;
}

const { ensureEmployeeColumns } = require('../../services/provision-employee-columns');

// Columns whose admin-set VALUE must never be silently dropped. If one is present in the
// payload but its Dataverse column can't be provisioned, robustWrite still saves the rest
// of the record (no data loss, no overwrite of unrelated fields) and then throws
// ColumnUnavailableError — so the API returns a clear error instead of a false success.
// EVERY OTHER optional column keeps the prior best-effort "save without it" behavior.
const MUST_PERSIST_FIELDS = { hr_passportduedate: 'Passport Submission Due Date' };

class ColumnUnavailableError extends Error {
  constructor(field) {
    const label = MUST_PERSIST_FIELDS[field] || field;
    super(`${label} could not be saved because its storage column is unavailable in Dataverse. The rest of the record was saved; ask an administrator to provision the column, then set it again.`);
    this.name = 'ColumnUnavailableError';
    this.status = 503;          // the global error handler maps this to res.status(503)
    this.field = field;
  }
}

// Robust write: if Dataverse rejects a not-yet-provisioned column, PROVISION the
// employee columns once and retry the FULL payload; if a column still can't be
// created (e.g. app lacks customization rights), strip ONLY that named column and
// retry — so existing columns always persist and we never silently drop everything.
// Exception: a MUST_PERSIST_FIELDS value that had to be dropped makes the whole call
// fail LOUDLY (after the other fields are saved) rather than reporting a false success.
async function robustWrite(op, entity, id, data) {
  let payload = { ...data };
  let provisioned = false, strippedBind = false;
  const droppedMustPersist = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const saved = op === 'create' ? await d365.create(entity, payload) : await d365.update(entity, id, payload);
      // The remaining fields are persisted now. If a must-persist value had to be dropped
      // to get here, surface a clear error instead of claiming the save fully succeeded.
      if (droppedMustPersist.length) throw new ColumnUnavailableError(droppedMustPersist[0]);
      return saved;
    } catch (err) {
      if (err instanceof ColumnUnavailableError) throw err;   // our own signal — never reinterpret
      // (a) unknown column → provision once, then strip only the named column.
      if (d365._isMissingProperty(err)) {
        if (!provisioned) {
          provisioned = true;
          try { await ensureEmployeeColumns(global.logger || console); continue; } catch { /* fall through */ }
        }
        const prop = d365._missingPropertyName(err);
        if (prop && Object.prototype.hasOwnProperty.call(payload, prop)) {
          if (MUST_PERSIST_FIELDS[prop]) {
            // Admin-set value whose column can't be provisioned: still persist the rest of
            // the record, but remember the drop so we fail loudly afterwards (no false 200).
            droppedMustPersist.push(prop);
            global.logger?.warn?.(`[employee] column '${prop}' unavailable — other fields will still save, but its value was NOT saved (surfacing an error)`);
          } else {
            global.logger?.warn?.(`[employee] column '${prop}' unavailable — saved without it`);
          }
          delete payload[prop];
          if (Object.keys(payload).length) continue;
          // Nothing else remained to write — if that was a must-persist value, error.
          if (droppedMustPersist.length) throw new ColumnUnavailableError(droppedMustPersist[0]);
          return op === 'create' ? {} : d365.getById(entity, id);
        }
        throw err;
      }
      // (b) a lookup bind (@odata.bind) the tenant doesn't expose under this nav
      //     name → strip the bind(s) once and save the rest (never block the save).
      const bindKeys = Object.keys(payload).filter(k => k.endsWith('@odata.bind'));
      if (bindKeys.length && !strippedBind) {
        strippedBind = true;
        for (const k of bindKeys) delete payload[k];
        global.logger?.warn?.('[employee] lookup bind rejected — saved without the reporting-manager link');
        continue;
      }
      throw err;
    }
  }
  throw new Error('employee write failed after retries');
}
const createStrippingOptionalShift = (entity, data) => robustWrite('create', entity, null, data);
const updateStrippingOptionalShift = (entity, id, data) => robustWrite('update', entity, id, data);

// GET /api/employees
router.get('/', requireAnyPermission('employees.view'), async (req, res, next) => {
  try {
    const { search, department, status, page = 1, limit = 20 } = req.query;
    const filters = [];
    // A plain employee may only ever see their own record (employee:read:self).
    if (req.user.role === 'employee') filters.push(`hr_hremployeeid eq ${req.user.id}`);
    if (search) filters.push(`contains(hr_hremployee1,'${search}') or contains(hr_email,'${search}')`);
    if (department) filters.push(`hr_department eq '${department}'`);
    if (status) filters.push(`hr_status eq ${toValue('hr_employee_status', status)}`);

    // Pagination: Dataverse ignores $skip, so fetch the first (page*limit) rows
    // with $top and slice the requested page server-side. @odata.count still
    // returns the TOTAL matched count for the page controls.
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const lim = Math.max(1, parseInt(limit, 10) || 20);

    // Shift columns are OPTIONAL: if the Dataverse columns don't exist
    // yet, the query degrades to the base columns instead of failing (which would
    // empty the whole list). Defaults are then applied below.
    const result = await d365.getListResilient(ENTITY, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_phone,hr_department,hr_designation,hr_status,hr_joiningdate,hr_role,_hr_manager_value',
      optionalSelect: 'hr_shiftname,hr_shiftstarttime,hr_shiftendtime,hr_employeeid,hr_etimecode,hr_photourl,hr_personalphotourl,hr_photoremoved,hr_webcheckinenabled,modifiedon',
      filter: filters.join(' and ') || undefined,
      orderby: 'hr_hremployee1 asc',
      top: pageNum * lim,
    });
    const pageData = (result.data || []).slice((pageNum - 1) * lim);
    pageData.forEach(withShiftDefaults);
    pageData.forEach(e => { e._employeeid = employeeIdOf(e); e._empcode = e.hr_etimecode || ''; e._photo = resolvePhoto(e); });
    res.json(labelsForList(ENTITY, { data: pageData, count: result.count }));
  } catch (err) { next(err); }
});

// GET /api/employees/export/experience — Excel: every employee's DOJ + total experience
// (calendar Years/Months/Days) up to today. Declared BEFORE "/:id" so it is not swallowed as
// an id. This is a BULK export of all employees (no self-scoping), so it is gated on
// `reports.export` — the same permission as the sibling report-export endpoints — NOT the
// self-scoped `employees.view` (which `employee`/`recruiter` hold and would use to pull
// everyone's data). Exposes only id/name/DOJ/experience.
router.get('/export/experience', requireAnyPermission('reports.export'), async (req, res, next) => {
  try {
    const { buildReport } = require('../../services/payroll-reports.service');
    const wb = await buildReport('employee-experience');
    const stamp = require('../../services/time.util').istDateStr();   // YYYY-MM-DD (app timezone)
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=Employee_Experience_${stamp}.xlsx`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) { next(err); }
});

// GET /api/employees/:id
router.get('/:id', requireAnyPermission('employees.view'), async (req, res, next) => {
  try {
    // Employees can only see their own record
    if (req.user.role === 'employee' && req.params.id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    // Resilient read: a single not-yet-provisioned optional column (e.g. a newly
    // added field) is stripped and retried, so it NEVER drops all the ESS fields
    // (Identity/Address/Bank/Emergency/Personal/Master) from My Profile.
    const emp = await d365.getByIdResilient(ENTITY, req.params.id, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_email,hr_phone,hr_department,hr_designation,hr_status,hr_joiningdate,hr_address,hr_emergencycontact,hr_role,hr_etimecode,_hr_manager_value',
      optionalSelect: `hr_shiftname,hr_shiftstarttime,hr_shiftendtime,modifiedon,${ESS_OPTIONAL_SELECT}`,
    });
    const out = labelsForEntity(ENTITY, withShiftDefaults(emp));
    // Completion counts the company's REQUIRED documents — and only when VERIFIED.
    let documents = [];
    try {
      const dres = await d365.getListOptional(d365.constructor.entities.document, {
        select: 'hr_name', optionalSelect: 'hr_documenttype,hr_status', filter: `_hr_hremployee_value eq '${req.params.id}'`, top: 200,
      });
      documents = (dres.data || []).map(d => ({ name: d.hr_name, type: d.hr_documenttype || d.hr_name, status: d.hr_status || 'pending' }));
    } catch { /* documents optional */ }
    let requiredDocs;
    try { requiredDocs = String((await require('../../services/company.service').getCompany()).hr_requireddocs || '').split(',').map(s => s.trim()).filter(Boolean); } catch { /* default */ }
    out._completion = profile.computeCompletion(out, { documents, requiredDocs });
    out._verifystatus = out.hr_verifystatus || 'verified';     // default (no pending changes)
    out._employeeid = employeeIdOf(out);        // EMP1039 (business ID) — never the GUID
    out._empcode = out.hr_etimecode || '';      // eTime device code (40) — shown as "eTime Code"
    out._photo = resolvePhoto(out);             // resolved profile photo (personal → default → '')
    out._reportingmanager = out[MGR_FMT] || DEFAULT_MANAGER_NAME;   // never blank
    res.json(out);
  } catch (err) { next(err); }
});

// Normalise an employee payload before writing to D365:
//  - drop empty/nullish values ('' is rejected by typed columns: Money/DateTime/Picklist)
//  - convert picklists (role/status) from label → numeric option-set value
//  - coerce money fields to numbers
function sanitizeEmployee(input) {
  const data = { ...input };
  for (const k of Object.keys(data)) {
    if (data[k] === '' || data[k] === null || data[k] === undefined) delete data[k];
  }
  if (data.hr_role !== undefined) data.hr_role = toValue('hr_role', data.hr_role);
  if (data.hr_status !== undefined) data.hr_status = toValue('hr_employee_status', data.hr_status);
  // Salary is NEVER stored on the Employee record — pay lives in the Salary Structure.
  // Defensively drop any legacy salary fields a stale client might still send.
  for (const f of ['hr_salary', 'hr_allowances', 'hr_deductions']) delete data[f];
  return data;
}

// Passport Submission Due Date (admin-set) — optional. When provided it must be a civil
// date; it is normalised + stored as 'YYYY-MM-DD' text, like the other employee dates.
// Empty/absent means "not set yet" and is always allowed. Mutates raw to the normal form.
function validatePassportDueDate(raw) {
  const v = raw.hr_passportduedate;
  if (v === undefined || v === null || String(v).trim() === '') return { ok: true };
  const iso = dateOnly(v);
  if (!iso) return { ok: false, reason: 'Passport Submission Due Date must be a valid date.' };
  raw.hr_passportduedate = iso;
  return { ok: true };
}

// The independent Employee ID is an EMP#### code (e.g. EMP1020) — NEVER the
// Dataverse GUID. The next number is derived from the MAX existing hr_employeeid
// (the canonical column), so a new ID never collides with an issued one. The retired
// hr_employeecode is NOT read — Employee IDs now live in hr_employeeid.
const EMP_CODE_RE = /EMP0*(\d+)/i;
async function maxEmployeeCodeNumber() {
  let max = 0;
  try {
    const { data } = await d365.getListOptional(ENTITY, { select: 'hr_hremployeeid', optionalSelect: 'hr_employeeid', top: 5000 });
    for (const e of data || []) {
      const m = EMP_CODE_RE.exec(e.hr_employeeid || '');
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
  } catch { /* column may not exist yet → start at 1 */ }
  return max;
}
// EMP1001+ — used only when eTime hasn't already provided an Employee ID.
async function nextEmployeeId() {
  return 'EMP' + String((await maxEmployeeCodeNumber()) + 1).padStart(4, '0');
}

const GUID_RE = /^[0-9a-fA-F-]{36}$/;
const DEFAULT_MANAGER_NAME = process.env.DEFAULT_MANAGER_NAME || 'Uma Mahesh';
const MGR_FMT = '_hr_manager_value@OData.Community.Display.V1.FormattedValue';

// Resolve the ACTUAL navigation-property name for the hr_manager lookup from
// Dataverse metadata (cached) — so the @odata.bind uses the correct name instead
// of a guess. This is why the Reporting Manager never saved before.
let _managerNav;
async function managerNavProp() {
  if (_managerNav) return _managerNav;
  try {
    const headers = await d365.getHeaders();
    const url = `${d365.baseUrl}/EntityDefinitions(LogicalName='hr_hremployee')/ManyToOneRelationships?$select=ReferencingAttribute,ReferencingEntityNavigationPropertyName`;
    const res = await axios.get(url, { headers });
    const rel = (res.data.value || []).find(r => String(r.ReferencingAttribute).toLowerCase() === 'hr_manager');
    _managerNav = rel?.ReferencingEntityNavigationPropertyName || 'hr_Manager';
    global.logger?.info?.(`[employee] reporting-manager nav property → ${_managerNav}`);
  } catch (e) { _managerNav = 'hr_Manager'; global.logger?.warn?.(`[employee] manager nav lookup failed (${e.message}); using ${_managerNav}`); }
  return _managerNav;
}
// Bind the Reporting Manager lookup using the resolved nav property.
async function bindManager(data, managerId) {
  if (managerId && GUID_RE.test(String(managerId))) {
    const nav = await managerNavProp();
    data[`${nav}@odata.bind`] = `/hr_hremployees(${managerId})`;
  }
  return data;
}

// The default Reporting Manager (CEO) — used when HR doesn't pick one. Resolved by
// DEFAULT_MANAGER_ID env, else by name (DEFAULT_MANAGER_NAME, default "Uma Mahesh"),
// else the first Super Admin. Cached.
let _defaultMgr;
async function defaultManagerId() {
  if (process.env.DEFAULT_MANAGER_ID) return process.env.DEFAULT_MANAGER_ID;
  if (_defaultMgr !== undefined) return _defaultMgr;
  const name = process.env.DEFAULT_MANAGER_NAME || 'Uma Mahesh';
  try {
    let hit = null;
    try {
      const { data } = await d365.getList(ENTITY, { select: 'hr_hremployeeid,hr_hremployee1', filter: `contains(hr_hremployee1,'${name.split(' ')[0]}')`, top: 10 });
      hit = (data || []).find(e => String(e.hr_hremployee1 || '').toLowerCase().includes(name.toLowerCase()));
    } catch { /* contains may be unsupported — fall through */ }
    if (!hit) {
      const r = await d365.getList(ENTITY, { select: 'hr_hremployeeid,hr_hremployee1', filter: `hr_role eq ${toValue('hr_role', 'super_admin')}`, top: 1 });
      hit = r.data?.[0];
    }
    _defaultMgr = hit?.hr_hremployeeid || '';
    if (_defaultMgr) global.logger?.info?.(`[employee] default reporting manager → ${hit.hr_hremployee1} (${_defaultMgr})`);
  } catch (e) { _defaultMgr = ''; global.logger?.warn?.(`[employee] default manager resolution failed: ${e.message}`); }
  return _defaultMgr;
}

// POST /api/employees
router.post('/', requireAnyPermission('employees.create'), async (req, res, next) => {
  try {
    const { password, managerId, ...raw } = req.body;
    // Employee email must be a valid company mailbox — it is the sender of their
    // own leave requests (external providers like gmail are rejected).
    const ev = validateCompanyEmail(raw.hr_email, 'Employee');
    if (!ev.ok) return res.status(400).json({ error: ev.reason });
    // Validate + normalise identity/bank fields (PAN, Aadhaar, IFSC, account, …).
    const idv = validateEmployeeIdentity(raw);
    if (!idv.ok) return res.status(400).json({ error: Object.values(idv.errors)[0], fields: idv.errors });
    Object.assign(raw, idv.values);   // upper-cased PAN/IFSC, stripped Aadhaar, etc.
    const pdv = validatePassportDueDate(raw);
    if (!pdv.ok) return res.status(400).json({ error: pdv.reason, fields: { hr_passportduedate: pdv.reason } });
    // PAN & Aadhaar are MANDATORY.
    if (!String(raw.hr_pan || '').trim()) return res.status(400).json({ error: 'PAN Number is required.' });
    if (!String(raw.hr_aadhaar || '').trim()) return res.status(400).json({ error: 'Aadhaar Number is required.' });
    const employeeData = sanitizeEmployee(raw);
    if (password) employeeData.hr_password = await authService.hashPassword(password);
    if (employeeData.hr_status === undefined) employeeData.hr_status = toValue('hr_employee_status', 'active');
    // Employee ID comes from eTime. Only generate one (EMP1001+) if none was
    // provided — NEVER overwrite an eTime-supplied Employee ID.
    if (!employeeData.hr_employeeid) employeeData.hr_employeeid = await nextEmployeeId();
    // Reporting Manager: use the selected one, else default to the CEO (Uma Mahesh).
    await bindManager(employeeData, managerId || await defaultManagerId());
    // Default shift so attendance math always has a start time (same as migration).
    if (!employeeData.hr_shiftname) employeeData.hr_shiftname = 'General Shift';
    if (!employeeData.hr_shiftstarttime) employeeData.hr_shiftstarttime = '09:00';
    if (!employeeData.hr_shiftendtime) employeeData.hr_shiftendtime = '18:00';
    const emp = await createStrippingOptionalShift(ENTITY, employeeData);
    res.status(201).json(emp);
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/role — SEPARATELY PROTECTED role assignment (RBAC Phase E).
// Gated by roles.edit (super_admin). Records an audit entry (old→new role + reason).
// You can NEVER change your own role; the last Super Admin can never be demoted.
router.patch('/:id/role', requireAnyPermission('roles.edit'), async (req, res, next) => {
  try {
    const VALID = ['employee', 'hr_manager', 'recruiter', 'super_admin'];
    const newRole = String(req.body?.role || '').trim();
    const reason = String(req.body?.reason || '').slice(0, 500);
    if (!VALID.includes(newRole)) return res.status(400).json({ error: 'A valid role is required.' });
    if (req.params.id === req.user.id) return res.status(403).json({ error: 'You cannot change your own role.' });

    const emp = await d365.getById(ENTITY, req.params.id, { select: 'hr_hremployeeid,hr_hremployee1,hr_role' });
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const oldRole = toLabel('hr_role', emp.hr_role);
    if (oldRole === newRole) return res.json({ id: req.params.id, oldRole, newRole, changed: false });

    // Safety: never demote the LAST Super Admin (would remove all unrestricted access).
    if (oldRole === 'super_admin' && newRole !== 'super_admin') {
      const { data } = await d365.getList(ENTITY, { select: 'hr_hremployeeid', filter: `hr_role eq ${toValue('hr_role', 'super_admin')}`, top: 5 });
      if ((data || []).length <= 1) return res.status(409).json({ error: 'Cannot demote the last Super Admin.' });
    }

    await d365.update(ENTITY, req.params.id, { hr_role: toValue('hr_role', newRole) });

    // Enrich the audit entry — the audit middleware logs this mutation (action=roles.edit,
    // actor/role, target=:id, outcome); details carries the old→new role and the reason.
    req._audit = { ...(req._audit || {}), action: 'roles.edit', details: JSON.stringify({ employee: emp.hr_hremployee1 || '', oldRole, newRole, reason }) };

    res.json({ id: req.params.id, employee: emp.hr_hremployee1 || '', oldRole, newRole, changed: true });
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id — HR edits anyone; an employee may edit ONLY their OWN
// personal/identity/address/emergency/bank details (ESS self-service). The backend
// whitelist (profile.SELF_EDITABLE) is the security boundary — a hand-crafted
// request cannot touch restricted fields (ID/code/email/dept/designation/manager/
// salary/role/shift/employment-type/joining-date/status).
router.patch('/:id', async (req, res, next) => {
  try {
    const isHRWrite = ['super_admin', 'hr_manager'].includes(req.user.role);
    const isSelf = req.user.id === req.params.id;
    if (!isHRWrite && !isSelf) return res.status(403).json({ error: 'Access denied' });

    const { password, managerId, ...raw } = req.body;

    // RBAC Phase E: role changes are NOT permitted through the generic employee update.
    // They must go through PATCH /:id/role (roles.edit, separately protected + audited).
    // Strip hr_role defensively so a form/hand-crafted request cannot change a role here.
    delete raw.hr_role;

    // Employees editing themselves: keep ONLY the whitelisted fields.
    if (!isHRWrite) {
      Object.keys(raw).forEach(k => { if (!profile.SELF_EDITABLE.has(k)) delete raw[k]; });
    }

    // If HR is changing the WORK email, it must remain a valid company mailbox.
    if (isHRWrite && raw.hr_email !== undefined) {
      const ev = validateCompanyEmail(raw.hr_email, 'Employee');
      if (!ev.ok) return res.status(400).json({ error: ev.reason });
    }
    const idv = validateEmployeeIdentity(raw);
    if (!idv.ok) return res.status(400).json({ error: Object.values(idv.errors)[0], fields: idv.errors });
    Object.assign(raw, idv.values);
    // Passport Submission Due Date is admin-only: for a self edit it was already stripped
    // above (not in SELF_EDITABLE), so this validates only HR-supplied values.
    const pdv = validatePassportDueDate(raw);
    if (!pdv.ok) return res.status(400).json({ error: pdv.reason, fields: { hr_passportduedate: pdv.reason } });

    // Diff against the current record (for audit + verification decisions).
    let current = {};
    try { current = await d365.getByIdResilient(ENTITY, req.params.id, { select: 'hr_hremployee1', optionalSelect: ESS_OPTIONAL_SELECT }); } catch { /* best-effort */ }
    const changes = profile.diffChanges(current, raw);

    // Passport Number becomes MANDATORY for the employee once their admin-set submission
    // due date is reached (Asia/Kolkata) — but ONLY when this save actually changes the
    // Identity section, so Address/Bank/Emergency/Documents saves are never blocked by a
    // missing passport. Self-service only (HR writes are exempt). This is per-employee and
    // date-driven; it is NOT the removed global November-1 rule. Backend enforcement here is
    // authoritative (the UI rule cannot be bypassed via a hand-crafted request).
    if (!isHRWrite) {
      const identityChanged = changes.some(c => IDENTITY_SELF_FIELDS.has(c.field));
      if (identityChanged && isDueReached(current.hr_passportduedate, istDateStr())) {
        const effectivePassport = raw.hr_passport !== undefined ? raw.hr_passport : current.hr_passport;
        if (isPassportEmpty(effectivePassport)) {
          return res.status(400).json({ error: PASSPORT_MANDATORY_MESSAGE, fields: { hr_passport: PASSPORT_MANDATORY_MESSAGE } });
        }
      }
    }

    // Shift change (HR-only) → capture the PRIOR shift + joining date now, so we can
    // append an effective-dated Shift History row after the save (past attendance keeps
    // using the shift that was effective then — never the new one). Best-effort.
    const shiftKeys = ['hr_shiftname', 'hr_shiftstarttime', 'hr_shiftendtime'];
    const shiftChanging = isHRWrite && shiftKeys.some(k => raw[k] !== undefined);
    let shiftPrev = null;
    if (shiftChanging) {
      try { shiftPrev = await d365.getByIdOptional(ENTITY, req.params.id, { select: 'hr_hremployeeid', optionalSelect: 'hr_shiftname,hr_shiftstarttime,hr_shiftendtime,hr_joiningdate' }); }
      catch { shiftPrev = null; }
    }

    // A self-service change to PAN / Aadhaar / Bank / Address requires HR re-verification.
    const needsVerify = !isHRWrite && profile.requiresVerification(changes);
    if (needsVerify) {
      raw.hr_verifystatus = 'pending';
      raw.hr_verifynote = '';
    }

    const updateData = sanitizeEmployee(raw);
    // Allow HR to CLEAR the Passport Submission Due Date. sanitizeEmployee drops empty
    // values and Dataverse keeps the previous value unless we explicitly send null, so an
    // emptied due date would otherwise never clear. HR-only + this one field (self edits
    // already had hr_passportduedate stripped above, so raw won't carry it for them).
    if (isHRWrite && raw.hr_passportduedate !== undefined && isPassportEmpty(raw.hr_passportduedate)) {
      updateData.hr_passportduedate = null;
    }
    if (password && isHRWrite) updateData.hr_password = await authService.hashPassword(password);
    if (isHRWrite && managerId) await bindManager(updateData, managerId);   // only HR can set Reporting Manager
    const emp = await updateStrippingOptionalShift(ENTITY, req.params.id, updateData);

    // Audit every changed field + notify (best-effort; never fails the save).
    const empName = current.hr_hremployee1 || req.user.name || 'Employee';
    if (changes.length) {
      profile.writeAudit({ employeeId: req.params.id, employeeName: empName, changes, updatedBy: req.user.name || req.user.email, action: 'updated' }).catch(() => {});
    }
    profile.notifyUser(req.params.id, 'profile:updated', { verification: needsVerify });
    if (needsVerify) profile.notifyHRVerification({ id: req.params.id, name: empName }).catch(() => {});

    // Append an effective-dated Shift History row when the shift actually changed. The
    // employee's flat shift fields (updated above) remain the "current" mirror; the
    // history table makes past attendance date-correct. Best-effort — never fails the save.
    if (shiftChanging) {
      const newName = raw.hr_shiftname !== undefined ? raw.hr_shiftname : shiftPrev?.hr_shiftname;
      const newStart = raw.hr_shiftstarttime !== undefined ? raw.hr_shiftstarttime : shiftPrev?.hr_shiftstarttime;
      const newEnd = raw.hr_shiftendtime !== undefined ? raw.hr_shiftendtime : shiftPrev?.hr_shiftendtime;
      const actuallyChanged = newName !== shiftPrev?.hr_shiftname || newStart !== shiftPrev?.hr_shiftstarttime || newEnd !== shiftPrev?.hr_shiftendtime;
      if (actuallyChanged) {
        require('../../services/shift-history.service').changeShift({
          employeeId: req.params.id, employeeName: empName,
          shiftName: newName, shiftStart: newStart, shiftEnd: newEnd,
          effectiveFrom: req.body.shiftEffectiveFrom || undefined,   // default = today
          reason: req.body.shiftChangeReason || '',
          changedBy: req.user.name || req.user.email || 'HR',
          joiningDate: shiftPrev?.hr_joiningdate,
          oldShift: { shiftName: shiftPrev?.hr_shiftname, shiftStart: shiftPrev?.hr_shiftstarttime, shiftEnd: shiftPrev?.hr_shiftendtime },
        }).catch((e) => global.logger?.warn?.(`[shift-history] change not recorded for ${req.params.id}: ${e.message}`));
      }
    }

    res.json({ ...emp, _verifystatus: needsVerify ? 'pending' : (raw.hr_verifystatus || current.hr_verifystatus || 'verified'), _pendingVerification: needsVerify });
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/web-checkin — Admin/HR enables or disables an employee's
// Web Check-In access. Default is DISABLED; this is the ONLY way it turns on. The
// change is written as the string flag 'true'/'false' and durably audited
// (hr_profileaudits): admin, employee, old→new, timestamp.
router.patch('/:id/web-checkin', requireAnyPermission('employees.edit'), async (req, res, next) => {
  try {
    const enabled = req.body?.enabled === true || /^(true|yes|1|on)$/i.test(String(req.body?.enabled ?? ''));
    // Read current name + prior value for the audit trail (best-effort).
    let name = 'Employee', prev = false;
    try {
      const e = await d365.getByIdOptional(ENTITY, req.params.id, { select: 'hr_hremployee1', optionalSelect: 'hr_webcheckinenabled' });
      name = e?.hr_hremployee1 || name;
      prev = e?.hr_webcheckinenabled === true || /^(true|yes|1|on)$/i.test(String(e?.hr_webcheckinenabled ?? ''));
    } catch { /* name/prev optional */ }

    await updateStrippingOptionalShift(ENTITY, req.params.id, { hr_webcheckinenabled: enabled ? 'true' : 'false' });

    const admin = req.user.name || req.user.email || 'Admin';
    profile.writeAudit({
      employeeId: req.params.id, employeeName: name,
      changes: [{ field: 'hr_webcheckinenabled', label: 'Web Check-In Access', oldValue: prev ? 'Enabled' : 'Disabled', newValue: enabled ? 'Enabled' : 'Disabled' }],
      updatedBy: admin, action: 'updated',
    }).catch(() => {});
    // Live activity feed (ephemeral) — best-effort, never blocks.
    try { require('../../services/activity.service').record({ category: 'Employee', type: enabled ? 'webcheckin_enabled' : 'webcheckin_disabled', title: `Web Check-In ${enabled ? 'enabled' : 'disabled'}`, name, meta: { by: admin } }); } catch { /* optional */ }

    res.json({ id: req.params.id, employeeName: name, enabled });
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/verify — HR approves / rejects / requests changes.
router.patch('/:id/verify', requireAnyPermission('employees.edit'), async (req, res, next) => {
  try {
    const { action, note } = req.body;   // approve | reject | request_changes
    const map = { approve: 'verified', reject: 'rejected', request_changes: 'changes' };
    const status = map[action];
    if (!status) return res.status(400).json({ error: 'action must be approve, reject or request_changes.' });

    const emp = await updateStrippingOptionalShift(ENTITY, req.params.id, {
      hr_verifystatus: status,
      hr_verifiedby: req.user.name || req.user.email || 'HR',
      hr_verifieddate: new Date().toISOString(),
      hr_verifynote: note || '',
    });
    let name = 'Employee', email = '';
    try { const e = await d365.getById(ENTITY, req.params.id, { select: 'hr_hremployee1,hr_email' }); name = e.hr_hremployee1 || name; email = e.hr_email || ''; } catch {}
    profile.writeAudit({ employeeId: req.params.id, employeeName: name, changes: [{ field: 'hr_verifystatus', label: 'Verification', oldValue: 'pending', newValue: status }], updatedBy: req.user.name || req.user.email, action: action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'changes_requested', approvedBy: req.user.name || req.user.email, note }).catch(() => {});
    profile.notifyUser(req.params.id, 'profile:verified', { status, note: note || '' });
    // On reject / request-changes, email the employee the reason (best-effort).
    if ((action === 'reject' || action === 'request_changes') && email) {
      const label = action === 'reject' ? 'Rejected' : 'Changes Requested';
      const content =
        `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear ${T._esc(name)},</p>` +
        `<p style="margin:0 0 4px;color:#374151;">Your recent profile update has been <strong>${label.toLowerCase()}</strong> by HR.</p>` +
        T.summaryCard('Details', [['Decision', T._esc(label)], ['Reason', T._esc(note || '—')]]) +
        T.banner('Please review the note, update your profile in the HR Portal and resubmit.');
      sendEmail(email, `Profile Update ${label} — Action Needed`, T.layout({ title: 'Profile Update', preheader: `Your profile update was ${label.toLowerCase()}`, content }), { from: hrSender(), cc: mergeCc([infoSender()], { excludeTo: [email], from: hrSender() }), employeeId: req.params.id, meta: { type: 'profile_decision' } })   // §C: HR decision → HR sender, CC info@; employeeId → category suppression
        .catch((e) => global.logger?.warn?.(`[profile] reject email failed: ${e.message}`));
    }
    res.json({ ...emp, _verifystatus: status });
  } catch (err) {
    console.error('[profile/verify] FAILED:', err.message);
    res.status(err.status || 400).json({ error: err.message || 'Failed to update verification' });
  }
});

// Read back both photo fields after a write (best-effort) so the response carries
// the authoritative resolved photo + a version (modifiedon) for cache-busting.
async function readPhotoState(id, fallback = {}) {
  try {
    return await d365.getByIdOptional(ENTITY, id, {
      select: 'hr_hremployeeid', optionalSelect: 'hr_photourl,hr_personalphotourl,hr_photoremoved,modifiedon',
    });
  } catch { return fallback; }
}
const photoResponse = (kind, e) => ({
  ok: true, kind,
  hr_photourl: e.hr_photourl || '',
  hr_personalphotourl: e.hr_personalphotourl || '',
  _photo: resolvePhoto(e),
  modifiedon: e.modifiedon,
});

// PUT /api/employees/:id/photo  { kind:'personal'|'default', fileUrl }
// SECURITY (enforced here, not just in the UI):
//   • kind='personal' → ONLY the employee themselves (req.user.id === :id).
//   • kind='default'  → ONLY HR/Admin.
// Setting one NEVER touches the other (separate columns). 403 on any mismatch.
router.put('/:id/photo', async (req, res, next) => {
  try {
    const kind = req.body?.kind === 'default' ? 'default' : 'personal';
    const isHRWrite = ['super_admin', 'hr_manager'].includes(req.user.role);
    const isSelf = req.user.id === req.params.id;
    if (kind === 'default' && !isHRWrite) return res.status(403).json({ error: 'Only HR/Admin can set the default employee photo.' });
    if (kind === 'personal' && !isSelf) return res.status(403).json({ error: 'You can only change your own personal photo.' });

    const url = validPhotoUrl(req.body?.fileUrl);
    if (url === null) return res.status(400).json({ error: 'Please upload a valid image (JPG, PNG, GIF, WEBP or BMP).' });
    if (!url) return res.status(400).json({ error: 'No photo provided.' });

    const writes = { [PHOTO_FIELD[kind]]: url };
    if (kind === 'personal') writes.hr_photoremoved = 'false';   // a new personal upload un-suppresses the default
    await updateStrippingOptionalShift(ENTITY, req.params.id, writes);
    const fresh = await readPhotoState(req.params.id, writes);
    profile.notifyUser(req.params.id, 'profile:updated', { photo: true });
    res.json(photoResponse(kind, fresh));
  } catch (err) { next(err); }
});

// DELETE /api/employees/:id/photo?kind=personal|default — remove the displayed photo.
// kind='personal' (the employee removing their OWN photo): clears the personal photo
// AND sets hr_photoremoved='true' so the resolver shows INITIALS and does NOT restore
// the CRMONCE default. kind='default' (HR): clears the default column outright. Same
// ownership rules. The Avatar never shows a broken image.
router.delete('/:id/photo', async (req, res, next) => {
  try {
    const kind = req.query.kind === 'default' ? 'default' : 'personal';
    const isHRWrite = ['super_admin', 'hr_manager'].includes(req.user.role);
    const isSelf = req.user.id === req.params.id;
    if (kind === 'default' && !isHRWrite) return res.status(403).json({ error: 'Only HR/Admin can remove the default employee photo.' });
    if (kind === 'personal' && !isSelf) return res.status(403).json({ error: 'You can only remove your own personal photo.' });

    const writes = { [PHOTO_FIELD[kind]]: null };
    if (kind === 'personal') writes.hr_photoremoved = 'true';   // suppress the default → show initials
    await updateStrippingOptionalShift(ENTITY, req.params.id, writes);
    const fresh = await readPhotoState(req.params.id);
    profile.notifyUser(req.params.id, 'profile:updated', { photo: true });
    res.json({ ...photoResponse(kind, fresh), removed: true });
  } catch (err) { next(err); }
});

// GET /api/employees/:id/profile-audit — change history (self or HR)
router.get('/:id/profile-audit', async (req, res, next) => {
  try {
    const isHR = ['super_admin', 'hr_manager'].includes(req.user.role);
    if (!isHR && req.user.id !== req.params.id) return res.status(403).json({ error: 'Access denied' });
    res.json({ data: await profile.readAudit(req.params.id) });
  } catch (err) { next(err); }
});

// ════════════════════════════════════════════════════════════════════════════════
// Employee Lifecycle — Deactivation (Exit) · Long Leave · Reactivation · History
// ════════════════════════════════════════════════════════════════════════════════
// Status model reuses the EXISTING hr_employee_status option-set (no Dataverse change):
//   active | inactive | on_leave   — "on_leave" is surfaced in the UI as "Long Leave".
// History + Long-Leave requests are append-only JSON blobs on the employee record
// (hr_lifecyclejson / hr_longleavejson), written ATOMICALLY with hr_status in a single
// Dataverse update. The immutable security trail is also captured automatically in
// hr_auditlogs (req._audit → audit middleware). Nothing here writes salary/leave rows:
// an approved Long Leave only flips the employee to on_leave, which the existing
// payroll-generation filter (hr_status eq active) already excludes — no new deductions.

// Read the fields the lifecycle transitions need (status + name + the two blobs +
// employment dates). Resilient: a not-yet-provisioned blob column is stripped, so the
// transition still works (history degrades to the durable hr_auditlogs trail).
async function readLifecycleState(id) {
  const e = await d365.getByIdResilient(ENTITY, id, {
    select: 'hr_hremployeeid,hr_hremployee1,hr_status',
    optionalSelect: 'hr_relievingdate,hr_joiningdate,hr_lifecyclejson,hr_longleavejson',
  });
  return e;
}
const statusLabel = (e) => toLabel('hr_employee_status', e?.hr_status);
const liveFeed = (payload) => { try { require('../../services/activity.service').record({ category: 'Employee', ...payload }); } catch { /* optional */ } };

// PATCH /api/employees/:id/deactivate — HR-authorised Employee Exit.
// Body: { relievingDate (required), exitReason (Resigned|Terminated|Contract Ended|Other), remarks? }
router.patch('/:id/deactivate', requireAnyPermission('employees.deactivate'), async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) return res.status(403).json({ error: 'You cannot deactivate yourself.' });
    const relievingDate = dateOnly(req.body?.relievingDate);
    if (!relievingDate) return res.status(400).json({ error: 'A valid Relieving Date is required.' });
    const exitReason = String(req.body?.exitReason || '').trim();
    if (!lifecycle.isValidExitReason(exitReason)) return res.status(400).json({ error: `Exit Reason must be one of: ${lifecycle.EXIT_REASONS.join(', ')}.` });
    const remarks = String(req.body?.remarks || '').slice(0, 2000);

    const emp = await readLifecycleState(req.params.id);
    if (!emp || !emp.hr_hremployeeid) return res.status(404).json({ error: 'Employee not found.' });
    const prev = statusLabel(emp);
    const guard = lifecycle.validateDeactivate(prev);
    if (!guard.ok) return res.status(409).json({ error: guard.reason });

    const event = lifecycle.buildEvent({
      action: lifecycle.ACTION.DEACTIVATE, prevStatus: prev, newStatus: lifecycle.STATUS.INACTIVE,
      effectiveDate: relievingDate, reason: exitReason, remarks,
      by: req.user.name || req.user.email || 'HR', byId: req.user.id,
    });
    // Single atomic write: status + relieving date + appended history.
    await updateStrippingOptionalShift(ENTITY, req.params.id, {
      hr_status: toValue('hr_employee_status', lifecycle.STATUS.INACTIVE),
      hr_relievingdate: relievingDate,
      hr_lifecyclejson: lifecycle.appendToBlob(emp.hr_lifecyclejson, event),
    });

    req._audit = { ...(req._audit || {}), action: 'employees.deactivate', details: JSON.stringify({ employee: emp.hr_hremployee1 || '', relievingDate, exitReason, remarks }) };
    liveFeed({ type: 'employee_deactivated', title: 'Employee Deactivated', name: emp.hr_hremployee1, meta: { by: event.by, exitReason, relievingDate } });
    res.json({ id: req.params.id, employee: emp.hr_hremployee1 || '', previousStatus: prev, status: lifecycle.STATUS.INACTIVE, relievingDate, exitReason, event });
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/reactivate — HR-authorised rejoin from Inactive or Long Leave.
// Body: { joiningDate (required = actual rejoining date), reason (required), remarks? }
router.patch('/:id/reactivate', requireAnyPermission('employees.reactivate'), async (req, res, next) => {
  try {
    if (req.params.id === req.user.id) return res.status(403).json({ error: 'You cannot reactivate yourself.' });
    const joiningDate = dateOnly(req.body?.joiningDate);
    if (!joiningDate) return res.status(400).json({ error: 'A valid Rejoining Date is required.' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reactivation / rehire reason is required.' });
    const remarks = String(req.body?.remarks || '').slice(0, 2000);

    const emp = await readLifecycleState(req.params.id);
    if (!emp || !emp.hr_hremployeeid) return res.status(404).json({ error: 'Employee not found.' });
    const prev = statusLabel(emp);
    const guard = lifecycle.validateReactivate(prev);
    if (!guard.ok) return res.status(409).json({ error: guard.reason });

    const event = lifecycle.buildEvent({
      action: lifecycle.ACTION.REACTIVATE, prevStatus: prev, newStatus: lifecycle.STATUS.ACTIVE,
      effectiveDate: joiningDate, reason, remarks,
      by: req.user.name || req.user.email || 'HR', byId: req.user.id,
    });
    // Preserve the previous relieving date / Long-Leave dates (historical records are never
    // overwritten). When returning from Long Leave, CLOSE the open request (its proof doc is
    // retained). Status + history (+ closed request) go in one atomic write.
    const writes = {
      hr_status: toValue('hr_employee_status', lifecycle.STATUS.ACTIVE),
      hr_lifecyclejson: lifecycle.appendToBlob(emp.hr_lifecyclejson, event),
    };
    let closedLongLeaveId = null;
    if (prev === lifecycle.STATUS.LONG_LEAVE) {
      const open = lifecycle.openLongLeave(emp.hr_longleavejson);
      if (open) {
        closedLongLeaveId = open.id;
        writes.hr_longleavejson = lifecycle.replaceInBlob(emp.hr_longleavejson, open.id, {
          status: lifecycle.LL_STATUS.CLOSED, returnedDate: joiningDate, closedBy: event.by, closedAt: event.at,
        });
      }
    }
    await updateStrippingOptionalShift(ENTITY, req.params.id, writes);

    req._audit = { ...(req._audit || {}), action: 'employees.reactivate', details: JSON.stringify({ employee: emp.hr_hremployee1 || '', fromStatus: prev, joiningDate, reason, remarks, closedLongLeaveId }) };
    liveFeed({ type: 'employee_reactivated', title: 'Employee Reactivated', name: emp.hr_hremployee1, meta: { by: event.by, fromStatus: prev, joiningDate } });
    res.json({ id: req.params.id, employee: emp.hr_hremployee1 || '', previousStatus: prev, status: lifecycle.STATUS.ACTIVE, joiningDate, event, closedLongLeaveId });
  } catch (err) { next(err); }
});

// POST /api/employees/:id/long-leave — HR submits a Long-Leave request on behalf of an
// employee. Body: { leaveType (reason type), startDate, expectedReturnDate, docId (mandatory
// supporting proof), remarks? }. The proof is uploaded via the existing /api/documents/upload
// mechanism and MUST already belong to this employee. The request starts Pending; the
// employee's status is NOT changed until it is approved.
router.post('/:id/long-leave', requireAnyPermission('employees.longleave'), async (req, res, next) => {
  try {
    const leaveType = String(req.body?.leaveType || req.body?.reasonType || '').trim();
    if (!leaveType) return res.status(400).json({ error: 'A Leave Type / Reason is required.' });
    const startDate = dateOnly(req.body?.startDate);
    const expectedReturnDate = dateOnly(req.body?.expectedReturnDate);
    if (!startDate) return res.status(400).json({ error: 'A valid Long-Leave Start Date is required.' });
    if (!expectedReturnDate) return res.status(400).json({ error: 'A valid Expected Return Date is required.' });
    if (expectedReturnDate < startDate) return res.status(400).json({ error: 'Expected Return Date cannot be before the Start Date.' });
    const docId = String(req.body?.docId || '').trim();
    if (!docId) return res.status(400).json({ error: 'A supporting document (proof) is required for Long Leave.' });
    const remarks = String(req.body?.remarks || '').slice(0, 2000);

    const emp = await readLifecycleState(req.params.id);
    if (!emp || !emp.hr_hremployeeid) return res.status(404).json({ error: 'Employee not found.' });
    const prev = statusLabel(emp);
    const guard = lifecycle.validateLongLeaveSubmit(prev, emp.hr_longleavejson);
    if (!guard.ok) return res.status(409).json({ error: guard.reason });

    // The proof document must exist AND be associated with THIS employee (never trust the client).
    let proof;
    try { proof = await d365.getByIdOptional(DOC_ENTITY, docId, { select: 'hr_hrdocumentid,_hr_hremployee_value', optionalSelect: 'hr_name,hr_fileurl' }); }
    catch { proof = null; }
    if (!proof || !proof.hr_hrdocumentid || proof._hr_hremployee_value !== req.params.id) {
      return res.status(400).json({ error: 'The supporting document is invalid or does not belong to this employee. Upload the proof for this employee first, then submit.' });
    }

    const reqId = require('crypto').randomUUID();
    const now = new Date().toISOString();
    const request = {
      id: reqId, status: lifecycle.LL_STATUS.PENDING,
      leaveType, startDate, expectedReturnDate, remarks, docId,
      docName: proof.hr_name || '', docUrl: proof.hr_fileurl || '',
      requestedBy: req.user.name || req.user.email || 'HR', requestedById: req.user.id, requestedAt: now,
    };
    const event = lifecycle.buildEvent({
      action: lifecycle.ACTION.LONG_LEAVE_REQUESTED, prevStatus: prev, newStatus: prev,
      effectiveDate: startDate, reason: leaveType, remarks, docId,
      by: request.requestedBy, byId: req.user.id, at: now,
    });
    // Request + history appended; employee status unchanged until approval.
    await updateStrippingOptionalShift(ENTITY, req.params.id, {
      hr_longleavejson: lifecycle.appendToBlob(emp.hr_longleavejson, request),
      hr_lifecyclejson: lifecycle.appendToBlob(emp.hr_lifecyclejson, event),
    });

    req._audit = { ...(req._audit || {}), action: 'employees.longleave', details: JSON.stringify({ employee: emp.hr_hremployee1 || '', op: 'submit', reqId, leaveType, startDate, expectedReturnDate }) };
    liveFeed({ type: 'long_leave_requested', title: 'Long Leave Requested', name: emp.hr_hremployee1, meta: { by: request.requestedBy, leaveType, startDate, expectedReturnDate } });
    res.status(201).json({ id: req.params.id, employee: emp.hr_hremployee1 || '', request });
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/long-leave/:reqId — HR approves or rejects a pending Long-Leave
// request. Body: { action: 'approve'|'reject', remarks? }. Approval flips the employee to
// on_leave (Long Leave); rejection leaves the status unchanged. Only a PENDING request can
// be decided (duplicate/replay-safe).
router.patch('/:id/long-leave/:reqId', requireAnyPermission('employees.longleave'), async (req, res, next) => {
  try {
    const action = String(req.body?.action || '').toLowerCase();
    if (action !== 'approve' && action !== 'reject') return res.status(400).json({ error: "action must be 'approve' or 'reject'." });
    const remarks = String(req.body?.remarks || '').slice(0, 2000);

    const emp = await readLifecycleState(req.params.id);
    if (!emp || !emp.hr_hremployeeid) return res.status(404).json({ error: 'Employee not found.' });
    const request = lifecycle.findLongLeave(emp.hr_longleavejson, req.params.reqId);
    if (!request) return res.status(404).json({ error: 'Long-Leave request not found.' });
    if (request.status !== lifecycle.LL_STATUS.PENDING) return res.status(409).json({ error: `This Long-Leave request is already ${request.status}.` });

    const prev = statusLabel(emp);
    const by = req.user.name || req.user.email || 'HR';
    const now = new Date().toISOString();
    const approved = action === 'approve';

    if (approved && prev !== lifecycle.STATUS.ACTIVE) {
      return res.status(409).json({ error: 'Only an active employee can be placed on Long Leave.' });
    }

    const newStatus = approved ? lifecycle.STATUS.LONG_LEAVE : prev;
    const event = lifecycle.buildEvent({
      action: approved ? lifecycle.ACTION.LONG_LEAVE_APPROVED : lifecycle.ACTION.LONG_LEAVE_REJECTED,
      prevStatus: prev, newStatus, effectiveDate: request.startDate, reason: request.leaveType,
      remarks: remarks || request.remarks || '', docId: request.docId, by, byId: req.user.id, at: now,
    });
    const writes = {
      hr_longleavejson: lifecycle.replaceInBlob(emp.hr_longleavejson, request.id, {
        status: approved ? lifecycle.LL_STATUS.APPROVED : lifecycle.LL_STATUS.REJECTED,
        decidedBy: by, decidedAt: now, decisionRemarks: remarks || '',
      }),
      hr_lifecyclejson: lifecycle.appendToBlob(emp.hr_lifecyclejson, event),
    };
    if (approved) writes.hr_status = toValue('hr_employee_status', lifecycle.STATUS.LONG_LEAVE);
    await updateStrippingOptionalShift(ENTITY, req.params.id, writes);

    req._audit = { ...(req._audit || {}), action: 'employees.longleave', details: JSON.stringify({ employee: emp.hr_hremployee1 || '', op: action, reqId: request.id, newStatus }) };
    liveFeed({ type: approved ? 'long_leave_approved' : 'long_leave_rejected', title: `Long Leave ${approved ? 'Approved' : 'Rejected'}`, name: emp.hr_hremployee1, meta: { by, leaveType: request.leaveType } });
    res.json({ id: req.params.id, employee: emp.hr_hremployee1 || '', previousStatus: prev, status: newStatus, decision: action, reqId: request.id, event });
  } catch (err) { next(err); }
});

// GET /api/employees/:id/lifecycle — the profile Lifecycle History (append-only) + the
// employee's Long-Leave requests. Self or HR only; read-only (history is never editable).
router.get('/:id/lifecycle', async (req, res, next) => {
  try {
    const isHR = ['super_admin', 'hr_manager'].includes(req.user.role);
    if (!isHR && req.user.id !== req.params.id) return res.status(403).json({ error: 'Access denied' });
    const emp = await readLifecycleState(req.params.id);
    if (!emp || !emp.hr_hremployeeid) return res.status(404).json({ error: 'Employee not found.' });
    const history = lifecycle.parseJsonArray(emp.hr_lifecyclejson).slice().reverse();   // newest first
    const longLeave = lifecycle.parseJsonArray(emp.hr_longleavejson).slice().reverse();
    res.json({
      id: req.params.id, employee: emp.hr_hremployee1 || '',
      status: statusLabel(emp), relievingDate: emp.hr_relievingdate || '',
      history, longLeave,
    });
  } catch (err) { next(err); }
});

// DELETE /api/employees/:id (soft delete) — legacy quick-deactivate (no exit metadata).
// The richer Employee Exit flow is PATCH /:id/deactivate. Kept for backward compatibility.
router.delete('/:id', requireAnyPermission('employees.delete'), async (req, res, next) => {
  try {
    await d365.update(ENTITY, req.params.id, { hr_status: toValue('hr_employee_status', 'inactive') });
    res.json({ message: 'Employee deactivated' });
  } catch (err) { next(err); }
});

// GET /api/employees/meta/departments
router.get('/meta/departments', async (req, res, next) => {
  try {
    const result = await d365.getList(d365.constructor.entities.department, {
      select: 'hr_hrdepartmentid,hr_hrdepartment1',
      orderby: 'hr_hrdepartment1 asc',
    });
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/employees/verifications/pending — HR queue of profiles awaiting review.
router.get('/verifications/pending', requireAnyPermission('employees.edit'), async (req, res, next) => {
  try {
    const { data } = await d365.getListOptional(ENTITY, {
      select: 'hr_hremployeeid,hr_hremployee1,hr_department,hr_etimecode',
      optionalSelect: `${MASTER_FIELDS},${VERIFY_FIELDS}`,
      top: 5000,
    });
    const pending = (data || []).filter(e => e.hr_verifystatus === 'pending');
    const rows = await Promise.all(pending.map(async (e) => {
      const pc = await profile.readPendingChanges(e.hr_hremployeeid);
      return {
        id: e.hr_hremployeeid, code: employeeIdOf(e), name: e.hr_hremployee1,
        department: e.hr_department || '', status: 'pending',
        sections: pc.sections, changes: pc.changes, submittedOn: pc.submittedOn,
      };
    }));
    res.json({ data: rows, count: rows.length });
  } catch (err) { next(err); }
});

// POST /api/employees/meta/backfill-codes — assign an Employee ID (EMP1001+) to
// employees who don't have one, AND set the default Reporting Manager (CEO) for
// employees who have none. Never overwrites existing values.
router.post('/meta/backfill-codes', requireAnyPermission('employees.edit'), async (req, res, next) => {
  try {
    const { data } = await d365.getListOptional(ENTITY, { select: 'hr_hremployeeid,_hr_manager_value,createdon', optionalSelect: 'hr_employeeid', top: 5000, orderby: 'createdon asc' });
    let max = 0;
    for (const e of data || []) { const m = EMP_CODE_RE.exec(e.hr_employeeid || ''); if (m) max = Math.max(max, parseInt(m[1], 10)); }
    const defMgr = await defaultManagerId();
    let assigned = 0, managers = 0;
    for (const e of data || []) {
      const payload = {};
      if (!String(e.hr_employeeid || '').trim()) { max += 1; payload.hr_employeeid = 'EMP' + String(max).padStart(4, '0'); assigned++; }
      const needsMgr = defMgr && !e._hr_manager_value && e.hr_hremployeeid !== defMgr;
      if (needsMgr) { await bindManager(payload, defMgr); managers++; }
      if (Object.keys(payload).length) await updateStrippingOptionalShift(ENTITY, e.hr_hremployeeid, payload);
    }
    res.json({ message: `Assigned ${assigned} Employee ID(s) and ${managers} default manager(s)`, assigned, managers });
  } catch (err) { next(err); }
});

// Find an employee by eTime Employee ID (EMP1039) or Empcode (device code). Each
// lookup is guarded so a not-yet-provisioned column degrades instead of throwing.
async function findByEtime(employeeId, empcode) {
  if (employeeId) {
    try {
      const { data } = await d365.getList(ENTITY, { select: 'hr_hremployeeid', filter: `hr_employeeid eq '${employeeId}'`, top: 1 });
      if (data?.[0]) return data[0];
    } catch { /* column may not exist yet */ }
  }
  if (empcode) {
    try {
      const { data } = await d365.getList(ENTITY, { select: 'hr_hremployeeid', filter: `hr_etimecode eq '${empcode}'`, top: 1 });
      if (data?.[0]) return data[0];
    } catch { /* ignore */ }
  }
  return null;
}

// POST /api/employees/meta/sync-etime — sync employees FROM eTime. Body:
// { employees: [{ employeeId:'EMP1039', empcode:'40', name, department, designation,
//   shift, status }] }. Stores BOTH Employee ID + Empcode. Matches an existing
// employee by Employee ID then Empcode → NEVER duplicates. eTime is authoritative:
// a provided Employee ID is never overwritten with a generated one.
router.post('/meta/sync-etime', requireAnyPermission('employees.edit'), async (req, res, next) => {
  try {
    const rows = Array.isArray(req.body?.employees) ? req.body.employees : (Array.isArray(req.body) ? req.body : []);
    if (!rows.length) return res.status(400).json({ error: 'Provide an "employees" array from the eTime export.' });
    let created = 0, updated = 0, skipped = 0; const errors = [];
    for (const r of rows) {
      const employeeId = String(r.employeeId ?? r.employeeid ?? r.empid ?? '').trim();
      const empcode = String(r.empcode ?? r.employeecode ?? r.code ?? '').trim();
      const name = String(r.name ?? r.employeename ?? '').trim();
      if (!employeeId && !empcode) { skipped++; continue; }
      try {
        const existing = await findByEtime(employeeId, empcode);
        const payload = {};
        if (employeeId) payload.hr_employeeid = employeeId;
        if (empcode) payload.hr_etimecode = empcode;
        if (name) payload.hr_hremployee1 = name;
        if (r.department) payload.hr_department = String(r.department);
        if (r.designation) payload.hr_designation = String(r.designation);
        if (r.shift) payload.hr_shiftname = String(r.shift);
        if (r.status) payload.hr_status = toValue('hr_employee_status', String(r.status).toLowerCase());
        if (existing) {
          await robustWrite('update', ENTITY, existing.hr_hremployeeid, payload);
          updated++;
        } else {
          if (!name) { skipped++; continue; }   // need at least a name to create
          if (payload.hr_status === undefined) payload.hr_status = toValue('hr_employee_status', 'active');
          await robustWrite('create', ENTITY, null, payload);
          created++;
        }
      } catch (e) { errors.push({ employeeId, empcode, error: e.message }); }
    }
    res.json({ message: `eTime sync — ${created} created, ${updated} updated, ${skipped} skipped`, created, updated, skipped, errors: errors.slice(0, 25) });
  } catch (err) { next(err); }
});

module.exports = router;
// Exposed for access-control / resolver unit tests.
module.exports.assertEmployeeActive = assertEmployeeActive;   // active-employee gate (attendance/leave reuse this)
module.exports.resolvePhoto = resolvePhoto;
module.exports.validPhotoUrl = validPhotoUrl;
module.exports.maxEmployeeCodeNumber = maxEmployeeCodeNumber;
module.exports.nextEmployeeId = nextEmployeeId;
