import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { salaryStructureApi, employeeApi, payrollSettingsApi } from '../../api/endpoints';
import {
  BanknotesIcon, PlusIcon, XMarkIcon, PencilSquareIcon, TrashIcon,
  ClockIcon, CheckBadgeIcon, ArrowTrendingUpIcon, UserCircleIcon,
  NoSymbolIcon, ArrowPathIcon,
} from '@heroicons/react/24/outline';
import { useAuth } from '../../context/AuthContext';
import { fmtDate } from '../../utils/format';
import { calculateProfessionalTax } from '../../utils/professionalTax';
import SearchSelect from '../../components/SearchSelect';
import Modal, { ModalBody, ModalFooter } from '../../components/Modal';
import EmployeeAvatar from '../../components/Avatar';
import SensitiveAmount from '../../components/SensitiveAmount';
import toast from 'react-hot-toast';

const inr = (n) => '₹' + (Number(n) || 0).toLocaleString('en-IN');
const EARNINGS = [
  ['basic', 'Basic Salary', true], ['hra', 'House Rent Allowance (HRA)'], ['special', 'Special Allowance'],
  ['medical', 'Medical Allowance'], ['conveyance', 'Conveyance Allowance'], ['otherAllowance', 'Other Allowance'],
];
// Professional Tax is auto-calculated (slab) and read-only — NOT in this list.
const DEDUCTIONS = [
  ['incomeTax', 'Income Tax (TDS)'], ['otherDeductions', 'Other Deductions'],
];
// Named allowances whose value already has a dedicated field above — a Settings-seeded
// "Additional Allowance" must not duplicate these (kept lower-case for comparison).
const RESERVED_ALLOWANCE_NAMES = new Set([
  'basic', 'basic salary', 'hra', 'house rent allowance', 'house rent allowance (hra)',
  'special allowance', 'medical allowance', 'conveyance', 'conveyance allowance',
  'other allowance', 'other allowances', 'gross', 'overtime',
]);
const STATUS_BADGE = {
  active: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
  superseded: 'bg-gray-100 text-gray-500 ring-gray-500/10',
  draft: 'bg-amber-50 text-amber-700 ring-amber-600/20',
  disabled: 'bg-rose-50 text-rose-700 ring-rose-600/20',
};

// ── Avatar — delegates to the shared component (resolver + broken-image → initials) ──
function Avatar({ name, photo, size = 'md' }) {
  const box = size === 'sm' ? 'w-9 h-9' : 'w-11 h-11';
  const txt = size === 'sm' ? 'text-xs' : 'text-sm';
  return <EmployeeAvatar name={name} photo={photo} className={`${box} rounded-full bg-indigo-100 ring-2 ring-white shadow`} initialsClassName={`${txt} text-indigo-700 font-bold`} />;
}

