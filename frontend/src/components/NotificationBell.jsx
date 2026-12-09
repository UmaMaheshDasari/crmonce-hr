import { useState, useEffect, useRef, useCallback } from 'react';
import { BellIcon, BellSlashIcon } from '@heroicons/react/24/outline';
import { io } from 'socket.io-client';
import { useAuth } from '../context/AuthContext';
import { formatDistanceToNow } from 'date-fns';
import { getLabel } from '../utils/notification-labels';
import { notificationsApi } from '../api/endpoints';

const ICONS = {
  'leave:updated': (
    <div className="w-8 h-8 rounded-xl bg-blue-50 flex items-center justify-center flex-shrink-0">
      <svg className="w-4 h-4 text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
      </svg>
    </div>
  ),
  'payroll:processed': (
    <div className="w-8 h-8 rounded-xl bg-emerald-50 flex items-center justify-center flex-shrink-0">
      <svg className="w-4 h-4 text-emerald-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v12m-3-2.818l.879.659c1.171.879 3.07.879 4.242 0 1.172-.879 1.172-2.303 0-3.182C13.536 12.219 12.768 12 12 12c-.725 0-1.45-.22-2.003-.659-1.106-.879-1.106-2.303 0-3.182s2.9-.879 4.006 0l.415.33M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    </div>
  ),
  'recruitment:new_applicant': (
    <div className="w-8 h-8 rounded-xl bg-violet-50 flex items-center justify-center flex-shrink-0">
      <svg className="w-4 h-4 text-violet-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M19 7.5v3m0 0v3m0-3h3m-3 0h-3m-2.25-4.125a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zM4 19.235v-.11a6.375 6.375 0 0112.75 0v.109A12.318 12.318 0 0110.374 21c-2.331 0-4.512-.645-6.374-1.766z" />
      </svg>
    </div>
  ),
  'attendance:anomaly': (
    <div className="w-8 h-8 rounded-xl bg-amber-50 flex items-center justify-center flex-shrink-0">
      <svg className="w-4 h-4 text-amber-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
      </svg>
    </div>
  ),
  'goal:assigned': (
    <div className="w-8 h-8 rounded-xl bg-indigo-50 flex items-center justify-center flex-shrink-0">
      <svg className="w-4 h-4 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 3v1.5M3 21v-6m0 0l2.77-.693a9 9 0 016.208.682l.108.054a9 9 0 006.086.71l3.114-.732a48.524 48.524 0 01-.005-10.499l-3.11.732a9 9 0 01-6.085-.711l-.108-.054a9 9 0 00-6.208-.682L3 4.5M3 15V4.5" />
      </svg>
    </div>
  ),
};

const DEFAULT_ICON = (
  <div className="w-8 h-8 rounded-xl bg-gray-100 flex items-center justify-center flex-shrink-0">
    <BellIcon className="w-4 h-4 text-gray-400" />
  </div>
);

const PAGE = 20;
// A notification shows one text line = its stored title (server) or a live-rendered
// label (optimistic socket item). Live items that aren't yet persisted carry a temp
// id and `optimistic:true` so a page reload can dedupe them against their server twin.
const labelOf = (n) => n.title || getLabel(n.event, n.payload);

