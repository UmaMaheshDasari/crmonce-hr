import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { employeeApi } from '../../api/endpoints';
import { MagnifyingGlassIcon, PlusIcon, EyeIcon, PencilSquareIcon, UserGroupIcon, ArrowPathIcon, XMarkIcon, ArrowDownTrayIcon } from '@heroicons/react/24/outline';
import { useAuth } from '../../context/AuthContext';
import StatusBadge from '../../components/StatusBadge';
import toast from 'react-hot-toast';
import { format } from 'date-fns';
import Avatar from '../../components/Avatar';

// Parse pasted eTime rows (TSV from Excel, or CSV): Employee ID, Name, Empcode,
// [Department], [Designation], [Shift], [Status]. Order-flexible via a header row.
function parseEtime(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const split = (l) => l.split(/\t|,/).map(s => s.trim());
  let cols = null;
  const first = split(lines[0]).map(s => s.toLowerCase());
  const looksHeader = first.some(c => /employee id|empid|empcode|employee code|name|department/.test(c));
  const idx = { employeeId: 0, name: 1, empcode: 2, department: -1, designation: -1, shift: -1, status: -1 };
  let start = 0;
  if (looksHeader) {
    cols = first; start = 1;
    const find = (re) => cols.findIndex(c => re.test(c));
    idx.employeeId = find(/employee id|empid|^id$/); idx.name = find(/name/);
    idx.empcode = find(/empcode|employee code|code/); idx.department = find(/department|dept/);
    idx.designation = find(/designation/); idx.shift = find(/shift/); idx.status = find(/status/);
  }
  const at = (arr, i) => (i >= 0 && i < arr.length ? arr[i] : '');
  const out = [];
  for (let i = start; i < lines.length; i++) {
    const a = split(lines[i]);
    const row = {
      employeeId: at(a, idx.employeeId), name: at(a, idx.name), empcode: at(a, idx.empcode),
      department: at(a, idx.department), designation: at(a, idx.designation), shift: at(a, idx.shift), status: at(a, idx.status),
    };
    if (row.employeeId || row.empcode) out.push(row);
  }
  return out;
}

