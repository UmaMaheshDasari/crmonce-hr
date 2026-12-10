const cron = require('node-cron');

/**
 * True only for the ONE process that should own the scheduler. Under PM2 cluster
 * mode every worker runs server.js (and thus initJobs), so without this gate each
 * cron fires once PER worker → duplicate emails/notifications. PM2 sets
 * NODE_APP_INSTANCE to the 0-based worker index; the scheduler runs only on instance
 * '0'. Fork mode / plain `node` / dev has no NODE_APP_INSTANCE → runs normally.
 * SCHEDULER_ENABLED=false force-disables it (e.g. a dedicated scheduler process).
 */
function isSchedulerInstance() {
  if (process.env.SCHEDULER_ENABLED === 'false') return false;
  const inst = process.env.NODE_APP_INSTANCE;
  return inst === undefined || inst === '' || inst === '0';
}

function initJobs() {
  // Register the scheduler in exactly ONE process — every other PM2 worker is a no-op
  // so scheduled notifications are sent once, not once-per-worker.
  if (!isSchedulerInstance()) {
    global.logger?.info(`Cron scheduler NOT started on worker instance ${process.env.NODE_APP_INSTANCE} (runs only on the primary instance)`);
    return;
  }

  // Attendance sync is handled by zk-push.service.js (push+proxy mode) — no pull cron.

  // Attendance Exception scan: detect missing-punch exceptions on completed days and
  // notify employees (email from info@crmonce.com + in-app bell), with escalation.
  //  • 21:30 IST — nightly end-of-day detection for the just-finished day.
  //  • 09:00 IST — morning reminder pass over the last few unresolved days.
  // Disable with ATTENDANCE_EXCEPTION_SCAN=false. Times are Asia/Kolkata.
  if (process.env.ATTENDANCE_EXCEPTION_SCAN !== 'false') {
    const exceptions = require('../services/attendance-exception.service');
    const opts = { timezone: 'Asia/Kolkata' };
    cron.schedule('30 21 * * *', () => exceptions.runScan({ days: 1 }).catch(e => global.logger?.error(`[exception-scan nightly] ${e.message}`)), opts);
    cron.schedule('0 9 * * *', () => exceptions.runScan({ days: 3, reminder: true }).catch(e => global.logger?.error(`[exception-scan morning] ${e.message}`)), opts);
    // SAME-DAY Late Login: every 15 min, notify (once, deduped) any employee whose
    // shift-start + late-entry grace has passed TODAY with a late first punch (web or
    // eTime) or no punch yet — so the Late Login email lands the SAME day, not next
    // day. Disable with LATE_LOGIN_SAMEDAY_SWEEP=false.
    if (process.env.LATE_LOGIN_SAMEDAY_SWEEP !== 'false') {
      cron.schedule('*/15 * * * *', () => exceptions.sweepTodayLateLogins().catch(e => global.logger?.error(`[late-login-sweep] ${e.message}`)), opts);
      global.logger?.info('Same-day Late Login sweep scheduled (every 15 min, IST)');
    }
    // NEXT-DAY "Absent + no leave applied": once daily at 09:30 IST, judge YESTERDAY —
    // every active employee marked Absent on a working day with no valid leave gets ONE
    // email to apply leave (or the day is LOP). Deduped by the notification ledger, so a
    // re-run / restart / multiple PM2 workers never duplicate. Disable with NOTIFY_ABSENT_NO_LEAVE=false.
    if (process.env.NOTIFY_ABSENT_NO_LEAVE !== 'false') {
      cron.schedule('30 9 * * *', () => exceptions.sweepAbsentNoLeave()
        .then(r => { if (r?.notified) global.logger?.info(`[absent-no-leave] ${r.date}: notified ${r.notified}/${r.scanned}`); })
        .catch(e => global.logger?.error(`[absent-no-leave] ${e.message}`)), opts);
      global.logger?.info('Absent-without-leave next-day notice scheduled (09:30 IST daily, previous day)');
    }
    global.logger?.info('Attendance exception scans scheduled (21:30 nightly, 09:00 reminders, IST)');
  }

  // Payroll Automation — scheduled month-end run. OFF by default (opt-in), so it
  // never surprises anyone: set AUTO_PAYROLL=true to enable. Runs on the last day
  // of the month at 20:00 IST for the CURRENT month. Manual "Run Now" + retry are
  // always available in the Automation dashboard regardless of this flag.
  if (process.env.AUTO_PAYROLL === 'true') {
    const automation = require('../services/payroll-automation.service');
    cron.schedule('0 20 28-31 * *', async () => {
      const now = new Date();
      const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      if (now.getDate() !== last) return;   // only actually run on the true last day
      global.logger?.info('[automation] scheduled month-end payroll run starting');
      automation.runJob({ month: now.getMonth() + 1, year: now.getFullYear(), user: { name: 'Scheduler' }, trigger: 'scheduled', wait: true })
        .catch(e => global.logger?.error(`[automation] scheduled run failed: ${e.message}`));
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Payroll Automation scheduled (last day of month, 20:00 IST)');
  }

  // Comp Off expiry — daily at 01:00 IST. Marks approved comp-off past its expiry
  // date as Expired, reverses the balance, and notifies the employee (email + in-app).
  {
    const compOff = require('../services/comp-off.service');
    cron.schedule('0 1 * * *', async () => {
      try {
        const n = await compOff.sweepExpired();
        if (n) global.logger?.info(`[comp-off] daily expiry sweep: ${n} comp-off credit(s) expired`);
      } catch (e) { global.logger?.error(`[comp-off] daily expiry sweep failed: ${e.message}`); }
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Comp Off expiry sweep scheduled (01:00 IST daily)');
  }

  // Month-end Comp Off — auto-earn for HOLIDAY / WEEKLY-OFF work in the JUST-COMPLETED
  // month, from EFFECTIVE hours (≥8→1, >5&&<8→0.5, ≤5→0), as PENDING records HR approves.
  // Runs on the 1st of each month at 02:00 IST for the PREVIOUS (fully-complete) month —
  // so it never touches the current incomplete month. Idempotent (existsForDate) → a
  // retry is safe. Respects the Comp-Off auto-earn setting. Disable with
  // COMPOFF_MONTHEND=false. Runs ONLY on the primary instance (single scheduler).
  if (process.env.COMPOFF_MONTHEND !== 'false') {
    const compOff = require('../services/comp-off.service');
    cron.schedule('0 2 1 * *', async () => {
      const now = new Date();
      const prev = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1));   // previous month
      const month = prev.getUTCMonth() + 1, year = prev.getUTCFullYear();
      try {
        const r = await compOff.scanMonthCompOff({ month, year });
        global.logger?.info(`[comp-off] month-end run ${month}/${year}: full ${r.fullCompOff}, half ${r.halfCompOff}, duplicates ${r.duplicatesSkipped}, errors ${r.errors.length}`);
      } catch (e) { global.logger?.error(`[comp-off] month-end run failed: ${e.message}`); }
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Month-end Comp Off scan scheduled (1st of month, 02:00 IST, previous month)');
  }

  // Late Login attendance verification — daily at 21:00 IST. For Late Login requests
  // dated TODAY (company timezone): if the employee has a valid Check-In → mark the
  // record 'completed'; if not → mark 'absent_leave_required' and email the employee to
  // apply Leave (deduped by the notification ledger, so a re-run / multiple workers /
  // restart never re-send). Runs ONLY on the primary instance (single scheduler) AND is
  // idempotent. Disable with LATE_LOGIN_ATTENDANCE_CHECK=false.
  if (process.env.LATE_LOGIN_ATTENDANCE_CHECK !== 'false') {
    const lateLogin = require('../services/late-login.service');
    cron.schedule('0 21 * * *', () => {
      lateLogin.verifyTodaysAttendance()
        .then(r => global.logger?.info(`[late-login] daily attendance verify: ${r.processed} processed, ${r.attended} attended, ${r.absent} absent`))
        .catch(e => global.logger?.error(`[late-login] daily attendance verify failed: ${e.message}`));
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Late Login attendance verification scheduled (21:00 IST daily)');
  }

  // Late Login monthly-policy scan — daily at 22:00 IST (AFTER the 21:00 verify and 21:30
  // exception scan, so the day's attendance is finalized). Detects ACTUAL late punch-ins (even
  // with NO permission request) over a short window of recent days, applies the monthly tier
  // (1st/2nd auto · 3rd manager approval · 4th+ 0.5-day CL or HR review), reconciles each event
  // once, and reverses auto penalties when a later correction makes the day on-time. Effective
  // 2026-11-01 only; never retroactive. Idempotent + single-instance (safe to retry). Does NOT
  // touch attendance punches and never scans punch-OUTS (no auto Early Logout). Disable with
  // LATE_LOGIN_POLICY_SCAN=false.
  if (process.env.LATE_LOGIN_POLICY_SCAN !== 'false') {
    const scanner = require('../services/late-login-scanner.service');
    const runHistory = require('../services/late-login-run-history.service');   // interim, best-effort
    cron.schedule('0 22 * * *', async () => {
      const scanStart = new Date().toISOString();
      try {
        const r = await scanner.runDaily();
        const t = (r?.results || []).reduce((a, s) => ({ created: a.created + (s.created || 0), cl: a.cl + (s.clDeducted || 0), hr: a.hr + (s.hrReview || 0), rev: a.rev + (s.reversedCorrections || 0), err: a.err + (s.errors || 0) }), { created: 0, cl: 0, hr: 0, rev: 0, err: 0 });
        global.logger?.info(`[late-login-policy] scan ${r?.endDate} (window ${r?.window}d): created ${t.created}, CL ${t.cl}, HR-review ${t.hr}, reversed ${t.rev}, errors ${t.err}`);
        runHistory.record({ jobType: 'scanner', startedAt: scanStart, status: t.err > 0 ? 'partial' : 'success', window: { from: r?.results?.[0]?.date, to: r?.endDate }, counters: t, errorCount: t.err });
      } catch (e) {
        global.logger?.error(`[late-login-policy] daily scan failed: ${e.message}`);
        runHistory.record({ jobType: 'scanner', startedAt: scanStart, status: 'failed', errorCount: 1 });
      }
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Late Login detection scan scheduled (22:00 IST daily, effective 2026-11-01)');
  }

  // Casual Leave carry-forward — year-end rollover. On 1 Jan at 03:00 IST, carry each
  // active employee's leftover Casual Leave (MIN(remaining, max — default 5)) from the
  // just-ended year into the new year as a 'carry_forward' ledger credit, so the new
  // year's CL entitlement = annual allocation + carried days. IDEMPOTENT (skips anyone
  // already carried) → a re-run never double-credits. Single scheduler instance only.
  // Disable with LEAVE_CARRY_FORWARD=false.
  if (process.env.LEAVE_CARRY_FORWARD !== 'false') {
    const leaveEngine = require('../services/leave-engine.service');
    cron.schedule('0 3 1 1 *', async () => {
      const now = new Date();
      const toYear = now.getFullYear();          // the new year that just started
      try {
        const r = await leaveEngine.rollCasualLeaveForward({ fromYear: toYear - 1, toYear, createdBy: 'Year-End Rollover' });
        global.logger?.info(`[leave-carryforward] ${r.fromYear}→${r.toYear}: carried ${r.carried} (skipped ${r.skipped}), ${r.totalDays} days`);
      } catch (e) { global.logger?.error(`[leave-carryforward] year-end run failed: ${e.message}`); }
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Casual Leave carry-forward scheduled (1 Jan 03:00 IST, previous year → new year)');
  }

  // Celebrations — Birthday / Marriage Anniversary / Work Anniversary wishes.
  // Ticks every 30 min; celebrations.runDaily() only actually sends once the
  // configured Send Time (default 09:00 IST) has passed, and the audit log guards
  // against duplicate emails — so a missed 09:00 tick (server restart) still sends
  // later the same day, exactly once. Disable with CELEBRATIONS_SCHEDULER=false.
  if (process.env.CELEBRATIONS_SCHEDULER !== 'false') {
    const celebrations = require('../services/celebrations.service');
    cron.schedule('*/30 * * * *', () => {
      celebrations.runDaily({ scheduled: true })
        .then(r => { if (r?.total) global.logger?.info(`[celebrations] daily run: ${r.total} wish(es) sent`); })
        .catch(e => global.logger?.error(`[celebrations] daily run failed: ${e.message}`));
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Celebrations scheduled (every 30 min; sends at configured Send Time, IST)');
  }

  // Automated reminders — Profile/Document completion, Passport deadline, Goal due dates.
  // Daily at 09:30 IST. Each workflow has its own on/off flag; every send is idempotent
  // via the notification ledger (so a missed-then-rerun tick or multiple workers never
  // duplicate), reminders repeat every REMINDER_INTERVAL_DAYS (default 3) and stop the
  // moment the requirement is complete. Routing: From HR@, To employee, CC info@.
  // Master switch REMINDERS_SCHEDULER=false disables all three.
  if (process.env.REMINDERS_SCHEDULER !== 'false') {
    const reminders = require('../services/reminder.service');
    cron.schedule('30 9 * * *', async () => {
      try {
        const employees = undefined;   // each runner fetches active employees itself
        if (process.env.PROFILE_DOC_REMINDERS !== 'false') {
          const r = await reminders.runProfileReminders({ employees });
          global.logger?.info(`[reminders] profile ${r.date}: sent ${r.sent}, complete ${r.complete}, held ${r.held}, errors ${r.errors}`);
        }
        if (process.env.PASSPORT_REMINDERS !== 'false') {
          const r = await reminders.runPassportReminders({ employees });
          global.logger?.info(`[reminders] passport ${r.date} (overdue=${r.overdue}): sent ${r.sent}, complete ${r.complete}, held ${r.held}, errors ${r.errors}`);
        }
        if (process.env.GOAL_REMINDERS !== 'false') {
          const r = await reminders.runGoalReminders({ employees });
          global.logger?.info(`[reminders] goals ${r.date}: sent ${r.sent}, not-due ${r.skippedNotDue}, closed ${r.skippedClosed}, errors ${r.errors}`);
        }
      } catch (e) { global.logger?.error(`[reminders] daily run failed: ${e.message}`); }
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Automated reminders scheduled (09:30 IST daily: profile, passport, goals)');
  }

  // Partial-day reminders — nudge employees whose worked time fell short of a full day WITHOUT the
  // applicable approved application (so the monthly hour balance would firm-deduct it): below 5h →
  // apply for Half-Day leave; 5–7h → submit a Late Login / Early Logout request. Runs 09:45 IST
  // daily over the previous (finalized) day(s). Every send is ledger-deduped (keyed by
  // employee|date|type) so a re-run / window / multiple workers never duplicate, and it NEVER runs
  // inside payroll generation. Only fires on/after the attendance-rules effective date while the
  // hour-balance deduction is enabled. Disable with PARTIAL_DAY_REMINDERS_SCHEDULER=false.
  if (process.env.PARTIAL_DAY_REMINDERS_SCHEDULER !== 'false') {
    const partialDay = require('../services/partial-day-reminder.service');
    cron.schedule('45 9 * * *', () => {
      partialDay.runDaily()
        .then((r) => {
          const t = (r?.results || []).reduce((a, s) => ({ sent: a.sent + (s.sent || 0), hd: a.hd + (s.halfDayLeave || 0), le: a.le + (s.lateEarly || 0), err: a.err + (s.errors || 0) }), { sent: 0, hd: 0, le: 0, err: 0 });
          global.logger?.info(`[partial-day-reminder] ${r?.endDate} (window ${r?.window}d): sent ${t.sent} (half-day ${t.hd}, late/early ${t.le}), errors ${t.err}`);
        })
        .catch((e) => global.logger?.error(`[partial-day-reminder] daily run failed: ${e.message}`));
    }, { timezone: 'Asia/Kolkata' });
    global.logger?.info('Partial-day reminders scheduled (09:45 IST daily: Half-Day leave <5h, Late/Early 5–7h)');
  }

  global.logger?.info('Cron jobs initialized');
}

module.exports = { initJobs, isSchedulerInstance };
