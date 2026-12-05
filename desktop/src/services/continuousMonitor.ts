import { desktopApi } from './desktopApi';

export interface ContinuousCallbacks {
  onStatusUpdate: (status: {
    sessionStatus: string;
    continuousState: string;
    action: string;
    reason?: string;
    lastHeartbeatAt: string;
  }) => void;
  onStepUpRequired: (reason: string) => void;
  onLockedOrRevoked: (reason: string) => void;
}

class DesktopContinuousMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private sending = false;
  private behavioralConsent = false;
  private cameraConsent = false;
  private sessionStartMs = Date.now();
  private lastKeyTs: number | null = null;
  private keyDeltas: number[] = [];
  private pointerCount = 0;
  private lastPointerX: number | null = null;
  private lastPointerY: number | null = null;
  private pointerDistSum = 0;
  private callbacks: ContinuousCallbacks | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.onKeyDown, { passive: true });
      window.addEventListener('mousemove', this.onMouseMove, { passive: true });
    }
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (!this.behavioralConsent || !this.running) return;
    // Privacy guard: ignore password/secret inputs and never capture key characters.
    const el = e.target as HTMLElement | null;
    if (el && el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'password') {
      return;
    }
    const now = Date.now();
    if (this.lastKeyTs !== null) {
      const delta = now - this.lastKeyTs;
      if (delta > 0 && delta < 5000) {
        if (this.keyDeltas.length >= 100) this.keyDeltas.shift();
        this.keyDeltas.push(delta);
      }
    }
    this.lastKeyTs = now;
  };

  private onMouseMove = (e: MouseEvent) => {
    if (!this.behavioralConsent || !this.running) return;
    if (this.lastPointerX !== null && this.lastPointerY !== null) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.pointerDistSum += Math.hypot(dx, dy);
    }
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.pointerCount += 1;
  };

  setConsent(behavioral: boolean, camera: boolean) {
    this.behavioralConsent = behavioral;
    this.cameraConsent = camera;
    if (!behavioral) {
      this.keyDeltas = [];
      this.lastKeyTs = null;
      this.pointerCount = 0;
      this.pointerDistSum = 0;
    }
  }

  start(callbacks: ContinuousCallbacks, intervalMs = 20_000) {
    this.stop();
    this.callbacks = callbacks;
    this.running = true;
    this.sessionStartMs = Date.now();
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.callbacks = null;
  }

  private buildGenuineBehavioralPayload() {
    if (!this.behavioralConsent) return undefined;
    if (this.keyDeltas.length < 3 && this.pointerCount < 10) return undefined;

    const avgFlight =
      this.keyDeltas.length > 0
        ? this.keyDeltas.reduce((a, b) => a + b, 0) / this.keyDeltas.length
        : undefined;
    const typingSpeed =
      avgFlight && avgFlight > 0 ? Math.round(60000 / Math.max(40, avgFlight)) : undefined;

    return {
      interactionTimeMs: Date.now() - this.sessionStartMs,
      keyEventCount: this.keyDeltas.length,
      pointerMoveCount: this.pointerCount,
      avgFlightTimeMs: avgFlight ? Number(avgFlight.toFixed(1)) : undefined,
      typingSpeed,
      pointerDistancePx: Math.round(this.pointerDistSum),
    };
  }

  async tick(optionalFaceBlob?: Blob | null) {
    if (!this.running || this.sending || !desktopApi.getAccessToken()) return;
    this.sending = true;
    try {
      const res = await desktopApi.sendContinuousHeartbeat({
        presence: { faceDetected: true },
        behavioral: this.buildGenuineBehavioralPayload(),
        faceBlob: this.cameraConsent ? optionalFaceBlob || null : null,
      });

      this.callbacks?.onStatusUpdate({
        sessionStatus: res.sessionStatus,
        continuousState: res.continuousState,
        action: res.action,
        reason: res.reason,
        lastHeartbeatAt: new Date().toISOString(),
      });

      if (res.sessionStatus === 'STEP_UP_REQUIRED' || res.action === 'REQUIRE_MFA') {
        this.callbacks?.onStepUpRequired(
          res.reason || 'Continuous policy requires step-up verification.'
        );
      } else if (
        res.sessionStatus === 'LOCKED' ||
        res.sessionStatus === 'RESTRICTED' ||
        res.sessionStatus === 'TERMINATED' ||
        res.action === 'LOCK' ||
        res.action === 'RESTRICT'
      ) {
        this.callbacks?.onLockedOrRevoked(
          res.reason || `Session transitioned to ${res.sessionStatus}`
        );
      }
    } catch (err: any) {
      if (err?.status === 401 || err?.status === 403) {
        this.callbacks?.onLockedOrRevoked(err?.message || 'Desktop session no longer active.');
      }
    } finally {
      this.sending = false;
    }
  }
}

export const continuousMonitor = new DesktopContinuousMonitor();
