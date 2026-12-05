import { invoke } from '@tauri-apps/api/core';
import type {
  DesktopDeviceIdentity,
  LoopbackAuthSpikeParams,
  WebAuthnDesktopReport,
  WindowsPostureSignal,
} from '../types/auth';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// Non-secret fallback device identity used only when running Vite preview in browser test harness without Tauri IPC
let ephemeralPreviewDeviceId: string | null = null;

function getEphemeralPreviewDevice(): DesktopDeviceIdentity {
  if (!ephemeralPreviewDeviceId) {
    ephemeralPreviewDeviceId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `preview-${Date.now()}`;
  }
  return {
    deviceId: ephemeralPreviewDeviceId,
    deviceName: 'BioShield Desktop (Web Preview Fallback)',
    clientType: 'DESKTOP',
    persistedDpapi: false,
  };
}

export const tauriBridge = {
  async hasSavedSession(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>('has_saved_session');
  },

  async saveRefreshToken(token: string): Promise<void> {
    if (!isTauriRuntime()) {
      throw new Error('Windows Credential Manager IPC is unavailable outside Tauri runtime.');
    }
    return invoke<void>('save_refresh_token', { token });
  },

  async deleteRefreshToken(): Promise<void> {
    if (!isTauriRuntime()) return;
    return invoke<void>('delete_refresh_token');
  },

  async getDeviceIdentity(): Promise<DesktopDeviceIdentity> {
    if (!isTauriRuntime()) return getEphemeralPreviewDevice();
    return invoke<DesktopDeviceIdentity>('get_device_identity');
  },

  async getWindowsPosture(): Promise<WindowsPostureSignal> {
    if (!isTauriRuntime()) {
      return {
        osVersion: 'Browser Test Mode',
        secureBoot: 'UNAVAILABLE_IN_BROWSER',
        tpmAvailable: 'UNAVAILABLE_IN_BROWSER',
        defenderEnabled: 'UNAVAILABLE_IN_BROWSER',
        firewallEnabled: 'UNAVAILABLE_IN_BROWSER',
        applicationIntegrity: 'WEB_PREVIEW',
        vaultCapability: 'SIMULATED_BACKEND_ONLY (TPM key-unseal not implemented)',
        privilegeLevel: 'BROWSER_SANDBOX',
      };
    }
    return invoke<WindowsPostureSignal>('get_windows_posture');
  },

  async inspectWebAuthnCompatibility(backendUrl: string): Promise<WebAuthnDesktopReport> {
    if (!isTauriRuntime()) {
      return {
        webview2Origin: typeof window !== 'undefined' ? window.location.origin : 'http://localhost:1420',
        nativePasskeyStatus: 'PENDING_SYSTEM_BROWSER_BRIDGE',
        supportedFlows: ['PASSWORD_FACE_VOICE_TOTP', 'RECOVERY_CODE_RESET'],
        loopbackBindHost: '127.0.0.1',
        requiresRpAlignment: true,
        reason: 'Browser preview mode — Tauri WebView2 WebAuthn bridge inspection runs in native Rust.',
        nextImplementationPlan: [],
      };
    }
    return invoke<WebAuthnDesktopReport>('inspect_webauthn_compatibility', {
      backendUrl,
    });
  },

  async previewLoopbackPkceSpike(port = 48219): Promise<LoopbackAuthSpikeParams> {
    if (!isTauriRuntime()) {
      throw new Error('Loopback PKCE spike preview requires Tauri desktop runtime.');
    }
    return invoke<LoopbackAuthSpikeParams>('preview_loopback_pkce_spike', { port });
  },

  async verifyTotpLoginViaRust(
    backendUrl: string,
    sessionId: string,
    token: string
  ): Promise<any> {
    if (!isTauriRuntime()) {
      throw new Error('Rust TOTP credential broker requires Tauri desktop runtime.');
    }
    return invoke('desktop_verify_totp_login', { backendUrl, sessionId, token });
  },

  async refreshSessionViaRust(backendUrl: string): Promise<any> {
    if (!isTauriRuntime()) {
      throw new Error('Rust Credential Manager refresh requires Tauri desktop runtime.');
    }
    return invoke('desktop_refresh_session', { backendUrl });
  },

  async logoutViaRust(backendUrl: string, accessToken: string | null): Promise<void> {
    if (!isTauriRuntime()) return;
    return invoke<void>('desktop_logout', { backendUrl, accessToken });
  },
};
