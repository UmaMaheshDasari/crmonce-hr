/**
 * Server-side notification label renderer — a CommonJS mirror of the frontend
 * `frontend/src/utils/notification-labels.js` getLabel(). It turns a socket
 * (event, payload) into the SAME human-readable string the bell shows live, so a
 * persisted notification stores only that rendered title — never the raw payload
 * (names / amounts / remarks). This matches the existing M4 privacy decision for
 * the client-side bell (the live bell already persists `label`, not `payload`).
 *
 * Keep this in sync with the frontend getLabel. It must NEVER throw on a null /
 * malformed payload (persistence is best-effort and must not break notifyUser).
 */
// Human names for every self-service request type that can raise a `request:new`
// notification. Keep in sync with the frontend mirror. Unmapped → neutral "request".
const REQUEST_TYPE_LABELS = {
  leave: 'leave',
  late_login: 'Late Login',
  early_logout: 'Early Logout',
  late_permission: 'late permission',
  missing_punch: 'attendance correction',
  wfh: 'WFH',
  permission: 'permission',
  on_duty: 'On Duty',
  client_visit: 'Client Visit',
  business_travel: 'Business Travel',
};

function getLabel(evt, payload) {
  payload = payload && typeof payload === 'object' ? payload : {};
  const inr = (v) => `₹${Number(v).toLocaleString('en-IN')}`;
  switch (evt) {
    case 'leave:updated': return `Leave request ${payload.status || 'updated'}`;
    case 'leave:pending': return `New leave request${payload.employeeName ? ` from ${payload.employeeName}` : ''} pending approval`;
    case 'leave:reminder': return payload.message || 'Please apply leave for your absent days';
    case 'compoff:pending': return `Comp-off request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
    case 'compoff:granted': return `Comp-off granted${payload.days ? ` — ${payload.days} day(s)` : ''}`;
    case 'compoff:raised': return `Comp-off raised${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
    case 'compoff:approved': return `Your comp-off was approved${payload.workedDate ? ` (${payload.workedDate})` : ''}`;
    case 'compoff:rejected': return `Your comp-off request was rejected${payload.remarks ? `: ${payload.remarks}` : ''}`;
    case 'compoff:cancelled': return `Comp-off cancelled${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
    case 'compoff:expired': return `Comp-off expired${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
    case 'histattendance:pending': return `Attendance regularization${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.date ? ` for ${payload.date}` : ''}`;
    case 'histattendance:submitted': return `Attendance regularization submitted${payload.date ? ` for ${payload.date}` : ''}`;
    case 'histattendance:approved': return `Your attendance regularization was approved${payload.date ? ` (${payload.date})` : ''}`;
    case 'histattendance:rejected': return `Your attendance regularization was rejected${payload.date ? ` (${payload.date})` : ''}`;
    case 'latelogin:submitted': {
      // Type-aware: an Early Logout submission must NOT read as "Late-login".
      const kind = payload.requestType === 'early_logout' ? 'Early Logout' : 'Late Login';
      return `${kind} request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.date ? ` for ${payload.date}` : ''}`;
    }
    case 'attendance:alert': return payload.message || payload.issue || 'Attendance alert';
    case 'payroll:recalc_needed':
    case 'payroll:needs_regeneration': return payload.message || `Payroll needs regeneration${payload.month ? ` for ${payload.month}` : ''}`;
    case 'payroll:processed': return `Payroll processed${payload.month ? ` for ${payload.month}` : ''}`;
    case 'recruitment:new_applicant': return `New applicant${payload.jobTitle ? ` for ${payload.jobTitle}` : ''}`;
    case 'attendance:anomaly': return `Attendance issue${payload.date ? ` on ${payload.date}` : ''}${payload.issue ? `: ${payload.issue}` : ''}`;
    case 'request:new': {
      // Name the request by its ACTUAL type. The old code mapped every type except
      // 'late_permission' to "leave", so e.g. a Missing-Punch / Attendance-Correction
      // request wrongly showed as "New leave request". Unknown types fall back to the
      // neutral "request", never "leave".
      const kind = REQUEST_TYPE_LABELS[payload.requestType] || 'request';
      return `New ${kind} request from ${payload.employeeName || 'an employee'}`;
    }
    case 'goal:assigned': return `New goal assigned: ${payload.title || 'Goal'}${payload.assignedBy ? ` by ${payload.assignedBy}` : ''}`;
    case 'goal:reassigned': return `Goal re-assigned away: ${payload.title || 'Goal'}${payload.assignedBy ? ` by ${payload.assignedBy}` : ''}`;
    case 'profile:updated': return payload.verification ? 'Profile updated — pending HR verification' : 'Profile updated successfully';
    case 'profile:verification': return `Profile verification pending: ${payload.employeeName || 'an employee'}`;
    case 'profile:verified': {
      const s = payload.status === 'verified' ? 'approved' : payload.status === 'rejected' ? 'rejected' : 'sent back for changes';
      return `Your profile was ${s}`;
    }
    case 'advance:requested': return `Advance salary request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.amount ? ` — ${inr(payload.amount)}` : ''}`;
    case 'advance:approved': return `Your advance salary was approved${payload.amount ? ` — ${inr(payload.amount)}` : ''}`;
    case 'advance:rejected': return 'Your advance salary request was rejected';
    case 'document:pending': return `Document to verify: ${payload.docName || 'a document'} from ${payload.employeeName || 'an employee'}`;
    case 'document:verified': {
      const s = payload.status === 'verified' ? 'approved' : payload.status === 'rejected' ? 'rejected' : 're-upload requested';
      return `Document ${payload.docName || ''} — ${s}${payload.remarks ? `: ${payload.remarks}` : ''}`;
    }
    default:
      // Humanize any unmapped event ("leave:pending" → "Leave Pending").
      return String(evt || 'Notification').replace(/[:_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

module.exports = { getLabel };
