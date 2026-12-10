import { useRef, useState } from 'react';
import { documentApi } from '../api/endpoints';
import { useDocumentViewer } from './DocumentViewer';
import { DocumentArrowUpIcon, EyeIcon, XMarkIcon, PaperClipIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import toast from 'react-hot-toast';

// Generic OPTIONAL supporting-document uploader for leave types where a proof is
// helpful but not required (Casual Leave, LOP). Deliberately separate from the Sick
// Leave Medical Certificate uploader (MedicalCertificate.jsx) so that component's
// mandatory behaviour/UI stays completely unchanged. Reuses the same document pipeline
// and the leave form's shared `certDoc` state → the apply call already sends its id.

const ACCEPT = '.pdf,.jpg,.jpeg,.png';
const ACCEPT_EXT = ['pdf', 'jpg', 'jpeg', 'png'];
const MAX_BYTES = 10 * 1024 * 1024;   // 10MB

function validateFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!ACCEPT_EXT.includes(ext)) return 'Only PDF, JPG, JPEG or PNG files are allowed.';
  if (file.size > MAX_BYTES) return 'File must be 10MB or smaller.';
  return '';
}

export default function SupportingDocUploader({ from, to, doc, onChange, leaveType = 'Leave' }) {
  const { view, viewer } = useDocumentViewer();
  const fileRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');

  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (fileRef.current) fileRef.current.value = '';
    if (!file) return;
    const v = validateFile(file);
    if (v) { setErr(v); return; }
    setErr('');
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('documentType', 'Supporting Document');
      fd.append('name', `Supporting Document — ${leaveType}${from ? ` (${from}${to ? ` to ${to}` : ''})` : ''}`);
      fd.append('remarks', `${leaveType} supporting document`);
      const res = await documentApi.upload(fd);
      onChange(res.data);
      toast.success('Supporting document uploaded');
    } catch (e) {
      setErr(e.response?.data?.error || 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="rounded-xl border-2 border-dashed border-gray-200 bg-gray-50/60 p-4">
      <div className="flex items-center gap-2 mb-1">
        <PaperClipIcon className="w-4 h-4 text-gray-400" />
        <p className="text-sm font-semibold text-gray-700">
          Supporting Document <span className="text-gray-400 font-normal">(optional)</span>
        </p>
      </div>
      <p className="text-xs text-gray-500 mb-3">
        Attach a supporting document if you have one. Accepted: PDF, JPG, JPEG, PNG — up to 10MB.
      </p>

      {doc ? (
        <div className="flex items-center gap-2 rounded-lg bg-white border border-gray-200 px-3 py-2">
          <PaperClipIcon className="w-4 h-4 text-gray-400 flex-shrink-0" />
          <span className="text-sm text-gray-700 truncate flex-1">{doc.originalName || doc.name || 'Document'}</span>
          <button type="button" onClick={() => view(doc)} className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800">
            <EyeIcon className="w-3.5 h-3.5" /> Preview
          </button>
          <button type="button" onClick={() => onChange(null)} className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 hover:text-red-800">
            <XMarkIcon className="w-3.5 h-3.5" /> Remove
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white border border-gray-300 text-gray-700 text-sm font-semibold hover:bg-gray-50 active:scale-95 transition-all disabled:opacity-60">
          <DocumentArrowUpIcon className="w-4 h-4" />
          {uploading ? 'Uploading…' : 'Attach Document'}
        </button>
      )}

      <input ref={fileRef} type="file" accept={ACCEPT} className="hidden" onChange={handleFile} />
      {err && (
        <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-red-700">
          <ExclamationTriangleIcon className="w-3.5 h-3.5 flex-shrink-0" /> {err}
        </div>
      )}
      {viewer}
    </div>
  );
}
