/**
 * Notification label helpers — the shared, PURE logic behind the notification bell
 * (NotificationBell.jsx). Kept framework-free (no React/JSX) so it is unit-testable
 * with plain `node:test` like the other src/utils helpers.
 *
 * getLabel(event, payload) builds the human-readable text for a socket event. It is
 * called both when a live notification arrives (to pre-render the label that gets
 * persisted — the raw payload is NOT stored) and as a render-time fallback. It never
 * throws on a null / undefined / malformed payload.
 *
 * isValidNotif(n) screens entries read back from localStorage so a hand-edited or
 * corrupted value can't break rendering.
 */

// Human names for every self-service request type that can raise a `request:new`
// notification. Keep in sync with the backend mirror. Unmapped → neutral "request".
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

export function getLabel(evt, payload) {
  payload = payload && typeof payload === 'object' ? payload : {};
  if (evt === 'leave:updated') return `Leave request ${payload.status || 'updated'}`;
  if (evt === 'leave:pending') return `New leave request${payload.employeeName ? ` from ${payload.employeeName}` : ''} pending approval`;
  if (evt === 'leave:reminder') return payload.message || 'Please apply leave for your absent days';
  if (evt === 'compoff:pending') return `Comp-off request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
  if (evt === 'compoff:granted') return `Comp-off granted${payload.days ? ` — ${payload.days} day(s)` : ''}`;
  if (evt === 'compoff:raised') return `Comp-off raised${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
  if (evt === 'compoff:approved') return `Your comp-off was approved${payload.workedDate ? ` (${payload.workedDate})` : ''}`;
  if (evt === 'compoff:rejected') return `Your comp-off request was rejected${payload.remarks ? `: ${payload.remarks}` : ''}`;
  if (evt === 'compoff:cancelled') return `Comp-off cancelled${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
  if (evt === 'compoff:expired') return `Comp-off expired${payload.workedDate ? ` for ${payload.workedDate}` : ''}`;
  if (evt === 'histattendance:pending') return `Attendance regularization${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.date ? ` for ${payload.date}` : ''}`;
  if (evt === 'histattendance:submitted') return `Attendance regularization submitted${payload.date ? ` for ${payload.date}` : ''}`;
  if (evt === 'histattendance:approved') return `Your attendance regularization was approved${payload.date ? ` (${payload.date})` : ''}`;
  if (evt === 'histattendance:rejected') return `Your attendance regularization was rejected${payload.date ? ` (${payload.date})` : ''}`;
  if (evt === 'latelogin:submitted') {
    // Type-aware: an Early Logout submission must NOT read as "Late-login".
    const kind = payload.requestType === 'early_logout' ? 'Early Logout' : 'Late Login';
    return `${kind} request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.date ? ` for ${payload.date}` : ''}`;
  }
  if (evt === 'attendance:alert') return payload.message || payload.issue || 'Attendance alert';
  if (evt === 'payroll:recalc_needed' || evt === 'payroll:needs_regeneration') return payload.message || `Payroll needs regeneration${payload.month ? ` for ${payload.month}` : ''}`;
  if (evt === 'payroll:processed') return `Payroll processed${payload.month ? ` for ${payload.month}` : ''}`;
  if (evt === 'recruitment:new_applicant') return `New applicant${payload.jobTitle ? ` for ${payload.jobTitle}` : ''}`;
  if (evt === 'attendance:anomaly') return `Attendance issue${payload.date ? ` on ${payload.date}` : ''}${payload.issue ? `: ${payload.issue}` : ''}`;
  if (evt === 'request:new') {
    // Name the request by its ACTUAL type. The old code mapped every type except
    // 'late_permission' to "leave", so e.g. a Missing-Punch / Attendance-Correction
    // request wrongly showed as "New leave request". Unknown types fall back to "request".
    const kind = REQUEST_TYPE_LABELS[payload.requestType] || 'request';
    return `New ${kind} request from ${payload.employeeName || 'an employee'}`;
  }
  if (evt === 'goal:assigned') return `New goal assigned: ${payload.title || 'Goal'}${payload.assignedBy ? ` by ${payload.assignedBy}` : ''}`;
  if (evt === 'goal:reassigned') return `Goal re-assigned away: ${payload.title || 'Goal'}${payload.assignedBy ? ` by ${payload.assignedBy}` : ''}`;
  if (evt === 'profile:updated') return payload.verification ? 'Profile updated — pending HR verification' : 'Profile updated successfully';
  if (evt === 'profile:verification') return `Profile verification pending: ${payload.employeeName || 'an employee'}`;
  if (evt === 'profile:verified') {
    const s = payload.status === 'verified' ? 'approved' : payload.status === 'rejected' ? 'rejected' : 'sent back for changes';
    return `Your profile was ${s}`;
  }
  if (evt === 'advance:requested') return `Advance salary request${payload.employeeName ? ` from ${payload.employeeName}` : ''}${payload.amount ? ` — ₹${Number(payload.amount).toLocaleString('en-IN')}` : ''}`;
  if (evt === 'advance:approved') return `Your advance salary was approved${payload.amount ? ` — ₹${Number(payload.amount).toLocaleString('en-IN')}` : ''}`;
  if (evt === 'advance:rejected') return 'Your advance salary request was rejected';
  if (evt === 'document:pending') return `Document to verify: ${payload.docName || 'a document'} from ${payload.employeeName || 'an employee'}`;
  if (evt === 'document:verified') {
    const s = payload.status === 'verified' ? 'approved' : payload.status === 'rejected' ? 'rejected' : 're-upload requested';
    return `Document ${payload.docName || ''} — ${s}${payload.remarks ? `: ${payload.remarks}` : ''}`;
  }
  // Humanize any unmapped event ("leave:pending" → "Leave pending") instead of the raw key.
  return String(evt || 'Notification').replace(/[:_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// Guard for entries read back from localStorage — drop anything that isn't a well-formed
// stored notification so a hand-edited / corrupted value can't break rendering.
export const isValidNotif = (n) => !!n && typeof n === 'object' && typeof n.event === 'string' && n.id != null;
