interface ContinuousAuthCallbacks {
    onStepUpRequired: (reason: string) => void;
    onSessionLocked: (reason: string) => void;
    onSessionRestricted: (reason: string) => void;
    onStateChange?: (state: 'NORMAL' | 'ELEVATED_RISK' | 'STEP_UP_REQUIRED' | 'RESTRICTED' | 'REVOKED') => void;
}

interface PointerPoint {
    x: number;
    y: number;
    t: number;
}

class ContinuousAuthService {
    private timer: any = null;
    private retryTimer: any = null;
    private callbacks: ContinuousAuthCallbacks | null = null;
    private isRunning: boolean = false;
    private lastActiveTimestamp: number = Date.now();
    private sessionStartTimestamp: number = Date.now();
    private mediaStream: MediaStream | null = null;
    private isSending: boolean = false;
    private retryCount: number = 0;
    private activeAbortController: AbortController | null = null;
    private isPaused: boolean = false;
    private pointerSamples: PointerPoint[] = [];
    private keyTimingSamples: number[] = [];
    private lastKeyTimestamp: number | null = null;
    private consentBehavioral: boolean = false;
    private consentCamera: boolean = false;

    constructor() {
        if (typeof window !== 'undefined') {
            window.addEventListener('mousemove', this.recordMouseActivity, { passive: true });
            // Track timing intervals ONLY when behavioral consent is granted; never read typed characters/keys.
            window.addEventListener('keydown', this.recordKeyTimingOnly, { passive: true });
        }
    }

    private recordMouseActivity = (e: MouseEvent) => {
        this.lastActiveTimestamp = Date.now();
        if (!this.consentBehavioral) return;
        if (this.pointerSamples.length >= 200) {
            this.pointerSamples.shift();
        }
        this.pointerSamples.push({ x: e.clientX, y: e.clientY, t: this.lastActiveTimestamp });
    };

    private recordKeyTimingOnly = (e: KeyboardEvent) => {
        this.lastActiveTimestamp = Date.now();
        if (!this.consentBehavioral) return;
        // Never capture typed characters or password fields
        const target = e.target as HTMLElement | null;
        if (target && target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'password') {
            return;
        }
        if (this.lastKeyTimestamp !== null) {
            const delta = this.lastActiveTimestamp - this.lastKeyTimestamp;
            if (delta > 0 && delta < 5000) {
                if (this.keyTimingSamples.length >= 100) this.keyTimingSamples.shift();
                this.keyTimingSamples.push(delta);
            }
        }
        this.lastKeyTimestamp = this.lastActiveTimestamp;
    };

    private handleOnline = () => {
        if (this.isRunning) this.sendHeartbeat();
    };

    private handleVisibilityChange = () => {
        if (document.visibilityState === 'visible' && this.isRunning) {
            this.sendHeartbeat();
        }
    };

    private computeGenuineBehavioralPayload() {
        if (!this.consentBehavioral) return null;

        const interactionTimeMs = Math.max(0, Date.now() - this.sessionStartTimestamp);
        let mousePathEfficiency: number | undefined;
        let mouseVelocityVariance: number | undefined;

        if (this.pointerSamples.length >= 2) {
            const first = this.pointerSamples[0];
            const last = this.pointerSamples[this.pointerSamples.length - 1];
            const straightDist = Math.hypot(last.x - first.x, last.y - first.y);
            let totalPath = 0;
            const speeds: number[] = [];
            for (let i = 1; i < this.pointerSamples.length; i++) {
                const seg = Math.hypot(
                    this.pointerSamples[i].x - this.pointerSamples[i - 1].x,
                    this.pointerSamples[i].y - this.pointerSamples[i - 1].y
                );
                const dt = Math.max(1, this.pointerSamples[i].t - this.pointerSamples[i - 1].t);
                totalPath += seg;
                speeds.push(seg / dt);
            }
            mousePathEfficiency = totalPath > 0 ? Math.min(1, straightDist / totalPath) : undefined;
            if (speeds.length >= 2) {
                const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
                mouseVelocityVariance = speeds.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / speeds.length;
            }
        }

        let keyFlightTimeVariance: number | undefined;
        if (this.keyTimingSamples.length >= 6) {
            const mean = this.keyTimingSamples.reduce((a, b) => a + b, 0) / this.keyTimingSamples.length;
            keyFlightTimeVariance =
                this.keyTimingSamples.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / this.keyTimingSamples.length / 1000000;
        }

        return {
            interactionTimeMs,
            mousePathEfficiency,
            mouseVelocityVariance,
            keyFlightTimeVariance,
            pointerSamples: this.pointerSamples.length,
            keystrokeCount: this.keyTimingSamples.length,
        };
    }

