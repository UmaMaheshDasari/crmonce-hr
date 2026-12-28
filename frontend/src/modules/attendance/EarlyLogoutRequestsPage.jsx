import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { lateLoginApi, employeeApi } from '../../api/endpoints';
import { useAuth } from '../../context/AuthContext';
import Button from '../../components/Button';
import RejectReasonModal from '../../components/RejectReasonModal';
import { XMarkIcon, ArrowDownTrayIcon } from '@heroicons/react/24/outline';
import { format } from 'date-fns';
import toast from 'react-hot-toast';

// Admin-only Early Logout Requests management. Reuses the existing late-login API
// (requestType='early_logout') — the same records employees submit from the Early
// Logout page — and the shared manager-decision approve/reject endpoints.

const REQUEST_TYPE = 'early_logout';

// Canonical status → UI group (Pending / Approved / Rejected), tolerant of legacy values.
const GROUP = {
  manager_pending: 'pending', submitted: 'pending', pending: 'pending', hr_review: 'pending',
  manager_approved: 'approved', approved: 'approved', auto_approved: 'approved', completed: 'approved', cl_deducted: 'approved',
  manager_rejected: 'rejected', rejected: 'rejected', cancelled: 'rejected',
};
const BADGE = {
  pending: 'bg-blue-50 text-blue-700 border-blue-200',
  approved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  rejected: 'bg-red-50 text-red-700 border-red-200',
};
const GROUP_LABEL = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' };

