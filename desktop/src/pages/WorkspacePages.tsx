import React, { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Fingerprint,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  MonitorCheck,
  RefreshCw,
  Shield,
  ShieldAlert,
  Trash2,
  AlertTriangle,
} from 'lucide-react';
import { desktopApi, validateBackendUrlClient } from '../services/desktopApi';
import { tauriBridge, isTauriRuntime } from '../services/tauriBridge';
import type {
  AuthSessionItem,
  AuthUser,
  BackendHealthStatus,
  BiometricConsent,
  DesktopDeviceIdentity,
  EnrollmentStatus,
  LoopbackAuthSpikeParams,
  PasskeyItem,
  TimelineEvent,
  TrustedDeviceItem,
  WebAuthnDesktopReport,
  WindowsPostureSignal,
} from '../types/auth';

/* ── 1. Dashboard Overview ──────────────────────────────────────────────────── */
export const DashboardPage: React.FC<{
  user: AuthUser;
  device: DesktopDeviceIdentity | null;
  health: BackendHealthStatus | null;
  continuousStatus: { sessionStatus: string; continuousState: string; lastHeartbeatAt?: string };
  onRotateToken: () => Promise<void>;
  onRefreshHealth: () => Promise<void>;
}> = ({ user, device, health, continuousStatus, onRotateToken, onRefreshHealth }) => {
  const [enrollment, setEnrollment] = useState<EnrollmentStatus | null>(null);
  const [recoveryCount, setRecoveryCount] = useState<number | null>(null);
  const [posture, setPosture] = useState<WindowsPostureSignal | null>(null);
  const [hasCred, setHasCred] = useState<boolean | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateNote, setRotateNote] = useState<string | null>(null);

  useEffect(() => {
    void desktopApi.getEnrollmentStatus().then(setEnrollment).catch(() => {});
    void desktopApi.getRecoveryStatus().then((r) => setRecoveryCount(r.remainingCodes)).catch(() => {});
    void tauriBridge.getWindowsPosture().then(setPosture).catch(() => {});
    void tauriBridge.hasSavedSession().then(setHasCred).catch(() => setHasCred(false));
  }, []);

  const handleManualRotate = async () => {
    setRotating(true);
    setRotateNote(null);
    try {
      await onRotateToken();
      setRotateNote('Refresh token rotated on backend and re-sealed in Windows Credential Manager.');
    } catch (err: any) {
      setRotateNote(err?.message || 'Token rotation failed.');
    } finally {
      setRotating(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900">Workstation Security Overview</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Live state from BioShield backend and native Windows host signals — zero synthetic metrics.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void onRefreshHealth()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh Probes
          </button>
          <button
            type="button"
            disabled={rotating}
            onClick={() => void handleManualRotate()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
          >
            {rotating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
            Rotate Session Token
          </button>
        </div>
      </div>

      {rotateNote && (
        <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-900">
          {rotateNote}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 space-y-1">
          <div className="text-[11px] font-semibold uppercase text-slate-400">Session Assurance</div>
          <div className="text-base font-extrabold text-slate-900">{continuousStatus.sessionStatus}</div>
          <div className="text-xs text-slate-500 font-mono">
            Method: {user.authMethod || 'AUTHENTICATED'} · AAL: {user.authenticationAssuranceLevel || 'HIGH'}
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 space-y-1">
          <div className="text-[11px] font-semibold uppercase text-slate-400">Windows Credential Store</div>
          <div className="text-base font-extrabold text-slate-900">
            {isTauriRuntime() ? (hasCred ? 'DPAPI Sealed' : 'Not Sealed') : 'Web Preview Mode'}
          </div>
          <div className="text-xs text-slate-500">Access token in process memory only</div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 space-y-1">
          <div className="text-[11px] font-semibold uppercase text-slate-400">Biometric Enrollment</div>
          <div className="text-base font-extrabold text-slate-900">
            {enrollment
              ? `Face: ${enrollment.faceEnrolled ? 'Yes' : 'No'} · Voice: ${enrollment.voiceEnrolled ? 'Yes' : 'No'}`
              : 'Loading...'}
          </div>
          <div className="text-xs text-slate-500">
            Recovery codes remaining: {recoveryCount ?? '—'}
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 space-y-1">
          <div className="text-[11px] font-semibold uppercase text-slate-400">Backend & Biometric Engine</div>
          <div className="text-base font-extrabold text-slate-900">
            {health?.backendReachable ? `Backend ${health.status.toUpperCase()}` : 'Offline'}
          </div>
          <div className="text-xs text-slate-500">
            DB: {health?.database || '—'} · Redis: {health?.redis || '—'}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white p-5 rounded-2xl border border-slate-200 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Laptop className="w-4 h-4 text-blue-600" />
              Current Desktop Identity & Host Posture
            </h2>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-600">
              {device?.clientType || 'DESKTOP'}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-y-2 gap-x-4 text-xs">
            <dt className="text-slate-500">Device Name</dt>
            <dd className="font-semibold text-slate-900 truncate">{device?.deviceName || '—'}</dd>
            <dt className="text-slate-500">Device UUID (DPAPI)</dt>
            <dd className="font-mono text-slate-800 truncate">{device?.deviceId || '—'}</dd>
            <dt className="text-slate-500">Windows OS</dt>
            <dd className="font-mono text-slate-800">{posture?.osVersion || 'Checking...'}</dd>
            <dt className="text-slate-500">Secure Boot</dt>
            <dd className="font-mono text-slate-800">{posture?.secureBoot || 'Checking...'}</dd>
            <dt className="text-slate-500">TPM Presence</dt>
            <dd className="font-mono text-slate-800">{posture?.tpmAvailable || 'Checking...'}</dd>
            <dt className="text-slate-500">App Signature</dt>
            <dd className="font-mono text-slate-800 truncate">{posture?.applicationIntegrity || 'Checking...'}</dd>
          </dl>
        </div>

        <div className="bg-amber-50/70 p-5 rounded-2xl border border-amber-200 space-y-3">
          <div className="flex items-center gap-2 text-amber-950 font-bold text-sm">
            <AlertTriangle className="w-4 h-4 text-amber-700" />
            Hardware Vault & Anti-Spoofing Boundaries
          </div>
          <ul className="space-y-2 text-xs text-amber-900 leading-relaxed">
            <li>
              <strong>Simulated Vault Boundary:</strong> Backend <code className="font-mono">/api/vault/decrypt</code> currently returns a simulated stub (<code className="font-mono">isSimulated: true</code>). TPM-sealed key unwrapping is not yet implemented and is intentionally marked unavailable here.
            </li>
            <li>
              <strong>Biometric PAD Notice:</strong> Face motion/sharpness checks and voice phrase matching are operational heuristics, not ISO 30107-3 hardware PAD.
            </li>
            <li>
              <strong>Windows Hello / Passkeys:</strong> Tracked under <code className="font-mono">PENDING_SYSTEM_BROWSER_BRIDGE</code> until HTTPS RP callback integration completes.
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
};

/* ── 2. Trusted Devices & Passkeys ──────────────────────────────────────────── */
export const DevicesPage: React.FC<{
  currentDeviceId?: string;
  onSessionTerminated: (reason: string) => void;
}> = ({ currentDeviceId, onSessionTerminated }) => {
  const [devices, setDevices] = useState<TrustedDeviceItem[]>([]);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [webAuthn, setWebAuthn] = useState<WebAuthnDesktopReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [res, report] = await Promise.all([
        desktopApi.listDevices(false),
        tauriBridge.inspectWebAuthnCompatibility(desktopApi.getBackendUrl()),
      ]);
      setDevices(res.devices || []);
      setPasskeys(res.passkeys || []);
      setWebAuthn(report);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed loading trusted devices.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleRevokeDevice = async (deviceId: string) => {
    setErrorMsg(null);
    try {
      await desktopApi.revokeDevice(deviceId);
      // Verify whether current session remained valid (if this workstation's device was revoked, session is terminated)
      try {
        await desktopApi.getMe();
        await load();
      } catch {
        await tauriBridge.deleteRefreshToken().catch(() => {});
        desktopApi.setAccessToken(null);
        onSessionTerminated('This trusted desktop device was revoked and its sessions were terminated.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Device revocation requires recent authentication (<= 15m).');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900">Trusted Devices & Passkeys</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Revoking a device atomically terminates all associated active sessions and refresh tokens.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      {errorMsg && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div className="p-8 bg-white rounded-2xl border border-slate-200 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading devices...
        </div>
      ) : (
        <div className="space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 text-xs font-bold uppercase tracking-wider text-slate-500">
              Enrolled Client Devices ({devices.length})
            </div>
            {devices.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">No active trusted devices recorded.</div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {devices.map((d) => (
                  <li key={d.id} className="p-4 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-bold text-slate-900">{d.deviceName}</span>
                        <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700 font-mono text-[10px] font-bold">
                          {d.clientType}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono">
                        IP: {d.lastIp || 'unknown'} · Last seen {new Date(d.lastSeenAt).toLocaleString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRevokeDevice(d.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 text-xs font-semibold"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Revoke Device
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                <Fingerprint className="w-4 h-4 text-blue-600" />
                WebAuthn / Windows Hello Status
              </div>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold">
                {webAuthn?.nativePasskeyStatus || 'PENDING_SYSTEM_BROWSER_BRIDGE'}
              </span>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">{webAuthn?.reason}</p>
            <div className="text-xs text-slate-500">
              Registered WebAuthn passkeys on account: <strong>{passkeys.length}</strong> (Local Device ID: <code className="font-mono">{currentDeviceId || '—'}</code>)
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ── 3. Active Sessions ─────────────────────────────────────────────────────── */
export const SessionsPage: React.FC<{
  onSessionTerminated: (reason: string) => void;
}> = ({ onSessionTerminated }) => {
  const [sessions, setSessions] = useState<AuthSessionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await desktopApi.listSessions();
      setSessions(res.sessions || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed fetching sessions.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleRevoke = async (sessionId: string, isCurrent?: boolean) => {
    try {
      await desktopApi.revokeSession(sessionId);
      if (isCurrent) {
        await tauriBridge.deleteRefreshToken().catch(() => {});
        desktopApi.setAccessToken(null);
        onSessionTerminated('Current desktop session was revoked.');
      } else {
        await load();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed revoking session.');
    }
  };

  const handleRevokeOthers = async () => {
    try {
      await desktopApi.revokeOtherSessions();
      await load();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed revoking other sessions.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900">Active & Recent Sessions</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Inspect multi-client sessions and revoke individual or remote workstations.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRevokeOthers()}
            className="px-3.5 py-2 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 text-xs font-semibold hover:bg-amber-100"
          >
            Revoke Other Sessions
          </button>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {errorMsg && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div className="p-8 bg-white rounded-2xl border border-slate-200 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading sessions...
        </div>
      ) : (
        <div className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100">
          {sessions.map((s) => (
            <div key={s.id} className="p-4 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <MonitorCheck className="w-4 h-4 text-slate-600" />
                  <span className="text-sm font-bold text-slate-900">{s.deviceName || s.device}</span>
                  <span className="px-2 py-0.5 rounded bg-slate-100 font-mono text-[10px] font-bold text-slate-700">
                    {s.clientType}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                      s.status === 'ACTIVE' && s.isActive
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {s.status}
                  </span>
                  {s.isCurrent && (
                    <span className="px-2 py-0.5 rounded bg-blue-600 text-white text-[10px] font-bold">
                      CURRENT WINDOW
                    </span>
                  )}
                </div>
                <div className="text-[11px] font-mono text-slate-500">
                  IP: {s.ipAddress} · Method: {s.authMethod || '—'} · Created {new Date(s.createdAt).toLocaleString()}
                </div>
              </div>

              {s.isActive && s.status !== 'TERMINATED' && (
                <button
                  type="button"
                  onClick={() => void handleRevoke(s.id, s.isCurrent)}
                  className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 text-xs font-semibold"
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/* ── 4. Security Activity Timeline ──────────────────────────────────────────── */
export const SecurityActivityPage: React.FC = () => {
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const list = await desktopApi.getAuditTimeline();
      setEvents(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900">Security Activity & Audit Events</h1>
          <p className="text-xs text-slate-500 mt-0.5">Redacted user timeline from BioShield backend.</p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100">
        {loading ? (
          <div className="p-8 flex items-center justify-center gap-2 text-xs text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading audit timeline...
          </div>
        ) : events.length === 0 ? (
          <div className="p-6 text-xs text-slate-500">No audit events recorded yet.</div>
        ) : (
          events.map((ev) => (
            <div key={ev.id} className="p-4 flex items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <Activity className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                <div>
                  <div className="text-xs font-bold text-slate-900">{ev.type}</div>
                  <div className="text-xs text-slate-600">{ev.description}</div>
                </div>
              </div>
              <div className="text-right shrink-0">
                <span
                  className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                    ev.status === 'FAILED' || ev.status === 'CRITICAL'
                      ? 'bg-rose-50 text-rose-700'
                      : 'bg-emerald-50 text-emerald-700'
                  }`}
                >
                  {ev.status}
                </span>
                <div className="text-[11px] font-mono text-slate-400 mt-1">{ev.timestamp}</div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

/* ── 5. Biometric Consent & Continuous Monitoring ───────────────────────────── */
export const ConsentSettingsPage: React.FC<{
  onConsentSynced: (consent: BiometricConsent) => void;
}> = ({ onConsentSynced }) => {
  const [consent, setConsent] = useState<BiometricConsent | null>(null);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    void desktopApi.getBiometricConsent().then((c) => {
      setConsent(c);
      onConsentSynced(c);
    });
  }, []);

  const updateField = async (patch: Partial<BiometricConsent> & { withdrawAll?: boolean }) => {
    setSaving(true);
    setNote(null);
    try {
      const updated = await desktopApi.updateBiometricConsent(patch);
      setConsent(updated);
      onConsentSynced(updated);
      setNote(
        patch.withdrawAll
          ? 'All biometric & continuous consents withdrawn.'
          : 'Biometric consent preferences updated on backend.'
      );
    } catch (err: any) {
      setNote(err?.message || 'Failed updating consent settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-extrabold text-slate-900">Biometric & Telemetry Consent</h1>
        <p className="text-xs text-slate-500 mt-0.5">
          Controls whether continuous monitoring may capture optional presence frames or aggregate key-flight/mouse telemetry. Password fields are never observed.
        </p>
      </div>

      {note && (
        <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-900">{note}</div>
      )}

      {consent && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
          {[
            {
              key: 'faceConsent' as const,
              title: 'Face Verification Template Consent',
              desc: 'Permits encrypted 512-d face template storage for challenge sign-in.',
            },
            {
              key: 'voiceConsent' as const,
              title: 'Voice Speaker Template Consent',
              desc: 'Permits encrypted ECAPA voiceprint storage for spoken challenge sign-in.',
            },
            {
              key: 'behavioralConsent' as const,
              title: 'Continuous Behavioral Timing Consent',
              desc: 'Permits aggregate inter-key timing & pointer movement telemetry during active desktop sessions (password inputs excluded).',
            },
            {
              key: 'continuousCameraConsent' as const,
              title: 'Continuous Camera Heartbeat Consent',
              desc: 'Permits optional camera presence frame verification when explicitly enabled.',
            },
          ].map((item) => (
            <label
              key={item.key}
              className="flex items-start justify-between gap-4 p-3.5 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer"
            >
              <div>
                <div className="text-sm font-bold text-slate-900">{item.title}</div>
                <div className="text-xs text-slate-600 mt-0.5">{item.desc}</div>
              </div>
              <input
                type="checkbox"
                disabled={saving}
                checked={Boolean(consent[item.key])}
                onChange={(e) => void updateField({ [item.key]: e.target.checked })}
                className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600"
              />
            </label>
          ))}

          <div className="pt-2 flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => void updateField({ withdrawAll: true })}
              className="px-4 py-2 rounded-xl border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 text-xs font-bold"
            >
              Withdraw All Biometric Consents
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

/* ── 6. Application & Windows Security Settings ─────────────────────────────── */
export const AppSettingsPage: React.FC<{
  onBack?: () => void;
}> = ({ onBack }) => {
  const [urlInput, setUrlInput] = useState(desktopApi.getBackendUrl());
  const [urlMessage, setUrlMessage] = useState<string | null>(null);
  const [posture, setPosture] = useState<WindowsPostureSignal | null>(null);
  const [webAuthn, setWebAuthn] = useState<WebAuthnDesktopReport | null>(null);
  const [pkceSpike, setPkceSpike] = useState<LoopbackAuthSpikeParams | null>(null);
  const [savedSession, setSavedSession] = useState<boolean>(false);

  const refreshLocalInfo = async () => {
    void tauriBridge
      .inspectWebAuthnCompatibility(desktopApi.getBackendUrl())
      .then((w) => setWebAuthn(w))
      .catch(() => setWebAuthn(null));
    void tauriBridge
      .hasSavedSession()
      .then((has) => setSavedSession(has))
      .catch(() => setSavedSession(false));
    void tauriBridge
      .getWindowsPosture()
      .then((p) => setPosture(p))
      .catch(() => setPosture(null));
  };

  useEffect(() => {
    void refreshLocalInfo();
  }, []);

  const handleSaveBackendUrl = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const saved = desktopApi.setBackendUrl(urlInput);
      setUrlInput(saved);
      setUrlMessage(`Backend endpoint set to ${saved}`);
      void refreshLocalInfo();
    } catch (err: any) {
      setUrlMessage(err?.message || 'Invalid backend URL');
    }
  };

  const handleRunPkceSpike = async () => {
    try {
      const spike = await tauriBridge.previewLoopbackPkceSpike(48219);
      setPkceSpike(spike);
    } catch (err: any) {
      setUrlMessage(err?.message || 'PKCE spike unavailable outside Tauri desktop.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900">Desktop & Windows Security Settings</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Backend endpoint configuration, DPAPI storage diagnostics, and WebAuthn loopback compatibility.
          </p>
        </div>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700"
          >
            Back
          </button>
        )}
      </div>

      <form onSubmit={handleSaveBackendUrl} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
        <label htmlFor="backend-url-input" className="block text-xs font-bold uppercase tracking-wider text-slate-600">
          Authoritative BioShield Backend URL
        </label>
        <div className="flex flex-wrap gap-3">
          <input
            id="backend-url-input"
            type="text"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="flex-1 min-w-[240px] px-3.5 py-2 rounded-xl border border-slate-300 font-mono text-xs"
          />
          <button
            type="submit"
            className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800"
          >
            Validate & Apply
          </button>
        </div>
        {urlMessage && <div className="text-xs text-blue-800">{urlMessage}</div>}
      </form>

      <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-3">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Lock className="w-4 h-4 text-blue-600" />
          Windows Credential Manager & DPAPI State
        </h2>
        <p className="text-xs text-slate-600">
          Saved encrypted session present in Windows Credential Manager:{' '}
          <strong className="font-mono">{savedSession ? 'YES (dpapi:v1)' : 'NO'}</strong>
        </p>
        {posture && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-2">
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-slate-500">Defender:</span>{' '}
              <strong className="font-mono">{posture.defenderEnabled}</strong>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-slate-500">Firewall:</span>{' '}
              <strong className="font-mono">{posture.firewallEnabled}</strong>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-slate-500">Vault Capability:</span>{' '}
              <strong className="font-mono">{posture.vaultCapability}</strong>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-slate-500">Privilege Level:</span>{' '}
              <strong className="font-mono">{posture.privilegeLevel}</strong>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Shield className="w-4 h-4 text-blue-600" />
            WebAuthn / Loopback PKCE Compatibility Spike
          </h2>
          <button
            type="button"
            onClick={() => void handleRunPkceSpike()}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Test Loopback PKCE Generator
          </button>
        </div>
        <p className="text-xs text-slate-600">{webAuthn?.reason}</p>
        {pkceSpike && (
          <pre className="p-3 rounded-xl bg-slate-950 text-emerald-300 text-[11px] font-mono overflow-x-auto">
            {JSON.stringify(pkceSpike, null, 2)}
          </pre>
        )}
      </div>
    </div>
  );
};
