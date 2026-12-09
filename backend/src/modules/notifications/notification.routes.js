/**
 * Notification Feed API — the persistent bell backing store.
 *
 * Mounted in server.js as:  app.use('/api/notifications', authenticateToken, router)
 * so req.user is always set. The RECIPIENT is ALWAYS req.user.id (the authenticated
 * hr_hremployeeid) — a client-supplied recipient id is never read or trusted, and
 * every row read/updated is scoped to that id so one employee can never see or
 * mutate another's notifications.
 *
 * There is intentionally NO create endpoint: notifications are produced server-side
 * only (via notifyUser → notification-feed.recordNotification), so there is no
 * client retry surface and no duplicate-creation risk.
 *
 * Endpoints:
 *   GET   /                 paginated list for the current user  (?limit, ?before)
 *   GET   /unread-count     server-authoritative unread count
 *   PATCH /:id/read         mark one read (ownership enforced)
 *   PATCH /read-all         mark all of the current user's unread read
 *
 * Degrades gracefully if the table isn't provisioned (AUTO_PROVISION=false): reads
 * return an empty feed / zero count rather than erroring; live socket delivery is
 * unaffected.
 */
const express = require('express');
const router = express.Router();
const feed = require('../../services/notification-feed.service');

const tableMissing = (err) =>
  /Resource not found for the segment|does not exist|Could not find|was not found|404/i.test(
    err?.response?.data?.error?.message || err?.message || ''
  );

// GET /  — current user's notifications, newest first (keyset pagination via ?before).
router.get('/', async (req, res, next) => {
  try {
    const result = await feed.listForUser(req.user.id, { limit: req.query.limit, before: req.query.before });
    res.json(result);
  } catch (err) {
    if (tableMissing(err)) return res.json({ items: [], nextBefore: null });
    next(err);
  }
});

// GET /unread-count  — server-authoritative unread badge count.
router.get('/unread-count', async (req, res, next) => {
  try {
    res.json({ count: await feed.unreadCount(req.user.id) });
  } catch (err) {
    if (tableMissing(err)) return res.json({ count: 0 });
    next(err);
  }
});

// PATCH /read-all  — mark ALL of the current user's unread notifications read.
// (Declared before /:id/read so "read-all" is never captured as an :id.)
router.patch('/read-all', async (req, res, next) => {
  try {
    res.json(await feed.markAllRead(req.user.id));
  } catch (err) {
    if (tableMissing(err)) return res.json({ ok: true, count: 0 });
    next(err);
  }
});

// PATCH /:id/read  — mark a single notification read. Ownership enforced in the
// service: a notification that doesn't exist OR belongs to another user returns the
// SAME 404, so a probed id leaks nothing about other users' notifications.
router.patch('/:id/read', async (req, res, next) => {
  try {
    const r = await feed.markRead(req.user.id, req.params.id);
    if (!r.ok) return res.status(404).json({ error: 'Notification not found' });
    res.json({ ok: true });
  } catch (err) {
    if (tableMissing(err)) return res.status(404).json({ error: 'Notification not found' });
    next(err);
  }
});

module.exports = router;