const fmtDate = (d) => { try { return d ? format(new Date(d), 'dd-MM-yyyy') : '—'; } catch { return d || '—'; } };
const fmtDateTime = (d) => { try { return d ? format(new Date(d), 'dd-MM-yyyy HH:mm') : '—'; } catch { return d || '—'; } };
const toMin = (t) => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; };
const to12h = (t) => { const m = String(t || '').match(/(\d{1,2}):(\d{2})/); if (!m) return '—'; let h = +m[1]; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return `${h}:${m[2]} ${ap}`; };
// Early-by = shift end − logout (overnight-safe forward wrap).
const earlyMin = (shiftEnd, logout) => { const e = toMin(shiftEnd), t = toMin(logout); return (e == null || t == null) ? null : (((e - t) % 1440) + 1440) % 1440; };
const dur = (n) => { if (n == null) return '—'; const h = Math.floor(n / 60), m = n % 60; return [h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ') || '0m'; };
const groupOf = (r) => GROUP[r.status] || 'pending';

export default function EarlyLogoutRequestsPage() {
  const qc = useQueryClient();
  const { isHR } = useAuth();
  const hr = isHR();

  const [statusF, setStatusF] = useState('');       // '' | pending | approved | rejected
  const [empF, setEmpF] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [detail, setDetail] = useState(null);       // row shown in the details modal
  const [rejectId, setRejectId] = useState(null);   // row id pending a reject reason

  const { data: empRes } = useQuery({ queryKey: ['employees-all'], queryFn: () => employeeApi.list({ limit: 500, status: 'active' }), enabled: hr });
  const employees = empRes?.data?.data || empRes?.data || [];

  const params = { requestType: REQUEST_TYPE, employeeId: empF || undefined, from: from || undefined, to: to || undefined };
  const { data: listRes, isLoading } = useQuery({
    queryKey: ['early-logout-requests', empF, from, to],
    queryFn: () => lateLoginApi.list(params).then(r => r.data),
  });
  const allRows = useMemo(() => listRes?.data || [], [listRes]);
  const rows = useMemo(() => (statusF ? allRows.filter(r => groupOf(r) === statusF) : allRows), [allRows, statusF]);

  const counts = useMemo(() => ({
    total: allRows.length,
    pending: allRows.filter(r => groupOf(r) === 'pending').length,
    approved: allRows.filter(r => groupOf(r) === 'approved').length,
    rejected: allRows.filter(r => groupOf(r) === 'rejected').length,
  }), [allRows]);

  const decide = useMutation({
    mutationFn: ({ id, action, reason }) => (action === 'approve' ? lateLoginApi.approve(id) : lateLoginApi.reject(id, { reason })),
    onSuccess: (_r, v) => {
      toast.success(`Request ${v.action === 'approve' ? 'approved' : 'rejected'}`);
      setRejectId(null); setDetail(null);
      qc.invalidateQueries({ queryKey: ['early-logout-requests'] });
    },
    onError: (e) => toast.error(e.response?.data?.error || 'Action failed'),
  });

  const doExport = async (fmtType) => {
    try {
      const res = await lateLoginApi.export({ ...params, format: fmtType });
      const url = URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a'); a.href = url; a.download = `early-logout-requests.${fmtType === 'csv' ? 'csv' : 'xlsx'}`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { toast.error('Export failed'); }
  };

  const canDecide = (r) => hr && groupOf(r) === 'pending';

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Early Logout Requests</h1>
        <p className="text-sm text-gray-500 mt-1">Review and approve or reject employee early-logout requests.</p>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 max-w-2xl">
        {[
          { label: 'Total', v: counts.total, a: 'text-gray-900' },
          { label: 'Pending', v: counts.pending, a: 'text-blue-600' },
          { label: 'Approved', v: counts.approved, a: 'text-emerald-600' },
          { label: 'Rejected', v: counts.rejected, a: 'text-red-600' },
        ].map(c => (
          <div key={c.label} className="bg-white rounded-xl border border-gray-100 shadow-sm p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">{c.label}</p>
            <p className={`text-2xl font-bold mt-1 ${c.a}`}>{c.v}</p>
          </div>
        ))}
      </div>

      {/* Filters + export */}
      <div className="flex flex-wrap items-center gap-2">
        <select value={statusF} onChange={e => setStatusF(e.target.value)} className="h-10 px-3 bg-white border border-gray-200 rounded-lg text-sm">
          <option value="">All Status</option>
          <option value="pending">Pending</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
        </select>
        {hr && (
          <select value={empF} onChange={e => setEmpF(e.target.value)} className="h-10 px-3 bg-white border border-gray-200 rounded-lg text-sm max-w-[16rem]">
            <option value="">All Employees</option>
            {[...employees].sort((a, b) => String(a.hr_hremployee1 || '').localeCompare(String(b.hr_hremployee1 || '')))
              .map(e => <option key={e.hr_hremployeeid} value={e.hr_hremployeeid}>{e.hr_hremployee1}</option>)}
          </select>
        )}
        <label className="flex items-center gap-1.5 text-sm text-gray-500">From
          <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} className="h-10 px-2 bg-white border border-gray-200 rounded-lg text-sm" />
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-500">To
          <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} className="h-10 px-2 bg-white border border-gray-200 rounded-lg text-sm" />
        </label>
        {(statusF || empF || from || to) && (
          <button onClick={() => { setStatusF(''); setEmpF(''); setFrom(''); setTo(''); }} className="h-10 px-3 text-sm font-medium text-gray-500 hover:text-gray-700">Clear</button>
        )}
        <div className="ml-auto flex gap-2">
          <button onClick={() => doExport('xlsx')} className="inline-flex items-center gap-1.5 h-10 px-3 bg-white border border-gray-200 rounded-lg text-sm font-semibold text-emerald-700 hover:bg-emerald-50"><ArrowDownTrayIcon className="w-4 h-4" /> Excel</button>
          <button onClick={() => doExport('csv')} className="inline-flex items-center gap-1.5 h-10 px-3 bg-white border border-gray-200 rounded-lg text-sm font-semibold text-gray-700 hover:bg-gray-50"><ArrowDownTrayIcon className="w-4 h-4" /> CSV</button>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500">
              <tr className="text-left">
                <th className="px-4 py-3 font-semibold">Employee</th>
                <th className="px-4 py-3 font-semibold">Employee ID</th>
                <th className="px-4 py-3 font-semibold">Request Date</th>
                <th className="px-4 py-3 font-semibold">Shift End</th>
                <th className="px-4 py-3 font-semibold">Requested Logout</th>
                <th className="px-4 py-3 font-semibold">Early By</th>
                <th className="px-4 py-3 font-semibold">Reason</th>
                <th className="px-4 py-3 font-semibold">Submitted On</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {isLoading ? (
                <tr><td colSpan={10} className="px-4 py-10 text-center text-gray-400">Loading…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-10 text-center text-gray-400">No early logout requests.</td></tr>
              ) : rows.map(r => {
                const g = groupOf(r);
                return (
                  <tr key={r.id} className="hover:bg-gray-50/50 cursor-pointer" onClick={() => setDetail(r)}>
                    <td className="px-4 py-3 font-medium text-gray-800">{r.employeeName || '—'}</td>
                    <td className="px-4 py-3 text-gray-500 font-mono text-xs">{r.employeeId || '—'}</td>
                    <td className="px-4 py-3 text-gray-600">{fmtDate(r.date)}</td>
                    <td className="px-4 py-3 font-mono text-gray-600">{to12h(r.expectedTime)}</td>
                    <td className="px-4 py-3 font-mono text-gray-600">{to12h(r.actualTime)}</td>
                    <td className="px-4 py-3 font-mono text-gray-600">{dur(earlyMin(r.expectedTime, r.actualTime))}</td>
                    <td className="px-4 py-3 text-gray-500 max-w-[12rem] truncate" title={r.reason}>{r.reason || '—'}</td>
                    <td className="px-4 py-3 text-gray-500">{fmtDateTime(r.createdOn)}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex text-[11px] font-semibold border px-2 py-0.5 rounded-full ${BADGE[g]}`}>{GROUP_LABEL[g]}</span>
                    </td>
                    <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center gap-1.5 justify-end">
                        {canDecide(r) ? (
                          <>
                            <button onClick={() => decide.mutate({ id: r.id, action: 'approve' })} disabled={decide.isPending}
                              className="px-2 py-1 text-xs font-semibold rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50">Approve</button>
                            <button onClick={() => setRejectId(r.id)} disabled={decide.isPending}
                              className="px-2 py-1 text-xs font-semibold rounded-lg bg-red-50 text-red-700 hover:bg-red-100 disabled:opacity-50">Reject</button>
                          </>
                        ) : (
                          <button onClick={() => setDetail(r)} className="px-2 py-1 text-xs font-semibold rounded-lg text-indigo-600 hover:bg-indigo-50">View</button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Details modal */}
      {detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4 overflow-y-auto" onClick={() => setDetail(null)}>
          <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl my-8" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
              <h2 className="text-lg font-bold text-gray-900">Early Logout Request</h2>
              <button onClick={() => setDetail(null)} className="p-2 text-gray-400 hover:bg-gray-100 rounded-lg"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            <div className="p-6 space-y-3 text-sm">
              {[
                ['Employee', detail.employeeName],
                ['Employee ID', detail.employeeId],
                ['Request Date', fmtDate(detail.date)],
                ['Shift End Time', to12h(detail.expectedTime)],
                ['Requested Logout Time', to12h(detail.actualTime)],
                ['Early Logout Duration', dur(earlyMin(detail.expectedTime, detail.actualTime))],
                ['Reason', detail.reason || '—'],
                ['Submitted On', fmtDateTime(detail.createdOn)],
                ['Decided By', detail.approvedBy || '—'],
                ['Decided On', detail.approvedDate ? fmtDate(detail.approvedDate) : '—'],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4">
                  <span className="text-gray-500">{k}</span>
                  <span className="font-medium text-gray-800 text-right">{v}</span>
                </div>
              ))}
              <div className="flex justify-between gap-4">
                <span className="text-gray-500">Status</span>
                <span className={`inline-flex text-[11px] font-semibold border px-2 py-0.5 rounded-full ${BADGE[groupOf(detail)]}`}>{GROUP_LABEL[groupOf(detail)]}</span>
              </div>
              {groupOf(detail) === 'rejected' && detail.remarks && (
                <div className="pt-1 border-t border-gray-100">
                  <p className="text-gray-500 mb-1">Rejection details</p>
                  <p className="text-gray-800 whitespace-pre-wrap">{detail.remarks}</p>
                </div>
              )}
            </div>
            {canDecide(detail) && (
              <div className="flex justify-end gap-3 px-6 py-4 border-t border-gray-100">
                <Button variant="danger" onClick={() => setRejectId(detail.id)} disabled={decide.isPending}>Reject</Button>
                <Button variant="success" onClick={() => decide.mutate({ id: detail.id, action: 'approve' })} loading={decide.isPending}>Approve</Button>
              </div>
            )}
          </div>
        </div>
      )}

      <RejectReasonModal
        open={!!rejectId}
        title="Reject Early Logout"
        subtitle="The employee will see this reason."
        loading={decide.isPending}
        onConfirm={(reason) => decide.mutate({ id: rejectId, action: 'reject', reason })}
        onClose={() => setRejectId(null)}
      />
    </div>
  );
}
