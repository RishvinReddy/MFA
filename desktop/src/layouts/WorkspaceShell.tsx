import React from 'react';
import {
  Activity,
  Laptop,
  LayoutDashboard,
  LogOut,
  MonitorCheck,
  Settings,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import type { AuthScreen, AuthUser, BackendHealthStatus } from '../types/auth';

interface WorkspaceShellProps {
  currentScreen: AuthScreen;
  onNavigate: (screen: AuthScreen) => void;
  onLogout: () => void;
  user: AuthUser;
  health: BackendHealthStatus | null;
  continuousStatus: {
    sessionStatus: string;
    continuousState: string;
    lastHeartbeatAt?: string;
  };
  stepUpNotice: string | null;
  onTriggerStepUp?: () => void;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{ screen: AuthScreen; label: string; icon: React.ComponentType<any> }> = [
  { screen: 'DASHBOARD', label: 'Overview', icon: LayoutDashboard },
  { screen: 'DEVICES', label: 'Trusted Devices', icon: Laptop },
  { screen: 'SESSIONS', label: 'Active Sessions', icon: MonitorCheck },
  { screen: 'ACTIVITY', label: 'Security Activity', icon: Activity },
  { screen: 'CONSENT', label: 'Biometric Consent', icon: SlidersHorizontal },
  { screen: 'SETTINGS', label: 'Desktop & Security', icon: Settings },
];

export const WorkspaceShell: React.FC<WorkspaceShellProps> = ({
  currentScreen,
  onNavigate,
  onLogout,
  user,
  health,
  continuousStatus,
  stepUpNotice,
  onTriggerStepUp,
  children,
}) => {
  return (
    <div className="min-h-screen w-full grid grid-cols-1 md:grid-cols-[248px_1fr] bg-slate-100 text-slate-900">
      <aside className="bg-slate-950 text-slate-100 flex flex-col justify-between p-4 border-r border-slate-800">
        <div className="space-y-6">
          <div className="flex items-center gap-2.5 px-2 pt-1">
            <div className="w-8 h-8 rounded-lg bg-blue-600 flex items-center justify-center shrink-0">
              <Shield className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-bold tracking-tight truncate">BioShield Desktop</div>
              <div className="text-[10px] font-mono text-blue-300 uppercase">v1.2.0 · DESKTOP</div>
            </div>
          </div>

          <nav aria-label="Primary desktop navigation" className="space-y-1">
            {NAV_ITEMS.map(({ screen, label, icon: Icon }) => {
              const active = currentScreen === screen;
              return (
                <button
                  key={screen}
                  type="button"
                  onClick={() => onNavigate(screen)}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition text-left ${
                    active
                      ? 'bg-blue-600 text-white shadow-sm'
                      : 'text-slate-300 hover:bg-slate-900 hover:text-white'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="pt-4 border-t border-slate-800 space-y-3">
          <div className="px-2 space-y-1">
            <div className="text-xs font-semibold text-white truncate">{user.fullName || user.email}</div>
            <div className="text-[11px] text-slate-400 truncate">{user.email}</div>
            <div className="inline-flex items-center gap-1.5 text-[10px] font-mono px-2 py-0.5 rounded bg-slate-900 text-emerald-300 border border-slate-800">
              <span>{user.role}</span>
              <span>·</span>
              <span>{continuousStatus.continuousState || 'NORMAL'}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onLogout}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-slate-900 hover:bg-rose-950/60 hover:text-rose-200 border border-slate-800 text-xs font-semibold text-slate-200 transition"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out & Clear Credential
          </button>
        </div>
      </aside>

      <div className="min-w-0 flex flex-col max-h-screen overflow-hidden">
        <header className="bg-white border-b border-slate-200 px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold ${
                health?.backendReachable
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-rose-50 text-rose-700 border border-rose-200'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  health?.backendReachable ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
              />
              Backend: {health?.backendReachable ? health.status.toUpperCase() : 'OFFLINE'}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold ${
                health?.biometricEngine === 'ready'
                  ? 'bg-blue-50 text-blue-700 border border-blue-200'
                  : 'bg-amber-50 text-amber-800 border border-amber-200'
              }`}
            >
              Biometric AI: {health?.biometricEngine === 'ready' ? 'READY' : 'UNAVAILABLE'}
            </span>
          </div>

          <div className="text-xs text-slate-500 font-mono">
            Session: <strong className="text-slate-800">{continuousStatus.sessionStatus}</strong>
            {continuousStatus.lastHeartbeatAt
              ? ` · Heartbeat ${new Date(continuousStatus.lastHeartbeatAt).toLocaleTimeString()}`
              : ''}
          </div>
        </header>

        {stepUpNotice && (
          <div
            role="alert"
            className="mx-6 mt-4 p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="flex items-center gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" />
              <div>
                <strong>Step-Up Authentication Required:</strong> {stepUpNotice}
              </div>
            </div>
            {onTriggerStepUp && (
              <button
                type="button"
                onClick={onTriggerStepUp}
                className="px-3 py-1.5 rounded-lg bg-amber-700 text-white font-semibold hover:bg-amber-800 transition"
              >
                Re-Authenticate Session
              </button>
            )}
          </div>
        )}

        <main className="flex-1 overflow-y-auto p-6">
          <div className="max-w-5xl mx-auto space-y-6">{children}</div>
        </main>
      </div>
    </div>
  );
};
