import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { employeeApi, documentApi } from '../../api/endpoints';
import { useAuth } from '../../context/AuthContext';
import { fmtDate } from '../../utils/format';
import {
  ArrowRightOnRectangleIcon, ArrowPathIcon, CalendarDaysIcon, ClockIcon,
  CheckCircleIcon, XCircleIcon, DocumentArrowUpIcon, XMarkIcon,
} from '@heroicons/react/24/outline';

const EXIT_REASONS = ['Resigned', 'Terminated', 'Contract Ended', 'Other'];

const ACTION_LABEL = {
  deactivate: 'Deactivated (Exit)',
  reactivate: 'Reactivated',
  long_leave_requested: 'Long Leave Requested',
  long_leave_approved: 'Long Leave Approved',
  long_leave_rejected: 'Long Leave Rejected',
  long_leave_closed: 'Long Leave Closed',
};
const STATUS_WORD = { active: 'Active', inactive: 'Inactive', on_leave: 'Long Leave' };
const LL_PILL = {
  pending: 'bg-amber-50 text-amber-700',
  approved: 'bg-blue-50 text-blue-700',
  rejected: 'bg-red-50 text-red-700',
  closed: 'bg-gray-100 text-gray-600',
};

function Field({ label, required, children }) {
  return (
    <label className="block">
      <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider">{label}{required && <span className="text-red-500"> *</span>}</span>
      <div className="mt-1.5">{children}</div>
    </label>
  );
}

function Modal({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 sticky top-0 bg-white">
          <h3 className="text-base font-bold text-gray-900">{title}</h3>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-600 rounded-lg"><XMarkIcon className="w-5 h-5" /></button>
        </div>
        <div className="p-6 space-y-4">{children}</div>
      </div>
    </div>
  );
}

const inputCls = 'w-full h-11 px-3.5 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 transition-all';

