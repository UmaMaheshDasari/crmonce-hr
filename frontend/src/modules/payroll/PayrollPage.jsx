import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { payrollApi, employeeApi } from '../../api/endpoints';
import { useAuth } from '../../context/AuthContext';
import { CurrencyDollarIcon, PlayIcon, XMarkIcon, BanknotesIcon, UserGroupIcon, ChartBarIcon, CalendarIcon, ExclamationTriangleIcon, ArrowDownTrayIcon, CheckCircleIcon, LockClosedIcon, LockOpenIcon, EyeIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import PayslipView from './PayslipView';
import SensitiveAmount from '../../components/SensitiveAmount';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const WARN_META = {
  no_salary_structure: { label: 'No Salary Structure', tone: 'bg-red-50 border-red-200 text-red-700' },
  attendance_missing: { label: 'Attendance Missing', tone: 'bg-amber-50 border-amber-200 text-amber-700' },
  working_days_missing: { label: 'Working Days Missing', tone: 'bg-amber-50 border-amber-200 text-amber-700' },
  leave_not_applied: { label: 'Leave Not Applied', tone: 'bg-orange-50 border-orange-200 text-orange-700' },
  leave_pending: { label: 'Pending Leave', tone: 'bg-sky-50 border-sky-200 text-sky-700' },
  pt_missing: { label: 'Professional Tax Missing', tone: 'bg-amber-50 border-amber-200 text-amber-700' },
};

// One warning row. "Leave Not Applied" gets the Approve Leave / Ignore / Send Reminder actions.
function WarningRow({ w, month, year, onIgnore }) {
  const meta = WARN_META[w.code] || { label: w.code, tone: 'bg-gray-50 border-gray-200 text-gray-600' };
  const remind = useMutation({
    mutationFn: () => payrollApi.remindLeave({ employeeId: w.employeeId, month, year }),
    onSuccess: () => toast.success('Reminder sent'),
    onError: (e) => toast.error(e.response?.data?.error || 'Failed to send reminder'),
  });
  return (
    <div className={`rounded-lg border px-3 py-2.5 ${meta.tone}`}>
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-wide">{meta.label}</p>
          <p className="text-sm font-medium mt-0.5">{w.employeeName || 'All employees'}{w.days ? ` · ${w.days} day(s)` : ''}</p>
          <p className="text-xs opacity-80 mt-0.5">{w.message}</p>
          {w.balances && <p className="text-[11px] opacity-70 mt-0.5">CL {w.balances.casual} · SL {w.balances.sick} · EL {w.balances.earned} · CompOff {w.balances.compOff}</p>}
        </div>
        {w.code === 'leave_not_applied' && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <Link to="/leave" className="px-2 py-1 text-xs font-semibold bg-white/70 rounded-lg hover:bg-white">Approve Leave</Link>
            <button onClick={() => remind.mutate()} disabled={remind.isPending} className="px-2 py-1 text-xs font-semibold bg-white/70 rounded-lg hover:bg-white disabled:opacity-50">Send Reminder</button>
            {onIgnore && <button onClick={onIgnore} className="px-2 py-1 text-xs font-semibold bg-white/70 rounded-lg hover:bg-white">Ignore &amp; Continue</button>}
          </div>
        )}
      </div>
    </div>
  );
}

