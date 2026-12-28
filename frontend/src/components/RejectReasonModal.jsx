import { useState, useEffect } from 'react';
import { XMarkIcon } from '@heroicons/react/24/outline';
import Button from './Button';

// Shared modal that collects a MANDATORY rejection reason before rejecting a request.
// `onConfirm(reason)` is called with the trimmed reason; the host owns the mutation.
export default function RejectReasonModal({ open, title = 'Reject Request', subtitle, loading = false, onConfirm, onClose }) {
  const [reason, setReason] = useState('');
  // The modal stays mounted (open is toggled), so clear any prior text each time it opens —
  // otherwise a reason typed for one request would carry over to the next rejection.
  useEffect(() => { if (open) setReason(''); }, [open]);
  if (!open) return null;
  const trimmed = reason.trim();
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
      <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <h2 className="text-lg font-bold text-gray-900">{title}</h2>
          <button onClick={onClose} className="p-2 text-gray-400 hover:bg-gray-100 rounded-lg"><XMarkIcon className="w-5 h-5" /></button>
        </div>
        <div className="p-6 space-y-3">
          {subtitle && <p className="text-sm text-gray-500">{subtitle}</p>}
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">Rejection reason <span className="text-red-500">*</span></label>
            <textarea
              autoFocus
              rows={3}
              className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400"
              placeholder="Explain why this request is being rejected…"
              value={reason}
              onChange={e => setReason(e.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end gap-3 px-6 py-4 border-t border-gray-100">
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-600">Cancel</button>
          <Button variant="danger" onClick={() => onConfirm(trimmed)} loading={loading} disabled={!trimmed}>Reject</Button>
        </div>
      </div>
    </div>
  );
}