function SyncEtimeModal({ onClose }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const rows = parseEtime(text);
  const mutation = useMutation({
    mutationFn: () => employeeApi.syncEtime(rows),
    onSuccess: (res) => { toast.success(res.data?.message || 'eTime sync complete'); qc.invalidateQueries({ queryKey: ['employees'] }); onClose(); },
    onError: (err) => toast.error(err.response?.data?.error || 'Sync failed'),
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[calc(100dvh-2rem)] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-6 py-5 border-b border-gray-100">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Sync Employees from eTime</h2>
            <p className="text-sm text-gray-400 mt-0.5">Paste the eTime export (Employee ID, Name, Empcode …). Matched by Employee ID or Empcode — never duplicated.</p>
          </div>
          <button onClick={onClose} className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-xl"><XMarkIcon className="w-5 h-5" /></button>
        </div>
        <div className="px-6 py-5 overflow-y-auto">
          <textarea rows={10} value={text} onChange={e => setText(e.target.value)}
            placeholder={'Employee ID\tName\tEmpcode\nEMP1039\tBoina Vishwesh\t40\nEMP1040\tShaik Samrin\t41'}
            className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm font-mono text-gray-900 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 outline-none resize-y" />
          <p className="text-xs text-gray-500 mt-2">{rows.length} row{rows.length === 1 ? '' : 's'} detected (copy the columns straight from the eTime Excel).</p>
        </div>
        <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800">Cancel</button>
          <button onClick={() => mutation.mutate()} disabled={!rows.length || mutation.isPending}
            className="px-5 py-2 bg-indigo-600 text-white text-sm font-semibold rounded-xl hover:bg-indigo-700 disabled:opacity-50">
            {mutation.isPending ? 'Syncing…' : `Sync ${rows.length || ''} Employee${rows.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  );
}

const AVATAR_GRADIENTS = [
  'from-indigo-500 to-purple-500',
  'from-emerald-500 to-teal-500',
  'from-amber-500 to-orange-500',
  'from-rose-500 to-pink-500',
  'from-blue-500 to-cyan-500',
  'from-violet-500 to-fuchsia-500',
  'from-lime-500 to-green-500',
  'from-red-500 to-rose-500',
];

const STATUS_DOT = {
  active: 'bg-emerald-500',
  inactive: 'bg-gray-400',
  on_leave: 'bg-amber-500',
};

const STATUS_LABEL = {
  active: 'text-emerald-700 bg-emerald-50',
  inactive: 'text-gray-600 bg-gray-100',
  on_leave: 'text-amber-700 bg-amber-50',
};

function getAvatarGradient(name) {
  if (!name) return AVATAR_GRADIENTS[0];
  const hash = name.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
}

export default function EmployeeList() {
  const { hasPermission } = useAuth();
  const canCreateEmp = hasPermission('employees.create');   // RBAC Phase D
  const canEditEmp = hasPermission('employees.edit');        // add/edit + eTime sync
  const canExport = hasPermission('reports.export');         // bulk Employee Experience export (matches backend guard)
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('active');
  const [page, setPage] = useState(1);
  const [showSync, setShowSync] = useState(false);
  const [exporting, setExporting] = useState(false);
  const limit = 15;

  // Download every employee's Date of Joining + total experience (up to today) as .xlsx.
  // The backend computes the tenure and names the file; we honour that name when present.
  const exportExperience = async () => {
    setExporting(true);
    try {
      const res = await employeeApi.exportExperience();
      const cd = res.headers?.['content-disposition'] || '';
      const match = /filename="?([^"]+)"?/.exec(cd);
      const name = match ? match[1] : `Employee_Experience_${format(new Date(), 'yyyy-MM-dd')}.xlsx`;
      const url = URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
      toast.success('Employee experience exported');
    } catch {
      toast.error('Failed to export employee experience');
    } finally {
      setExporting(false);
    }
  };

  const { data, isLoading } = useQuery({
    queryKey: ['employees', search, dept, status, page],
    queryFn: () => employeeApi.list({ search, department: dept, status, page, limit }),
    placeholderData: (prev) => prev,
  });

  const { data: deptData } = useQuery({
    queryKey: ['departments'],
    queryFn: () => employeeApi.departments(),
  });

  const employees = data?.data?.data || [];
  const total = data?.data?.count || 0;
  const totalPages = Math.ceil(total / limit);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Employees</h1>
          <p className="text-gray-400 text-sm mt-1 font-medium">{total} total employees</p>
        </div>
        <div className="flex items-center gap-2">
          {canExport && <button onClick={exportExperience} disabled={exporting} title="Export every employee's joining date and total experience"
            className="inline-flex items-center justify-center whitespace-nowrap gap-2 h-11 px-3.5 sm:px-4 bg-white text-indigo-700 border border-indigo-200 text-sm font-semibold rounded-xl hover:bg-indigo-50 disabled:opacity-50 transition-all duration-200">
            <ArrowDownTrayIcon className="w-[18px] h-[18px]" /> {exporting ? 'Exporting…' : 'Export Experience'}
          </button>}
          {canEditEmp && <button onClick={() => setShowSync(true)} className="inline-flex items-center justify-center whitespace-nowrap gap-2 h-11 px-3.5 sm:px-4 bg-white text-indigo-700 border border-indigo-200 text-sm font-semibold rounded-xl hover:bg-indigo-50 transition-all duration-200">
            <ArrowPathIcon className="w-[18px] h-[18px]" /> Sync from eTime
          </button>}
          {canCreateEmp && <Link to="/employees/new" className="inline-flex items-center justify-center whitespace-nowrap gap-2 h-11 px-3.5 sm:px-5 bg-indigo-600 text-white text-sm font-semibold rounded-xl hover:bg-indigo-700 shadow-md shadow-indigo-200 hover:shadow-lg hover:shadow-indigo-200 transition-all duration-200">
            <PlusIcon className="w-[18px] h-[18px]" /> Add Employee
          </Link>}
        </div>
      </div>
      {showSync && <SyncEtimeModal onClose={() => setShowSync(false)} />}

      {/* Search & Filters */}
      <div className="bg-white rounded-xl border border-gray-100 p-4">
        <div className="flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 min-w-[220px]">
            <MagnifyingGlassIcon className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-300" />
            <input
              className="w-full h-11 pl-11 pr-4 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 focus:bg-white focus:shadow-lg focus:shadow-indigo-100/30 transition-all duration-200"
              placeholder="Search by name or email..."
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
            />
          </div>
          <select
            className="h-11 px-4 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 transition-all duration-200 cursor-pointer"
            value={dept}
            onChange={e => { setDept(e.target.value); setPage(1); }}
          >
            <option value="">All Departments</option>
            {deptData?.data?.data?.map(d => <option key={d.hr_hrdepartmentid} value={d.hr_hrdepartment1}>{d.hr_hrdepartment1}</option>)}
          </select>
          <select
            className="h-11 px-4 bg-gray-50 border border-gray-200 rounded-xl text-sm text-gray-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400 transition-all duration-200 cursor-pointer"
            value={status}
            onChange={e => { setStatus(e.target.value); setPage(1); }}
          >
            <option value="">All Status</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
            <option value="on_leave">Long Leave</option>
          </select>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-gray-100">
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Employee</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Employee ID</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Department</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Designation</th>
                <th className="hidden lg:table-cell px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Shift</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Joining Date</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Status</th>
                <th className="px-6 py-4 text-left text-xs font-semibold uppercase tracking-wider text-gray-400">Actions</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                Array(8).fill(0).map((_, i) => (
                  <tr key={i} className="border-b border-gray-50">
                    {Array(8).fill(0).map((_, j) => (
                      <td key={j} className="px-6 py-5"><div className="h-4 bg-gray-50 rounded-lg animate-pulse" /></td>
                    ))}
                  </tr>
                ))
              ) : employees.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-20 text-center">
                    <div className="flex flex-col items-center">
                      <div className="w-16 h-16 bg-gray-50 rounded-2xl flex items-center justify-center mb-4">
                        <UserGroupIcon className="w-8 h-8 text-gray-300" />
                      </div>
                      <p className="text-gray-900 font-semibold mb-1">No employees found</p>
                      <p className="text-gray-400 text-sm mb-5">Try adjusting your search or filter criteria</p>
                      {canCreateEmp && (
                        <Link to="/employees/new" className="inline-flex items-center justify-center whitespace-nowrap gap-2 h-11 px-5 bg-indigo-600 text-white text-sm font-semibold rounded-xl hover:bg-indigo-700 transition-colors">
                          <PlusIcon className="w-[18px] h-[18px]" /> Add Employee
                        </Link>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                employees.map(emp => (
                  <tr key={emp.hr_hremployeeid} className="border-b border-gray-50 hover:bg-gray-50/50 transition-all duration-150 group">
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-3">
                        <Avatar emp={emp} className={`w-10 h-10 rounded-full flex-shrink-0 shadow-sm bg-gradient-to-br ${getAvatarGradient(emp.hr_hremployee1)}`} initialsClassName="text-white text-xs font-bold" />
                        <div>
                          <p className="font-semibold text-gray-900 text-sm">{emp.hr_hremployee1}</p>
                          <p className="text-xs text-gray-400 mt-0.5">{emp.hr_email}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-sm font-semibold text-gray-800 tabular-nums">{emp._employeeid || emp.hr_employeeid || <span className="text-gray-300 font-normal">&mdash;</span>}</span>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-sm text-gray-600">{emp.hr_department || <span className="text-gray-300">&mdash;</span>}</span>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-sm text-gray-600">{emp.hr_designation || <span className="text-gray-300">&mdash;</span>}</span>
                    </td>
                    <td className="hidden lg:table-cell px-6 py-4">
                      <span className="text-sm text-gray-600">{emp.hr_shiftname || 'General Shift'}</span>
                      <span className="block text-xs text-gray-400 tabular-nums">{emp.hr_shiftstarttime || '09:00'}–{emp.hr_shiftendtime || '18:00'}</span>
                    </td>
                    <td className="px-6 py-4">
                      <span className="text-sm text-gray-500 tabular-nums">
                        {emp.hr_joiningdate ? format(new Date(emp.hr_joiningdate), 'dd-MM-yyyy') : <span className="text-gray-300">&mdash;</span>}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      <StatusBadge status={emp.hr_status} />
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-1">
                        <Link
                          to={`/employees/${emp.hr_hremployeeid}`}
                          className="p-2 rounded-lg text-gray-400 hover:text-indigo-600 hover:bg-indigo-50 transition-all duration-150"
                          title="View details"
                        >
                          <EyeIcon className="w-4 h-4" />
                        </Link>
                        {canEditEmp && (
                          <Link
                            to={`/employees/${emp.hr_hremployeeid}/edit`}
                            className="p-2 rounded-lg text-gray-400 hover:text-amber-600 hover:bg-amber-50 transition-all duration-150"
                            title="Edit employee"
                          >
                            <PencilSquareIcon className="w-4 h-4" />
                          </Link>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between">
            <span className="text-sm text-gray-400 font-medium">
              Showing <span className="text-gray-700 font-semibold">{((page-1)*limit)+1}</span>&ndash;<span className="text-gray-700 font-semibold">{Math.min(page*limit, total)}</span> of <span className="text-gray-700 font-semibold">{total}</span>
            </span>
            <div className="flex gap-2">
              <button
                onClick={() => setPage(p => p-1)}
                disabled={page === 1}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 hover:border-gray-300 disabled:opacity-40 disabled:cursor-not-allowed transition-all duration-150"
              >
                Previous
              </button>
              <button
                onClick={() => setPage(p => p+1)}
                disabled={page >= totalPages}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 hover:border-gray-300 disabled:opacity-40 disabled:cursor-not-allowed transition-all duration-150"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