export default function NotificationBell() {
  const { user } = useAuth();
  const [notifs, setNotifs] = useState([]);
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [nextBefore, setNextBefore] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const ref = useRef(null);
  const seq = useRef(0);

  // Server is the source of truth. Fetch the first page + authoritative unread count.
  // Any optimistic live items still unmatched by a server row are kept on top so a
  // just-arrived notification never flickers out; a server twin (same event+title)
  // replaces it (dedupe across REST + Socket).
  const loadFirstPage = useCallback(async () => {
    if (!user) return;
    setLoading(true); setError(false);
    try {
      const [listRes, countRes] = await Promise.all([
        notificationsApi.list({ limit: PAGE }),
        notificationsApi.unreadCount(),
      ]);
      const server = Array.isArray(listRes.data?.items) ? listRes.data.items : [];
      setNotifs((prev) => {
        const keptOptimistic = prev.filter(
          (o) => o.optimistic && !server.some((s) => s.event === o.event && s.title === labelOf(o))
        );
        return [...keptOptimistic, ...server];
      });
      setNextBefore(listRes.data?.nextBefore || null);
      setUnread(Number(countRes.data?.count) || 0);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [user]);

  // On mount / user change: reset per-user state, then hydrate from the server.
  useEffect(() => {
    setNotifs([]); setUnread(0); setNextBefore(null); setError(false);
    if (user) loadFirstPage();
  }, [user, loadFirstPage]);

  // Re-sync whenever the dropdown is opened, so what the user sees is server-fresh
  // (real ids for mark-read, accurate unread) on every device.
  useEffect(() => { if (open && user) loadFirstPage(); }, [open, user, loadFirstPage]);

  // Live Socket.IO layer — unchanged event names/payloads. A live event optimistically
  // prepends (instant feedback) and bumps the unread badge; the next server sync
  // reconciles it (dedupe by event+title). localStorage is NOT used as a source of truth.
  useEffect(() => {
    if (!user) return;
    // Socket origin: in production VITE_API_URL is '/api', so stripping '/api' yields
    // '' (falsy) — fall back to the CURRENT origin (nginx proxies /socket.io to the
    // backend), NEVER localhost. Only dev (no VITE_API_URL) uses localhost:5000.
    const apiUrl = import.meta.env.VITE_API_URL;
    const socketUrl = apiUrl
      ? (apiUrl.replace(/\/api\/?$/, '') || window.location.origin)
      : 'http://localhost:5000';
    const socket = io(socketUrl);

    // Re-register after any (re)connect so targeted notifyUser() events keep arriving
    // when the socket drops and reconnects (otherwise the server loses our mapping).
    const onConnect = () => socket.emit('register', user.id);
    socket.on('connect', onConnect);
    socket.emit('register', user.id);   // eager register for an already-open connection

    // Catch EVERY server event (namespace:action), not a hardcoded subset — so new
    // notification types appear without a code change. Skip the live attendance-punch
    // feed (not a personal notification) and any non-namespaced/reserved event.
    const IGNORE = new Set(['attendance:punch']);
    const onAny = (event, payload) => {
      if (typeof event !== 'string' || !event.includes(':') || IGNORE.has(event)) return;
      const notif = {
        id: `tmp-${Date.now()}-${seq.current++}`, optimistic: true,
        event, time: new Date().toISOString(), read: false, title: getLabel(event, payload),
      };
      setNotifs((prev) => [notif, ...prev].slice(0, 100));
      setUnread((n) => n + 1);
    };
    socket.onAny(onAny);

    // Remove OUR listeners before disconnecting (M1). socket.io-client multiplexes a
    // single Socket per URL, so a StrictMode remount / effect re-run would otherwise
    // stack extra onAny handlers on the reused socket and double every notification.
    return () => {
      socket.offAny(onAny);
      socket.off('connect', onConnect);
      socket.disconnect();
    };
  }, [user]);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await notificationsApi.list({ limit: PAGE, before: nextBefore });
      const more = Array.isArray(res.data?.items) ? res.data.items : [];
      setNotifs((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        return [...prev, ...more.filter((m) => !seen.has(m.id))];
      });
      setNextBefore(res.data?.nextBefore || null);
    } catch { /* keep what we have */ }
    finally { setLoadingMore(false); }
  };

  // Mark one read (optimistic + API). Optimistic/live items have no server id yet —
  // mark them locally only; they'll settle on the next server sync.
  const markOne = (n) => {
    if (n.read) return;
    setNotifs((prev) => prev.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
    setUnread((u) => Math.max(0, u - 1));
    if (!n.optimistic) notificationsApi.markRead(n.id).catch(() => {});
  };

  const markAllRead = () => {
    if (unread === 0 && notifs.every((n) => n.read)) return;
    setNotifs((prev) => prev.map((x) => ({ ...x, read: true })));
    setUnread(0);
    notificationsApi.markAllRead().catch(() => {});
  };

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)}
        className="relative p-2.5 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-xl transition-all duration-200 group">
        <BellIcon className="w-5 h-5 group-hover:scale-105 transition-transform" />
        {unread > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[20px] h-5 px-1 bg-red-500 rounded-full text-white text-xs flex items-center justify-center font-bold ring-2 ring-white animate-pulse">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-12 w-96 bg-white rounded-2xl shadow-2xl border border-gray-200/60 z-50 overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-gray-900">Notifications</h3>
              {notifs.length > 0 && (
                <span className="flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-gray-100 text-xs font-semibold text-gray-500">
                  {notifs.length}
                </span>
              )}
            </div>
            {notifs.some((n) => !n.read) && (
              <button onClick={markAllRead} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 transition-colors">
                Mark all read
              </button>
            )}
          </div>

          {/* Notification List */}
          <div className="max-h-96 overflow-y-auto">
            {loading && notifs.length === 0 ? (
              <div className="px-5 py-12 text-center">
                <div className="w-8 h-8 border-2 border-gray-200 border-t-indigo-500 rounded-full animate-spin mx-auto mb-3" />
                <p className="text-sm font-medium text-gray-400">Loading…</p>
              </div>
            ) : error && notifs.length === 0 ? (
              <div className="px-5 py-12 text-center">
                <p className="text-sm font-medium text-gray-400">Couldn't load notifications</p>
                <button onClick={loadFirstPage} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 mt-2">Retry</button>
              </div>
            ) : notifs.length === 0 ? (
              <div className="px-5 py-12 text-center">
                <div className="w-12 h-12 bg-gray-100 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <BellSlashIcon className="w-6 h-6 text-gray-300" />
                </div>
                <p className="text-sm font-medium text-gray-400">No notifications</p>
                <p className="text-xs text-gray-300 mt-1">You're all caught up</p>
              </div>
            ) : (
              <>
                {notifs.map((n) => (
                  <button key={n.id} type="button" onClick={() => markOne(n)}
                    className={`w-full text-left flex items-start gap-3 px-5 py-3.5 border-b border-gray-50 last:border-0 hover:bg-gray-50/50 transition-colors ${
                      n.read ? 'bg-white' : 'bg-indigo-50/30'
                    }`}>
                    {ICONS[n.event] || DEFAULT_ICON}
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm leading-snug ${n.read ? 'text-gray-600' : 'text-gray-900 font-medium'}`}>
                        {labelOf(n)}
                      </p>
                      <p className="text-xs text-gray-400 mt-1">{formatDistanceToNow(new Date(n.time), { addSuffix: true })}</p>
                    </div>
                    {!n.read && <div className="w-2 h-2 bg-indigo-500 rounded-full flex-shrink-0 mt-2" />}
                  </button>
                ))}
                {nextBefore && (
                  <button onClick={loadMore} disabled={loadingMore}
                    className="w-full py-3 text-xs font-medium text-indigo-600 hover:text-indigo-800 hover:bg-gray-50/50 transition-colors disabled:opacity-50">
                    {loadingMore ? 'Loading…' : 'Load older'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
