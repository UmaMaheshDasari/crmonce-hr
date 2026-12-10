/**
 * Shared email template ENGINE for the HR module.
 *
 * Every HR email is generated here from small, reusable components (header,
 * profile card, summary card, status badge, button, banner, footer) composed
 * into a responsive, dark-mode-aware, WCAG-minded layout. No duplicate HTML:
 * notifiers call the builder functions (bottom) and never write markup.
 *
 * Pure functions — no I/O, no secrets — so they are trivially unit-testable.
 */
const cfg = require('./config');

// ── helpers ──────────────────────────────────────────────────────────────
const esc = (v) => String(v ?? '—')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Long free text (e.g. Leave Reason): HTML-escaped (XSS-safe), with paragraphs,
// line breaks and multiple spaces PRESERVED via white-space:pre-wrap. Never truncated.
const longText = (v) =>
  `<div style="white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;max-width:100%;line-height:1.6;color:#111827;font-size:14px;">${esc(v)}</div>`;

const STATUS_COLORS = {
  approved:  { bg: '#ecfdf5', fg: '#065f46', dot: '#10b981' },
  rejected:  { bg: '#fef2f2', fg: '#991b1b', dot: '#ef4444' },
  pending:   { bg: '#fffbeb', fg: '#92400e', dot: '#f59e0b' },
  cancelled: { bg: '#f3f4f6', fg: '#374151', dot: '#9ca3af' },
  default:   { bg: '#eef2ff', fg: '#3730a3', dot: '#6366f1' },
};
const statusKey = (s) => {
  const k = String(s || '').toLowerCase();
  if (k.includes('approv')) return 'approved';
  if (k.includes('reject')) return 'rejected';
  if (k.includes('pending')) return 'pending';
  if (k.includes('cancel')) return 'cancelled';
  return 'default';
};

// ── components ───────────────────────────────────────────────────────────
function statusBadge(status) {
  const c = STATUS_COLORS[statusKey(status)];
  return `<span role="status" style="display:inline-block;padding:4px 12px;border-radius:999px;` +
    `background-color:${c.bg};color:${c.fg};font-size:12px;font-weight:700;letter-spacing:.02em;">` +
    `<span aria-hidden="true" style="display:inline-block;width:8px;height:8px;border-radius:50%;` +
    `background-color:${c.dot};margin-right:6px;"></span>${esc(status)}</span>`;
}

function button(label, url, variant = 'primary') {
  const bg = variant === 'reject' ? '#dc2626' : variant === 'approve' ? '#059669' : cfg.brand.primary;
  // Solid background-color (no gradient) + explicit white text so the button
  // stays a filled, readable pill in every Outlook theme.
  return `<a href="${esc(url)}" role="button" aria-label="${esc(label)}" ` +
    `style="display:inline-block;padding:13px 30px;margin:0 6px;border-radius:10px;background-color:${bg};` +
    `color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;">${esc(label)}</a>`;
}

function header() {
  const b = cfg.brand;
  // Solid navy background (NO gradient — Outlook's Word engine drops gradients,
  // which would leave white header text on no background). bgcolor + inline color.
  return `
  <tr><td bgcolor="${b.navy}" style="background-color:${b.navy};padding:26px 32px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="vertical-align:middle;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td bgcolor="${b.primary}" width="40" height="40" align="center" valign="middle" style="background-color:${b.primary};width:40px;height:40px;border-radius:11px;color:#ffffff;font-weight:800;font-size:18px;line-height:40px;text-align:center;">C</td>
        </tr></table>
      </td>
      <td style="vertical-align:middle;padding-left:12px;">
        <div style="color:#ffffff;font-size:18px;font-weight:800;letter-spacing:.02em;">${esc(b.name)}</div>
        <div style="color:#cdd9e3;font-size:11px;text-transform:uppercase;letter-spacing:.12em;">${esc(b.tagline)}</div>
      </td>
    </tr></table>
  </td></tr>`;
}

function footer() {
  const b = cfg.brand;
  // Explicit light footer background + explicit secondary-gray text (never theme-inherited).
  return `
  <tr><td bgcolor="#f8fafc" style="background-color:#f8fafc;padding:22px 32px;border-top:1px solid #e5e7eb;">
    <p style="margin:0;color:#64748b;font-size:12px;line-height:1.6;">
      ${esc(b.name)} · ${esc(b.tagline)}<br>
      <a href="${esc(b.appUrl)}" style="color:${b.primary};text-decoration:none;">${esc(b.appUrl)}</a>
      · Need help? <a href="mailto:${esc(b.supportEmail)}" style="color:${b.primary};text-decoration:none;">${esc(b.supportEmail)}</a>
    </p>
    <p style="margin:8px 0 0;color:#94a3b8;font-size:11px;">This is an automated message from ${esc(b.name)} HR.</p>
  </td></tr>`;
}

