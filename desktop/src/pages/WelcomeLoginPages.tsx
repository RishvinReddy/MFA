import React, { useState } from 'react';
import {
  ArrowRight,
  KeyRound,
  Loader2,
  ShieldCheck,
  ShieldAlert,
  UserPlus,
  LogIn,
  RefreshCw,
} from 'lucide-react';
import { desktopApi } from '../services/desktopApi';
import type { DesktopDeviceIdentity, BackendHealthStatus } from '../types/auth';

interface WelcomePageProps {
  hasSavedSession: boolean;
  restoring: boolean;
  restoreError: string | null;
  device: DesktopDeviceIdentity | null;
  health: BackendHealthStatus | null;
  onRestoreSession: () => void;
  onGoLogin: () => void;
  onOpenSettings: () => void;
}

export const WelcomePage: React.FC<WelcomePageProps> = ({
  hasSavedSession,
  restoring,
  restoreError,
  device,
  health,
  onRestoreSession,
  onGoLogin,
  onOpenSettings,
}) => {
  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-6">
      <div className="space-y-2">
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 text-[11px] font-bold">
          <ShieldCheck className="w-3.5 h-3.5" />
          WELCOME TO BIOSHIELD DESKTOP
        </span>
        <h2 className="text-2xl font-extrabold text-slate-900">
          Workstation Multi-Factor Authentication
        </h2>
        <p className="text-sm text-slate-600 leading-relaxed">
          Sign in with your BioShield credentials, complete live face & voice verification plus TOTP, and bind this Windows session to Windows Credential Manager (DPAPI).
        </p>
      </div>

      {hasSavedSession && (
        <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-blue-950">
                Saved DPAPI Session Detected
              </h3>
              <p className="text-xs text-blue-800 mt-0.5">
                A refresh credential exists in Windows Credential Manager. Validate and rotate it with the backend to resume your session.
              </p>
            </div>
            <KeyRound className="w-5 h-5 text-blue-600 shrink-0" />
          </div>
          <button
            type="button"
            disabled={restoring}
            onClick={onRestoreSession}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
          >
            {restoring ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {restoring ? 'Rotating Token via Rust...' : 'Resume Desktop Session'}
          </button>
        </div>
      )}

      {restoreError && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
          <span>{restoreError}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
          <div className="text-slate-500 font-medium">Desktop Device Identity</div>
          <div className="font-semibold text-slate-900 truncate">{device?.deviceName || 'Loading...'}</div>
          <div className="font-mono text-[11px] text-slate-500 truncate">{device?.deviceId || '—'}</div>
        </div>
        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
          <div className="text-slate-500 font-medium">Server Endpoint</div>
          <div className="font-mono font-semibold text-slate-900 truncate">{desktopApi.getBackendUrl()}</div>
          <div className={`text-[11px] font-semibold ${health?.backendReachable ? 'text-emerald-700' : 'text-amber-700'}`}>
            {health?.backendReachable
              ? `Connected (${health.database} DB · ${health.biometricEngine} Biometric)`
              : 'Backend offline or unreachable'}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <button
          type="button"
          onClick={onOpenSettings}
          className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          Configure Server & Posture
        </button>

        <button
          type="button"
          onClick={onGoLogin}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shadow-sm"
        >
          Sign In / Create Account
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};

interface LoginPageProps {
  onLoginChallenge: (sessionId: string, userId: string, email: string) => void;
  onRequiresEnrollment: (enrollmentToken: string, userId: string, email: string) => void;
  onBackWelcome: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginChallenge,
  onRequiresEnrollment,
  onBackWelcome,
}) => {
  const [mode, setMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);

    try {
      if (mode === 'REGISTER') {
        const reg = await desktopApi.register(email.trim(), password, fullName.trim());
        onRequiresEnrollment(reg.enrollmentToken, reg.userId, email.trim());
        return;
      }

      const res = await desktopApi.login(email.trim(), password);
      if (res.requiresEnrollment && res.enrollmentToken && res.userId) {
        onRequiresEnrollment(res.enrollmentToken, res.userId, email.trim());
      } else if (res.sessionId && res.userId) {
        onLoginChallenge(res.sessionId, res.userId, email.trim());
      } else {
        setErrorMsg('Unexpected login response from BioShield server.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-extrabold text-slate-900">
            {mode === 'LOGIN' ? 'Sign In to BioShield Desktop' : 'Register Desktop User Account'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {mode === 'LOGIN'
              ? 'Step 1 of 4 — Authoritative password verification on backend.'
              : 'Creates a standard USER account and starts mandatory MFA + biometric enrollment.'}
          </p>
        </div>
        <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200">
          <button
            type="button"
            onClick={() => {
              setMode('LOGIN');
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
              mode === 'LOGIN' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            <LogIn className="w-3.5 h-3.5" />
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('REGISTER');
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
              mode === 'REGISTER' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            Register
          </button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {mode === 'REGISTER' && (
          <div>
            <label htmlFor="desktop-fullname" className="block text-xs font-semibold text-slate-700 mb-1">
              Full Name
            </label>
            <input
              id="desktop-fullname"
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Alex Mercer"
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        )}

        <div>
          <label htmlFor="desktop-email" className="block text-xs font-semibold text-slate-700 mb-1">
            Work Email
          </label>
          <input
            id="desktop-email"
            type="email"
            required
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="user@company.com"
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <div>
          <label htmlFor="desktop-password" className="block text-xs font-semibold text-slate-700 mb-1">
            Password
          </label>
          <input
            id="desktop-password"
            type="password"
            required
            autoComplete={mode === 'LOGIN' ? 'current-password' : 'new-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••••••"
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        {errorMsg && (
          <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 pt-2">
          <button
            type="button"
            onClick={onBackWelcome}
            className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Back
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm disabled:opacity-50"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            {mode === 'LOGIN' ? 'Verify Password & Continue' : 'Register & Begin Enrollment'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface RecoveryVerifyPageProps {
  sessionId: string;
  onRecovered: (enrollmentToken: string, remainingCodes: number) => void;
  onBack: () => void;
}

export const RecoveryVerifyPage: React.FC<RecoveryVerifyPageProps> = ({
  sessionId,
  onRecovered,
  onBack,
}) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await desktopApi.verifyRecoveryCode(sessionId, code.trim());
      onRecovered(res.enrollmentToken, res.remainingCodes);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Recovery code rejected.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-5">
      <div>
        <h2 className="text-xl font-extrabold text-slate-900">Single-Use Recovery Code</h2>
        <p className="text-xs text-slate-500 mt-0.5">
          Consuming a backup recovery code immediately revokes all existing sessions and issues a one-time MFA re-enrollment token.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="recovery-code-input" className="block text-xs font-semibold text-slate-700 mb-1">
            Backup Recovery Code
          </label>
          <input
            id="recovery-code-input"
            type="text"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="XXXX-XXXX"
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-mono text-sm tracking-wider uppercase focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        {errorMsg && (
          <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
            {errorMsg}
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Back to TOTP
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold disabled:opacity-50"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Consume Code & Re-Enroll MFA
          </button>
        </div>
      </form>
    </div>
  );
};
