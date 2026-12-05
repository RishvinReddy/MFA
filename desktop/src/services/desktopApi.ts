import { tauriBridge, isTauriRuntime } from './tauriBridge';
import type {
  AuthSessionItem,
  AuthUser,
  BackendHealthStatus,
  BiometricConsent,
  DesktopDeviceIdentity,
  EnrollmentStatus,
  PasskeyItem,
  TimelineEvent,
  TrustedDeviceItem,
} from '../types/auth';

const DEFAULT_BACKEND_URL =
  (import.meta as any).env?.VITE_API_BASE_URL || 'http://127.0.0.1:8080';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const BIOMETRIC_UPLOAD_TIMEOUT_MS = 35_000;

export class ApiClientError extends Error {
  status: number;
  action?: string;
  code?: string;
  lockout?: boolean;

  constructor(
    status: number,
    message: string,
    opts?: { action?: string; code?: string; lockout?: boolean }
  ) {
    super(message);
    this.status = status;
    this.action = opts?.action;
    this.code = opts?.code;
    this.lockout = opts?.lockout;
  }
}

export function validateBackendUrlClient(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Backend URL is required.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Backend URL must be a valid URL.');
  }
  const isLoopback =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'https:') return trimmed;
  if (parsed.protocol === 'http:' && isLoopback) return trimmed;
  throw new Error(
    'Insecure HTTP is only permitted for localhost/127.0.0.1; remote backends must use HTTPS.'
  );
}

type SessionListener = (event: {
  type: 'SESSION_EXPIRED' | 'STEP_UP_REQUIRED' | 'SESSION_LOCKED' | 'SESSION_RESTRICTED';
  reason: string;
}) => void;

class DesktopApiClient {
  // Access tokens remain strictly in process memory — never persisted to WebView storage.
  private accessToken: string | null = null;
  private backendUrl: string = DEFAULT_BACKEND_URL;
  private cachedDevice: DesktopDeviceIdentity | null = null;
  private inflightRefresh: Promise<boolean> | null = null;
  private sessionListeners = new Set<SessionListener>();

  getBackendUrl(): string {
    return this.backendUrl;
  }