    private async refreshConsentPreferences(): Promise<void> {
        const token = sessionStorage.getItem('accessToken');
        if (!token) return;
        try {
            const res = await fetch('http://localhost:8080/api/biometric/consent', {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (res.ok) {
                const data = await res.json();
                this.consentBehavioral = Boolean(data?.consent?.behavioralConsent) && data?.consent?.withdrawnAt === null;
                this.consentCamera = Boolean(data?.consent?.continuousCameraConsent) && data?.consent?.withdrawnAt === null;
                if (!this.consentCamera) {
                    this.stopCameraStream();
                }
            }
        } catch {
            // Preserve fail-safe privacy default (disabled until explicitly consented)
        }
    }

    private async initCameraStream() {
        if (!this.consentCamera || this.mediaStream) return;
        try {
            this.mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } catch (err) {
            console.error('Failed to initialize consented camera stream:', err);
        }
    }

    private stopCameraStream() {
        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach(track => track.stop());
            this.mediaStream = null;
        }
    }

    private async captureFrame(): Promise<Blob | null> {
        if (!this.consentCamera) return null;
        await this.initCameraStream();
        if (!this.mediaStream) return null;

        return new Promise((resolve) => {
            const video = document.createElement('video');
            video.srcObject = this.mediaStream;
            video.autoplay = true;
            video.playsInline = true;
            video.muted = true;

            video.onloadedmetadata = () => {
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth || 640;
                canvas.height = video.videoHeight || 480;

                setTimeout(() => {
                    const ctx = canvas.getContext('2d');
                    if (ctx) {
                        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                        canvas.toBlob((blob) => {
                            video.srcObject = null;
                            resolve(blob);
                        }, 'image/jpeg', 0.85);
                    } else {
                        video.srcObject = null;
                        resolve(null);
                    }
                }, 100);
            };

            video.onerror = () => {
                video.srcObject = null;
                resolve(null);
            };
        });
    }

    public setConsentState(behavioral: boolean, continuousCamera: boolean) {
        this.consentBehavioral = behavioral;
        this.consentCamera = continuousCamera;
        if (!behavioral) {
            this.pointerSamples = [];
            this.keyTimingSamples = [];
        }
        if (!continuousCamera) {
            this.stopCameraStream();
        }
    }

    public async startMonitoring(callbacks: ContinuousAuthCallbacks) {
        this.callbacks = callbacks;
        if (this.isRunning) return;

        this.isRunning = true;
        this.isPaused = false;
        this.sessionStartTimestamp = Date.now();
        this.lastActiveTimestamp = Date.now();

        await this.refreshConsentPreferences();
        if (this.consentCamera) {
            await this.initCameraStream();
        }

        if (typeof window !== 'undefined') {
            window.addEventListener('online', this.handleOnline);
            document.addEventListener('visibilitychange', this.handleVisibilityChange);
        }

        this.timer = setInterval(() => {
            this.sendHeartbeat();
        }, 30000);
    }

    public stopMonitoring() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        if (this.activeAbortController) {
            this.activeAbortController.abort();
            this.activeAbortController = null;
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('online', this.handleOnline);
            document.removeEventListener('visibilitychange', this.handleVisibilityChange);
        }
        this.stopCameraStream();
        this.pointerSamples = [];
        this.keyTimingSamples = [];
        this.isRunning = false;
        this.callbacks = null;
        this.isSending = false;
        this.retryCount = 0;
        this.isPaused = false;
    }

    public pauseMonitoring() {
        this.isPaused = true;
    }