/** Employee profile card (avatar initials + identity). */
function profileCard({ name, id, department, email } = {}) {
  const initials = String(name || 'E').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
  return card(`
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="width:52px;vertical-align:middle;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td bgcolor="${cfg.brand.primary}" width="52" height="52" align="center" valign="middle" style="background-color:${cfg.brand.primary};width:52px;height:52px;border-radius:50%;color:#ffffff;font-weight:800;font-size:18px;line-height:52px;text-align:center;">${esc(initials)}</td>
        </tr></table>
      </td>
      <td style="vertical-align:middle;padding-left:14px;">
        <div style="font-size:16px;font-weight:700;color:#111827;">${esc(name)}</div>
        <div style="font-size:13px;color:#64748b;">${esc(department || 'Employee')}${email ? ' · ' + esc(email) : ''}</div>
        <div style="font-size:11px;color:#94a3b8;">ID: ${esc(id)}</div>
      </td>
    </tr></table>`);
}

/** Summary card: an accessible key/value grid. rows = [[label,value], ...] */
function summaryCard(title, rows) {
  const body = rows.map(([k, v]) =>
    `<tr>
      <th class="hr-k" scope="row" style="text-align:left;padding:7px 16px 7px 0;color:#64748b;font-size:13px;font-weight:600;white-space:nowrap;vertical-align:top;">${esc(k)}</th>
      <td class="hr-v" style="padding:7px 0;color:#111827;font-size:14px;word-break:break-word;overflow-wrap:anywhere;">${v}</td>
    </tr>`).join('');
  return card(
    (title ? `<div style="font-size:13px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:.06em;margin-bottom:10px;">${esc(title)}</div>` : '') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${body}</table>`
  );
}

function banner(text, tone = 'info') {
  const c = tone === 'warn' ? { bg: '#fffbeb', fg: '#92400e', bd: '#fde68a' }
        : tone === 'success' ? { bg: '#ecfdf5', fg: '#065f46', bd: '#a7f3d0' }
        : { bg: '#eff6ff', fg: '#1e40af', bd: '#bfdbfe' };   // info (light blue / dark blue)
  // Table + bgcolor (not a bare <div>) with an explicit text color on the cell so
  // the message stays high-contrast even if Outlook tries to darken the email.
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${c.bg}" style="background-color:${c.bg};border:1px solid ${c.bd};border-radius:12px;margin:18px 0;">
    <tr><td style="padding:14px 16px;color:${c.fg};font-size:13px;line-height:1.6;">${text}</td></tr>
  </table>`;
}

// Table-based card (Outlook honours bgcolor on cells far more reliably than
// background on a <div>). Explicit bg + border + a base text color on the cell.
function card(inner, { bg = '#ffffff', border = '#e5e7eb', text = '#1f2937' } = {}) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${bg}" style="background-color:${bg};border:1px solid ${border};border-radius:14px;margin:14px 0;">
    <tr><td style="padding:18px 20px;color:${text};font-size:14px;">${inner}</td></tr>
  </table>`;
}

/**
 * Prominent stat block (used for the Leave Balance figures). Light tinted
 * background + dark high-contrast label/value, all explicit — readable in every
 * Outlook theme, never black-on-black or white-on-white.
 */
function statBlock(label, value, tone = 'info') {
  const t = tone === 'success' ? { bg: '#ecfdf5', bd: '#a7f3d0', lab: '#047857', val: '#065f46' }
        : tone === 'danger' ? { bg: '#fef2f2', bd: '#fecaca', lab: '#b91c1c', val: '#991b1b' }
        : { bg: '#eff6ff', bd: '#bfdbfe', lab: '#1d4ed8', val: '#1e3a8a' };   // info (light blue / dark blue)
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${t.bg}" style="background-color:${t.bg};border:1px solid ${t.bd};border-radius:12px;margin:10px 0;">
    <tr><td style="padding:14px 18px;">
      <div style="color:${t.lab};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;">${esc(label)}</div>
      <div style="color:${t.val};font-size:20px;font-weight:800;line-height:1.25;padding-top:4px;">${esc(value)}</div>
    </td></tr>
  </table>`;
}

/**
 * Base layout — Outlook-safe and theme-independent.
 *
 * Colors are NEVER left to the client's Outlook theme: every container carries an
 * explicit `bgcolor` attribute AND an inline `background-color`, and every text
 * element sets an explicit `color`. There is deliberately NO prefers-color-scheme
 * rule (it darkened text on cards whose background stayed white → unreadable) and
 * NO CSS variables / complex selectors. `color-scheme: light` tells clients this
 * mail is designed for light and discourages automatic dark-mode inversion. The
 * only <style> is a width-based responsive tweak (ignored gracefully by Outlook
 * desktop, which uses the fixed 600px width). `preheader` is hidden inbox text.
 */
