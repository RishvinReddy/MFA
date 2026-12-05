import React, { useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, Loader2, ShieldAlert, XCircle, RefreshCw, Info } from 'lucide-react';
import { desktopApi } from '../services/desktopApi';

interface FaceChallengePanelProps {
  mode: 'ENROLL' | 'VERIFY';
  sessionId?: string;
  enrollmentToken?: string;
  onSuccess: (nextStep?: string | null) => void;
  onCancel: () => void;
}

export const FaceChallengePanel: React.FC<FaceChallengePanelProps> = ({
  mode,
  sessionId,
  enrollmentToken,
  onSuccess,
  onCancel,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [consentAccepted, setConsentAccepted] = useState(mode === 'VERIFY');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [nonce, setNonce] = useState<string | null>(null);
  const [sequence, setSequence] = useState<string[]>(['CENTER']);
  const [poseHint, setPoseHint] = useState<string>('Align your face inside the frame.');
  const [qualityScore, setQualityScore] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraReady(false);
  };

  const initCamera = async () => {
    setCameraError(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera capture API unavailable in this WebView session.');
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setCameraReady(true);
    } catch (err: any) {
      setCameraError(
        err?.name === 'NotAllowedError'
          ? 'Camera permission denied. Allow camera access in Windows privacy settings to continue.'
          : `Unable to start camera: ${err?.message || 'Unknown camera error'}`
      );
    }
  };

  const fetchVerificationChallenge = async () => {
    if (mode !== 'VERIFY' || !sessionId) return;
    setErrorMsg(null);
    try {
      const ch = await desktopApi.generateChallenge('FACE', { sessionId });
      setChallengeId(ch.challengeId);
      setNonce(ch.nonce);
      setSequence(ch.sequence && ch.sequence.length > 0 ? ch.sequence : ['CENTER', 'TURN_LEFT', 'TURN_RIGHT']);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to generate face verification challenge.');
    }
  };

  useEffect(() => {
    void initCamera();
    void fetchVerificationChallenge();
    return () => {
      stopCamera();
    };
  }, []);

  const captureJpegFrame = async (): Promise<Blob> => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      throw new Error('Camera frame not ready yet. Wait a moment and retry.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Failed to encode JPEG frame.'))),
        'image/jpeg',
        0.9
      );
    });
  };

  const handleAnalyzePreview = async () => {
    setErrorMsg(null);
    setProgressLabel('Checking frame quality...');
    try {
      const blob = await captureJpegFrame();
      const res = await desktopApi.analyzeFaceFrame(blob, { sessionId, enrollmentToken });
      const faces = res.face_count ?? 0;
      const q = res.quality_metrics?.sharpness_score ?? res.quality ?? null;
      setQualityScore(typeof q === 'number' ? Math.round(q) : null);
      setPoseHint(
        faces === 1
          ? `Single face detected (yaw: ${res.pose?.yaw ?? res.quality_metrics?.yaw ?? '0'}).`
          : `Detected ${faces} face(s) — ensure exactly 1 face is centered.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Frame quality check failed (biometric service may be offline).');
    } finally {
      setProgressLabel(null);
    }
  };

  const handleSubmit = async () => {
    setErrorMsg(null);
    if (mode === 'ENROLL' && !consentAccepted) {
      setErrorMsg('Explicit biometric consent is required before capturing and storing a face template.');
      return;
    }

    setBusy(true);
    try {
      if (mode === 'ENROLL') {
        setProgressLabel('Capturing frontal image...');
        const frame = await captureJpegFrame();
        setProgressLabel('Uploading and verifying uniqueness on backend...');
        await desktopApi.registerFace(frame, true, enrollmentToken);
        stopCamera();
        onSuccess(null);
        return;
      }

      if (!sessionId || !challengeId || !nonce) {
        throw new Error('Missing server face challenge. Request a fresh challenge.');
      }

      const frames: Blob[] = [];
      const captureCount = Math.max(4, Math.min(8, sequence.length * 2));
      for (let i = 0; i < captureCount; i++) {
        const promptStep = sequence[Math.min(sequence.length - 1, Math.floor((i / captureCount) * sequence.length))];
        setProgressLabel(`Follow prompt "${promptStep}" — capturing frame ${i + 1}/${captureCount}...`);
        frames.push(await captureJpegFrame());
        await new Promise((r) => setTimeout(r, 260));
      }

      setProgressLabel('Verifying liveness & face similarity on backend...');
      const res = await desktopApi.verifyFaceChallenge(sessionId, challengeId, nonce, frames);
      if (res.success && res.status === 'FACE_VERIFIED') {
        stopCamera();
        onSuccess(res.next || 'VOICE');
      } else {
        const reason =
          res.evidences?.[0]?.metadata?.reason ||
          (res.lockout
            ? 'Biometric authentication locked due to repeated failures.'
            : 'Face verification failed. Refresh challenge and retry.');
        setErrorMsg(reason);
        await fetchVerificationChallenge();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Face biometric submission failed.');
      if (mode === 'VERIFY') {
        await fetchVerificationChallenge();
      }
    } finally {
      setBusy(false);
      setProgressLabel(null);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900">
            {mode === 'ENROLL' ? 'Face Biometric Enrollment' : 'Face Biometric Verification'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Frames are uploaded exclusively to the BioShield backend — raw media is deleted after feature comparison.
          </p>
        </div>
        {mode === 'VERIFY' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void fetchVerificationChallenge()}
            className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            New Challenge
          </button>
        )}
      </div>

      <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2.5">
        <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
        <span>
          <strong>PAD Limitation Disclosure:</strong> Face active liveness currently validates heuristic pose/motion variance and quality metrics; hardware ISO 30107-3 anti-spoofing is not yet certified.
        </span>
      </div>

      {mode === 'VERIFY' && (
        <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 space-y-1">
          <div className="text-[11px] font-bold uppercase tracking-wide text-blue-700">
            Active Challenge Sequence (Single-Use Nonce)
          </div>
          <div className="flex flex-wrap gap-2">
            {sequence.map((step, i) => (
              <span
                key={`${step}-${i}`}
                className="px-2.5 py-1 rounded-md bg-white border border-blue-200 text-xs font-mono font-semibold text-blue-900"
              >
                {i + 1}. {step}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="relative rounded-xl overflow-hidden bg-slate-950 aspect-video max-h-72 flex items-center justify-center border border-slate-800">
        {cameraError ? (
          <div className="p-6 text-center space-y-3 text-rose-200 max-w-md">
            <XCircle className="w-8 h-8 mx-auto text-rose-400" />
            <p className="text-xs">{cameraError}</p>
            <button
              type="button"
              onClick={() => void initCamera()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-semibold hover:bg-slate-700"
            >
              Retry Camera
            </button>
          </div>
        ) : (
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-cover"
          />
        )}
        <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-slate-950/75 text-white text-[11px] backdrop-blur">
          <span>{poseHint}</span>
          {qualityScore !== null && <span className="font-mono text-blue-300">Sharpness: {qualityScore}</span>}
        </div>
      </div>

      {mode === 'ENROLL' && (
        <label className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={consentAccepted}
            onChange={(e) => setConsentAccepted(e.target.checked)}
            className="mt-0.5 rounded border-slate-300 text-blue-600"
          />
          <span>
            I consent to extracting and storing an AES-256-GCM encrypted 512-d facial template on the BioShield backend for login authentication. I may revoke or erase it anytime.
          </span>
        </label>
      )}

      {progressLabel && (
        <div className="flex items-center gap-2 text-xs text-blue-700 font-medium">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{progressLabel}</span>
        </div>
      )}

      {errorMsg && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <button
          type="button"
          onClick={() => {
            stopCamera();
            onCancel();
          }}
          className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!cameraReady || busy}
            onClick={() => void handleAnalyzePreview()}
            className="px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            Check Frame Quality
          </button>
          <button
            type="button"
            disabled={!cameraReady || busy}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
            {mode === 'ENROLL' ? 'Capture & Enroll Face' : 'Verify Face Sequence'}
          </button>
        </div>
      </div>
    </div>
  );
};