  setBackendUrl(url: string): string {
    const validated = validateBackendUrlClient(url);
    this.backendUrl = validated;
    return validated;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  setAccessToken(token: string | null): void {
    this.accessToken = token;
  }

  resetForTests(): void {
    this.accessToken = null;
    this.cachedDevice = null;
    this.inflightRefresh = null;
    this.sessionListeners.clear();
  }

  onSessionEvent(listener: SessionListener): () => void {
    this.sessionListeners.add(listener);
    return () => {
      this.sessionListeners.delete(listener);
    };
  }

  emitSessionEvent(event: {
    type: 'SESSION_EXPIRED' | 'STEP_UP_REQUIRED' | 'SESSION_LOCKED' | 'SESSION_RESTRICTED';
    reason: string;
  }): void {
    for (const cb of this.sessionListeners) {
      cb(event);
    }
  }

  async ensureDeviceIdentity(): Promise<DesktopDeviceIdentity> {
    if (!this.cachedDevice) {
      this.cachedDevice = await tauriBridge.getDeviceIdentity();
    }
    return this.cachedDevice;
  }

  private async desktopHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const device = await this.ensureDeviceIdentity();
    const headers: Record<string, string> = {
      'x-client-type': 'DESKTOP',
      'x-device-id': device.deviceId,
      'x-device-name': device.deviceName,
      ...extra,
    };
    if (this.accessToken && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${this.accessToken}`;
    }
    return headers;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new ApiClientError(408, 'Request timed out contacting BioShield backend.');
      }
      throw new ApiClientError(503, 'BioShield backend unreachable. Check local/network server.');
    } finally {
      clearTimeout(timer);
    }
  }

  private parseErrorPayload(status: number, data: any): ApiClientError {
    const msg =
      data?.error?.message ||
      data?.message ||
      data?.error ||
      `Request failed with status ${status}`;
    return new ApiClientError(status, String(msg), {
      action: data?.action,
      code: data?.code || data?.reason,
      lockout: Boolean(data?.lockout),
    });
  }

  private parseRustCommandError(err: unknown): ApiClientError {
    const raw = err instanceof Error ? err.message : String(err);
    try {
      const parsed = JSON.parse(raw);
      return new ApiClientError(parsed.status || 500, parsed.message || raw, {
        action: parsed.action,
        code: parsed.code,
      });
    } catch {
      return new ApiClientError(500, raw);
    }
  }

  async request<T = any>(
    path: string,
    options: {
      method?: string;
      body?: any;
      isFormData?: boolean;
      headers?: Record<string, string>;
      timeoutMs?: number;
      skipAuthRefresh?: boolean;
    } = {}
  ): Promise<T> {
    const method = options.method || 'GET';
    const timeoutMs = options.timeoutMs ?? (options.isFormData ? BIOMETRIC_UPLOAD_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS);

    const buildInit = async (): Promise<RequestInit> => {
      const baseHeaders = await this.desktopHeaders(options.headers);
      if (!options.isFormData && options.body !== undefined && !baseHeaders['Content-Type']) {
        baseHeaders['Content-Type'] = 'application/json';
      }
      return {
        method,
        headers: baseHeaders,
        body:
          options.body === undefined
            ? undefined
            : options.isFormData
              ? options.body
              : JSON.stringify(options.body),
      };
    };

    const url = `${this.backendUrl}${path}`;
    let resp = await this.fetchWithTimeout(url, await buildInit(), timeoutMs);

    if (
      resp.status === 401 &&
      !options.skipAuthRefresh &&
      this.accessToken &&
      path !== '/api/auth/refresh'
    ) {
      const refreshed = await this.tryRefreshOnce();
      if (refreshed) {
        resp = await this.fetchWithTimeout(url, await buildInit(), timeoutMs);
      } else {
        this.accessToken = null;
        this.emitSessionEvent({
          type: 'SESSION_EXPIRED',
          reason: 'Your desktop session expired or was revoked. Please sign in again.',
        });
      }
    }

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const apiErr = this.parseErrorPayload(resp.status, data);
      if (apiErr.action === 'STEP_UP_REQUIRED') {
        this.emitSessionEvent({ type: 'STEP_UP_REQUIRED', reason: apiErr.message });
      } else if (apiErr.action === 'LOCK') {
        this.emitSessionEvent({ type: 'SESSION_LOCKED', reason: apiErr.message });
      } else if (apiErr.action === 'RESTRICT') {
        this.emitSessionEvent({ type: 'SESSION_RESTRICTED', reason: apiErr.message });
      }
      throw apiErr;
    }

    return data as T;
  }

  tryRefreshOnce(): Promise<boolean> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    const pending = (async () => {
      try {
        if (!isTauriRuntime()) {
          return false;
        }
        const saved = await tauriBridge.hasSavedSession();
        if (!saved) return false;

        const data = await tauriBridge.refreshSessionViaRust(this.backendUrl);
        if (data?.accessToken) {
          this.accessToken = data.accessToken;
          return true;
        }
        return false;
      } catch {
        this.accessToken = null;
        return false;
      }
    })().finally(() => {
      if (this.inflightRefresh === pending) {
        this.inflightRefresh = null;
      }
    });

    this.inflightRefresh = pending;
    return pending;
  }

  // ── Health & Diagnostics ───────────────────────────────────────────────────
  async getSystemReady(): Promise<BackendHealthStatus> {
    try {
      const resp = await this.fetchWithTimeout(`${this.backendUrl}/ready`, { method: 'GET' }, 4000);
      const data = await resp.json().catch(() => ({}));
      return {
        backendReachable: true,
        database: data.database || (resp.ok ? 'ready' : 'unavailable'),
        redis: data.redis || 'unknown',
        biometricEngine: data.biometricEngine || 'unavailable',
        status: data.status || 'degraded',
      };
    } catch {
      return {
        backendReachable: false,
        database: 'unreachable',
        redis: 'unreachable',
        biometricEngine: 'unavailable',
        status: 'offline',
      };
    }
  }

  // ── Authentication & Registration ──────────────────────────────────────────
  async register(email: string, password: string, fullName: string) {
    return this.request<{
      success: boolean;
      userId: string;
      enrollmentToken: string;
      message?: string;
    }>('/api/auth/register', {
      method: 'POST',
      skipAuthRefresh: true,
      body: { email, password, fullName },
    });
  }

  async login(email: string, password: string) {
    const device = await this.ensureDeviceIdentity();
    return this.request<{
      success: boolean;
      requiresEnrollment?: boolean;
      enrollmentToken?: string;
      requiresMfa?: boolean;
      sessionId?: string;
      userId?: string;
      message?: string;
    }>('/api/auth/login', {
      method: 'POST',
      skipAuthRefresh: true,
      body: { email, password, deviceFingerprint: device.deviceName },
    });
  }

  async verifyLoginTotp(sessionId: string, token: string): Promise<{
    accessToken: string;
    sessionId: string;
    expiresAt: string;
    user: AuthUser;
    tokenTransport: string;
  }> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriBridge.verifyTotpLoginViaRust(
          this.backendUrl,
          sessionId,
          token
        );
        this.accessToken = res.accessToken;
        return res;
      } catch (err) {
        throw this.parseRustCommandError(err);
      }
    }

    const res = await this.request<any>('/api/mfa/totp/verify-login', {
      method: 'POST',
      skipAuthRefresh: true,
      headers: { 'x-session-id': sessionId },
      body: { token },
    });
    this.accessToken = res.accessToken;
    return res;
  }

  async refreshActiveSession(): Promise<{
    accessToken: string;
    sessionId: string;
    expiresAt: string;
    user: AuthUser;
    tokenTransport: string;
  }> {
    if (!isTauriRuntime()) {
      throw new ApiClientError(400, 'Secure Windows refresh requires Tauri desktop runtime.');
    }
    try {
      const res = await tauriBridge.refreshSessionViaRust(this.backendUrl);
      this.accessToken = res.accessToken;
      return res;
    } catch (err) {
      this.accessToken = null;
      throw this.parseRustCommandError(err);
    }
  }

  async logout(): Promise<void> {
    const token = this.accessToken;
    this.accessToken = null;
    try {
      if (isTauriRuntime()) {
        await tauriBridge.logoutViaRust(this.backendUrl, token);
      } else if (token) {
        await this.request('/api/auth/logout', {
          method: 'POST',
          skipAuthRefresh: true,
          headers: { Authorization: `Bearer ${token}` },
          body: {},
        }).catch(() => {});
      }
    } finally {
      await tauriBridge.deleteRefreshToken().catch(() => {});
    }
  }

  async getMe(): Promise<AuthUser> {
    const res = await this.request<{ success: boolean; user: AuthUser }>('/api/auth/me');
    return res.user;
  }

  async getEnrollmentStatus(enrollmentToken?: string): Promise<EnrollmentStatus> {
    const headers: Record<string, string> = enrollmentToken
      ? { 'x-enrollment-token': enrollmentToken }
      : {};
    return this.request<EnrollmentStatus>('/api/auth/enrollment-status', { headers });
  }

  async getSessionStatus(sessionId: string) {
    return this.request<{ success: boolean; status: string; isActive: boolean }>(
      '/api/auth/session-status',
      { headers: { 'x-session-id': sessionId }, skipAuthRefresh: true }
    );
  }

  // ── Recovery & TOTP Enrollment ─────────────────────────────────────────────
  async setupTotp(enrollmentToken?: string) {
    return this.request<{ success: boolean; qr: string }>('/api/mfa/totp/setup', {
      method: 'POST',
      headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
    });
  }

  async verifyTotpSetup(token: string, enrollmentToken?: string) {
    return this.request<{ success: boolean; message: string; isFullyEnrolled?: boolean }>(
      '/api/mfa/totp/verify',
      {
        method: 'POST',
        headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
        body: { token },
      }
    );
  }

  async generateRecoveryCodes(enrollmentToken?: string) {
    return this.request<{ success: boolean; codes: string[]; displayOnceWarning?: string }>(
      '/api/mfa/recovery/generate',
      {
        method: 'POST',
        headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
      }
    );
  }

  async getRecoveryStatus() {
    return this.request<{ success: boolean; remainingCodes: number; totalActive?: number }>(
      '/api/mfa/recovery/status'
    );
  }

  async verifyRecoveryCode(sessionId: string, code: string) {
    return this.request<{
      success: boolean;
      recoveryMode: boolean;
      requiresMfaReenrollment: boolean;
      enrollmentToken: string;
      remainingCodes: number;
      message: string;
    }>('/api/mfa/recovery/verify', {
      method: 'POST',
      skipAuthRefresh: true,
      headers: { 'x-session-id': sessionId },
      body: { code },
    });
  }

  // ── Biometrics & Consent ───────────────────────────────────────────────────
  async getBiometricConsent(enrollmentToken?: string): Promise<BiometricConsent> {
    const res = await this.request<{ success: boolean; consent: BiometricConsent }>(
      '/api/biometric/consent',
      {
        headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
      }
    );
    return res.consent;
  }

  async updateBiometricConsent(
    patch: Partial<BiometricConsent> & { withdrawAll?: boolean },
    enrollmentToken?: string
  ): Promise<BiometricConsent> {
    const res = await this.request<{ success: boolean; consent: BiometricConsent }>(
      '/api/biometric/consent',
      {
        method: 'PUT',
        headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
        body: patch,
      }
    );
    return res.consent;
  }

  async generateChallenge(
    type: 'FACE' | 'VOICE',
    context: { sessionId?: string; enrollmentToken?: string }
  ) {
    const headers: Record<string, string> = {};
    if (context.sessionId) headers['x-session-id'] = context.sessionId;
    if (context.enrollmentToken) headers['x-enrollment-token'] = context.enrollmentToken;

    return this.request<{
      success: boolean;
      challengeId: string;
      nonce: string;
      sequence?: string[];
      phrase?: string;
      expiresAt: string;
    }>(`/api/auth/generate-challenge?type=${type}`, {
      method: 'POST',
      headers,
      skipAuthRefresh: Boolean(context.sessionId && !this.accessToken),
    });
  }

  async analyzeFaceFrame(
    frameBlob: Blob,
    context: { sessionId?: string; enrollmentToken?: string }
  ) {
    const fd = new FormData();
    fd.append('file', frameBlob, 'preview.jpg');
    const headers: Record<string, string> = {};
    if (context.sessionId) headers['x-session-id'] = context.sessionId;
    if (context.enrollmentToken) headers['x-enrollment-token'] = context.enrollmentToken;

    return this.request<any>('/api/biometric/analyze-frame', {
      method: 'POST',
      body: fd,
      isFormData: true,
      headers,
      timeoutMs: 10_000,
      skipAuthRefresh: Boolean(context.sessionId && !this.accessToken),
    });
  }

  async registerFace(faceBlob: Blob, consentAccepted: boolean, enrollmentToken?: string) {
    const fd = new FormData();
    fd.append('consentAccepted', String(consentAccepted));
    fd.append('face', faceBlob, 'enroll-face.jpg');
    return this.request<any>('/api/biometric/register', {
      method: 'POST',
      body: fd,
      isFormData: true,
      headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
    });
  }

  async validateVoiceSample(
    wavBlob: Blob,
    challengeId: string,
    nonce: string,
    consentAccepted: boolean,
    enrollmentToken?: string
  ) {
    const fd = new FormData();
    fd.append('consentAccepted', String(consentAccepted));
    fd.append('challengeId', challengeId);
    fd.append('nonce', nonce);
    fd.append('voice', wavBlob, 'sample.wav');
    return this.request<{ success: boolean; sample: string }>(
      '/api/biometric/validate-voice-sample',
      {
        method: 'POST',
        body: fd,
        isFormData: true,
        headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
      }
    );
  }

  async finalizeVoiceEnrollment(
    samples: string[],
    consentAccepted: boolean,
    enrollmentToken?: string
  ) {
    return this.request<any>('/api/biometric/finalize-voice-enrollment', {
      method: 'POST',
      headers: enrollmentToken ? { 'x-enrollment-token': enrollmentToken } : undefined,
      body: { consentAccepted, samples },
    });
  }

  async verifyFaceChallenge(
    sessionId: string,
    challengeId: string,
    nonce: string,
    frames: Blob[]
  ) {
    const fd = new FormData();
    fd.append('challengeId', challengeId);
    fd.append('nonce', nonce);
    frames.forEach((f, idx) => fd.append('face', f, `frame-${idx}.jpg`));

    return this.request<{
      success: boolean;
      status: string;
      next: string | null;
      evidences: any[];
      action: string;
      lockout?: boolean;
    }>('/api/biometric/verify', {
      method: 'POST',
      body: fd,
      isFormData: true,
      headers: { 'x-session-id': sessionId },
      skipAuthRefresh: true,
    });
  }

  async verifyVoiceChallenge(
    sessionId: string,
    challengeId: string,
    nonce: string,
    wavBlob: Blob
  ) {
    const fd = new FormData();
    fd.append('challengeId', challengeId);
    fd.append('nonce', nonce);
    fd.append('voice', wavBlob, 'voice-verify.wav');

    return this.request<{
      success: boolean;
      status: string;
      next: string | null;
      evidences: any[];
      action: string;
      lockout?: boolean;
    }>('/api/biometric/verify', {
      method: 'POST',
      body: fd,
      isFormData: true,
      headers: { 'x-session-id': sessionId },
      skipAuthRefresh: true,
    });
  }

  // ── Continuous Auth, Sessions, Devices & Activity ──────────────────────────
  async sendContinuousHeartbeat(payload: {
    presence: { faceDetected: boolean };
    behavioral?: any;
    faceBlob?: Blob | null;
  }) {
    const fd = new FormData();
    fd.append('presence', JSON.stringify(payload.presence));
    if (payload.behavioral) {
      fd.append('behavioral', JSON.stringify(payload.behavioral));
    }
    if (payload.faceBlob) {
      fd.append('face', payload.faceBlob, 'continuous-frame.jpg');
    }
    return this.request<{
      success: boolean;
      sessionStatus: string;
      continuousState: string;
      action: string;
      reason?: string;
    }>('/api/auth/continuous-verify', {
      method: 'POST',
      body: fd,
      isFormData: true,
      timeoutMs: 10_000,
    });
  }

  async listSessions() {
    return this.request<{
      success: boolean;
      currentSessionId: string;
      sessions: AuthSessionItem[];
    }>('/api/auth/sessions');
  }

  async revokeSession(sessionId: string) {
    return this.request<{ success: boolean; revokedSessionId: string; message: string }>(
      `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
  }

  async revokeOtherSessions() {
    return this.request<{ success: boolean; revokedSessions: number; message: string }>(
      '/api/auth/sessions/revoke-others',
      { method: 'POST' }
    );
  }

  async logoutAll() {
    const res = await this.request<{ success: boolean; revokedSessions: number }>(
      '/api/auth/logout-all',
      { method: 'POST' }
    );
    this.accessToken = null;
    await tauriBridge.deleteRefreshToken().catch(() => {});
    return res;
  }

  async listDevices(includeRevoked = false) {
    return this.request<{
      success: boolean;
      devices: TrustedDeviceItem[];
      passkeys: PasskeyItem[];
    }>(`/api/auth/devices?includeRevoked=${includeRevoked}`);
  }

  async revokeDevice(deviceId: string) {
    return this.request<{ success: boolean; message: string }>(
      `/api/auth/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' }
    );
  }

  async getAuditTimeline(): Promise<TimelineEvent[]> {
    const res = await this.request<{ success: boolean; timeline: TimelineEvent[] }>(
      '/api/auth/audit'
    );
    return res.timeline || [];
  }

  async probeSimulatedVault(documentId: string) {
    return this.request<{
      success: boolean;
      data: { documentId: string; decryptedContent: string; status: string; isSimulated: boolean };
    }>('/api/vault/decrypt', {
      method: 'POST',
      body: { documentId },
    });
  }
}

export const desktopApi = new DesktopApiClient();

