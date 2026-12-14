import { useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import logoImg from '../../assets/crmonce-logo.png';

const MicrosoftIcon = () => (
  <svg width="18" height="18" viewBox="0 0 21 21" fill="none">
    <rect x="1" y="1" width="9" height="9" fill="#F25022" />
    <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
    <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
    <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
  </svg>
);
const MailIcon = () => (
  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m4 7 8 6 8-6" />
  </svg>
);
const LockIcon = () => (
  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" />
  </svg>
);
const EyeIcon = ({ off }) => (
  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    {off ? (
      <><path d="M3 3l18 18" /><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.4 5.2A9.5 9.5 0 0 1 12 5c6 0 10 7 10 7a16.4 16.4 0 0 1-3.1 3.9M6.1 6.1A16.4 16.4 0 0 0 2 12s4 7 10 7a9.5 9.5 0 0 0 3.4-.6" /></>
    ) : (
      <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></>
    )}
  </svg>
);

const FEATURES = [
  'Attendance, leave & comp-off in one place',
  'Payroll, payslips & salary structure',
  'Goals, performance & company directory',
];

export default function LoginPage() {
  const { login, loginWithAzure } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ email: '', password: '' });
  const [loading, setLoading] = useState(false);
  const [azureLoading, setAzureLoading] = useState(false);
  const [showPw, setShowPw] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      await login(form.email, form.password);
      const dest = sessionStorage.getItem('postLoginRedirect');
      sessionStorage.removeItem('postLoginRedirect');
      navigate(dest || '/', { replace: true });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Invalid credentials');
    } finally {
      setLoading(false);
    }
  };

  const inputCls = 'w-full h-11 pl-11 pr-4 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#E84C88]/25 focus:border-[#E84C88] hover:border-slate-300 transition-colors';

  return (
    <div className="min-h-screen w-full flex bg-slate-50">
      {/* ── Left brand panel (lg+) — deep CRMONCE blue with soft brand glows ── */}
      <div
        className="relative hidden lg:flex lg:w-[48%] xl:w-[52%] flex-col justify-between px-12 xl:px-16 py-14 overflow-hidden text-white"
        style={{ background: 'linear-gradient(155deg, #0C2740 0%, #143A5E 52%, #0A2236 100%)' }}
      >
        {/* decorative glows + dot grid (never interactive) */}
        <div className="pointer-events-none absolute inset-0 opacity-[0.05]" style={{ backgroundImage: 'radial-gradient(circle, #fff 1px, transparent 1px)', backgroundSize: '32px 32px' }} />
        <div className="pointer-events-none absolute -top-24 -right-16 w-[26rem] h-[26rem] rounded-full" style={{ background: 'radial-gradient(circle, rgba(232,76,136,0.22) 0%, transparent 70%)' }} />
        <div className="pointer-events-none absolute -bottom-28 -left-16 w-[28rem] h-[28rem] rounded-full" style={{ background: 'radial-gradient(circle, rgba(74,163,223,0.20) 0%, transparent 70%)' }} />
        <div className="pointer-events-none absolute top-1/2 left-1/3 w-[22rem] h-[22rem] rounded-full" style={{ background: 'radial-gradient(circle, rgba(46,204,113,0.14) 0%, transparent 70%)' }} />

        <div className="relative">
          <div className="text-3xl font-bold tracking-wide">
            <span style={{ color: '#E84C88' }}>CRM</span>
            <span className="text-white/30 mx-1">|</span>
            <span className="text-white">ONCE</span>
          </div>
          <p className="text-white/40 text-[11px] tracking-[0.25em] uppercase mt-1.5">(OPC) Private Limited</p>
        </div>

        <div className="relative max-w-md">
          <h2 className="text-3xl xl:text-4xl font-bold leading-tight tracking-tight" style={{ textWrap: 'balance' }}>
            Your HR workspace,<br />all in one portal.
          </h2>
          <p className="text-white/55 text-sm mt-4 leading-relaxed">
            Sign in to manage your day — from clocking in to payslips.
          </p>
          <ul className="mt-8 space-y-3">
            {FEATURES.map((f) => (
              <li key={f} className="flex items-center gap-3 text-sm text-white/75">
                <span className="flex-shrink-0 w-5 h-5 rounded-full inline-flex items-center justify-center" style={{ background: 'rgba(232,76,136,0.18)' }}>
                  <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="#E84C88" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                </span>
                {f}
              </li>
            ))}
          </ul>
        </div>

        <p className="relative text-white/35 text-xs tracking-wide">CRMONCE (OPC) LTD · Build Your Career</p>
      </div>

      {/* ── Right form panel ── */}
      <div className="flex-1 flex items-center justify-center px-6 py-12 sm:px-10">
        <div className="w-full max-w-sm">
          {/* Logo (reads on the light background) */}
          <div className="mb-8 flex justify-center">
            <img src={logoImg} alt="CRMONCE" className="h-12 w-auto object-contain" />
          </div>

          <div className="mb-8 text-center">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#E84C88]/10 text-[#D81B60] text-[11px] font-semibold tracking-wide mb-3">
              <span className="w-1.5 h-1.5 rounded-full bg-[#E84C88]" /> CRMONCE HR PORTAL
            </span>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Welcome back</h1>
            <p className="text-slate-500 text-sm mt-1.5">Sign in to continue to your HR workspace.</p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">Email address</label>
              <div className="relative">
                <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"><MailIcon /></span>
                <input
                  type="email"
                  required
                  autoFocus
                  className={inputCls}
                  placeholder="you@crmonce.com"
                  value={form.email}
                  onChange={e => setForm(p => ({ ...p, email: e.target.value }))}
                  autoComplete="email"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-sm font-semibold text-slate-700">Password</label>
                <button
                  type="button"
                  className="text-xs text-[#E84C88] hover:text-[#D81B60] font-semibold transition-colors"
                  onClick={() => toast('Contact your administrator', { icon: 'ℹ️' })}
                >
                  Forgot password?
                </button>
              </div>
              <div className="relative">
                <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"><LockIcon /></span>
                <input
                  type={showPw ? 'text' : 'password'}
                  required
                  className={`${inputCls} pr-11`}
                  placeholder="Enter your password"
                  value={form.password}
                  onChange={e => setForm(p => ({ ...p, password: e.target.value }))}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  onClick={() => setShowPw(v => !v)}
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition-colors focus:outline-none focus-visible:text-[#E84C88]"
                >
                  <EyeIcon off={showPw} />
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full h-11 rounded-xl text-sm font-semibold text-white flex items-center justify-center gap-2 transition-all duration-200 disabled:opacity-60 hover:brightness-105 hover:-translate-y-0.5 active:translate-y-0"
              style={{ background: 'linear-gradient(135deg, #E84C88 0%, #D81B60 100%)', boxShadow: '0 10px 26px -8px rgba(216,27,96,0.5)' }}
            >
              {loading && <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
              {loading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <div className="flex items-center gap-3 my-6">
            <div className="h-px flex-1 bg-slate-200" />
            <span className="text-slate-400 text-xs font-medium">or continue with</span>
            <div className="h-px flex-1 bg-slate-200" />
          </div>

          <button
            type="button"
            onClick={async () => {
              setAzureLoading(true);
              try { await loginWithAzure(); }
              catch { toast.error('Failed to initiate Microsoft sign-in'); setAzureLoading(false); }
            }}
            disabled={azureLoading}
            className="w-full h-11 flex items-center justify-center gap-3 rounded-xl text-sm font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 hover:border-slate-300 transition-all duration-200 disabled:opacity-60"
          >
            {azureLoading ? (
              <div className="w-4 h-4 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin" />
            ) : (
              <MicrosoftIcon />
            )}
            Sign in with Microsoft
          </button>

          <p className="text-center text-xs text-slate-400 mt-8 lg:hidden">CRMONCE (OPC) LTD · Build Your Career</p>
        </div>
      </div>
    </div>
  );
}