function layout({ title, preheader = '', content }) {
  return `<!-- ${esc(title)} -->
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<style>
  @media only screen and (max-width:620px) {
    .hr-shell { width:100% !important; border-radius:0 !important; }
    .hr-btn { display:block !important; margin:8px 0 !important; text-align:center; }
    .hr-content { padding:18px 16px !important; }
    .hr-k, .hr-v { display:block !important; width:100% !important; }
    .hr-k { white-space:normal !important; padding:10px 0 2px !important; }
    .hr-v { padding:0 0 8px !important; }
  }
</style>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f4f6" style="background-color:#f3f4f6;margin:0;padding:24px 0;font-family:'Segoe UI',Arial,Helvetica,sans-serif;">
  <tr><td align="center" style="padding:0;">
    <table role="presentation" class="hr-shell" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:600px;max-width:600px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden;">
      ${header()}
      <tr><td class="hr-content" bgcolor="#ffffff" style="background-color:#ffffff;padding:26px 32px;color:#1f2937;">${content}</td></tr>
      ${footer()}
    </table>
  </td></tr>
</table>`;
}

// ── builders (return { subject, html }) — the only public surface ─────────
const greet = (name) => `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear ${esc(name || 'Approver')},</p>`;

/** Rows shared by request emails (approver + CC). `rows` = type-specific [label,value]. */
function requestRows(d) {
  // Reason (and any long free-text field) keeps its full formatting; everything
  // else is a single escaped value.
  const base = (d.rows || []).map(([k, v]) => [k, /reason|comment|remark|note/i.test(k) ? longText(v) : esc(v)]);
  base.push(['Current Status', statusBadge(d.status || 'L1 Pending')]);
  base.push(['Apply Time', esc(d.applyTime)]);
  return base;
}

function newRequestApprover(d) {
  const subject = `${d.moduleTitle} Request - ${d.employee.name}`;
  const content =
    greet(d.approverName) +
    `<p style="margin:0 0 4px;color:#374151;">A new ${d.moduleTitle.toLowerCase()} request needs your approval.</p>` +
    profileCard(d.employee) +
    summaryCard('Request details', requestRows(d)) +
    `<div style="text-align:center;margin:22px 0 6px;">
       <span class="hr-btn">${button('Approve', d.approveUrl, 'approve')}</span>
       <span class="hr-btn">${button('Reject', d.rejectUrl, 'reject')}</span>
     </div>` +
    banner('The buttons open the HR System and require you to be signed in. No change is made until you confirm while logged in.');
  return { subject, html: layout({ title: subject, preheader: `Approve or reject ${d.employee.name}'s ${d.moduleTitle.toLowerCase()} request`, content }) };
}

// Informational copy for CC recipients WITHOUT approval access — NO approve/reject
// buttons, NO action links or tokens. Subject is explicitly prefixed "For Your
// Information:" so the recipient sees at a glance that no action is expected of them.
function newRequestCc(d) {
  const subject = `For Your Information: ${d.moduleTitle} Request - ${d.employee.name}`;
  const content =
    greet(d.recipientName) +
    `<p style="margin:0 0 4px;color:#374151;">This ${d.moduleTitle.toLowerCase()} request has been submitted for approval by <strong>${esc(d.employee.name)}</strong>. You are receiving this notification for information only.</p>` +
    profileCard(d.employee) +
    summaryCard('Request details', requestRows(d)) +
    banner(`This email is for your information only. No action is required from you.<br>Awaiting approval from <strong>${esc(d.approverName || 'the approver')}</strong>.`);
  return { subject, html: layout({ title: subject, preheader: 'For your information only', content }) };
}

function acknowledgement(d) {
  const subject = `${d.moduleTitle} Request Submitted`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 4px;color:#374151;">Your ${d.moduleTitle.toLowerCase()} request has been submitted successfully.</p>` +
    summaryCard('Submission', [
      ['Approver', esc(d.approverName)],
      ['Current Status', statusBadge('L1 Pending')],
    ]);
  return { subject, html: layout({ title: subject, preheader: 'We have received your request', content }) };
}