    public resumeMonitoring() {
        this.isPaused = false;
        this.lastActiveTimestamp = Date.now();
    }

    public async sendHeartbeat(isRetry = false) {
        if (!isRetry) {
            this.retryCount = 0;
        }

        const token = sessionStorage.getItem('accessToken');
        const sessionId = sessionStorage.getItem('sessionId');

        if (!token || !sessionId) {
            this.stopMonitoring();
            return;
        }

        if (this.isSending || this.isPaused) return;
        this.isSending = true;

        const elapsedActiveSeconds = Math.round((Date.now() - this.lastActiveTimestamp) / 1000);

        this.activeAbortController = new AbortController();
        const timeoutId = setTimeout(() => {
            if (this.activeAbortController) {
                this.activeAbortController.abort();
            }
        }, 10000);

        try {
            const frameBlob = await this.captureFrame();

            const formData = new FormData();
            if (frameBlob) {
                formData.append('face', frameBlob, 'frame.jpg');
            }
            formData.append('timestamp', new Date().toISOString());
            if (this.consentCamera) {
                formData.append('presence', JSON.stringify({
                    faceDetected: !!frameBlob,
                    lastActiveSecondsAgo: elapsedActiveSeconds
                }));
            }
            const genuineBehavioral = this.computeGenuineBehavioralPayload();
            if (genuineBehavioral) {
                formData.append('behavioral', JSON.stringify(genuineBehavioral));
            }

            const res = await fetch('http://localhost:8080/api/auth/continuous-verify', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'x-session-id': sessionId
                },
                body: formData,
                signal: this.activeAbortController.signal
            });

            clearTimeout(timeoutId);
            this.activeAbortController = null;

            if (res.status === 401 || res.status === 403) {
                const clone = res.clone();
                const errorData = await clone.json().catch(() => ({}));
                if (errorData.action === 'STEP_UP_REQUIRED') {
                    this.callbacks?.onStateChange?.('STEP_UP_REQUIRED');
                    if (this.callbacks) this.callbacks.onStepUpRequired(errorData.error?.message || 'Elevated risk detected. Step-up required.');
                    return;
                }
                if (errorData.action === 'RESTRICTED' || errorData.action === 'RESTRICT') {
                    this.callbacks?.onStateChange?.('RESTRICTED');
                    if (this.callbacks) this.callbacks.onSessionRestricted(errorData.error?.message || 'Session restricted due to policy violation.');
                    return;
                }
                this.callbacks?.onStateChange?.('REVOKED');
                if (this.callbacks) this.callbacks.onSessionLocked('Session locked or unauthorized');
                this.stopMonitoring();
                return;
            }

            const data = await res.json();
            if (data.continuousState) {
                this.callbacks?.onStateChange?.(data.continuousState);
            }

            if (data.sessionStatus === 'LOCKED' || data.continuousState === 'REVOKED') {
                if (this.callbacks) this.callbacks.onSessionLocked(data.reason || 'Session locked due to high risk');
                this.stopMonitoring();
                return;
            }

            if (data.sessionStatus === 'STEP_UP_REQUIRED' || data.continuousState === 'STEP_UP_REQUIRED') {
                if (this.callbacks) this.callbacks.onStepUpRequired(data.reason || 'Elevated risk detected. Step-up required.');
                return;
            }

            if (data.sessionStatus === 'RESTRICTED' || data.continuousState === 'RESTRICTED') {
                if (this.callbacks) this.callbacks.onSessionRestricted(data.reason || 'Session restricted due to policy violation.');
                return;
            }

            this.retryCount = 0;
        } catch (err: any) {
            clearTimeout(timeoutId);
            this.activeAbortController = null;

            if (this.isRunning && this.retryCount < 2 && err.name !== 'SyntaxError') {
                this.retryCount++;
                this.retryTimer = setTimeout(() => {
                    this.sendHeartbeat(true);
                }, 2000 * this.retryCount);
            } else {
                console.error('Continuous Auth Heartbeat Error:', err);
            }
        } finally {
            this.isSending = false;
        }
    }
}

export const continuousAuthService = new ContinuousAuthService();
