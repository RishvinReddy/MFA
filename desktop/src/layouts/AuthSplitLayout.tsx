import React from 'react';
import { Check, Shield, Lock, Laptop } from 'lucide-react';
import type { BackendHealthStatus, DesktopDeviceIdentity } from '../types/auth';

interface AuthSplitLayoutProps {
  children: React.ReactNode;
  stepLabel?: string;
  device?: DesktopDeviceIdentity | null;
  health?: BackendHealthStatus | null;
}

export const AuthSplitLayout: React.FC<AuthSplitLayoutProps> = ({
  children,
  stepLabel = 'WINDOWS DESKTOP CLIENT',
  device,
  health,
}) => {
  return (
    <div className="min-h-screen w-full grid grid-cols-1 lg:grid-cols-[340px_1fr] bg-slate-50">
      <aside className="bg-gradient-to-br from-slate-950 via-blue-950 to-indigo-950 text-white p-7 flex flex-col justify-between border-r border-slate-800">
        <div className="space-y-6">
          <div className="inline-flex items-center gap-2 bg-blue-500/15 border border-blue-400/25 px-3 py-1.5 rounded-full">
            <Shield className="w-4 h-4 text-blue-400" />
            <span className="text-[11px] font-bold uppercase tracking-wider text-blue-200">
              {stepLabel}
            </span>
          </div>

          <div className="space-y-2">
            <h1 className="text-2xl font-extrabold tracking-tight leading-snug">
              BioShield.ID Desktop
            </h1>
            <p className="text-xs text-slate-300 leading-relaxed">
              Native Windows client backed by DPAPI + Windows Credential Manager token sealing and authoritative server verification.
            </p>
          </div>

          <ul className="space-y-3 text-xs">
            {[
              { title: 'Windows Credential Sealing', desc: 'Refresh tokens sealed via DPAPI in Credential Manager' },
              { title: 'Zero Client-Trusted Auth', desc: 'Access tokens live in memory only; server validates every step' },
              { title: 'Multi-Factor & Biometrics', desc: 'Face sequence, 5-sample voice challenge & TOTP' },
              { title: 'Continuous Session Policy', desc: 'Consent-gated heartbeat with step-up & revocation checks' },
            ].map((item) => (
              <li key={item.title} className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-blue-500/20 border border-blue-400/30 flex items-center justify-center mt-0.5 shrink-0">
                  <Check className="w-3 h-3 text-blue-300" />
                </span>
                <div>
                  <div className="font-semibold text-slate-100">{item.title}</div>
                  <div className="text-[11px] text-slate-400">{item.desc}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="pt-6 mt-6 border-t border-white/10 space-y-2 text-[11px] text-slate-300">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <Laptop className="w-3.5 h-3.5" />
              Device
            </span>
            <span className="font-mono truncate max-w-[175px]" title={device?.deviceId}>
              {device?.deviceName || 'Resolving...'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <Lock className="w-3.5 h-3.5" />
              Backend
            </span>
            <span
              className={`font-semibold ${
                health?.backendReachable ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              {health ? (health.backendReachable ? `${health.status.toUpperCase()} · Biometric: ${health.biometricEngine}` : 'UNREACHABLE') : 'Checking...'}
            </span>
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex items-center justify-center p-6 lg:p-10 bg-slate-100 overflow-y-auto">
        <div className="w-full max-w-2xl">{children}</div>
      </main>
    </div>
  );
};