function decision(d) {
  const label = d.decision === 'approved' ? 'Approved' : 'Rejected';
  const subject = `${d.moduleTitle} ${label}`;
  const rows = [
    ['Employee Name', esc(d.employeeName)],
    ['Approver Name', esc(d.approverName)],
    ['Approval Date', esc(d.date)],
    ['Remarks', esc(d.remarks)],
    ['Current Status', statusBadge(label)],
  ];

  // Leave Balance. Two shapes are supported (backward compatible):
  //   • Detailed (leave engine): casual / sick / compOff / total breakdown + this request.
  //   • Legacy flat {entitlement, taken, balance}: the original single "X / Y" block.
  // d.balance is computed UPSTREAM AFTER approval, so its `remaining` values already
  // include this request. d.requestDays is the already-stored day count for THIS request.
  let balanceSection = '';
  if (d.balance) {
    const rd = Number(d.requestDays);
    // Which leave type was consumed, shown in brackets after the day count
    // (e.g. "1 day (Sick Leave)"). Comp-off requests display "Comp Off".
    const typeLabel = d.useCompOff ? 'Comp Off' : (d.leaveType || '');
    const reqTxt = (Number.isFinite(rd) && rd > 0)
      ? `${rd} day${rd === 1 ? '' : 's'}${typeLabel ? ` (${typeLabel})` : ''}`
      : null;
    const b = d.balance;
    const isDetailed = !!(b.casual || b.sick || b.compOff || b.total);

    if (isDetailed) {
      const rows = [];
      // Casual Leave + Sick Leave shown as SEPARATE rows (same "X / Y days remaining"
      // shape) — each paid-leave type's own remaining / entitled. Replaces the former
      // combined "Total Paid Leave" row. Each row renders only when its balance object
      // is present (dynamic, never fabricated; zero balances still show, e.g. "0 / 12").
      // Falls back to the combined paid total only for a legacy payload that carries
      // `total`/`paid` without the casual/sick breakdown.
      if (b.casual) rows.push(['Casual Leave', `<strong>${esc(b.casual.remaining)} / ${esc(b.casual.entitled)} days remaining</strong>`]);
      if (b.sick) rows.push(['Sick Leave', `<strong>${esc(b.sick.remaining)} / ${esc(b.sick.entitled)} days remaining</strong>`]);
      if (!b.casual && !b.sick) {
        const total = b.total || b.paid;
        if (total) rows.push(['Total Paid Leave', `<strong>${esc(total.remaining)} / ${esc(total.entitled)} days remaining</strong>`]);
      }
      // Comp Off (separate from Total Paid Leave) — shown whenever comp-off is
      // available (balance > 0), and also on a comp-off request so the post-approval
      // decrement is visible (e.g. 2 → 1, or 1 → 0). The balance is computed AFTER
      // approval upstream, so it already reflects this request's usage.
      if (b.compOff && (d.useCompOff || Number(b.compOff.balance) > 0)) {
        // Same "X / Y days remaining" shape as Total Paid Leave (remaining / earned).
        const eComp = Number(b.compOff.earned) || 0;
        rows.push(['Comp Off', `${esc(b.compOff.balance)} / ${esc(eComp)} days remaining`]);
      }
      // LOP (Loss of Pay) — shown on an LOP request. Total Paid Leave above stays its
      // ORIGINAL figure (LOP never consumes paid leave). Reports the LOP days applied
      // this year; falls back to this request's days.
      const isLop = String(d.leaveType || '').toUpperCase() === 'LOP';
      if (isLop) {
        const lopYear = Number(b.lop?.fromLeave);
        const n = Number.isFinite(lopYear) ? lopYear : (Number.isFinite(rd) ? rd : 0);
        rows.push(['LOP', `${esc(n)} day${n === 1 ? '' : 's'}`]);
      }
      if (reqTxt) rows.push(['Days Taken in This Request', esc(reqTxt)]);
      balanceSection += summaryCard('Leave Balance', rows);
    } else {
      const remaining = `${esc(b.balance)} / ${esc(b.entitlement)} days remaining`;
      balanceSection += statBlock('Leave Balance', remaining, 'info');
      if (reqTxt) balanceSection += statBlock('Days Taken in This Request', reqTxt, 'info');
    }
  }

  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 4px;color:#374151;">Your ${d.moduleTitle.toLowerCase()} request has been <strong style="color:#111827;">${label.toLowerCase()}</strong>.</p>` +
    summaryCard('Decision', rows) +
    balanceSection +
    (d.decision === 'approved' ? banner('An Outlook calendar invite is attached for your approved leave.', 'success') : '');
  return { subject, html: layout({ title: subject, preheader: `Your request was ${label.toLowerCase()}`, content }) };
}

function reminder(d) {
  const subject = `Reminder: ${d.moduleTitle} Request awaiting your approval - ${d.employee.name}`;
  const content =
    greet(d.approverName) +
    banner(`This ${d.moduleTitle.toLowerCase()} request has been pending your approval for over ${esc(d.hours)} hours.`, 'warn') +
    profileCard(d.employee) +
    summaryCard('Request details', requestRows(d)) +
    `<div style="text-align:center;margin:22px 0 6px;">
       <span class="hr-btn">${button('Approve', d.approveUrl, 'approve')}</span>
       <span class="hr-btn">${button('Reject', d.rejectUrl, 'reject')}</span>
     </div>`;
  return { subject, html: layout({ title: subject, preheader: 'Action still required', content }) };
}

