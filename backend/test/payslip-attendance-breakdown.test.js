/**
 * Production-readiness (#6): the payslip model surfaces the attendance-deduction breakdown
 * (Section 6) parsed from the hr_attendancecalc snapshot, and the deduction line is labelled
 * "Attendance Deduction". No network (company passed in).
 */
process.env.NODE_ENV = 'test';
process.env.AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID || 'x';
process.env.AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET || 'x';
process.env.AZURE_TENANT_ID = process.env.AZURE_TENANT_ID || 'x';

const { test } = require('node:test');
const assert = require('node:assert');
const { payslipModel } = require('../src/services/payslip.service');

const COMPANY = { hr_name: 'Crmonce HR', hr_gstin: '', hr_cin: '', hr_email: 'hr@crmonce.com', hr_website: 'crmonce.com' };
const EMP = { hr_hremployee1: 'Test Emp', hr_employeeid: 'EMP1012', hr_department: 'Eng' };
const SNAP = JSON.stringify({
  v: 1, gross: 35000, pt: 200, net: 34522, deduction: 278,
  requiredMin: 11340, actualMin: 10000, lateMin: 90, earlyMin: 30, extraMin: 30, grantMin: 0,
  fullLeaves: 1, halfLeaves: 1, leaveMin: 810, eligibleMin: 60, nonEligibleMin: 60,
  absenceMin: 0, firmMin: 0, adjustedMin: 30, unadjustedMin: 90, perMin: 3.09, perHour: 185.19, dHpd: 9,
  days: [{ d: '2026-11-02', m: 60, e: 0, k: 'attended' }],
});
const PAYROLL = {
  hr_month: 11, hr_year: 2026, hr_basic: 35000, hr_gross: 35000, hr_netpay: 34522,
  hr_professionaltax: 200, hr_hourdeduction: 278, hr_lop: 0, hr_attendancecalc: SNAP, hr_status: 'processed',
};

test('payslip model exposes the attendance breakdown + "Attendance Deduction" row', async () => {
  const m = await payslipModel({ payroll: PAYROLL, employee: EMP, company: COMPANY });
  const ab = m.attendanceBreakdown;
  assert.ok(ab, 'attendanceBreakdown present');
  assert.strictEqual(ab.attendanceDeduction, 278);
  assert.strictEqual(ab.totalLateMinutes, 90);
  assert.strictEqual(ab.totalEarlyMinutes, 30);
  assert.strictEqual(ab.totalExtraMinutes, 30);
  assert.strictEqual(ab.adjustedMinutes, 30);
  assert.strictEqual(ab.unadjustedShortageMinutes, 90);
  assert.strictEqual(ab.approvedFullDayLeaves, 1);
  assert.strictEqual(ab.approvedHalfDayLeaves, 1);
  assert.ok(ab.rows.some(([l]) => l === 'Unadjusted Shortage'), 'rows include Unadjusted Shortage');
  // deduction line relabelled
  assert.ok(m.deductions.some((d) => d.label === 'Attendance Deduction' && d.amount === 278), 'Attendance Deduction line shown');
  assert.ok(!m.deductions.some((d) => d.label === 'Hourly Shortage Deduction'), 'old label removed');
});

test('legacy row without a snapshot → no breakdown (hidden), no crash', async () => {
  const m = await payslipModel({ payroll: { ...PAYROLL, hr_attendancecalc: undefined, hr_hourdeduction: 0 }, employee: EMP, company: COMPANY });
  assert.strictEqual(m.attendanceBreakdown, null);
});
