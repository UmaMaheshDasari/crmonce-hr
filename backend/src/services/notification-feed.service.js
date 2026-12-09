/**
 * Notification Feed service — the persistence + query layer behind the bell.
 *
 * Responsibilities:
 *   - recordNotification(): write-through persist of a single targeted notification
 *     (called fire-and-forget from notifyUser). BEST-EFFORT: never throws, so a
 *     Dataverse outage or a not-yet-provisioned table can never break live socket
 *     delivery. It also never falsely claims success — it returns {saved:false,...}.
 *   - listForUser() / unreadCount() / markRead() / markAllRead(): all scoped to a
 *     single recipient id. EVERY read and write is filtered/guarded by that id, so
 *     one employee can never see or mutate another's notifications.
 *
 * Recipient identity is ALWAYS the authenticated hr_hremployeeid (req.user.id),
 * never a client-supplied value — the routes pass req.user.id straight in.
 *
 * Privacy: only a pre-rendered title is stored (see notification-labels), never the
 * raw socket payload — matching the client-side M4 decision.
 */
const d365 = require('./d365.service');
const { getLabel } = require('../utils/notification-labels');
const { NOTIFS_SET } = require('./provision-notifications');

// Events that are live-only UI signals, never a personal notification (mirrors the
// bell's IGNORE set). attendance:punch is a broadcast feed, not a bell item.
const IGNORE = new Set(['attendance:punch']);

const log = () => global.logger || console;

