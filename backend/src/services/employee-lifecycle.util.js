/**
 * Employee Lifecycle — PURE helpers (no I/O, fully unit-testable).
 *
 * Models the three HR-authorised lifecycle transitions and the two JSON-blob stores
 * that back them on the employee record (written atomically with hr_status in a single
 * Dataverse update — see employee.routes.js):
 *
 *   hr_lifecyclejson   → append-only history of every transition (prev→new status,
 *                        action, effective date, reason, remarks, doc ref, actor, ts).
 *   hr_longleavejson   → the employee's Long-Leave requests (pending/approved/rejected/
 *                        closed) with the mandatory supporting-document reference.
 *
 * Status model (reuses the EXISTING hr_employee_status option-set — no Dataverse change):
 *   active | inactive | on_leave      ("on_leave" is surfaced in the UI as "Long Leave")
 *
 * Nothing here writes salary/leave records — Long Leave never injects paid/LOP days into
 * the payroll engine; an approved Long Leave simply flips the employee to `on_leave`,
 * which the existing payroll-generation filter (hr_status eq active) already excludes.
 */

// Canonical employee-status labels (match picklist.js hr_employee_status keys).
const STATUS = Object.freeze({ ACTIVE: 'active', INACTIVE: 'inactive', LONG_LEAVE: 'on_leave' });

// Lifecycle action types recorded in history.
const ACTION = Object.freeze({
  DEACTIVATE: 'deactivate',
  REACTIVATE: 'reactivate',
  LONG_LEAVE_REQUESTED: 'long_leave_requested',
  LONG_LEAVE_APPROVED: 'long_leave_approved',
  LONG_LEAVE_REJECTED: 'long_leave_rejected',
  LONG_LEAVE_CLOSED: 'long_leave_closed',
});

// Allowed exit reasons for deactivation (employee exit).
const EXIT_REASONS = Object.freeze(['Resigned', 'Terminated', 'Contract Ended', 'Other']);

// Long-Leave request lifecycle states.
const LL_STATUS = Object.freeze({ PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected', CLOSED: 'closed' });

/** Parse a JSON-array blob safely → always an array (never throws). */
function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw === null || raw === undefined || raw === '') return [];
  try { const v = JSON.parse(String(raw)); return Array.isArray(v) ? v : []; }
  catch { return []; }
}

/** Append one event to a JSON-array blob → the new JSON string (append-only; never mutates input). */
function appendToBlob(raw, entry) {
  const arr = parseJsonArray(raw);
  arr.push(entry);
  return JSON.stringify(arr);
}

/** Replace one request (matched by id) inside a JSON-array blob → new JSON string. */
function replaceInBlob(raw, id, patch) {
  const arr = parseJsonArray(raw).map((r) => (r && r.id === id ? { ...r, ...patch } : r));
  return JSON.stringify(arr);
}

/** The employee's open (pending OR approved-but-not-closed) Long-Leave request, if any. */
function openLongLeave(raw) {
  return parseJsonArray(raw).find((r) => r && (r.status === LL_STATUS.PENDING || r.status === LL_STATUS.APPROVED)) || null;
}

/** A Long-Leave request by id. */
function findLongLeave(raw, id) {
  return parseJsonArray(raw).find((r) => r && r.id === id) || null;
}

// ── Transition guards (duplicate / conflicting transition prevention) ───────────

/** Deactivation is valid only from `active`. Already-inactive → conflict; on-leave → must reactivate/close first. */
function validateDeactivate(currentLabel) {
  if (currentLabel === STATUS.INACTIVE) return { ok: false, reason: 'Employee is already inactive.' };
  if (currentLabel === STATUS.LONG_LEAVE) return { ok: false, reason: 'Employee is on Long Leave. Reactivate (or close the Long Leave) before deactivating.' };
  return { ok: true };
}

/** Reactivation is valid only from `inactive` or `on_leave` (Long Leave). */
function validateReactivate(currentLabel) {
  if (currentLabel === STATUS.ACTIVE) return { ok: false, reason: 'Employee is already active.' };
  if (currentLabel !== STATUS.INACTIVE && currentLabel !== STATUS.LONG_LEAVE) {
    return { ok: false, reason: 'Only an Inactive or Long-Leave employee can be reactivated.' };
  }
  return { ok: true };
}

/** A new Long-Leave request is allowed only for an ACTIVE employee with no open request. */
function validateLongLeaveSubmit(currentLabel, longLeaveRaw) {
  if (currentLabel !== STATUS.ACTIVE) return { ok: false, reason: 'Long Leave can only be requested for an active employee.' };
  if (openLongLeave(longLeaveRaw)) return { ok: false, reason: 'This employee already has an open Long-Leave request.' };
  return { ok: true };
}

/** Validate the exit-reason value against the allowed set. */
function isValidExitReason(reason) { return EXIT_REASONS.includes(String(reason)); }

/**
 * Build a history event (shape consumed by the profile Lifecycle History panel).
 * All fields are plain data; the caller supplies actor + resolved values.
 */
function buildEvent({ action, prevStatus, newStatus, effectiveDate = '', reason = '', remarks = '', docId = '', by = '', byId = '', at }) {
  return {
    action,
    prevStatus: prevStatus || '',
    newStatus: newStatus || '',
    effectiveDate: effectiveDate || '',
    reason: reason || '',
    remarks: remarks || '',
    docId: docId || '',
    by: by || '',
    byId: byId || '',
    at: at || new Date().toISOString(),
  };
}

module.exports = {
  STATUS, ACTION, EXIT_REASONS, LL_STATUS,
  parseJsonArray, appendToBlob, replaceInBlob, openLongLeave, findLongLeave,
  validateDeactivate, validateReactivate, validateLongLeaveSubmit, isValidExitReason,
  buildEvent,
};
