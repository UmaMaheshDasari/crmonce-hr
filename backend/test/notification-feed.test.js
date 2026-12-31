/**
 * Server-side persistent notification feed — security + behavior tests.
 *
 * Covers: recipient targeting (employee/HR/manager/admin), recipient-identity mapping,
 * cross-user isolation (read + mark), unread count, mark-one / mark-all, keyset
 * pagination + stable ordering, best-effort persistence failure (never throws / never
 * falsely claims saved), the no-raw-payload title rule, and Socket.IO payload
 * compatibility of the write-through notifyUser.
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const d365 = require('../src/services/d365.service');
const feed = require('../src/services/notification-feed.service');
const { getLabel } = require('../src/utils/notification-labels');
const { NOTIFS_SET } = require('../src/services/provision-notifications');

const EMP = 'aaaaaaaa-0000-0000-0000-000000000001';
const HR  = 'bbbbbbbb-0000-0000-0000-000000000002';
const NID = 'cccccccc-0000-0000-0000-000000000003'; // a valid notification GUID for markRead tests

let created, updates, saved;
beforeEach(() => {
  created = []; updates = [];
  saved = { c: d365.create, g: d365.getList, b: d365.getById, u: d365.update, a: d365.getAll };
  d365.create = async (entity, data) => { created.push({ entity, data }); return { ...data, hr_notificationid: `n${created.length}` }; };
  d365.update = async (entity, id, data) => { updates.push({ entity, id, data }); return {}; };
});
afterEach(() => { Object.assign(d365, { create: saved.c, getList: saved.g, getById: saved.b, update: saved.u, getAll: saved.a }); });

// ── recordNotification: targeting + identity + title (no raw payload) ──
test('recordNotification persists for the exact recipient, with rendered title and unread=false', async () => {
  const r = await feed.recordNotification(HR, 'request:new', { requestType: 'leave', employeeName: 'Asha' }, { role: 'hr_manager' });
  assert.equal(r.saved, true);
  assert.equal(created.length, 1);
  const row = created[0].data;
  assert.equal(created[0].entity, NOTIFS_SET);
  assert.equal(row.hr_recipientid, HR, 'recipient id persisted verbatim');
  assert.equal(row.hr_role, 'hr_manager');
  assert.equal(row.hr_event, 'request:new');
  assert.equal(row.hr_isread, 'false');
  assert.equal(row.hr_title, 'New leave request from Asha', 'stores the rendered title (same as the bell label)');
  // Privacy: no raw payload fields are persisted — only the rendered title.
  assert.ok(!('employeeName' in row) && !('requestType' in row) && !row.hr_payload, 'no raw payload stored');
});

test('recordNotification works for every role target (employee / manager / admin)', async () => {
  await feed.recordNotification(EMP, 'payroll:processed', { month: '2026-12' }, { role: 'employee' });
  await feed.recordNotification('mgr-1', 'compoff:pending', { employeeName: 'Ravi' }, { role: 'hr_manager' });
  await feed.recordNotification('adm-1', 'advance:requested', { employeeName: 'Ravi', amount: 5000 }, { role: 'super_admin' });
  assert.deepEqual(created.map((c) => c.data.hr_recipientid), [EMP, 'mgr-1', 'adm-1']);
  assert.equal(created[0].data.hr_title, 'Payroll processed for 2026-12');
});

test('recordNotification SKIPS non-personal / malformed events (no row written)', async () => {
  for (const [uid, ev] of [[EMP, 'attendance:punch'], [EMP, 'notnamespaced'], [null, 'request:new'], [EMP, 123]]) {
    const r = await feed.recordNotification(uid, ev, {});
    assert.equal(r.saved, false);
    assert.equal(r.skipped, true);
  }
  assert.equal(created.length, 0);
});

test('recordNotification is BEST-EFFORT: a Dataverse failure never throws and never claims saved', async () => {
  d365.create = async () => { const e = new Error('table missing'); e.response = { status: 404, data: { error: { message: 'Resource not found' } } }; throw e; };
  let threw = false;
  let r;
  try { r = await feed.recordNotification(EMP, 'request:new', { employeeName: 'A' }); } catch { threw = true; }
  assert.equal(threw, false, 'must not throw into notifyUser');
  assert.equal(r.saved, false);
  assert.ok(r.error, 'reports the failure instead of a false success');
});

// ── listForUser: scoping, ordering, keyset pagination ──
test('listForUser scopes to the recipient, orders newest-first, and paginates by cursor', async () => {
  let capturedParams;
  // Return top+1 rows so hasMore is true (top=2 → return 3).
  d365.getList = async (entity, params) => {
    capturedParams = { entity, ...params };
    return { data: [
      { hr_notificationid: 'n3', hr_event: 'a:b', hr_title: 'T3', hr_isread: 'false', createdon: '2026-12-09T03:00:00Z' },
      { hr_notificationid: 'n2', hr_event: 'a:b', hr_title: 'T2', hr_isread: 'true',  createdon: '2026-12-09T02:00:00Z' },
      { hr_notificationid: 'n1', hr_event: 'a:b', hr_title: 'T1', hr_isread: 'false', createdon: '2026-12-09T01:00:00Z' },
    ] };
  };
  const res = await feed.listForUser(EMP, { limit: 2 });
  assert.equal(capturedParams.entity, NOTIFS_SET);
  assert.ok(capturedParams.filter.includes(`hr_recipientid eq '${EMP}'`), 'filtered to this recipient');
  assert.match(capturedParams.orderby, /createdon desc/);
  assert.equal(capturedParams.top, 3, 'requests limit+1 to detect more');
  assert.equal(res.items.length, 2, 'returns exactly the page size');
  assert.deepEqual(res.items.map((i) => i.id), ['n3', 'n2']);
  assert.equal(res.items[0].read, false);
  assert.equal(res.items[1].read, true);
  assert.equal(res.nextBefore, '2026-12-09T02:00:00Z', 'cursor = boundary row createdon (timestamp-only)');
});

test('listForUser adds the timestamp-only `before` cursor to the filter and clamps limit', async () => {
  let p;
  d365.getList = async (entity, params) => { p = params; return { data: [] }; };
  await feed.listForUser(EMP, { limit: 999, before: '2026-12-09T02:00:00Z' });
  assert.ok(p.filter.includes('createdon lt 2026-12-09T02:00:00Z'), 'cursor applied verbatim (exact stored value)');
  assert.ok(!/hr_notificationid (lt|gt|le|ge)/.test(p.filter), 'NO relational comparison on the GUID column');
  assert.equal(p.top, 51, 'limit clamped to 50 (+1)');
});

test('listForUser rejects a non-timestamp `before` cursor (no injection, no clause)', async () => {
  let p;
  d365.getList = async (entity, params) => { p = params; return { data: [] }; };
  for (const bad of ["x' or '1'='1", 'not-a-date-at-all!!!', '2026-13-45T99:99:99Z', '2026-12-09 02:00:00']) {
    await feed.listForUser(EMP, { before: bad });
    assert.ok(!/createdon lt/.test(p.filter), `bad cursor dropped: ${bad}`);
    assert.ok(!p.filter.includes("or '1'='1"), 'raw cursor string never reaches the filter');
  }
  // A legacy "<iso>|<id>" compound cursor is accepted by keeping only the timestamp part.
  await feed.listForUser(EMP, { before: '2026-12-09T02:00:00Z|00000000-0000-0000-0000-000000000004' });
  assert.ok(p.filter.includes('createdon lt 2026-12-09T02:00:00Z'), 'legacy compound cursor → timestamp-only');
  assert.ok(!/hr_notificationid/.test(p.filter), 'the id part of a legacy cursor is never used in the filter');
});

// ── Option F: timestamp-only keyset pagination — no skip / no duplicate across ties ──
// An in-memory store that models the EXACT Dataverse semantics the service relies on, and
// ONLY the proven timestamp operators: recipient scope, `createdon lt <iso>` (strictly
// older), `createdon eq <iso>` (exact tie group), desc/desc ordering, and $top. It records
// how many getList calls happen (so we can assert the extra tie-group fetch only occurs
// when a tie straddles a boundary). It deliberately does NOT understand any GUID relational
// operator — if the service ever emitted one, the filter simply wouldn't apply and a test
// would fail.
function makeStore(rows, meta = {}) {
  meta.calls = 0;
  const iso = (v) => new Date(v).toISOString();
  return async (entity, params) => {
    meta.calls++;
    const { filter, top } = params;
    // Guard: the service must never use a relational comparison on the id column.
    assert.ok(!/hr_notificationid (lt|gt|le|ge)/.test(filter), 'no GUID relational operator in filter');
    const rid = (filter.match(/hr_recipientid eq '([^']+)'/) || [])[1];
    let data = rows.filter((r) => r.hr_recipientid === rid);
    const eq = filter.match(/createdon eq ([0-9T:.Z-]+)/);
    const lt = filter.match(/createdon lt ([0-9T:.Z-]+)/);
    if (eq) data = data.filter((r) => iso(r.createdon) === iso(eq[1]));
    else if (lt) data = data.filter((r) => iso(r.createdon) < iso(lt[1]));
    data = data.slice().sort((a, b) => {
      const ta = iso(a.createdon), tb = iso(b.createdon);
      if (ta !== tb) return ta < tb ? 1 : -1;
      return a.hr_notificationid < b.hr_notificationid ? 1 : -1;  // id desc (string order)
    });
    return { data: data.slice(0, top) };
  };
}
const g = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const row = (idn, recipient, createdon) => ({ hr_notificationid: g(idn), hr_recipientid: recipient, hr_event: 'a:b', hr_title: `t${idn}`, hr_isread: 'false', createdon });
// Page through the whole feed and return the ordered list of ids seen.
async function pageAll(userId, limit) {
  const seen = []; let before; let pages = 0;
  for (;;) {
    const res = await feed.listForUser(userId, { limit, before });
    seen.push(...res.items.map((i) => i.id));
    if (!res.nextBefore || ++pages > 50) break;
    before = res.nextBefore;
  }
  return seen;
}
const T1 = '2026-12-09T01:00:00Z', T2 = '2026-12-09T02:00:00Z', T3 = '2026-12-09T03:00:00Z', T4 = '2026-12-09T04:00:00Z';

test('pagination: all distinct timestamps — exactly once, newest-first, across pages', async () => {
  const rows = [row(5, EMP, T4), row(4, EMP, T3), row(3, EMP, T2), row(2, EMP, T1), row(1, EMP, '2026-12-09T00:30:00Z')];
  d365.getList = makeStore(rows);
  assert.deepEqual(await pageAll(EMP, 2), [g(5), g(4), g(3), g(2), g(1)]);
});

test('pagination: tie group SMALLER than page size is not split', async () => {
  // T2 has 2 rows; page size 3. Page 1 contains the full T2 group plus newer; then T1.
  const rows = [row(5, EMP, T3), row(4, EMP, T2), row(3, EMP, T2), row(2, EMP, T1), row(1, EMP, '2026-12-09T00:30:00Z')];
  d365.getList = makeStore(rows);
  const seen = await pageAll(EMP, 3);
  assert.deepEqual(seen, [g(5), g(4), g(3), g(2), g(1)]);
  assert.equal(new Set(seen).size, seen.length, 'no duplicates');
});

test('pagination: tie group EXACTLY equal to page size — no skip, no duplicate', async () => {
  const rows = [row(4, EMP, T3), row(3, EMP, T2), row(2, EMP, T2), row(1, EMP, T1)]; // T2 group size == 2 == page
  d365.getList = makeStore(rows);
  const seen = await pageAll(EMP, 2);
  assert.deepEqual(seen, [g(4), g(3), g(2), g(1)]);
  assert.equal(new Set(seen).size, seen.length);
});

test('pagination: tie group LARGER than page size is returned complete in one straddle page', async () => {
  // T2 has 4 rows, page size 2. The straddle page returns the whole T2 group (> page size).
  const rows = [row(6, EMP, T3), row(5, EMP, T2), row(4, EMP, T2), row(3, EMP, T2), row(2, EMP, T2), row(1, EMP, T1)];
  d365.getList = makeStore(rows);
  const page1 = await feed.listForUser(EMP, { limit: 2 });
  assert.deepEqual(page1.items.map((i) => i.id), [g(6), g(5), g(4), g(3), g(2)], 'newer row + full T2 group');
  assert.equal(page1.nextBefore, T2);
  const seen = await pageAll(EMP, 2);
  assert.deepEqual(seen, [g(6), g(5), g(4), g(3), g(2), g(1)], 'every row exactly once');
  assert.equal(new Set(seen).size, seen.length);
});

test('pagination: a tie spanning the nominal page boundary triggers exactly one extra fetch', async () => {
  const meta = {};
  const rows = [row(5, EMP, T3), row(4, EMP, T2), row(3, EMP, T2), row(2, EMP, T2), row(1, EMP, T1)];
  d365.getList = makeStore(rows, meta);
  const before = meta.calls;
  const page1 = await feed.listForUser(EMP, { limit: 2 });   // boundary at T2 straddles (rows[1]=T2, rows[2]=T2)
  assert.equal(meta.calls - before, 2, 'one main fetch + one tie-group fetch');
  assert.deepEqual(page1.items.map((i) => i.id), [g(5), g(4), g(3), g(2)], 'newer T3 + complete T2 group');
});

test('pagination: contained group does NOT trigger an extra fetch', async () => {
  const meta = {};
  const rows = [row(5, EMP, T4), row(4, EMP, T3), row(3, EMP, T2), row(2, EMP, T1), row(1, EMP, '2026-12-09T00:30:00Z')];
  d365.getList = makeStore(rows, meta);
  const before = meta.calls;
  await feed.listForUser(EMP, { limit: 2 });   // rows[1]=T3, rows[2]=T2 → not a straddle
  assert.equal(meta.calls - before, 1, 'single fetch when the boundary group is fully contained');
});

test('pagination: other users\' notifications never appear, even sharing a timestamp', async () => {
  const rows = [row(5, EMP, T2), row(4, HR, T2), row(3, EMP, T2), row(2, HR, T2), row(1, EMP, T1)];
  d365.getList = makeStore(rows);
  const seen = await pageAll(EMP, 2);
  assert.deepEqual(seen.sort(), [g(1), g(3), g(5)].sort(), 'only EMP rows');
  assert.ok(!seen.includes(g(2)) && !seen.includes(g(4)), 'no HR rows leak');
});

test('pagination: empty final page is handled safely', async () => {
  // One tie group that fills a straddle page; the next page (createdon lt T2) is empty.
  const rows = [row(3, EMP, T2), row(2, EMP, T2), row(1, EMP, T2)];
  d365.getList = makeStore(rows);
  const page1 = await feed.listForUser(EMP, { limit: 2 });
  assert.deepEqual(page1.items.map((i) => i.id), [g(3), g(2), g(1)], 'whole group returned');
  assert.equal(page1.nextBefore, T2);
  const page2 = await feed.listForUser(EMP, { limit: 2, before: page1.nextBefore });
  assert.deepEqual(page2.items, [], 'empty final page');
  assert.equal(page2.nextBefore, null);
});

test('pagination: tie group beyond the safety limit throws an observable error (no silent skip)', async () => {
  process.env.NOTIF_TIE_SAFETY = '3';
  try {
    // 4 rows at T2 (> limit 3) straddling a page of size 2 → fetchTieGroup must refuse.
    const rows = [row(5, EMP, T2), row(4, EMP, T2), row(3, EMP, T2), row(2, EMP, T2), row(1, EMP, T1)];
    d365.getList = makeStore(rows);
    await assert.rejects(
      () => feed.listForUser(EMP, { limit: 2 }),
      (e) => e.code === 'NOTIF_TIE_GROUP_TOO_LARGE' && e.status === 500,
      'throws a clear, observable error instead of skipping rows',
    );
  } finally {
    delete process.env.NOTIF_TIE_SAFETY;
  }
});

// ── MALFORMED notification id (L-2): same 404 as missing/foreign, no Dataverse call ──
test('markRead on a MALFORMED id returns notFound with NO Dataverse read or write', async () => {
  let getByIdCalled = false;
  d365.getById = async () => { getByIdCalled = true; throw new Error('should not be called'); };
  for (const bad of ['not-a-guid', '123', '', null, undefined, "n1' or '1'='1", '00000000-0000-0000-0000-00000000000']) {
    const r = await feed.markRead(EMP, bad);
    assert.equal(r.ok, false);
    assert.equal(r.notFound, true, `malformed id ${JSON.stringify(bad)} → notFound`);
  }
  assert.equal(getByIdCalled, false, 'no getById lookup for a malformed id');
  assert.equal(updates.length, 0, 'no write for a malformed id');
});

test('isGuid accepts canonical GUIDs (incl. braces) and rejects everything else', () => {
  assert.ok(feed.isGuid('aaaaaaaa-0000-0000-0000-000000000001'));
  assert.ok(feed.isGuid('{AAAAAAAA-0000-0000-0000-000000000001}'));
  for (const bad of ['', 'abc', '00000000-0000-0000-0000-00000000000', 123, null]) {
    assert.equal(feed.isGuid(bad), false);
  }
});

// ── unreadCount ──
test('unreadCount filters recipient + unread and returns the server count', async () => {
  let p;
  d365.getList = async (entity, params) => { p = params; return { data: [], count: 7 }; };
  const c = await feed.unreadCount(EMP);
  assert.equal(c, 7);
  assert.ok(p.filter.includes(`hr_recipientid eq '${EMP}'`) && p.filter.includes("hr_isread eq 'false'"));
});

// ── markRead: ownership / isolation ──
test('markRead marks the row read ONLY when it belongs to the user', async () => {
  d365.getById = async () => ({ hr_notificationid: NID, hr_recipientid: EMP, hr_isread: 'false' });
  const r = await feed.markRead(EMP, NID);
  assert.equal(r.ok, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.hr_isread, 'true');
  assert.ok(updates[0].data.hr_readon, 'read timestamp set');
});

test('CROSS-USER ISOLATION: markRead on another user\'s notification is a 404 with NO write', async () => {
  d365.getById = async () => ({ hr_notificationid: NID, hr_recipientid: HR, hr_isread: 'false' }); // owned by HR
  const r = await feed.markRead(EMP, NID); // EMP attempts it
  assert.equal(r.ok, false);
  assert.equal(r.notFound, true);
  assert.equal(updates.length, 0, 'never mutates another user\'s row');
});

test('markRead on a missing row returns notFound (404), not an error', async () => {
  d365.getById = async () => { const e = new Error('nf'); e.response = { status: 404 }; throw e; };
  const r = await feed.markRead(EMP, NID); // valid GUID, but no such row → getById 404
  assert.equal(r.notFound, true);
  assert.equal(updates.length, 0);
});

test('markRead is idempotent on an already-read row (no redundant write)', async () => {
  d365.getById = async () => ({ hr_notificationid: NID, hr_recipientid: EMP, hr_isread: 'true' });
  const r = await feed.markRead(EMP, NID);
  assert.equal(r.ok, true);
  assert.equal(r.alreadyRead, true);
  assert.equal(updates.length, 0);
});

// ── markAllRead ──
test('markAllRead marks every unread row of THIS user read and returns the count', async () => {
  let getAllParams;
  d365.getAll = async (entity, params) => { getAllParams = params; return { data: [{ hr_notificationid: 'n1' }, { hr_notificationid: 'n2' }] }; };
  const r = await feed.markAllRead(EMP);
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.ok(getAllParams.filter.includes(`hr_recipientid eq '${EMP}'`) && getAllParams.filter.includes("hr_isread eq 'false'"));
  assert.deepEqual(updates.map((u) => u.id).sort(), ['n1', 'n2']);
  assert.ok(updates.every((u) => u.data.hr_isread === 'true'));
});

// ── Label parity (server title == what the bell would render) ──
test('server getLabel matches the expected bell labels for representative events', () => {
  assert.equal(getLabel('request:new', { requestType: 'late_permission', employeeName: 'Asha' }), 'New late permission request from Asha');
  assert.equal(getLabel('document:verified', { docName: 'PAN', status: 'rejected', remarks: 'blurry' }), 'Document PAN — rejected: blurry');
  assert.equal(getLabel('advance:approved', { amount: 5000 }), 'Your advance salary was approved — ₹5,000');
  assert.equal(getLabel('totally:unknown', {}), 'Totally Unknown', 'humanizes unmapped events');
  assert.doesNotThrow(() => getLabel('request:new', null), 'never throws on null payload');
});

test('request:new names the actual request type — missing_punch is NOT labelled "leave"', () => {
  assert.equal(getLabel('request:new', { requestType: 'leave', employeeName: 'Asha' }), 'New leave request from Asha');
  // Regression: an attendance-correction / missing-punch request used to show as a leave request.
  assert.equal(getLabel('request:new', { requestType: 'missing_punch', employeeName: 'Asha' }), 'New attendance correction request from Asha');
  assert.equal(getLabel('request:new', { requestType: 'late_login', employeeName: 'Asha' }), 'New Late Login request from Asha');
  assert.equal(getLabel('request:new', { requestType: 'early_logout', employeeName: 'Asha' }), 'New Early Logout request from Asha');
  // Unknown / missing type → neutral "request", never "leave".
  assert.equal(getLabel('request:new', { requestType: 'future_type', employeeName: 'Asha' }), 'New request request from Asha');
  assert.equal(getLabel('request:new', { employeeName: 'Asha' }), 'New request request from Asha');
});

test('latelogin:submitted distinguishes Early Logout from Late Login', () => {
  assert.equal(getLabel('latelogin:submitted', { employeeName: 'Asha', date: '2026-12-01' }), 'Late Login request from Asha for 2026-12-01');
  assert.equal(getLabel('latelogin:submitted', { requestType: 'late_login', employeeName: 'Asha', date: '2026-12-01' }), 'Late Login request from Asha for 2026-12-01');
  // Regression: an early-logout submission used to read as "Late-login request".
  assert.equal(getLabel('latelogin:submitted', { requestType: 'early_logout', employeeName: 'Asha', date: '2026-12-01' }), 'Early Logout request from Asha for 2026-12-01');
});

// ── Socket.IO compatibility: notifyUser still emits the SAME event+payload AND persists ──
test('notifyUser emits the unchanged event+payload AND write-through persists', async () => {
  const notif = require('../src/services/notification.service');
  notif.setPersistForTests(true); // write-through is off by default under the test runner
  // Capture the persistence call without hitting Dataverse.
  const origRecord = feed.recordNotification;
  const persisted = [];
  feed.recordNotification = async (...args) => { persisted.push(args); return { saved: true, id: 'n1' }; };

  // Minimal fake io to capture the emit + register a socket for EMP.
  const emits = [];
  let connHandler;
  const fakeIo = {
    on: (evt, h) => { if (evt === 'connection') connHandler = h; },
    to: (id) => ({ emit: (event, payload) => emits.push({ id, event, payload }) }),
    emit: () => {},
  };
  notif.initSocket(fakeIo);
  let registerHandler;
  const fakeSocket = { id: 'sock-emp', on: (evt, h) => { if (evt === 'register') registerHandler = h; } };
  connHandler(fakeSocket);
  registerHandler(EMP); // userSockets: EMP -> 'sock-emp'

  const payload = { month: '2026-12' };
  notif.notifyUser(EMP, 'payroll:processed', payload);
  // emit is synchronous
  assert.equal(emits.length, 1);
  assert.equal(emits[0].id, 'sock-emp');
  assert.equal(emits[0].event, 'payroll:processed');
  assert.strictEqual(emits[0].payload, payload, 'payload passed through UNCHANGED (same reference)');
  // persistence was invoked write-through with the same recipient/event/payload
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].slice(0, 3), [EMP, 'payroll:processed', payload]);

  feed.recordNotification = origRecord;
  notif.setPersistForTests(false);
});
