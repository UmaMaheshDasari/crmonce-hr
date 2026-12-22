/**
 * Leave Reason policy — the SINGLE source of truth shared by the backend guard, the
 * frontend form and the Dataverse column width, so no layer disagrees.
 *
 * A reason is MANDATORY: a blank / whitespace-only reason is rejected. Length is capped at
 * 4000 = the maximum for a Dataverse Single-Line-of-Text column (the type hr_reason uses).
 * This replaces the old artificial 100-char limit. Nothing is ever truncated: within the
 * limit it saves as-is; empty or beyond the limit, the user gets a clear message.
 */
const LEAVE_REASON_MAX = 4000;

/** @returns {{ok:true}|{ok:false,error:string}} — never truncates. Reason is required. */
function validateLeaveReason(reason) {
  const raw = String(reason ?? '');
  if (!raw.trim()) {
    return { ok: false, error: 'Please enter a reason for your leave request.' };
  }
  if (raw.length > LEAVE_REASON_MAX) {
    return { ok: false, error: `Reason is too long (${raw.length} characters). Please keep it within ${LEAVE_REASON_MAX} characters.` };
  }
  return { ok: true };
}

module.exports = { LEAVE_REASON_MAX, validateLeaveReason };
