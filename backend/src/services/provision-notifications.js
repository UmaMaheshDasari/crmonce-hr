/**
 * Self-provisioning for the server-side Notification Feed — ONE additive table,
 * TEXT-only columns, idempotent + lock-aware (mirrors provision-celebrations.js):
 *
 *   hr_notifications — one row per delivered in-app notification, scoped to a
 *      single recipient. This is the persistent backing store for the bell icon
 *      so notifications survive refresh / logout / device switch and so unread
 *      counts are computed server-side.
 *
 * SAFETY / scope:
 *   - Additive only. Never alters or deletes an existing column or table.
 *   - This is NOT hr_notificationlogs (that is the EMAIL audit / idempotency
 *     ledger and is left completely untouched).
 *   - No raw payloads are stored — only a pre-rendered title (see notification
 *     labels), matching the existing client-side M4 privacy decision.
 *   - Honors AUTO_PROVISION=false: the caller (server.js) gates the boot call;
 *     when provisioning is skipped and the table is absent, persistence simply
 *     degrades to best-effort (live socket delivery is unaffected).
 */
const axios = require('axios');
const d365 = require('./d365.service');

const label = (t) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.Label', LocalizedLabels: [{ '@odata.type': 'Microsoft.Dynamics.CRM.LocalizedLabel', Label: t, LanguageCode: 1033 }] });
const req = () => ({ Value: 'None', CanBeChanged: true, ManagedPropertyLogicalName: 'canmodifyrequirementlevelsettings' });
const str = (schema, display, maxLength = 200) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  SchemaName: schema, MaxLength: maxLength, FormatName: { Value: 'Text' }, RequiredLevel: req(), DisplayName: label(display), Description: label(display),
});

// ── hr_notifications (one row per recipient per notification) ─────────────────
const NOTIFS = {
  logical: 'hr_notification', schema: 'hr_Notification', set: 'hr_notifications',
  display: 'Notification', displayColl: 'Notifications',
  columns: [
    str('hr_RecipientId', 'Recipient Id', 100),  // the recipient's hr_hremployeeid (from the JWT) — NEVER a client value
    str('hr_Role', 'Recipient Role', 40),         // role at delivery time (employee | hr_manager | super_admin | recruiter) — audit only
    str('hr_Event', 'Event', 100),                // socket event name, e.g. request:new / payroll:processed
    str('hr_Title', 'Title', 400),                // pre-rendered label (NO raw payload stored)
    str('hr_IsRead', 'Is Read', 6),               // 'true' | 'false'
    str('hr_ReadOn', 'Read On', 40),              // ISO timestamp when marked read (empty until read)
  ],
};

const primaryAttr = (schema) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  SchemaName: `${schema.split('_')[0]}_Name`, MaxLength: 250, FormatName: { Value: 'Text' }, IsPrimaryName: true,
  RequiredLevel: req(), DisplayName: label('Name'), Description: label('Label'),
});
const entityBody = (t) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
  SchemaName: t.schema, EntitySetName: t.set, OwnershipType: 'UserOwned', HasActivities: false, HasNotes: false,
  DisplayName: label(t.display), DisplayCollectionName: label(t.displayColl), Description: label(t.display),
  Attributes: [{ ...primaryAttr(t.schema), SchemaName: 'hr_Name' }],
});

const isExists = (m) => /already exists|duplicate|with the name|with a name|is not unique/i.test(m || '');
const isMissing = (m) => /Could not find|does not exist|Resource not found|was not found|404/i.test(m || '');
const isLocked = (m) => /CustomizationLockException|customization is already running|another EntityCustomization|another customization/i.test(m || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function post(path, body) { const headers = await d365.getHeaders({ 'Content-Type': 'application/json' }); return axios.post(`${d365.baseUrl}/${path}`, body, { headers }); }

// Add every column (idempotent): an already-present column is a no-op, a lock
// bubbles up so the caller can retry, any other failure is a warning only.
async function addColumns(t, log) {
  for (const c of t.columns) {
    try { await post(`EntityDefinitions(LogicalName='${t.logical}')/Attributes`, c); }
    catch (e) { const m = e.response?.data?.error?.message || e.message; if (isLocked(m)) throw Object.assign(new Error(m), { locked: true }); if (!isExists(m)) log?.warn?.(`[provision] ${t.schema} column ${c.SchemaName}: ${m}`); }
  }
}

async function createSchema(t, log) {
  try { await post('EntityDefinitions', entityBody(t)); log?.info?.(`[provision] created entity ${t.schema}`); }
  catch (e) { const m = e.response?.data?.error?.message || e.message; if (isExists(m)) log?.info?.(`[provision] entity ${t.schema} already exists`); else if (isLocked(m)) throw Object.assign(new Error(m), { locked: true }); else throw new Error(m); }
  await addColumns(t, log);
}

async function ensureOne(t, log, opts) {
  const { retry = false, retryIntervalMs = 30000, retryTimeoutMs = 10 * 60 * 1000, ensureColumns = false } = opts;
  try {
    await d365.getList(t.set, { top: 1 });
    // Table already exists — best-effort add of any NEW columns (idempotent).
    if (ensureColumns) { try { await addColumns(t, log); } catch (e) { if (!e.locked) log?.warn?.(`[provision] ${t.set} column ensure skipped: ${e.message}`); } }
    return { status: 'exists' };
  }
  catch (e) {
    const m = e.response?.data?.error?.message || e.message;
    if (!isMissing(m)) { log?.warn?.(`[provision] ${t.set} probe inconclusive (${m}); skipping`); return { status: 'unavailable', reason: m }; }
  }
  const started = Date.now();
  for (;;) {
    try { await createSchema(t, log); log?.info?.(`[provision] ${t.set} ready`); return { status: 'created' }; }
    catch (e) {
      if (e.locked && retry && Date.now() - started + retryIntervalMs <= retryTimeoutMs) {
        log?.warn?.(`[provision] ${t.set}: Dataverse locked — retrying in ${retryIntervalMs / 1000}s`);
        await sleep(retryIntervalMs); continue;
      }
      log?.warn?.(`[provision] could not auto-create ${t.set}: ${e.message}`);
      return { status: e.locked ? 'locked' : 'unavailable', reason: e.message };
    }
  }
}

/** Ensure the hr_notifications table exists. Best-effort, lock-aware. Additive only. */
async function ensureNotificationsTable(log = console, opts = {}) {
  // ensureColumns:true so a newly-added column lands on an already-existing table.
  return { notifications: await ensureOne(NOTIFS, log, { ...opts, ensureColumns: true }) };
}

module.exports = { ensureNotificationsTable, NOTIFS_SET: NOTIFS.set };
