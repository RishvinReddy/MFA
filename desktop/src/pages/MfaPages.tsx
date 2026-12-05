import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Fingerprint,
  KeyRound,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Copy,
  Info,
} from 'lucide-react';
import { desktopApi } from '../services/desktopApi';
import { tauriBridge } from '../services/tauriBridge';
import { FaceChallengePanel } from '../components/FaceChallengePanel';
import { VoiceChallengePanel } from '../components/VoiceChallengePanel';
import type { AuthUser, WebAuthnDesktopReport } from '../types/auth';

interface TotpVerifyPageProps {
  sessionId: string;
  onAuthenticated: (payload: {
    accessToken: string;
    sessionId: string;
    user: AuthUser;
  }) => void;
  onUseRecovery: () => void;
  onCancel: () => void;
}

export const TotpVerifyPage: React.FC<TotpVerifyPageProps> = ({
  sessionId,
  onAuthenticated,
  onUseRecovery,
  onCancel,
}) => {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [webAuthnReport, setWebAuthnReport] = useState<WebAuthnDesktopReport | null>(null);

  useEffect(() => {
    void tauriBridge
      .inspectWebAuthnCompatibility(desktopApi.getBackendUrl())
      .then(setWebAuthnReport)
      .catch(() => {});
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await desktopApi.verifyLoginTotp(sessionId, token.trim());
      onAuthenticated({
        accessToken: res.accessToken,
        sessionId: res.sessionId,
        user: res.user,
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'TOTP verification failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-5">
      <div>
        <h2 className="text-xl font-extrabold text-slate-900">
          Step 4 of 4 — Authenticator TOTP Verification
        </h2>
        <p className="text-xs text-slate-500 mt-0.5">
          Enter the current 6-digit TOTP code. Upon verification, Rust seals the desktop refresh token into Windows Credential Manager (DPAPI).
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="totp-code-input" className="block text-xs font-semibold text-slate-700 mb-1">
            6-Digit Authenticator Code
          </label>
          <input
            id="totp-code-input"
            type="text"
            inputMode="numeric"
            maxLength={6}
            required
            value={token}
            onChange={(e) => setToken(e.target.value.replace(/\D/g, ''))}
            placeholder="000000"
            className="w-full px-4 py-3 rounded-xl border border-slate-300 font-mono text-lg tracking-[0.4em] text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        {errorMsg && (
          <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onUseRecovery}
              className="px-3.5 py-2 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 text-xs font-semibold hover:bg-amber-100"
            >
              Use Backup Recovery Code
            </button>
          </div>

          <button
            type="submit"
            disabled={busy || token.length !== 6}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
            Complete Desktop Sign-In
          </button>
        </div>
      </form>

      <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-bold text-slate-800">
            <Fingerprint className="w-4 h-4 text-slate-600" />
            Windows Hello / WebAuthn Passkeys
          </span>
          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-mono text-[10px] font-bold">
            {webAuthnReport?.nativePasskeyStatus || 'PENDING_SYSTEM_BROWSER_BRIDGE'}
          </span>
        </div>
        <p className="text-[11px] text-slate-600 leading-relaxed">
          {webAuthnReport?.reason ||
            'Passkey assertions inside WebView2 require RP ID alignment with the backend HTTPS origin or a system-browser 127.0.0.1 PKCE bridge.'}
        </p>
      </div>
    </div>
  );
};

interface EnrollmentWizardPageProps {
  enrollmentToken: string;
  userEmail: string;
  recoveryReenrollOnly?: boolean;
  onFinishedEnrollment: () => void;
  onCancel: () => void;
}

export const EnrollmentWizardPage: React.FC<EnrollmentWizardPageProps> = ({
  enrollmentToken,
  userEmail,
  recoveryReenrollOnly = false,
  onFinishedEnrollment,
  onCancel,
}) => {
  const [step, setStep] = useState<'FACE' | 'VOICE' | 'TOTP' | 'RECOVERY' | 'DONE'>(
    recoveryReenrollOnly ? 'TOTP' : 'FACE'
  );
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (step === 'TOTP' && !qrDataUrl) {
      setErrorMsg(null);
      void desktopApi
        .setupTotp(enrollmentToken)
        .then((res) => setQrDataUrl(res.qr))
        .catch((err: any) => setErrorMsg(err?.message || 'Failed initializing TOTP QR.'));
    }
  }, [step, qrDataUrl, enrollmentToken]);

  const handleVerifyTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      await desktopApi.verifyTotpSetup(totpCode.trim(), enrollmentToken);
      const rec = await desktopApi.generateRecoveryCodes(enrollmentToken);
      setRecoveryCodes(rec.codes || []);
      setStep('RECOVERY');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Invalid TOTP verification code.');
    } finally {
      setBusy(false);
    }
  };

  if (step === 'FACE') {
    return (
      <FaceChallengePanel
        mode="ENROLL"
        enrollmentToken={enrollmentToken}
        onSuccess={() => setStep('VOICE')}
        onCancel={onCancel}
      />
    );
  }

  if (step === 'VOICE') {
    return (
      <VoiceChallengePanel
        mode="ENROLL"
        enrollmentToken={enrollmentToken}
        onSuccess={() => setStep('TOTP')}
        onCancel={onCancel}
      />
    );
  }

  if (step === 'TOTP') {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-5">
        <div>
          <h2 className="text-xl font-extrabold text-slate-900">
            {recoveryReenrollOnly ? 'Re-Enroll TOTP Authenticator' : 'Enroll TOTP Authenticator'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Scan the QR code below with your authenticator app for <strong>{userEmail}</strong>, then enter the 6-digit confirmation code.
          </p>
        </div>

        {qrDataUrl && (
          <div className="flex justify-center p-4 bg-slate-50 rounded-xl border border-slate-200">
            <img src={qrDataUrl} alt="BioShield TOTP QR Code" className="w-44 h-44 rounded-lg bg-white p-2 border border-slate-200" />
          </div>
        )}

        <form onSubmit={handleVerifyTotp} className="space-y-4">
          <input
            type="text"
            inputMode="numeric"
            maxLength={6}
            required
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
            placeholder="000000"
            className="w-full px-4 py-3 rounded-xl border border-slate-300 font-mono text-lg tracking-[0.4em] text-center"
          />

          {errorMsg && (
            <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
              {errorMsg}
            </div>
          )}

          <div className="flex justify-between gap-3">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || totpCode.length !== 6}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              Confirm TOTP & Generate Backup Codes
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-7 space-y-5">
      <div className="flex items-center gap-2.5 text-emerald-700">
        <ShieldCheck className="w-6 h-6" />
        <h2 className="text-xl font-extrabold text-slate-900">
          Enrollment Complete — Save Recovery Codes
        </h2>
      </div>

      <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
        <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
        <span>
          <strong>Shown once only:</strong> Store these 10 single-use backup codes in a password manager before continuing to sign in.
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 p-4 rounded-xl bg-slate-950 text-emerald-300 font-mono text-xs">
        {recoveryCodes.map((c) => (
          <div key={c} className="px-2 py-1 rounded bg-slate-900 border border-slate-800">
            {c}
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => void navigator.clipboard?.writeText(recoveryCodes.join('\n'))}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <Copy className="w-3.5 h-3.5" />
          Copy Codes
        </button>

        <button
          type="button"
          onClick={onFinishedEnrollment}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
        >
          <CheckCircle2 className="w-4 h-4" />
          Proceed to Sign In
        </button>
      </div>
    </div>
  );
};
