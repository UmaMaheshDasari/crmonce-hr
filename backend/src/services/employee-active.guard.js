/**
 * Active-employee guard — shared by every operation reserved for ACTIVE employees
 * (web check-in/out, leave apply, device-sync ingestion). When an employee has been
 * deactivated (Exit → inactive) or put on Long Leave (on_leave), all such operations
 * must STOP for them.
 *
 * Kept as a tiny standalone service (only d365 + picklist) so attendance/leave can
 * require it without pulling the whole employee routes module (no require cycle).
 */
const d365 = require('./d365.service');
const { toLabel } = require('./picklist');

const EMP = d365.constructor.entities.employee;
const ACTIVE = 'active';
const ON_LEAVE = 'on_leave';

/**
 * Resolve an employee's current status label ('active' | 'inactive' | 'on_leave'),
 * or undefined when it can't be read. Best-effort — never throws.
 */
async function currentStatusLabel(employeeId) {
  try {
    const e = await d365.getByIdOptional(EMP, employeeId, { select: 'hr_hremployeeid', optionalSelect: 'hr_status' });
    return toLabel('hr_employee_status', e?.hr_status);
  } catch { return undefined; }
}

/**
 * Throw a 403-tagged error when `employeeId` is NOT active. A status that can't be read
 * is treated as "allow" (fail-open on read error only) so a transient Dataverse blip
 * never wrongly blocks a legitimate active employee.
 * @param {string} employeeId
 * @param {{action?:string}} [opts]  verb for the error message, e.g. 'punch attendance'
 */
async function assertEmployeeActive(employeeId, { action = 'perform this action' } = {}) {
  const label = await currentStatusLabel(employeeId);
  if (label === undefined || label === null) return;        // unreadable → don't block
  if (label === ACTIVE) return;
  const human = label === ON_LEAVE ? 'on Long Leave' : 'inactive';
  const err = new Error(`This employee is ${human} and cannot ${action}.`);
  err.status = 403;
  throw err;
}

/** Pure predicate: is this status label the ACTIVE state? */
function isActiveLabel(label) { return label === ACTIVE; }

module.exports = { assertEmployeeActive, currentStatusLabel, isActiveLabel, ACTIVE, ON_LEAVE };