export default function EmployeeLifecyclePanel({ employeeId, employee }) {
  const { user, hasPermission } = useAuth();
  const qc = useQueryClient();
  const status = String(employee?.hr_status || '').toLowerCase();
  const isSelf = user?.id === employeeId;

  const canDeactivate = hasPermission('employees.deactivate') && !isSelf;
  const canReactivate = hasPermission('employees.reactivate') && !isSelf;
  const canLongLeave = hasPermission('employees.longleave');

  const { data: lcData } = useQuery({ queryKey: ['lifecycle', employeeId], queryFn: () => employeeApi.lifecycle(employeeId) });
  const history = lcData?.data?.history || [];
  const longLeave = lcData?.data?.longLeave || [];
  const openRequest = longLeave.find((r) => r.status === 'pending');

  const [modal, setModal] = useState(null);   // 'deactivate' | 'reactivate' | 'longleave' | null
  const [form, setForm] = useState({});
  const [file, setFile] = useState(null);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['employee', employeeId] });
    qc.invalidateQueries({ queryKey: ['lifecycle', employeeId] });
    qc.invalidateQueries({ queryKey: ['employees'] });
  };
  const close = () => { setModal(null); setForm({}); setFile(null); };
  const onErr = (e) => toast.error(e?.response?.data?.error || 'Action failed');

  const deactivateMut = useMutation({
    mutationFn: () => employeeApi.deactivate(employeeId, { relievingDate: form.relievingDate, exitReason: form.exitReason, remarks: form.remarks }),
    onSuccess: () => { toast.success('Employee deactivated'); refresh(); close(); }, onError: onErr,
  });
  const reactivateMut = useMutation({
    mutationFn: () => employeeApi.reactivate(employeeId, { joiningDate: form.joiningDate, reason: form.reason, remarks: form.remarks }),
    onSuccess: () => { toast.success('Employee reactivated'); refresh(); close(); }, onError: onErr,
  });
  const longLeaveMut = useMutation({
    mutationFn: async () => {
      // Upload the mandatory proof first (reuses the existing document mechanism), then
      // submit the Long-Leave request referencing the returned document id.
      const fd = new FormData();
      fd.append('file', file);
      fd.append('employeeId', employeeId);
      fd.append('documentType', 'Long Leave Proof');
      fd.append('name', `Long Leave Proof — ${form.leaveType || ''}`.trim());
      const up = await documentApi.upload(fd);
      const docId = up?.data?.id;
      if (!docId) throw new Error('Proof upload failed');
      return employeeApi.longLeaveSubmit(employeeId, {
        leaveType: form.leaveType, startDate: form.startDate, expectedReturnDate: form.expectedReturnDate, docId, remarks: form.remarks,
      });
    },
    onSuccess: () => { toast.success('Long Leave request submitted'); refresh(); close(); }, onError: onErr,
  });
  const decideMut = useMutation({
    mutationFn: ({ reqId, action }) => employeeApi.longLeaveDecide(employeeId, reqId, { action }),
    onSuccess: (_r, v) => { toast.success(`Long Leave ${v.action === 'approve' ? 'approved' : 'rejected'}`); refresh(); }, onError: onErr,
  });

  const submitDeactivate = () => {
    if (!form.relievingDate) return toast.error('Relieving Date is required.');
    if (!EXIT_REASONS.includes(form.exitReason)) return toast.error('Select a valid Exit Reason.');
    deactivateMut.mutate();
  };
  const submitReactivate = () => {
    if (!form.joiningDate) return toast.error('Rejoining Date is required.');
    if (!String(form.reason || '').trim()) return toast.error('A reactivation reason is required.');
    reactivateMut.mutate();
  };
  const submitLongLeave = () => {
    if (!String(form.leaveType || '').trim()) return toast.error('Leave Type / Reason is required.');
    if (!form.startDate) return toast.error('Start Date is required.');
    if (!form.expectedReturnDate) return toast.error('Expected Return Date is required.');
    if (form.expectedReturnDate < form.startDate) return toast.error('Expected Return cannot be before the Start Date.');
    if (!file) return toast.error('A supporting document (proof) is required.');
    longLeaveMut.mutate();
  };

  const anyAction = canDeactivate || canReactivate || canLongLeave;
  if (!anyAction && history.length === 0 && longLeave.length === 0) return null;

  const btn = 'inline-flex items-center justify-center gap-2 h-11 px-4 text-sm font-semibold rounded-xl transition-all duration-200';

  return (
    <div className="space-y-5">
      {/* Action bar */}
      {anyAction && (
        <div className="bg-white rounded-xl border border-gray-100 p-6">
          <h3 className="text-sm font-bold uppercase tracking-wider text-gray-400 mb-4">Employee Lifecycle</h3>
          <div className="flex flex-wrap gap-2.5">
            {status === 'active' && canDeactivate && (
              <button onClick={() => setModal('deactivate')} className={`${btn} bg-white text-red-700 border border-red-200 hover:bg-red-50`}>
                <ArrowRightOnRectangleIcon className="w-[18px] h-[18px]" /> Deactivate (Exit)
              </button>
            )}
            {status === 'active' && canLongLeave && !openRequest && (
              <button onClick={() => setModal('longleave')} className={`${btn} bg-white text-blue-700 border border-blue-200 hover:bg-blue-50`}>
                <CalendarDaysIcon className="w-[18px] h-[18px]" /> Long Leave
              </button>
            )}
            {(status === 'inactive' || status === 'on_leave') && canReactivate && (
              <button onClick={() => setModal('reactivate')} className={`${btn} bg-emerald-600 text-white hover:bg-emerald-700 shadow-md shadow-emerald-200`}>
                <ArrowPathIcon className="w-[18px] h-[18px]" /> Reactivate
              </button>
            )}
            {openRequest && canLongLeave && (
              <div className="flex items-center gap-2">
                <span className="text-sm text-amber-700 bg-amber-50 px-3 py-2 rounded-lg font-medium">Long Leave pending approval</span>
                <button disabled={decideMut.isPending} onClick={() => decideMut.mutate({ reqId: openRequest.id, action: 'approve' })} className={`${btn} bg-blue-600 text-white hover:bg-blue-700`}>
                  <CheckCircleIcon className="w-[18px] h-[18px]" /> Approve
                </button>
                <button disabled={decideMut.isPending} onClick={() => decideMut.mutate({ reqId: openRequest.id, action: 'reject' })} className={`${btn} bg-white text-red-700 border border-red-200 hover:bg-red-50`}>
                  <XCircleIcon className="w-[18px] h-[18px]" /> Reject
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Long Leave requests */}
      {longLeave.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-100 p-6">
          <h3 className="text-sm font-bold uppercase tracking-wider text-gray-400 mb-4">Long Leave Requests</h3>
          <div className="space-y-3">
            {longLeave.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-4 border border-gray-100 rounded-xl">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-gray-800">{r.leaveType || 'Long Leave'}</p>
                  <p className="text-xs text-gray-400 mt-0.5">{fmtDate(r.startDate)} → {fmtDate(r.expectedReturnDate)}{r.returnedDate ? ` · returned ${fmtDate(r.returnedDate)}` : ''}</p>
                  {r.remarks && <p className="text-xs text-gray-500 mt-1">{r.remarks}</p>}
                </div>
                <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold capitalize ${LL_PILL[r.status] || 'bg-gray-100 text-gray-600'}`}>{r.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Lifecycle History (append-only, read-only) */}
      {history.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
          <div className="px-6 py-5 border-b border-gray-50">
            <h3 className="text-sm font-bold uppercase tracking-wider text-gray-400">Lifecycle History</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50/60">
                  {['When', 'Action', 'Status change', 'Effective', 'Reason', 'Remarks', 'By'].map((h) => (
                    <th key={h} className="px-5 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-400 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {history.map((ev, i) => (
                  <tr key={i} className="border-b border-gray-50">
                    <td className="px-5 py-3 text-sm text-gray-600 whitespace-nowrap tabular-nums">{fmtDate(ev.at)}</td>
                    <td className="px-5 py-3 text-sm font-medium text-gray-800 whitespace-nowrap">{ACTION_LABEL[ev.action] || ev.action}</td>
                    <td className="px-5 py-3 text-sm text-gray-600 whitespace-nowrap">
                      {STATUS_WORD[ev.prevStatus] || ev.prevStatus || '—'} → {STATUS_WORD[ev.newStatus] || ev.newStatus || '—'}
                    </td>
                    <td className="px-5 py-3 text-sm text-gray-600 whitespace-nowrap tabular-nums">{ev.effectiveDate ? fmtDate(ev.effectiveDate) : '—'}</td>
                    <td className="px-5 py-3 text-sm text-gray-600">{ev.reason || '—'}</td>
                    <td className="px-5 py-3 text-sm text-gray-500">{ev.remarks || '—'}</td>
                    <td className="px-5 py-3 text-sm text-gray-600 whitespace-nowrap">{ev.by || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Modals ── */}
      {modal === 'deactivate' && (
        <Modal title="Deactivate Employee (Exit)" onClose={close}>
          <p className="text-sm text-gray-500">This sets the employee to <strong>Inactive</strong>. Their attendance, payroll, leave history and documents are preserved; they can no longer punch or apply for leave. This can be reversed via Reactivate.</p>
          <Field label="Relieving Date" required><input type="date" className={inputCls} value={form.relievingDate || ''} onChange={set('relievingDate')} /></Field>
          <Field label="Exit Reason" required>
            <select className={inputCls} value={form.exitReason || ''} onChange={set('exitReason')}>
              <option value="">Select a reason…</option>
              {EXIT_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </Field>
          <Field label="Remarks"><textarea rows={2} className={`${inputCls} h-auto py-2.5`} value={form.remarks || ''} onChange={set('remarks')} /></Field>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={close} className="h-11 px-4 text-sm font-semibold text-gray-600 hover:bg-gray-50 rounded-xl">Cancel</button>
            <button onClick={submitDeactivate} disabled={deactivateMut.isPending} className="h-11 px-5 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-xl disabled:opacity-50">{deactivateMut.isPending ? 'Deactivating…' : 'Confirm Deactivate'}</button>
          </div>
        </Modal>
      )}

      {modal === 'reactivate' && (
        <Modal title="Reactivate Employee" onClose={close}>
          <p className="text-sm text-gray-500">This sets the employee back to <strong>Active</strong>. Previous relieving / long-leave dates and all history are preserved.</p>
          <Field label="Rejoining Date" required><input type="date" className={inputCls} value={form.joiningDate || ''} onChange={set('joiningDate')} /></Field>
          <Field label="Reactivation / Rehire Reason" required><input type="text" className={inputCls} value={form.reason || ''} onChange={set('reason')} placeholder="e.g. Rehired, Returned from long leave" /></Field>
          <Field label="Remarks"><textarea rows={2} className={`${inputCls} h-auto py-2.5`} value={form.remarks || ''} onChange={set('remarks')} /></Field>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={close} className="h-11 px-4 text-sm font-semibold text-gray-600 hover:bg-gray-50 rounded-xl">Cancel</button>
            <button onClick={submitReactivate} disabled={reactivateMut.isPending} className="h-11 px-5 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl disabled:opacity-50">{reactivateMut.isPending ? 'Reactivating…' : 'Confirm Reactivate'}</button>
          </div>
        </Modal>
      )}

      {modal === 'longleave' && (
        <Modal title="Long Leave Request" onClose={close}>
          <p className="text-sm text-gray-500">Submit a Long-Leave request on behalf of this employee. A supporting document is mandatory. The request is <strong>Pending</strong> until approved; approval sets the employee to <strong>Long Leave</strong>.</p>
          <Field label="Leave Type / Reason" required><input type="text" className={inputCls} value={form.leaveType || ''} onChange={set('leaveType')} placeholder="e.g. Medical, Sabbatical, Personal" /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start Date" required><input type="date" className={inputCls} value={form.startDate || ''} onChange={set('startDate')} /></Field>
            <Field label="Expected Return" required><input type="date" className={inputCls} value={form.expectedReturnDate || ''} onChange={set('expectedReturnDate')} /></Field>
          </div>
          <Field label="Supporting Document (Proof)" required>
            <label className="flex items-center gap-2 h-11 px-3.5 bg-gray-50 border border-dashed border-gray-300 rounded-xl text-sm text-gray-600 cursor-pointer hover:border-indigo-400">
              <DocumentArrowUpIcon className="w-5 h-5 text-gray-400" />
              <span className="truncate">{file ? file.name : 'Choose a file…'}</span>
              <input type="file" className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
            </label>
          </Field>
          <Field label="Remarks"><textarea rows={2} className={`${inputCls} h-auto py-2.5`} value={form.remarks || ''} onChange={set('remarks')} /></Field>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={close} className="h-11 px-4 text-sm font-semibold text-gray-600 hover:bg-gray-50 rounded-xl">Cancel</button>
            <button onClick={submitLongLeave} disabled={longLeaveMut.isPending} className="h-11 px-5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl disabled:opacity-50">{longLeaveMut.isPending ? 'Submitting…' : 'Submit Request'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