/**
 * Attendance Exception notification (auto-detected missing punch). Doubles as the
 * reminder + escalation email via the `reminder` / `escalation` flags.
 * d: { employeeName, date, issueLabel, punches:[…], raiseUrl, reminder, escalation, ccNote }
 */
function attendanceException(d) {
  const punchList = (d.punches && d.punches.length) ? d.punches.map(p => esc(p)).join(' &nbsp;·&nbsp; ') : '—';
  const lead = d.escalation
    ? `This attendance exception has been open and no correction request has been submitted. It is now being escalated.`
    : d.reminder
      ? `This is a reminder — our attendance system detected an incomplete attendance record that still needs your action.`
      : `Our attendance system detected an incomplete attendance record that needs your action.`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">${esc(lead)}</p>` +
    summaryCard('Attendance Exception', [
      ['Attendance Date', esc(d.date)],
      ['Issue', statusBadge(d.issueLabel)],
      ['Recorded Punches', punchList],
    ]) +
    banner('Please submit an Attendance Correction Request so HR can review and update your attendance.', d.escalation ? 'warn' : 'info') +
    (d.ccNote ? `<p style="margin:0 0 6px;font-size:12px;color:#6b7280;">${esc(d.ccNote)}</p>` : '') +
    `<div style="text-align:center;margin:22px 0 6px;">${button('Raise Attendance Correction', d.raiseUrl)}</div>`;
  const subject = d.escalation
    ? 'Attendance Correction Pending – Escalation'
    : 'Action Required – Attendance Correction Needed';
  return { subject, html: layout({ title: subject, preheader: `${d.issueLabel} on ${d.date} — action needed`, content }) };
}

/**
 * Missing Punch informational email — ONE per employee/day (§7). Sent to the
 * EMPLOYEE ONLY (no HR/manager CC by default). Employee acts by raising a
 * correction; the ledger guarantees this is not re-sent on recalc/refresh.
 * d: { employeeName, date, shift, inTime, outTime, raiseUrl }
 */
