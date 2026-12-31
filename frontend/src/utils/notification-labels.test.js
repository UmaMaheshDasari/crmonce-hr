/**
 * Notification label + stored-entry validation helpers (notification bell).
 * Regression cover for: null/malformed payloads must never throw (M2), known events
 * map to readable text, unknown events humanize, and corrupted localStorage entries
 * are screened out (isValidNotif).
 * Run: `node --test src/utils/notification-labels.test.js`
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { getLabel, isValidNotif } from './notification-labels.js';

test('M2 — null / undefined / malformed payload never throws', () => {
  for (const bad of [null, undefined, 42, 'x', [], true]) {
    assert.doesNotThrow(() => getLabel('advance:requested', bad));
    assert.doesNotThrow(() => getLabel('compoff:rejected', bad));
    assert.doesNotThrow(() => getLabel('unknown:event', bad));
  }
  // Missing expected fields → still a clean string, no "undefined" interpolation crash.
  assert.strictEqual(typeof getLabel('payroll:processed', {}), 'string');
});

test('known events render readable labels', () => {
  assert.strictEqual(getLabel('leave:pending', { employeeName: 'Asha' }), 'New leave request from Asha pending approval');
  assert.strictEqual(getLabel('compoff:approved', { workedDate: '2026-12-01' }), 'Your comp-off was approved (2026-12-01)');
  assert.strictEqual(getLabel('advance:approved', { amount: 5000 }), 'Your advance salary was approved — ₹5,000');
  assert.strictEqual(getLabel('leave:updated', { status: 'approved' }), 'Leave request approved');
});

test('request:new names the actual request type, never defaults to "leave"', () => {
  assert.strictEqual(getLabel('request:new', { requestType: 'leave', employeeName: 'Asha' }), 'New leave request from Asha');
  assert.strictEqual(getLabel('request:new', { requestType: 'late_permission', employeeName: 'Asha' }), 'New late permission request from Asha');
  // The bug: a missing-punch / attendance-correction request used to show as "leave".
  assert.strictEqual(getLabel('request:new', { requestType: 'missing_punch', employeeName: 'Asha' }), 'New attendance correction request from Asha');
  assert.strictEqual(getLabel('request:new', { requestType: 'late_login', employeeName: 'Asha' }), 'New Late Login request from Asha');
  assert.strictEqual(getLabel('request:new', { requestType: 'early_logout', employeeName: 'Asha' }), 'New Early Logout request from Asha');
  // Unknown / missing type → neutral "request", never "leave".
  assert.strictEqual(getLabel('request:new', { requestType: 'something_else', employeeName: 'Asha' }), 'New request request from Asha');
  assert.strictEqual(getLabel('request:new', { employeeName: 'Asha' }), 'New request request from Asha');
  assert.strictEqual(getLabel('request:new', {}), 'New request request from an employee');
});

test('latelogin:submitted distinguishes early logout from late login', () => {
  assert.strictEqual(getLabel('latelogin:submitted', { employeeName: 'Asha', date: '2026-12-01' }), 'Late Login request from Asha for 2026-12-01');
  assert.strictEqual(getLabel('latelogin:submitted', { requestType: 'late_login', employeeName: 'Asha', date: '2026-12-01' }), 'Late Login request from Asha for 2026-12-01');
  // The bug: an early-logout submission used to read as "Late-login request".
  assert.strictEqual(getLabel('latelogin:submitted', { requestType: 'early_logout', employeeName: 'Asha', date: '2026-12-01' }), 'Early Logout request from Asha for 2026-12-01');
});

test('optional fields omitted → label still clean (no "undefined")', () => {
  assert.strictEqual(getLabel('payroll:processed', {}), 'Payroll processed');
  assert.strictEqual(getLabel('recruitment:new_applicant', {}), 'New applicant');
  assert.ok(!getLabel('attendance:anomaly', {}).includes('undefined'));
  assert.ok(!getLabel('advance:requested', {}).includes('undefined'));
});

test('unknown events are humanized, not shown raw', () => {
  assert.strictEqual(getLabel('leave:something_new', {}), 'Leave Something New');
  assert.strictEqual(getLabel('widget:foo_bar', {}), 'Widget Foo Bar');
  assert.strictEqual(getLabel('', {}), 'Notification');
  assert.strictEqual(getLabel(undefined, {}), 'Notification');
});

test('isValidNotif screens malformed stored entries', () => {
  assert.ok(isValidNotif({ id: '1-0', event: 'leave:pending', time: 't', read: false, label: 'x' }));
  // Rejected: wrong shape / corrupted values a hand-edited localStorage could contain.
  for (const bad of [null, undefined, 42, 'str', [], {}, { id: '1' }, { event: 'x' }, { id: '1', event: 123 }]) {
    assert.strictEqual(isValidNotif(bad), false);
  }
});