// OData string-literal escape (double single-quotes). GUIDs/role names never contain
// quotes, but this hardens the filter against any unexpected input.
const esc = (v) => String(v == null ? '' : v).replace(/'/g, "''");

// Strict GUID validation. Used to reject malformed notification ids BEFORE any Dataverse
// call (so a bad id behaves exactly like a missing/foreign id — a 404, no read, no write).
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isGuid = (v) => typeof v === 'string' && GUID_RE.test(v.trim().replace(/^\{|\}$/g, ''));

const ORDER = 'createdon desc,hr_notificationid desc';

// ── Timestamp-only keyset cursor (Option F) ──
// Pagination uses ONLY `createdon lt <ISO>` / `createdon eq <ISO>` — operators proven in
// this repo on date columns. No relational comparison on GUID/lookup columns, no $skip.
// The cursor is the exact Dataverse `createdon` string of the last included row, echoed
// as nextBefore and sent back as `before` (API shape unchanged). A value is only ever
// inlined into a filter after passing TS_RE, so it is injection-safe AND byte-identical
// to the stored value (no precision loss from re-formatting).
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const cleanTs = (v) => (typeof v === 'string' && TS_RE.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const isoOf = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

// Parse a client `before` cursor into a safe timestamp (or null). Tolerates a legacy
// "<iso>|<id>" compound cursor by keeping only the timestamp part.
function parseCursor(before) {
  if (!before || typeof before !== 'string') return null;
  const ts = before.includes('|') ? before.slice(0, before.indexOf('|')) : before;
  return cleanTs(ts);
}

// Safety cap on a single same-createdon tie group (overridable for tests). Reaching it
// throws an observable error rather than silently skipping rows (see fetchTieGroup).
const tieSafetyLimit = () => { const n = parseInt(process.env.NOTIF_TIE_SAFETY, 10); return Number.isFinite(n) && n > 0 ? n : 500; };

// Fetch EVERY notification for this user at one exact createdon timestamp, so a tie group
// that straddles a page boundary can be completed. Uses `createdon eq <ISO>` (the raw,
// validated Dataverse value — exact match, no precision loss). If the group is larger than
// the safety limit, throw instead of returning a truncated group (which would let the
// `createdon lt` cursor skip the remainder).
async function fetchTieGroup(userId, isoRaw) {
  const limit = tieSafetyLimit();
  const res = await d365.getList(NOTIFS_SET, {
    select: SELECT, filter: `hr_recipientid eq '${esc(userId)}' and createdon eq ${isoRaw}`, orderby: ORDER, top: limit + 1,
  });
  const rows = (res.data || []).map(shapeRow);
  if (rows.length > limit) {
    const err = new Error(`Notification tie-group at ${isoRaw} exceeds the safety limit (${limit}); refusing to paginate to avoid skipping rows`);
    err.code = 'NOTIF_TIE_GROUP_TOO_LARGE';
    err.status = 500;
    throw err;
  }
  return rows;
}

// ── Shape a Dataverse row into the client-facing notification object ──
function shapeRow(r) {
  if (!r) return null;
  return {
    id: r.hr_notificationid,
    event: r.hr_event || '',
    title: r.hr_title || getLabel(r.hr_event, {}),
    read: r.hr_isread === 'true',
    readOn: r.hr_readon || null,
    time: r.createdon || null,
  };
}

const SELECT = 'hr_notificationid,hr_event,hr_title,hr_isread,hr_readon,createdon';

/**
 * Persist one targeted notification. Best-effort; returns {saved, id?} / {saved:false, error}.
 * NEVER throws. Skips non-personal / malformed events exactly like the bell.
 */
async function recordNotification(userId, event, payload, opts = {}) {
  try {
    if (!userId || typeof event !== 'string' || !event.includes(':') || IGNORE.has(event)) {
      return { saved: false, skipped: true };
    }
    const title = getLabel(event, payload);
    const row = {
      hr_name: event.slice(0, 100),
      hr_recipientid: String(userId).slice(0, 100),
      hr_role: String(opts.role || '').slice(0, 40),
      hr_event: event.slice(0, 100),
      hr_title: String(title || '').slice(0, 400),
      hr_isread: 'false',
      hr_readon: '',
    };
    const created = await d365.create(NOTIFS_SET, row);
    return { saved: true, id: created?.hr_notificationid };
  } catch (e) {
    const m = e?.response?.data?.error?.message || e.message;
    // Degraded mode (e.g. table absent under AUTO_PROVISION=false, or Dataverse down):
    // log and move on — live socket delivery already happened in notifyUser.
    log().warn?.(`[notif-feed] persist skipped for ${event}: ${m}`);
    return { saved: false, error: m };
  }
}

/**
 * List the current user's notifications, newest first. Keyset pagination via an
 * opaque `before` cursor (the createdon of the last item on the previous page) —
 * Dataverse has no $skip. Returns { items, nextBefore, unread }.
 */
async function listForUser(userId, { limit = 20, before } = {}) {
  const top = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
  const cur = parseCursor(before);
  let filter = `hr_recipientid eq '${esc(userId)}'`;
  if (cur) filter += ` and createdon lt ${cur}`;   // timestamp-only, proven operator

  // Fetch one more than the page so we can tell whether more rows exist.
  const res = await d365.getList(NOTIFS_SET, { select: SELECT, filter, orderby: ORDER, top: top + 1 });
  const rows = (res.data || []).map(shapeRow);

  // Fewer than a full page + 1 ⇒ this is the last page.
  if (rows.length <= top) return { items: rows, nextBefore: null };

  // Option F — never end a page in the middle of a same-createdon group. The row that
  // would end the nominal page sets the boundary timestamp; the next page's cursor is
  // `createdon lt <boundary>`, so EVERY row at that exact timestamp must be in THIS page
  // or it would be skipped. (A pure timestamp cursor alone could split the group.)
  const boundaryTs = cleanTs(rows[top - 1].time);
  if (!boundaryTs) return { items: rows.slice(0, top), nextBefore: null }; // no usable timestamp → stop safely

  const boundaryIso = isoOf(boundaryTs);
  const nextIso = isoOf(rows[top].time);
  let items;
  if (nextIso !== boundaryIso) {
    // The group ending this page is fully contained in the batch (the next row is older).
    items = rows.slice(0, top);
  } else {
    // A tie straddles the boundary: keep all strictly-newer rows (already complete in the
    // batch) and append the COMPLETE boundary group fetched with `createdon eq`.
    const newer = rows.filter((r) => { const i = isoOf(r.time); return i && i > boundaryIso; });
    const group = await fetchTieGroup(userId, boundaryTs);
    items = [...newer, ...group];
  }
  // Cursor is the exact Dataverse timestamp of the boundary group → next page excludes the
  // whole group (no repeat) and everything newer (no skip). A straddle page may legitimately
  // return more than `top` items (the full tie group); that is expected, not an error.
  return { items, nextBefore: boundaryTs };
}

/** Unread count for the current user (server-authoritative). */
async function unreadCount(userId) {
  const res = await d365.getList(NOTIFS_SET, {
    select: 'hr_notificationid',
    filter: `hr_recipientid eq '${esc(userId)}' and hr_isread eq 'false'`,
    top: 1,
  });
  return res.count || 0;
}

/**
 * Mark one notification read — ONLY if it belongs to the current user. Returns
 * { ok:true } on success, { ok:false, notFound:true } if it doesn't exist or isn't
 * owned by this user (so a cross-user id leaks nothing — same 404 either way).
 */
async function markRead(userId, id) {
  // Validate the id as a GUID BEFORE any Dataverse call: a malformed id behaves exactly
  // like a missing/foreign one — a 404 with no read and no write (prevents a Dataverse
  // 400 from surfacing as a 500, and leaks nothing about other users' notifications).
  if (!isGuid(id)) return { ok: false, notFound: true };
  let row;
  try {
    row = await d365.getById(NOTIFS_SET, id, { select: 'hr_notificationid,hr_recipientid,hr_isread' });
  } catch (e) {
    if (e?.response?.status === 404) return { ok: false, notFound: true };
    throw e;
  }
  if (!row || row.hr_recipientid !== String(userId)) return { ok: false, notFound: true };
  if (row.hr_isread === 'true') return { ok: true, alreadyRead: true };
  await d365.update(NOTIFS_SET, id, { hr_isread: 'true', hr_readon: new Date().toISOString() });
  return { ok: true };
}

/** Mark ALL of the current user's unread notifications read. Returns { ok, count }. */
async function markAllRead(userId) {
  const res = await d365.getAll(NOTIFS_SET, {
    select: 'hr_notificationid',
    filter: `hr_recipientid eq '${esc(userId)}' and hr_isread eq 'false'`,
  }, 1000);
  const ids = (res.data || []).map((r) => r.hr_notificationid).filter(Boolean);
  const now = new Date().toISOString();
  let count = 0;
  for (const id of ids) {
    try { await d365.update(NOTIFS_SET, id, { hr_isread: 'true', hr_readon: now }); count++; }
    catch (e) { log().warn?.(`[notif-feed] markAll skipped ${id}: ${e.message}`); }
  }
  return { ok: true, count };
}

module.exports = {
  recordNotification, listForUser, unreadCount, markRead, markAllRead,
  shapeRow, isGuid, _IGNORE: IGNORE,
};