function missingPunch(d) {
  const subject = `Missing Punch - ${d.date}`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">Your attendance for <strong>${esc(d.date)}</strong> appears to have a missing punch. Please check your attendance and submit an attendance correction if required.</p>` +
    summaryCard('Attendance', [
      ['Date', esc(d.date)],
      ['Shift', esc(d.shift || '—')],
      ['In Time', esc(d.inTime || '—')],
      ['Out Time', esc(d.outTime || '—')],
      ['Attendance Status', statusBadge('Missing Punch')],
    ]) +
    (d.raiseUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Raise Attendance Correction', d.raiseUrl)}</div>` : '') +
    banner('If your attendance is correct, no action is needed. Otherwise please submit an Attendance Correction so HR can update it.');
  return { subject, html: layout({ title: subject, preheader: `Missing punch on ${d.date} — please review`, content }) };
}

/**
 * Late Login informational email — ONE per employee/day (§9). Employee only.
 * Purely informational (attendance stays Present); the ledger prevents repeats on
 * recalc / dashboard / payroll.
 * d: { employeeName, date, shift, expectedTime, actualTime }
 */
function lateLoginNotice(d) {
  const subject = `Late Login Notification - ${d.date}`;
  const mins = (n) => `${Number(n)} minute${Number(n) === 1 ? '' : 's'}`;
  const lateByTxt = (d.lateBy != null && Number(d.lateBy) > 0) ? mins(d.lateBy) : '—';
  const graceTxt = (d.grace != null && Number(d.grace) > 0) ? mins(d.grace) : '5 minutes';
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">Our attendance system recorded a <strong>Late Entry</strong> for <strong>${esc(d.date)}</strong>. This notification is for your information.</p>` +
    summaryCard('Attendance', [
      ['Employee', esc(d.employeeName || '—')],
      ['Date', esc(d.date)],
      ['Scheduled Start', esc(d.expectedTime || '—')],
      ['Grace Period', esc(graceTxt)],
      ['Actual Check-In', esc(d.actualTime || '—')],
      ['Late By', esc(lateByTxt)],
      ['Attendance Status', statusBadge('Late Entry')],
    ]) +
    banner('If this looks incorrect, please raise an Attendance Correction or a Late Login request in the HR Portal.');
  return { subject, html: layout({ title: subject, preheader: `Late entry on ${d.date}`, content }) };
}

/**
 * "Please apply for Late Login" — sent to the EMPLOYEE when their shift start +
 * grace has passed with NO valid first check-in yet (the no-punch case). Prompts
 * them to submit a Late Login request. Employee-only, no approval/token.
 * d: { employeeName, date, shift, expectedTime, actualTime, grace }
 */
function lateLoginApplyPrompt(d) {
  const subject = `Late Login Required - ${d.date}`;
  const mins = (n) => `${Number(n)} minute${Number(n) === 1 ? '' : 's'}`;
  const graceTxt = (d.grace != null && Number(d.grace) > 0) ? mins(d.grace) : '5 minutes';
  const applyUrl = `${cfg.brand.appUrl}/late-login`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">Our attendance system shows <strong>no check-in</strong> for <strong>${esc(d.date)}</strong> within the grace period after your shift start. Please submit a <strong>Late Login</strong> request in the HR Portal.</p>` +
    summaryCard('Attendance', [
      ['Employee', esc(d.employeeName || '—')],
      ['Date', esc(d.date)],
      ['Scheduled Start', esc(d.expectedTime || '—')],
      ['Grace Period', esc(graceTxt)],
      ['Actual Check-In', esc(d.actualTime || '—')],
      ['Attendance Status', statusBadge('Late Login')],
    ]) +
    `<div style="text-align:center;margin:22px 0 6px;">${button('Apply for Late Login', applyUrl)}</div>` +
    banner('If you have already checked in, please raise an Attendance Correction so HR can update your attendance.', 'warn');
  return { subject, html: layout({ title: subject, preheader: `Late Login required for ${d.date}`, content }) };
}

/**
 * Absent + no leave applied — informational notice sent to the EMPLOYEE the NEXT day.
 * Marked Absent on a working day with no leave request → apply leave or the day may be
 * LOP. Deduped by the notification ledger (ONE per employee + attendance date).
 * d: { employeeName, date (DD-MM-YYYY) }
 */
function absentNoLeaveNotice(d) {
  const subject = `Leave Not Applied – Attendance Marked Absent`;
  const applyUrl = `${cfg.brand.appUrl}/leave`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">You were marked <strong>Absent</strong> on <strong>${esc(d.date)}</strong> because <strong>no leave request</strong> was applied for that day.</p>` +
    `<p style="margin:0 0 6px;font-size:14px;color:#374151;line-height:1.6;">Please apply your leave request for <strong>${esc(d.date)}</strong>. Otherwise, the day will be considered as <strong>LOP</strong> (Loss of Pay) according to HR policy.</p>` +
    summaryCard('Attendance', [
      ['Employee', esc(d.employeeName || '—')],
      ['Date', esc(d.date)],
      ['Attendance Status', statusBadge('Absent')],
      ['Leave Applied', 'No'],
    ]) +
    `<div style="text-align:center;margin:22px 0 6px;">${button('Apply for Leave', applyUrl)}</div>` +
    banner('If you have already applied leave, or you actually worked that day, please raise it with HR (an Attendance Correction) so your attendance can be updated.', 'warn');
  return { subject, html: layout({ title: subject, preheader: `Absent on ${d.date} — leave not applied`, content }) };
}

/**
 * Late Login INFORMATION email to HR (manual Late Login Request — NOT the automatic
 * Late Entry notice above, and NOT an approval). No Approve/Reject, no link, no token.
 * d: { employeeName, employeeId, department, date, expectedTime, actualTime, lateBy, reason, remarks }
 */
function lateLoginInfo(d) {
  const subject = `Late Login Information - ${d.employeeName} - ${d.date}`;
  const lateByTxt = (() => {
    const n = Number(d.lateBy);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const h = Math.floor(n / 60), m = n % 60;
    return [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minute${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ') || '0 minutes';
  })();
  const content =
    `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear HR,</p>` +
    `<p style="margin:0 0 4px;color:#374151;"><strong>${esc(d.employeeName)}</strong> has submitted a Late Login entry.</p>` +
    summaryCard('Late Login Details', [
      ['Employee', esc(d.employeeName)],
      ['Employee ID', esc(d.employeeId)],
      ['Department', esc(d.department || '—')],
      ['Date', esc(d.date)],
      ['Shift Start Time', esc(d.expectedTime || '—')],
      ['Late Login Time', esc(d.actualTime || '—')],
      ['Late By', esc(lateByTxt)],
      ['Reason', longText(d.reason || '—')],
      ['Remarks', longText(d.remarks || '—')],
    ]) +
    banner('This is an informational notification only. No approval is required.');
  return { subject, html: layout({ title: subject, preheader: `Late Login information — ${d.employeeName}`, content }) };
}

/**
 * "Leave Request Required" email to the EMPLOYEE — sent by the daily verification job
 * when a Late Login date arrives with NO recorded check-in. Informational + guidance
 * (no buttons/approval). d: { employeeName, date }
 */
function lateLoginLeaveRequired(d) {
  const subject = `Leave Request Required - ${d.date}`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 8px;font-size:14px;color:#374151;line-height:1.6;">You submitted a Late Login request for <strong>${esc(d.date)}</strong>. Our attendance system shows that <strong>no Check-In was recorded</strong> for you on this date.</p>` +
    `<p style="margin:0 0 8px;font-size:14px;color:#374151;line-height:1.6;">If you were absent on this day, please submit a <strong>Leave Request</strong> in the HR System to regularize your attendance.</p>` +
    banner('Please apply for Leave to regularize your attendance for this date.', 'warn');
  return { subject, html: layout({ title: subject, preheader: `No check-in recorded on ${d.date} — please apply for Leave`, content }) };
}

/**
 * New performance goal assigned → email to the employee.
 * d: { employeeName, goalTitle, description, quarter, financialYear, priority,
 *      weightage, dueDate, assignedBy, assignedOn, viewUrl }
 */
function goalAssigned(d) {
  const subject = 'New Performance Goal Assigned';
  const rows = [
    ['Employee', esc(d.employeeName)],
    ['Goal Title', `<strong>${esc(d.goalTitle)}</strong>`],
    ['Description', longText(d.description || '—')],
    ['Quarter', esc(d.quarter)],
    ['Financial Year', esc(d.financialYear)],
    ['Priority', statusBadge(d.priority)],
    ['Weightage', `${esc(d.weightage)}%`],
    ['Due Date', esc(d.dueDate || '—')],
    ['Assigned By', esc(d.assignedBy)],
    ['Assigned On', esc(d.assignedOn)],
  ];
  const content =
    `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Hello ${esc(d.employeeName)},</p>` +
    `<p style="margin:0 0 4px;color:#374151;">A new performance goal has been assigned to you.</p>` +
    summaryCard('Goal Details', rows) +
    banner('Please log in to the HR Portal to review and update your progress.') +
    `<div style="text-align:center;margin:22px 0 6px;">${button('View Goal', d.viewUrl)}</div>`;
  return { subject, html: layout({ title: subject, preheader: `New goal assigned: ${d.goalTitle}`, content }) };
}

// ── Automated reminders (profile completion / passport deadline / goal due) ──────
// Employee-facing nudges. HR-owned (From HR@, To employee, CC info@) — never carry
// approve/reject buttons. Each lists only the recipient's OWN outstanding items.
function profileCompletionReminder(d) {
  const items = (d.missing || []).map((m) => `<li style="margin:3px 0;">${esc(m)}</li>`).join('') || '<li>Profile details</li>';
  const subject = 'Action needed: complete your employee profile';
  const content =
    `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear ${esc(d.employeeName || 'Colleague')},</p>` +
    `<p style="margin:0 0 4px;color:#374151;">Your employee profile is incomplete. Please submit the following outstanding item(s):</p>` +
    card(`<ul style="margin:6px 0 0 18px;padding:0;color:#111827;font-size:14px;">${items}</ul>`) +
    banner('Log in to the HR Portal → My Profile to complete these. This reminder repeats every few days until your profile is complete.') +
    (d.portalUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Complete My Profile', d.portalUrl)}</div>` : '');
  return { subject, html: layout({ title: subject, preheader: 'Your profile has outstanding items', content }) };
}

function passportReminder(d) {
  const subject = d.overdue ? 'Passport details overdue — action required' : 'Reminder: submit your passport details by 1 November 2026';
  const deadlineLine = d.overdue
    ? banner(`The passport submission deadline (${esc(d.deadline)}) has passed and your passport details are still missing. Please submit them as soon as possible.`, 'warn')
    : banner(`The passport submission deadline is <strong>${esc(d.deadline)}</strong>. Please submit your passport number before then.`, 'info');
  const content =
    `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear ${esc(d.employeeName || 'Colleague')},</p>` +
    `<p style="margin:0 0 4px;color:#374151;">Our records show your <strong>Passport Number</strong> is not yet on file.</p>` +
    deadlineLine +
    summaryCard('Outstanding requirement', [['Passport Number', '<em>Not submitted</em>']]) +
    (d.portalUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Add Passport Number', d.portalUrl)}</div>` : '');
  return { subject, html: layout({ title: subject, preheader: 'Passport details outstanding', content }) };
}

function goalReminder(d) {
  const label = d.milestoneLabel ? String(d.milestoneLabel) : null;   // configured milestone, e.g. "3 months before due"
  const phaseText = d.overdue
    ? `This goal is <strong>past its due date</strong> and is still <strong>${esc(d.statusLabel || d.status || 'open')}</strong>.`
    : (label
      ? `Reminder: this goal milestone is <strong>${esc(label)}</strong>.`
      : (d.daysLeft === 0 ? 'This goal is <strong>due today</strong>.' : `This goal is due in <strong>${esc(d.daysLeft)}</strong> day(s).`));
  const suffix = label || (d.overdue ? 'overdue' : (d.daysLeft === 0 ? 'due today' : `due in ${d.daysLeft} day(s)`));
  const subject = `Goal reminder: ${d.goalName} — ${suffix}`;
  const content =
    `<p style="margin:0 0 12px;font-size:15px;color:#111827;">Dear ${esc(d.employeeName || 'Colleague')},</p>` +
    banner(phaseText, d.overdue ? 'warn' : 'info') +
    summaryCard('Goal', [
      ['Goal', `<strong>${esc(d.goalName)}</strong>`],
      ['Due Date', esc(d.dueDate || '—')],
      ['Status', statusBadge(d.statusLabel || d.status || 'open')],
      ['Progress', `${esc(d.progress ?? 0)}%`],
      ['Outstanding action', esc(d.action || 'Update your progress and complete this goal.')],
    ]) +
    (d.portalUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Open My Goals', d.portalUrl)}</div>` : '');
  return { subject, html: layout({ title: subject, preheader: `Goal due: ${esc(d.goalName)}`, content }) };
}

// ── Partial-day (short attendance) reminders — employee must file the right application ──
// Below the half-day threshold → apply for Half-Day leave. In the 5–7h band → submit a Late
// Login / Early Logout request. HR-owned (From HR@, To employee, CC info@); no approve/reject
// buttons. Sent once per employee/date via the notification ledger. The uncovered hours become
// a firm salary deduction only if the appropriate application is not approved.
function partialDayHalfDayLeaveReminder(d) {
  const subject = `Action needed: apply for Half-Day leave — ${esc(d.date)}`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 8px;font-size:14px;color:#374151;line-height:1.6;">On <strong>${esc(d.date)}</strong> your recorded working time was <strong>${esc(d.workedLabel)}</strong> against an expected <strong>${esc(d.expectedLabel)}</strong>.</p>` +
    banner('Your worked hours are below the half-day threshold. Please apply for a <strong>Half-Day leave</strong> to regularize this day — otherwise the remaining hours will be treated as a salary deduction.', 'warn') +
    summaryCard('This day', [
      ['Date', esc(d.date)],
      ['Worked', esc(d.workedLabel)],
      ['Expected', esc(d.expectedLabel)],
      ['Shortfall', `<strong>${esc(d.shortageLabel)}</strong>`],
      ['Required action', 'Apply for Half-Day leave'],
    ]) +
    (d.portalUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Apply for Leave', d.portalUrl)}</div>` : '');
  return { subject, html: layout({ title: subject, preheader: `Apply for Half-Day leave for ${d.date}`, content }) };
}

function partialDayLateEarlyReminder(d) {
  const subject = `Action needed: submit a Late Login / Early Logout request — ${esc(d.date)}`;
  const content =
    greet(d.employeeName) +
    `<p style="margin:0 0 8px;font-size:14px;color:#374151;line-height:1.6;">On <strong>${esc(d.date)}</strong> your recorded working time was <strong>${esc(d.workedLabel)}</strong> against an expected <strong>${esc(d.expectedLabel)}</strong>.</p>` +
    banner('Please submit the appropriate <strong>Late Login</strong> or <strong>Early Logout</strong> request for this date. If no approved request is on file, the uncovered hours will be treated as a salary deduction.', 'warn') +
    summaryCard('This day', [
      ['Date', esc(d.date)],
      ['Worked', esc(d.workedLabel)],
      ['Expected', esc(d.expectedLabel)],
      ['Shortfall', `<strong>${esc(d.shortageLabel)}</strong>`],
      ['Required action', 'Submit a Late Login / Early Logout request'],
    ]) +
    (d.portalUrl ? `<div style="text-align:center;margin:22px 0 6px;">${button('Submit Request', d.portalUrl)}</div>` : '');
  return { subject, html: layout({ title: subject, preheader: `Submit a Late Login / Early Logout request for ${d.date}`, content }) };
}

module.exports = {
  // components (exported for tests/reuse)
  statusBadge, button, profileCard, summaryCard, banner, layout, card, statBlock, header, footer,
  // builders
  newRequestApprover, newRequestCc, acknowledgement, decision, reminder, attendanceException,
  missingPunch, lateLoginNotice, lateLoginApplyPrompt, absentNoLeaveNotice, lateLoginInfo, lateLoginLeaveRequired, goalAssigned,
  profileCompletionReminder, passportReminder, goalReminder,
  partialDayHalfDayLeaveReminder, partialDayLateEarlyReminder,
  _esc: esc, _longText: longText,
};