// ── Create / Edit modal ──
function SalaryFormModal({ record, employees, onClose }) {
  const qc = useQueryClient();
  const isEdit = !!record;
  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm({
    defaultValues: {
      employeeId: record?.employeeId || '',
      effectiveFrom: record?.effectiveFrom || new Date().toISOString().slice(0, 10),
      basic: record?.basic ?? '', hra: record?.hra ?? 0, special: record?.special ?? 0,
      medical: record?.medical ?? 0, conveyance: record?.conveyance ?? 0, otherAllowance: record?.otherAllowance ?? 0,
      pfApplicable: record ? record.pfApplicable : true, pfAmount: record?.pfAmount ?? 0,
      incomeTax: record?.incomeTax ?? 0, otherDeductions: record?.otherDeductions ?? 0,
      status: record?.status === 'draft' ? 'draft' : 'active', remarks: record?.remarks || '',
    },
  });

  // Additional (named) allowances — Bonus, Food, Internet, … Stored per revision.
  // On EDIT we load the record's list; on CREATE we seed from Settings → Default
  // Allowances (names only, amount 0), excluding the ones with a dedicated field.
  const [extras, setExtras] = useState(
    Array.isArray(record?.customAllowances) ? record.customAllowances.map((a) => ({ name: a.name || '', amount: a.amount ?? 0, month: a.month || '', year: a.year || '' })) : []
  );
  const [seeded, setSeeded] = useState(isEdit);   // edit mode needs no seeding
  const [extrasError, setExtrasError] = useState('');   // M1: block an incomplete one-time period
  const { data: settingsRes } = useQuery({
    queryKey: ['payroll-settings'], queryFn: () => payrollSettingsApi.get(), enabled: !isEdit && !seeded,
  });
  useEffect(() => {
    if (seeded || isEdit) return;
    const list = settingsRes?.data?.resolved?.defaultAllowances;
    if (!Array.isArray(list)) return;
    const seededRows = list
      .filter((a) => a && a.name && !RESERVED_ALLOWANCE_NAMES.has(String(a.name).trim().toLowerCase()))
      .map((a) => ({ name: String(a.name).trim(), amount: 0 }));
    if (seededRows.length) setExtras(seededRows);
    setSeeded(true);
  }, [settingsRes, seeded, isEdit]);

  const addExtra = () => setExtras((xs) => [...xs, { name: '', amount: 0, month: '', year: '' }]);
  const updateExtra = (i, patch) => { setExtrasError(''); setExtras((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x))); };
  const removeExtra = (i) => setExtras((xs) => xs.filter((_, j) => j !== i));

  const w = watch();
  const n = (v) => Number(v) || 0;
  // A row with BOTH month (1–12) and year is a ONE-TIME allowance (e.g. a Diwali bonus) that
  // applies only to that month's payroll; a row with neither is recurring (every month).
  const isOneTimeRow = (e) => n(e.month) >= 1 && n(e.month) <= 12 && n(e.year) > 0;
  // M1: a half-filled period (month set without a valid year, or vice-versa) must NOT be
  // silently saved as a recurring allowance — it is a validation error.
  const rowPeriodIncomplete = (e) => { const hasM = n(e.month) >= 1 && n(e.month) <= 12, hasY = n(e.year) > 0; return (hasM && !hasY) || (hasY && !hasM); };
  const recurringExtrasTotal = extras.reduce((s, e) => s + (isOneTimeRow(e) ? 0 : n(e.amount)), 0);
  const oneTimeExtrasTotal = extras.reduce((s, e) => s + (isOneTimeRow(e) ? n(e.amount) : 0), 0);
  const fixedGross = EARNINGS.reduce((s, [k]) => s + n(w[k]), 0);   // the six fixed components
  // Standing monthly Gross excludes one-time bonuses (they are paid only in their own month).
  const gross = fixedGross + recurringExtrasTotal;
  const pfApplicable = !!w.pfApplicable;
  // Professional Tax is charged on the fixed salary (Basic + regular allowances), NOT on
  // named/additional allowances (Bonus, …). Read-only, recalculated live.
  const professionalTax = calculateProfessionalTax(fixedGross);
  const totalDeductions = (pfApplicable ? n(w.pfAmount) : 0) + professionalTax + n(w.incomeTax) + n(w.otherDeductions);
  const net = gross - totalDeductions;

  const mutation = useMutation({
    mutationFn: (values) => isEdit ? salaryStructureApi.update(record.id, values) : salaryStructureApi.create(values),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['salary-structures'] });
      qc.invalidateQueries({ queryKey: ['salary-history'] });
      // The base structure saved, but its additional allowances could not be stored yet
      // (storage column still provisioning). Warn and KEEP the modal open so the entered
      // allowances aren't lost and the user can save again in a moment.
      if (res?.data?.allowancesSaved === false) {
        toast(res.data.warning || 'Saved, but additional allowances were not stored yet — please save again shortly.', { icon: '⚠️', duration: 7000 });
        return;
      }
      toast.success(isEdit ? 'Salary structure updated' : 'New salary revision created');
      onClose();
    },
    onError: (err) => toast.error(err.response?.data?.error || 'Failed to save salary structure'),
  });

  // pfApplicable is driven by the toggle (setValue), so read it from the form
  // state at submit time — never rely on it being a registered <input>.
  const onSubmit = (values) => {
    // M1: block an incomplete one-time period (month without year, or year without month) so a
    // one-time allowance can never be silently dropped to a recurring {name, amount} entry.
    // The user's entered rows are preserved (state untouched, modal stays open).
    if (extras.some(rowPeriodIncomplete)) {
      setExtrasError('Please enter the year for this one-time allowance (or clear the month to make it recurring).');
      return;
    }
    setExtrasError('');
    mutation.mutate({
      ...values,
      pfApplicable: !!watch('pfApplicable'),
      professionalTax,
      // Drop blank placeholder rows; backend re-validates (duplicates / reserved names / amounts).
      customAllowances: extras
        .map((e) => {
          const o = { name: String(e.name || '').trim(), amount: Number(e.amount) || 0 };
          const m = Number(e.month), y = Number(e.year);
          if (m >= 1 && m <= 12 && y > 0) { o.month = m; o.year = y; }   // one-time scope (both set)
          return o;
        })
        .filter((e) => e.name || e.amount),
    });
  };

  // Inline render fn (NOT a nested component) so uncontrolled inputs keep focus
  // across re-renders triggered by watch().
  const field = (name, label, required, disabled) => (
    <div key={name} className="space-y-1">
      <label className="block text-xs font-semibold text-gray-600">{label}{required && <span className="text-red-500 ml-0.5">*</span>}</label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 pointer-events-none">₹</span>
        <input type="number" min="0" step="1" disabled={disabled}
          className={`w-full h-10 pl-7 pr-3 bg-gray-50 border ${errors[name] ? 'border-red-300 ring-2 ring-red-100' : 'border-gray-200'} rounded-lg text-sm text-right focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 focus:bg-white transition-all disabled:opacity-50 disabled:bg-gray-100`}
          {...register(name, required ? { required: true, min: { value: 0, message: 'Cannot be negative' } } : { min: { value: 0, message: 'Cannot be negative' } })} />
      </div>
    </div>
  );

  return (
    <Modal
      title={isEdit ? 'Edit Salary Structure' : 'New Salary Structure'}
      subtitle={isEdit ? `${record.employeeName} · revision effective ${fmtDate(record.effectiveFrom)}` : 'Creates a new version — previous salary history is preserved.'}
      onClose={onClose} size="lg">
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col min-h-0 flex-1">
        <ModalBody className="space-y-6">
          {/* Employee + effective date */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-gray-600">Employee<span className="text-red-500 ml-0.5">*</span></label>
              {isEdit ? (
                <div className="h-10 px-3 flex items-center bg-gray-100 border border-gray-200 rounded-lg text-sm text-gray-700">{record.employeeName || '—'}</div>
              ) : (
                <>
                  <SearchSelect
                    value={w.employeeId}
                    onChange={(v) => setValue('employeeId', v, { shouldDirty: true, shouldValidate: true })}
                    options={employees.map(e => ({ value: e.hr_hremployeeid, label: `${e.hr_hremployee1}${e.hr_employeeid ? ` (${e.hr_employeeid})` : ''}` }))}
                    placeholder="Select employee…" error={!!errors.employeeId} />
                  <input type="hidden" {...register('employeeId', { required: true })} />
                </>
              )}
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-gray-600">Effective From<span className="text-red-500 ml-0.5">*</span></label>
              <input type="date" className={`w-full h-10 px-3 bg-gray-50 border ${errors.effectiveFrom ? 'border-red-300' : 'border-gray-200'} rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400`}
                {...register('effectiveFrom', { required: true })} />
            </div>
          </div>

          {/* Earnings */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400">Earnings</h3>
              <div className="text-sm"><span className="text-gray-400">Gross</span> <span className="font-bold text-indigo-600"><SensitiveAmount value={inr(gross)} label="gross salary" /></span></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {EARNINGS.map(([k, label, req]) => field(k, label, req))}
            </div>

            {/* Additional (named) allowances — Bonus, Food, … included in Gross, NOT in PT.
                Each can be recurring (every month) or one-time for a specific Month + Year. */}
            <div className="mt-4 rounded-xl border border-gray-200 bg-gray-50/60 p-3">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-gray-500">Additional Allowances</h4>
                  <p className="text-[11px] text-gray-400">Named allowances (e.g. Bonus). Set a <span className="font-medium">Month + Year</span> to pay it once (e.g. a Diwali bonus) — it won't repeat. Leave the month blank for a monthly allowance. Professional Tax is NOT charged on these.</p>
                </div>
                <button type="button" onClick={addExtra}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50 rounded-lg transition-colors shrink-0">
                  <PlusIcon className="w-4 h-4" /> Add Allowance
                </button>
              </div>
              {extras.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">No additional allowances. Click "Add Allowance" to add one (e.g. a one-time Bonus for a specific month).</p>
              ) : (
                <div className="space-y-2">
                  {extras.map((ex, i) => (
                    <div key={i} className="flex flex-wrap items-center gap-2">
                      <input type="text" value={ex.name} onChange={(e) => updateExtra(i, { name: e.target.value })}
                        placeholder="Allowance name (e.g. Bonus)"
                        className="flex-1 min-w-[140px] h-9 px-3 bg-white border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400" />
                      <div className="relative w-28">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 pointer-events-none">₹</span>
                        <input type="number" min="0" step="1" value={ex.amount}
                          onChange={(e) => updateExtra(i, { amount: e.target.value })}
                          className="w-full h-9 pl-7 pr-3 bg-white border border-gray-200 rounded-lg text-sm text-right focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400" />
                      </div>
                      <select value={ex.month || ''} onChange={(e) => updateExtra(i, { month: e.target.value })}
                        title="One-time: the month this applies to. Leave as 'Every month' for a recurring allowance."
                        className="h-9 px-2 w-28 bg-white border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400">
                        <option value="">Every month</option>
                        {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((mn, idx) => <option key={mn} value={idx + 1}>{mn}</option>)}
                      </select>
                      <input type="number" min="2000" max="2100" step="1" value={ex.year || ''} placeholder="Year"
                        onChange={(e) => updateExtra(i, { year: e.target.value })} disabled={!ex.month}
                        title={ex.month ? 'Year for this one-time allowance' : "Pick a month first (or leave both blank for 'every month')"}
                        className={`h-9 px-2 w-20 bg-white border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 disabled:bg-gray-100 disabled:text-gray-400 ${rowPeriodIncomplete(ex) ? 'border-red-300 ring-2 ring-red-100' : 'border-gray-200'}`} />
                      <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${isOneTimeRow(ex) ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-500'}`}>
                        {isOneTimeRow(ex) ? 'one-time' : 'recurring'}
                      </span>
                      <button type="button" onClick={() => removeExtra(i)} title="Remove"
                        className="p-2 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors">
                        <XMarkIcon className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                  {extrasError && <p className="text-[11px] text-red-600 pt-1">{extrasError}</p>}
                  {oneTimeExtrasTotal > 0 && (
                    <p className="text-[11px] text-amber-700 pt-1">One-time allowances total {inr(oneTimeExtrasTotal)} — added only to their chosen month's payslip, not to the standing monthly Gross above.</p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Deductions */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 mb-3">Deductions</h3>
            <div className="flex items-center gap-3 mb-3 p-3 bg-gray-50 rounded-lg">
              <button type="button" onClick={() => setValue('pfApplicable', !pfApplicable, { shouldDirty: true })}
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${pfApplicable ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${pfApplicable ? 'translate-x-6' : 'translate-x-1'}`} />
              </button>
              <span className="text-sm font-medium text-gray-700">PF Applicable</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {field('pfAmount', 'PF Amount', false, !pfApplicable)}
              {/* Professional Tax — auto-calculated from the slab, read-only */}
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-600">Professional Tax <span className="text-[10px] font-medium text-indigo-500">(auto)</span></label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400 pointer-events-none">₹</span>
                  <input type="text" readOnly tabIndex={-1} value={professionalTax.toLocaleString('en-IN')} title="Auto-calculated from the fixed salary (excludes Bonus / additional allowances)"
                    className="w-full h-10 pl-7 pr-3 bg-gray-100 border border-gray-200 rounded-lg text-sm text-right text-gray-700 cursor-not-allowed" />
                </div>
              </div>
              {DEDUCTIONS.map(([k, label]) => field(k, label))}
            </div>
            <p className="text-[11px] text-gray-400 mt-1.5">Professional Tax is set automatically from the fixed salary — <span className="font-medium">excluding Bonus / additional allowances</span> (slab): ₹0 up to ₹15,000 · ₹150 for ₹15,001–₹20,000 · ₹200 above ₹20,000.</p>
          </div>

          {/* Live totals */}
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-gray-50 rounded-xl p-3 text-center"><p className="text-[11px] uppercase tracking-wide text-gray-400">Gross</p><p className="text-lg font-bold text-gray-900"><SensitiveAmount value={inr(gross)} label="gross salary" /></p></div>
            <div className="bg-gray-50 rounded-xl p-3 text-center"><p className="text-[11px] uppercase tracking-wide text-gray-400">Deductions</p><p className="text-lg font-bold text-red-600">−<SensitiveAmount value={inr(totalDeductions)} label="deductions" /></p></div>
            <div className="bg-indigo-50 rounded-xl p-3 text-center"><p className="text-[11px] uppercase tracking-wide text-indigo-400">Net Salary</p><p className="text-lg font-bold text-indigo-700"><SensitiveAmount value={inr(net)} label="net salary" /></p></div>
          </div>

          {/* Status + remarks */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-gray-600">Status</label>
              <SearchSelect
                value={w.status}
                onChange={(v) => setValue('status', v, { shouldDirty: true })}
                options={[{ value: 'active', label: 'Active' }, { value: 'draft', label: 'Draft' }]}
                searchable={false} />
              <input type="hidden" {...register('status')} />
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-gray-600">Remarks</label>
              <input className="w-full h-10 px-3 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400" placeholder="e.g. Annual revision, promotion…" {...register('remarks')} />
            </div>
          </div>

        </ModalBody>
        <ModalFooter>
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800">Cancel</button>
          <button type="submit" disabled={mutation.isPending}
            className="px-5 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white text-sm font-medium rounded-xl hover:from-indigo-700 hover:to-indigo-800 disabled:opacity-50 shadow-lg shadow-indigo-500/25">
            {mutation.isPending ? 'Saving…' : isEdit ? 'Save Changes' : 'Create Revision'}
          </button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

// ── Salary History timeline ──
function HistoryModal({ employeeId, employeeName, onClose }) {
  const { data, isLoading } = useQuery({ queryKey: ['salary-history', employeeId], queryFn: () => salaryStructureApi.history(employeeId) });
  const rows = data?.data?.data || [];
  return (
    <Modal title="Salary History" subtitle={employeeName} onClose={onClose} size="md">
      <ModalBody>
          {isLoading ? <p className="text-center text-gray-400 py-8">Loading…</p> : rows.length === 0 ? (
            <p className="text-center text-gray-400 py-8">No salary history yet.</p>
          ) : (
            <ol className="relative border-l-2 border-gray-100 ml-3 space-y-6">
              {rows.map((r) => (
                <li key={r.id} className="ml-6">
                  <span className={`absolute -left-[9px] w-4 h-4 rounded-full ring-4 ring-white ${r.status === 'active' ? 'bg-emerald-500' : 'bg-gray-300'}`} />
                  <div className="bg-gray-50 rounded-xl p-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-bold text-gray-900">Effective {fmtDate(r.effectiveFrom)}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase ring-1 ${STATUS_BADGE[r.status] || STATUS_BADGE.superseded}`}>{r.status}</span>
                      </div>
                      <span className="text-sm font-bold text-indigo-600"><SensitiveAmount value={inr(r.gross)} label="gross salary" /></span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 mt-3 text-xs">
                      <div><p className="text-gray-400">Gross</p><p className="font-semibold text-gray-800"><SensitiveAmount value={inr(r.gross)} label="gross salary" /></p></div>
                      <div><p className="text-gray-400">Deductions</p><p className="font-semibold text-red-600">−<SensitiveAmount value={inr(r.totalDeductions)} label="deductions" /></p></div>
                      <div><p className="text-gray-400">Net</p><p className="font-semibold text-emerald-600"><SensitiveAmount value={inr(r.netSalary)} label="net salary" /></p></div>
                    </div>
                    {r.remarks && <p className="text-xs text-gray-500 mt-2 italic">{r.remarks}</p>}
                  </div>
                </li>
              ))}
            </ol>
          )}
      </ModalBody>
    </Modal>
  );
}

// ── Salary card ──
function SalaryCard({ record, canEdit, canDelete, onEdit, onDelete, onHistory, onDisable, onEnable, busy }) {
  const e = record._employee || {};
  const isDisabled = record.status === 'disabled';
  return (
    <div className={`bg-white rounded-2xl border shadow-sm hover:shadow-md transition-shadow overflow-hidden ${isDisabled ? 'border-rose-200' : 'border-gray-100'}`}>
      <div className="p-5">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <Avatar name={e.name || record.employeeName} photo={e.photo} />
            <div className="min-w-0">
              <p className="font-semibold text-gray-900 truncate">{e.name || record.employeeName || '—'}</p>
              <p className="text-xs text-gray-400 truncate">
                {e.employeeId && <span className="font-medium text-gray-500">{e.employeeId}</span>}
                {e.designation && <span> · {e.designation}</span>}
                {e.department && <span> · {e.department}</span>}
              </p>
            </div>
          </div>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase ring-1 shrink-0 ${STATUS_BADGE[record.status] || STATUS_BADGE.superseded}`}>{record.status}</span>
        </div>

        <div className="mt-4 flex items-end justify-between">
          <div>
            <p className="text-[11px] uppercase tracking-wide text-gray-400">Net Salary / month</p>
            <p className="text-2xl font-bold text-gray-900"><SensitiveAmount value={inr(record.netSalary)} label="net salary" /></p>
          </div>
          <div className="text-right text-xs text-gray-400">
            <p>Effective</p><p className="font-medium text-gray-600">{fmtDate(record.effectiveFrom)}</p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 mt-4 text-xs">
          <div className="bg-gray-50 rounded-lg px-3 py-2"><p className="text-gray-400">Gross</p><p className="font-semibold text-gray-800"><SensitiveAmount value={inr(record.gross)} label="gross salary" /></p></div>
          <div className="bg-gray-50 rounded-lg px-3 py-2"><p className="text-gray-400">Deductions</p><p className="font-semibold text-red-600">−<SensitiveAmount value={inr(record.totalDeductions)} label="deductions" /></p></div>
        </div>

        {isDisabled && (
          <div className="mt-4 flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">
            <NoSymbolIcon className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>Excluded from payroll — this employee is skipped until the structure is enabled or a new revision is added.</span>
          </div>
        )}
      </div>

      <div className="flex items-center border-t border-gray-50 divide-x divide-gray-50">
        <button onClick={() => onHistory(record)} className="flex-1 py-2.5 text-xs font-medium text-gray-500 hover:text-indigo-600 hover:bg-indigo-50/40 flex items-center justify-center gap-1.5"><ClockIcon className="w-4 h-4" /> History</button>
        {canEdit && !isDisabled && <button onClick={() => onEdit(record)} className="flex-1 py-2.5 text-xs font-medium text-gray-500 hover:text-indigo-600 hover:bg-indigo-50/40 flex items-center justify-center gap-1.5"><PencilSquareIcon className="w-4 h-4" /> Edit</button>}
        {canEdit && !isDisabled && <button onClick={() => onDisable(record)} disabled={busy} className="flex-1 py-2.5 text-xs font-medium text-gray-500 hover:text-rose-600 hover:bg-rose-50/40 disabled:opacity-50 flex items-center justify-center gap-1.5"><NoSymbolIcon className="w-4 h-4" /> Disable</button>}
        {canEdit && isDisabled && <button onClick={() => onEnable(record)} disabled={busy} className="flex-1 py-2.5 text-xs font-medium text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50/40 disabled:opacity-50 flex items-center justify-center gap-1.5"><ArrowPathIcon className="w-4 h-4" /> Enable</button>}
        {canDelete && <button onClick={() => onDelete(record)} className="flex-1 py-2.5 text-xs font-medium text-gray-500 hover:text-red-600 hover:bg-red-50/40 flex items-center justify-center gap-1.5"><TrashIcon className="w-4 h-4" /> Delete</button>}
      </div>
    </div>
  );
}

export default function SalaryStructurePage() {
  const { isHR: isHRRole, isSuperAdmin: isSuperAdminRole, hasPermission } = useAuth();
  const qc = useQueryClient();
  const isHR = isHRRole();                                 // HR scope (see-all / employee picker) — unchanged
  const canEditSalary = hasPermission('salary.edit');      // RBAC Phase D — create / update
  const isSuperAdmin = isSuperAdminRole();                 // delete stays super-admin-only (retained rule)

  const [showForm, setShowForm] = useState(false);
  const [editRecord, setEditRecord] = useState(null);
  const [historyFor, setHistoryFor] = useState(null);
  const [empFilter, setEmpFilter] = useState('');

  const { data, isLoading } = useQuery({ queryKey: ['salary-structures'], queryFn: () => salaryStructureApi.list() });
  const allRows = data?.data?.data || [];

  const { data: empRes } = useQuery({ queryKey: ['employees-lite'], queryFn: () => employeeApi.list({ limit: 500 }), enabled: isHR });
  const employees = empRes?.data?.data || empRes?.data || [];

  // Main grid = the LATEST revision per employee (any status), so a disabled structure stays
  // visible with an Enable action. allRows is newest-first, so the first row seen per employee
  // is that employee's current revision. Superseded older revisions live in History.
  const active = useMemo(() => {
    const seen = new Set();
    let rows = [];
    for (const r of allRows) {
      if (seen.has(r.employeeId)) continue;
      seen.add(r.employeeId);
      rows.push(r);
    }
    if (empFilter) rows = rows.filter(r => r.employeeId === empFilter);
    return rows;
  }, [allRows, empFilter]);

  // Payroll totals count only employees who are actually payable (disabled are excluded).
  const summary = useMemo(() => {
    const payable = active.filter(r => r.status !== 'disabled');
    return {
      count: payable.length,
      gross: payable.reduce((s, r) => s + r.gross, 0),
      net: payable.reduce((s, r) => s + r.netSalary, 0),
    };
  }, [active]);

  const deleteMutation = useMutation({
    mutationFn: (id) => salaryStructureApi.delete(id),
    onSuccess: () => { toast.success('Salary revision deleted'); qc.invalidateQueries({ queryKey: ['salary-structures'] }); },
    onError: (err) => toast.error(err.response?.data?.error || 'Failed to delete'),
  });
  const handleDelete = (r) => { if (window.confirm(`Delete the salary revision for ${r.employeeName} effective ${r.effectiveFrom}? History for other revisions is kept.`)) deleteMutation.mutate(r.id); };

  // Disable = exclude this employee from payroll (reversible); Enable re-includes them.
  const invalidateSalary = () => { qc.invalidateQueries({ queryKey: ['salary-structures'] }); qc.invalidateQueries({ queryKey: ['salary-history'] }); };
  const disableMutation = useMutation({
    mutationFn: (id) => salaryStructureApi.disable(id),
    onSuccess: () => { toast.success('Salary structure disabled — employee excluded from payroll'); invalidateSalary(); },
    onError: (err) => toast.error(err.response?.data?.error || 'Failed to disable'),
  });
  const enableMutation = useMutation({
    mutationFn: (id) => salaryStructureApi.enable(id),
    onSuccess: () => { toast.success('Salary structure enabled — employee included in payroll'); invalidateSalary(); },
    onError: (err) => toast.error(err.response?.data?.error || 'Failed to enable'),
  });
  const handleDisable = (r) => { if (window.confirm(`Disable the salary structure for ${r._employee?.name || r.employeeName}?\n\nThis employee will be EXCLUDED from payroll generation until you enable it again or add a new revision. No pay is calculated for them while disabled.`)) disableMutation.mutate(r.id); };
  const handleEnable = (r) => enableMutation.mutate(r.id);

  const openCreate = () => { setEditRecord(null); setShowForm(true); };
  const openEdit = (r) => { setEditRecord(r); setShowForm(true); };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-gradient-to-br from-indigo-500 to-indigo-700 rounded-xl flex items-center justify-center shadow-lg shadow-indigo-500/20">
            <BanknotesIcon className="w-5 h-5 text-white" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Salary Structure</h1>
            <p className="text-sm text-gray-400">{isHR ? 'Manage employee salary components. Every revision is versioned — history is never overwritten.' : 'Your current salary structure and revision history.'}</p>
          </div>
        </div>
        {canEditSalary && (
          <button onClick={openCreate} className="inline-flex items-center gap-2 px-4 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white text-sm font-medium rounded-xl hover:from-indigo-700 hover:to-indigo-800 shadow-lg shadow-indigo-500/25 self-start">
            <PlusIcon className="w-4.5 h-4.5" /> New Salary Structure
          </button>
        )}
      </div>

      {/* Summary (HR) */}
      {isHR && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {[
            { label: 'Employees on Payroll', value: summary.count, icon: UserCircleIcon, color: 'text-indigo-600' },
            { label: 'Monthly Gross', value: inr(summary.gross), sensitive: true, icon: ArrowTrendingUpIcon, color: 'text-emerald-600' },
            { label: 'Monthly Net Payout', value: inr(summary.net), sensitive: true, icon: CheckBadgeIcon, color: 'text-blue-600' },
          ].map(s => (
            <div key={s.label} className="bg-white rounded-xl border border-gray-100 shadow-sm p-4 flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-gray-50 flex items-center justify-center"><s.icon className={`w-5 h-5 ${s.color}`} /></div>
              <div><p className="text-[11px] uppercase tracking-wide text-gray-400">{s.label}</p><p className="text-xl font-bold text-gray-900">{s.sensitive ? <SensitiveAmount value={s.value} label={s.label.toLowerCase()} /> : s.value}</p></div>
            </div>
          ))}
        </div>
      )}

      {/* Filter (HR) */}
      {isHR && employees.length > 0 && (
        <div className="flex items-center gap-3">
          <select value={empFilter} onChange={e => setEmpFilter(e.target.value)}
            className="h-10 px-3 bg-white border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400">
            <option value="">All Employees</option>
            {employees.map(e => <option key={e.hr_hremployeeid} value={e.hr_hremployeeid}>{e.hr_hremployee1}</option>)}
          </select>
        </div>
      )}

      {/* Grid */}
      {isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 items-start">
          {[...Array(6)].map((_, i) => <div key={i} className="h-64 bg-white rounded-2xl border border-gray-100 animate-pulse" />)}
        </div>
      ) : active.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-16 text-center">
          <div className="w-16 h-16 bg-gray-100 rounded-2xl flex items-center justify-center mx-auto mb-4"><BanknotesIcon className="w-8 h-8 text-gray-300" /></div>
          <h3 className="text-lg font-semibold text-gray-700 mb-1">No salary structures yet</h3>
          <p className="text-sm text-gray-400">{isHR ? 'Click "New Salary Structure" to define an employee\'s salary.' : 'Your salary structure has not been set up yet. Please contact HR.'}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 items-start">
          {active.map(r => (
            <SalaryCard key={r.id} record={r}
              canEdit={canEditSalary} canDelete={isSuperAdmin}
              onEdit={openEdit} onDelete={handleDelete} onHistory={setHistoryFor}
              onDisable={handleDisable} onEnable={handleEnable}
              busy={disableMutation.isPending || enableMutation.isPending} />
          ))}
        </div>
      )}

      {showForm && <SalaryFormModal record={editRecord} employees={employees} onClose={() => setShowForm(false)} />}
      {historyFor && <HistoryModal employeeId={historyFor.employeeId} employeeName={historyFor._employee?.name || historyFor.employeeName} onClose={() => setHistoryFor(null)} />}
    </div>
  );
}
