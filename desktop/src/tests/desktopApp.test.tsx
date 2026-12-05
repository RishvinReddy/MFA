import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { desktopApi, validateBackendUrlClient } from '../services/desktopApi';
import { tauriBridge } from '../services/tauriBridge';
import App from '../App';

describe('BioShield Desktop Frontend & Security Tests', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    desktopApi.resetForTests();
    desktopApi.setBackendUrl('http://127.0.0.1:8080');
    delete (window as any).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    delete (window as any).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('validates backend URLs strictly without permitting remote plaintext HTTP', () => {
    expect(validateBackendUrlClient('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
    expect(validateBackendUrlClient('http://localhost:8080')).toBe('http://localhost:8080');
    expect(validateBackendUrlClient('https://auth.example.com/')).toBe('https://auth.example.com');
    expect(() => validateBackendUrlClient('http://auth.example.com')).toThrow();
    expect(() => validateBackendUrlClient('javascript:alert(1)')).toThrow();
  });

  it('never writes accessToken or refreshToken to localStorage or sessionStorage on login/refresh', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/ready')) {
        return new Response(
          JSON.stringify({ status: 'ready', database: 'ready', redis: 'ready', biometricEngine: 'ready' }),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({ success: true, requiresMfa: true, sessionId: 'sess-123', userId: 'usr-123' }),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/auth/generate-challenge?type=FACE')) {
        return new Response(
          JSON.stringify({ success: true, challengeId: 'ch-1', nonce: 'n-1', sequence: ['CENTER'] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /Sign In \/ Create Account/i }));

    fireEvent.change(screen.getByLabelText(/Work Email/i), { target: { value: 'alice@example.com' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'Str0ngPass!99' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify Password & Continue/i }));

    await waitFor(() => {
      expect(screen.getByText(/Face Biometric Verification/i)).toBeInTheDocument();
      expect(screen.getByText(/PAD Limitation Disclosure/i)).toBeInTheDocument();
    });

    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('routes requiresEnrollment responses to the enrollment wizard', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/ready')) {
        return new Response(JSON.stringify({ status: 'ready', database: 'ready', biometricEngine: 'ready' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            success: true,
            requiresEnrollment: true,
            enrollmentToken: 'enr-tok-abc',
            userId: 'usr-enroll',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /Sign In \/ Create Account/i }));
    fireEvent.change(screen.getByLabelText(/Work Email/i), { target: { value: 'newuser@example.com' } });
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'Str0ngPass!99' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify Password & Continue/i }));

    await waitFor(() => {
      expect(screen.getByText(/Face Biometric Enrollment/i)).toBeInTheDocument();
    });
  });

  it('clears in-memory access token and emits SESSION_EXPIRED when 401 refresh fails', async () => {
    desktopApi.setAccessToken('expired_jwt_in_memory');
    const listener = vi.fn();
    const unsub = desktopApi.onSessionEvent(listener);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'Token expired' }), { status: 401 })
    );
    vi.spyOn(tauriBridge, 'hasSavedSession').mockResolvedValue(false);

    await expect(desktopApi.getMe()).rejects.toThrow();
    expect(desktopApi.getAccessToken()).toBeNull();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'SESSION_EXPIRED' }));
    unsub();
  });

  it('handles offline backend health gracefully without fabricating biometric readiness', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const status = await desktopApi.getSystemReady();
    expect(status.backendReachable).toBe(false);
    expect(status.biometricEngine).toBe('unavailable');
    expect(status.status).toBe('offline');
  });

  it('executes single-flight refresh once under concurrent 401 calls and updates accessToken', async () => {
    (window as any).__TAURI_INTERNALS__ = { invoke: vi.fn() };
    desktopApi.setAccessToken('stale_token');

    vi.spyOn(tauriBridge, 'getDeviceIdentity').mockResolvedValue({
      deviceId: 'dev-uuid-1234',
      deviceName: 'Test-Workstation',
      clientType: 'DESKTOP',
      persistedDpapi: true,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth === 'Bearer stale_token') {
        return new Response(JSON.stringify({ message: 'Expired' }), { status: 401 });
      }
      return new Response(
        JSON.stringify({ success: true, user: { id: 'u1', email: 'u1@example.com', role: 'USER' } }),
        { status: 200 }
      );
    });

    vi.spyOn(tauriBridge, 'hasSavedSession').mockResolvedValue(true);
    const refreshSpy = vi.spyOn(tauriBridge, 'refreshSessionViaRust').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        accessToken: 'fresh_rotated_access_token',
        sessionId: 'sess-1',
        user: { id: 'u1', email: 'u1@example.com', role: 'USER' },
      };
    });

    const [u1, u2] = await Promise.all([desktopApi.getMe(), desktopApi.getMe()]);
    expect(u1.email).toBe('u1@example.com');
    expect(u2.email).toBe('u1@example.com');
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(desktopApi.getAccessToken()).toBe('fresh_rotated_access_token');
    delete (window as any).__TAURI_INTERNALS__;
  });

  it('emits STEP_UP_REQUIRED action notice when backend rejects privileged action with 403 step-up', async () => {
    desktopApi.setAccessToken('valid_access');
    const listener = vi.fn();
    const unsub = desktopApi.onSessionEvent(listener);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          action: 'STEP_UP_REQUIRED',
          message: 'Recent authentication required',
        }),
        { status: 403 }
      )
    );

    await expect(desktopApi.revokeDevice('dev-1')).rejects.toThrow();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'STEP_UP_REQUIRED' }));
    unsub();
  });
});