function ProcessPayrollModal({ onClose }) {
  const qc = useQueryClient();
  const now = new Date();
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [scope, setScope] = useState('all');        // all | single
  const [employeeId, setEmployeeId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [checks, setChecks] = useState(null);
  const resetPeriod = () => { setConfirmed(false); setChecks(null); };

  // Employee list for single-person generation.
  const { data: empRes } = useQuery({
    queryKey: ['employees-lite'],
    queryFn: () => employeeApi.list({ limit: 500 }),
    enabled: scope === 'single',
  });
  const employees = empRes?.data?.data || empRes?.data || [];
  const selectedEmployee = employees.find(e => e.hr_hremployeeid === employeeId);
  const singleMissing = scope === 'single' && !employeeId;
  // Backend already accepts employeeIds — a one-item array generates one person.
  const target = () => ({ month, year, ...(scope === 'single' && employeeId ? { employeeIds: [employeeId] } : {}) });

  const validate = useMutation({
    mutationFn: () => payrollApi.validate(target()),
    onSuccess: (res) => setChecks(res.data),
    onError: (err) => toast.error(err.response?.data?.error || 'Validation failed'),
  });

  const mutation = useMutation({
    mutationFn: () => payrollApi.generate(target()),
    onSuccess: (res) => {
      const w = res.data?.warnings?.length || 0;
      toast.success((res.data?.message || `Payroll generated for ${res.data.count} employees`) + (w ? ` · ${w} warning(s)` : ''));
      qc.invalidateQueries({ queryKey: ['payroll'] });
      onClose();
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Payroll generation failed'),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-x-hidden overflow-y-auto">
        {/* Header */}
        <div className="px-6 py-5 border-b border-gray-100 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-emerald-100 rounded-xl flex items-center justify-center">
              <BanknotesIcon className="w-5 h-5 text-emerald-600" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-gray-900">Generate Payroll</h2>
              <p className="text-xs text-gray-500 mt-0.5">Select period to generate drafts</p>
            </div>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 text-gray-400 hover:text-gray-600 transition-colors">
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Month / Year side by side */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1.5">Month</label>
              <select className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-700 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none transition-all appearance-none" value={month} onChange={e => { setMonth(Number(e.target.value)); resetPeriod(); }}>
                {MONTHS.map((m, i) => <option key={m} value={i+1}>{m}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1.5">Year</label>
              <input type="number" className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-700 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none transition-all" value={year} onChange={e => { setYear(Number(e.target.value)); resetPeriod(); }} min={2020} max={2099} />
            </div>
          </div>

          {/* Scope: everyone or one employee */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-1.5">Generate for</label>
            <div className="grid grid-cols-2 gap-2">
              {[['all', 'All employees'], ['single', 'Single employee']].map(([key, label]) => (
                <button key={key} type="button"
                  onClick={() => { setScope(key); resetPeriod(); }}
                  className={`px-3 py-2 rounded-xl text-sm font-semibold border transition-colors ${scope === key ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-gray-50 border-gray-200 text-gray-600 hover:bg-gray-100'}`}>
                  {label}
                </button>
              ))}
            </div>
            {scope === 'single' && (
              <select value={employeeId} onChange={e => { setEmployeeId(e.target.value); resetPeriod(); }}
                className="mt-2 w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-700 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none transition-all">
                <option value="">Select employee…</option>
                {employees.map(e => (
                  <option key={e.hr_hremployeeid} value={e.hr_hremployeeid}>
                    {e.hr_hremployee1}{e.hr_employeeid ? ` (${e.hr_employeeid})` : ''}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Selected period display */}
          <div className="flex items-center justify-center">
            <div className="inline-flex items-center gap-3 bg-gradient-to-r from-indigo-50 to-violet-50 border border-indigo-100 rounded-2xl px-5 py-3">
              <CalendarIcon className="w-5 h-5 text-indigo-500" />
              <span className="text-sm font-bold text-indigo-900">{MONTHS[month-1]} {year}</span>
            </div>
          </div>

          {/* Pre-flight validation (spec §Validation / §Warnings) */}
          <div>
            <button onClick={() => validate.mutate()} disabled={validate.isPending || singleMissing}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-xl hover:bg-indigo-100 disabled:opacity-50 transition-colors">
              <ShieldCheckIcon className="w-4 h-4" /> {validate.isPending ? 'Validating…' : 'Validate before generating'}
            </button>
            {singleMissing && <p className="mt-2 text-xs font-medium text-amber-600">Select an employee to generate a single payslip.</p>}
            {checks && (
              <div className="mt-3 space-y-2">
                <div className="flex items-center gap-2 text-xs text-gray-500 flex-wrap">
                  <span className="inline-flex items-center gap-1 font-semibold text-emerald-600"><CheckCircleIcon className="w-4 h-4" /> {checks.ready} ready</span>
                  {checks.blocked > 0 && <span className="inline-flex items-center gap-1 font-semibold text-red-600"><XMarkIcon className="w-4 h-4" /> {checks.blocked} without structure</span>}
                  {checks.locked > 0 && <span className="inline-flex items-center gap-1 font-semibold text-gray-500"><LockClosedIcon className="w-4 h-4" /> {checks.locked} locked</span>}
                </div>
                {checks.warnings?.length > 0 ? (
                  <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
                    {checks.warnings.map((w, i) => <WarningRow key={i} w={w} month={month} year={year} onIgnore={() => setConfirmed(true)} />)}
                  </div>
                ) : (
                  <p className="flex items-center gap-2 text-sm text-emerald-600"><CheckCircleIcon className="w-4 h-4" /> No warnings — ready to generate.</p>
                )}
              </div>
            )}
          </div>

          {/* Confirmation step */}
          <div className={`rounded-xl border p-4 transition-all duration-200 ${confirmed ? 'bg-emerald-50 border-emerald-200' : 'bg-amber-50 border-amber-100'}`}>
            <div className="flex items-start gap-3">
              <ExclamationTriangleIcon className={`w-5 h-5 flex-shrink-0 mt-0.5 ${confirmed ? 'text-emerald-600' : 'text-amber-600'}`} />
              <div className="flex-1">
                <p className={`text-sm font-medium ${confirmed ? 'text-emerald-800' : 'text-amber-800'}`}>
                  {confirmed ? 'Ready to process!' : 'Please confirm this action'}
                </p>
                <p className={`text-xs mt-1 ${confirmed ? 'text-emerald-600' : 'text-amber-600'}`}>
                  This will generate draft payroll for {scope === 'single' ? (selectedEmployee?.hr_hremployee1 || 'the selected employee') : 'all active employees'} for {MONTHS[month-1]} {year}.
                </p>
                {!confirmed && (
                  <button
                    onClick={() => setConfirmed(true)}
                    disabled={singleMissing}
                    className="mt-3 text-xs font-semibold text-amber-700 bg-amber-100 hover:bg-amber-200 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    I understand, confirm
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-100 bg-gray-50/50 flex gap-3">
          <button onClick={onClose} className="flex-1 px-4 py-2.5 text-sm font-semibold text-gray-700 bg-white border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors">
            Cancel
          </button>
          <button
            onClick={() => mutation.mutate()}
            disabled={!confirmed || mutation.isPending || singleMissing}
            className="flex-1 px-4 py-2.5 text-sm font-semibold text-white bg-indigo-600 rounded-xl shadow-md shadow-indigo-200 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition-all"
          >
            {mutation.isPending && <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
            <PlayIcon className="w-4 h-4" />
            Generate
          </button>
        </div>
      </div>
    </div>
  );
}

export default function PayrollPage() {
  const { isHR, hasPermission, isSuperAdmin } = useAuth();
  const canProcess = hasPermission('payroll.process');   // generate / approve / release (RBAC Phase D)
  const canLock = hasPermission('payroll.edit');          // lock a processed month
  const canReports = hasPermission('payroll.export');
  const qc = useQueryClient();
  const [showModal, setShowModal] = useState(false);
  const [viewRec, setViewRec] = useState(null);
  const [filterYear, setFilterYear] = useState(new Date().getFullYear());
  const [filterMonth, setFilterMonth] = useState(0);   // 0 = All months (year-wide); 1-12 = a single month
  const [page, setPage] = useState(1);
  const limit = 20;

  const { data, isLoading } = useQuery({
    queryKey: ['payroll', filterYear, filterMonth, page],
    // Backend enforces hr_month/hr_year at the query — month isolation is never trusted to the UI.
    queryFn: () => payrollApi.list({ year: filterYear, ...(filterMonth ? { month: filterMonth } : {}), page, limit }),
    placeholderData: (prev) => prev,
  });

  const records = data?.data?.data || [];
  const total = data?.data?.count || 0;
  const totalPages = Math.ceil(total / limit);

  const approveMutation = useMutation({
    mutationFn: (id) => payrollApi.approve(id),
    onSuccess: (res) => { toast.success(res.data?.message || 'Payroll approved'); qc.invalidateQueries({ queryKey: ['payroll'] }); },
    onError: (err) => toast.error(err.response?.data?.error || 'Approve failed'),
  });
  const releaseMutation = useMutation({
    mutationFn: (id) => payrollApi.release(id),
    onSuccess: () => { toast.success('Payroll released'); qc.invalidateQueries({ queryKey: ['payroll'] }); },
    onError: (err) => toast.error(err.response?.data?.error || 'Release failed'),
  });
  // Bulk-release every APPROVED (processed) row for the selected month → Released. Drafts are
  // never released by this (they must be approved first); already-released rows are untouched.
  const releaseMonthMutation = useMutation({
    mutationFn: ({ month, year }) => payrollApi.releaseMonth({ month, year }),
    onSuccess: (res) => {
      const d = res.data || {};
      const msg = d.message || 'Approved payrolls released';
      // Surface partial outcomes honestly: a failure is an error, a disabled-structure skip
      // is a warning, and plain success only when everything that could release did.
      if (d.failed > 0) toast.error(msg, { duration: 7000 });
      else if (d.skippedDisabled > 0) toast(msg, { icon: '⚠️', duration: 7000 });
      else if (!d.released) toast(msg, { icon: 'ℹ️' });
      else toast.success(msg);
      qc.invalidateQueries({ queryKey: ['payroll'] });
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Release all failed'),
  });
  const lockMutation = useMutation({
    mutationFn: (id) => payrollApi.lock(id),
    onSuccess: (res) => { toast.success(res.data?.message || 'Payroll locked'); qc.invalidateQueries({ queryKey: ['payroll'] }); },
    onError: (err) => toast.error(err.response?.data?.error || 'Lock failed'),
  });
  const unlockMutation = useMutation({
    mutationFn: (id) => payrollApi.unlock(id),
    onSuccess: (res) => { toast.success(res.data?.message || 'Payroll unlocked'); qc.invalidateQueries({ queryKey: ['payroll'] }); },
    onError: (err) => toast.error(err.response?.data?.error || 'Unlock failed'),
  });

  const downloadBlob = (blob, filename) => {
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
    window.URL.revokeObjectURL(url);
  };
  const REPORTS = [
    { type: 'payroll-register', label: 'Payroll Register' },
    { type: 'salary-register', label: 'Salary Register' },
    { type: 'attendance-register', label: 'Attendance Register' },
    { type: 'employee-master', label: 'Employee Master' },
    { type: 'bank-transfer', label: 'Bank Transfer' },
  ];
  const [downloadingReport, setDownloadingReport] = useState('');
  const runReport = async (type, label) => {
    setDownloadingReport(type);
    try {
      // Pass the SAME period as the table. The backend export query filters by month+year, so
      // an August download can never contain July (and vice-versa).
      const res = await payrollApi.report(type, { year: filterYear, ...(filterMonth ? { month: filterMonth } : {}) });
      const period = filterMonth ? `${MONTHS[filterMonth - 1]}_${filterYear}` : `${filterYear}`;
      downloadBlob(new Blob([res.data]), `${label.replace(/\s+/g, '_')}_${period}.xlsx`);
      toast.success(`${label} downloaded`);
    } catch { toast.error(`Failed to generate ${label}`); }
    finally { setDownloadingReport(''); }
  };

  const totalNet = records.reduce((s, r) => s + (r._net ?? r.hr_netpay ?? 0), 0);

  const summaryCards = [
    {
      label: 'Total Disbursed',
      value: `\u20b9${(totalNet/100000).toFixed(2)}L`,
      sensitive: true,
      icon: BanknotesIcon,
      iconBg: 'bg-indigo-100',
      iconColor: 'text-indigo-600',
      border: 'border-l-indigo-500',
      valueColor: 'text-indigo-700',
      trend: totalNet > 0 ? '+' : '',
    },
    {
      label: 'Employees Paid',
      value: records.length,
      icon: UserGroupIcon,
      iconBg: 'bg-emerald-100',
      iconColor: 'text-emerald-600',
      border: 'border-l-emerald-500',
      valueColor: 'text-emerald-700',
      trend: records.length > 0 ? 'Active' : '',
    },
    {
      label: 'Avg Net Pay',
      value: records.length > 0 ? `\u20b9${Math.round(totalNet / records.length).toLocaleString('en-IN')}` : '\u20b90',
      sensitive: true,
      icon: ChartBarIcon,
      iconBg: 'bg-violet-100',
      iconColor: 'text-violet-600',
      border: 'border-l-violet-500',
      valueColor: 'text-gray-900',
      trend: records.length > 0 ? 'Per employee' : '',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">{isHR() ? 'Payroll' : 'My Payslips'}</h1>
          <p className="text-sm text-gray-500 mt-1">{total} records</p>
        </div>
        {canProcess && (
          <button
            onClick={() => setShowModal(true)}
            className="inline-flex items-center gap-2.5 px-5 py-2.5 bg-indigo-600 text-white text-sm font-semibold rounded-xl shadow-md shadow-indigo-200 hover:bg-indigo-700 hover:shadow-lg hover:shadow-indigo-200 transition-all duration-200"
          >
            <PlayIcon className="w-4.5 h-4.5" /> Generate Payroll
          </button>
        )}
      </div>

      {/* Reports (payroll.export) */}
      {canReports && (
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider mr-1">Reports</span>
            {REPORTS.map(rep => (
              <button key={rep.type} onClick={() => runReport(rep.type, rep.label)} disabled={downloadingReport === rep.type}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 border border-gray-200 rounded-lg hover:bg-gray-100 disabled:opacity-50 transition-colors">
                <ArrowDownTrayIcon className="w-3.5 h-3.5" />
                {downloadingReport === rep.type ? 'Generating…' : rep.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Summary Cards (HR only) */}
      {isHR() && records.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {summaryCards.map(s => (
            <div key={s.label} className={`bg-white rounded-xl border border-gray-100 border-l-4 ${s.border} p-5 shadow-sm hover:shadow-md transition-shadow duration-200`}>
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">{s.label}</p>
                  <p className={`text-2xl font-bold mt-2 ${s.valueColor} tracking-tight`}>{s.sensitive ? <SensitiveAmount value={s.value} label={s.label.toLowerCase()} format={(v) => v} /> : s.value}</p>
                  {s.trend && (
                    <p className="text-xs font-medium text-gray-400 mt-1">{s.trend}</p>
                  )}
                </div>
                <div className={`w-10 h-10 ${s.iconBg} rounded-full flex items-center justify-center flex-shrink-0`}>
                  <s.icon className={`w-5 h-5 ${s.iconColor}`} />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Year Filter */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-4">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <CalendarIcon className="w-4 h-4 text-gray-400" />
            <label className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Year</label>
          </div>
          <select
            className="px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm font-medium text-gray-700 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none transition-all appearance-none"
            value={filterYear}
            onChange={e => { setFilterYear(Number(e.target.value)); setPage(1); }}
          >
            {[2024, 2025, 2026].map(y => <option key={y}>{y}</option>)}
          </select>
          <label className="text-xs font-semibold text-gray-400 uppercase tracking-wider ml-2">Month</label>
          <select
            className="px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm font-medium text-gray-700 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none transition-all appearance-none"
            value={filterMonth}
            onChange={e => { setFilterMonth(Number(e.target.value)); setPage(1); }}
          >
            <option value={0}>All months</option>
            {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
          {canProcess && (
            <div className="ml-auto flex items-center gap-3">
              {/* Release All works one month at a time — guide the HR user when "All months" is selected. */}
              {!filterMonth && (
                <span className="text-xs text-amber-600 font-medium hidden sm:inline">Select a month to release its approved payrolls</span>
              )}
              <button
                onClick={() => {
                  if (!filterMonth) { toast.error('Select a specific month above to release its approved payrolls.'); return; }
                  const period = `${MONTHS[filterMonth - 1]} ${filterYear}`;
                  if (!window.confirm(`Release ALL approved payrolls for ${period}?\n\nOnly Approved records are released. Drafts are skipped (approve them first) and already-released records stay as they are.`)) return;
                  releaseMonthMutation.mutate({ month: filterMonth, year: filterYear });
                }}
                disabled={!filterMonth || releaseMonthMutation.isPending}
                title={filterMonth ? `Release every approved payroll for ${MONTHS[filterMonth - 1]} ${filterYear}` : 'Select a specific month above — Release All releases one month at a time'}
                className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white text-sm font-semibold rounded-lg shadow-sm hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <BanknotesIcon className="w-4 h-4" /> {releaseMonthMutation.isPending ? 'Releasing…' : 'Release All (Approved)'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-gray-50/80">
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Employee</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Period</th>
                <th className="px-5 py-3.5 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider">Basic</th>
                <th className="px-5 py-3.5 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider">Allowances</th>
                <th className="px-5 py-3.5 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider">Deductions</th>
                <th className="px-5 py-3.5 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider">Net Pay</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Status</th>
                <th className="px-5 py-3.5 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Processed On</th>
                <th className="px-5 py-3.5 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100/70">
              {isLoading ? (
                Array(8).fill(0).map((_, i) => (
                  <tr key={i}>{Array(9).fill(0).map((_, j) => (
                    <td key={j} className="px-5 py-4"><div className="h-4 bg-gray-100 rounded-md animate-pulse" /></td>
                  ))}</tr>
                ))
              ) : records.length === 0 ? (
                <tr><td colSpan={9} className="px-5 py-16 text-center">
                  <div className="flex flex-col items-center gap-2">
                    <BanknotesIcon className="w-10 h-10 text-gray-300" />
                    <p className="text-sm text-gray-400 font-medium">No payroll records found</p>
                    <p className="text-xs text-gray-300">Process payroll to get started</p>
                  </div>
                </td></tr>
              ) : (
                records.map(r => (
                  <tr key={r.hr_hrpayrollid} className="hover:bg-gray-50/50 transition-colors duration-150">
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-full bg-gradient-to-br from-indigo-400 to-violet-500 flex items-center justify-center text-white text-xs font-bold shadow-sm flex-shrink-0">
                          {(r['_hr_hremployee_value@OData.Community.Display.V1.FormattedValue'] || 'E')[0].toUpperCase()}
                        </div>
                        <span className="text-sm font-semibold text-gray-900">
                          {r['_hr_hremployee_value@OData.Community.Display.V1.FormattedValue'] || '\u2014'}
                        </span>
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      <span className="inline-flex items-center gap-1.5 text-sm text-gray-700 font-medium">
                        <CalendarIcon className="w-3.5 h-3.5 text-gray-400" />
                        {MONTHS[(r.hr_month||1)-1].slice(0,3)} {r.hr_year}
                      </span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm text-gray-700 font-medium"><SensitiveAmount value={r._basic ?? r.hr_basic} label="salary" /></span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm text-emerald-600 font-semibold"><SensitiveAmount value={r._allowances ?? r.hr_allowances} label="allowances" format={(n) => `+₹${(Number(n) || 0).toLocaleString('en-IN')}`} /></span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm text-red-500 font-semibold"><SensitiveAmount value={r._deductions ?? r.hr_deductions} label="deductions" format={(n) => `-₹${(Number(n) || 0).toLocaleString('en-IN')}`} /></span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm font-bold text-gray-900"><SensitiveAmount value={r._net ?? r.hr_netpay} label="net pay" /></span>
                    </td>
                    <td className="px-5 py-4">
                      {(() => {
                        const cfg = r.hr_status === 'paid' ? { dot: 'bg-emerald-500', text: 'text-emerald-700', label: 'Released' }
                          : r.hr_status === 'processed' ? { dot: 'bg-blue-500', text: 'text-blue-700', label: 'Approved' }
                          : { dot: 'bg-amber-400', text: 'text-amber-700', label: 'Draft' };
                        return (
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                            <span className={`w-2 h-2 rounded-full ${cfg.dot}`} />
                            <span className={cfg.text}>{cfg.label}</span>
                            {r.hr_locked === 'true' && <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded ml-1"><LockClosedIcon className="w-3 h-3" /> Locked</span>}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-5 py-4 text-sm text-gray-500">
                      {r.hr_processeddate ? format(new Date(r.hr_processeddate), 'dd-MM-yyyy') : '\u2014'}
                    </td>
                    <td className="px-5 py-4">
                      <div className="flex items-center justify-center gap-1.5 flex-wrap">
                        <button onClick={() => setViewRec(r)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-gray-600 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors">
                          <EyeIcon className="w-3.5 h-3.5" /> View
                        </button>
                        {canProcess && r.hr_status === 'draft' && (
                          <button onClick={() => approveMutation.mutate(r.hr_hrpayrollid)} disabled={approveMutation.isPending}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 disabled:opacity-50 transition-colors">
                            <CheckCircleIcon className="w-3.5 h-3.5" /> Approve
                          </button>
                        )}
                        {canProcess && r.hr_status === 'processed' && (
                          <button onClick={() => releaseMutation.mutate(r.hr_hrpayrollid)} disabled={releaseMutation.isPending}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-emerald-600 bg-emerald-50 rounded-lg hover:bg-emerald-100 disabled:opacity-50 transition-colors">
                            <BanknotesIcon className="w-3.5 h-3.5" /> Release
                          </button>
                        )}
                        {canLock && (r.hr_status === 'processed' || r.hr_status === 'paid') && r.hr_locked !== 'true' && (
                          <button onClick={() => lockMutation.mutate(r.hr_hrpayrollid)} disabled={lockMutation.isPending}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-50 transition-colors" title="Lock so this month can never be regenerated">
                            <LockClosedIcon className="w-3.5 h-3.5" /> Lock
                          </button>
                        )}
                        {isSuperAdmin() && r.hr_locked === 'true' && (
                          <button onClick={() => unlockMutation.mutate(r.hr_hrpayrollid)} disabled={unlockMutation.isPending}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-amber-700 bg-amber-50 rounded-lg hover:bg-amber-100 disabled:opacity-50 transition-colors">
                            <LockOpenIcon className="w-3.5 h-3.5" /> Unlock
                          </button>
                        )}
                        {(r.hr_status === 'processed' || r.hr_status === 'paid') && (
                          <button
                            onClick={async () => {
                              try {
                                const res = await payrollApi.downloadPayslip(r.hr_hrpayrollid);
                                downloadBlob(new Blob([res.data], { type: 'application/pdf' }), `Payslip_${MONTHS[(r.hr_month||1)-1]}_${r.hr_year}.pdf`);
                                toast.success('Payslip downloaded');
                              } catch { toast.error('Failed to download payslip'); }
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-indigo-600 bg-indigo-50 rounded-lg hover:bg-indigo-100 transition-colors"
                          >
                            <ArrowDownTrayIcon className="w-3.5 h-3.5" /> PDF
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div className="px-5 py-3.5 border-t border-gray-100 flex items-center justify-between">
            <span className="text-sm text-gray-500">Page <span className="font-medium text-gray-700">{page}</span> of <span className="font-medium text-gray-700">{totalPages}</span></span>
            <div className="flex gap-2">
              <button onClick={() => setPage(p => p-1)} disabled={page === 1} className="px-4 py-1.5 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">Prev</button>
              <button onClick={() => setPage(p => p+1)} disabled={page >= totalPages} className="px-4 py-1.5 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">Next</button>
            </div>
          </div>
        )}
      </div>

      {showModal && <ProcessPayrollModal onClose={() => setShowModal(false)} />}
      {viewRec && <PayslipView record={viewRec} onClose={() => setViewRec(null)} />}
    </div>
  );
}
